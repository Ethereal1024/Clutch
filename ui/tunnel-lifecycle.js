// GENERATED FILE — do not edit; edit src/host/tunnel-lifecycle.ts and run `npm run build:host`.
// source sha256: b9abeaa0bf1453bf318394be2303a4ff2ac0354fb199a7b51fc0a341ff39fd49

"use strict";
// teardown, the per-window session forwards, and self-healing
//
// stopTunnel is the one door the connection is closed through, and the
// session forwards each window opens die with it. Healing exists because the
// far side can die while the ssh hop stays up — and, just as often, because
// THIS end's forward can die while the far side is fine (a phone that froze
// in the background comes back with stale local ports and a far host that
// never noticed). The two must not be confused: restarting the far server is
// a `pkill` of every session child with it, which ends runs in flight. So a
// failed poll is answered by asking the far host itself first (over exec, a
// second path the forward does not share), and a still-serving far host is
// never touched — its forward is rebound instead. If even that fails, announce
// the end: the renderer must never keep posting into a port nobody serves.
Object.defineProperty(exports, "__esModule", { value: true });
const net = require("net");
const { tunnelLog, tunnelId, HEAL_INTERVAL_MS, REMOTE_API_PORT } = require("./tunnel-core");
const { freePort, listen, waitForServer, probeServer, joinSocket } = require("./tunnel-net");
const remoteShell = require("./remote-shell");
// ---- the `forward` author (journal.ts) --------------------------------------
//
// `hop` says the way to the machine is up; that says nothing about the LOCAL
// listener that actually carries the traffic, and the field knows the gap: a
// hop announced `up` 13 s before its local forward existed. Two listeners make
// up the route, each with its own lifetime — the hop's supervisor forward (one
// per hop) and each slot's session forward (one per claimed slot). Both are
// opened and closed HERE (`establishForwardAndHealth` opens the supervisor's
// through this module, `openSessionForward` is this module's own), so the
// forward is the one author that knows whether a route is listening and why it
// stopped.
//
// The journals are INJECTED (setRouteJournalSource), exactly as the hop's are:
// this module may not require host-core (host-core -> executors -> ssh-tunnel is
// the direction). The shell hands over `hostCore.routeJournals`, which picks
// every slot bound to the MACHINE the listener serves — by executor id, never
// by URL: after a redial the old URL names the dead port the new listener
// replaced.
let routeJournalSource = null;
// The generation of the route facts this module writes. Process-wide, not per
// hop: a slot can be re-bound across machines, and a late `closed` from an older
// listener must be dropped by the journal (journal.ts `epoch`) rather than
// folded over the route that replaced it.
let routeEpoch = 0;
function setRouteJournalSource(fn) {
    routeJournalSource = typeof fn === "function" ? fn : null;
}
// One route statement, to the journals that ride that listener. `journals` is
// the slot's own document for a session forward; the supervisor's forward is
// addressed by machine through the injected source (a hop that lost its URL has
// no URL to filter by, only its target).
function emitRoute(info, value, cause, journals, epoch) {
    const ident = { target: info.target };
    if (info.url)
        ident.url = String(info.url);
    if (info.via)
        ident.via = String(info.via);
    let list = journals;
    if (!list || !list.length) {
        if (!routeJournalSource || info.target !== "supervisor")
            return;
        try {
            list = routeJournalSource(info) || [];
        }
        catch (e) {
            return; // a document that cannot be found is not the listener's problem
        }
    }
    for (const journal of list) {
        if (!journal || typeof journal.writer !== "function")
            continue;
        try {
            journal.writer("forward").emit(value, { ident, cause, epoch });
        }
        catch (e) {
            /* display only: the listener is what it is, whether or not a page hears */
        }
    }
}
// A session route whose forward is THIS machine's own loopback (nothing is
// opened: the session already listens here). The identity forward of the local
// executor calls this so a local slot states `route:session` as loudly as a
// tunnelled one — "bound with no route" must mean something is wrong, not that
// no listener was ever needed.
function openSessionRoute(url, via, journal) {
    const epoch = ++routeEpoch;
    const info = { target: "session", url: String(url), via: via == null ? null : String(via) };
    emitRoute(info, "listening", "opened", journal ? [journal] : null, epoch);
    let closed = false;
    return () => {
        if (closed)
            return;
        closed = true;
        emitRoute(info, "closed", "released", journal ? [journal] : null, epoch);
    };
}
// ---- the instance ----
// One bound tunnel's teardown, session forwards and healing. The state, the wire
// and the far side's bootstrap all come from `ctx`, and the exec bridge is this
// hop's own row (exec-bridge keys it by tunnel id) — so a heal on one tunnel can
// never touch another's server or another's port.
function attach(ctx) {
    // (the body below keeps the module's own indentation: this move lifted it whole,
    // and re-indenting 300-800 lines would have rewritten a diff whose point is that
    // nothing in them changed)
    const state = ctx.st;
    const { remoteExec } = ctx.remote;
    const { startCommand, stopSupervisor, remoteServingState, remoteRunsInFlight } = ctx.bootstrap;
    const stopExecBridge = () => ctx.bridge.stop();
    // ---- the two listeners' statements (journal.ts `route`) --------------------
    //
    // `routeOpen` on the state is the supervisor forward this hop last announced as
    // listening ({ url, via, epoch }), and `sessionRoutes` is the same record for each
    // slot's session forward, keyed by its server. Both are kept so a close can name
    // the listener it closed — with the machine it served — even after the teardown
    // cleared state.target and state.currentUrl.
    const sessionRoutes = new Map();
    // Which machine a listener serves, in the same key space executors and bindings
    // use (tunnelId). Read LIVE: a hop that has lost its target still answers for the
    // id it was named with, and a state nobody has named says so instead of inventing
    // a host.
    function routeWhere() {
        const t = state.target;
        if (t && t.host)
            return tunnelId(t.host, t.user, t.port);
        if (state.id)
            return String(state.id);
        return "the window's own tunnel";
    }
    function openSupervisorRoute(url) {
        const epoch = ++routeEpoch;
        const via = routeWhere();
        state.routeOpen = { url: String(url), via, epoch };
        emitRoute({ target: "supervisor", url: state.routeOpen.url, via }, "listening", "opened", null, epoch);
    }
    function closeSupervisorRoute(cause) {
        const open = state.routeOpen;
        if (!open)
            return;
        state.routeOpen = null;
        emitRoute({ target: "supervisor", url: open.url, via: open.via }, "closed", cause, null, open.epoch);
    }
    function closeSessionRoute(srv, cause) {
        const rec = sessionRoutes.get(srv);
        if (!rec)
            return;
        sessionRoutes.delete(srv);
        emitRoute({ target: "session", url: rec.url, via: rec.via }, "closed", cause, rec.journal ? [rec.journal] : null, rec.epoch);
    }
    // `notify` is for teardowns the RENDERER did not ask for. Its own disconnect
    // (the SSH picker, window close) is caller-managed: the renderer clears its
    // flag and re-claims a local session itself, in the same turn. A teardown it
    // does NOT know about must be announced, because until then it keeps talking
    // to a port nobody serves: the SSE stream ends silently (the window shows a
    // run that is not there) and Stop posts the cancel into nothing while the
    // remote session keeps running -- unreachable, and unable to be stopped.
    //
    // `verdict` is WHY, when the caller knows: the healer's own last round (code +
    // sentence). It rides along to the window so the dialog can name the failure the
    // log recorded instead of the generic "lost the remote connection" — a wire that
    // died on its own has no verdict to give, and that is an honest null.
    async function stopTunnel(notify = false, verdict = null) {
        tunnelLog("[disconnect] stopTunnel");
        // WHICH hop this is, and which URL it was serving, read BEFORE the teardown
        // clears them: an end notification that cannot name its own tunnel makes every
        // other tunnel's windows drop a claim that is still serving (main.js releases
        // the forwards whose `tunnelUrl` is this one).
        const endedId = state.id;
        const endedUrl = state.currentUrl;
        stopHealing();
        // the listener dies before its socket does, and says so in its own words
        closeSupervisorRoute("hop-down");
        if (state.localSrv) {
            state.localSrv.close();
            state.localSrv = null;
        }
        for (const srv of state.sessionForwards) {
            closeSessionRoute(srv, "hop-down");
            try {
                srv.close();
            }
            catch (e) {
                /* already closed */
            }
        }
        state.sessionForwards = new Set();
        // null the global before end() so a stale 'end' cannot clear a newer client
        const cur = state.sshClient;
        if (cur) {
            state.sshClient = null;
            cur.end();
        }
        state.target = null; // the hop's host dies with the hop
        state.currentUrl = null;
        if (state.sftpHandle) {
            state.sftpHandle = null;
        }
        stopExecBridge();
        // …and the hop's own announcement: whoever is waiting for this machine to come
        // up must hear that it is not there any more, or it waits out its budget for a
        // fact that has already been decided. Unconditional, and separate from the loss
        // notification below: a teardown the renderer ASKED for is not a loss (nothing
        // to drop, no dialog), and it is still a hop that is gone.
        announceHop();
        // intentional disconnects are caller-managed; an unexpected death (the ssh
        // 'end' event) and a teardown the caller flags both notify
        if (notify)
            notifyEnd(endedId, endedUrl, verdict);
    }
    // The one announcement of an end, and the only place a listener hears it: which
    // hop, which URL it was serving, and WHY when the caller had a verdict (the
    // healer's last round). The three travel together because they answer three
    // different questions — which claims to drop, which forward died, and what to tell
    // the user — and a listener that had to ask for the third elsewhere would be
    // guessing at the thing this file just decided.
    function notifyEnd(id = state.id, url = null, verdict = null) {
        if (state.wasDisconnected)
            return; // both stopTunnel and the ssh 'end' event fire; emit once
        state.wasDisconnected = true;
        for (const cb of state.endListeners) {
            try {
                cb(id, url, verdict);
            }
            catch (e) {
                /* listener errors are non-fatal */
            }
        }
    }
    function onTunnelEnd(cb) {
        state.endListeners.add(cb);
        return () => state.endListeners.delete(cb);
    }
    // ---- what this hop IS ----
    //
    // Three states, not two. A hop that is dialling has an ssh client and no URL yet,
    // and calling that "active" is the proxy this whole channel exists to remove: every
    // reader of `active` (the picker's "is this machine usable?", the ladder's isUp, the
    // executor's capabilities, the outage dialog's "is the tunnel up?") then answers yes
    // about a connection that cannot serve anything — a failed auth included, since the
    // client object existed before sshd ever spoke. `up` means the gates PASSED: this
    // hop's forward is listening and a supervisor answered through it.
    function hopState() {
        if (!state.sshClient)
            return "down";
        return state.currentUrl ? "up" : "dialling";
    }
    // The one answer about this hop, in the shape every caller reads. `active` keeps
    // its name for the call sites that predate the tri-state and now means the honest
    // thing (`up`); `lastOk` is when this hop last did something successfully, so a
    // caller can tell "up, and answering" from "up, and nothing has happened since".
    function tunnelStatus() {
        const up = hopState();
        return {
            state: up,
            active: up === "up",
            lastOk: state.lastOk || null,
            url: state.currentUrl,
            // WHICH host the live hop is for. Without it the page can only ask "is
            // anything up?", and a hop to another host answering that question is how a
            // window ends up ticked as connected over somebody else's file system (see
            // tunnel-connect's reuse gate). It is also what lets a connect that lost the
            // wire to a concurrent attempt tell "that attempt landed for ME" from
            // "something else is up".
            target: state.target ? { host: state.target.host, user: state.target.user, port: state.target.port } : null,
            // the exec bridge a client plugin may post to; null with no live tunnel.
            // Asked of the bridge itself: it owns its port, and a rebind replaces the
            // server rather than rewriting a field the status would have to remember to
            // read.
            execBridge: state.sshClient && ctx.bridge.port() ? "http://127.0.0.1:" + ctx.bridge.port() : null,
        };
    }
    // Somebody applied, successfully, on this hop: a gate, a patient re-ask, an exec
    // over the bridge. Recorded next to the status it is the evidence for — the same
    // move supervisor.py makes when it asks `poll()` instead of a timer.
    function noteOk(what) {
        state.lastOk = Date.now();
        if (what)
            tunnelLog(`[hop] ok: ${what}`);
    }
    // ---- and who hears it ----
    //
    // The counterpart of onTunnelEnd, on a different question. An end is a LOSS a
    // window acts on (drop the claim, raise the dialog); a hop coming UP — or moving
    // from dialling to up, or being named — is the answer somebody is WAITING for, and
    // without it every such wait is a poll with a deadline that turns "slow" into
    // "failed" (the page's hopLandedFor and resolveApiBase both were). The listener is
    // registered per state (tunnel-core's hopListeners) and forwarded by ssh-tunnel to
    // one aggregate callback, exactly as the end listeners are.
    //
    // announceHop is idempotent by construction: it says what the hop IS NOW and does
    // nothing when that is what it said last time. So a call site can announce
    // wherever something might have changed without having to know whether it did.
    function announceHop() {
        const now = {
            id: state.id,
            state: hopState(),
            active: hopState() === "up",
            url: state.currentUrl,
            target: state.target ? { host: state.target.host, user: state.target.user, port: state.target.port } : null,
        };
        const key = JSON.stringify(now);
        if (state.announced === key)
            return false;
        state.announced = key;
        for (const cb of state.hopListeners) {
            try {
                cb(now);
            }
            catch (e) {
                /* a listener may not break the hop under it */
            }
        }
        return true;
    }
    function onHopChanged(cb) {
        state.hopListeners.add(cb);
        return () => state.hopListeners.delete(cb);
    }
    // ---- per-window session forwards ----
    // Each window gets its own forward to its session child's port; all die with the tunnel.
    // A local listener whose connections are piped through the live ssh client to
    // ONE port on the far host. Both forwards this module owns are built from it:
    // the supervisor's API (establishForwardAndHealth, reopenForward) and each
    // window's session (below) — so "the forward died" and "the far side died"
    // are the same plumbing in both directions of the story.
    function forwardServer(remotePort) {
        return net.createServer((sock) => {
            if (!state.sshClient)
                return sock.destroy();
            // ssh2 throws synchronously on a client whose socket is already gone
            // ("Not connected"); a request racing the teardown must fail its own
            // socket, not escape this handler and hang until the browser gives up
            try {
                state.sshClient.forwardOut("127.0.0.1", 0, "127.0.0.1", remotePort, (err, stream) => {
                    if (err) {
                        tunnelLog("[forward] forwardOut failed: " + (err && err.message));
                        sock.destroy();
                        return;
                    }
                    // the far side answered THROUGH this hop: the freshest evidence there is
                    // that the wire is alive and the port behind it serves
                    noteOk("the far side answered through a forwarded port");
                    // one end dies, both die — a reaped session answers EPIPE on the next
                    // write as an event on the stream, which must not reach the process
                    joinSocket(sock, stream);
                });
            }
            catch (e) {
                tunnelLog("[forward] forwardOut threw: " + ((e && e.message) || e));
                sock.destroy();
            }
        });
    }
    function openSessionForward(remotePort, journal) {
        return new Promise((resolve, reject) => {
            // the generation is allocated at ENTRY, before the port is picked and the
            // listener opens: a slower forward that locks a larger epoch after a faster
            // one closed must not leave the older listening able to overwrite it (and the
            // journal drops an epoch older than the route's current one)
            const epoch = ++routeEpoch;
            freePort().then((localPort) => {
                const srv = forwardServer(remotePort);
                listen(srv, localPort).then(() => {
                    state.sessionForwards.add(srv);
                    const url = `http://127.0.0.1:${localPort}`;
                    const rec = { url, via: routeWhere(), journal: journal || null, epoch };
                    sessionRoutes.set(srv, rec);
                    emitRoute({ target: "session", url, via: rec.via }, "listening", "opened", rec.journal ? [rec.journal] : null, epoch);
                    tunnelLog(`[session] forward 127.0.0.1:${localPort} -> remote :${remotePort}`);
                    resolve({
                        localPort,
                        close: () => {
                            state.sessionForwards.delete(srv);
                            closeSessionRoute(srv, "released");
                            try {
                                srv.close();
                            }
                            catch (e) {
                                /* already closed */
                            }
                        },
                    });
                }, reject);
            }, reject);
        });
    }
    // ---- dead-backend self-healing ----
    // Health-check the forward, restart the backend via the tunnel, else tear down.
    // The clocks of one heal round, all of them wider than the connect's, because
    // this is not a cold dial: it is a QUESTION to a far side that was serving until
    // a moment ago, on a wire that just failed to carry an answer. Measured through
    // the live forward, a healthy /api/health on the field's mobile link took 0.35 s
    // to 0.72 s — and one lost retransmission is seconds, not milliseconds. The old
    // 3 s deadline with a 2 s per-request timeout read such a wire as a dead far side
    // and closed the listener under it, which the window saw as "Connection lost".
    const HEAL_PROBE_MS = 5000;
    const HEAL_REQUEST_MS = 4000;
    // The re-ask that stands between a failed poll and a CLOSED listener. It is
    // deliberately longer than the poll that failed: everything that failed with
    // "timeout" is asked again with time to answer, and only a listener that is not
    // there at all (a refusal: nothing is bound) is re-opened without waiting.
    const HEAL_PATIENT_MS = 7000;
    const HEAL_PATIENT_REQUEST_MS = 5000;
    // The far side's own verdict travels over exec. It must not outlast the tick
    // that asked it: an exec on a dead wire used to sit on remoteExec's 60 s default
    // (two of them = the 2 minutes the field log shows between "backend unreachable"
    // and the teardown it caused).
    const HEAL_EXEC_MS = 12000;
    async function collectRemoteDiagnostics() {
        try {
            const r = await remoteExec(remoteShell.dialectOf(state.lastProbe) === remoteShell.DIALECT_POWERSHELL
                ? remoteShell.collectDiagnosticsCmd(state.lastHome || "")
                : "echo '--- server log ---'; tail -30 /tmp/clutch-server.log 2>/dev/null; " +
                    "echo '--- ps ---'; ps aux | grep -E '[a]gent' | head -5; " +
                    "echo '--- dmesg segfault ---'; (dmesg 2>/dev/null | grep -iE 'segfault|python3' | tail -3) || echo '(dmesg needs root)'");
            tunnelLog("[heal] remote diagnostics:\n" + (r.stdout || "").slice(0, 1500));
        }
        catch (e) {
            tunnelLog("[heal] diagnostics failed: " + e.message);
        }
    }
    // The far server's own restart — the one destructive move in this client.
    //
    // `stopSupervisor` is a `pkill` of the supervisor alone: every session child
    // keeps running untouched, so a restart no longer kills a live run's process.
    // What a restart DOES lose is the supervisor's in-memory session record: a
    // client that reconnects after it would be handed 404 for a turn that is still
    // working. So it still ASKS FIRST, and the question goes to the processes that
    // can answer it: each session child serves `/api/health` with `in_flight`, the
    // same field the supervisor itself reads before it stops a child. Not the
    // supervisor: its sessions live in its memory and it has no verb that lists
    // them, and here it is the very thing that is dead or wedged.
    //
    // Only a measured run in flight refuses ("busy"). A child that could not be
    // asked — a doubt — or a host that could not be asked at all does NOT refuse
    // any more: the restart does not touch the children, and a pile of old wedged
    // children from earlier weeks used to refuse every supervisor restart forever.
    // The child kept running is still the only one that can answer for its run.
    //
    // The answer is a verdict, not a boolean: "I did not restart it, and nothing
    // over there was touched" and "I restarted it and it did not come back" are
    // different facts, and only one of them is worth saying "restart" about. The
    // refusal's own code ("busy") is what healRound announces.
    // ONE restart at a time per hop: the healer and a claim whose supervisor stopped
    // answering can both ask in the same breath, and two stops/starts racing each
    // other would kill the server the first one just brought back. A second caller
    // waits on the first answer instead of asking the far side again.
    let restartInFlight = null;
    async function restartRemoteServer() {
        if (restartInFlight)
            return restartInFlight;
        const run = restartOnce();
        restartInFlight = run;
        try {
            return await run;
        }
        finally {
            if (restartInFlight === run)
                restartInFlight = null;
        }
    }
    async function restartOnce() {
        if (!state.sshClient || !state.lastStrategy || !state.lastHome) {
            return {
                ok: false,
                code: "unready",
                error: "this tunnel has no record of how the far server was started, so it cannot restart it",
            };
        }
        const live = await remoteRunsInFlight(state.lastProbe || {}, HEAL_EXEC_MS);
        if (live.measured && live.runs > 0) {
            const error = `the far host reports a run in flight in ${live.runs} session${live.runs === 1 ? "" : "s"}, so its server was not restarted`;
            tunnelLog("[heal] " + error);
            return { ok: false, code: "busy", error };
        }
        if (!live.measured) {
            tunnelLog(`[heal] the far host could not be asked whether a run is live (${live.why}); ` +
                "restarting only its supervisor and leaving every session child untouched");
        }
        else if (live.doubt > 0) {
            tunnelLog(`[heal] the far host has ${live.doubt} session${live.doubt === 1 ? "" : "s"} that could not be asked ` +
                "whether a run is live; restarting only its supervisor and leaving every session child untouched");
        }
        else {
            tunnelLog("[heal] nothing is running on the far side; restarting its supervisor");
        }
        // stopSupervisor proves the port came free: a restart that only *tries* to
        // kill the old process reports "recovered" against the survivor that made the
        // heal necessary, since the survivor is what answers the health poll.
        const stopped = await stopSupervisor(state.lastProbe || {}, state.lastStrategy);
        if (!stopped.ok) {
            tunnelLog(`[heal] port ${REMOTE_API_PORT} still held after the stop:\n` + stopped.diag);
            return {
                ok: false,
                code: "held",
                error: `the far host's old server would not let go of port ${REMOTE_API_PORT}`,
            };
        }
        await remoteExec(startCommand(state.lastStrategy, state.lastHome, state.lastProbe || {}));
        const base = state.currentUrl;
        if (!base) {
            return {
                ok: false,
                code: "unready",
                error: "this tunnel has no session URL to wait on, so it cannot see the far server come back",
            };
        }
        const back = await waitForServer(base + "/api/health", 20000);
        if (!back) {
            return { ok: false, code: "silent", error: "the far server was started again and did not answer" };
        }
        noteOk("the far server was restarted and answers");
        return { ok: true };
    }
    // The supervisor did not answer a caller's question (a claim's heartbeat). That
    // silence says nothing about the SESSION: the supervisor is the one who could
    // answer, and a far supervisor that reaped a stale session and then idle-exited
    // leaves nobody to ask at all. Recover the supervisor route before the caller
    // gives up: ask the far host ITSELF over exec (a path the forward does not
    // share) whether its server is SERVING, WEDGED, or DOWN. A serving (or
    // unaskable — never proven dead) far side is not restarted; only this client's
    // forward is re-opened. A proven-dead or wedged server goes through
    // restartRemoteServer, which still refuses if a run may be in flight there.
    // ONE recovery at a time: the healer may be asking the same question.
    let recoverInFlight = null;
    async function recoverSupervisor() {
        if (recoverInFlight)
            return recoverInFlight;
        const run = (async () => {
            try {
                const verdict = await remoteServingState(state.lastProbe || {}, HEAL_EXEC_MS);
                tunnelLog(`[heal] far side reports ${verdict} (a claim could not ask its supervisor)`);
                if (verdict === "SERVING" || verdict === "UNMEASURABLE") {
                    const ok = await reopenForward(verdict === "SERVING" ? { kind: "closed" } : { kind: "unknown" });
                    if (ok)
                        return { ok: true };
                    return {
                        ok: false,
                        code: "forward",
                        error: "the tunnel cannot reach a far side that is still serving",
                    };
                }
                return await restartRemoteServer();
            }
            catch (e) {
                tunnelLog("[heal] supervisor recovery failed: " + ((e && e.message) || e));
                return { ok: false, code: "wire", error: "the tunnel could not be used (" + ((e && e.message) || e) + ")" };
            }
        })();
        recoverInFlight = run;
        try {
            return await run;
        }
        finally {
            if (recoverInFlight === run)
                recoverInFlight = null;
        }
    }
    // The health poll failed, but the far host reports its server SERVING (or
    // cannot be asked at all): the casualty is THIS client's own forward — a stale
    // local port after the phone froze in the background, a half-dead channel —
    // and the far host keeps running, its sessions' runs included. Bounce the
    // forward, on the SAME local port (state.currentUrl names it, and every window
    // claim names state.currentUrl), and never touch the far side: a restart there
    // is a pkill of every session child with it, which ends runs in flight.
    //
    // `ask` is the poll that got us here, and its KIND decides whether the listener
    // may be closed at all. Closing it is destructive in a way the old code took for
    // granted: every connection in flight (the window's event stream, its Stop
    // button, a fetch mid-reply) is speaking through this listener, and a rebind to
    // the same port is only safe because nothing alive is using it. So:
    //
    //   * "refused" — nothing is bound on this port. There is no listener to
    //     preserve and no connection to break: re-open at once.
    //   * anything else — a listener answered nothing, or the attempt failed some
    //     other way. That is a QUESTION, not a verdict on the listener: ask once
    //     more, patiently, and only close what is demonstrably not answering.
    async function reopenForward(ask) {
        const m = /^http:\/\/127\.0\.0\.1:(\d+)$/.exec(state.currentUrl || "");
        const localPort = m ? Number(m[1]) : 0;
        if (!localPort || !state.sshClient)
            return false;
        if (!(ask && ask.kind === "refused")) {
            if (await waitForServer(state.currentUrl + "/api/health", HEAL_PATIENT_MS, HEAL_PATIENT_REQUEST_MS)) {
                tunnelLog("[heal] the forward answered a patient ask; nothing to rebind");
                noteOk("the far side answered a patient re-ask");
                announceHop(); // the shape did not change; the evidence did
                return true;
            }
        }
        closeSupervisorRoute("replaced");
        const old = state.localSrv;
        state.localSrv = null;
        if (old) {
            try {
                old.close();
            }
            catch (e) {
                /* already closed */
            }
        }
        try {
            state.localSrv = forwardServer(REMOTE_API_PORT);
            await listen(state.localSrv, localPort);
        }
        catch (e) {
            tunnelLog("[heal] forward re-open failed: " + ((e && e.message) || e));
            state.localSrv = null;
            return false;
        }
        openSupervisorRoute("http://127.0.0.1:" + localPort);
        tunnelLog(`[phase] local forward rebound 127.0.0.1:${localPort} -> remote 127.0.0.1:${REMOTE_API_PORT}`);
        // the same patience after the rebind: the fresh listener has to dial the far
        // side through the same wire, and a 3 s verdict on it re-opened the very
        // "cannot reach a far side that is still serving" teardown this exists to end
        const back = await waitForServer(state.currentUrl + "/api/health", HEAL_PATIENT_MS, HEAL_PATIENT_REQUEST_MS);
        if (back)
            noteOk("the forward was rebound and answers");
        // a rebind is a hop that may have LOOKED dead and is serving again: anybody
        // waiting on this machine's shape is told, so it does not act on the older fact
        announceHop();
        return back;
    }
    // One heal tick: a failed poll is a QUESTION, not a verdict. It travels this
    // client's own forward to the far host, so "no answer" can mean three very
    // different things: the far server died, this client's forward died (a phone
    // that froze in the background comes back to stale local ports while the far
    // host never noticed), or the wire died. Only the first is answered by
    // restarting the far server — and that restart pkills every session child
    // with it, which over a merely stale forward killed runs in flight and left
    // the run's own record saying "the host released this session while the run
    // was in flight". So the far host is asked about ITSELF first, over the exec
    // channel (a second path the failed forward does not share), and a far host
    // that answers is never touched.
    //
    // `healOnce` awaits work on a wire that may already be gone, so it can REJECT
    // (ssh2's exec throws 'Not connected' inside remoteExec's promise). Under a
    // bare `setInterval` that rejection went nowhere: no teardown, no notification,
    // and the window kept the dead session URL right up to its next "Failed to
    // fetch". Whatever happens in here, the renderer is told.
    //
    // What it is NOT is a verdict on one bad round. A round that never suspected the
    // far host ("the forward is the dead thing", or the exec channel faltering under
    // a radio that just went away) is asked once more before anything is announced:
    // a blip that is over a second later must not cost the user a teardown, a dialog
    // and a whole reconnect. The wait is the FIRST step of the hop's own ladder
    // (tunnel-ladder.ts DEFAULT_DELAYS_MS[0] = 1s), so the ends agree on what a first
    // retry means. The second round
    // is the last: whatever it says, the renderer is told.
    const HEAL_RETRY_MS = 1000;
    async function healOnce() {
        if (!state.sshClient || !state.currentUrl)
            return;
        // ONE round at a time. A round is several questions over a wire that is
        // already suspect, so it can easily outlive HEAL_INTERVAL_MS and the timer
        // ticks into a round that is still asking. Two rounds then judge the same
        // forward, both find it bad, both bounce it — and the loser tears down the hop
        // the winner just repaired. The field log shows exactly that: duplicated
        // "[heal] far side reports SERVING" 3 ms apart, duplicated ssh exec probes, and
        // a teardown that reached a window whose streams were healthy.
        if (state.healing) {
            tunnelLog("[heal] a round is still asking; this tick is skipped");
            return;
        }
        const ticket = { hop: state.sshClient };
        state.healing = ticket;
        try {
            let round = await healRound();
            if (round.verdict && !round.remoteTouched) {
                tunnelLog(`[heal] ${healSentence(round.verdict)}; one more tick in ${HEAL_RETRY_MS}ms`);
                await new Promise((r) => setTimeout(r, HEAL_RETRY_MS));
                // the wait may have outlived the tunnel (a teardown, or a fresh connect that
                // took over): there is nothing left to heal and nothing to announce
                if (!state.sshClient || !state.currentUrl)
                    return;
                round = await healRound();
            }
            // the LAST round's verdict is the one that is announced: it is the one the
            // teardown is happening because of, and it is what the window's dialog will
            // read — the first round's reason is history by then
            const verdict = round.verdict;
            if (!verdict)
                return;
            // Whatever this round judged, it judged THIS hop. A different client here is
            // a hop that was replaced while the round was asking (a teardown, a fresh
            // connect): its verdict is about a wire nobody is using, and acting on it
            // would tear down the connection the user just got back.
            if (state.sshClient !== ticket.hop) {
                tunnelLog("[heal] the hop changed while this round was asking; verdict dropped");
                return;
            }
            tunnelLog("[heal] " + healSentence(verdict) + "; collecting diagnostics + tearing down");
            await collectRemoteDiagnostics();
            if (state.sshClient !== ticket.hop || !state.currentUrl)
                return;
            // notify: this teardown is not the renderer's own. stopTunnel nulls
            // state.sshClient before end(), so the ssh 'end' handler is suppressed by its
            // currency guard and would never tell anyone: without the flag the
            // renderer keeps a dead session URL and its Stop button posts into it.
            await stopTunnel(true, verdict); // onEnd -> renderer raises the reconnect dialog
        }
        finally {
            if (state.healing === ticket)
                state.healing = null;
        }
    }
    // One round of the question above, with its own verdict: `verdict` is null when the
    // session answers again through a forward that is up, and otherwise the round's own
    // answer in two halves — a `code` for whoever has to act on it, and a `detail`
    // sentence for whoever reads it. Both travel (stopTunnel -> notifyEnd ->
    // `tunnel:ended`'s `reason`), so the dialog a user sees names the same failure the
    // log recorded: while a round only had a sentence, the window could say nothing but
    // "lost the remote connection" and the one thing that tells the cases apart —
    // the far side is fine and the forward is not / the far side is running
    // something so it was not restarted / the restart did not recover / the wire
    // itself is unusable — died in a line nobody but a bug report ever read.
    //
    // `remoteTouched` says whether this round ran the far server's OWN restart — the one
    // move here that ends runs in flight, and therefore the one that is not worth
    // repeating on a hunch (see healOnce). A restart that REFUSED touched nothing, so
    // it is asked again with the rest.
    async function healRound() {
        let remoteTouched = false;
        try {
            const ask = await probeServer(state.currentUrl + "/api/health", HEAL_PROBE_MS, HEAL_REQUEST_MS);
            if (ask.up) {
                // the answer itself is the evidence: this round asked the hop's own forward
                // and the far side answered through it
                noteOk("the health poll answered");
                announceHop();
                return { verdict: null, remoteTouched };
            }
            tunnelLog(`[heal] backend unreachable through the live tunnel (${ask.kind})`);
            // the far host's own verdict about its port: DOWN (nobody), WEDGED (bound,
            // silent), SERVING (answers) or UNMEASURABLE (no way to look) — asked
            // over exec, never over the forward that just failed. Bounded: the far side
            // may be unreachable precisely because the wire is, and an exec with no clock
            // of its own held this round open for minutes.
            const verdict = await remoteServingState(state.lastProbe || {}, HEAL_EXEC_MS);
            tunnelLog(`[heal] far side reports ${verdict}`);
            if (verdict === "SERVING" || verdict === "UNMEASURABLE") {
                // answering (or unaskable — a far host whose answer we cannot hear is
                // not a dead one, and only a proven-dead one justifies replacing): the
                // forward is the dead thing
                const ok = await reopenForward(ask);
                if (ok) {
                    tunnelLog("[heal] forward rebound; backend recovered");
                    return { verdict: null, remoteTouched };
                }
                // the hop can no longer reach a far side that keeps serving — end the
                // tunnel and let the re-connect re-claim the same remote sessions
                return {
                    verdict: { code: "forward", detail: "the tunnel cannot reach a far side that is still serving" },
                    remoteTouched,
                };
            }
            // DOWN (nothing is listening) or WEDGED (bound, not answering): the far
            // server itself is broken, and replacing it is the only way back — but only
            // after the far host has been asked whether anything is RUNNING there. A
            // `pkill` ends every run in flight on that machine, so a restart that cannot
            // prove the far side idle is a refusal, and a refusal touched nothing: it is
            // the one non-recovery this round may be asked once more about.
            const restarted = await restartRemoteServer();
            remoteTouched = restarted.code !== "busy";
            if (restarted.ok) {
                tunnelLog("[heal] backend recovered");
                return { verdict: null, remoteTouched };
            }
            if (restarted.code === "busy") {
                return { verdict: { code: "busy", detail: restarted.error }, remoteTouched };
            }
            return {
                verdict: { code: "restart", detail: restarted.error || "the restart did not recover" },
                remoteTouched,
            };
        }
        catch (e) {
            return {
                verdict: { code: "wire", detail: "the tunnel could not be used (" + ((e && e.message) || e) + ")" },
                remoteTouched,
            };
        }
    }
    // The ONE place a verdict becomes prose: the log line and the window's dialog read
    // the same sentence and the same code, so what the user is told cannot drift from
    // what was recorded.
    function healSentence(verdict) {
        return verdict.detail + " (code=" + verdict.code + ")";
    }
    function startHealing() {
        stopHealing();
        // A new hop is a new question: a round still asking about the previous wire
        // must not hold this hop's healing back for the length of its own clocks. Its
        // verdict is dropped by healOnce's hop check, so abandoning it here is safe.
        state.healing = null;
        state.healTimer = setInterval(() => {
            // the timer is the caller of last resort: a rejection here has no one else
            healOnce().catch((e) => tunnelLog("[heal] tick failed: " + ((e && e.message) || e)));
        }, HEAL_INTERVAL_MS);
    }
    function stopHealing() {
        if (state.healTimer) {
            clearInterval(state.healTimer);
            state.healTimer = null;
        }
    }
    return {
        stopTunnel,
        notifyEnd,
        onTunnelEnd,
        tunnelStatus,
        hopState,
        announceHop,
        noteOk,
        onHopChanged,
        openSessionForward,
        reopenForward,
        restartRemoteServer,
        recoverSupervisor,
        healOnce,
        startHealing,
        stopHealing,
        openSupervisorRoute,
        closeSupervisorRoute,
        closeSessionRoute,
        openSessionRoute,
        setRouteJournalSource,
    };
}
// The old direct-require names resolve against the primary tunnel; `attach` is
// this module's own export (see tunnel-core's compatSurface).
module.exports = require("./tunnel-core").compatSurface("lifecycle", [
    "stopTunnel",
    "notifyEnd",
    "onTunnelEnd",
    "tunnelStatus",
    "hopState",
    "announceHop",
    "noteOk",
    "onHopChanged",
    "openSessionForward",
    "reopenForward",
    "restartRemoteServer",
    "recoverSupervisor",
    "healOnce",
    "startHealing",
    "stopHealing",
    "openSupervisorRoute",
    "closeSupervisorRoute",
    "closeSessionRoute",
    "openSessionRoute",
    "setRouteJournalSource",
], { attach });
