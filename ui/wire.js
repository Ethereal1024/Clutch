// GENERATED FILE — do not edit; edit src/host/wire.ts and run `npm run build:host`.
// source sha256: 1d7167f43e44dbfc12e39480f7aa60da3085427e352af389902fe8a2f651f781

// What a failed call to the far side actually said.
//
// Every layer of this client talks to a machine over one wire — the hop's
// forwarded port, the supervisor on the other end of it — and node's fetch has
// exactly one sentence for a wire that is not there: `fetch failed`. The code,
// the errno, the syscall and the address a reader needs are on the error's
// `cause`, one or two levels down, and every layer above was reporting
// `e.message`, so 0.2.20's sixth field report looked like this:
//
//   [run]   run failed: fetch failed
//   [backend] session … could not be asked about (http://127.0.0.1:44991); keeping the claim
//   [heal]  backend unreachable through the live tunnel (closed)
//
// Three attempts, four sentences, and not one of them names a port, a syscall or
// a socket code — so "the hop is down", "the forward points at a port nobody
// serves any more" and "the supervisor on the far side was reaped" are three
// different machines and the log cannot tell them apart. Nothing in this file
// decides anything: it renders an error (and a call's timing) as ONE line that
// can be placed on the timeline beside the phone's other lines, which is what
// makes a report readable without a reproduction.
//
// The rule it exists to enforce: a layer that reports a failure reports the
// WHOLE failure — the sentence, every `cause` under it, and the fields a socket
// carries — plus where the call was aimed and how long it waited. A bare
// `fetch failed` is a fact about node, not about this app.
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
// Long enough for a real chain (fetch -> SocketError -> Error: read ECONNRESET),
// short enough that one line stays one line in a log a reader scrolls.
const MAX = 400;
const MAX_CAUSE_DEPTH = 4;
// The fields a socket error carries. `name` is left out on purpose: node's own
// `TypeError`/`Error` names say nothing, and undici's `SocketError` already
// appears as the sentence's own prefix.
const FIELDS = ["code", "errno", "syscall", "address", "port"];
function clip(text, max = MAX) {
    const s = String(text == null ? "" : text).replace(/\s+/g, " ").trim();
    return s.length > max ? s.slice(0, max - 1) + "…" : s;
}
// One level of an error, as `Name: message (code=… errno=… …)`.
function one(e) {
    if (e == null)
        return "";
    if (typeof e !== "object")
        return clip(e);
    // `Error` and `TypeError` are the names of node's own two shapes: a fetch that
    // failed is a `TypeError` because undici rejects with one, and printing that
    // in front of "fetch failed" tells a reader nothing they did not have
    const name = typeof e.name === "string" && e.name && e.name !== "Error" && e.name !== "TypeError" ? e.name : "";
    const message = clip((e.message != null && e.message) || "");
    const head = name && message ? `${name}: ${message}` : name || message;
    const fields = [];
    for (const k of FIELDS) {
        const v = e[k];
        // 0 is a real errno? no: errno 0 is "no error", and a port 0 is "chosen by
        // the kernel", neither of which belongs in a report of a failure
        if (v === undefined || v === null || v === "" || v === 0)
            continue;
        fields.push(`${k}=${v}`);
    }
    // AggregateError's own children are the sentences a caller never sees
    // otherwise (a dual-stack connect fails twice: v6 refused, v4 refused)
    if (Array.isArray(e.errors) && e.errors.length) {
        const kids = e.errors.slice(0, 2).map((x) => one(x)).filter(Boolean);
        if (kids.length)
            fields.push(`also: ${kids.join(" | ")}`);
    }
    const tail = fields.length ? ` (${fields.join(" ")})` : "";
    return head ? `${head}${tail}` : tail ? tail.slice(2, -1) : "";
}
// The whole chain, outermost first: `fetch failed <- SocketError: other side
// closed <- Error: read ECONNRESET (code=ECONNRESET errno=-104 syscall=read)`.
//
// A cycle guard matters: an error whose `cause` names itself (a wrapper built
// from a caught value) would otherwise walk until the depth cap on every report,
// and a log line that repeats itself is worse than a short one.
function describe(err) {
    const parts = [];
    const seen = new Set();
    let cur = err;
    let depth = 0;
    while (cur != null && depth < MAX_CAUSE_DEPTH && !seen.has(cur)) {
        seen.add(cur);
        const line = one(cur);
        if (line)
            parts.push(line);
        cur = cur && typeof cur === "object" ? cur.cause : null;
        depth += 1;
    }
    if (cur != null && parts.length)
        parts.push("…");
    return clip(parts.join(" <- ") || "no error text", MAX);
}
// What a reader needs to locate the call: the port the client spoke to (the one
// `[session] forward 127.0.0.1:36411 -> remote :38741` names) and the path. The
// scheme and the host are dropped because they are always http/127.0.0.1 here,
// and the query is dropped because `/api/events?project=…&since=…` is longer than
// everything else on the line.
function where(url) {
    const text = String(url || "");
    try {
        const u = new URL(text);
        return `${u.host}${u.pathname}`;
    }
    catch (e) {
        return clip(text, 80);
    }
}
// A call that never got an answer. `ms` is the time it waited, which is the
// other half of the fact: 3 ms is a port with nothing behind it, 2000 ms is this
// build's own timeout, 30000 ms is a wire that stopped moving.
function failed({ what, url, ms, err }) {
    const label = what || "call";
    const took = typeof ms === "number" && isFinite(ms) ? ` after ${Math.max(0, Math.round(ms))} ms` : "";
    return `[wire] ${label} ${where(url)} FAILED${took}: ${describe(err)}`;
}
// A call that got an answer, said when the caller decides it is worth a line
// (a slow answer, or the first one after a failure). Never said for the ordinary
// 3 ms round trip: a log that records every healthy call buries the one that was
// not — 0.2.20's own ship was 300 KB of ssh2 packet lines around forty
// meaningful ones.
function answered({ what, url, ms, status, note, }) {
    const label = what || "call";
    const took = typeof ms === "number" && isFinite(ms) ? ` in ${Math.max(0, Math.round(ms))} ms` : "";
    const code = typeof status === "number" ? ` answered ${status}` : " answered";
    return `[wire] ${label} ${where(url)}${code}${took}${note ? `: ${clip(note, 160)}` : ""}`;
}
// The threshold a healthy call has to cross to be worth a line. 1000 ms is above
// every ordinary round trip through the hop (2-40 ms on the field reports) and
// below the body timeouts the run's own requests use, so a line at this level
// means the wire, not the request, was slow.
const SLOW_MS = 1000;
function isSlow(ms) {
    return typeof ms === "number" && ms >= SLOW_MS;
}
module.exports = { describe, failed, answered, where, isSlow, SLOW_MS };
