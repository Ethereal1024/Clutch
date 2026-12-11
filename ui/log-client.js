// GENERATED FILE — do not edit; edit src/host/log-client.ts and run `npm run build:host`.
// source sha256: 7419e4e3354ac9a6b551c33835eebb1879f8ca1fdc39363a8458358e5f31fe34

// The session machine's .clc, seen from here: ui/run.js's log ports over HTTP (P2).
//
// The loop and the compactor (ui/run.js, ui/compaction.js) speak one vocabulary:
//
//   read()             -> {items, windowBytes, cprStart, lastCompaction}
//   append(event)      -> the event AS PERSISTED (it carries `log_offset`)
//   slideWindow(off)   -> persist a new window start (a header write)
//
// The execution layer's endpoints (agent/api/log.py) answer the same three
// facts in the wire's own shape. This file is the ONE place the two shapes meet,
// and it adds exactly one thing: `POST /api/log` answers `{offset, event}` —
// the stamp BESIDE the record, because the record's fields are the line on disk
// and the offset is where that line starts — while the loop wants the stamp ON
// the record (`written.log_offset`, which is what compaction slides to). Folding
// it here keeps the .clc's own shape untouched and the loop free of the wire.
//
// Nothing is cached and nothing is retried. A read is the log as it is right
// now (the loop re-reads every step: a cached copy would be a second truth whose
// tail a `kill -9` loses), and a failed read is an ERROR, never an
// empty log — an empty log reads as "the turn finished", which is the one wrong
// answer a lost connection could produce (I3: no degradation).
//
// The session is 127.0.0.1 on both sides of the SSH tunnel, so these calls keep
// the plain global fetch (ui/net-fetch.js says so); a proxy belongs to the
// machine, and a hop to our own loopback is not one.
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
// whether this process was RUNNING during the silence a deadline just measured —
// the one fact a timer cannot report (see loop-watch)
const loopWatch = require("./loop-watch");
// one line for a call that did not happen, with the socket's own words in it:
// node says `fetch failed` and hides ECONNRESET/errno/syscall on `cause`
const wire = require("./wire");
// A read is the resident window (up to the model's context), a few hundred KB at
// worst, over loopback or a tunnel. Long enough for a bad link, short enough that
// a dead session does not hang a turn forever.
const LOG_TIMEOUT_MS = 60_000;
/**
 * The session's base URL, normalized. `unknown` in, `string` out: this IS the
 * validator (it throws on a non-URL), so the gate can type the callers' option
 * bags as optional without a cast at every call site.
 * @param {unknown} base
 * @returns {string}
 */
function sessionBase(base) {
    if (typeof base !== "string" || !base.trim()) {
        throw new TypeError("log-client: base is required (http://127.0.0.1:<port>)");
    }
    return base.replace(/\/+$/, "");
}
/**
 * One JSON call to the session, with the host's own sentence on a refusal.
 * Every endpoint here answers `{error: …}` (with an optional `code`) when it
 * refuses; that sentence is what the caller shows, and a bare status code would
 * leave the host guessing which refusal it got.
 *
 * The budget is a statement about the SESSION, so it may only be spent while this
 * process is running. A phone the system froze for six minutes comes back with
 * the answer's bytes already in the tunnel's buffer, and the expired timer fires
 * before the readable does — which is how a turn that had its answer in hand was
 * failed with `GET …/api/log: no answer within 60000ms` (0.2.12, on the device).
 * So the first question on expiry is whose silence it was: a loop-watch span that
 * covers it re-arms the deadline and says so, and only a silence the session
 * really kept becomes the error below.
 *
 * @param {string} url
 * @param {{ method: string, body?: unknown, timeoutMs: number, loop?: any, note?: (line: string) => void }} opts
 * @returns {Promise<any>} the parsed answer (the endpoints' own shapes are
 *   checked by each port below, where the port's contract lives)
 */
async function call(url, { method, body, timeoutMs, loop, note, }) {
    const ctl = new AbortController();
    // the stamp the budget is measured from, and what every re-arm moves to "now"
    let since = Date.now();
    // ...and the stamp the FAILURE is measured from: a re-arm must not make a
    // request that waited 40 s look like one that waited 3 s
    const started = since;
    let timer = null;
    const arm = () => {
        timer = setTimeout(() => {
            const silence = Date.now() - since;
            const held = loopWatch.suspensionHeld(loop, since, silence);
            if (held > 0) {
                if (typeof note === "function") {
                    note(`the engine was not running for ${loopWatch.describe(held)} of the last ` +
                        `${loopWatch.describe(silence)}: the request's silence was not the session's, waiting again`);
                }
                since = Date.now();
                arm();
                return;
            }
            ctl.abort();
        }, timeoutMs);
    };
    arm();
    let r;
    let text;
    try {
        r = await fetch(url, {
            method,
            headers: body === undefined ? undefined : { "Content-Type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: ctl.signal,
        });
        text = await r.text();
    }
    catch (e) {
        // The one place the run's own requests record what the wire said. Before
        // this, every layer above rethrew `e` and the tunnel log got the word
        // `fetch failed` and nothing else — no port, no code, no syscall — so the
        // field report of 0.2.20 could not say whether the hop was down, the forward
        // pointed at a dead port, or the far side had closed the socket.
        const why = ctl.signal.aborted
            ? `no answer within ${timeoutMs}ms`
            : wire.describe(e);
        if (typeof note === "function")
            note(wire.failed({ what: method, url, ms: Date.now() - started, err: ctl.signal.aborted ? why : e }));
        if (ctl.signal.aborted)
            throw new Error(`${method} ${url}: ${why}`);
        // the same words for the caller: the page draws this sentence, and a run that
        // failed has to be able to say WHERE it could not reach its session
        const err = new Error(`${method} ${url}: ${why}`);
        err.cause = e;
        throw err;
    }
    finally {
        clearTimeout(timer);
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
        // the refusal's two machine-readable facts ride ON the Error: `status` is
        // always there, `code` only when the session named one ("read_only",
        // "not_durable", "project_open_conflict"). Annotated rather than classed so
        // the caller's `e.status` / `e.code` is checked instead of guessed.
        const err = new Error(`${method} ${url} answered ${r.status}: ${why}`);
        err.status = r.status;
        if (parsed && parsed.code)
            err.code = parsed.code;
        throw err;
    }
    return parsed;
}
/**
 * The loop's three ports, over that.
 *
 * `loop` is the host's own watcher unless a caller says otherwise: `undefined`
 * asks `loopWatch.shared()`, and `null` turns the question off (a harness, a
 * one-shot script — no evidence is not evidence of a freeze). `note` is where the
 * one sentence about a re-armed budget goes.
 */
function createLogClient({ base, timeoutMs = LOG_TIMEOUT_MS, loop = loopWatch.shared(), note, } = {}) {
    const root = sessionBase(base);
    return {
        async read() {
            const body = await call(`${root}/api/log`, { method: "GET", timeoutMs, loop, note });
            if (!Array.isArray(body.items) || typeof body.windowBytes !== "number" || typeof body.cprStart !== "number") {
                throw new TypeError("log-client: GET /api/log must answer {items, windowBytes, cprStart, lastCompaction}");
            }
            return body;
        },
        async append(event) {
            if (!event || typeof event !== "object" || typeof event.type !== "string") {
                throw new TypeError("log-client: append needs an event with a type");
            }
            const body = await call(`${root}/api/log`, { method: "POST", body: { event }, timeoutMs, loop, note });
            if (!body.event || typeof body.event !== "object" || typeof body.offset !== "number") {
                throw new TypeError("log-client: POST /api/log must answer {offset, event}");
            }
            return { ...body.event, log_offset: body.offset };
        },
        async slideWindow(offset) {
            if (typeof offset !== "number" || !Number.isFinite(offset)) {
                throw new TypeError("log-client: slideWindow needs a byte offset");
            }
            const body = await call(`${root}/api/log/window`, { method: "POST", body: { offset }, timeoutMs, loop, note });
            if (typeof body.cprStart !== "number" || typeof body.windowBytes !== "number") {
                throw new TypeError("log-client: POST /api/log/window must answer {cprStart, windowBytes}");
            }
            return body;
        },
    };
}
module.exports = { createLogClient, LOG_TIMEOUT_MS };
