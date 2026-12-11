// GENERATED FILE — do not edit; edit src/host/tool-client.ts and run `npm run build:host`.
// source sha256: fcb0dd5edabf58756b56d6291d1dc31181bfd4972df144d11cf019f2f26ff1b0

// One tool call, run where the tools are: POST /api/exec from the host half (P3).
//
// The loop moved here and the execution layer kept the only thing
// it can really decide — what happens when a call runs, and whether it may. So
// this file is the host's side of that one request, and it holds no policy at
// all: it sends the model's own call (`name`, the raw JSON `arguments`, the
// `tool_call_id` that identifies it on both sides) and folds the answer into the
// shape the loop's `runTool` port speaks:
//
//   POST /api/exec {name, arguments, tool_call_id, mode}
//     -> {tool_call_id, content, is_error, diff}   ->   {content, isError, diff}
//
// Everything a TOOL did comes back as a 200 with `is_error: true` — an unknown
// tool, unparsable arguments, a denied permission, a command that failed. Those
// are results the model has to read, so they are answered, not thrown. A THROW
// here therefore means the request itself could not be satisfied: no project
// open (409), a read-only project (409), the session went away. Turning one of
// those into a tool result would feed the model a sentence about a session that
// is not there.
//
// ONE 409 is not that: "a call with this tool_call_id is already in flight"
// (agent/api/exec.py). It says the session is running THIS call right now —
// under another wheel of the same turn, or under the request this window
// dropped when the tunnel healed and the page resumed. The work exists and its
// answer is coming; a throw here ended the turn and marked the tab idle while
// the command kept running with nobody to read it, which is the "could not
// resume the turn" the reader saw. So the client waits and asks again: the
// answer is memoized under (tool_call_id, name, arguments) in the same lock
// that drops the in-flight entry, so the repeat sees either "in flight" or the
// answer itself — never a second run of the tool.
//
// Stop reaches a command that is still running: aborting the request's signal
// sends `POST /api/exec/cancel {tool_call_id}` BEFORE dropping the connection,
// because a client that walks away from a socket cannot kill a process group by
// leaving (a tool that runs a command polls that id; agent/tools/transport.py).
// The exec request itself has no timeout: it can be blocked on a permission
// prompt, and a prompt is answered by a person, not by a clock.
//
// ...and "no timeout" only holds for THIS file's controller. Node's fetch brings
// its own clock — undici's `headersTimeout`, 300 s, counted from the moment the
// request left and reachable by no option of ours. A `trigger` that runs a
// 26-minute sweep is therefore cut on the client at five minutes while the
// session keeps running it: the step rejects with a bare "fetch failed", the
// durable `tool_call` stays unanswered, and the tab paints that call as still
// running for as long as nobody drives the turn again — the field report of a
// trigger "stuck for ten hours" whose command had finished nine and a half
// hours earlier. The answer was never lost (the session memoized it when the
// command ended, agent/api/exec.py); nobody asked again. So a request that was
// never ANSWERED is asked again here, on the same one-id-one-side-effect
// argument the 409 above rests on — the repeat gets either "in flight" or the
// memo, never a second run of the tool. Only silence is retried: a status is the
// session's verdict, an abort is the caller's Stop.
//
// The session is 127.0.0.1 on both sides of the SSH tunnel, so this keeps the
// plain global fetch (ui/net-fetch.js says so).
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const wire = require("./wire");
const CANCEL_TIMEOUT_MS = 10_000; // one tiny JSON call to the same machine
const IN_FLIGHT_POLL_MS = 2_000; // how often to ask again while a call is still running
// How a request that was never ANSWERED is retried, and how far. The first cut
// comes from undici's own 300 s headers timeout (see the header), the next ones
// may come from a hop that dropped an idle socket; the answer is memoized under
// the call's id, so asking again can only ever collect it. The window is
// bounded because a session that is really gone must end the turn (the page's
// "could not reach the session"), and it is generous enough to outlast a long
// call: after a cut the repeat lands in the 409 wait above, which has no bound
// and polls every IN_FLIGHT_POLL_MS until the call ends.
const EXEC_RETRY_MS = 2_000;
const EXEC_RETRY_MAX_MS = 30_000;
const EXEC_RETRY_LIMIT = 5; // consecutive unanswered requests, then the failure is the caller's
const MODES = ["chat", "work"];
/**
 * The session's base URL, normalized. `unknown` in, `string` out: this IS the
 * validator (it throws on a non-URL), so callers' option bags can type `base`
 * as optional without a cast at every call site.
 * @param {unknown} base
 * @returns {string}
 */
function sessionBase(base) {
    if (typeof base !== "string" || !base.trim()) {
        throw new TypeError("tool-client: base is required (http://127.0.0.1:<port>)");
    }
    return base.replace(/\/+$/, "");
}
/**
 * @param {string} url
 * @param {{ method: string, body?: unknown, timeoutMs?: number, signal?: AbortSignal, note?: (line: string) => void }} opts
 * @returns {Promise<any>} the parsed answer (each port below checks its own shape)
 */
async function call(url, { method, body, timeoutMs, signal, note, }) {
    const ctl = new AbortController();
    const started = Date.now();
    const timer = timeoutMs ? setTimeout(() => ctl.abort(), timeoutMs) : null;
    // the caller's Stop and our own timeout are one signal to fetch, and the
    // caller's reason for aborting must survive (a Stop is not a timeout)
    const onAbort = () => ctl.abort(signal && signal.reason);
    if (signal) {
        if (signal.aborted)
            onAbort();
        else
            signal.addEventListener("abort", onAbort, { once: true });
    }
    let r;
    let text;
    try {
        r = await fetch(url, {
            method,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
            signal: ctl.signal,
        });
        text = await r.text();
    }
    catch (e) {
        // The tool call that never came back is the one the turn dies on, and until
        // now it died with node's own sentence (`fetch failed`) and nothing else —
        // no port, no socket code, no wait. See ui/src/host/wire.ts: the whole chain
        // goes in the log line AND in the thrown sentence, because the second one is
        // what the page shows and what the caller retries on.
        const why = wire.describe(e);
        if (typeof note === "function")
            note(wire.failed({ what: method, url, ms: Date.now() - started, err: e }));
        const wrapped = new Error(`${method} ${url}: ${why}`);
        wrapped.cause = e;
        throw wrapped;
    }
    finally {
        if (timer)
            clearTimeout(timer);
        if (signal)
            signal.removeEventListener("abort", onAbort);
    }
    let parsed = {};
    try {
        parsed = text ? JSON.parse(text) : {};
    }
    catch (e) {
        /* a non-JSON answer is reported as the status below */
    }
    if (!r.ok) {
        const why = (parsed && parsed.error) || `${r.status} ${r.statusText}`;
        /** @type {Error & { status?: number, code?: string }} */
        const err = new Error(`${method} ${url} answered ${r.status}: ${why}`);
        err.status = r.status;
        if (parsed && parsed.code)
            err.code = parsed.code;
        throw err;
    }
    return parsed;
}
/**
 * Whether this refusal means "the call you are asking about is still running",
 * which is the one 409 worth waiting on: the session keeps `tool_call_id` in
 * `exec_cancels` for exactly as long as a call with it is on the wire.
 *
 * The session says so in the answer's `code` (agent/api/exec.py), and the same
 * 409 shape carries other refusals — "no project is open", a write refused because
 * another session runs the project — each with its own code. Those are not this
 * one, and a client that recognised them by the sentence would be waiting on a
 * call that was refused.
 *
 * The sentence is still read when NO code arrives: a session on a machine that
 * this client's upgrade has not reached yet answers the older way, and refusing to
 * wait on it would turn a live call into a duplicate one.
 */
function alreadyInFlight(e) {
    if (!e || e.status !== 409)
        return false;
    if (e.code)
        return e.code === "already_in_flight";
    return /already in flight/.test(String(e.message || ""));
}
/**
 * Whether this failure means the request was never answered at all — no HTTP
 * status came back, and it was not the caller's own Stop. That is the one shape
 * worth repeating: the session said nothing about the call, so the call may
 * still be running with its answer waiting for the next ask (`exec_answered`),
 * or it never landed and this is the ask. Both are the same request: same id,
 * same name, same raw arguments.
 *
 * An abort is excluded on purpose: Stop must end the wait, not restart it.
 */
function unanswered(e, signal) {
    if (signal && signal.aborted)
        return false;
    return !(e && e.status);
}
/**
 * Wait before asking again — and give the wait up the moment the caller's Stop
 * arrives. A pause that ignored the abort would leave the turn open on a call
 * nobody is reading, which is the bug this file is fixing.
 */
function pause(ms, signal) {
    return new Promise((resolve, reject) => {
        const stop = () => {
            clearTimeout(timer);
            reject((signal && signal.reason) || new Error("aborted"));
        };
        const timer = setTimeout(() => {
            if (signal)
                signal.removeEventListener("abort", stop);
            resolve();
        }, ms);
        if (signal) {
            if (signal.aborted)
                stop();
            else
                signal.addEventListener("abort", stop, { once: true });
        }
    });
}
/**
 * `note` is where a request that never came back says what the wire said. It is
 * the same sink the log client uses (the run's `say`, i.e. the tunnel log), so a
 * cut tool call and the read that follows it land on one timeline.
 * @param {{ base?: string, mode?: string, cancelTimeoutMs?: number, inFlightPollMs?: number, execRetryMs?: number, execRetryLimit?: number, note?: (line: string) => void }} [opts]
 */
function createToolClient({ base, mode, cancelTimeoutMs = CANCEL_TIMEOUT_MS, inFlightPollMs = IN_FLIGHT_POLL_MS, execRetryMs = EXEC_RETRY_MS, execRetryLimit = EXEC_RETRY_LIMIT, note, } = {}) {
    const root = sessionBase(base);
    if (mode !== undefined && !MODES.includes(mode)) {
        throw new TypeError(`tool-client: mode is ${MODES.join(" or ")}`);
    }
    // The one call whose answer nobody waits for: Stop has already dropped the
    // request, and the point of this is the machine's effect, not its reply.
    async function cancel(tool_call_id) {
        if (typeof tool_call_id !== "string" || !tool_call_id) {
            throw new TypeError("tool-client: cancel needs a tool_call_id");
        }
        return call(`${root}/api/exec/cancel`, {
            method: "POST",
            body: { tool_call_id },
            timeoutMs: cancelTimeoutMs,
        });
    }
    return {
        cancel,
        /**
         * @param {{ call?: any, signal?: AbortSignal }} [opts]
         * @returns {Promise<{ content: string, isError: boolean, diff: string }>}
         */
        async run({ call: one, signal } = {}) {
            if (!one || typeof one !== "object")
                throw new TypeError("tool-client: run needs the call");
            const id = one.id;
            const name = one.name;
            if (typeof id !== "string" || !id)
                throw new TypeError("tool-client: the call has no id");
            if (typeof name !== "string" || !name)
                throw new TypeError("tool-client: the call has no tool name");
            if (typeof one.arguments !== "string") {
                // the raw JSON text is what the execution layer's policy reads; a
                // pre-parsed tree here would be a second shape for the same fact
                throw new TypeError("tool-client: the call's arguments must be the model's raw JSON string");
            }
            const onAbort = () => {
                // send the interrupt on its own connection; the request we are about to
                // drop is the one whose command this has to reach
                cancel(id).catch(() => {
                    /* the call may already have answered: nothing is in flight, nothing to do */
                });
            };
            if (signal) {
                if (signal.aborted)
                    onAbort();
                else
                    signal.addEventListener("abort", onAbort, { once: true });
            }
            let answer;
            try {
                // A call the session says is ALREADY in flight is not a refusal to fix
                // the turn over: it is this same call, running, with its answer coming.
                // Waiting is what keeps the turn honest — the tab stays running, the
                // command stays watched, and when it ends the memo hands the real
                // result to this repeat instead of the tool running twice. The same is
                // true of a request that came back with NOTHING (see `unanswered`): the
                // call may be running with its answer waiting, so it is asked again
                // rather than thrown away — up to EXEC_RETRY_LIMIT cuts in a row, past
                // which the silence is the session's absence and the caller's to see.
                let cuts = 0;
                for (;;) {
                    try {
                        answer = await call(`${root}/api/exec`, {
                            method: "POST",
                            body: { name, arguments: one.arguments, tool_call_id: id, mode },
                            note,
                        });
                        break;
                    }
                    catch (e) {
                        if (alreadyInFlight(e)) {
                            await pause(inFlightPollMs, signal);
                            continue;
                        }
                        if (unanswered(e, signal) && cuts < execRetryLimit) {
                            cuts += 1;
                            // the cut is not the end of the turn: it says which ask it was, so
                            // a report shows a request being cut five times and then the real
                            // failure, instead of one line that could be any of the six
                            if (typeof note === "function")
                                note(`[wire] POST /api/exec cut ${cuts} of ${execRetryLimit}; the same id is asked again`);
                            // doubling, capped: the second ask is the one that lands in the
                            // 409 wait, so this only has to survive a hop's own hiccup
                            await pause(Math.min(execRetryMs * 2 ** (cuts - 1), EXEC_RETRY_MAX_MS), signal);
                            continue;
                        }
                        throw e;
                    }
                }
            }
            finally {
                if (signal)
                    signal.removeEventListener("abort", onAbort);
            }
            if (answer.tool_call_id !== id) {
                // two calls in flight, or an answer to somebody else's question: the
                // loop would write it against this call, so it is a bug worth stopping on
                throw new Error(`tool-client: /api/exec answered tool_call_id ${JSON.stringify(answer.tool_call_id)} for ${JSON.stringify(id)}`);
            }
            if (typeof answer.content !== "string") {
                // an answer without its content is not a tool result: defaulting it to
                // "" would hand the model an empty observation it cannot tell from a
                // tool that said nothing
                throw new TypeError("tool-client: /api/exec must answer {tool_call_id, content, is_error, diff}");
            }
            return {
                content: answer.content,
                isError: Boolean(answer.is_error),
                diff: typeof answer.diff === "string" ? answer.diff : "",
            };
        },
    };
}
module.exports = { createToolClient, CANCEL_TIMEOUT_MS };
