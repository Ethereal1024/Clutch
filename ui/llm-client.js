// GENERATED FILE — do not edit; edit src/host/llm-client.ts and run `npm run build:host`.
// source sha256: 36b7151af10a4cdda34f8af1f888909eec8734362d57a187968c1e429a465929

"use strict";
// The model client — what agent/llm/ was, now on the side that actually has a
// model to talk to: one streaming turn, the retry policy that wraps it, and the
// error vocabulary the loop acts on. (P4 deleted agent/llm/, agent/loop.py and
// agent/api/run.py; nothing in agent/ makes a model request any more.)
//
// This is the JS side of a merge: ui/llm-proxy.js already owns where the
// upstream is, which key goes with it and which OS/env proxy reaches it, and it
// serves the two OpenAI wire protocols the client speaks. The client reuses
// exactly those answers (joinUpstream / getUpstream / getApiKey /
// resolveProxyForUrl) instead of having a second settings reader or network
// route of its own.
//
// The retry policy:
//
//   * an attempt that fails is ANNOUNCED (a `retry` notice carrying the attempt
//     number, the reason and `discard`) and then retried — from scratch, with
//     backoff 1,2,4,… capped at 60s;
//   * attempts are bounded (MAX_ATTEMPTS, configurable) so a dead route ends
//     with the last transport error and a visible failure instead of an endless
//     silent backoff. Stop still ends a retry sleep immediately;
//   * `discard: true` means "this attempt already streamed part of its answer
//     before it died — drop what you took". The loop and the compactor rebuild
//     their turn from accumulators, so both honor it; a caller that cannot must
//     not pass midStreamRetry, and then a mid-stream failure is raised instead
//     of replayed.
//
// Numbers are the loop's, not the proxy's: the 240s read budget below is for
// CHUNK GAPS (it was agent/config.py's llm_read_timeout while the host held the
// loop; it is this module's own constant now), and the 20s stall probe is the
// one stream_runner used to carry. ui/llm-proxy.js's 90s upstream timeout is a proxy budget for a
// different pair of ends; it is not inherited here.
//
// One deliberate difference from the Python runner this replaces: that one was a
// thread parked in a blocking read, so it needed a watchdog thread, an endpoint
// probe, and a pre-flight that waits for a dead path to come back before issuing
// the next request (all three exist to reach a read that cannot be woken
// otherwise).
// Node never parks its loop: this client owns the socket, so the silence clock
// destroys the attempt directly, and the redial ladder is the whole recovery.
// The probe survives for the thing it is actually for — telling "the provider is
// thinking" (keep waiting) from "the path went away" (kill now) — which is a
// judgement about the network, not about the thread model.
Object.defineProperty(exports, "__esModule", { value: true });
const http = require("http");
const https = require("https");
const { StringDecoder } = require("string_decoder");
const { joinUpstream, createProxyAgent, resolveProxyForUrl } = require("./llm-proxy");
// the OS trust store, for a runtime that has no global install (see system-ca):
// empty in the normal case, the merged CA list when this Node needs it per request
const { trustOptions } = require("./system-ca");
// whether this process was RUNNING during the silence a deadline just measured —
// the one fact a timer cannot report (see loop-watch)
const loopWatch = require("./loop-watch");
const READ_TIMEOUT_MS = 240000; // chunk-gap budget (was llm_read_timeout)
const STALL_PROBE_MS = 20000; // the dead-path probe: silence this long starts asking
const PROBE_TIMEOUT_MS = 6000; // the probe's own budget (one HEAD-ish round trip)
const CONNECT_TIMEOUT_MS = 15000; // fail fast on a dead route; reads get the budget above
const MAX_BACKOFF_MS = 60000; // the ladder stops doubling here
const MAX_ATTEMPTS = 5; // total tries (first attempt + retries) before the failure is reported
const GUARD_POLL_MS = 250; // how often the silence clock is read while an attempt runs
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
// One failure, in the shape the loop acts on. `retryable` is the ONLY thing the
// ladder reads; `code` is what the loop (and the UI) says happened.
class LlmError extends Error {
    code;
    retryable;
    constructor(code, message, retryable = false) {
        super(message);
        this.name = "LlmError";
        this.code = code;
        this.retryable = Boolean(retryable);
    }
}
const cancelled = (why = "stop requested") => new LlmError("cancelled", why, false);
// The provider's own words, not the SDK dump: an error body is
// {"error": {"message", "code"}}, and the user wants that sentence with the
// status beside it (client.py's _clean_provider_message).
function providerMessage(status, raw) {
    const text = String(raw || "").trim();
    let data = null;
    try {
        data = JSON.parse(text);
    }
    catch (e) {
        return text || `HTTP ${status}`;
    }
    const err = data && data.error;
    if (!err || typeof err.message !== "string" || !err.message.trim())
        return text || `HTTP ${status}`;
    const extra = [];
    if (err.code)
        extra.push(`code ${err.code}`);
    if (status)
        extra.push(`HTTP ${status}`);
    return extra.length ? `${err.message.trim()} (${extra.join(", ")})` : err.message.trim();
}
// "maximum context length", "context_length_exceeded", …: the one failure the
// loop answers by compacting instead of aborting, whichever wire protocol and
// whichever wording (client.py is_context_overflow).
const isContextOverflow = (text) => /context/i.test(String(text || ""));
function statusError(status, raw) {
    const message = providerMessage(status, raw);
    if (status === 400 && isContextOverflow(message + " " + raw)) {
        return new LlmError("context_window_exceeded", message, false);
    }
    return new LlmError("api_error", message, RETRYABLE_STATUS.has(status));
}
// ---- TLS trust ---------------------------------------------------------------
// A handshake that fails verification is not a transport failure that heals and
// not a provider verdict: it is this PROCESS refusing the peer, before a single
// byte of HTTP, and the two things a reader can act on are WHICH host and WHY.
// The default OpenSSL sentence ("self signed certificate") names neither, and
// the failure is usually not the provider's at all: an inspecting proxy (a
// corporate gateway, an intercepting VPN/appliance, a local MITM proxy) answers
// TLS itself with a root CA the SYSTEM store has and Node's bundled list does
// not — which is why the browser opens the same URL happily and this app does
// not. So the verdict is final (a trust decision does not heal on a redial, and
// a transient transport failure is for a dead path, not a refused one) and it carries the
// knob: NODE_EXTRA_CA_CERTS (or --use-system-ca) is the whole fix.
//
// The main cause is now removed at the root rather than at the message: main
// adopts the OS store at startup (see system-ca.ts), which is the store the
// window already used. This verdict is what is left when the presented root is
// in NEITHER store — a proxy whose CA is installed nowhere this process can see.
const TLS_UNTRUSTED_CODES = new Set([
    "DEPTH_ZERO_SELF_SIGNED_CERT",
    "SELF_SIGNED_CERT_IN_CHAIN",
    "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
    "UNABLE_TO_GET_ISSUER_CERT",
    "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
    "CERT_UNTRUSTED",
    "CERT_REJECTED",
    "INVALID_CA",
    "CERT_SIGNATURE_FAILURE",
]);
// The certificate is the right one for a name, just not valid NOW (or not this
// name): a clock, a stale certificate, or a path answering for somebody else.
const TLS_STALE_CODES = new Set(["CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID"]);
const TLS_NAME_CODES = new Set(["ERR_TLS_CERT_ALTNAME_INVALID"]);
function isTlsError(code) {
    return TLS_UNTRUSTED_CODES.has(code) || TLS_STALE_CODES.has(code) || TLS_NAME_CODES.has(code);
}
function hostOf(target) {
    try {
        return new URL(String(target || "")).host;
    }
    catch (e) {
        return "";
    }
}
function tlsError(e, target) {
    const code = String((e && e.code) || "");
    const host = hostOf(target);
    const where = host ? ` for ${host}` : "";
    const reason = String((e && e.message) || code || "certificate verification failed");
    if (TLS_NAME_CODES.has(code)) {
        return new LlmError("tls", `TLS certificate${where}: ${reason} — the certificate does not cover that name, so either the base_url is wrong or something in the path answers for it.`, false);
    }
    if (TLS_STALE_CODES.has(code)) {
        return new LlmError("tls", `TLS certificate${where}: ${reason} — check this machine's clock, and whether something in the path presents its own certificate.`, false);
    }
    return new LlmError("tls", `TLS certificate not trusted${where}: ${reason} — this process verifies against the system certificate store and Node's bundled list, so a refusal means the path presented a certificate whose root is in neither (a proxy that inspects HTTPS with its own root, or a machine missing a CA). If that root is not in the system store, point NODE_EXTRA_CA_CERTS at it, or start the app with --use-system-ca, and reopen it.`, false);
}
// Transport failures, named by phase: a connect failure points at routing / a
// proxy / the base_url, a reset mid-body at the provider or a relay between
// (client.py's timeout_error / classify).
function transportError(e, target) {
    if (e instanceof LlmError)
        return e;
    const code = e && e.code;
    if (code && isTlsError(String(code)))
        return tlsError(e, target);
    if (code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "EAI_AGAIN" || code === "EHOSTUNREACH" || code === "ENETUNREACH") {
        return new LlmError("connection", `Cannot reach the API endpoint: ${e.message}`, true);
    }
    if (code === "ETIMEDOUT" || code === "UND_ERR_CONNECT_TIMEOUT") {
        return new LlmError("timeout", "Connect timed out: no route to the API endpoint (network to the provider, a proxy, or the base_url).", true);
    }
    if (code === "ECONNRESET" || code === "EPIPE" || code === "ECONNABORTED" || code === "ERR_STREAM_PREMATURE_CLOSE") {
        return new LlmError("connection", `Connection interrupted: ${e.message}`, true);
    }
    if (code === "ERR_STREAM_DESTROYED" || code === "ABORT_ERR") {
        // our own destroy (stop / watchdog): the caller decides what it meant
        return e.llm || new LlmError("connection", String((e && e.message) || e), true);
    }
    return new LlmError("unknown", String((e && e.message) || e), false);
}
// The ladder: 1,2,4,…,MAX_BACKOFF_MS and hold there. Exported because the
// doubling is policy, not implementation: tests assert the shape, the loop never
// sees it.
function backoffMs(attempt, cap = MAX_BACKOFF_MS) {
    return Math.min(cap, 1000 * 2 ** attempt);
}
function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
        if (signal && signal.aborted)
            return reject(cancelled());
        const t = setTimeout(() => {
            if (signal)
                signal.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        function onAbort() {
            clearTimeout(t);
            reject(cancelled());
        }
        if (signal)
            signal.addEventListener("abort", onAbort, { once: true });
    });
}
// Is anything still serving this base URL? ANY HTTP response counts — 200, 401,
// even a 404 — because the question is whether the transport reaches a peer at
// all. A refused connection, a timeout or a shattered reply is "gone"
// (openai_base.endpoint_alive). It uses the same agent as the model request, so
// the probe follows the same direct/proxy route as the attempt it watches.
function probeAlive(baseUrl, timeoutMs = PROBE_TIMEOUT_MS, agent) {
    return new Promise((resolve) => {
        let settled = false;
        const done = (v) => {
            if (!settled) {
                settled = true;
                resolve(v);
            }
        };
        let target;
        try {
            target = new URL(String(baseUrl).replace(/\/?$/, "/"));
        }
        catch (e) {
            return done(false);
        }
        const transport = target.protocol === "http:" ? http : https;
        let req;
        try {
            req = transport.request(target, { method: "GET", ...trustOptions(), agent, timeout: timeoutMs }, (res) => {
                res.destroy();
                done(true);
            });
        }
        catch (e) {
            return done(false);
        }
        req.on("timeout", () => {
            req.destroy();
            done(false);
        });
        req.on("error", () => done(false));
        req.end();
    });
}
// One attempt: issue the request, translate the SSE body into the event
// protocol the loop consumes (reasoning / text / tool_call_start /
// tool_call_delta / finish). Yields parsed provider objects; `close()` kills the
// attempt from the outside (the watchdog, Stop) — the only lever a parked body
// cannot ignore.
async function* attempt({ url, headers, body, signal, readTimeoutMs, stallMs, probe, midStreamRetry, loop, note, agent }) {
    if (signal && signal.aborted)
        throw cancelled();
    const target = new URL(url);
    const transport = target.protocol === "http:" ? http : https;
    let res = null;
    let done = false;
    let lastActivity = Date.now();
    let delivered = false;
    let probing = false;
    const req = transport.request(target, { method: "POST", ...trustOptions(), agent, headers });
    // Kill the attempt with a failure the caller can classify. A read parked on the
    // body is woken by destroying the response; before the headers exist, by
    // destroying the request.
    const kill = (err) => {
        const e = err instanceof LlmError ? err : transportError(err, target);
        if (res)
            res.destroy(e);
        else
            req.destroy(e);
    };
    const onAbort = () => kill(cancelled());
    // The connect budget is the same statement about the same party: "the route got
    // 15s to answer". A freeze eats that 15s without the route being tried, so an
    // expiry that a loop-watch span covers re-arms the deadline instead of killing
    // the attempt (and saying "no route to the API" about a phone that was asleep).
    let connectTimer = null;
    const connectDeadline = () => {
        connectTimer = setTimeout(() => {
            const held = loopWatch.suspensionHeld(loop, lastActivity, CONNECT_TIMEOUT_MS);
            if (held > 0) {
                if (typeof note === "function") {
                    note(`the engine was not running for ${loopWatch.describe(held)} while connecting: the route gets its budget again`);
                }
                connectDeadline();
                return;
            }
            kill(new LlmError("timeout", "Connect timed out: no route to the API endpoint (network to the provider, a proxy, or the base_url).", true));
        }, CONNECT_TIMEOUT_MS);
    };
    connectDeadline();
    // The watchdog answers the one question the clock cannot: while this attempt
    // has delivered nothing for stallMs, is its path still there? A provider
    // thinking is left alone; a path that went away is killed now, because waiting
    // out the read budget is exactly the "still running" ghost this replaces.
    const watchdog = setInterval(async () => {
        if (done)
            return;
        if (probe === null || probing)
            return;
        if (Date.now() - lastActivity < stallMs)
            return;
        // A silence the host spent NOT RUNNING is not a path that went away. Probing
        // from a just-unfrozen process answers about a network nobody was using: on a
        // plane the probe fails and the turn dies "connection lost" a millisecond
        // before the read budget would have been re-armed for the right reason.
        if (loop && typeof loop.suspendedSince === "function" && loop.suspendedSince(lastActivity) > 0)
            return;
        if (delivered && !midStreamRetry)
            return; // a retry would duplicate what the caller keeps
        probing = true;
        const before = lastActivity;
        let alive = false;
        try {
            alive = Boolean(await probe());
        }
        catch (e) {
            // a probe that blows up is not an answer, so it cannot be a "yes"
            alive = false;
        }
        probing = false;
        if (done)
            return;
        if (lastActivity !== before)
            return; // it answered while we were asking
        if (alive)
            return;
        kill(new LlmError("connection", "endpoint stopped answering — the connection path went away", true));
    }, GUARD_POLL_MS);
    const cleanup = () => {
        done = true;
        clearTimeout(connectTimer);
        clearInterval(watchdog);
        if (signal)
            signal.removeEventListener("abort", onAbort);
        if (res)
            res.destroy();
        req.destroy();
    };
    try {
        if (signal)
            signal.addEventListener("abort", onAbort, { once: true });
        const response = await new Promise((resolve, reject) => {
            req.on("response", resolve);
            req.on("error", reject);
            req.end(body);
        });
        clearTimeout(connectTimer);
        res = response;
        if (res.statusCode < 200 || res.statusCode >= 300) {
            let raw = "";
            // a body decoded chunk by chunk cuts multi-byte characters in half (see
            // the stream below); the provider's own words are worth keeping intact
            const bodyDecoder = new StringDecoder("utf8");
            for await (const chunk of res)
                raw += bodyDecoder.write(chunk);
            raw += bodyDecoder.end();
            delivered = true; // the status line was delivered: a retry must discard
            throw statusError(res.statusCode, raw);
        }
        // The read budget is for chunk gaps, and it is measured per read: every byte
        // restarts it. A provider that keeps sending is never cut off, however long
        // the answer is; one that goes quiet for 240s is retried.
        //
        // It is a statement about the PROVIDER, so it may only be spent while this
        // process is running. A phone the system froze for twelve minutes comes back
        // with the socket holding an answer nobody read, and the expired timer fires
        // before the readable does — the client would throw a delivered answer away
        // and report a provider stall. So the first question on expiry is whose
        // silence it was: a loop-watch span that covers it means the budget was not
        // the provider's to spend, and it re-arms instead of charging. A frozen loop
        // cannot spin here (it is not running), so this cannot loop on its own.
        res.setTimeout(readTimeoutMs, () => {
            const silence = Date.now() - lastActivity;
            const held = loopWatch.suspensionHeld(loop, lastActivity, silence);
            if (held > 0) {
                if (typeof note === "function") {
                    note(`the engine was not running for ${loopWatch.describe(held)} of the last ` +
                        `${loopWatch.describe(silence)}: the read budget was not the provider's to spend, listening again`);
                }
                lastActivity = Date.now();
                res.setTimeout(readTimeoutMs);
                return;
            }
            res.destroy(Object.assign(new Error("Read timed out: the API sent no data for a long stretch (provider stall or a buffering relay)."), {
                llm: new LlmError("timeout", "Read timed out: the API sent no data for a long stretch (provider stall or a buffering relay).", true),
            }));
        });
        let buffer = "";
        // A TCP chunk boundary can fall in the MIDDLE of a multi-byte character,
        // and `chunk.toString("utf8")` decodes each chunk on its own: the split
        // character becomes U+FFFD — the "�" glyphs a transcript showed as
        // "1 或 2 ���" and "仍在 2cm ��" — and the lost bytes are gone for good,
        // because the answer is persisted as it streams. The decoder holds an
        // incomplete tail back and emits it with the next chunk.
        const decoder = new StringDecoder("utf8");
        for await (const chunk of res) {
            lastActivity = Date.now();
            buffer += decoder.write(chunk);
            let cut;
            // SSE blocks end at a blank line; \r\n is normalized because providers
            // differ and a split block is a JSON parse error nobody should debug twice
            buffer = buffer.replace(/\r\n/g, "\n");
            while ((cut = buffer.indexOf("\n\n")) >= 0) {
                const block = buffer.slice(0, cut);
                buffer = buffer.slice(cut + 2);
                for (const line of block.split("\n")) {
                    if (!line.startsWith("data:"))
                        continue; // ": keepalive" comments and event: names
                    const payload = line.slice(5).trim();
                    if (!payload)
                        continue;
                    if (payload === "[DONE]")
                        return;
                    let obj;
                    try {
                        obj = JSON.parse(payload);
                    }
                    catch (e) {
                        throw new LlmError("protocol", `the provider sent a line this client cannot read: ${payload.slice(0, 120)}`, false);
                    }
                    if (obj && obj.error) {
                        throw new LlmError("api_error", providerMessage(null, JSON.stringify(obj)), false);
                    }
                    delivered = true;
                    yield obj;
                }
            }
        }
        // The body ended. What that MEANS is the wire's to say (WIRES.*.ended): a
        // chat answer without its finish chunk is truncated and redialled, while the
        // responses feed reports its own terminal event and can legitimately end
        // without one.
        return;
    }
    finally {
        cleanup();
    }
}
// One provider chunk -> our events, exactly agent/llm/llm_clients/chunk_handle's
// four handlers. State is the caller's accumulators: content, reasoning, and the
// tool calls by index (the provider streams one call as many fragments).
// Text out of the shapes providers actually put in `content`: a string, a list
// of `{type:"text", text}` blocks, or a single block. A relay that only speaks
// blocks used to yield an EMPTY answer (the text was truthy but joined as
// objects), which the loop then retried forever.
function textOfContent(v) {
    if (!v)
        return "";
    if (typeof v === "string")
        return v;
    if (Array.isArray(v)) {
        return v
            .map((b) => (typeof b === "string" ? b : b && typeof b.text === "string" ? b.text : ""))
            .join("");
    }
    if (typeof v === "object" && typeof v.text === "string")
        return v.text;
    return "";
}
function translateChat(obj, state) {
    const out = [];
    const choice = obj && Array.isArray(obj.choices) ? obj.choices[0] : null;
    const delta = choice && choice.delta;
    if (delta) {
        const reasoning = textOfContent(delta.reasoning_content || delta.reasoning);
        if (reasoning) {
            state.reasoning.push(reasoning);
            out.push({ type: "reasoning", delta: reasoning });
        }
        const content = textOfContent(delta.content);
        if (content) {
            state.content.push(content);
            out.push({ type: "text", delta: content });
        }
        for (const tc of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
            const idx = tc.index;
            if (!state.toolArgs.has(idx)) {
                state.toolArgs.set(idx, { id: (tc.id || ""), name: (tc.function && tc.function.name) || "", args: "" });
                const entry = state.toolArgs.get(idx);
                out.push({ type: "tool_call_start", index: idx, id: entry.id, name: entry.name });
            }
            const entry = state.toolArgs.get(idx);
            if (tc.id)
                entry.id = tc.id;
            if (tc.function) {
                if (tc.function.name)
                    entry.name = tc.function.name;
                if (tc.function.arguments) {
                    entry.args += tc.function.arguments;
                    out.push({ type: "tool_call_delta", index: idx, delta: tc.function.arguments });
                }
            }
        }
    }
    // A non-streaming relay (or one that repeats the whole message in its final
    // chunk) puts the answer in `message` instead of a delta, and some legacy
    // completions servers put it in `choice.text`. Take those ONLY when no delta
    // text arrived, so a provider that sends both cannot duplicate a sentence.
    if (choice) {
        const msg = choice.message;
        if (!state.content.length) {
            const fromMessage = msg ? textOfContent(msg.content) : "";
            const legacy = typeof choice.text === "string" ? choice.text : "";
            const text = fromMessage || legacy;
            if (text) {
                state.content.push(text);
                out.push({ type: "text", delta: text });
            }
        }
        if (!state.reasoning.length && msg) {
            const reasoning = textOfContent(msg.reasoning_content || msg.reasoning);
            if (reasoning) {
                state.reasoning.push(reasoning);
                out.push({ type: "reasoning", delta: reasoning });
            }
        }
        // the same for a whole tool call list delivered at the end (no deltas)
        if (!state.toolArgs.size && msg && Array.isArray(msg.tool_calls)) {
            msg.tool_calls.forEach((tc, i) => {
                const id = (tc && tc.id) || "";
                const name = (tc && tc.function && tc.function.name) || "";
                const args = (tc && tc.function && tc.function.arguments) || "";
                if (!name)
                    return;
                state.toolArgs.set(i, { id, name, args: typeof args === "string" ? args : JSON.stringify(args) });
                out.push({ type: "tool_call_start", index: i, id, name });
            });
        }
    }
    if (choice && choice.finish_reason) {
        state.finished = true;
        state.reason = choice.finish_reason;
        out.push({
            type: "finish",
            reason: choice.finish_reason,
            content: state.content.join(""),
            tool_calls: [...state.toolArgs.values()].map((e) => ({ id: e.id, name: e.name, arguments: e.args })),
            reasoning: state.reasoning.join(""),
        });
    }
    return out;
}
// ---- the responses wire (agent/llm/llm_clients/openai_responses_client.py) ----
// A second protocol behind the same contract, and a different SHAPE of the same
// turn: the conversation is a flat list of items (message / function_call /
// function_call_output) instead of [{role, content}], the system prompt is the
// top-level `instructions` string, tools are flat (no nested `function`), and
// the stream is a typed event feed instead of chunks. Three bridges live here
// and nothing downstream learns which protocol produced a turn: the request
// body, the event translation (response_handle.py), and the turn's end.
// The knob's levels are the chat protocol's; the Responses API calls its top
// level "high". Anything else passes through untouched.
const RESPONSES_EFFORT = { low: "low", medium: "medium", max: "high" };
// Chat-style message content -> text. Plain strings everywhere in this repo; the
// list branch is defensive for a provider-shaped content list.
function textOf(content) {
    if (typeof content === "string")
        return content;
    if (Array.isArray(content)) {
        return content.map((block) => (block && typeof block === "object" && typeof block.text === "string" ? block.text : "")).join("");
    }
    return "";
}
// Chat-completions history -> (instructions, input items). String content is
// used (both protocols' item types accept a string), so no input_text /
// output_text block typing can mismatch a role.
function toResponsesInput(messages) {
    const instructions = [];
    const items = [];
    for (const msg of messages) {
        const role = msg && msg.role;
        if (role === "system") {
            const text = textOf(msg.content);
            if (text)
                instructions.push(text);
        }
        else if (role === "user" || role === "assistant") {
            const text = textOf(msg.content);
            if (text)
                items.push({ role, content: text });
            for (const call of msg.tool_calls || []) {
                const fn = call.function || {};
                items.push({
                    type: "function_call",
                    call_id: call.id || "",
                    name: fn.name || "",
                    arguments: fn.arguments || "",
                });
            }
        }
        else if (role === "tool") {
            items.push({
                type: "function_call_output",
                call_id: msg.tool_call_id || "",
                output: textOf(msg.content),
            });
        }
    }
    return { instructions: instructions.join("\n\n"), items };
}
// Chat-completions function schemas -> flat Responses tools.
function toResponsesTools(schemas) {
    return (schemas || []).map((schema) => {
        const fn = schema.function || {};
        const tool = { type: "function", name: fn.name || "", parameters: fn.parameters || {} };
        if (fn.description)
            tool.description = fn.description;
        return tool;
    });
}
// Where a streamed delta belongs: the output item's index, or its item_id when a
// provider omits output_index (the two are used consistently within one stream,
// so a tool_call_start and its deltas still line up).
function responsesKey(event) {
    const idx = event ? event.output_index : undefined;
    return idx === undefined || idx === null ? (event && event.item_id) || "" : idx;
}
function responseToolCalls(response) {
    const calls = [];
    for (const item of (response && response.output) || []) {
        if (item.type !== "function_call")
            continue;
        calls.push({ id: item.call_id || item.id || "", name: item.name || "", arguments: item.arguments || "" });
    }
    return calls;
}
function responseText(response) {
    const parts = [];
    for (const item of (response && response.output) || []) {
        if (item.type !== "message")
            continue;
        for (const block of item.content || []) {
            if (block.type === "output_text")
                parts.push(block.text || "");
            else if (block.type === "refusal")
                parts.push(block.refusal || "");
        }
    }
    return parts.join("");
}
// The turn's final event. Falls back to the terminal Response's own output when
// the stream carried no deltas (a buffering relay, or a provider that answered a
// stream request without streaming).
function responsesFinish(state, reason, response) {
    let toolCalls = [...state.toolArgs.values()].map((e) => ({ id: e.id, name: e.name, arguments: e.args }));
    if (!toolCalls.length && response)
        toolCalls = responseToolCalls(response);
    let content = state.content.join("");
    if (!content && response)
        content = responseText(response);
    const why = reason || (toolCalls.length ? "tool_calls" : "stop");
    return { type: "finish", reason: why, content, tool_calls: toolCalls, reasoning: state.reasoning.join("") };
}
// A provider-level failure keeps its own code, EXCEPT a window overflow: there
// the provider's wording ("context_length_exceeded", "maximum context length")
// is normalized to the one code the loop answers by compacting and retrying.
function failureCode(code, message) {
    return isContextOverflow(`${code} ${message}`) ? "context_window_exceeded" : code;
}
function responsesReasoning(event, state, out) {
    const type = event.type || "";
    if (type === "response.reasoning_summary_part.added") {
        // a new summary part starts a paragraph: the panel must not run them together
        if (state.reasoningStarted)
            out.push({ type: "reasoning", delta: "\n\n" });
        return;
    }
    if (type !== "response.reasoning_text.delta" && type !== "response.reasoning_summary_text.delta")
        return;
    const delta = event.delta || "";
    if (!delta)
        return;
    state.reasoningStarted = true;
    state.reasoning.push(delta);
    out.push({ type: "reasoning", delta });
}
// Assistant-visible text. A refusal is the turn's visible content too: the user
// must see it, so it streams on the same channel.
function responsesContent(event, state, out) {
    const type = event.type || "";
    if (type !== "response.output_text.delta" && type !== "response.refusal.delta")
        return;
    const delta = event.delta || "";
    if (!delta)
        return;
    state.content.push(delta);
    out.push({ type: "text", delta });
}
// Function calls are ITEMS, not a delta list: output_item.added announces
// {call_id, name} and function_call_arguments.delta streams the JSON, both keyed
// by output_index — so a call is fully identified before its arguments arrive
// (chat sends id/name in the same delta as the first argument fragment).
function responsesToolCall(event, state, out) {
    const type = event.type || "";
    if (type === "response.output_item.added" || type === "response.output_item.done") {
        const item = event.item;
        if (!item || item.type !== "function_call")
            return;
        const key = responsesKey(event);
        let entry = state.toolArgs.get(key);
        const fresh = entry === undefined;
        if (fresh) {
            entry = { id: "", name: "", args: "" };
            state.toolArgs.set(key, entry);
        }
        // the item is authoritative (output_item.done carries the complete
        // arguments): a delta that never arrived cannot leave a call short
        entry.id = item.call_id || item.id || entry.id;
        entry.name = item.name || entry.name;
        entry.args = item.arguments || entry.args;
        if (fresh)
            out.push({ type: "tool_call_start", index: key, id: entry.id, name: entry.name });
        return;
    }
    if (type === "response.function_call_arguments.delta") {
        const delta = event.delta || "";
        if (!delta)
            return;
        const key = responsesKey(event);
        let entry = state.toolArgs.get(key);
        if (!entry) {
            entry = { id: "", name: "", args: "" };
            state.toolArgs.set(key, entry);
        }
        entry.args += delta;
        out.push({ type: "tool_call_delta", index: key, delta });
        return;
    }
    if (type === "response.function_call_arguments.done") {
        const key = responsesKey(event);
        let entry = state.toolArgs.get(key);
        if (!entry) {
            entry = { id: "", name: "", args: "" };
            state.toolArgs.set(key, entry);
        }
        entry.args = event.arguments || entry.args;
    }
}
// Turn end. completed / incomplete carry the final Response and close the turn;
// failed and the mid-stream error event raise instead, because a failed turn is
// terminal — the provider said the request itself was bad, or it already
// reached the caller — and its own message is what the user needs to see.
function responsesCompletion(event, state, out) {
    const type = event.type || "";
    if (type === "response.completed") {
        const response = event.response || null;
        state.finished = true;
        // tool calls outrank text: a turn that asked for tools is not an answer
        state.reason = state.toolArgs.size || responseToolCalls(response).length ? "tool_calls" : "stop";
        out.push(responsesFinish(state, state.reason, response));
        return;
    }
    if (type === "response.incomplete") {
        const response = event.response || null;
        const detail = response && response.incomplete_details;
        // max_output_tokens = the turn was truncated: report it as "length" so the
        // loop drops partial tool calls and asks for a concise retry. Anything else
        // (content_filter) ends the turn like a stop.
        const reason = detail && detail.reason === "max_output_tokens" ? "length" : "stop";
        state.finished = true;
        state.reason = reason;
        out.push(responsesFinish(state, reason, response));
        return;
    }
    if (type !== "response.failed" && type !== "error")
        return;
    const failed = type === "response.failed";
    const error = (failed ? (event.response && event.response.error) : event) || {};
    const code = String(error.code || (failed ? "failed" : "error"));
    const message = String(error.message || (failed ? "the provider reported a failed response" : "the provider reported an error"));
    throw new LlmError(failureCode(code, message), message, false);
}
// The four handlers, in the order response_handle.py runs them. They touch
// disjoint event types, so the order only mirrors the Python list.
const RESPONSES_HANDLERS = [responsesReasoning, responsesContent, responsesToolCall, responsesCompletion];
function translateResponses(event, state) {
    const out = [];
    for (const handle of RESPONSES_HANDLERS)
        handle(event, state, out);
    return out;
}
// The two wires, named by the same `protocol` setting the Python factory reads.
// `ended` is what a body that stopped says: chat without a finish chunk is a
// truncated answer (a transport failure the ladder redials); the responses feed
// carries its output in the terminal event, and a relay that dropped it leaves
// the accumulated answer as the turn's answer rather than silently truncating.
const WIRES = {
    chat: {
        path: "/v1/chat/completions",
        body: ({ model, messages, tools, reasoningEffort }) => {
            const body = { model, messages, stream: true };
            if (Array.isArray(tools) && tools.length)
                body.tools = tools;
            if (reasoningEffort)
                body.thinking = { type: "enabled", reasoning_effort: reasoningEffort };
            return body;
        },
        translate: translateChat,
        ended: () => {
            throw new LlmError("connection", "the stream ended before its finish", true);
        },
    },
    responses: {
        path: "/v1/responses",
        body: ({ model, messages, tools, reasoningEffort }) => {
            const { instructions, items } = toResponsesInput(messages);
            const body = {
                model,
                input: items,
                stream: true,
                // our own event log IS the history: never retain a conversation server-side
                store: false,
            };
            if (instructions)
                body.instructions = instructions;
            if (Array.isArray(tools) && tools.length)
                body.tools = toResponsesTools(tools);
            if (reasoningEffort)
                body.reasoning = { effort: RESPONSES_EFFORT[reasoningEffort] || reasoningEffort };
            return body;
        },
        translate: translateResponses,
        ended: (state) => [responsesFinish(state, null, null)],
    },
};
function createLlmClient(options) {
    const opts = options || {};
    const baseUrl = String(opts.baseUrl || "").trim();
    const model = String(opts.model || "").trim();
    const apiKey = String(opts.apiKey || "");
    for (const [name, value] of [["baseUrl", baseUrl], ["model", model], ["apiKey", apiKey]]) {
        if (!value)
            throw new Error(`missing LLM argument: ${name}`);
    }
    const protocol = opts.protocol || "chat";
    const wire = WIRES[protocol];
    if (!wire) {
        // saying which wires exist beats speaking one at a provider and calling the
        // 404 a network failure
        throw new Error(`unknown LLM protocol: ${protocol} (the host speaks ${Object.keys(WIRES).join(" and ")})`);
    }
    const readTimeoutMs = opts.readTimeoutMs || READ_TIMEOUT_MS;
    const stallMs = opts.stallMs || STALL_PROBE_MS;
    const probeTimeoutMs = opts.probeTimeoutMs || PROBE_TIMEOUT_MS;
    const backoffCapMs = opts.backoffCapMs || MAX_BACKOFF_MS;
    const maxAttempts = opts.maxAttempts === undefined
        ? MAX_ATTEMPTS
        : Math.max(1, Math.trunc(Number(opts.maxAttempts) || MAX_ATTEMPTS));
    // Where a sentence about this turn goes when it is not an event: the caller's
    // own log channel (`say` on a run), never a console write.
    const note = typeof opts.note === "function" ? opts.note : null;
    // The route is asked per connection by the agent's resolver, so a system
    // proxy change is picked up on the next attempt without rebuilding anything.
    // `resolveProxy` is the test/deployment seam; the default reads env, npmrc,
    // then the OS proxy through Electron's Chromium resolver (ui/llm-proxy.js).
    const baseResolveProxy = typeof opts.resolveProxy === "function"
        ? opts.resolveProxy
        : (targetUrl) => resolveProxyForUrl(targetUrl, opts.proxy || {});
    const routeNotes = new Map();
    const displayProxy = (proxy) => {
        try {
            const u = new URL(proxy);
            if (u.username || u.password) {
                u.username = "***";
                u.password = "";
            }
            return u.href.replace(/\/$/, "");
        }
        catch (e) {
            return String(proxy);
        }
    };
    const resolveProxy = async (targetUrl) => {
        let proxy = null;
        try {
            proxy = await baseResolveProxy(targetUrl);
        }
        catch (e) {
            if (note)
                note(`proxy resolution failed for ${targetUrl}: ${(e && e.message) || e}`);
            return null;
        }
        if (note) {
            let parsed = null;
            try {
                parsed = new URL(targetUrl);
            }
            catch (e) {
                /* keep the raw target as the label */
            }
            const host = parsed ? parsed.hostname.toLowerCase() : "";
            const loopback = host === "localhost" || host === "::1" || /^127(?:\.\d{1,3}){3}$/.test(host);
            if (!loopback) {
                const origin = parsed ? parsed.origin : targetUrl;
                const previous = routeNotes.get(origin);
                if (previous !== proxy) {
                    routeNotes.set(origin, proxy);
                    note(proxy
                        ? `model requests to ${origin} use proxy ${displayProxy(proxy)}`
                        : `model requests to ${origin} connect directly (no proxy)`);
                }
            }
        }
        return proxy;
    };
    const agent = createProxyAgent(resolveProxy);
    // callers may hand in the endpoint's own liveness check (the Python client
    // does: probe=self.endpoint_alive); tests use it to tell the watchdog's two
    // answers apart without a network that can be half-killed
    const probe = opts.probe === undefined ? () => probeAlive(baseUrl, probeTimeoutMs, agent) : opts.probe;
    const midStreamRetry = opts.midStreamRetry === undefined ? true : Boolean(opts.midStreamRetry);
    // The host's own watcher unless the caller brought one; `null` turns the
    // suspension question off, which is what a caller with no loop of its own
    // (a test harness, a one-shot script) honestly has.
    const loop = opts.loop === undefined ? loopWatch.shared() : opts.loop;
    const url = joinUpstream(baseUrl, wire.path);
    const headers = () => ({
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        Authorization: "Bearer " + apiKey,
    });
    // The request body is the wire's, assembled where the client is configured:
    // reasoning_effort rides in the provider's own block (chat's `thinking`,
    // responses' `reasoning`), tools only when there are any.
    const requestBody = (messages, tools) => JSON.stringify(wire.body({ model, messages, tools, reasoningEffort: opts.reasoningEffort }));
    // The turn as events, retrying transport failures around a single attempt.
    // `finish` is the last event (reaching it ends the turn); a provider-level
    // failure is thrown as LlmError and passed through untouched.
    async function* stream({ messages, tools, signal }) {
        if (!Array.isArray(messages) || !messages.length)
            throw new TypeError("llm: messages are required");
        const body = requestBody(messages, tools);
        let attemptNo = 0;
        for (;;) {
            const state = { content: [], reasoning: [], toolArgs: new Map(), finished: false, reason: "stop" };
            let delivered = false;
            try {
                for await (const obj of attempt({
                    url,
                    headers: headers(),
                    body,
                    signal,
                    readTimeoutMs,
                    stallMs,
                    probe,
                    midStreamRetry,
                    loop,
                    note,
                    agent,
                })) {
                    for (const ev of wire.translate(obj, state)) {
                        delivered = true;
                        yield ev;
                        if (ev.type === "finish")
                            return;
                    }
                }
                // The body ended without a finish. What that means is the wire's:
                // chat's missing finish chunk is a truncated answer (a transport
                // failure the ladder redials), while the responses feed carries its
                // output in the terminal event and a relay that dropped it leaves the
                // accumulated answer as the turn's answer.
                for (const ev of wire.ended(state)) {
                    delivered = true;
                    yield ev;
                    if (ev.type === "finish")
                        return;
                }
            }
            catch (e) {
                const err = e instanceof LlmError ? e : transportError(e, url);
                if (signal && signal.aborted)
                    throw cancelled();
                // a partly delivered attempt is only re-runnable when the caller
                // promised to discard what it already took
                const rerunnable = !delivered || midStreamRetry;
                if (!err.retryable || !rerunnable)
                    throw err;
                const used = attemptNo + 1;
                if (used >= maxAttempts) {
                    const plural = maxAttempts === 1 ? "attempt" : "attempts";
                    if (note)
                        note(`model request failed after ${maxAttempts} ${plural}: ${err.message}`);
                    throw new LlmError(err.code, `${err.message} (after ${maxAttempts} ${plural})`, false);
                }
                const delay = backoffMs(attemptNo, backoffCapMs);
                const notice = {
                    type: "retry",
                    attempt: used,
                    max: maxAttempts,
                    code: err.code,
                    discard: delivered,
                    message: `${err.message} — retrying (${used}/${maxAttempts})`,
                };
                // announce BEFORE the backoff, so the caller can record the attempt and
                // the log carries the reason while the request is being retried
                if (note)
                    note(`model request failed: ${notice.message} (next try in ${delay} ms)`);
                yield notice;
                await sleep(delay, signal);
            }
            attemptNo += 1;
        }
    }
    // The stream, accumulated into the one answer the loop's model port wants.
    // `onEvent` sees every display delta; `onRetry` sees the retry notices (the
    // per-attempt record). A retry with discard=true wipes what this attempt had
    // accumulated, so the retried answer is not appended to a dead half-sentence.
    /**
     * @param {{ messages?: any[], tools?: any[], signal?: AbortSignal, onEvent?: (ev: any) => void, onRetry?: (ev: any) => void }} [opts]
     * @returns {Promise<{ content: string, reasoning: string, toolCalls: any[], finishReason: string }>}
     */
    async function ask({ messages, tools, signal, onEvent, onRetry, } = {}) {
        const state = { content: [], reasoning: [], toolArgs: new Map(), finished: false, reason: "stop" };
        for await (const ev of stream({ messages, tools, signal })) {
            if (ev.type === "retry") {
                if (ev.discard) {
                    state.content.length = 0;
                    state.reasoning.length = 0;
                    state.toolArgs.clear();
                }
                if (onRetry)
                    onRetry(ev);
                continue;
            }
            if (ev.type === "reasoning")
                state.reasoning.push(ev.delta);
            if (onEvent)
                onEvent(ev);
            if (ev.type === "finish") {
                return {
                    content: ev.content,
                    reasoning: state.reasoning.join(""),
                    toolCalls: ev.tool_calls,
                    finishReason: ev.reason,
                };
            }
        }
        // stream() only returns after a finish event; falling out means it did not
        throw new LlmError("unknown", "the model stream ended without a finish", false);
    }
    return { stream, ask, url, model };
}
module.exports = {
    createLlmClient,
    LlmError,
    backoffMs,
    probeAlive,
    isContextOverflow,
    // the classification of a transport/TLS failure, exported because the verdict
    // is a contract the tests pin (which code, retryable, which sentence)
    transportError,
    // the policy numbers, so a caller reads them from one place
    READ_TIMEOUT_MS,
    STALL_PROBE_MS,
    MAX_BACKOFF_MS,
    MAX_ATTEMPTS,
};
