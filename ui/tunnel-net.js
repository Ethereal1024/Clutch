// GENERATED FILE — do not edit; edit src/host/tunnel-net.ts and run `npm run build:host`.
// source sha256: 098df18b76c1e48534f9863e60e574eb3eceaaffb4cb0e0557cc4e74ff6e5e87

"use strict";
// loopback plumbing — free ports, listening sockets, health polls
//
// Everything here talks to 127.0.0.1 only. It is the client end of the
// tunnel, not the ssh client: a free port for the forward, a socket to
// listen on it, and the polls that decide whether what answers on a port is
// a Clutch supervisor, a legacy shared server, or nothing at all. The
// connect flow is the only caller, and it never looks inside.
Object.defineProperty(exports, "__esModule", { value: true });
const http = require("http");
const net = require("net");
function freePort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.on("error", reject);
        srv.listen(0, "127.0.0.1", () => {
            const port = srv.address().port;
            srv.close(() => resolve(port));
        });
    });
}
function listen(srv, port) {
    return new Promise((resolve, reject) => {
        srv.once("error", reject);
        srv.listen(port, "127.0.0.1", () => {
            srv.removeListener("error", reject);
            resolve();
        });
    });
}
// The health poll, and — just as important — WHICH "no" it got. "Nothing
// answers" has three shapes on this wire and they call for three different
// answers: a REFUSAL is a local port nobody listens on (the forward is gone:
// re-open it now), a TIMEOUT is a listener that took the connection and never
// answered (a slow or blocked wire: a question, worth one patient re-ask), and
// running out of budget is the deadline. A caller that only gets a boolean has
// to treat the first and the second the same way, which is how a healer that
// could not hear an answer over a lossy link closed a listener that live
// streams were speaking through.
//
// `requestMs` is how long ONE attempt may take before it is abandoned. It
// defaults to the tight 2 s of a cold connect and is raised by the healer: a
// single lost retransmission on a mobile link outlives 2 s, and the answer that
// arrives at 2.4 s is the far side being fine.
//
//   "ok"       it answered
//   "refused"  the connection was refused: no listener on the local port
//   "timeout"  accepted and never answered before `requestMs`
//   "closed"   the attempt failed another way (a reset, a torn pipe, no route)
//   "deadline" the budget ran out before any of the above settled the question
function probeServer(url, timeoutMs, requestMs = 2000) {
    return new Promise((resolve) => {
        const deadline = Date.now() + timeoutMs;
        let kind = "deadline";
        let settled = false;
        const finish = (up) => {
            if (settled)
                return;
            settled = true;
            resolve({ up, kind: up ? "ok" : kind });
        };
        const tick = () => {
            if (settled)
                return;
            if (Date.now() > deadline)
                return finish(false);
            let answered = false;
            const req = http.get(url, (res) => {
                answered = true;
                res.resume();
                finish(true);
            });
            req.on("error", (e) => {
                if (answered || settled)
                    return;
                // a destroyed request reports a reset; the reason was the clock above
                if (kind !== "timeout")
                    kind = e && e.code === "ECONNREFUSED" ? "refused" : "closed";
                if (Date.now() > deadline)
                    return finish(false);
                setTimeout(tick, 500);
            });
            req.setTimeout(requestMs, () => {
                kind = "timeout";
                req.destroy();
            });
        };
        tick();
    });
}
function waitForServer(url, timeoutMs, requestMs = 2000) {
    return probeServer(url, timeoutMs, requestMs).then((r) => r.up);
}
function httpGetBody(url, timeoutMs) {
    return new Promise((resolve, reject) => {
        const req = http.get(url, (res) => {
            let body = "";
            res.setEncoding("utf8");
            res.on("data", (d) => (body += d));
            res.on("end", () => resolve(body));
        });
        req.on("error", reject);
        req.setTimeout(timeoutMs, () => req.destroy(new Error("timeout")));
    });
}
// Supervisor: {"status":"ok"} → "up"; legacy shared server → "foreign"; dead port → "down"
async function probeSupervisorShape(base) {
    try {
        const body = await httpGetBody(base + "/api/health", 3000);
        return String(body).includes('"status"') ? "up" : "foreign";
    }
    catch {
        return "down";
    }
}
// ---- a clock that lets a caller stop WAITING without failing the work --------
//
// The hop's own gates all carry clocks of their own (waitForServer, the reverse
// forward's bind, tunnel-remote's exec budget), and together they were read as
// "a connect always answers". It is not true, because the awaits are not all of
// that kind: they are promises from modules that do not all take a deadline —
// a channel open on a wire that is going away, a claim behind the hop, a
// listener that never reports. An attempt waiting on one of those does not fail;
// it just never returns, and everything upstream of it is written as if it will
// (the page's "connecting…", the ladder's inFlight).
//
// So the whole attempt gets a clock, and this is it: `touch()` on every sign of
// life (a stage, an upload chunk, a gate that passed), and `expired` resolves
// exactly once with the reason when a stretch of silence — or the attempt's
// absolute ceiling — runs out. The caller decides what an expired attempt MEANS
// (tunnel-connect.ts gives up on it and releases its wire); the clock only
// counts.
//
// Node timers are unref'd: a ceiling that is hours away must not be the reason a
// host process refuses to exit.
function settleClock(stallMs, ceilingMs) {
    let timer = null;
    let ceiling = null;
    let why = "";
    let resolve = null;
    const expired = new Promise((r) => (resolve = r));
    const park = (t) => {
        if (t && typeof t.unref === "function")
            t.unref();
        return t;
    };
    const fire = (w) => {
        if (why)
            return;
        why = w;
        if (timer)
            clearTimeout(timer);
        if (ceiling)
            clearTimeout(ceiling);
        timer = null;
        ceiling = null;
        resolve(w);
    };
    const touch = () => {
        if (why)
            return;
        if (timer)
            clearTimeout(timer);
        timer = park(setTimeout(() => fire("stalled"), stallMs));
    };
    ceiling = park(setTimeout(() => fire("timeout"), ceilingMs));
    touch();
    return {
        expired,
        touch,
        stop: () => {
            if (timer)
                clearTimeout(timer);
            if (ceiling)
                clearTimeout(ceiling);
            timer = null;
            ceiling = null;
        },
        why: () => why,
    };
}
// ---- a local socket joined to a far stream: one end dies, both die ----------
//
// Both forwards in this tree are this shape: a local listener accepts a request,
// ssh2 hands back a channel to the far port, and the two are piped together. What
// a pipe does NOT do is own its ends. When the far side has been reaped — a
// supervisor dropping a session whose 120 s lease lapsed while the phone was
// frozen — the stream still accepts a write and answers EPIPE as an 'error'
// EVENT: thrown at the PROCESS, not at the request that caused it, so the host
// dies with no sentence in the log while the request's own socket stays open with
// nothing reading it. Wiring both ends ends the pair on the first close or error
// in either direction, so the request fails on its own socket and the host lives.
function joinSocket(sock, stream) {
    const end = () => {
        if (sock && typeof sock.destroy === "function")
            sock.destroy();
        if (stream && typeof stream.destroy === "function")
            stream.destroy();
    };
    for (const s of [sock, stream]) {
        if (!s || typeof s.on !== "function")
            continue;
        s.on("error", end);
        s.on("close", end);
    }
    sock.pipe(stream).pipe(sock);
    return end;
}
module.exports = {
    freePort,
    listen,
    waitForServer,
    probeServer,
    probeSupervisorShape,
    settleClock,
    joinSocket,
};
