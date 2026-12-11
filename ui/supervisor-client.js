// GENERATED FILE — do not edit; edit src/host/supervisor-client.ts and run `npm run build:host`.
// source sha256: 0dad804f3ecfe2d36d41e5c4639542c53a6b6ed9c0f669e0e8ae898e4bbc2fe1

"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
// Pure HTTP client for the machine supervisor (agent/supervisor.py): probe,
// session start/stop, heartbeat and shutdown. No process management and no
// Electron — every call takes an explicit base URL, so the SAME client drives
// the local supervisor (http://127.0.0.1:SUPERVISOR_PORT) and a remote one
// reached through the SSH tunnel. Consumed by server-bootstrap.js (desktop
// spawn path) and host-core.js (the session-claim state machine).
const os = require("os");
// the client's half of agent/core/procstat.py: the (pid, start tick) a session
// claim names, so the machine that records it can later tell a live window from
// a gone one without trusting a heartbeat (agent/core/lock_reconcile.py)
const procstat = require("./procstat");
// every call below reaches a process on the far side of a hop, and its failure is
// the one thing a reconnect report has to be able to name (ui/src/host/wire.ts)
const wire = require("./wire");
const HEALTH_REQUEST_TIMEOUT_MS = 2000;
// session/start boots a onefile child: cover the supervisor's start timeout
const SESSION_START_TIMEOUT_MS = 35_000;
const HEARTBEAT_INTERVAL_MS = 8000; // << the supervisor's stale window (300s)
// A beat that fails is not a dead session, and a client that could not ASK has
// nothing to say about one. The supervisor reaps a session once STALE_S (300s:
// a phone that went away with a run in flight must find its session still there
// when it comes back) has passed since its LAST beat, so what this client owes
// that contract is a cadence well inside it: a blip that ends in the window is
// survivable by beating again sooner, and the run behind it keeps going. The
// verdict is the supervisor's own answer (200 = it holds it, 404 = it does not);
// silence is doubt and is retried, never reported. Reporting the first missed
// beat — or any silence at all — released (and therefore stopped) a session
// whose task was still running, and the window then re-claimed an empty one: the
// phone's "the task went idle by itself".
const HEARTBEAT_RETRY_MS = 1000; // get a beat in before the far side reaps
async function supervisorProbe(base) {
    // "up" = supervisor shape, "foreign" = another server on the port, "down" = nothing listening
    return (await supervisorIdentity(base)).state;
}
// ---- who answers on the port, not just whether something does ----
// A fixed machine-wide port plus a supervisor that outlives the app is an
// upgrade trap: the NEXT build's app finds the PREVIOUS build's supervisor still
// serving 8890 (its sessions postpone the idle-exit forever) and reuses it, so
// every host-side call — component install, the installed-version table — keeps
// running the code the update just replaced. The app looks upgraded and behaves
// like the release before it, with nothing on screen to say why. Hence /api/health
// answers with the build and the pid (agent/build.py) and the desktop can tell
// "mine" from "my predecessor": this reads that answer, and ensureSupervisor
// retires what is not its own.
//
// `version` is "" for a host too old to name itself (0.1.57 and earlier) — that
// is a mismatch, not a match: an unnamed host is exactly the one an upgrade left
// behind. `pid` is null the same way, and the retirement then falls back to
// asking it to exit (see server-bootstrap.js).
async function supervisorIdentity(base) {
    try {
        const ctl = new AbortController();
        const t = setTimeout(() => ctl.abort(), HEALTH_REQUEST_TIMEOUT_MS);
        try {
            const r = await fetch(`${base}/api/health`, { signal: ctl.signal });
            if (!r.ok)
                return { state: "foreign", version: "", pid: null };
            let body = null;
            try {
                body = await r.json();
            }
            catch {
                return { state: "foreign", version: "", pid: null };
            }
            // the supervisor's own word for "this is a Clutch supervisor" — a session
            // child answers /api/health too, with in_flight and no status
            if (!body || body.status !== "ok")
                return { state: "foreign", version: "", pid: null };
            return {
                state: "up",
                version: typeof body.version === "string" ? body.version.trim() : "",
                pid: Number.isInteger(body.pid) ? body.pid : null,
            };
        }
        finally {
            clearTimeout(t);
        }
    }
    catch {
        return { state: "down", version: "", pid: null };
    }
}
// ---- shared supervisor session HTTP (identical local and behind the tunnel) ----
async function supervisorSessionStart(base, opts = {}) {
    // POST {base}/api/session/start -> {session_id, port}
    const payload = {};
    // The window that is CLAIMING, in the only terms the machine it runs on can be
    // asked about later: (host, pid, start tick). EVERY claim names them, locally
    // and through a tunnel alike — the machine that RECORDS a claim may be another
    // one, but the pid lives on the client's machine, and that is the kernel the
    // owner record's reconciler reads to separate a gone window from a frozen one
    // (agent/core/lock_reconcile.py). A claim that named nothing would be recorded
    // "unclaimed", which nothing may ever free — the 300 s dead end this contract
    // exists to end.
    //
    // It is THIS process (the Electron main / Android host process), not the
    // renderer behind the window: a reload, a crash recovery or a navigation
    // replaces the renderer while the app that owns the session lives on, and the
    // session's watchdog polls this pid once a second (agent/core/claim_watch.py).
    // Naming the renderer would make those routine events look exactly like "the
    // app is gone" and end a live session.
    const me = procstat.identity(process.pid);
    const host = os.hostname();
    if (me && host) {
        payload.claim_host = host;
        payload.claim_pid = me.pid;
        if (me.start)
            payload.claim_start = me.start; // no tick on Windows/macOS: pid+host is what there is
    }
    const say = typeof opts.say === "function" ? opts.say : null;
    const started = Date.now();
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), SESSION_START_TIMEOUT_MS);
    try {
        const r = await fetch(`${base}/api/session/start`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
            signal: ctl.signal,
        });
        if (r.status === 404) {
            return { error: `${base} is not a Clutch supervisor (old shared server?)` };
        }
        if (!r.ok) {
            if (say)
                say(wire.answered({ what: "POST /api/session/start", url: base, ms: Date.now() - started, status: r.status }));
            return { error: `session start failed (${r.status})` };
        }
        const d = await r.json();
        if (say)
            say(wire.answered({ what: "POST /api/session/start", url: base, ms: Date.now() - started, status: 200, note: `session ${d.session_id} on port ${d.port}` }));
        return { sessionId: d.session_id, port: d.port };
    }
    catch (e) {
        // `e.message` here is `fetch failed` and nothing else: the port, the code and
        // the syscall are on `cause`, and this is the call that DECIDES whether a
        // failed reconnect was the far machine's supervisor or this client's wire
        const detail = wire.describe(e);
        if (say)
            say(wire.failed({ what: "POST /api/session/start", url: base, ms: Date.now() - started, err: e }));
        return { error: `session start error: ${detail}` };
    }
    finally {
        clearTimeout(t);
    }
}
// Release one session. AWAITED by callers that are leaving: the quit gate has
// one bounded moment to say "leaving", and a fire-and-forget fetch inside a
// process that is about to exit usually never leaves the queue — the session
// then waits out the claim watchdog (≈1 s, still fine) or, for a remote claim
// nobody can check, the reaper's 300 s.
//
// `leaving: true` is the accelerator, not the judge: the supervisor stops the
// session through its normal SIGTERM ladder so a `released` final gets written.
// Without it the supervisor only ever stops a session whose claiming process the
// kernel PROVES is gone; a live claim (a window that lost one hop, a phone) keeps
// its session. Never rejects: the supervisor may already be gone.
async function supervisorSessionStop(base, sid, { leaving = false, timeoutMs = 2000, say = null } = {}) {
    if (!sid)
        return { ok: true };
    const started = Date.now();
    const note = typeof say === "function" ? say : null;
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeoutMs);
    try {
        const r = await fetch(`${base}/api/session/stop`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ session_id: sid, leaving: !!leaving }),
            signal: ctl.signal,
        });
        // 404 is the supervisor's own "no such session" — the same answer a
        // heartbeat reads as gone, and the release itself: it PROVED it holds
        // nothing of that id. A far side's registry is its own process, so a hop
        // that re-bootstrapped the supervisor leaves every id it held unknown to
        // the new one; read as a refusal, that answer parked the claim forever and
        // the tab sat at "no session there right now" while nothing ran there.
        if (r.status === 404) {
            if (note)
                note(wire.answered({ what: "POST /api/session/stop", url: base, ms: Date.now() - started, status: 404, note: `the supervisor holds nothing of ${sid}` }));
            return { ok: true };
        }
        if (!r.ok && note)
            note(wire.answered({ what: "POST /api/session/stop", url: base, ms: Date.now() - started, status: r.status, note: `session ${sid}` }));
        return { ok: r.ok };
    }
    catch (e) {
        /* supervisor already gone: nothing to tell — but the log says what "gone"
           looked like, because a release that could not be confirmed is what keeps a
           claim parked across every later reconnect */
        const detail = wire.describe(e);
        if (note)
            note(wire.failed({ what: "POST /api/session/stop", url: base, ms: Date.now() - started, err: e }));
        return { ok: false, error: detail };
    }
    finally {
        clearTimeout(t);
    }
}
// One heartbeat, AWAITED: "does this supervisor still hold this session?" —
// three answers, because the question has three fates. TRUE = the session is
// still there — and the beat just told the reaper a window is watching it
// again, so a claim that outlived its tunnel (the session is a process on the
// far host; only this client's forward to it died) can be re-opened instead of
// replaced. FALSE = the supervisor ANSWERED and no longer holds it (its own
// 404 "unknown"): provably gone — the one verdict that may replace a claim.
// NULL = the question could not be asked (no route to the supervisor right
// now). A dead hop is not a dead session, so null is doubt: the claim is kept
// and re-bound when a hop returns, never replaced — replacing it would start a
// second session over the old one's work, which the far host then reports as
// "this project is already open in another window".
// The body of one beat: the session id, and nothing else. Liveness is the whole
// question a beat asks — the far side reads no model endpoint from it (a run's
// model calls happen in THIS process, see llm-client), so a beat that carried
// one would only ever be a stale copy of something nobody should follow.
function beatBody(sid) {
    return { session_id: sid };
}
// The same question, answered whole: `{ state: "alive" | "gone" | "doubt", why,
// ms }`. The claim state machine needs more than the verdict — a doubt it cannot
// name is the one that leaves a slot refused for the rest of the app's life (the
// field report), and "unreachable" alone cannot tell a dead hop from a forward
// pointing at a port nobody serves any more.
async function supervisorSessionAsk(base, sid, opts = {}) {
    if (!sid)
        return { state: "gone", why: "no session id", ms: 0 }; // nothing to re-bind to: gone is the honest answer
    const say = typeof opts.say === "function" ? opts.say : null;
    const started = Date.now();
    try {
        const ctl = new AbortController();
        const t = setTimeout(() => ctl.abort(), HEALTH_REQUEST_TIMEOUT_MS);
        try {
            const r = await fetch(`${base}/api/session/heartbeat`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(beatBody(sid)),
                signal: ctl.signal,
            });
            const ms = Date.now() - started;
            if (r.ok) {
                if (say && wire.isSlow(ms))
                    say(wire.answered({ what: "POST /api/session/heartbeat", url: base, ms, status: r.status, note: `session ${sid} still held` }));
                return { state: "alive", ms };
            }
            if (r.status === 404) {
                // the supervisor looked and holds nothing: the ONE answer that may
                // replace a claim, and the one a report must be able to see
                if (say)
                    say(wire.answered({ what: "POST /api/session/heartbeat", url: base, ms, status: 404, note: `the supervisor holds nothing of ${sid}` }));
                return { state: "gone", why: "the supervisor answered 404 for this session", ms };
            }
            // it answered something that is neither of the two verdicts: name it,
            // because "null" on its own cannot be told from a dead port
            const why = `the supervisor answered ${r.status}`;
            if (say)
                say(wire.answered({ what: "POST /api/session/heartbeat", url: base, ms, status: r.status, note: `session ${sid}` }));
            return { state: "doubt", why, ms };
        }
        finally {
            clearTimeout(t);
        }
    }
    catch (e) {
        // doubt, never a verdict — but the log gets the whole reason. This is the
        // sentence a parked claim is parked on, and until now it was silence.
        const ms = Date.now() - started;
        const why = e && e.name === "AbortError" ? `no answer within ${HEALTH_REQUEST_TIMEOUT_MS} ms` : wire.describe(e);
        if (say)
            say(wire.failed({ what: "POST /api/session/heartbeat", url: base, ms, err: e }));
        return { state: "doubt", why, ms };
    }
}
// TRUE = it holds it, FALSE = it answered and does not, NULL = the question
// could not be asked (see supervisorSessionAsk for the whole answer).
async function supervisorSessionHeartbeat(base, sid, opts = {}) {
    const asked = await supervisorSessionAsk(base, sid, opts);
    // the caller that has to EXPLAIN a doubt gets the same sentence the log got
    if (opts.into && typeof opts.into === "object")
        opts.into.why = asked.why || "";
    if (asked.state === "alive")
        return true;
    if (asked.state === "gone")
        return false;
    return null;
}
// Keep a session alive — and let the SUPERVISOR say when there is nothing left
// to keep alive.
//
// The beat has three answers, and they are not three degrees of the same thing:
//   200      it holds the session — and the beat has just re-armed the far side's
//            reaper window, so a claim that outlived its tunnel can be re-opened
//            instead of replaced;
//   404      it answered, and it holds nothing of that id: the ONE proof there
//            is that may replace a claim (onFail's `state: "gone"`);
//   nothing  the question could not be asked. That is doubt, and doubt is not a
//            verdict: the session is a process on that machine and may be
//            working away behind a dead hop or a stale local forward.
//
// This used to be timed instead: silence for the supervisor's own stale window
// (a copy of the far side's STALE_S) was reported as "provably gone", and the
// caller replaced a claim on that guess — the run in flight ended by a client
// that had only stopped hearing it. The window is a real contract, but it is the
// FAR SIDE's to keep: it reaps a session whose beats stopped arriving, and the
// answer to the client's next beat is then a 404 — the same verdict, one round
// trip later instead of one guess early.
function startSupervisorHeartbeat(base, sid, onFail, opts = {}) {
    const log = typeof opts.log === "function" ? opts.log : () => { };
    let stopped = false;
    let timer = null;
    let doubtingSince = 0; // when the current run of unasked beats began (0 = none)
    let lastGood = 0; // when the supervisor last said it holds this session
    let lastWhy = ""; // what the last beat that got no answer actually said
    async function beat() {
        const started = Date.now();
        try {
            const ctl = new AbortController();
            const t = setTimeout(() => ctl.abort(), HEALTH_REQUEST_TIMEOUT_MS);
            try {
                const r = await fetch(`${base}/api/session/heartbeat`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(beatBody(sid)),
                    signal: ctl.signal,
                });
                // the supervisor's own "I hold nothing of that id" — a fact, and the only
                // answer that may replace a claim; anything else is not an answer
                if (r.status === 404)
                    return false;
                if (r.ok)
                    return true;
                // it answered something, and that something is not a verdict: name it,
                // because "null" on its own cannot be told from a dead port
                lastWhy = wire.answered({ what: "POST /api/session/heartbeat", url: base, ms: Date.now() - started, status: r.status, note: `session ${sid}` });
                return null;
            }
            finally {
                clearTimeout(t);
            }
        }
        catch (e) {
            // never throw: the caller is a timer. But the reason this beat got no
            // answer is the whole point of the report — a 3 ms ECONNREFUSED on the
            // forwarded port and a 2000 ms dead wire are two different machines.
            lastWhy = wire.failed({ what: "POST /api/session/heartbeat", url: base, ms: Date.now() - started, err: e });
            return null;
        }
    }
    async function tick() {
        timer = null;
        if (stopped)
            return;
        const answered = await beat();
        if (stopped)
            return;
        if (answered === true) {
            if (doubtingSince)
                log(`[backend] the supervisor answered again after ${Date.now() - doubtingSince} ms`);
            doubtingSince = 0;
            lastGood = Date.now();
            timer = setTimeout(tick, HEARTBEAT_INTERVAL_MS);
            return;
        }
        if (answered === false) {
            // the supervisor looked and holds nothing: the ONE verdict that ends a claim
            if (onFail)
                onFail({ state: "gone", why: "the supervisor no longer holds this session" });
            return;
        }
        // doubt: nothing was answered, so nothing is known. Keep the claim and keep
        // asking — the far side's own reaper decides, and its next answer says so.
        if (!doubtingSince) {
            doubtingSince = Date.now();
            // ONE line, with the whole reason and how long ago the last real answer
            // was: this is the sentence a parked claim sits on for the rest of the
            // report, and 0.2.20 printed it without a port, a code or a wait —
            const since = lastGood ? `; last good answer ${Math.round((doubtingSince - lastGood) / 1000)} s earlier` : "; no good answer yet";
            log(`[backend] session ${sid} could not be asked about (${wire.where(base)})${since}; keeping the claim and retrying: ${lastWhy || "no reason recorded"}`);
        }
        timer = setTimeout(tick, HEARTBEAT_RETRY_MS);
    }
    timer = setTimeout(tick, HEARTBEAT_INTERVAL_MS);
    return {
        stop: () => {
            stopped = true;
            if (timer)
                clearTimeout(timer);
            timer = null;
        },
    };
}
// Free a lock whose claiming window this MACHINE has proven gone.
//
// The one act a client can perform on a claim it did not take. A lock is freed by
// the host that holds it (agent/core/project_lock.py — the kernel lock is the
// host's), so this POSTs to that host's supervisor, and what makes it legal is
// the `witness`: the CLAIMANT MACHINE's own answer about the window named in the
// lock's record ({host, pid, start}). The far side compares it with the record
// field by field (agent/core/lock_reconcile.py witnessed) and refuses anything
// that does not name that very process, so a witness about a live window — or
// about a pid recycled onto a stranger — frees nothing. The verdict comes back
// whole ({project, before, revoked, why}) because a button that reports "done"
// without having done it is the bug this path exists to end.
async function supervisorReclaimLock(base, project, witness) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), HEALTH_REQUEST_TIMEOUT_MS);
    try {
        const r = await fetch(`${base}/api/locks/reclaim`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ project, witness }),
            signal: ctl.signal,
        });
        if (!r.ok)
            return { error: `reclaim failed (${r.status})` };
        let body = null;
        try {
            body = await r.json();
        }
        catch {
            return { error: "reclaim answered nothing readable" };
        }
        if (!body || typeof body !== "object")
            return { error: "reclaim answered nothing readable" };
        return body;
    }
    catch (e) {
        return { error: `reclaim error: ${(e && e.message) || e}` };
    }
    finally {
        clearTimeout(t);
    }
}
// Ask a supervisor to exit once its sessions are gone. AWAITED where it matters
// (the quit gate): the supervisor kills what is still running before arming its
// idle exit, so this POST is the last chance for a session the client could not
// release per-session to stop holding its .clc lock. Never rejects: it may
// already be gone, and there is nobody left to tell.
async function supervisorShutdown(base, { timeoutMs = 2000 } = {}) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeoutMs);
    try {
        const r = await fetch(`${base}/api/shutdown`, { method: "POST", signal: ctl.signal });
        return { ok: r.ok };
    }
    catch (e) {
        return { ok: false, error: e && e.message }; /* best effort */
    }
    finally {
        clearTimeout(t);
    }
}
module.exports = {
    supervisorProbe,
    supervisorIdentity,
    supervisorSessionStart,
    supervisorSessionStop,
    supervisorSessionHeartbeat,
    supervisorSessionAsk,
    startSupervisorHeartbeat,
    supervisorReclaimLock,
    supervisorShutdown,
};
