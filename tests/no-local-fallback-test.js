"use strict";

// Regression test for the reported "Failed to fetch" + "the file-browse popup
// says 127.0.0.1:8890" after a network blip.
//
// A dropped remote used to be answered with a "fall back to the local backend":
// the Android host handed the renderer the supervisor's LIFECYCLE port (8890) as
// an api:base placeholder, and on a tunnel end the renderer adopted it — while
// clearing the standing SSH intent, so no reconnect was ever attempted. On the
// phone there is no local supervisor at all (N4), so every request after that
// could only fail ("Failed to fetch") while the picker claimed a local backend
// that cannot exist.
//
// The fix: the sentinel is refused on BOTH sides (the host never hands it out,
// the renderer never adopts it), the stale session URL is dropped on a tunnel
// end, and the phone re-attempts the REMOTE it lost instead of pretending a
// local one exists.
//
// That re-attempt is now the disconnect dialog's job (ui/src/renderer/conn-lost.ts), not a
// private retry loop in the tunnel-end handler: every detected loss funnels into
// connectionLost(), which re-dials the same host BY NAME from the standing
// intent — the user re-enters nothing, and the one door back is the dialog.
//
// Like android-resume-test.js, the renderer part pulls the REAL functions out of
// the renderer and drives them against stubs; the host part drives the REAL
// android-host.js handlers against a fake tunnel.
//
// Run: node tests/no-local-fallback-test.js

const fs = require("fs");
const path = require("path");
const { check, summary, slicer, uiSource, stateStub } = require("./harness.js");

const ROOT = path.join(__dirname, "..");
const APP = uiSource(); // the renderer, every module in page load order
const MAIN = fs.readFileSync(path.join(ROOT, "ui", "main.js"), "utf8");
const HOST = fs.readFileSync(path.join(ROOT, "android", "host", "android-host.js"), "utf8");
const { fnBody } = slicer(APP);

// ---- 1. the renderer refuses the supervisor's lifecycle port ----
// (real switchBackend / switchBackendResolved, stubbed storage + stream)
const store = new Map();
// the shared state leaf (ui/src/renderer/state.ts), at its declared
// defaults: what used to be module-level globals is a field of this object
global.state = stateStub();
global.SUPERVISOR_BASE = "http://127.0.0.1:8890";
global.state.apiBase = "http://127.0.0.1:31001";
global.busy = false; // the run state switchBackend reads (see silent-idle-test.js)
global.state.sseRunAtRisk = false;
global.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};
// the session URL is THIS window's (js/backend-lifecycle.js): localStorage is
// shared by every window in the process, so it must not be written there
const session = new Map();
global.sessionStorage = {
  getItem: (k) => (session.has(k) ? session.get(k) : null),
  setItem: (k, v) => session.set(k, String(v)),
  removeItem: (k) => session.delete(k),
};
let reconnects = 0;
global.reconnectSSE = () => {
  reconnects++;
};
global.window = {};
// switchBackend announces the base to the status bar; the runner drives it
// without a DOM, so the one event call it makes is stubbed here.
global.document = { dispatchEvent() {} };

// the one ask (app.js hostSessionUrl) and the two stubs it reaches: switchBackendResolved
// is driven below, and it must go through that door — not around it
global.connLostExitPending = () => false;
let asked = 0;
global.window.clutchApi = {
  baseUrl: async () => {
    asked++;
    return "http://127.0.0.1:31003";
  },
};

for (const name of ["switchBackend", "switchBackendResolved", "dropStaleBackend", "hostSessionUrl"]) {
  (0, eval)(fnBody(name));
}

check(global.switchBackend("http://127.0.0.1:8890") === false,
  "the supervisor's lifecycle port is refused as a base");
check(global.state.apiBase === "http://127.0.0.1:31001",
  "a refused URL leaves the live session base untouched");
check(session.get("clutch_api_url") !== "http://127.0.0.1:8890",
  "and it is not persisted as this window's backend");
check(reconnects === 0, "no stream is opened against the lifecycle port");

check(global.switchBackend("") === false && global.switchBackend(null) === false,
  "an empty answer is refused too (the host may have nothing to offer)");

check(global.switchBackend("http://127.0.0.1:31002/") === true,
  "a real session URL still switches (trailing slash trimmed)");
check(global.state.apiBase === "http://127.0.0.1:31002" && reconnects === 1,
  "the live stream is re-scoped to it");
check(session.get("clutch_api_url") === "http://127.0.0.1:31002" && store.get("clutch_api_url") === undefined,
  "and the URL is remembered for THIS window's page life, never in the shared storage");

// dropStaleBackend: the dead forwarded port stops being talked to
session.set("clutch_api_url", "http://127.0.0.1:31002");
store.set("clutch_api_url", "http://127.0.0.1:31002"); // a stale global leftover: not this window's
global.dropStaleBackend();
check(global.state.apiBase === null, "a dropped remote leaves no base behind");
check(session.get("clutch_api_url") === undefined, "the stale URL is forgotten");
check(store.get("clutch_api_url") === "http://127.0.0.1:31002",
  "and the shared storage is not this window's to write: another window's value is left alone");
check(reconnects === 2, "the dead stream is closed (connect bails on a null base)");
store.delete("clutch_api_url");

// a move under a live run is remembered, so the replaced session's idle frame
// cannot quietly repaint the badge (the whole journey is in silent-idle-test.js)
global.busy = true;
global.switchBackend("http://127.0.0.1:31005");
check(global.state.sseRunAtRisk === true,
  "a base move while a run is in flight is remembered for the status frame");
global.busy = false;
global.state.sseRunAtRisk = false;

// ---- 2. the host answers null, never a local placeholder ----
// Both shells' api:base handlers are shaped the same way since the plugin
// announcement was folded into the claim (announcePlugins): resolve the window's
// session, remember it as `base`, push it, return THAT local. Sliced out of the
// handler rather than matched anywhere in the file — `return base;` alone would
// also match the run-loop path, and the point is that the URL this handler
// announces is the one it hands out, so neither can drift into a literal.
function handlerBody(source, marker) {
  const start = source.indexOf(marker);
  if (start < 0) throw new Error("missing handler: " + marker);
  return source.slice(start, slicer(source).bodyEnd(source.indexOf("{", start)));
}
const HOST_BASE = handlerBody(HOST, "baseUrl: async (slotId) => {");
const MAIN_BASE = handlerBody(MAIN, 'ipcMain.handle("api:base", async (e, slotId) => {');
check(!/DEFAULT_API_BASE/.test(HOST),
  "the Android host has no placeholder base to hand out");
check(/const base = \(await hostCore\.ensureSlotBackend\(window, slot\)\) \|\| null;/.test(HOST_BASE),
  "it asks for this window's session and turns every 'nothing' into null");
check(/announcePlugins\(base, slot\);/.test(HOST_BASE) && /return base;/.test(HOST_BASE),
  "and the URL it announces to the session is the one it returns: one local, no second lookup");
check(!/["']http:\/\/127\.0\.0\.1:[\d]+["']/.test(HOST_BASE),
  "no literal local base is invented anywhere in the answer");
check(!/DEFAULT_API_BASE/.test(MAIN),
  "the desktop shell has no placeholder base either");
check(/const base = \(await hostCore\.ensureSlotBackend\(e\.sender, slot\)\) \|\| null;/.test(MAIN_BASE),
  "it asks for this window's (e.sender's) session and turns 'nothing' into null");
check(/announcePlugins\(e\.sender\.id, slot, base\);/.test(MAIN_BASE) && /return base;/.test(MAIN_BASE),
  "and the desktop announces and returns that same local, one lookup per claim");
check(!/["']http:\/\/127\.0\.0\.1:[\d]+["']/.test(MAIN_BASE),
  "no literal local base is invented anywhere in the desktop answer");

// behavioral: the REAL handler, with a tunnel that is down and one that is up
const { createAndroidHost } = require(path.join(ROOT, "android", "host", "android-host.js"));

// A hop module as the executor table reads it (ui/ssh-tunnel.js: primaryTunnel /
// tunnelFor / listTunnels, each hop being { tunnelId, lifecycle }), plus the flat
// names the rest of the host calls. One lifecycle behind both halves, so a
// scenario that flips `state.status` is seen by both.
const TARGET = { host: "dev.example", user: "me", port: 22 };
const TARGET_ID = "me@dev.example:22"; // tunnel-core's tunnelId spelling

function fakeTunnel(status) {
  const state = { status, forwards: [], connects: [] };
  const lifecycle = {
    // a live hop names the machine it is open to; "up" alone is not an answer
    tunnelStatus: () => Object.assign({ target: TARGET }, state.status),
    restartRemoteServer: async () => true,
    openSessionForward: async (port) => {
      state.forwards.push(port);
      return { localPort: port + 1000, close: () => {} };
    },
  };
  const hop = { tunnelId: TARGET_ID, lifecycle };
  return {
    state,
    primaryTunnel: () => hop,
    tunnelFor: (id) => (id === TARGET_ID ? hop : null),
    listTunnels: () => [hop],
    tunnelStatus: () => lifecycle.tunnelStatus(),
    restartRemoteServer: lifecycle.restartRemoteServer,
    openSessionForward: lifecycle.openSessionForward,
    connectTunnel: async (cfg, onProgress) => {
      state.connects.push(cfg);
      state.progress = onProgress;
      return { ok: true, url: state.status.url };
    },
    stopTunnel: async () => {},
    onTunnelEnd: () => {},
    onHopChanged: () => {},
    tunnelLog: () => {},
  };
}
function fakeSessions() {
  let seq = 0;
  return {
    supervisorSessionStart: async () => ({ sessionId: "s" + ++seq, port: 30000 + seq }),
    supervisorSessionStop: () => {},
    startSupervisorHeartbeat: () => ({ stop: () => {} }),
    supervisorShutdown: () => {},
  };
}

async function main() {
  // ---- 1b. the one ask: switchBackendResolved goes through app.js hostSessionUrl,
  // so the sentinel refusal and the read-the-note-before-you-ask rule exist once
  // instead of once per caller (the exit's note is what a re-claim must not win)
  global.state.apiBase = "http://127.0.0.1:31001";
  asked = 0;
  check(await global.switchBackendResolved() === true && asked === 1 && global.state.apiBase === "http://127.0.0.1:31003",
    "the host's answer is adopted through the one ask");
  global.connLostExitPending = () => true; // the conn-lost exit's note is up
  asked = 0;
  check(await global.switchBackendResolved() === false && asked === 0 && global.state.apiBase === "http://127.0.0.1:31003",
    "and a boot behind that exit claims nothing: the note is read BEFORE the host is asked");
  global.connLostExitPending = () => false;
  global.window.clutchApi.baseUrl = async () => {
    asked++;
    return "http://127.0.0.1:8890"; // the lifecycle port: an answer that is not a session
  };
  check(await global.switchBackendResolved() === false && global.state.apiBase === "http://127.0.0.1:31003",
    "the sentinel is refused at the ask itself, so no caller can adopt it");

  // tunnel down: no session, and nothing to invent -> null (renderer: "not running")
  const down = createAndroidHost({
    tunnel: fakeTunnel({ active: false, url: null }),
    sessions: fakeSessions(),
    log: () => {},
  });
  check((await down.handlers.clutchApi.baseUrl()) === null,
    "no tunnel -> null, not a dead local port");
  check(!down.state, "no state leak");

  // tunnel up: the forwarded session port, never the supervisor's own port
  const up = createAndroidHost({
    tunnel: fakeTunnel({ active: true, url: "http://127.0.0.1:8891" }),
    sessions: fakeSessions(),
    log: () => {},
  });
  const url = await up.handlers.clutchApi.baseUrl();
  check(url === "http://127.0.0.1:31001", `tunnel up -> the forwarded session port (got ${url})`);
  check(url !== "http://127.0.0.1:8890", "and never the supervisor's lifecycle port");

  // ---- 3. a dropped tunnel reaches the dialog, which re-dials the REMOTE ----
  check(/const SUPERVISOR_BASE = "http:\/\/127\.0\.0\.1:8890";/.test(APP),
    "the renderer names the lifecycle port once, as a sentinel");
  check(/sseSuspend/.test(APP) && /clean === SUPERVISOR_BASE/.test(fnBody("switchBackend")),
    "and refuses it in the one place a base is adopted");

  // The tunnel-end handler no longer lives in app.js: it moved to
  // js/backend-lifecycle.js. Page order puts js/components-panel.js first, and it
  // registers an `onEnd` of its own about a different fact (the plugin pane), so
  // anchoring on the first `onEnd` in the concatenation sliced the wrong handler.
  // Anchor on the call THIS handler owns instead.
  const owns = APP.indexOf('connectionLost("lost the remote connection")');
  const at = APP.lastIndexOf("window.clutchTunnel.onEnd", owns);
  const afterEnd = APP.indexOf("// the main process re-established", at);
  check(at > 0, "the tunnel-end handler exists");
  const onEnd = APP.slice(at, afterEnd > at ? afterEnd : at + 1200);
  check(!/clutch_degrade/.test(onEnd),
    "a tunnel end carries no degrade mode to drop: that mode died with the exec bridge");
  check(!/if \(IS_ANDROID\)/.test(onEnd),
    "the handler is ONE path for phone and desktop: no local fallback to split off");
  check(/if \(!localStorage\.getItem\("clutch_ssh_connected"\)\) return;/.test(onEnd),
    "a disconnect the user asked for is not a loss: no dialog for it");
  check(!/removeItem\("clutch_ssh_connected"\)/.test(onEnd),
    "and the standing SSH intent survives the loss (dropping it killed every retry)");
  check(/connectionLost\("lost the remote connection"\)/.test(onEnd),
    "the loss goes to the one dialog that owns the way back");
  check(!/notice\(|reconnectRemote|switchBackendResolved/.test(onEnd),
    "nothing else answers it behind the dialog's back");

  // the deleted route stays deleted: the retry loop with its own counters, and
  // the local reset that pointed the phone at a port nobody serves
  check(!/reconnectRemote/.test(APP), "the deleted local-fallback retry is not back");
  check(!/REMOTE_RETRY_TRIES|REMOTE_RETRY_GAP_MS/.test(APP),
    "nor its counters: the dialog's own bounded backoff replaced them");

  // the door the dialog opens is the SAME host, BY NAME (the user re-enters nothing)
  // — and WHICH host is now ASKED FOR: the page owns the yes/no (its own standing
  // request), while the machine comes from the endpoint that served it. The
  // localStorage mirror is the last resort, not the answer: it only ever held the
  // last dial, which with a tab per machine is how a window that lost A redialled B.
  const intentFn = fnBody("connLostRemoteIntent");
  check(/if \(!localStorage\.getItem\("clutch_ssh_connected"\)\) return null;/.test(intentFn),
    "the standing intent is asked first, and it is the PAGE's own yes/no — nothing dials a host the user did not ask for");
  const atClaim = intentFn.indexOf('slotStatus("")');
  const atPin = intentFn.indexOf('getSlotTarget("")');
  const atMirror = intentFn.indexOf('localStorage.getItem("clutch_ssh_host")');
  check(atClaim > 0 && atClaim < atPin && atPin < atMirror,
    "and which machine is asked of the host: the claim's own target, then the pin that outlives the claim, and the mirror only when both are silent");
  check(/await handleSshConnect\(intent\.host, intent\.user, intent\.port/.test(fnBody("connLostRedial")),
    "through the picker's own connect path (keys first, password prompt only if asked)");
  check(/if \(remote && !\(await connLostTunnelUp\(\)\)\)/.test(fnBody("connLostRecover")),
    "and the remote goes FIRST while its hop is down, before the host is asked");

  // the host is the ONLY other door, and it is not a try-counted fallback: a
  // window that was on a remote stays on it, and nothing clears the user's own
  // standing intent behind their back
  const recover = fnBody("connLostRecover");
  check(!/CONN_LOST_HOST_FALLBACK_AFTER/.test(APP) && !/CONN_LOST_PROOF_MS/.test(APP),
    "the try-counted second host is gone for good");
  check(!/removeItem\("clutch_ssh_connected"\)/.test(recover),
    "recovering never clears the user's own standing intent");
  check(!/IS_ANDROID/.test(recover),
    "and there is no phone/desktop split in the door: one window, one door");
  check(/return connLostRedial\(remote\);/.test(recover),
    "the remembered remote is the door, whenever its hop is down");
  check(
    /const reconnected = \(await switchBackendActiveSlot\(\)\) \|\| \(await switchBackendResolved\(\)\);/.test(
      fnBody("connLostAskHost")
    ) && /if \(!reconnected\) return false;/.test(fnBody("connLostAskHost")),
    "a host that has nothing to offer is not a recovery (it said so); with tabs the visible one is asked first"
  );

  // the phone's picker never claims a backend it does not have
  check(/"Not connected — no backend"/.test(APP),
    "the picker says 'not connected' instead of 'Using <dead local port>'");

  summary("no-local-fallback");
}

main().catch((e) => {
  console.error("FAIL:", (e && (e.stack || e.message)) || e);
  process.exit(1);
});
