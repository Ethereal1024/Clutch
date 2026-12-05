// Bridge shim (R4): the window.clutch* API of ui/preload.js without Electron.
// Runs inside any browser/WebView (Android WebView, a plain dev browser);
// every method call becomes a POST to the host's loopback bridge endpoint and
// every event a subscription on its single SSE stream. Method names, arities,
// argument shapes and error semantics mirror preload.js exactly — that parity
// is asserted by tests/bridge-shim.test.js, keep both sides in sync.
//
// Endpoint resolution (first hit wins):
//   1. window.CLUTCH_BRIDGE_BASE            — set by the embedding shell
//   2. ?bridge= on this script's URL        — <script src="bridge-shim.ts?bridge=http://127.0.0.1:PORT/">
//   3. default                              — http://127.0.0.1:8899/
//
// Wire protocol (implemented by the host's bridge server, e.g. android/host/bridge-server.js):
//   POST {base}api/<ns>/<method>   body: JSON array of args
//       -> { ok: true, result: ... } | { ok: false, error: "..." }  (error => the promise rejects,
//          matching ipcRenderer.invoke's rejection when a main-process handler throws)
//   GET  {base}events              text/event-stream; each message data is JSON {event, args}
//       carrying the IPC channel names ("backend:base-changed", "tunnel:progress", "tunnel:ended",
//       "tunnel:hop")
(function () {
  "use strict";
  const root = typeof window !== "undefined" ? window : globalThis;

  // Electron preload owns the bridge when it ran (contextBridge already put
  // window.clutch* in place) — the shim only fills a non-Electron page, it
  // must never shadow the real IPC API. index.html therefore includes this
  // file unconditionally and the guard makes it inert under Electron.
  function expose(name, api) {
    if (!root[name]) root[name] = api;
  }

  function resolveBase() {
    if (root.CLUTCH_BRIDGE_BASE) return String(root.CLUTCH_BRIDGE_BASE).replace(/\/+$/, "") + "/";
    try {
      const script = (root.document && root.document.currentScript) as HTMLScriptElement | null;
      const q = script && script.src && new URL(script.src).searchParams.get("bridge");
      if (q) return String(q).replace(/\/+$/, "") + "/";
    } catch (e) {
      /* no document (tests) or a bogus URL: fall through to the default */
    }
    return "http://127.0.0.1:8899/";
  }
  const base = resolveBase();

  // A trailing undefined is "this caller named no slot": drop it so a legacy
  // call keeps the exact wire shape it always had ([] for no arguments).
  function argsOf(args) {
    const out = args || [];
    let n = out.length;
    while (n > 0 && out[n - 1] === undefined) n--;
    return out.slice(0, n);
  }

  async function call(ns, method, args = []) {
    let r, d;
    try {
      r = await fetch(base + "api/" + ns + "/" + method, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(argsOf(args)),
      });
      d = await r.json();
    } catch (e) {
      // unreachable bridge == a dead IPC channel: nothing sensible to resolve with
      throw new Error("bridge unreachable (" + ns + "." + method + "): " + ((e && e.message) || e));
    }
    if (!d || d.ok !== true) {
      throw new Error((d && d.error) || "bridge call failed: " + ns + "." + method);
    }
    return d.result;
  }

  // one shared EventSource multiplexes every channel; listeners come and go
  // per subscription, the stream itself stays up until the page goes away
  const listeners = new Map(); // channel -> Set<cb>
  let stream = null;
  function ensureStream() {
    if (stream) return;
    stream = new EventSource(base + "events");
    stream.onmessage = (m) => {
      let d;
      try {
        d = JSON.parse(m.data);
      } catch (e) {
        // The host wrote a frame that is not JSON: a real fault (a truncated or
        // garbled event), and dropping it silently made it look like the host
        // simply said nothing. The page has no notice of its own here — this API
        // is the one everything above it drives the app with — so it is said out
        // loud on the console, with the bytes, and the frame is dropped.
        console.error("[bridge-shim] dropped an event frame that is not JSON (" + ((e && e.message) || e) + "):", m.data);
        return;
      }
      const set = listeners.get(d.event);
      if (!set) return;
      for (const cb of [...set]) {
        try {
          cb.apply(null, d.args || []);
        } catch (e) {
          /* a bad listener must not kill the stream */
        }
      }
    };
  }
  function subscribe(channel, cb) {
    ensureStream();
    let set = listeners.get(channel);
    if (!set) {
      set = new Set();
      listeners.set(channel, set);
    }
    set.add(cb);
    return () => set.delete(cb); // unsubscribe, like the preload removers
  }

  expose("clutchApi", {
    // the slotId names one tab's session (absent = the window's default slot)
    baseUrl: (slotId) => call("clutchApi", "baseUrl", [slotId]),
    slotStatus: (slotId) => call("clutchApi", "slotStatus", [slotId]),
    // this window leaving one of its sessions (a closed tab, slots.ts). The host
    // knows which window is asking — on the phone there is exactly one — so the
    // bridge route takes no window id and the renderer cannot name another one.
    // The slotId only names WHICH of this page's sessions is leaving.
    releaseSession: (slotId) => call("clutchApi", "releaseSession", [slotId]),
    // per-slot backend target (the picker's pin): the same two verbs the desktop
    // preload exposes, so a page on the bridge can name the device its next
    // claim should use. A bridge host that does not implement them rejects the
    // call, exactly as any other route it does not serve.
    setSlotTarget: (slotId, target) => call("clutchApi", "setSlotTarget", [slotId, target]),
    getSlotTarget: (slotId) => call("clutchApi", "getSlotTarget", [slotId]),
    // settle a claim whose window may be gone: same verb, same three arguments,
    // as the desktop preload (the bridge host decides with its own procstat)
    settleClaim: (slotId, project, owner) =>
      call("clutchApi", "settleClaim", [slotId, project, owner]),
    // The page's own fact (journal.ts `viewer`): this page is the only thing that
    // knows whether it can be seen, and the cause is one it can name. host.js on
    // the bridge turns this into a journal write, exactly as the desktop preload's
    // `page:fact` does — so the phone has a `viewer` author too.
    reportViewer: (slotId, value, cause) => call("clutchApi", "reportViewer", [slotId, value, cause]),
    // the document as it stands now (a push only exists once a fact happens)
    foldOf: (slotId) => call("clutchApi", "foldOf", [slotId]),
    onBaseChanged: (cb) => subscribe("backend:base-changed", cb),
    // The host's fold for one slot — { slotId, fold, seq } — the document the page
    // paints. Pushed through the same multiplexed stream as every other channel.
    onJournalFold: (cb) => subscribe("journal:fold", cb),
  });

  expose("clutchSettings", {
    save: (data) => call("clutchSettings", "save", [data]),
    // rebuild the ~/.clutch/settings.json mirror when it is missing (self-heal)
    ensure: (data) => call("clutchSettings", "ensure", [data]),
    // what that file holds, asked of it: the page's localStorage copy answers for the
    // last save it made, not for what is configured (a save another window refused, a
    // hand edit, and on the phone a different HOME altogether). A failed read arrives
    // as a rejection, like every other verb here — readHostSettings reports it.
    read: () => call("clutchSettings", "read", []),
  });

  // The two-argument verbs also accept the pre-tabs spelling, start(payload):
  // a first argument that is not a slot string IS the payload.
  function runArgs(slotOrPayload, maybePayload) {
    if (typeof slotOrPayload === "string") return [slotOrPayload, maybePayload];
    return ["", slotOrPayload];
  }

  // the host-side run loop (P1-4): the page is a view only — it calls
  // start/stop/step/drive/state and subscribes to run:event pushes. The loop
  // lives in the host process, so a page reload does not cancel an in-flight turn.
  // start takes one payload {task, mode, project}, exactly as preload.js does;
  // state takes the same {mode, project} pair, because that is the question a
  // page that was not there when the turn opened has to ask (P2-3 resume).
  expose("clutchRun", {
    start: (slotId, payload) => call("clutchRun", "start", runArgs(slotId, payload)),
    run: (slotId, payload) => call("clutchRun", "run", runArgs(slotId, payload)),
    stop: (slotId) => call("clutchRun", "stop", [slotId]),
    step: (slotId) => call("clutchRun", "step", [slotId]),
    drive: (slotId) => call("clutchRun", "drive", [slotId]),
    state: (slotId, payload) => call("clutchRun", "state", runArgs(slotId, payload)),
    onEvent: (cb) => subscribe("run:event", cb),
  });

  expose("clutchComponents", {
    list: (slotId) => call("clutchComponents", "list", [slotId]),
    market: (opts) => call("clutchComponents", "market", [opts]),
    install: (name, slotId) => call("clutchComponents", "install", [name, slotId]),
    // every write also carries the PLACE the row was read at: the page draws the
    // client's plugins and the session machine's components in ONE list, so a
    // name alone does not say which machine is being asked to drop something
    versions: (name, place, slotId) => call("clutchComponents", "versions", [name, place, slotId]),
    remove: (name, opts, place, slotId) =>
      call("clutchComponents", "remove", [name, opts, place, slotId]),
    setDisabled: (name, disabled, place, slotId) =>
      call("clutchComponents", "setDisabled", [name, disabled, place, slotId]),
    settings: (name, place, slotId) => call("clutchComponents", "settings", [name, place, slotId]),
    setSetting: (name, values, place, slotId) =>
      call("clutchComponents", "setSetting", [name, values, place, slotId]),
    mirrors: () => call("clutchComponents", "mirrors"),
    addMirror: (url) => call("clutchComponents", "addMirror", [url]),
    removeMirror: (url) => call("clutchComponents", "removeMirror", [url]),
    onProgress: (cb) => subscribe("components:progress", cb),
  });

  expose("clutchUpdate", {
    check: (current) => call("clutchUpdate", "check", [current]),
    download: () => call("clutchUpdate", "download"),
    install: (file) => call("clutchUpdate", "install", [file]),
    onProgress: (cb) => subscribe("update:progress", cb),
  });

  expose("clutchTunnel", {
    connect: (cfg) => call("clutchTunnel", "connect", [cfg]),
    // MAKE-BEFORE-BREAK: the picker's move (same cfg as connect). The host proves
    // the target as its own hop before it gives up the one this window is on, so a
    // move that fails leaves the user on the connection they already had.
    switchTo: (cfg) => call("clutchTunnel", "switchTo", [cfg]),
    // `where` is a {host,user,port} MACHINE — the hop a tab's session runs on —
    // and never a tunnel key: the page knows its hosts, not this process's ids.
    // Omitted means the window's own tunnel. `argsOf` drops a trailing
    // undefined, so the no-machine call goes over the wire exactly as before.
    status: (where) => call("clutchTunnel", "status", [where]),
    disconnect: (where) => call("clutchTunnel", "disconnect", [where]),
    // the devices this host knows (connected or recently connected), for the
    // picker that parks a tab on one of them
    list: () => call("clutchTunnel", "list"),
    onEnd: (cb) => subscribe("tunnel:ended", cb),
    // a hop CHANGED (down | dialling | up, its url and target). Same contract as
    // the desktop preload: the event says when to look, status() says what is true.
    onHop: (cb) => subscribe("tunnel:hop", cb),
    onProgress: (cb) => subscribe("tunnel:progress", cb),
  });
})();

export {};
