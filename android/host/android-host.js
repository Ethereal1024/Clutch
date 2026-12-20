// GENERATED FILE — do not edit; edit android/host/src/android-host.ts and run `node android/build-host.js`.
// source sha256: 630326e5bf04b6975e3d46ca35f854c862ffc3fad5698e6ca83fcbf97e7c3af7

"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
// Android host (M1): the same session-claim state machine, tunnel, settings
// mirror and supervisor client the Electron shell (ui/main.js) runs, fed
// Android-shaped inputs. Everything below that is not in this file is shared
// code — the Android-specific surface is exactly:
//   N1  the renderer reaches the host through android/host/bridge-server.js
//   N2  HOME/TMPDIR are set by the Kotlin shell before Node boots, so
//       os.homedir()-based paths (~/.clutch/...) land in the app sandbox
//   N3  pylibs artifacts come from CI prebuilts (artifact-provider-android)
//   N4  no local python: no local supervisor, so this machine is an executor with
//       no `supervisor` capability (ui/executors.ts) — the renderer shows
//       "not running" until a hop serves a session
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createBridgeServer } = require("./bridge-server");
const { createAndroidArtifactProvider } = require("./artifact-provider-android");
// Resolve a shared ui/ module: prefers the copy synced next to this file (the
// nodejs-project layout on the phone, see scripts/sync-android-host.sh), falls
// back to the repo layout (Linux dev + tests run android-host.js straight from
// the checkout). One resolver so both layouts load the SAME module instances —
// e.g. the artifact provider must land on the server-bundle instance that
// ui/ssh-tunnel.js already required.
function useUI(name) {
    const local = path.join(__dirname, "ui", name);
    return require(fs.existsSync(local) ? local : path.join(__dirname, "..", "..", "ui", name));
}
// shared with the desktop shell — these are THE implementations, not copies
const { createHostCore } = useUI("host-core.js");
// the tunnel registry's own key builder and its lookup (no creation): a page names
// machines ({host,user,port}) and this host turns one into the id the dial used,
// exactly as ui/main.ts's endpointId does
const { tunnelId, held } = useUI("tunnel-core.js");
const { writeSettingsMirror, ensureSettingsMirror, describeSettings, getSshSecret, } = useUI("settings-mirror.js");
const { createComponentsView } = useUI("components-view.js");
const { createTunnelLadder } = useUI("tunnel-ladder.js");
// the About pane's update button: the same check/download the desktop runs, over
// the same release — only the install step differs (the page's WebView shell owns
// it here; this process cannot start an Intent)
const { createUpdateService } = useUI("update-service.js");
// This client's own plugin domain, one for one with the desktop shell's (P1-6):
// the table the plugin page installs into (ui/plugin-host.js), the listener and
// the reverse forward that declare it to a session (ui/plugin-link.js). One
// object each, because two would be two truths — the same rule ui/main.js states.
const { createPluginHost } = useUI("plugin-host.js");
const pluginLink = useUI("plugin-link.js");
// how a plugin is STARTED here: the desktop forks a process, the phone cannot
// (`process.execPath` is the app itself — libnode is loaded INTO it, see
// native-lib.cpp), so the runtime is a worker thread with the same containment.
// ui/plugin-worker.js states the one difference (a worker cannot chdir).
const { spawnInWorker } = useUI("plugin-worker.js");
// the one place the exec budget is written down (ui/transport_defaults.json, the
// same numbers agent/transport_defaults.json carries): a plugin is handed the
// budget its far-side command obeys instead of inventing one
const { exec_max_command_bytes: EXEC_MAX_COMMAND_BYTES, exec_chunk_bytes: EXEC_CHUNK_BYTES, } = useUI("transport_defaults.json");
// the composition root for one session's run loop (P1-4) is resolved lazily
// so it is only loaded when the renderer calls clutchRun.start for the first
// time — the loop's module tree (run.js / run-host.js / log-client.js / …) is
// several files the host needs for nothing else, and loading them at boot would
// pay for every one of them before the first turn.
//
// It goes through useUI() like every other shared module, on purpose: the whole
// tree therefore appears in tests/android-assets.test.js's useUI() walk, which
// demands every file of it be in UI_NODE. That walk is what catches a tree that
// ships to the desktop but not to the phone — the failure mode here is a phone
// that boots, binds the bridge and answers EVERY turn with this module missing.
// The catch stays: a build that somehow lacks the module answers start() with
// the sentence below instead of a "Cannot find module" nobody can act on.
function loadSessionModule() {
    try {
        return useUI("run-session.js");
    }
    catch (e) {
        return null;
    }
}
// No base placeholder exists. The desktop's 127.0.0.1:8890 is the supervisor's
// LIFECYCLE port (it answers /api/session/*, never a window API), and this host
// has no local supervisor at all (N4) — so a "failure placeholder" here could
// only ever point a window at a dead port that fails every request with
// "Failed to fetch". A host with nothing to offer returns null and the window
// stays on "not running" until the tunnel produces a real forwarded session.
function createAndroidHost({ tunnel, sessions, log, bridgePort = 8899 } = {}) {
    tunnel = tunnel || useUI("ssh-tunnel.js");
    sessions = sessions || useUI("supervisor-client.js");
    log = log || tunnel.tunnelLog;
    // N3: register the artifact provider BEFORE any tunnel strategy decision —
    // the desktop default would otherwise try to run bash/uv on the phone
    useUI("server-bundle.js").setArtifactProvider(createAndroidArtifactProvider());
    // The endpoints this host can claim on: every hop it holds, and this machine —
    // which has no supervisor (N4), so it is an executor that exists and cannot
    // serve. `local: null` is how that is said; there is no second code path for it.
    const executors = useUI("executors.js").createExecutors({ tunnel, local: null, log });
    const hostCore = createHostCore({
        executors,
        log,
        sessions,
    });
    // This client's plugin domain (P1-6): the app process owns the bytes (root
    // `~/.clutch/client`, which N2's HOME puts inside the app sandbox), the plugin
    // page installs into it, and ui/plugin-link.js declares what it holds to the
    // session. It is the SAME object the desktop builds, with one answer that has to
    // differ: how a plugin process is started (ui/plugin-worker.js).
    //
    // A host with no worker support still has the domain — list/install/remove all
    // work — and every call then fails with this sentence instead of a plugin that
    // "exited before answering" for a reason nobody can read (I3).
    const pluginHost = createPluginHost({
        log,
        // the far side of the tunnel, asked per call: the bridge port only lives while
        // a hop is up, so a captured string would go stale the moment it is rebuilt
        execBridge: () => {
            const ts = tunnel.tunnelStatus() || {};
            return typeof ts.execBridge === "string" ? ts.execBridge : "";
        },
        execLimits: {
            maxCommandBytes: EXEC_MAX_COMMAND_BYTES,
            chunkBytes: EXEC_CHUNK_BYTES,
        },
        spawn: typeof spawnInWorker === "function"
            ? spawnInWorker
            : () => {
                throw new Error("this phone's engine cannot start a plugin: it has no node binary to fork and no worker support — " +
                    "install the component on the session machine instead");
            },
    });
    pluginLink.useHost(pluginHost);
    // The plugin tab's backend — the same object the desktop shell builds
    // (ui/main.js:55), fed this host's answers. N4 decides which machine a request
    // is about: this host has no local supervisor, and the CLAIM is what names a
    // machine (`components-view.ts` `target`), so a window that holds no session has
    // no machine to be about — the view answers with the quiet wait rather than the
    // page dying on a missing channel. A window whose session sits on a hop targets
    // that machine's supervisor URL — components are installed on the machine that
    // will RUN them, so "install onto the phone" is never the answer when the tools
    // run on the far side.
    const componentsView = createComponentsView({
        supervisorBase: () => null, // N4: no local supervisor on Android
        tunnelStatus: () => tunnel.tunnelStatus(),
        windowExecutor: (w) => hostCore.backendExecutor(w.id),
        // …and the URL that machine's supervisor answers on: the claim recorded the
        // base it was opened through, which is the far side of the hop here (there is
        // no local supervisor on Android to fall back to)
        slotBase: (w) => hostCore.supervisorBaseFor(w.id),
        // …and the place a frontend plugin goes: THIS app process (ui/plugin-host.js).
        // Without it the page reads `client: false` and says a plugin has nowhere to go
        // here — which was true until this domain existed (ui/js/components-panel.js).
        plugins: () => pluginHost,
        log,
    });
    // This session's channel to that domain. A claim is the first moment a session
    // could call a plugin, so it is the first moment declaring one is worth doing
    // (ui/plugin-link.js offer). Never awaited: a declaration landing a heartbeat
    // later is a plugin appearing in a session that is already running, not a reason
    // to keep the window waiting on a push.
    function announcePlugins(base, slotId = "") {
        if (!base || !hostCore.backendRemote(window.id, slotId))
            return;
        pluginLink.offer(base).catch((e) => log(`[plugin] declaring to ${base} failed: ${(e && e.message) || e}`));
    }
    // An install, a removal or a stop changed what every session is offered, so the
    // declarations are re-pushed before the answer reaches the page — the same rule
    // as the desktop shell (ui/main.js redeclare). A session-domain write changes
    // nothing here, and a failed write changed nothing at all.
    function redeclare(res) {
        if (res && res.ok && res.place === "client") {
            pluginLink.refresh().catch((e) => log(`[plugin] re-declaring failed: ${(e && e.message) || e}`));
        }
        return res;
    }
    // The About pane's update button: the same check and download the desktop shell
    // runs (ui/update-service.js), over the same release, with one honest difference
    // — this process cannot start an Intent, so it cannot install what it fetched.
    // The page hands the downloaded path to its own WebView shell instead
    // (window.clutchShell.installApk, android/.../UpdateInstaller.kt), which is the
    // half of the update that lives on the Kotlin side. The bridge verb says so
    // rather than pretending a phone app can replace itself.
    const updates = createUpdateService({
        platform: "android",
        arch: process.arch, // nodejs-mobile reports the ABI it was built for: arm64-v8a -> "arm64"
        mobile: true,
        // HOME is filesDir (N2), so this is filesDir/updates: the ONE directory
        // res/xml/file_paths.xml publishes through the FileProvider, and the only one
        // UpdateInstaller will accept a path from
        updatesDir: path.join(os.homedir(), "updates"),
        install: () => ({
            ok: false,
            error: "the phone's shell installs an APK — the page calls window.clutchShell.installApk for that",
        }),
        log,
    });
    // N5's minimal window mapping: the whole app is ONE window. host-core sends
    // backend:base-changed through this handle; the bridge fans it out over SSE.
    const bus = { broadcast: () => { } };
    const window = {
        id: 1,
        isDestroyed: () => false,
        send: (channel, payload) => bus.broadcast(channel, payload),
    };
    // The reconnect ladder, on the side that survives the freeze (ui/tunnel-ladder.js
    // explains the split it closes). On the phone it matters most: the renderer is
    // the part Android suspends while the app is in the background, and the engine
    // — this process, held by TunnelService's foreground service — is the part that
    // keeps running. The secret comes from the same cache connectTunnel itself
    // reads (ssh_secrets), so an attempt here never has to ask for anything.
    // The wake-lock marker (M4). TunnelService — the foreground service that holds
    // this engine — keeps the CPU awake only while $HOME/tunnel.state says the user
    // wants a tunnel, and it WATCHES the file instead of sampling it, so the lock
    // follows this write. It has to be a file: NodeEngine's JNI surface is one call
    // that starts node and answers nothing (startNodeWithArguments), so a marker
    // under HOME is the channel this app already uses for bridge.port. `armed` is
    // the whole answer: a connect that succeeded set it, Disconnect and the outage's
    // Cancel cleared it, and the ladder's own stand-downs (nothing left to dial
    // with, the hop came back on its own) cleared it too — so a phone that can no
    // longer redial does not hold the processor awake for a tunnel it is not going
    // to get.
    //
    // The WORD is "wanted", not "up": "up" is the hop's own word
    // (`tunnelStatus().active` / `hopState()` — the gate passed, the forward
    // answers), and this file means the standing INTENT, which is already true
    // before anything is dialled and stays true across a redial. One word for one
    // fact, so no reader can take the intent for liveness.
    //
    // Both markers are the same shape — decide the word, read, write only on a
    // change — so the writing lives once. A failed write is logged and swallowed:
    // a marker is a hint to a native service, never the engine's own work.
    function writeMarker(file, want) {
        let current = null;
        try {
            current = fs.readFileSync(file, "utf8");
        }
        catch (e) {
            /* absent on the first write */
        }
        if (current === want)
            return; // nothing changed: no write at all
        try {
            fs.writeFileSync(file, want);
        }
        catch (e) {
            log(`[wake] could not write ${file}: ${(e && e.message) || e}`);
        }
    }
    const wakeMarker = path.join(os.homedir(), "tunnel.state");
    function writeWakeMarker(state) {
        writeMarker(wakeMarker, state && state.armed ? "wanted" : "idle");
    }
    // The second marker (P5-2): "a turn is being driven on this device RIGHT NOW".
    // That is not the standing intent above and not the run-slot lease either — the
    // lease also stays held between two page calls while a turn is merely OPEN, and
    // a phone must not keep its CPU awake for a turn nobody is stepping. So the word
    // is written from the loop's own busy edges (ui/run-session.js onBusy): "busy"
    // on entry of the first call, "idle" when the last one returns. Anything that is
    // not "busy" reads as idle. TunnelService watches HOME for both writes and holds
    // the CPU while EITHER word says yes; see runBusy() there.
    const runMarker = path.join(os.homedir(), "run.state");
    function writeRunMarker(busy) {
        writeMarker(runMarker, busy ? "busy" : "idle");
    }
    // ONE LADDER PER TUNNEL (desktop parity, ui/src/host/main.ts): a reconnect
    // belongs to the hop the user won on, and with two tabs on two machines the
    // hops cannot share one standing intent — a redial driven by B's loss would
    // dial the wrong host, or the right one twice. The empty key is the window's
    // own (un-named) tunnel, the picker's.
    const lostSlots = new Map(); // id key -> the {winId, slotId} claims that hop owned
    const ladders = new Map(); // id key -> its ladder
    function publishWake() {
        let armed = false;
        for (const l of ladders.values()) {
            if (l.state && l.state().armed)
                armed = true;
        }
        writeWakeMarker({ armed });
    }
    function ladderFor(id) {
        const key = id == null ? "" : String(id);
        const known = ladders.get(key);
        if (known)
            return known;
        const made = createTunnelLadder({
            connect: (cfg, onProgress) => key ? tunnel.connectTunnelOn(key, cfg, onProgress) : tunnel.connectTunnel(cfg, onProgress),
            status: () => (key ? tunnel.statusOf(key) : tunnel.tunnelStatus()),
            secretFor: (host, user, port) => getSshSecret(host, user, port),
            // every change of the standing intent goes to the marker above — including
            // the disarmings that happen inside the ladder and reach no call site here
            onState: () => publishWake(),
            // the hop is back: re-bind THIS window's claim through host-core's own
            // verdict (heartbeat first, then the forward to the SAME remote session),
            // which is also how the session's window contract is re-armed on the far
            // side while the phone is still in the background
            onUp: async () => {
                const claims = lostSlots.get(key) || [];
                lostSlots.delete(key);
                for (const slot of claims) {
                    const url = await hostCore.ensureSlotBackend(window, slot.slotId, true);
                    // the same session claimed from a fresh hop: its channel moved with the hop
                    announcePlugins(url, slot.slotId);
                    log(`[ladder] slot ${slot.slotId || "(default)"} re-bound: ${url || "parked (the far session is not provably there yet)"}`);
                }
            },
            log,
        });
        ladders.set(key, made);
        return made;
    }
    // the window's own tunnel (the picker's): the one every call site that
    // predates named tunnels means
    const ladder = ladderFor(null);
    // One run-loop instance per SLOT (tab). The phone is one window, but a window
    // can now hold several tabs, each with its own session — two turns run in
    // parallel exactly as two desktop windows did. Instances are replaced when the
    // base URL, the mode or the project changes, and cleared when the slot ends.
    const runInsts = new Map(); // slotId -> {run, base, mode, project}
    const busySlots = new Set(); // slots whose loop is busy right now
    function slotKey(slotId = "") {
        return slotId || "(default)";
    }
    function flushSlot(slotId = "") {
        const inst = runInsts.get(slotId);
        if (!inst)
            return;
        runInsts.delete(slotId);
        busySlots.delete(slotId);
        stopAndFlush(inst.run, { driving: !!inst.driving }).catch(() => { });
    }
    function flushAllRuns() {
        for (const id of [...runInsts.keys()])
            flushSlot(id);
        writeRunMarker(false);
    }
    // Stop every NAMED tunnel no window is on any more, and disarm its ladder. A hop
    // a tab opened for its own machine is not the window's own tunnel, so nothing
    // else would ever close it — and a process holding a wire for nobody is exactly
    // the leak this file's single `stopTunnel()` could not see. Called after claims
    // are released, never before: a tunnel with a window still on it is a working
    // one. Desktop parity (ui/src/host/main.ts stopIdleTunnels).
    async function stopIdleTunnels(except = null) {
        for (const t of tunnel.listTunnels()) {
            if (!t.tunnelId || !t.active)
                continue;
            // a hop this same turn has just PROVED and is about to hand to the window
            // (`switchTo`): it has no claim yet, so the question below would call it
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
                log(`[tunnel] stopping ${t.tunnelId} failed: ${(e && e.message) || e}`);
            }
        }
    }
    // The picker's move, the one step that spends the window's own hop — and the one
    // step `disconnect` and `switchTo` (make-before-break) share, because leaving a
    // host means the same thing in both: this window's own claim ends, and
    // everything else on that wire is handed over rather than cut.
    //
    // A tab's claim (slotId) outlives the hop by design — releaseTunnelBackends
    // detaches its forward, leaving the session id and port alive, so its next
    // claim re-binds the SAME session over whatever hop exists then. When a tab is
    // still riding the hop this window is leaving, the wire is HANDED OVER
    // (`tunnel.keepPrimaryHop`): it stays, answers for its host's id, and the tab's
    // forward, URL and run are untouched. `handover` asks for that even with nobody
    // riding, because it also empties the window's own role for `adoptPrimary`;
    // `except` is the URL of the hop just proved, which `stopIdleTunnels` must not
    // reap before the window has claimed on it. Desktop parity (ui/src/host/main.ts
    // leavePrimaryHop).
    async function leavePrimaryHop(winId, { handover = false, except = null } = {}) {
        ladderFor(null).noteUserLeft(); // the user leaving: the standing intent goes with them
        const st = tunnel.tunnelStatus();
        const url = st && st.url ? st.url : null;
        const onHop = url ? hostCore.claimsOnTunnel(url) : [];
        const mine = onHop.filter((s) => s.winId === winId && !s.slotId);
        const riders = onHop.filter((s) => !(s.winId === winId && !s.slotId));
        const keptId = handover || riders.length ? tunnel.keepPrimaryHop() : null;
        if (keptId) {
            // the move, and nothing else: this window's own default claim goes, every
            // tab on that machine keeps working
            for (const s of mine)
                await hostCore.releaseSlot(s.winId, s.slotId, { leaving: true });
            if (riders.length) {
                log(`[disconnect] hop to ${keptId} kept: ${riders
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
    // Stop flush: same logic as ui/main.js stopAndFlush — write the aborted final
    // before the loop is abandoned, so a cold restart sees a closed turn.
    // `driving` says a drive of this same instance is ALREADY in flight (the
    // page's own run:run / run:drive, or a resume): then the flush must only
    // record the stop. Its drive()/step() would be a second wheel on the turn,
    // the loop refuses that with `run_active` (ui/src/host/run.ts), and the
    // refusal used to paint a spurious `error` status over a run that was still
    // unwinding — dropping the page's Stop button back to Run mid-stop.
    async function stopAndFlush(run, opts = {}) {
        run.stop();
        if (opts.driving)
            return;
        try {
            await run.drive();
        }
        catch (e) {
            try {
                await run.step();
            }
            catch (_e) {
                /* aborted final write may fail if backend is gone: ignore */
            }
        }
    }
    // One instance-building path for start and state, exactly as ui/main.js's
    // ensureRunInstance: built when absent, rebuilt when the base, the mode or the
    // project changed. Answers {run} or {error, code}.
    async function ensureRun(slotId, payload) {
        const mode = payload && (payload.mode === "chat" || payload.mode === "work") ? payload.mode : "";
        const project = String((payload && payload.project) || "");
        let base = (await hostCore.ensureSlotBackend(window, slotId)) || null;
        if (!base)
            return { error: "no session — the backend is not running", code: "no_session" };
        const mod = loadSessionModule();
        const createSessionRun = mod && mod.createSessionRun;
        if (!createSessionRun)
            return { error: "the run loop is not available in this build" };
        const rev = typeof mod.llmSettingsRev === "function" ? mod.llmSettingsRev() : "";
        const inst = runInsts.get(slotId);
        // a settings save must reach the NEXT turn of an existing tab; never replace
        // an instance that is mid-drive (two loops on one turn)
        if (inst &&
            (inst.driving || (inst.base === base && inst.mode === mode && inst.project === project && inst.rev === rev))) {
            return { run: inst.run };
        }
        const build = (at) => createSessionRun({
            base: at,
            mode: mode || undefined,
            project: project || undefined,
            onEvent: (ev) => window.send("run:event", { slotId, event: ev }),
            // the CPU-awake marker is about the DEVICE, not one tab: any slot busy
            // keeps it, and it goes idle only when the last one returns
            onBusy: (b) => {
                if (b)
                    busySlots.add(slotId);
                else
                    busySlots.delete(slotId);
                writeRunMarker(busySlots.size > 0);
            },
            warn: (msg) => log(`[run] slot ${slotKey(slotId)}: ${msg}`),
            // The three things the other authors need from the host core: the slot's
            // own journal (the `loop` and `lock` authors write through it), the session
            // id a binding is identified by, and the slot itself. Injected like the
            // desktop shell does — `run-session.js` must never require host-core, which
            // is the journal's home and would be a cycle.
            journalFor: () => hostCore.journalFor(window, slotId),
            session: () => hostCore.sessionIdFor(window.id, slotId),
            slot: slotId,
        });
        let run;
        try {
            run = await build(base);
        }
        catch (err) {
            // The base was handed out by a claim whose forward no longer carries bytes —
            // the far session ended under a listener that still accepts connections (the
            // freeze's lease lapse, a hop that bounced). The first thing that notices is
            // a request with no HTTP status at all, and every press would end in the same
            // bare "fetch failed". So drop that forward and ask once more: the claim
            // re-binds the SAME session through the live hop, and the run the user pressed
            // for happens. (The desktop's ensureRunInstance does exactly this; the phone
            // did not, which is why its second press failed the same way.)
            if (!outage.unreachableSession(err))
                throw err;
            log(`[run] slot ${slotKey(slotId)} session unreachable (${(err && err.message) || err}); re-binding its forward`);
            hostCore.dropSlotForward(window.id, slotId);
            const again = await hostCore.ensureSlotBackend(window, slotId);
            if (!again || again === base)
                throw err;
            base = again;
            run = await build(base);
        }
        runInsts.set(slotId, { run, base, mode, project, rev, driving: false });
        return { run };
    }
    // ONE wheel per turn, the same refusal the desktop host makes (ui/src/host/
    // main.ts refuseIfDriving): a start/step/drive/run for a slot whose instance is
    // already driving is answered before it can touch the loop. Two drivers of one
    // turn are not stopped by the session's lease — claim_run refuses only a
    // DIFFERENT project (agent/base.py) — and the `finally` of the second entry
    // clears the flag the REAL driver set, so the next state() rebuilds the
    // instance under a live turn and the rebuilt one takes the slot over. The page
    // treats `run_active` as a fact, not a failure (render-events.ts resumeTurn).
    const refuseIfDriving = (inst) => inst && inst.driving
        ? { ok: false, error: "this window is already driving this turn", code: "run_active" }
        : null;
    // ---- what a failed run answer says, and what an outage costs -------------
    //
    // Both live in ui/src/host/outage.ts, shared with the desktop shell, because
    // THIS file is where the fourth field test failed: a platform freeze (9m 3s,
    // then 13m 27s) let the far session's 120 s lease lapse, the supervisor reaped
    // it, and the run that was in flight when the app was frozen came back as
    // `run failed: fetch failed` — with the recovery that release had shipped for
    // exactly this, in the other shell. The page then had nothing to press: each
    // later send met the same dead forward ("fetch failed"), and the only way out
    // was to close the app.
    //
    // So an unreachable session is answered `no_session` here too, with the dead
    // forward dropped (the next claim re-binds the SAME session through the live
    // hop), and a turn that was already open is RESUMED — driven from the log it
    // still holds — instead of charged to the wire.
    const outage = useUI("outage.js");
    // the freeze's own span is loop-watch's: "the engine was not running for 9m 3s"
    // is the difference between a mystery and a fact in the log
    const loopWatch = useUI("loop-watch.js");
    function runFailure(err, slotId) {
        return outage.classifyFailure(err, {
            dropForward: typeof slotId === "string" ? () => hostCore.dropSlotForward(window.id, slotId) : null,
            say: (line) => log(`[run] ${line}`),
            // the wire's own words (journal.wireWords): the line quotes the forward and
            // the tunnel instead of naming a cause nobody authored
            journal: typeof slotId === "string" ? hostCore.journalFor(window, slotId) : null,
        });
    }
    // The shell's half of ui/outage.ts's recovery: this app is ONE window (N5), so
    // the claim, its forward and the log line are keyed by the slot alone.
    function redriveAfterOutage(slotId, payload, inst, err) {
        return outage.redriveAfterOutage({
            err,
            payload,
            inst,
            watch: loopWatch,
            say: (line) => log(`[run] slot ${slotKey(slotId)}: ${line}`),
            dropForward: () => hostCore.dropSlotForward(window.id, slotId),
            rebase: () => hostCore.ensureSlotBackend(window, slotId),
            // ensureRun answers {run}; the recovery drives an INSTANCE, so the map's own
            // object is handed back — the same one `driving` is set on
            ensure: async (asked) => {
                const got = await ensureRun(slotId, asked);
                if (got.error)
                    return got;
                return { inst: runInsts.get(slotId) };
            },
            // The wire, as this slot's OWN document reports it (host-core.journalFor):
            // while the ladder is redialling the hop is not up, and a claim made then is
            // refused for that reason alone — not as a verdict about the turn. The wait
            // listens for the fact instead of asking the endpoint, and a slot that has
            // said nothing yet is not an outage (the fold answers `null`).
            journal: hostCore.journalFor(window, slotId),
        });
    }
    // Which hop a page's question is about: nothing = the window's own tunnel (the
    // picker's, un-named); an object = a MACHINE ({host,user,port}), whose id is
    // built here with the same tunnelId the dial used — the page holds hosts and
    // never keys; a string = an id this host handed out.
    function endpointId(what) {
        if (!what)
            return null;
        if (typeof what === "string")
            return what;
        if (typeof what !== "object" || !what.host || !what.user)
            return null;
        return tunnelId(what.host, what.user, what.port);
    }
    // the bridge surface: ui/main.js's ipcMain handlers, one for one
    const handlers = {
        clutchApi: {
            baseUrl: async (slotId) => {
                const slot = typeof slotId === "string" ? slotId : "";
                try {
                    // null = no session (no tunnel, and no local mode to fall back to):
                    // the renderer shows "not running" and waits for backend:base-changed
                    const base = (await hostCore.ensureSlotBackend(window, slot)) || null;
                    // the claim is also the one moment this session may be told what this
                    // client runs — a push, never a gate (announcePlugins)
                    announcePlugins(base, slot);
                    return base;
                }
                catch (err) {
                    log(`[backend] api:base failed for slot ${slotKey(slot)}: ${err && err.message}`);
                    return null;
                }
            },
            slotStatus: async (slotId) => {
                const slot = typeof slotId === "string" ? slotId : "";
                const status = hostCore.slotStatus(window.id, slot);
                return { ...status, running: runInsts.has(slot) };
            },
            // the renderer leaving a session (the conn-lost dialog's Cancel, or one
            // tab closing). A named slot releases only that tab; no slot releases
            // every claim this window holds. The tunnel goes only when nobody is left.
            releaseSession: async (slotId) => {
                if (typeof slotId === "string" && slotId) {
                    flushSlot(slotId);
                    await hostCore.releaseSlot(window.id, slotId);
                }
                else {
                    flushAllRuns();
                    await hostCore.releaseWindowBackends(window.id);
                }
                if (!hostCore.anyTunnelWindow()) {
                    // the outage's Cancel: this window was the last one on the hop and the
                    // user is done with it, so nothing may redial this host behind them
                    ladderFor(null).noteUserLeft();
                    await tunnel.stopTunnel();
                    // …including a NAMED hop this window was the last one on: the window's
                    // own tunnel is not the only one a Cancel can leave behind
                    await stopIdleTunnels();
                }
                return { ok: true };
            },
            // Pin the endpoint this slot's NEXT claim must use — the desktop's
            // `slot:set-target` / `slot:get-target` IPC (ui/main.ts), which the phone's
            // host never grew. The page's claim names the machine its file lives on
            // (slots.ts pinSlot), and this host keeps no local supervisor to fall back
            // to (N4): with the pin discarded, the claim followed the PRIMARY hop — so a
            // window that had moved, or had re-dialled, claimed on an empty hop while
            // the hop that really serves that machine was up, and the tab said "no
            // session there right now" over a file the picker was listing.
            setSlotTarget: async (slotId, target) => {
                const slot = typeof slotId === "string" ? slotId : "";
                try {
                    hostCore.setSlotTarget(window.id, slot, target || null);
                    return { ok: true };
                }
                catch (err) {
                    return { ok: false, error: String((err && err.message) || err) };
                }
            },
            getSlotTarget: async (slotId) => hostCore.getSlotTarget(window.id, typeof slotId === "string" ? slotId : ""),
            // Settle a claim whose claiming window may be gone — the desktop's
            // `claim:settle`: this device's own kernel answers for the pid it is asked
            // about, and the request is relayed to the machine that holds the lock. The
            // page never decides this, and every doubt is reported rather than thrown.
            settleClaim: async (slotId, project, owner) => {
                const slot = typeof slotId === "string" ? slotId : "";
                try {
                    return await hostCore.settleClaim(window.id, slot, project, owner || null);
                }
                catch (err) {
                    return { verdict: "doubt", why: String((err && err.message) || err) };
                }
            },
            // The page's own fact (journal.ts's `viewer`): the desktop's `page:fact`,
            // one for one over the bridge. Whether a page is watching is something only
            // the page knows — on the phone this is the screen going dark, the WebView
            // being frozen, the app being unloaded — and the host used to infer it from
            // a silent stream, which is how "the user put the phone down" became
            // "connection lost". The cause comes from the page because the page is the
            // only thing that can name it; a value or cause outside the frozen
            // vocabulary is REFUSED by the journal (thrown here, logged, never guessed),
            // so a typo cannot widen the words a fact is allowed to use.
            reportViewer: async (slotId, value, cause) => {
                const slot = typeof slotId === "string" ? slotId : "";
                try {
                    const journal = hostCore.journalFor(window, slot);
                    if (!journal)
                        return { ok: false, error: "no journal for this slot" };
                    journal.writer("page").emit(String(value || ""), {
                        cause: cause == null || cause === "" ? null : String(cause),
                    });
                    // The report reaches the LOG, not only the journal: the journal is
                    // memory, so "the screen went dark at 10:04" would otherwise be the one
                    // fact a report from the field cannot check — and on this device it is
                    // the fact that separates "the user put the phone down" from a frozen
                    // app or a wire that died, beside the loop watch's span.
                    log(`[viewer] slot ${slotKey(slot)}: ${String(value || "")}` +
                        (cause == null || cause === "" ? "" : ` (${cause})`));
                    return { ok: true };
                }
                catch (err) {
                    log(`[journal] page fact refused for slot ${slotKey(slot)}: ${(err && err.message) || err}`);
                    return { ok: false, error: String((err && err.message) || err) };
                }
            },
            // the document as it stands now, for a page that has just attached — the
            // desktop's `journal:now`, one for one: a push only exists once a fact
            // happens, and a reloaded tab must not paint "not heard" over facts the
            // host already knows
            foldOf: async (slotId) => {
                const slot = typeof slotId === "string" ? slotId : "";
                const journal = hostCore.journalFor(window, slot);
                return journal ? journal.fold() : null;
            },
        },
        clutchSettings: {
            save: async (data) => {
                try {
                    writeSettingsMirror(data);
                    return { ok: true };
                }
                catch (e) {
                    return { ok: false, error: String((e && e.message) || e) };
                }
            },
            ensure: async (data) => {
                try {
                    return ensureSettingsMirror(data, log);
                }
                catch (e) {
                    return { ok: false, error: String((e && e.message) || e) };
                }
            },
            // what the file holds, asked of the file: the page's localStorage copy of the
            // same knobs answers for the last save THIS window made, and on a phone it
            // does not even live where the file does (HOME is the app's filesDir). Same
            // answer shape as the desktop's settings:read, key as a boolean.
            read: async () => {
                try {
                    return { ok: true, settings: describeSettings() };
                }
                catch (e) {
                    return { ok: false, error: String((e && e.message) || e) };
                }
            },
        },
        // the project locks the session HOST can see, and the one action a user is
        // allowed: reclaim a project whose claiming window is PROVEN gone — the same
        // two verbs as the desktop's `locks:*` handlers (ui/main.js). The base comes
        // from THIS window's own claim, so a window working through a tunnel asks the
        // far supervisor, which is the machine that holds the lock. A claim this
        // device made cannot be checked over there (its kernel has never heard of the
        // pid), so the far side records it and waits for the claimant's own machine
        // to speak — this one. Hence the same split as the desktop: the list carries
        // this kernel's verdict per lock, and the reclaim relays it as a witness, so
        // a page cannot talk the host into freeing a live window's project.
        clutchLocks: {
            list: async (slotId) => {
                const base = hostCore.supervisorBaseFor(window.id, typeof slotId === "string" ? slotId : "");
                if (!base)
                    return { error: "this window has no session host" };
                const listed = await sessions.supervisorLocks(base);
                if (!listed || !Array.isArray(listed.locks))
                    return listed;
                return { locks: listed.locks.map(sessions.annotateClaimLiveness) };
            },
            reclaim: async (project, slotId) => {
                const base = hostCore.supervisorBaseFor(window.id, typeof slotId === "string" ? slotId : "");
                if (!base)
                    return { revoked: false, why: "this window has no session host" };
                const key = String(project || "");
                const listed = await sessions.supervisorLocks(base);
                const witness = sessions.claimWitness(listed && listed.locks, key);
                return sessions.supervisorLockReclaim(base, key, witness);
            },
        },
        clutchTunnel: {
            // every connect goes through the ladder: the user's own act owns the wire
            // (nothing dials behind it) and a connect that WINS is the standing intent
            // the ladder may redial on the next hop loss (ui/tunnel-ladder.js)
            // WHICH tunnel this is, is the `endpoint` flag, and it is the whole
            // difference between one remote and N: a tab's own machine (conn-flow
            // connectTabMachine) is dialled as ITS OWN tunnel, whose id the shell
            // derives from the host the page named — two tabs on two machines then hold
            // two hops. Every other dial is the window's own tunnel (the picker's),
            // which keeps its MOVE: one host for the window. Desktop parity
            // (ui/src/host/main.ts tunnel:connect).
            connect: (cfg) => {
                const id = cfg && cfg.endpoint ? tunnelId(cfg.host, cfg.user, cfg.port) : null;
                return ladderFor(id).userConnect(cfg, (stage) => {
                    log(`[stage] ${stage}`); // see progress in switchTo: the log's timeline
                    bus.broadcast("tunnel:progress", stage);
                });
            },
            // A machine ({host,user,port}) or an id: the status of THAT hop, or of the
            // window's own when nothing is named — the desktop's `tunnel:status`
            // (ui/main.ts). The phone answered one hop only here, whatever the page
            // asked about, and the page asks it PER TAB (slots.ts tunnelNow/hopUpFor,
            // before every claim and before every cached-view decision): a tab whose own
            // hop WAS up read as down (a needless re-dial) and a window that had moved
            // read the tab's machine as up when nothing served it.
            //
            // LOOKUP ONLY for a named machine: nothing here may put a hop in the
            // registry, or listTunnels() would offer the picker a device this phone is
            // not on.
            status: async (what) => {
                const id = endpointId(what);
                if (id && !held(id))
                    return { active: false, url: null, target: null, execBridge: null };
                return id ? tunnel.statusOf(id) : tunnel.tunnelStatus();
            },
            // WHICH hops are up, for the page's own record of them (slots.ts
            // refreshHopMirror): `hopUpFor` answers the cached-view question from that
            // mirror, so the page re-reads it after every hop end — including the one the
            // user asked for, which no `tunnel:ended` announces. A surface with no `list`
            // leaves the page remembering the machine it just left, and every tab on it
            // paints its cached picture over a hop nobody serves.
            list: async () => tunnel.listTunnels(),
            // MAKE-BEFORE-BREAK: the picker's move, proved BEFORE it is paid for.
            //
            // `connect` below is a move on this shell by construction (one hop, one
            // window: tunnel-connect renames the primary, or resets it, for a different
            // host), and the page drops the standing intent before it asks (conn-flow's
            // connSwitch). That order is what the field reported on 2026-12-02: choosing
            // fanshu@124.220.181.109:6001 cost the working hop to
            // ubuntu@124.220.181.109:22 at the moment it was asked for, and then sat in
            // "Connecting" — paid for before it had proved anything.
            //
            // So a move to a DIFFERENT host while this device holds a live hop is two
            // steps in THIS order: prove the target as its own hop (the same dial, the
            // same bootstrap, the same stages, under the target's own id — exactly what a
            // tab's dial does), and only then spend the old one. A proof that fails costs
            // nothing: nothing was stopped, renamed or released, and the answer names the
            // hop that is still standing (`kept`).
            //
            // Nothing live, or the same host: the ordinary path, where there is nothing
            // to lose (a hop that is already up is reused by the dial itself).
            switchTo: async (cfg) => {
                const host = cfg && cfg.host;
                const user = cfg && cfg.user;
                const port = Number((cfg && cfg.port) || 22);
                if (!host || !user)
                    return { ok: false, error: "host and user are required" };
                const progress = (stage) => {
                    // the log's own timeline, before the page's bar — a stall otherwise
                    // reaches a report as a frozen "Connecting…" label and nothing else
                    log(`[stage] ${stage}`);
                    bus.broadcast("tunnel:progress", stage);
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
                catch (e) {
                    proof = { ok: false, code: "unknown", error: String((e && e.message) || e) };
                }
                if (!proof || !proof.ok) {
                    const error = (proof && proof.error) || "could not connect";
                    log(`[switch] ${wantId} did not come up (${error}); ${hereId} left exactly as it was`);
                    // The CODE travels with the sentence, exactly as the desktop's
                    // `tunnel:switch` does (ui/main.ts). The page decides what to do about a
                    // failure from the shell's own classification — `auth` and
                    // `auth-passphrase` are what raise the password dialog (conn-flow.ts
                    // handleSshConnect), never the text — so a refusal that dropped the code
                    // is a refusal the page can only read as prose: the field report is
                    // "authentication failed (wrong password or no matching SSH key)" and no
                    // password box ever appeared, for ANY host, on a phone that always holds
                    // a live hop (so every connect is a move, and every move comes through
                    // here). The desktop's copy of this handler was fixed when the codes
                    // were introduced (45fa034); the phone's was left behind.
                    return { ok: false, code: (proof && proof.code) || "unknown", error, kept: hereId };
                }
                // 2. it answered: give up the old hop (a tab still on it keeps the wire)
                const left = await leavePrimaryHop(window.id, { handover: true, except: proof.url });
                // 3. …and the window's own role moves onto the proven hop
                const adopted = tunnel.adoptPrimary(wantId);
                if (!adopted) {
                    await tunnel.stopTunnelOn(wantId);
                    const error = `the hop to ${host}:${port} came up but could not take this window's place`;
                    log("[switch] " + error);
                    return { ok: false, error, kept: left.keptId };
                }
                // this hop is the WINDOW's own now, not a tab's endpoint: its own ladder
                // must not redial it beside the window's, and the window's ladder takes
                // over the standing intent for the host the user just moved to
                ladderFor(wantId).noteUserLeft();
                ladderFor(null).noteConnected({ host, user, port, usedSecret: proof.usedSecret });
                log(`[switch] moved ${hereId} -> ${adopted}; the old hop was spent only after the new one answered`);
                return { ok: true, url: proof.url, from: hereId, kept: left.keptId };
            },
            disconnect: async (where) => {
                const id = endpointId(where);
                if (id) {
                    // ONE endpoint: the user is done with that machine. Its ladder goes
                    // with it (nothing may redial a host they left) and only the claims
                    // whose forward went through it are released — every other hop keeps
                    // working. A machine this process is not on is a no-op.
                    ladderFor(id).noteUserLeft();
                    const st = held(id);
                    if (st && st.currentUrl)
                        await hostCore.releaseTunnelBackends(st.currentUrl);
                    if (st)
                        await tunnel.stopTunnelOn(id);
                    return { ok: true };
                }
                const left = await leavePrimaryHop(window.id);
                return left.keptId ? { ok: true, kept: left.keptId } : { ok: true };
            },
        },
        // the plugin tab, one for one with the desktop's `components:*` ipcMain
        // handlers (ui/main.js:178-211). The bridge route names no window — this app
        // IS one window (N5) — so every verb is asked about THIS window's session,
        // which is what makes "install onto the machine I am working on" resolve to
        // the tunnel's far side.
        clutchComponents: {
            list: async () => componentsView.list(window),
            market: async (opts) => componentsView.market(opts || {}),
            // the reverse verbs, named the way the host names them: `versions` asks what
            // one machine holds, `remove` asks it to let one go (the host may refuse —
            // something is running it — and that arrives as the error inside the answer).
            // Each write carries the PLACE the row it came from was read at, because the
            // page draws both ledgers in one list and a name alone does not say which
            // machine is being asked (ui/components-view.js whereFrom)
            versions: async (name, place) => componentsView.versions(String(name || ""), String(place || ""), window),
            // the three writes go through `redeclare`: a client-domain change is a tool
            // appearing in every session this client serves (ui/plugin-link.js), and the
            // answer is the one place that knows a write happened
            remove: async (name, opts, place) => redeclare(await componentsView.remove(String(name || ""), opts || {}, String(place || ""), window)),
            // the switch: the state being ASKED FOR travels, not a verb translated
            setDisabled: async (name, disabled, place) => redeclare(await componentsView.setDisabled(String(name || ""), Boolean(disabled), String(place || ""), window)),
            install: async (name) => redeclare(await componentsView.install(String(name || ""), window, {
                // one line at a time to the page that asked, on the channel the shim
                // subscribes to; the window handle fans it out over the bridge's SSE
                progress: (stage) => window.send("components:progress", stage),
            })),
            // the knobs a component declares — the same two verbs the desktop's
            // `components:settings` pair serves, so a page on the bridge is not offered
            // a form whose submit has no route
            settings: async (name, place) => componentsView.settings(String(name || ""), String(place || ""), window),
            setSetting: async (name, values, place) => redeclare(await componentsView.setSetting(String(name || ""), values, String(place || ""), window)),
            // the mirrors a failed fetch is retried through: a read, and the two writes
            // that move the user's half of the list (ui/mirrors.js). Each write answers
            // with the list as it now is, so the page draws what was written.
            mirrors: async () => componentsView.mirrors(),
            addMirror: async (url) => componentsView.addMirror(String(url || "")),
            removeMirror: async (url) => componentsView.removeMirror(String(url || "")),
        },
        // the About pane's update button, one for one with the desktop's `update:*`
        // ipcMain handlers. The version compared against comes from the PAGE: its
        // stamp (ui/version.js) is the number its About row is showing, and nothing on
        // this side knows it (the engine's package carries no version of its own).
        clutchUpdate: {
            check: async (current) => updates.check({ current: String(current || "") }),
            download: async () => updates.download({
                // the bridge fans this out over its SSE stream, which ui/bridge-shim.js
                // turns back into the "update:progress" channel the page subscribed to
                onProgress: (stage) => window.send("update:progress", stage),
            }),
            install: async (file) => updates.install(String(file || "")),
        },
        // the host-side run loop (P1-4), one for one with the desktop's `run:*`
        // ipcMain handlers. The page calls start/drive/stop/step/state; live events
        // go out on the bridge's SSE stream (window.send → bus.broadcast). The
        // instance is rebuilt when the base URL, the mode or the project changes,
        // and `state` builds it too — that is the resume question the page asks
        // when it comes up with a project (P2-3).
        clutchRun: {
            start: async (first, second) => {
                const slotId = typeof first === "string" ? first : "";
                const payload = typeof first === "string" ? second : first;
                try {
                    const task = String((payload && payload.task) || "");
                    const got = await ensureRun(slotId, payload);
                    if (got.error)
                        return { ok: false, error: got.error, code: got.code || null };
                    const inst = runInsts.get(slotId);
                    const taken = refuseIfDriving(inst);
                    if (taken)
                        return taken;
                    if (inst)
                        inst.driving = true;
                    try {
                        await got.run.start(task);
                        return { ok: true };
                    }
                    finally {
                        if (inst)
                            inst.driving = false;
                    }
                }
                catch (err) {
                    log(`[run] start failed: ${(err && err.message) || err}`);
                    return runFailure(err, slotId);
                }
            },
            stop: async (slotId) => {
                const slot = typeof slotId === "string" ? slotId : "";
                const inst = runInsts.get(slot);
                if (!inst)
                    return { ok: true };
                try {
                    await stopAndFlush(inst.run, { driving: !!inst.driving });
                    return { ok: true };
                }
                catch (err) {
                    return { ok: false, error: String((err && err.message) || err) };
                }
            },
            step: async (slotId) => {
                const slot = typeof slotId === "string" ? slotId : "";
                const inst = runInsts.get(slot);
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
                    // a step is a request like any other: an outage mid-step is recovered,
                    // not charged to the turn (ui/src/host/outage.ts)
                    const resumed = await redriveAfterOutage(slot, { mode: inst.mode, project: inst.project }, inst, err);
                    if (resumed)
                        return resumed;
                    return runFailure(err, slot);
                }
                finally {
                    inst.driving = false;
                }
            },
            drive: async (slotId) => {
                const slot = typeof slotId === "string" ? slotId : "";
                const inst = runInsts.get(slot);
                if (!inst)
                    return { ok: false, error: "no run instance for this slot" };
                const taken = refuseIfDriving(inst);
                if (taken)
                    return taken;
                try {
                    inst.driving = true;
                    const result = await inst.run.drive();
                    return { ok: true, result };
                }
                catch (err) {
                    // the turn the page is resuming was mid-flight when the app froze: drive
                    // it again over a re-bound session instead of ending it with the socket's
                    // own sentence
                    const resumed = await redriveAfterOutage(slot, { mode: inst.mode, project: inst.project }, inst, err);
                    if (resumed)
                        return resumed;
                    return runFailure(err, slot);
                }
                finally {
                    inst.driving = false;
                }
            },
            // run is the unified interface: start a new turn if idle, continue an
            // open one if the log has an interrupted turn. This is the ONE entry point
            // for user-initiated actions — when the user types "继续" and presses Run,
            // this handles both the "new task" and "resume" cases transparently.
            run: async (first, second) => {
                const slotId = typeof first === "string" ? first : "";
                const payload = typeof first === "string" ? second : first;
                try {
                    const task = String((payload && payload.task) || "");
                    const got = await ensureRun(slotId, payload);
                    if (got.error)
                        return { ok: false, error: got.error, code: got.code || null };
                    const inst = runInsts.get(slotId);
                    const taken = refuseIfDriving(inst);
                    if (taken)
                        return taken;
                    if (inst)
                        inst.driving = true;
                    try {
                        const result = await got.run.run(task);
                        return { ok: true, result };
                    }
                    catch (err) {
                        // THE field failure: the turn was in flight when the system froze the
                        // app, and the request that was pending came back "fetch failed" on
                        // resume. The message the user pressed Run with is already on the log,
                        // so the turn is DRIVEN, not re-asked.
                        const resumed = await redriveAfterOutage(slotId, {
                            mode: (payload && payload.mode) || (inst && inst.mode),
                            project: (payload && payload.project) || (inst && inst.project),
                            task,
                        }, inst, err);
                        if (resumed)
                            return resumed;
                        throw err;
                    }
                    finally {
                        // The wheel is THIS handler's to put down, on every answer — a turn
                        // that ended, one that failed, one the recovery resumed. 0.2.15 hung
                        // the recovery's `catch` on this try and the `finally` went with it,
                        // so the flag stayed up after the first successful turn: `driven`
                        // then said "somebody is driving" about a session nobody was
                        // stepping, every later press was refused before the loop as
                        // `run_active`, and the page — whose own answer to that refusal is
                        // "a step was already in flight… press Run again" — painted a
                        // finished session as running with no way out but a restart. The
                        // desktop's run:run has had this same finally all along.
                        if (inst)
                            inst.driving = false;
                    }
                }
                catch (err) {
                    return runFailure(err, slotId);
                }
            },
            // the RESUME question (P2-3): takes the same {mode, project} payload start
            // does, and builds the instance when the page asks before any start —
            // "there is no instance" is not an answer to "is a turn open?".
            state: async (first, second) => {
                const slotId = typeof first === "string" ? first : "";
                const payload = typeof first === "string" ? second || {} : first || {};
                try {
                    const got = await ensureRun(slotId, payload);
                    if (got.error)
                        return { ok: false, error: got.error, code: got.code || null };
                    const result = await got.run.state();
                    // `driven` is the half of the answer the fold cannot carry: a turn is
                    // open, AND this window already has a wheel on it. The page resumes
                    // only what nobody is driving (render-events.ts resumeTurn) — a
                    // second drive of one turn is the "a step is already running" the
                    // reader saw on every tab switch.
                    const inst = runInsts.get(slotId);
                    return { ok: true, result, driven: !!(inst && inst.driving) };
                }
                catch (err) {
                    // the same classifier the desktop's run:state uses: "is a turn open?"
                    // answered by a session that cannot be reached is `no_session`, not an
                    // unnamed failure — and it drops the forward that carried no bytes.
                    return runFailure(err, slotId);
                }
            },
        },
    };
    // tell every renderer the moment a tunnel dies (drops its stale API URL) — and
    // drop the forwards that URL named first: they died with the tunnel, so a
    // re-claim racing this broadcast must open a fresh one. `lost` is the same
    // per-window answer the desktop shell sends (ui/main.js): here the app IS one
    // window (N5), so it is "was that window's claim one of the hop's?".
    tunnel.onTunnelEnd(async (endedId, url, reason) => {
        // ONLY the forwards of the hop that died: with more than one endpoint open a
        // tab on another machine is working fine, and releasing its forward would
        // tear a live session off a wire nothing is wrong with. An end with no url
        // is either the window's own tunnel (everything tunnel-borne goes, as
        // before) or a named hop that never served a single forward, so there is
        // nothing of its own to release. Desktop parity (ui/src/host/main.ts).
        const affected = url
            ? await hostCore.releaseTunnelBackends(url)
            : endedId == null
                ? await hostCore.releaseTunnelBackends()
                : [];
        // the plugin port this hop carried died with it (ui/plugin-link.js hopLost):
        // the listener stays (a reconnect re-uses it) but the far-side port does not
        pluginLink.hopLost();
        // remember which slots the hop was carrying, for the ladder's re-claim —
        // the hop that ended, not "the" hop: each endpoint rejoins its own claims
        const key = endedId == null ? "" : String(endedId);
        lostSlots.set(key, affected);
        // the page hears about it (whenever it is running again) and the ENGINE acts
        // on it: while the app is in the background the renderer is frozen, so this
        // notification alone used to leave the hop dead until the user came back and
        // looked at it — the ladder below is the half that survives the freeze, and
        // it is the ended hop's own ladder (a redial driven by B's loss dials B,
        // never "the" tunnel or A)
        ladderFor(endedId).hopLost();
        const slots = affected.filter((s) => s.winId === window.id);
        bus.broadcast("tunnel:ended", { lost: slots.length > 0, slots });
        // …and the SESSION each of those slots held is no longer a backend: its forward
        // died with the hop, so the URL the page is holding is one nobody serves. Saying
        // so is the page's way back. A stale base makes the picker claim a host it cannot
        // reach (the ✓ and the selected entry both come from the base, conn-store.ts) and
        // greys the Connect of the very entry the user would redial — the field report,
        // twice: "掉线后发不出消息，也没有重连入口，只能退出重进". Null is the host's own
        // word — "I looked: there is no session" — and dropStaleBackend answers it
        // (backend-lifecycle.ts); a real URL follows the moment the ladder re-binds the
        // slot (onUp above), which is what heals the pane.
        for (const s of slots) {
            bus.broadcast("backend:base-changed", s.slotId ? { slotId: s.slotId, url: null } : null);
        }
    });
    // …and every hop SHAPE change reaches the page the same way (ui/main.js sends the
    // same channel on the desktop): the page waits for a hop to come up instead of
    // sampling it, and asks tunnel:status for what is true. It is a separate channel
    // from tunnel:ended on purpose — an end is a loss with claims to drop, and a hop
    // reaching `up` is the answer somebody was waiting for.
    tunnel.onHopChanged((hop) => bus.broadcast("tunnel:hop", hop));
    // …and the tunnel gets its journals the way it gets everything else it cannot
    // look up for itself (ui/main.ts wires the same thing on the desktop): one
    // socket serves many slots, so the `tunnel` author speaks to every journal
    // whose MACHINE it just dialled, lost or closed — the URL a redial replaced is
    // no longer what names a hop. Written here, before `start()` can hand the page
    // a way to dial, so no hop can come up before anyone is listening for it.
    tunnel.setJournalSource((hop) => hostCore.journalsOnHop(hop));
    // the forward author's seam (the same as the desktop): the local forward's
    // statements go to the slots bound to the machine it serves. Guarded because a
    // test's fake tunnel carries only the seams it predates.
    if (typeof tunnel.setRouteJournalSource === "function") {
        tunnel.setRouteJournalSource((info) => hostCore.routeJournals(info));
    }
    async function start() {
        // kill a STALE ready marker BEFORE binding: the Kotlin shell polls this
        // file every 150ms, and a marker left by a previous process life would be
        // read instantly (asset re-copy takes seconds) pointing the WebView at a
        // dead port — the bind can even land on a different port (EADDRINUSE walk
        // below). A failed boot must leave NO marker at all.
        try {
            fs.unlinkSync(path.join(os.homedir(), "bridge.port"));
        }
        catch (e) {
            /* absent on first boot */
        }
        // the same for the wake marker the foreground service polls: a "up" left by
        // a previous process life would hold this device's CPU awake for a standing
        // intent that does not exist in THIS life (nothing dials before the user does)
        try {
            fs.unlinkSync(path.join(os.homedir(), "tunnel.state"));
        }
        catch (e) {
            /* absent on first boot */
        }
        // and for the busy marker (P5-2): a "busy" left by a previous process life —
        // killed mid-turn — would keep the CPU awake for a loop that no longer exists
        // in THIS life, and nothing is driving anything before the page asks
        try {
            fs.unlinkSync(path.join(os.homedir(), "run.state"));
        }
        catch (e) {
            /* absent on first boot */
        }
        const server = await createBridgeServer({ port: bridgePort, handlers, log });
        bus.broadcast = server.broadcast;
        // readiness marker for the Kotlin shell: it polls for this file, then
        // loads the WebView at <assets ui>/index.html?bridge=<server.url>
        try {
            fs.writeFileSync(path.join(os.homedir(), "bridge.port"), String(server.port));
        }
        catch (e) {
            log(`[bridge] could not write the ready marker: ${(e && e.message) || e}`);
        }
        return server;
    }
    return { handlers, window, hostCore, start };
}
// nodejs-mobile entry (android/host/index.js calls this). The desktop shell
// has the same guards — surface engine errors in the tunnel log, never die
// silently in the background.
function main() {
    // boot forensics: every step lands in $HOME/boot-trace.log with fs sync
    // writes that bypass tunnelLog's swallow-errors contract — a silent death
    // must still leave a trace (the "app dies at tap" bug hunt, M3.5).
    //
    // Two things a reader needs from this file, and the device run showed it had
    // neither: 84 KB of accumulated trace, 125 engine starts and 121 [fatal]
    // blocks, not one of them placeable in time because no line carried a stamp.
    //
    //   * WHEN — every line carries the wall clock, so it can be read beside
    //     tunnel.log's and diag.log's, which both have one;
    //   * WHERE A LIFE BEGINS — `engine start` is written once per process. It is
    //     also the only honest record of a crash loop: the marker repeats and the
    //     stamps say how fast.
    //
    // The file is NOT truncated per process: a crash loop's proof is the previous
    // process's trace. It is capped instead, keeping the newest tail — the same
    // shape as diag.log's roll on the Kotlin side.
    const TRACE_CAP = 512 * 1024;
    const TRACE_KEEP = 256 * 1024;
    const traceFile = path.join(os.homedir(), "boot-trace.log");
    const trace = (m) => {
        try {
            try {
                if (fs.statSync(traceFile).size > TRACE_CAP) {
                    const bytes = fs.readFileSync(traceFile);
                    fs.writeFileSync(traceFile, bytes.subarray(bytes.length - TRACE_KEEP));
                }
            }
            catch (e) {
                /* no file yet, or a roll that failed: the append below is what matters */
            }
            fs.appendFileSync(traceFile, `[${new Date().toISOString()}] [boot] ${m}\n`);
        }
        catch (e) {
            /* even tracing must not throw */
        }
    };
    trace(`engine start (pid ${process.pid}), node ${process.version}`);
    const tunnel = useUI("ssh-tunnel.js");
    trace("ssh-tunnel loaded");
    // The phone's loop, watched from inside it: when the system freezes the app,
    // every deadline that expires on resume tells the wrong story (the provider
    // stalled, the far side went away) because none of them can see that the host
    // was not running. This puts the span on the shipped timeline, and the model
    // client reads the same watcher before it charges a silence to the provider.
    const loopWatch = useUI("loop-watch.js");
    loopWatch.shared().onGap((gap) => tunnel.tunnelLog(`[loop] the engine was not running for ${loopWatch.describe(gap.ms)} ` +
        `(${new Date(gap.from).toISOString()} → ${new Date(gap.to).toISOString()})`));
    trace("loop watch started");
    process.on("uncaughtException", (e) => {
        tunnel.tunnelLog("[fatal] uncaughtException: " + ((e && e.stack) || e));
        trace("uncaughtException: " + ((e && e.stack) || e));
    });
    process.on("unhandledRejection", (e) => {
        tunnel.tunnelLog("[fatal] unhandledRejection: " + ((e && e.stack) || e));
        trace("unhandledRejection: " + ((e && e.stack) || e));
    });
    const host = createAndroidHost({ tunnel });
    trace("host created, starting bridge");
    return host.start().then((server) => {
        trace("bridge listening on " + server.port);
        return server;
    }, (e) => {
        trace("start() rejected: " + ((e && e.stack) || e));
        throw e;
    });
}
module.exports = { createAndroidHost, main };
