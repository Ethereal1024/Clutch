// GENERATED FILE — do not edit; edit src/host/preload.ts and run `npm run build:host`.
// source sha256: e5a9130ab4c510eff05b25a8398ebc94c7b268742396a096ea16397b18a65ac7

"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
// Expose the backend URL + SSH tunnel bridge to the renderer.
// baseUrl is an async IPC call: the session port is only known to the main process.
const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("clutchApi", {
    // one tab's session, named by that tab's stable slotId (an absent slotId is
    // the window's default slot, which is every pre-tab call site)
    baseUrl: (slotId) => ipcRenderer.invoke("api:base", slotId),
    // claimed? which machine? is its run loop busy? — what a page reload asks
    // before re-attaching to a slot instead of spawning a second session
    slotStatus: (slotId) => ipcRenderer.invoke("slot:status", slotId),
    // this window/slot leaving its session, named by the renderer itself: a
    // renderer can only ever release what this window holds (the main process
    // reads e.sender), so the dialog's Cancel cannot take another window's
    // session down with it. No slotId = every slot this window holds.
    releaseSession: (slotId) => ipcRenderer.invoke("session:release", slotId),
    onBaseChanged: (cb) => {
        const wrap = (_e, change) => cb(change); // { slotId, url }
        ipcRenderer.on("backend:base-changed", wrap);
        return () => ipcRenderer.removeListener("backend:base-changed", wrap);
    },
    // per-slot execution endpoint: pin this tab to a machine, or to this one.
    //   { kind: "executor", id: "local" }           — this machine's supervisor
    //   { kind: "executor", target: {host,user,port} } — that machine (the host
    //                                                 derives the endpoint id from
    //                                                 the triple; the page never builds one)
    //   { kind: "executor", id: <executor id> }      — an endpoint, by its id
    //   null                                         — clear (use the default endpoint)
    // A change affects the NEXT claim, not the current session.
    setSlotTarget: (slotId, target) => ipcRenderer.invoke("slot:set-target", slotId, target),
    getSlotTarget: (slotId) => ipcRenderer.invoke("slot:get-target", slotId),
    // Is the window a claim names still there? The owner record comes from the
    // status frame; `claim:settle` answers { verdict, why } and only reclaims on a
    // proven-dead witness from the machine named in the record.
    settleClaim: (slotId, project, owner) => ipcRenderer.invoke("claim:settle", slotId, project, owner),
    // The page's own fact (journal.ts `viewer`): `watching` while the page can be
    // seen and is not frozen, `away` when it is not — with the cause it can name
    // (shown / hidden / frozen / resumed / unloaded / restored). Only the page
    // knows this; the host does not infer it from a stream that went quiet.
    reportViewer: (slotId, value, cause) => ipcRenderer.send("page:fact", slotId, value, cause),
    // The document as it stands NOW — the question a page that has just attached
    // has to ask, because a push only exists once a fact happens. Answering with
    // the host's own fold (rather than a page-side reconstruction) keeps the page
    // a projection even across a reload.
    foldOf: (slotId) => ipcRenderer.invoke("journal:now", slotId),
    // The host's fold for one slot — { slotId, fold, seq } — pushed once per
    // accepted fact. The page PAINTS this document; it never keeps one of its own
    // (a page-side copy is a second narrator with a different clock).
    onJournalFold: (cb) => {
        const wrap = (_e, push) => cb(push);
        ipcRenderer.on("journal:fold", wrap);
        return () => ipcRenderer.removeListener("journal:fold", wrap);
    },
});
contextBridge.exposeInMainWorld("clutchSettings", {
    save: (data) => ipcRenderer.invoke("settings:save", data),
    // rebuild the ~/.clutch/settings.json mirror when it is missing (self-heal)
    ensure: (data) => ipcRenderer.invoke("settings:ensure", data),
    // what that file HOLDS, asked of it. The knobs have a localStorage copy too, but a
    // copy answers "what did this window last save", not "what is configured" — the
    // file is what the next session and the LLM proxy read, and another window or a
    // text editor may have written it since. `api_key_set` is a boolean on purpose.
    read: () => ipcRenderer.invoke("settings:read"),
});
// the plugin list's channel: what each of the two places holds, what can be given
// either one, the writes (an install onto one, a removal off it, and the switch
// that stops driving a component there or starts it again), and the mirrors a
// failed fetch is retried through. Everything crosses ui/main.js, which picks the
// place from the component's own declaration (ui/components-view.js) — the
// renderer never writes anything itself and never chooses a machine.
//
// The verbs that touch a MACHINE take the slotId of the tab whose page is asking
// (the same spelling `clutchRun` uses): one tab is one session, two tabs can sit
// on two machines, and what a machine holds is only true of the tab that asked.
// The mirror verbs do not — a mirror is this window's network, not a machine's.
contextBridge.exposeInMainWorld("clutchComponents", {
    list: (slotId) => ipcRenderer.invoke("components:list", slotId),
    market: (opts) => ipcRenderer.invoke("components:market", opts),
    install: (name, slotId) => ipcRenderer.invoke("components:install", name, slotId),
    versions: (name, place, slotId) => ipcRenderer.invoke("components:versions", name, place, slotId),
    remove: (name, opts, place, slotId) => ipcRenderer.invoke("components:remove", name, opts, place, slotId),
    setDisabled: (name, disabled, place, slotId) => ipcRenderer.invoke("components:set-disabled", name, disabled, place, slotId),
    settings: (name, place, slotId) => ipcRenderer.invoke("components:settings", name, place, slotId),
    setSetting: (name, values, place, slotId) => ipcRenderer.invoke("components:set-setting", name, values, place, slotId),
    mirrors: () => ipcRenderer.invoke("components:mirrors"),
    addMirror: (url) => ipcRenderer.invoke("components:mirror-add", url),
    removeMirror: (url) => ipcRenderer.invoke("components:mirror-remove", url),
    onProgress: (cb) => {
        const wrap = (_e, stage) => cb(stage);
        ipcRenderer.on("components:progress", wrap);
        return () => ipcRenderer.removeListener("components:progress", wrap);
    },
});
// the About pane's update button. `check` takes the version the page is showing
// (ui/version.js) rather than letting the shell decide: the answer has to be about
// the number on screen. `download` streams its progress on its own channel
// (`update:progress`), because a download takes minutes and a spinner that is
// really a dead button gets pressed again.
contextBridge.exposeInMainWorld("clutchUpdate", {
    check: (current) => ipcRenderer.invoke("update:check", current),
    download: () => ipcRenderer.invoke("update:download"),
    install: (file) => ipcRenderer.invoke("update:install", file),
    onProgress: (cb) => {
        const wrap = (_e, stage) => cb(stage);
        ipcRenderer.on("update:progress", wrap);
        return () => ipcRenderer.removeListener("update:progress", wrap);
    },
});
contextBridge.exposeInMainWorld("clutchTunnel", {
    // `cfg.endpoint === true` says "this dial is for a TAB's own machine", and the
    // shell names it (a host/user/port triple). Every other dial is the window's
    // own tunnel — the picker's — which the shell names by the host it ends up on.
    // A page never sends an id: ids are the shell's bookkeeping, and a page that
    // could name one could address a hop it is not on.
    connect: (cfg) => ipcRenderer.invoke("tunnel:connect", cfg),
    // MAKE-BEFORE-BREAK: the picker's move. Same cfg as connect; the difference is
    // the ORDER inside the shell — the target is proved as its own hop first, and
    // the hop this window is on is only given up once the new one has answered, so a
    // move that fails costs the connection the user already had (ui/main.ts).
    switchTo: (cfg) => ipcRenderer.invoke("tunnel:switch", cfg),
    // `where` is that same machine ({host,user,port}) — or nothing, for the
    // window's own tunnel. Never a key.
    status: (where) => ipcRenderer.invoke("tunnel:status", where),
    disconnect: (where) => ipcRenderer.invoke("tunnel:disconnect", where),
    // list active/recently-active tunnels for the backend picker
    list: () => ipcRenderer.invoke("tunnel:list"),
    onEnd: (cb) => {
        ipcRenderer.on("tunnel:ended", cb);
        return () => ipcRenderer.removeListener("tunnel:ended", cb);
    },
    // a hop CHANGED: { id, state: "down"|"dialling"|"up", active, url, target }.
    // The announcement says WHEN to look — `status(where)` says what is true, and
    // that is the one to act on: the payload is a moment, and another window may
    // already have moved the hop on.
    onHop: (cb) => {
        const wrap = (_e, hop) => cb(hop);
        ipcRenderer.on("tunnel:hop", wrap);
        return () => ipcRenderer.removeListener("tunnel:hop", wrap);
    },
    onProgress: (cb) => {
        const wrap = (_e, stage) => cb(stage);
        ipcRenderer.on("tunnel:progress", wrap);
        return () => ipcRenderer.removeListener("tunnel:progress", wrap);
    },
});
// custom titlebar: minimize / maximize / close — fire-and-forget (no return value).
// Exposed ONCE: a second exposeInMainWorld("clutchWin") throws "Cannot bind an
// API on top of an existing property", which aborts this preload and leaves
// every later bridge (clutchRun!) undefined.
contextBridge.exposeInMainWorld("clutchWin", {
    minimize: () => ipcRenderer.send("win:minimize"),
    maximize: () => ipcRenderer.send("win:maximize"),
    close: () => ipcRenderer.send("win:close"),
});
// the host-side run loop (P1-4): the renderer is a view only — it calls
// start/stop/step/drive/state and subscribes to run:event pushes. The loop
// survives a page reload: the main process owns it, so a closed window does
// not cancel an in-flight turn (the aborted final is written on close).
// start takes the page's payload {task, mode, project} — one object, because
// the three travel together: the mode picks the tool surface the loop is built
// with, and the project is the .clc the page believes it is showing (a claim
// the host checks, ui/run-session.js, never a path an append could follow).
// state takes that same {mode, project} pair (no task: it asks instead of
// writes) — it is how a page that was not there when the turn opened learns
// whether a turn is still open, and it builds the loop when there is none yet.
// The two-argument verbs also accept the pre-tabs spelling, start(payload):
// a first argument that is not a slot string IS the payload.
function runArgs(slotOrPayload, maybePayload) {
    return typeof slotOrPayload === "string"
        ? [slotOrPayload, maybePayload]
        : ["", slotOrPayload];
}
contextBridge.exposeInMainWorld("clutchRun", {
    // every verb names the slot (one tab) it belongs to: two tabs run two turns
    // in parallel, and a background tab's event must never drive the active one.
    start: (slotId, payload) => ipcRenderer.invoke("run:start", ...runArgs(slotId, payload)),
    run: (slotId, payload) => ipcRenderer.invoke("run:run", ...runArgs(slotId, payload)),
    stop: (slotId) => ipcRenderer.invoke("run:stop", slotId),
    step: (slotId) => ipcRenderer.invoke("run:step", slotId),
    drive: (slotId) => ipcRenderer.invoke("run:drive", slotId),
    state: (slotId, payload) => ipcRenderer.invoke("run:state", ...runArgs(slotId, payload)),
    onEvent: (cb) => {
        const wrap = (_e, ev) => cb(ev); // { slotId, event }
        ipcRenderer.on("run:event", wrap);
        return () => ipcRenderer.removeListener("run:event", wrap);
    },
});
