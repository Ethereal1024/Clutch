// GENERATED FILE — do not edit; edit src/host/main.ts and run `npm run build:host`.
// source sha256: 292129418dc7523f403cfa2544036bca23dd1c9145e075b8cabdbd1fa927e0f5

"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
// Electron main process: claims/releases each window's backend session
// (local or tunneled) and re-establishes it on death via backend:base-changed.
const { app, BrowserWindow, ipcMain, session, shell } = require("electron");
const path = require("path");
const tunnel = require("./ssh-tunnel");
const { SUPERVISOR_PORT, localBase, ensureSupervisor } = require("./server-bootstrap");
const { createExecutors } = require("./executors");
const { createHostCore } = require("./host-core");
// the same pure supervisor client host-core uses; the lock panel asks the host
// that HOLDS a lock (local, or the far side of the tunnel) and never touches a
// lock file itself
const sessions = require("./supervisor-client");
const { createComponentsView } = require("./components-view");
const { writeSettingsMirror, ensureSettingsMirror, describeSettings, getSshSecret } = require("./settings-mirror");
const { createTunnelLadder } = require("./tunnel-ladder");
// the one place a tunnel key is BUILT (tunnel-core tunnelId): the page names a
// host, the shell derives the id, and both sides then compare the same string
const { tunnelId, held } = require("./tunnel-core");
// the About pane's update button: the check/download half (shared with the
// Android host) and the desktop installer that replaces this build
const { createUpdateService } = require("./update-service");
const { createDesktopInstaller, macBundle } = require("./update-install");
// the client's plugin path: the /call listener, the reverse row it answers on, and
// the push that tells a session what this client runs (ui/plugin-link.js)
const pluginLink = require("./plugin-link");
// this client plugin domain: the table the plugin page installs into and the one
// the /call listener declares from. ONE object, because two would be two truths
const { createPluginHost } = require("./plugin-host");
// the one place the exec budget is written down (ui/transport_defaults.json is a
// copy of agent/transport_defaults.json); main.js reads it so the host can hand it
// to plugins instead of each plugin inventing its own number
const { exec_max_command_bytes: EXEC_MAX_COMMAND_BYTES, exec_chunk_bytes: EXEC_CHUNK_BYTES, } = require("./transport_defaults.json");
// the composition root for one session's run loop (P1-4): fetches the session's
// declarations + session facts and wires all five ports into createRunHost.
const { createSessionRun, llmSettingsRev } = require("./run-session");
// the one vocabulary this client already has for "the socket did not carry
// bytes" (ui/mirrors.js classifier): a run's failure is read with it, so a
// session that never answered is never reported as a run that failed
const mirrors = require("./mirrors");
const { looksLikeNetwork } = mirrors;
// the renderer trusts the OS certificate store and Node does not, by default:
// this adopts it for the main process at startup (see system-ca.ts)
const { installSystemTrust, describeTrust } = require("./system-ca");
function tunnelLog(...args) {
    tunnel.tunnelLog(...args);
}
// Whether this process was RUNNING, written down where a reader can see it. A
// suspended machine (a phone the system froze, a laptop lid shut) resumes with
// every timer expired at once, and each of them reports the only thing it can
// see — a wall clock that moved: "the API sent no data", "connection refused".
// The twelve minutes then get charged to the provider or the wire, and the one
// fact that explains all of them (the host was not running) is a hole in the log
// with nothing in it. This puts the span in the log, and the model client reads
// the same watcher before it charges a silence to the provider.
const loopWatch = require("./loop-watch");
loopWatch.shared().onGap((gap) => tunnelLog(`[loop] the engine was not running for ${loopWatch.describe(gap.ms)} ` +
    `(${new Date(gap.from).toISOString()} → ${new Date(gap.to).toISOString()})`));
// The stage a dial is IN, in the same log its failure would be read from.
// `~/.clutch/tunnel.log` already records ssh2's handshake step-by-step and every
// connect's verdict, but not the page's stage — and a stall had to be guessed at
// from a frozen "Connecting…" label the user could only describe. One line per
// stage turns the next report into a timeline: "[stage] auth" with nothing after
// it is a handshake that never answered, "[stage] forward" is a wire that came up
// and a session that did not.
function stageLog(stage, frac) {
    tunnelLog(`[stage] ${stage}${typeof frac === "number" ? " " + Math.round(frac * 100) + "%" : ""}`);
}
// no base placeholder: the machine-wide supervisor port (8890) answers the
// session lifecycle, not a window API, so handing it to the renderer as a
// "fallback" would only point it at a port that fails every request. A window
// with no session gets null and shows "not running".
// The execution endpoints this app can claim a session on: this machine, and every
// hop it holds (ui/executors.ts). One table, so nothing below has to know which
// kind of machine a session is on — a hop that is up but takes only commands is an
// executor with `exec` and no `supervisor`, not a second code path.
//
// `wake` is this machine's supervisor: it exits when idle, so a claim onto THIS
// machine starts it again instead of failing with "did not answer" (八 G1). The
// far side of a hop starts its own.
const executors = createExecutors({
    tunnel,
    local: { base: () => localBase, wake: ensureSupervisor },
    log: tunnelLog,
});
// the session-claim state machine lives in host-core.js, shared with the
// Android host; this shell only feeds it its desktop inputs. Electron
// webContents already satisfies host-core's window-handle contract
// ({id, isDestroyed(), send}).
const hostCore = createHostCore({
    executors,
    log: tunnelLog,
});
// The tunnel is ONE socket and several tabs may be riding it, so the shell wires
// the hop author's seam once: the tunnel finds the documents a hop belongs in,
// and stays the only writer of `hop` (ui/src/host/ssh-tunnel.ts).
tunnel.setJournalSource((hop) => hostCore.journalsOnHop(hop && hop.url ? String(hop.url) : null));
// ---- what a failed run:* answer says ----------------------------------------
//
// A run that could not REACH its session is not a run that failed. Node's fetch
// says only "fetch failed"; the socket's words are ECONNRESET, "socket hang up",
// "other side closed"; the claim's forward is a listener whose far side is gone,
// so the failure carries no HTTP status and the session never answered anything.
// Reported as a run error that becomes a line in the transcript —
// "run failed: fetch failed" — over a session that is not there, with nothing for
// the user to act on (the field report behind this fix: connecting to another
// device, then Run on the tab that was left behind).
//
// The page's door for "this window's session is gone" already exists and is the
// connection-lost dialog (render-events.ts: code `no_session`). So the answer is
// classified HERE, once, for every run:* entry point:
//
//   * no status, no code, network-shaped message → `no_session`, and the claim's
//     dead forward is dropped (dropSlotForward) so the next claim re-binds the
//     SAME session through the live hop instead of handing this dead port back.
//     That is also what makes the dialog's Reconnect do something.
//   * anything else (a status, or a code the loop set — project_mismatch,
//     run_elsewhere, run_active) is the session's own verdict and keeps its word.
//
// The socket's own codes count as "could not reach it" wherever they arrive:
// undici hangs them off the CAUSE of its bare "fetch failed", but a shell that
// wrapped one may hand the code itself, and `ECONNREFUSED` is not a verdict about
// this turn — it is the forward's far side not being there. The list lives in
// ui/mirrors.js beside the classifier that needs the same distinction, so the two
// cannot disagree about what a socket failure looks like.
const { NET_CODES } = mirrors;
function unreachableSession(err) {
    if (!err)
        return false;
    if (err.status)
        return false;
    if (err.code)
        return NET_CODES.has(err.code);
    // nothing structured: the class of failure has to come from the sentence, and
    // that is the one case this classifier is for
    return looksLikeNetwork(err);
}
function runFailure(err, where) {
    const error = String((err && err.message) || err);
    if (unreachableSession(err)) {
        if (where)
            hostCore.dropSlotForward(where.winId, slotOf(where.slotId));
        tunnelLog(`[run] the session could not be reached: ${error}`);
        return { ok: false, error, code: "no_session", owner: null };
    }
    return { ok: false, error, code: (err && err.code) || null, owner: (err && err.owner) || null };
}
// What to do with the turn once its session has been re-bound after an outage.
//
// The loop's two entry points are not interchangeable on an open turn: `run(task)`
// writes the task as the turn's NEXT user_message (ui/src/host/run.ts run()), so
// re-asking after a mid-turn outage would put the reader's sentence on the log a
// second time. `drive()` continues whatever the log holds open, and is exactly the
// move the page already makes by hand ("继续"). The fold is the authority on which
// one applies: `state()` answers the phase, and any phase that is not "idle" is a
// turn that is still open on the log.
function resumeMove(state) {
    const phase = state && state.phase;
    if (typeof phase !== "string")
        return null; // no answer is not an answer
    return phase === "idle" ? "run" : "drive";
}
// Tell the session a window is on what THIS client runs (ui/plugin-link.js).
//
// Only a session that runs on ANOTHER machine is told. A plugin runs where the
// user is sitting — that is the whole point of that domain — and it only means
// something when the session is somewhere else: in a local session the two are
// the same machine, so a client plugin would be an ordinary local component and
// this channel would only duplicate a surface the component tab already has.
//
// Never awaited: the base is the renderer's the moment it is answered, and a
// declaration landing a heartbeat later is a plugin appearing in a session that
// is already running — not a reason to make the window wait on a push. A failure
// is a sentence in the tunnel log; the session reads "this host has no channel".
// A write that changed THIS CLIENT plugins changed what every session is offered,
// so the declarations are re-pushed before the answer reaches the page: a plugin
// installed in one window is a tool the session can call in the next breath, and
// the answer about a client write is the only place that knows a write happened.
// A session-domain write changes nothing here (its host declares nothing to
// itself), and a failed write changed nothing at all.
function redeclare(res) {
    if (res && res.ok && res.place === "client") {
        pluginLink.refresh().catch((e) => tunnelLog(`[plugin] re-declaring failed: ${(e && e.message) || e}`));
    }
    return res;
}
// A slot is ONE TAB's session; an empty slotId is the window's default slot, so
// call sites that predate tabs (and the first tab of every window) keep working.
const slotKey = (winId, slotId = "") => (slotId ? `${winId}::${slotId}` : String(winId));
// A slot id arriving over IPC: a tab id, or nothing at all for the window's
// default session. Anything that is not a string is that same default — a page
// that has not been told which tab it is showing cannot name somebody else's.
const slotOf = (slotId) => (typeof slotId === "string" ? slotId : "");
// run:start / run:state take a slotId AND the page's payload. Keep the old
// one-argument spelling working: `run:start(payload)` means the default slot.
function slotArgs(first, second) {
    return typeof first === "string"
        ? { slotId: first, payload: second }
        : { slotId: "", payload: first };
}
// Which tunnel a renderer's question is about. Nothing = the window's own tunnel
// (the picker's, un-named). A string = an id the shell itself handed out. An
// object = a MACHINE ({host, user, port}) — the page holds hosts and never keys,
// so the id is built here with the same tunnelId the dial used.
function endpointId(what) {
    if (!what)
        return null;
    if (typeof what === "string")
        return what;
    if (typeof what !== "object" || !what.host || !what.user)
        return null;
    return tunnelId(what.host, what.user, what.port);
}
function announcePlugins(winId, slotId, base) {
    if (!base || !hostCore.backendRemote(winId, slotId))
        return;
    pluginLink
        .offer(base)
        .catch((e) => tunnelLog(`[plugin] declaring to ${base} failed: ${(e && e.message) || e}`));
}
// The reconnect ladders, on the side the platform does not freeze
// (ui/tunnel-ladder.js — the phone's report, which the desktop shares one layer
// down: a minimized/backgrounded window is throttled by Chromium exactly like a
// phone in another app, so the renderer's own redial ladder is parked while
// nobody is looking, and the main process keeps its timers). Exactly as on the
// phone, nothing here dials a host nobody was on: a connect the user WON arms it.
//
// ONE LADDER PER TUNNEL. A reconnect belongs to the hop the user won on, and with
// more than one endpoint open the hops cannot share one standing intent: a redial
// driven by B's loss would dial the wrong host, or the right one twice. The empty
// key is the window's own (un-named) tunnel, the picker's.
const lostSlots = new Map(); // id key -> the {winId, slotId} claims that hop owned
const ladders = new Map(); // id key -> its ladder
function ladderFor(id) {
    const key = id == null ? "" : String(id);
    const known = ladders.get(key);
    if (known)
        return known;
    const made = createTunnelLadder({
        connect: (cfg, onProgress) => key ? tunnel.connectTunnelOn(key, cfg, onProgress) : tunnel.connectTunnel(cfg, onProgress),
        status: () => (key ? tunnel.statusOf(key) : tunnel.tunnelStatus()),
        // the same cache connectTunnel itself reads: a background attempt never asks
        secretFor: (host, user, port) => getSshSecret(host, user, port),
        // the hop is back: put each window the outage took back on the session it
        // still holds on the far side (host-core's heartbeat-first re-bind), so a
        // window nobody is looking at is working again when somebody does
        onUp: async () => {
            const claims = lostSlots.get(key) || [];
            lostSlots.delete(key);
            for (const slot of claims) {
                const w = BrowserWindow.getAllWindows().find((x) => !x.isDestroyed() && x.webContents.id === slot.winId);
                if (!w)
                    continue;
                const url = await hostCore.ensureSlotBackend(w.webContents, slot.slotId, true);
                // the same session claimed from a fresh hop: its channel moved with the hop
                announcePlugins(slot.winId, slot.slotId, url);
                tunnelLog(`[tunnel] hop back; slot ${slot.winId}::${slot.slotId || "(default)"} re-claimed ${url || "(parked)"}`);
            }
        },
        log: tunnelLog,
    });
    ladders.set(key, made);
    return made;
}
// the window's own tunnel (the picker's): the one every call site that predates
// named tunnels means
const ladder = ladderFor(null);
// Stop every NAMED tunnel no window is on any more, and disarm its ladder. A hop
// a tab opened for its own machine is not the window's own tunnel, so nothing
// else would ever close it — and a process holding a wire (and its far-side
// port) for nobody is exactly the leak this file's single `stopTunnel()` could
// not see. Called after claims are released, never before: a tunnel with a
// window still on it is a working one.
async function stopIdleTunnels(except = null) {
    for (const t of tunnel.listTunnels()) {
        if (!t.tunnelId || !t.active)
            continue;
        // a hop this same turn has just PROVED and is about to hand to a window
        // (`tunnel:switch`): it has no claim yet, so the question below would call it
        // idle and reap the one connection the user just paid for
        if (except && t.url === except)
            continue;
        if (hostCore.anyTunnelWindow(t.url))
            continue;
        ladderFor(t.tunnelId).noteUserLeft();
        try {
            await tunnel.stopTunnelOn(t.tunnelId);
        }
        catch (e) {
            tunnelLog(`[tunnel] stopping ${t.tunnelId} failed: ${(e && e.message) || e}`);
        }
    }
}
// The picker's move, the one step that spends the window's own hop — and the one
// step `tunnel:disconnect` and `tunnel:switch` (make-before-break) share, because
// leaving a host means the same thing in both: this window's own claim ends, and
// everything else on that wire is handed over rather than cut.
//
// THE PICKER'S MOVE — not the user leaving. Its callers are conn-flow's dropTunnel,
// which runs when this window goes to ANOTHER machine (or back to local) and when a
// dial that failed cleans up after itself, and `tunnel:switch`, which has already
// proved the new hop and is only now giving up the old one. There is no Disconnect
// button anywhere.
//
// A claim ends its SESSION here only when it is unambiguously this window's own to
// end: the window's DEFAULT slot (slotId "") belonging to the window that asked.
// That is the one claim the move itself replaces, and the window really is leaving
// that machine.
//
// Every other claim is PARKED, not killed: a tab's claim (slotId) outlives the hop
// by design — releaseTunnelBackends detaches the forward, leaving the session id
// and port alive, so the tab's next claim re-binds the SAME session
// (rebindSessionBackend) over whatever hop exists then. Another window's claim is
// the same story: that window did not move.
//
// That premise has ONE hole, and it was the field's "switching the file browser to
// local disconnects the tab I am looking at": a tab on the SAME machine as the
// window's own tunnel has no hop of its own. `tunnelFor(id)` IS the primary state
// once a dial named it (tunnel-core), so both sessions ride this one hop — and
// after the move there is nothing left to re-bind over, because the ladder was told
// the user left and no hop to that host exists any more. So a hop that still has
// another slot working through it is HANDED OVER instead of closed
// (tunnel.keepPrimaryHop): the wire stays, it answers for its host's id from here
// on, the window's own claim is the only thing the move ends, and that tab's
// forward, its URL and the run posting to it are untouched.
//
// `handover` asks for that hand-over even with nobody riding the hop, because it
// has a second effect the switch path needs: the window's own role is left EMPTY
// and UNNAMED, which is the one shape `adoptPrimary` accepts. `except` is the URL
// of the hop the caller just proved — `stopIdleTunnels` must not reap it before the
// window has claimed on it.
async function leavePrimaryHop(winId, { handover = false, except = null } = {}) {
    ladder.noteUserLeft();
    const st = tunnel.tunnelStatus();
    const url = st && st.url ? st.url : null;
    const onHop = url ? hostCore.claimsOnTunnel(url) : [];
    const mine = onHop.filter((s) => s.winId === winId && !s.slotId);
    const riders = onHop.filter((s) => !(s.winId === winId && !s.slotId));
    const keptId = handover || riders.length ? tunnel.keepPrimaryHop() : null;
    if (keptId) {
        // the move, and nothing else: this window's own default claim goes (its
        // session is this window's to end), every tab on that machine keeps working
        for (const s of mine)
            await hostCore.releaseSlot(s.winId, s.slotId, { leaving: true });
        if (riders.length) {
            tunnelLog(`[disconnect] hop to ${keptId} kept: ${riders
                .map((s) => `${s.winId}::${s.slotId || "(default)"}`)
                .join(", ")} still working through it`);
        }
        else {
            // nobody rides it: the hand-over was only there to empty the window's own
            // role, so the wire it kept goes with it — this window was alone on it
            const affected = url ? await hostCore.releaseTunnelBackends(url) : [];
            for (const s of affected)
                await hostCore.releaseSlot(s.winId, s.slotId, { leaving: true });
            await tunnel.stopTunnelOn(keptId);
        }
        await stopIdleTunnels(except);
        return { keptId };
    }
    const affected = url ? await hostCore.releaseTunnelBackends(url) : [];
    for (const s of affected) {
        if (s.slotId)
            continue;
        if (s.winId !== winId)
            continue;
        await hostCore.releaseSlot(s.winId, s.slotId, { leaving: true });
    }
    await tunnel.stopTunnel();
    // …and the hops tabs opened for their own machines, which `stopTunnel()`
    // (the window's own tunnel) does not own
    await stopIdleTunnels(except);
    return { keptId: null };
}
// The plugin tab's backend: which machine is the target, what it holds, what
// this client could give it, and one install. Facts only — the renderer neither
// reads a manifest nor uploads bytes itself (ui/components-view.js).
//
// `ensureSupervisor` is this machine's wake: the supervisor exits when it is
// idle, so an install onto THIS machine starts it again instead of failing with
// "did not answer" (八 G1). The far side of a tunnel starts its own.
// The client half of the same page: a plugin registered anywhere is held HERE,
// by this app process, and there is no supervisor in its path at all — which is
// why it works whatever machine the session is on (ui/components-view.js
// clientInstall, ui/plugin-host.js).
//
// `execBridge` is the one capability a client plugin needs that lives in THIS
// process: the loopback port that reaches the far side of the ssh tunnel. Asked
// per call, so a tunnel that comes up later is still handed to the plugin, and
// empty while no tunnel is up. `execLimits` is the
// other half of that same sentence: the bridge takes one command and no stdin, so
// it also carries the byte budget one such command obeys — the numbers are already
// written down once for the session's own exec path, and a plugin repeating them
// from memory is how two sides drift.
const pluginHost = createPluginHost({
    log: tunnelLog,
    execBridge: () => {
        const ts = tunnel.tunnelStatus() || {};
        return typeof ts.execBridge === "string" ? ts.execBridge : "";
    },
    execLimits: {
        maxCommandBytes: EXEC_MAX_COMMAND_BYTES,
        chunkBytes: EXEC_CHUNK_BYTES,
    },
});
pluginLink.useHost(pluginHost);
const componentsView = createComponentsView({
    supervisorBase: () => localBase,
    tunnelStatus: () => tunnel.tunnelStatus(),
    // which endpoint a slot's session is on, and the supervisor that endpoint
    // answers on: the far end of a hop for a tab that is out there, THIS machine
    // otherwise (host-core.ts already keeps that per slot, so nothing here decides
    // it a second time)
    windowExecutor: (wc, slotId) => hostCore.backendExecutor(wc.id, slotId),
    slotBase: (wc, slotId) => hostCore.supervisorBaseFor(wc.id, slotId),
    plugins: () => pluginHost,
    ensureSupervisor,
    log: tunnelLog,
});
// surface main-process errors in the tunnel log instead of the opaque error dialog
process.on("uncaughtException", (e) => {
    tunnelLog("[fatal] uncaughtException: " + ((e && e.stack) || e));
});
process.on("unhandledRejection", (e) => {
    tunnelLog("[fatal] unhandledRejection: " + ((e && e.stack) || e));
});
// external URLs (model-provided links etc.) must open in the SYSTEM browser;
// an in-window navigation would replace the whole app UI with the target page
// and leave no way back (no back button), forcing the user to restart the session
function openExternally(url) {
    if (url && (url.startsWith("http:") || url.startsWith("https:"))) {
        shell.openExternal(url);
    }
}
function createWindow() {
    const win = new BrowserWindow({
        width: 1280,
        height: 820,
        title: "Clutch",
        frame: false, // remove the native OS titlebar; we draw our own
        autoHideMenuBar: true,
        backgroundColor: "#0F0F10", // match the app theme: no white flash while booting
        webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            preload: path.join(__dirname, "preload.js"),
        },
    });
    // window.open() / target=_blank: never create a new app window, hand off to the browser
    win.webContents.setWindowOpenHandler(({ url }) => {
        openExternally(url);
        return { action: "deny" };
    });
    // plain link clicks (no target) would navigate THIS window: the app itself
    // lives on file://, so anything that leaves the current URL is an external
    // link — web URLs go to the system browser, everything else is blocked
    win.webContents.on("will-navigate", (event, url) => {
        const current = win.webContents.getURL();
        if (url.startsWith("http:") || url.startsWith("https:")) {
            event.preventDefault();
            openExternally(url);
        }
        else if (url !== current) {
            // file: (relative links to project files), javascript:, … — never let a
            // link swap the app UI out (no way back) nor hand untrusted file: to the OS
            event.preventDefault();
        }
    });
    // release the session as soon as the window closes/crashes so its lock frees
    const winId = win.webContents.id;
    async function releaseWindow() {
        // stop every in-flight run loop this window owns and clear its instances;
        // the aborted final is written as a best-effort (stopAndFlush does not throw).
        // Awaited: the flush POSTs the aborted final to the Python server, and
        // releaseWindowBackends below stops that server — an un-awaited flush
        // races the stop and the server writes "released" instead of "aborted".
        await flushWindowRuns(winId);
        hostCore.releaseWindowBackends(winId);
    }
    win.on("closed", releaseWindow);
    win.webContents.on("destroyed", releaseWindow);
    win.loadFile(path.join(__dirname, "index.html"));
    return win;
}
// One run-loop instance per SLOT (one tab): two tabs drive two turns in
// parallel, and a window reload replaces the old instances cleanly (the old
// references die when nobody calls into them anymore). The map is populated
// lazily on the first run:start and cleared when the slot or window closes.
const runInstances = new Map(); // slotKey -> {run, base, mode, project, winId, slotId}
function flushSlotRun(winId, slotId = "") {
    const key = slotKey(winId, slotId);
    const inst = runInstances.get(key);
    if (!inst)
        return Promise.resolve();
    runInstances.delete(key);
    return stopAndFlush(inst.run).catch(() => { });
}
function flushWindowRuns(winId) {
    const work = [];
    for (const [key, inst] of [...runInstances]) {
        if (inst.winId !== winId)
            continue;
        runInstances.delete(key);
        work.push(stopAndFlush(inst.run).catch(() => { }));
    }
    return Promise.all(work);
}
// App shutdown: every slot's open turn gets its aborted final before the
// sessions are stopped (a quit is not proof the work was abandoned).
function flushAllRuns() {
    const work = [];
    for (const [key, inst] of [...runInstances]) {
        runInstances.delete(key);
        work.push(stopAndFlush(inst.run).catch(() => { }));
    }
    return Promise.all(work);
}
// Stop flush: when the caller asks run:stop and then drive() rejects because
// the loop was stopped, call step() once more so the loop can write the
// `aborted` final durable line. A missed final leaves the .clc open, and the
// next cold start would resume a turn that was deliberately cancelled.
//
// `driving` says a drive of this same instance is ALREADY in flight — the
// page's own run:run / run:drive, or a resume. Then the flush must only record
// the stop: its drive()/step() would be a second wheel on the turn, the loop
// refuses that with `run_active` (the busy guard in ui/src/host/run.ts), and
// the refusal used to cost the run claim (the catch in run-session.ts released
// it). The turn still unwinding then appended its `aborted` final into a
// session that no longer owned the file, the append answered 409
// `not_running` (agent/api/base.py), and the page painted that as "run failed:
// POST …/api/log answered 409". Nothing is lost by not driving here: the wheel
// in flight sees `stopped` and writes the final itself (ui/src/host/run.ts
// work()/speak()/runCalls()), then hands the claim back when the fold is idle.
async function stopAndFlush(run, opts = {}) {
    run.stop();
    if (opts.driving)
        return;
    try {
        await run.drive();
    }
    catch (e) {
        // drive() rejected because stopped — now let the loop write the aborted final
        try {
            await run.step();
        }
        catch (_e) {
            /* the aborted final write may itself fail (e.g. backend gone): ignore */
        }
    }
}
// One Electron process per machine: a second `npm start` opens a NEW WINDOW in
// the running instance. Two processes would race the supervisor AND (fatally
// for saved state) the loser cannot open the profile's LevelDB lock, so its
// localStorage — saved SSH connections, last dir, mode — reads EMPTY and every
// write is silently lost (the "device list only shows localhost" bug).
if (!app.requestSingleInstanceLock()) {
    app.quit(); // the running instance opens the new window
}
else {
    app.on("second-instance", () => createWindow());
    app.whenReady().then(async () => {
        // The window (Chromium) verifies against the OS certificate store; this
        // process (Node) verifies against the CA list bundled with the runtime, so
        // behind a proxy that inspects HTTPS the page worked and every model request
        // was refused ("self signed certificate"). Adopt the OS store once, here,
        // before the first session or update request can run — and say so in
        // tunnel.log, so a log answers "which roots is this run trusting?" instead
        // of leaving the next certificate error to be diagnosed from zero.
        tunnelLog(describeTrust(installSystemTrust()));
        // file:// cache can serve stale renderer scripts after a bundle update: clear it on launch
        try {
            await session.defaultSession.clearCache();
        }
        catch (e) {
            /* best effort */
        }
        // IPC handlers registered ONCE, before the first window loads; they address
        // windows via e.sender / BrowserWindow.getAllWindows(), so every window
        // (first and second-instance ones) shares them
        // ---- custom titlebar window controls ----
        ipcMain.on("win:minimize", (e) => BrowserWindow.fromWebContents(e.sender)?.minimize());
        ipcMain.on("win:maximize", (e) => {
            const w = BrowserWindow.fromWebContents(e.sender);
            if (!w)
                return;
            w.isMaximized() ? w.unmaximize() : w.maximize();
        });
        ipcMain.on("win:close", (e) => BrowserWindow.fromWebContents(e.sender)?.close());
        // ---- the page's own report (journal.ts's `viewer` fact) ----
        //
        // Whether a page is watching is something ONLY the page knows: a phone's
        // screen going dark, a frozen tab, a window being unloaded. The host used to
        // infer it from a silent stream and a paused timer, and the inference is what
        // turned "the user put the phone down" into "connection lost". So the report
        // is a fact handed up, and the fold it produces comes back down on
        // `journal:fold` like every other author's.
        //
        // `send`, not `invoke`: a pagehide must not wait for an answer it will never
        // read, and a lost report is a lost sentence — not a broken page.
        ipcMain.on("page:fact", (e, slotId, value, cause) => {
            const slot = typeof slotId === "string" ? slotId : "";
            try {
                const journal = hostCore.journalFor(e.sender, slot);
                if (!journal)
                    return;
                journal.writer("page").emit(String(value || ""), {
                    cause: cause == null || cause === "" ? null : String(cause),
                });
                // The report reaches the LOG, not only the journal: a journal lives in
                // memory (no file keeps it), so "the screen went dark at 10:04" would
                // otherwise be the one fact a report after the fact cannot check — and it
                // is the fact that separates "the user put the phone down" from a wire
                // that died, side by side with the loop watch above.
                tunnelLog(`[viewer] slot ${slotKey(e.sender.id, slot)}: ${String(value || "")}` +
                    (cause == null || cause === "" ? "" : ` (${cause})`));
            }
            catch (err) {
                tunnelLog(`[journal] page fact refused for slot ${slotKey(e.sender.id, slot)}: ${(err && err.message) || err}`);
            }
        });
        // The document as it stands, for a page that has just attached: a push only
        // exists once a fact happens, and a reloaded tab must not paint "not heard"
        // over facts the host already knows. Read-only: the page asks, the host
        // answers with its own fold (never a page-side reconstruction).
        ipcMain.handle("journal:now", (e, slotId) => {
            const journal = hostCore.journalFor(e.sender, typeof slotId === "string" ? slotId : "");
            return journal ? journal.fold() : null;
        });
        ipcMain.handle("api:base", async (e, slotId) => {
            const slot = typeof slotId === "string" ? slotId : "";
            try {
                // null = this slot has no session (no tunnel, and no local one either):
                // the renderer stays on "not running" and waits for
                // backend:base-changed. Never the supervisor's port as a stand-in.
                const base = (await hostCore.ensureSlotBackend(e.sender, slot)) || null;
                // the claim is also the one moment this session may be told what this
                // client runs — a push, never a gate (see announcePlugins)
                announcePlugins(e.sender.id, slot, base);
                return base;
            }
            catch (err) {
                tunnelLog(`[backend] api:base failed for slot ${slotKey(e.sender.id, slot)}: ${err && err.message}`);
                return null;
            }
        });
        // What one tab's slot holds: claimed or not, which machine, and whether its
        // loop is running. A page reload asks this to re-attach instead of
        // spawning a second session for the same tab.
        ipcMain.handle("slot:status", async (e, slotId) => {
            const slot = typeof slotId === "string" ? slotId : "";
            const status = hostCore.slotStatus(e.sender.id, slot);
            const inst = runInstances.get(slotKey(e.sender.id, slot));
            return { ...status, running: !!inst };
        });
        // Pin a slot to a specific execution endpoint:
        //   { kind: "executor", id: "local" }              — this machine's supervisor
        //   { kind: "executor", target: {host,user,port} } — that machine (an id is
        //                                                    derived from the triple)
        //   { kind: "executor", id: <executor id> }        — an endpoint, by its id
        //   null                                           — clear: use the default
        // A new claim (api:base) is needed after changing this for the slot to actually
        // move; changing the target alone only affects the NEXT claim, not the current one.
        ipcMain.handle("slot:set-target", async (e, slotId, target) => {
            const slot = typeof slotId === "string" ? slotId : "";
            try {
                hostCore.setSlotTarget(e.sender.id, slot, target || null);
                return { ok: true };
            }
            catch (err) {
                return { ok: false, error: String((err && err.message) || err) };
            }
        });
        // Current pinned target for the slot, or null for the global default.
        ipcMain.handle("slot:get-target", async (e, slotId) => {
            const slot = typeof slotId === "string" ? slotId : "";
            return hostCore.getSlotTarget(e.sender.id, slot);
        });
        // Ask whether the window a claim names still exists, and — when this machine
        // is the one that can tell and the answer is a proven "dead" — have the host
        // that HOLDS the lock revoke it. The renderer never decides this: the owner
        // record comes from the status frame and this machine's kernel answers for
        // it (host-core settleClaim). Best effort: every doubt is reported, not thrown.
        ipcMain.handle("claim:settle", async (e, slotId, project, owner) => {
            const slot = typeof slotId === "string" ? slotId : "";
            try {
                return await hostCore.settleClaim(e.sender.id, slot, project, owner || null);
            }
            catch (err) {
                return { verdict: "doubt", why: String((err && err.message) || err) };
            }
        });
        // Enumerate connected and recently-connected tunnels. Used by the backend
        // picker to let the user choose which device a tab's session should run on.
        ipcMain.handle("tunnel:list", async () => {
            return tunnel.listTunnels();
        });
        // settings.json mirror logic lives in ui/settings-mirror.js — shared with
        // the Android host's bridge handlers (single implementation, both shells).
        ipcMain.handle("settings:save", async (_e, data) => {
            try {
                writeSettingsMirror(data);
                return { ok: true };
            }
            catch (e) {
                return { ok: false, error: String((e && e.message) || e) };
            }
        });
        ipcMain.handle("settings:ensure", async (_e, data) => {
            try {
                return ensureSettingsMirror(data, tunnelLog);
            }
            catch (e) {
                return { ok: false, error: String((e && e.message) || e) };
            }
        });
        // What the file HOLDS — a read, so a failure comes back inside the answer (the
        // page says it out loud) instead of rejecting an invoke it can only log. The
        // page kept its own localStorage copy of these knobs and used it to answer
        // three questions about the FILE: which model is running, which mirror the reads
        // go through, and whether a save landed. A copy cannot answer any of them once
        // another window (or a text editor) has written the file, and on Android it is
        // not even the same path. The key comes back as a boolean: the page needs to
        // know one is configured, never which one.
        ipcMain.handle("settings:read", async () => {
            try {
                return { ok: true, settings: describeSettings() };
            }
            catch (e) {
                return { ok: false, error: String((e && e.message) || e) };
            }
        });
        // the plugin list: what each of the two places holds and what this client
        // knows. Reads, so a failure comes back inside the answer (the page draws the
        // reason) instead of rejecting the invoke.
        //
        // Every one of these names the SLOT (one tab) the page is showing, because
        // the session half of the answer is a fact of the machine that tab runs on:
        // two tabs are two slots and can be pinned to two machines
        // (ui/src/renderer/slots.ts), and a list drawn for the wrong one is a list of
        // somebody else's components. An absent slot is the window's default session,
        // the spelling every call site predates tabs with.
        //
        // A write also carries the PLACE the row it came from was read at: the page
        // draws both ledgers in one list, so a name alone does not say which machine
        // is being asked to drop something (ui/src/host/components-view.ts whereFrom).
        ipcMain.handle("components:list", async (e, slotId) => componentsView.list(e.sender, slotOf(slotId)));
        ipcMain.handle("components:market", async (_e, opts) => componentsView.market(opts || {}));
        // the reverse verbs, named the way the host names them: `versions` asks what
        // one machine holds, `remove` asks it to let one go (the host may refuse —
        // something is running it — and that arrives as the error inside the answer).
        ipcMain.handle("components:versions", async (e, name, place, slotId) => componentsView.versions(String(name || ""), String(place || ""), e.sender, slotOf(slotId)));
        ipcMain.handle("components:remove", async (e, name, opts, place, slotId) => redeclare(await componentsView.remove(String(name || ""), opts || {}, String(place || ""), e.sender, slotOf(slotId))));
        // the switch: the one write here that is reversible, so the state is sent
        // rather than a verb translated (ui/components-view.js setDisabled)
        ipcMain.handle("components:set-disabled", async (e, name, disabled, place, slotId) => redeclare(await componentsView.setDisabled(String(name || ""), Boolean(disabled), String(place || ""), e.sender, slotOf(slotId))));
        // the knobs a component declares: the form is generated from THIS answer, so
        // the page knows no setting by name (ui/components-view.js settings)
        ipcMain.handle("components:settings", async (e, name, place, slotId) => componentsView.settings(String(name || ""), String(place || ""), e.sender, slotOf(slotId)));
        ipcMain.handle("components:set-setting", async (e, name, values, place, slotId) => redeclare(await componentsView.setSetting(String(name || ""), values, String(place || ""), e.sender, slotOf(slotId))));
        ipcMain.handle("components:install", async (e, name, slotId) => redeclare(await componentsView.install(String(name || ""), e.sender, {
            // one line at a time to the window that asked; a closed window is not an
            // error, it is a page that stopped caring
            progress: (stage) => {
                if (!e.sender.isDestroyed())
                    e.sender.send("components:progress", stage);
            },
        }, slotOf(slotId))));
        // the mirrors a failed fetch is retried through: a read of the list this
        // build ships plus the user's own, and the two writes that move the user's
        // half of it. Each write answers with the list as it now is, so the page
        // draws what was written rather than asking again (ui/components-view.js).
        ipcMain.handle("components:mirrors", async () => componentsView.mirrors());
        ipcMain.handle("components:mirror-add", async (_e, url) => componentsView.addMirror(String(url || "")));
        ipcMain.handle("components:mirror-remove", async (_e, url) => componentsView.removeMirror(String(url || "")));
        // The update button on the About pane. One service for the whole app, because
        // the CHECK and the DOWNLOAD have to describe the same release — a release
        // published between the two would otherwise install a file the page never
        // named. The version being compared against is the PAGE's stamp
        // (ui/version.js): that is the number the About row is showing, and a check
        // against a different one would let the pane and the button disagree. It
        // travels with the call rather than being read here for exactly that reason,
        // and app.getVersion() only stands in for a window that has no stamp.
        const installer = createDesktopInstaller({
            // <bundle>.app, from the executable this process is running (a `npm start`
            // checkout has none, and the dmg path then says it cannot replace anything)
            appBundle: macBundle(app.getPath("exe")),
            quit: () => app.quit(),
            log: tunnelLog,
        });
        const updates = createUpdateService({
            // the one directory the service will hand to the installer; userData is this
            // app's own, and it survives the quit that installing causes
            updatesDir: path.join(app.getPath("userData"), "updates"),
            install: (file, info) => installer.install(file, info),
            log: tunnelLog,
        });
        ipcMain.handle("update:check", async (_e, current) => updates.check({ current: String(current || "") || app.getVersion() }));
        ipcMain.handle("update:download", async (e) => updates.download({
            // one stage at a time to the window that pressed the button; a window that
            // closed mid-download is a page that stopped caring, not an error
            onProgress: (stage) => {
                if (!e.sender.isDestroyed())
                    e.sender.send("update:progress", stage);
            },
        }));
        ipcMain.handle("update:install", async (_e, file) => updates.install(String(file || "")));
        ipcMain.handle("tunnel:connect", async (e, cfg) => {
            // every connect goes through a ladder: the user's own dial owns the wire,
            // and a connect that WINS is the standing intent it may redial on the next
            // hop loss (ui/tunnel-ladder.js). A stage that carries a fraction (the
            // upload's own bytes) is sent as an object — with the rate and the time
            // left when the transfer measured them, because a 78 MB upload on a
            // throttled host is the one stage where "how fast" is the difference
            // between waiting and giving up; a bare stage stays a string, so a window
            // that only knows stage names keeps working.
            //
            // WHICH tunnel this is, is the `endpoint` flag, and it is the whole
            // difference between one remote and N: a tab's own machine
            // (conn-flow connectTabMachine) is dialled as ITS OWN tunnel, whose id the
            // shell derives from the host the page named — two tabs on two machines
            // then hold two hops. Every other dial is the window's own tunnel (the
            // picker's), which keeps its MOVE: one host for the window.
            const id = cfg && cfg.endpoint ? tunnelId(cfg.host, cfg.user, cfg.port) : null;
            return ladderFor(id).userConnect(cfg, (stage, frac, info) => {
                stageLog(stage, frac);
                e.sender.send("tunnel:progress", typeof frac === "number"
                    ? {
                        stage,
                        frac,
                        bps: info && typeof info.bps === "number" ? info.bps : 0,
                        eta: info && typeof info.eta === "number" ? info.eta : 0,
                    }
                    : stage);
            });
        });
        // A machine ({host, user, port}) or an id: the status of THAT tunnel, or of
        // the window's own when nothing is named (see endpointId).
        //
        // LOOKUP ONLY for a named machine: the pages ask this about every tab they
        // are restoring, most of which name a host nobody has dialled yet, and a
        // status query must not put a hop in the registry — `listTunnels()` would
        // then offer the picker a device this process is not on.
        ipcMain.handle("tunnel:status", async (_e, what) => {
            const id = endpointId(what);
            if (id && !held(id))
                return { active: false, url: null, target: null, execBridge: null };
            return id ? tunnel.statusOf(id) : tunnel.tunnelStatus();
        });
        ipcMain.handle("tunnel:disconnect", async (e, what) => {
            const id = endpointId(what);
            if (id) {
                // ONE endpoint: the user is done with that machine. Its ladder goes with
                // it (nothing may redial a host they left) and only the claims whose
                // forward went through it are released — every other hop keeps working.
                ladderFor(id).noteUserLeft();
                // a machine this process is not on is a no-op, not a state to invent
                const st = held(id);
                if (st && st.currentUrl)
                    await hostCore.releaseTunnelBackends(st.currentUrl);
                if (st)
                    await tunnel.stopTunnelOn(id);
                return { ok: true };
            }
            // the move itself: leavePrimaryHop above owns every rule about what a hop
            // that somebody still rides may and may not cost
            const left = await leavePrimaryHop(e.sender.id);
            return left.keptId ? { ok: true, kept: left.keptId } : { ok: true };
        });
        // MAKE-BEFORE-BREAK: the picker's move, PROVED before it is paid for.
        //
        // `tunnel:connect` on the window's own tunnel is itself a move: a dial for a
        // different host resets the live hop before it dials (tunnel-connect's move
        // branch), and the page drops the old hop before it asks (conn-flow's
        // connSwitch). That order is what the field reported on 2026-12-02: choosing
        // fanshu@124.220.181.109:6001 killed the working hop to
        // ubuntu@124.220.181.109:22 the moment it was asked for, and then sat in
        // "Connecting" — the user paid for the attempt before it had proved anything.
        //
        // So a move to a DIFFERENT host, while this window has a live hop, is two
        // steps in THIS order: prove the target as its own hop (the same dial, the same
        // bootstrap, the same stages, under the target's own id — exactly what a tab's
        // dial does), and only then give up the old one. A proof that fails costs
        // nothing: nothing was stopped, renamed or released, and the answer names the
        // hop that is still standing (`kept`) so the page can say so instead of
        // pretending the window moved.
        //
        // Nothing live, or the same host: the ordinary path, where there is nothing to
        // lose (a hop that is already up is reused by the dial itself).
        //
        // "Nothing live" includes a hop that is still DIALLING, because `active` means
        // the gates passed (a forward listening, a supervisor answering through it) and
        // not "a client object exists". That is the right answer here and not a
        // careless one: a hop between dial and proof serves nothing — no forward, no
        // session — so there is nothing for make-before-break to preserve. The new dial
        // takes the next place in the queue (tunnel-connect's dialSeq) and the older
        // attempt cannot install over it, so the in-flight one dies of its own
        // staleness rather than under a second client.
        ipcMain.handle("tunnel:switch", async (e, cfg) => {
            const host = cfg && cfg.host;
            const user = cfg && cfg.user;
            const port = Number((cfg && cfg.port) || 22);
            if (!host || !user)
                return { ok: false, error: "host and user are required" };
            const progress = (stage, frac, info) => {
                stageLog(stage, frac); // the log's timeline, before the page's bar
                e.sender.send("tunnel:progress", typeof frac === "number"
                    ? {
                        stage,
                        frac,
                        bps: info && typeof info.bps === "number" ? info.bps : 0,
                        eta: info && typeof info.eta === "number" ? info.eta : 0,
                    }
                    : stage);
            };
            const st = tunnel.tunnelStatus();
            const hereId = st && st.active && st.target
                ? tunnelId(st.target.host, st.target.user, st.target.port)
                : null;
            const wantId = tunnelId(host, user, port);
            if (!hereId || hereId === wantId)
                return ladderFor(null).userConnect(cfg, progress);
            // 1. the target, on its own key, while the old hop is untouched
            let proof = null;
            try {
                proof = await tunnel.connectTunnelOn(wantId, { host, user, port, password: cfg && cfg.password }, progress);
            }
            catch (err) {
                proof = { ok: false, code: "unknown", error: (err && err.message) || String(err) };
            }
            if (!proof || !proof.ok) {
                const error = (proof && proof.error) || "could not connect";
                tunnelLog(`[switch] ${wantId} did not come up (${error}); ${hereId} left exactly as it was`);
                // the CODE travels with the sentence: the page decides what to do about a
                // failure (ask for a secret, offer a retry) from the shell's own
                // classification, never by matching this text
                return { ok: false, code: (proof && proof.code) || "unknown", error, kept: hereId };
            }
            // 2. it answered: give up the old hop (a tab still on it keeps the wire)
            const left = await leavePrimaryHop(e.sender.id, { handover: true, except: proof.url });
            // 3. …and the window's own role moves onto the proven hop
            const adopted = tunnel.adoptPrimary(wantId);
            if (!adopted) {
                await tunnel.stopTunnelOn(wantId);
                const error = `the hop to ${host}:${port} came up but could not take this window's place`;
                tunnelLog("[switch] " + error);
                return { ok: false, error, kept: left.keptId };
            }
            // this hop is the WINDOW's own now, not a tab's endpoint: its own ladder must
            // not redial it beside the window's, and the window's ladder takes over the
            // standing intent for the host the user just moved to
            ladderFor(wantId).noteUserLeft();
            ladderFor(null).noteConnected({ host, user, port, usedSecret: proof.usedSecret });
            tunnelLog(`[switch] moved ${hereId} -> ${adopted}; the old hop was spent only after the new one answered`);
            return { ok: true, url: proof.url, from: hereId, kept: left.keptId };
        });
        // ONE window leaving its session (a window closing, or a tab being closed):
        // release
        // what THIS renderer holds — the main process knows which window asked, so a
        // renderer cannot name another one — and stop the tunnel only when nobody is
        // left on it. Stopping it unconditionally is what made one window's Cancel
        // tear the other windows' claims down with it.
        ipcMain.handle("session:release", async (e, slotId) => {
            if (typeof slotId === "string" && slotId) {
                // one tab leaving: flush ITS turn, release ITS session, leave the
                // window's other tabs working
                flushSlotRun(e.sender.id, slotId);
                await hostCore.releaseSlot(e.sender.id, slotId);
            }
            else {
                flushWindowRuns(e.sender.id);
                await hostCore.releaseWindowBackends(e.sender.id);
            }
            if (!hostCore.anyTunnelWindow()) {
                // the outage's Cancel: this was the last window on the hop and the user
                // is done with it, so nothing may redial this host behind them
                ladder.noteUserLeft();
                await tunnel.stopTunnel();
                // …including a NAMED hop this window was the last one on: the window's
                // own tunnel is not the only one a Cancel can leave behind
                await stopIdleTunnels();
            }
            return { ok: true };
        });
        // ---- run:* — the host-side run loop (P1-4) --------------------------------
        //
        // One createSessionRun instance per window. The renderer calls run:start to
        // open a turn, run:drive to drive it to completion, run:stop to cancel, and
        // run:state to read the fold. The page is a view only: it subscribes to
        // run:event pushes and never owns the loop.
        //
        // run:start creates the instance if one does not exist or if the base URL
        // changed (a reconnect, a new tunnel hop). Creating is async because
        // createSessionRun fetches /api/declarations and /api/session first.
        // run:state builds through the same path, because the page asks it before
        // any start exists: "is a turn open on this log?" is the resume question
        // (P2-3), and "there is no instance" is not an answer to it.
        //
        // The instance is cleared when the window closes (win.on("closed") below),
        // which also stops any in-flight drive so the aborted final is written.
        // run:start and run:state share ONE instance-building path: an instance is
        // created when there is none, and rebuilt when the base, the mode or the
        // project changed (a new hop, a reconnect, a mode toggle, another .clc open)
        // — all three are baked into the tools and the client it was built with.
        // Building is async (createSessionRun fetches /api/declarations and
        // /api/session first), so both callers await it.
        //
        // Answers `{inst}` or `{error, code}`. The code rides on the refusal so the
        // page can tell "another window is driving this turn" (run_active) from
        // "this window has no session" (no_session) — two very different next steps.
        async function ensureRunInstance(wc, slotId, payload) {
            const winId = wc.id;
            const key = slotKey(winId, slotId);
            const mode = payload && (payload.mode === "chat" || payload.mode === "work") ? payload.mode : "";
            const project = String((payload && payload.project) || "");
            // resolve the current session base for this SLOT — null if not claimed
            let currentBase;
            try {
                currentBase = await hostCore.ensureSlotBackend(wc, slotId);
            }
            catch (err) {
                tunnelLog(`[run] base lookup failed for slot ${key}: ${err && err.message}`);
                return runFailure(err);
            }
            if (!currentBase) {
                // the one failure the page must treat as a lost session (it lands in
                // the outage dialog, not in the transcript): this slot has no host
                return { error: "no session — the backend is not running", code: "no_session" };
            }
            const inst = runInstances.get(key);
            const rev = typeof llmSettingsRev === "function" ? llmSettingsRev() : "";
            // A settings save changes the model/endpoint/protocol the loop is built
            // with. Reuse only an instance built from the CURRENT settings — never
            // replace one that is mid-drive (that would be two loops on one turn).
            if (inst &&
                (inst.driving ||
                    (inst.base === currentBase && inst.mode === mode && inst.project === project && inst.rev === rev))) {
                return { inst };
            }
            // The instance is being REPLACED (new settings, base, mode or project) and
            // is not driving. Stop it before it is dropped: its ticker (start_tick) is
            // a timer inside that instance, and one left running would keep appending
            // to the old slot's log and wake a loop wired to the OLD base. stop() is
            // synchronous and writes nothing — the turn stays open on disk for the new
            // instance to read.
            if (inst)
                inst.run.stop();
            const build = (base) => createSessionRun({
                base,
                mode: mode || undefined,
                project: project || undefined,
                // live events go straight to the renderer, tagged with the slot they
                // belong to: a background tab's frames must not paint into the active
                // tab's stream
                onEvent: (ev) => {
                    if (!wc.isDestroyed())
                        wc.send("run:event", { slotId, event: ev });
                },
                // the `lock` author's document and the two identities it must name
                // (journal.ts: a claim without a session and a project is not a fact).
                // Asked at EMIT time: the claim a window holds is the one that is
                // bound NOW, not the one it had when this loop was built.
                journalFor: () => hostCore.journalFor(wc, slotId),
                session: () => hostCore.sessionIdFor(winId, slotId),
                slot: slotId,
                warn: (msg) => tunnelLog(`[run] slot ${key}: ${msg}`),
            });
            try {
                let base = currentBase;
                let run;
                try {
                    run = await build(base);
                }
                catch (err) {
                    // The base was handed out by a claim whose forward no longer carries
                    // bytes — the far session ended under a listener that still accepts
                    // connections (a hop that bounced, a session the far host reaped). The
                    // first thing that notices is a request with no HTTP status at all, and
                    // every press would end in the same bare "fetch failed" over a session
                    // that never answered. So drop that forward and ask once more: the
                    // claim re-binds the SAME session through the live hop (host-core
                    // never starts a second one over the first one's work), and the run
                    // the user pressed for happens.
                    if (!unreachableSession(err))
                        throw err;
                    tunnelLog(`[run] slot ${key} session unreachable (${(err && err.message) || err}); re-binding its forward`);
                    hostCore.dropSlotForward(winId, slotId);
                    const again = await hostCore.ensureSlotBackend(wc, slotId);
                    if (!again || again === base)
                        throw err;
                    base = again;
                    run = await build(base);
                }
                const fresh = { run, base, mode, project, winId, slotId, rev, driving: false };
                runInstances.set(key, fresh);
                return { inst: fresh };
            }
            catch (err) {
                tunnelLog(`[run] createSessionRun failed for slot ${key}: ${err && err.message}`);
                const failure = runFailure(err, { winId, slotId });
                return { error: failure.error, code: failure.code, owner: failure.owner };
            }
        }
        // ONE wheel per turn. A start/step/drive for a slot whose instance is
        // already driving is refused here, before it can touch the loop — and the
        // refusal is not a courtesy, it is the fix for two failures seen together:
        //
        //   * a second driver steps the same turn. The session's lease cannot stop
        //     it: claim_run refuses only a DIFFERENT project (agent/base.py), so two
        //     drivers of one project are both "allowed" and both write the log;
        //   * the `finally` below clears the flag the REAL driver set, while it is
        //     still working. The next run:state then sees `driving === false` and
        //     REBUILDS the instance under a live turn (ensureRunInstance's reuse
        //     test) — and the rebuilt one claims the slot, which is the
        //     "the run slot was no longer ours when the turn ended" in the log while
        //     a turn was in flight.
        //
        // `run_active` is the code the page treats as "somebody is driving this":
        // a fact, not a failure (render-events.ts resumeTurn). It means THIS window
        // already has a wheel on the turn — never "another window runs the
        // project", which is the session's own refusal and arrives as
        // `run_elsewhere` (ui/src/host/run-session.ts hold()).
        // ---- a turn whose session went away while the engine was not running ----
        //
        // Field report, 0.2.13 on a real phone: two platform freezes (8m 57s and
        // 6m 37s) with a turn open, and both came back as `run failed: fetch failed`.
        // Nothing was wrong with the model: the far session's lease lapsed while no
        // beat could be sent (120 s), the supervisor reaped it at its own 300 s
        // window, and the first request after the freeze met a forward whose far side
        // was gone. Node says only "fetch failed", the loop's turn died of it, and the
        // user's only recovery was to close the app.
        //
        // 0.2.13 re-armed a DEADLINE that expired inside a freeze (loop-watch). This
        // failure has no deadline to re-arm — a refused connection is answered at
        // once, so there is no silence to charge to the platform. What it has instead
        // is a recovery the host already knows how to perform: the same one
        // `ensureRunInstance` performs when the FIRST request of a turn cannot reach
        // the session — drop the dead forward, re-bind the claim to a live session,
        // ask for the base again. The difference is that here the turn is already
        // open, so it is DRIVEN (resumeMove) rather than opened a second time.
        //
        // One attempt, and only for a transport failure: an answer carrying a status
        // is the session's verdict about the turn (run_elsewhere, project_mismatch),
        // and re-driving that would put a second wheel on somebody else's work.
        const RECENT_SPAN_MS = 120_000; // a span this fresh is the outage being recovered from
        async function redriveAfterOutage(wc, slotId, payload, inst, err) {
            if (!unreachableSession(err))
                return null;
            const key = slotKey(wc.id, slotId);
            // name the platform when the watcher can: a sentence that says "the app was
            // not running for 6m 37s" is the difference between a mystery and a fact
            let why = `the session answered nothing (${(err && err.message) || err})`;
            try {
                const spans = loopWatch.shared().spans();
                const last = spans.length ? spans[spans.length - 1] : null;
                if (last && Date.now() - last.to <= RECENT_SPAN_MS) {
                    why = `the engine was not running for ${loopWatch.describe(last.ms)}: the session it was using was reaped`;
                }
            }
            catch (e) {
                /* a watcher that cannot answer changes the wording, not the recovery */
            }
            tunnelLog(`[run] slot ${key}: ${why}; re-binding and resuming the turn`);
            // The old instance must not look like a live driver to the builder: it is
            // driving a session that is gone, and ensureRunInstance REUSES a driving
            // instance instead of rebuilding it on the new base.
            inst.driving = false;
            hostCore.dropSlotForward(wc.id, slotId);
            let base;
            try {
                base = await hostCore.ensureSlotBackend(wc, slotId);
            }
            catch (e) {
                return null;
            }
            if (!base)
                return null;
            const got = await ensureRunInstance(wc, slotId, payload);
            if (got.error || !got.inst)
                return null;
            const fresh = got.inst;
            fresh.driving = true;
            try {
                const move = resumeMove(await fresh.run.state());
                const asked = String((payload && payload.task) || "");
                // a turn that is gone from the log has nothing to drive, and re-asking is
                // only this caller's move when it has the words to ask with
                if (!move || (move === "run" && !asked))
                    return null;
                const result = move === "drive" ? await fresh.run.drive() : await fresh.run.run(asked);
                tunnelLog(`[run] slot ${key}: the turn was resumed after the outage`);
                return { ok: true, result };
            }
            catch (e) {
                tunnelLog(`[run] slot ${key}: the turn could not be resumed (${(e && e.message) || e})`);
                return null;
            }
            finally {
                fresh.driving = false;
            }
        }
        const refuseIfDriving = (inst) => inst && inst.driving
            ? { ok: false, error: "this window is already driving this turn", code: "run_active" }
            : null;
        // run:start takes the page's payload {task, mode, project} — the same shape
        // /api/run took, because it is the same request: a task, the mode it runs
        // in, and the .clc the page believes it is showing. `project` is a CLAIM,
        // not a destination: the session has one open project and that is where the
        // loop appends, so a mismatch is refused (ui/run-session.js) instead of
        // writing this turn into another window's log.
        ipcMain.handle("run:start", async (e, first, second) => {
            const { slotId, payload } = slotArgs(first, second);
            const task = String((payload && payload.task) || "");
            const got = await ensureRunInstance(e.sender, slotId, payload);
            if (got.error) {
                return { ok: false, error: got.error, code: got.code || null, owner: got.owner || null };
            }
            const taken = refuseIfDriving(got.inst);
            if (taken)
                return taken;
            try {
                got.inst.driving = true;
                await got.inst.run.start(task);
                return { ok: true };
            }
            catch (err) {
                return runFailure(err, { winId: e.sender.id, slotId });
            }
            finally {
                got.inst.driving = false;
            }
        });
        ipcMain.handle("run:stop", async (e, slotId) => {
            const inst = runInstances.get(slotKey(e.sender.id, typeof slotId === "string" ? slotId : ""));
            if (!inst)
                return { ok: true }; // nothing running
            try {
                // Stop is never refused, and it is never a second driver either: when
                // this window is already driving the turn (inst.driving, the flag
                // refuseIfDriving names — set by run:run, run:drive, run:step,
                // run:start), the wheel in flight writes the aborted final itself. A
                // flush here would be the second one and the loser of the race would
                // drop the claim the winner still needs (stopAndFlush's comment).
                await stopAndFlush(inst.run, { driving: !!inst.driving });
                return { ok: true };
            }
            catch (err) {
                return { ok: false, error: String((err && err.message) || err) };
            }
        });
        ipcMain.handle("run:step", async (e, slotId) => {
            const inst = runInstances.get(slotKey(e.sender.id, typeof slotId === "string" ? slotId : ""));
            if (!inst)
                return { ok: false, error: "no run instance for this slot" };
            const taken = refuseIfDriving(inst);
            if (taken)
                return taken;
            try {
                inst.driving = true;
                const result = await inst.run.step();
                return { ok: true, result };
            }
            catch (err) {
                return runFailure(err, { winId: e.sender.id, slotId });
            }
            finally {
                inst.driving = false;
            }
        });
        ipcMain.handle("run:drive", async (e, slotId) => {
            const inst = runInstances.get(slotKey(e.sender.id, typeof slotId === "string" ? slotId : ""));
            if (!inst)
                return { ok: false, error: "no run instance for this slot" };
            const taken = refuseIfDriving(inst);
            if (taken)
                return taken;
            try {
                inst.driving = true;
                try {
                    const result = await inst.run.drive();
                    return { ok: true, result };
                }
                catch (err) {
                    // the session went away under a platform freeze: resume the open turn
                    // rather than charge the outage to the turn (see redriveAfterOutage)
                    const resumed = await redriveAfterOutage(e.sender, slotId, { mode: inst.mode, project: inst.project }, inst, err);
                    if (resumed)
                        return resumed;
                    throw err;
                }
            }
            catch (err) {
                return runFailure(err, { winId: e.sender.id, slotId });
            }
            finally {
                inst.driving = false;
            }
        });
        // run:run is the unified interface: start a new turn if idle, continue an
        // open one if the log has an interrupted turn. This is the ONE entry point
        // for user-initiated actions — when the user types "继续" and presses Run,
        // this handles both the "new task" and "resume" cases transparently.
        //
        // The payload is the same as run:start: {task, mode, project}. A task sent
        // while the turn is open JOINS that turn — the loop writes it as the turn's
        // next `user_message` and drives (ui/run.js run()) — so a message typed into
        // a session whose last turn never closed is neither lost nor silently
        // replaced by "continue the old task".
        ipcMain.handle("run:run", async (e, first, second) => {
            const { slotId, payload } = slotArgs(first, second);
            const task = String((payload && payload.task) || "");
            const got = await ensureRunInstance(e.sender, slotId, payload);
            if (got.error) {
                return { ok: false, error: got.error, code: got.code || null, owner: got.owner || null };
            }
            const taken = refuseIfDriving(got.inst);
            if (taken)
                return taken;
            try {
                got.inst.driving = true;
                try {
                    const result = await got.inst.run.run(task);
                    return { ok: true, result };
                }
                catch (err) {
                    // the same outage rule as run:drive — the message the user pressed Run
                    // with is already on the log, so the turn is driven, not re-asked
                    const resumed = await redriveAfterOutage(e.sender, slotId, { mode: (payload && payload.mode) || got.inst.mode, project: (payload && payload.project) || got.inst.project, task }, got.inst, err);
                    if (resumed)
                        return resumed;
                    throw err;
                }
            }
            catch (err) {
                return runFailure(err, { winId: e.sender.id, slotId });
            }
            finally {
                got.inst.driving = false;
            }
        });
        // run:state takes the same {mode, project} payload run:start does, and that
        // is what makes it the RESUME question (P2-3): the page asks it when it
        // comes up with a project and when it opens one, and a turn is open if the
        // fold says so. Building the instance here is what makes the question
        // answerable at all — before the page's first run:start there was no
        // instance, and answering "idle" for that absence is the one wrong answer:
        // it means "nothing to do" about a turn that is still on the log.
        ipcMain.handle("run:state", async (e, first, second) => {
            const { slotId, payload } = slotArgs(first, second);
            const got = await ensureRunInstance(e.sender, slotId, payload);
            if (got.error) {
                return { ok: false, error: got.error, code: got.code || null, owner: got.owner || null };
            }
            try {
                const result = await got.inst.run.state();
                // `driven` is the other half of the answer, and the half the page
                // cannot get anywhere else: the fold says a turn is OPEN, and this
                // says whether THIS window is the one already driving it. They are
                // different facts — resuming a turn somebody is stepping is how a
                // second wheel got on it.
                return { ok: true, result, driven: !!got.inst.driving };
            }
            catch (err) {
                return runFailure(err, { winId: e.sender.id, slotId });
            }
        });
        // tell every renderer the moment a tunnel dies, so it can drop a stale API
        // URL — each one told for ITSELF: `lost` is this window's answer, computed
        // from the windows the hop actually owned. A window on its own local session
        // hears about the hop, but it is not told it lost a session it never had: that
        // answer is what used to raise the reconnect dialog — and re-dial a stranger's
        // host — in windows that were working perfectly well.
        //
        // `reason` is the healer's own verdict when there is one ({ code, detail }), and
        // it is forwarded UNREAD: the window's dialog is where a user's question gets
        // answered, and the failure the log recorded is the failure it should name. Null
        // is an honest answer — a wire that died on its own has no reason beyond itself.
        tunnel.onTunnelEnd(async (endedId, url, reason) => {
            // the session forwards over the URL that just died go with it: drop them
            // first, so a re-claim that races this notification opens a FRESH forward
            // instead of handing the window a port nobody serves.
            //
            // ONLY the forwards of the hop that died: with more than one endpoint open
            // a tab on another machine is working fine, and releasing its forward
            // would tear a live session off a wire nothing is wrong with. An end with
            // no url is either the window's own tunnel (the picker's, the one every
            // call site that predates named hops means: everything tunnel-borne goes,
            // as before) or a named hop that never served a single forward, so there
            // is nothing of its own to release.
            const affected = url
                ? await hostCore.releaseTunnelBackends(url)
                : endedId == null
                    ? await hostCore.releaseTunnelBackends()
                    : [];
            // the plugin port this hop carried died with it (plugin-link.js hopLost)
            pluginLink.hopLost();
            // remember which slots the hop was carrying, for the ladder's re-claim —
            // the hop that ended, not "the" hop: each endpoint rejoins its own claims
            const key = endedId == null ? "" : String(endedId);
            lostSlots.set(key, affected);
            // and the ENGINE acts on it: a window that is minimized/backgrounded is
            // throttled by the platform, and the ladder that used to live in the page
            // (since deleted) was parked with it — this notification alone used to leave
            // the hop dead until somebody looked at the window
            ladderFor(endedId).hopLost();
            const lost = new Set(affected.map((s) => s.winId));
            for (const w of BrowserWindow.getAllWindows()) {
                if (w.isDestroyed())
                    continue;
                const id = w.webContents.id;
                const slots = affected.filter((s) => s.winId === id);
                w.webContents.send("tunnel:ended", { lost: lost.has(id), slots, reason: reason || null });
            }
        });
        // …and when a hop CHANGES (down → dialling → up, a new url, a new target),
        // every window is told what it is now. This is the channel that replaces the
        // page's polling: a window waiting for a hop to land subscribes and is woken by
        // the fact, and the fact itself is asked for with tunnel:status — an
        // announcement is a moment, and the truth may already have moved on.
        tunnel.onHopChanged((hop) => {
            for (const w of BrowserWindow.getAllWindows()) {
                if (w.isDestroyed())
                    continue;
                w.webContents.send("tunnel:hop", hop);
            }
        });
        createWindow();
    });
    // ---- the quit gate ----------------------------------------------------
    // Every close path ends up here — window-all-closed below, Cmd+Q, a menu
    // Quit, a logout — because Electron runs `before-quit` for all of them. This
    // is the only place the app may say "leaving" to its sessions: a session's
    // claim (this process's pid) is still ALIVE while this runs, so a supervisor
    // that was told nothing would keep the session — and its .clc write lock.
    //
    // preventDefault is what makes the awaits real: Electron does not wait for an
    // async `before-quit` handler, so the old code exited in the middle of the
    // release. The work is BOUNDED (a dying tunnel or a silent supervisor must
    // cost a timeout, never an un-quittable app), and the hard guarantee does not
    // depend on it: if this process is SIGKILLed mid-quit, every session's own
    // watchdog ends it within a second (agent/core/claim_watch.py).
    const FLUSH_DEADLINE_MS = 4000; // one open turn's aborted final, appended
    const RELEASE_DEADLINE_MS = 4000; // every session released + supervisors told
    let quitWork = null; // the cleanup, once started (a second Quit rides it out)
    let quitReady = false; // our own app.quit(): the one that may go through
    const withDeadline = (p, ms) => Promise.race([
        Promise.resolve(p).catch(() => { }),
        new Promise((r) => setTimeout(r, ms)),
    ]);
    async function closeEverything() {
        // the app is going away: the standing intent goes with it
        ladder.stop();
        // the sessions this client served are stopped below, so these DELETEs are a
        // courtesy the far side may never read — not awaited, or one quiet session
        // would hold the quit for its own timeout (ui/plugin-link.js)
        pluginLink.stop();
        // every open turn gets its aborted final before its session goes away; must
        // be awaited so the HTTP append lands before stopAllBackends kills the
        // Python server — an un-awaited flush races the shutdown and the server
        // writes a spurious "released" final instead of "aborted"
        await withDeadline(flushAllRuns(), FLUSH_DEADLINE_MS);
        // release every claim with {leaving:true} and tell every supervisor to die
        // while the tunnel that reaches them is still up
        await withDeadline(hostCore.stopAllBackends({ leaving: true }), RELEASE_DEADLINE_MS);
        tunnel.stopTunnel();
    }
    app.on("before-quit", (e) => {
        if (quitReady)
            return;
        e.preventDefault(); // hold the quit for the bounded work below
        if (quitWork)
            return; // a second Cmd+Q must not race the cleanup
        quitWork = closeEverything().finally(() => {
            quitReady = true;
            app.quit();
        });
    });
    app.on("window-all-closed", () => {
        // the gate above does the work; quitting is how it starts (every platform:
        // this app has no stay-in-the-dock mode)
        app.quit();
    });
}
