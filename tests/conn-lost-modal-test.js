"use strict";

// Regression test for the reported dead end: after a network blip the window
// kept claiming "Connected: http://127.0.0.1:4xxxx" while nothing answered it,
// the task badge slid to idle by itself, and the only way back was
// open/new -> "+ New SSH connection" — re-entering the very host parameters the
// window had never actually left (an old host introduced as a new one).
//
// The contract under test (ui/src/renderer/conn-lost.ts):
//   * every detected disconnect funnels into connectionLost(), one idempotent
//     announcement named by the cause that got there first;
//   * the dialog it raises IS the reconnect entry, and it has exactly TWO exits,
//     both deliberate: proof of life (a session that answered — a stream that
//     opened — which is also what restores the window in place), and the user's
//     own Cancel. There is still no backdrop press, no Escape and no ×: a stray
//     key or a missed tap must not abandon a reconnect.
//   * Cancel is the picker's Disconnect in the dialog's dress: it drops the
//     standing intent (so the teardown it causes is not read back as a loss),
//     disarms the redial, settles the badge honestly and leaves the window
//     session-less with the picker's Connect as the way back in;
//   * recovery re-dials the SAME host BY NAME from the standing intent — it
//     never substitutes another one, and an OUTAGE never clears what the user
//     asked for (only the user's own Cancel does). The host's own session is
//     reached behind an ALIVE hop (a re-claim), not as a way out of a remote
//     that will not answer.
//
// Source-level checks pin the markup and the wiring; the behavioral section
// pulls the REAL functions out of the renderer and drives them against stubs
// (same trick as android-resume-test.js / no-local-fallback-test.js).
//
// Run: node tests/conn-lost-modal-test.js

const fs = require("fs");
const path = require("path");
const { check, summary, slicer, uiSource, runnableSnippet } = require("./harness.js");

const ROOT = path.join(__dirname, "..");
const APP = uiSource(); // the renderer, every module in page load order
const HTML = fs.readFileSync(path.join(ROOT, "ui", "index.html"), "utf8");
const CONN_LOST = fs.readFileSync(path.join(ROOT, "ui", "src", "renderer", "conn-lost.ts"), "utf8");
const { fnBody } = slicer(APP);
// slots.ts is imported by the page, not a step of its load order (uiModules lists
// the side-effect chain), so the tab holder the reconcile reads is taken from the
// tree directly
const SLOTS = fs.readFileSync(path.join(ROOT, "ui", "src", "renderer", "slots.ts"), "utf8");
const { fnBody: slotFn } = slicer(SLOTS);
// The reconcile asks the HOLDERS what this window already has — the base on
// screen and a background tab's own (backend-lifecycle.ts heldBase) — so each
// scope that drives it needs both, and the ask downstream of them.
const loadReconcile = () => {
  (0, eval)(fnBody("heldBase"));
  (0, eval)(runnableSnippet(slotFn("tabForSlot")));
  (0, eval)(fnBody("reconciledBackendUrl"));
};
const { fnBody: connFn } = slicer(CONN_LOST);

// ---- 1. the dialog has no accidental exit ----
const modalMarkup = HTML.slice(
  HTML.indexOf('id="conn-lost-modal"'),
  HTML.indexOf("</div>", HTML.indexOf('id="conn-lost-retry"'))
);
check(/class="modal hidden"/.test(modalMarkup),
  "the dialog is in the page, hidden until a loss is detected");
check((modalMarkup.match(/<button/g) || []).length === 2 &&
  /id="conn-lost-cancel"/.test(modalMarkup) && /id="conn-lost-retry"/.test(modalMarkup),
  "its two controls are Reconnect and Cancel — still no ×, nothing else to press");
check(!/dismissOnOverlayPress\(connLostModal/.test(APP),
  "no backdrop press answers for the user");
check(!/popstate/.test(CONN_LOST),
  "no history hook either: the Android back key cannot cancel it");
check(/tabindex="-1"/.test(modalMarkup),
  "the dialog itself can hold the keys: its buttons are off screen while an attempt runs");

// ---- 1b. it says state, not advice ----
// The reported dialog was three lines of prose around one line of state. What is
// left is the title and the lines the window writes as it goes: the cause, the host
// it is going back to, the attempt's own progress, and the flow's verdict when there
// is one. A paragraph explaining that it reconnects on its own (in a dialog whose
// whole content is a reconnect in progress) is the part that went.
const dialogLines = [...modalMarkup.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/g)].map((m) => m[1]);
check(dialogLines.length === 4 && dialogLines.every((t) => t.trim() === ""),
  "its only static text is the title: the four lines under it are state, and every one starts empty");
check(!/reconnects on its own|keeps this|The dialog closes with/.test(modalMarkup),
  "the paragraph explaining the reconnect is gone: the dialog is doing it, not describing it");
check(/id="conn-lost-progress" class="conn-progress hidden">\s*<div class="conn-progress-track"><div id="conn-lost-progress-fill" class="conn-progress-fill"/.test(modalMarkup),
  "the reconnect has the picker's own progress bar markup, classes and all: nothing new to style");
// Read from the row's own opening tag to the end of the dialog markup — which
// stops right after the last door — so the check says the invariant it means
// ("both doors are the actions row's children, Cancel on the left") instead of a
// character budget the title's prose would have to be trimmed to fit. A third
// control squeezed in between the two fails here, as it should.
const actionsRow = (() => {
  const at = modalMarkup.indexOf('<div id="conn-lost-actions" class="modal-actions hidden">');
  return at < 0 ? "" : modalMarkup.slice(at);
})();
check(/^<div id="conn-lost-actions" class="modal-actions hidden">\s*<button id="conn-lost-cancel"[^>]*>Cancel<\/button>\s*<button id="conn-lost-retry" class="primary"/.test(actionsRow),
  "both doors sit in the shared actions row, which is up for the whole outage (only the modal starts hidden)");
check(!/id="conn-lost-cancel"[^>]*hidden/.test(modalMarkup) &&
  !/connLostCancelBtn\./.test(CONN_LOST),
  "and Cancel is never taken off screen by anyone: it belongs to the outage, not to the gap between two attempts");
check(/id="conn-lost-cancel" title="[^"]*welcome page[^"]*"/.test(modalMarkup) &&
  /<button id="conn-lost-cancel"[^>]*>Cancel<\/button>/.test(modalMarkup),
  "the label still says what the press does, and the title says where it lands: a window that starts fresh, as quitting and reopening would");

const closeCalls = CONN_LOST.match(/closeModal\(connLostModal\)/g) || [];
check(closeCalls.length === 2 &&
  /closeModal\(connLostModal\)/.test(connFn("resolveConnectionLost")) &&
  /closeModal\(connLostModal\)/.test(connFn("connLostCancel")),
  "the dialog comes down in exactly two places: a session that answered, and the user's own Cancel");
check(/connLostModal\.addEventListener\("keydown"/.test(CONN_LOST) &&
  /e\.key !== "Escape"/.test(CONN_LOST) &&
  /e\.preventDefault\(\)/.test(CONN_LOST),
  "Escape is swallowed instead of dismissing it");
check(!/Escape[\s\S]{0,120}closeModal/.test(CONN_LOST) &&
  !/addEventListener\("click"/.test(connFn("resolveConnectionLost")),
  "and no key or press handler reaches a close");

// one of the two exits is proof of life: the dialog resolves itself in exactly
// one place, and that place is the stream opening
const closerCalls = APP.match(/(?<!function )resolveConnectionLost\(\)/g) || [];
const SSESRC = fs.readFileSync(path.join(ROOT, "ui", "src", "renderer", "sse-stream.ts"), "utf8");
const onOpen = SSESRC.slice(SSESRC.indexOf("es.onopen = ()"), SSESRC.indexOf("es.onerror = "));
check(closerCalls.length === 1 && /resolveConnectionLost\(\)/.test(onOpen),
  "a stream that OPENED is what resolves the outage (an adopted URL is not a session)");
check(!/sseDegrade|reconnectSSE/.test(onOpen),
  "and an open stream does not announce anything: it is the answer, not a question");
// ...and the other exit is the user's own act, never a silent one: the standing
// intent (the one thing that would have every detector re-raise this dialog for
// an outage that is over) goes in exactly one place, and it is connLostCancel
check((CONN_LOST.match(/removeItem\("clutch_ssh_connected"\)/g) || []).length === 1 &&
  /removeItem\("clutch_ssh_connected"\)/.test(connFn("connLostCancel")),
  "the standing intent goes in exactly ONE place, and it is the user's own Cancel");

// ---- 2. one funnel: every detector announces through the same door ----
check(/connectionLost\("lost the live stream/.test(fnBody("sseDegrade")),
  "a dead stream announces itself there");
check(/connectionLost\("lost the remote connection"/.test(APP),
  "a tunnel end announces itself there");
// ...and it names WHY the hop was given up, when the healer knew: the end carries
// its last round's verdict ({ code, detail }, main.js `tunnel:ended`), and a dialog
// that said only "lost the remote connection" left the user with the one fact they
// already had. A wire that died on its own carries no verdict, and the plain
// sentence is then the whole truth.
check(/info\.reason\.detail/.test(APP),
  "the dialog's reason is the host's own sentence, not a second one invented here");
check(/reason: reason \|\| null/.test(fs.readFileSync(path.join(ROOT, "ui", "src", "host", "main.ts"), "utf8")),
  "the shell forwards that verdict with the end and reads none of it");
check(/else connectionLost\("the host has no session for this window"\)/.test(APP),
  "and the host's own 'no session for this window' answer does too");
check(/connectionLost\(/.test(fnBody("run")) && /connectionLost\(/.test(fnBody("stop")),
  "an undeliverable run/stop is a lost session, not a toast");
check(!/notice\(/.test(connFn("connectionLost")),
  "the dialog is not a toast: nothing here dismisses itself");

// ---- behavioral harness: the real conn-lost.js against stubs ----
const store = new Map();
store.set("clutch_ssh_host", "box.example");
store.set("clutch_ssh_user", "dev");
store.set("clutch_ssh_port", "2222");
store.set("clutch_ssh_connected", "1");
global.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};

// the exit's note (connLostExit*): sessionStorage, and that is the point — it
// belongs to THIS page life, so a reload keeps it and a real quit takes it away,
// which is exactly the window in which the successor must not claim a session
const session = new Map();
global.sessionStorage = {
  getItem: (k) => (session.has(k) ? session.get(k) : null),
  setItem: (k, v) => session.set(k, String(v)),
  removeItem: (k) => session.delete(k),
};

// app.js's own sentinel (the supervisor's lifecycle port — never a session base):
// the one ask is driven here, so the constant it refuses has to exist
global.SUPERVISOR_BASE = "http://127.0.0.1:8890";
// the page's state leaf (ui/src/renderer/state.ts): the base on screen is the ONLY
// record of this window's session, so a reconcile compares against it
// (backend-lifecycle.ts heldBase) and needs it to exist — null here is a window
// with no session, which is what the reload in this runner comes back to
global.state = { apiBase: null, activeTabId: null, tabs: [] };

let clock = 1000000;
Date.now = () => clock;
let timers = [];
global.setTimeout = (fn, ms) => {
  const t = { fn, ms: ms || 0 };
  timers.push(t);
  return t;
};
global.clearTimeout = (t) => {
  // a cleared timer is GONE, not merely ignored: the dialog's own flow clears and
  // re-arms its ladder constantly, and connLostAttempt's bound (connLostBounded)
  // clears its clock the moment the attempt answers — leaving either behind in the
  // list would make every "one timer, this many ms" assertion read a ghost
  const i = t ? timers.indexOf(t) : -1;
  if (i >= 0) timers.splice(i, 1);
};

const focuses = [];
function fakeEl(id) {
  const cls = new Set(["hidden"]);
  const el = {
    id,
    textContent: "",
    classList: {
      add: (...c) => c.forEach((x) => cls.add(x)),
      remove: (...c) => {
        if (id === "conn-lost-modal" && c.includes("hidden")) opens++;
        c.forEach((x) => cls.delete(x));
      },
      contains: (c) => cls.has(c),
      toggle: (c, on) => {
        if (on === undefined ? !cls.has(c) : on) cls.add(c);
        else cls.delete(c);
      },
    },
    focus: () => focuses.push(id),
    addEventListener: () => {},
  };
  // the bar's fill (connBarWaiting / updateConnProgress reach for it): one per bar
  const fill = { style: {}, classList: { add() {}, remove() {}, contains: () => false } };
  el.querySelector = () => fill;
  return el;
}
let opens = 0;
const els = new Map();
global.$ = (sel) => {
  const id = String(sel).replace(/^#/, "");
  if (!els.has(id)) els.set(id, fakeEl(id));
  return els.get(id);
};
const connLostModal = (global.connLostModal = $("#conn-lost-modal"));
const connLostReasonEl = (global.connLostReasonEl = $("#conn-lost-reason"));
const connLostTargetEl = (global.connLostTargetEl = $("#conn-lost-target"));
const connLostStatusEl = (global.connLostStatusEl = $("#conn-lost-status"));
const connLostWhyEl = (global.connLostWhyEl = $("#conn-lost-why"));
// the dialog's own chrome: the bar an attempt in flight animates, and the two
// buttons that are the user's once it is over
const connLostProgressEl = (global.connLostProgressEl = $("#conn-lost-progress"));
const connLostActionsEl = (global.connLostActionsEl = $("#conn-lost-actions"));
const connLostRetryEl = (global.connLostRetryBtn = $("#conn-lost-retry"));
const connLostCancelEl = (global.connLostCancelBtn = $("#conn-lost-cancel"));

let drops = 0;
let selects = 0;
let closes = 0;
let statuses = [];
global.dropStaleBackend = () => {
  drops++;
};
global.renderConnSelector = () => {
  selects++;
};
// the badge (js/stream-view.js): Cancel settles it, because a window with no
// session has no run to show and none to stop
global.setStatus = (s) => {
  statuses.push(s);
  global.busy = s === "running" || s === "waiting";
};
// the modal's two seams (settings.ts). This runner counts the closes and drives
// the dialog's flow, so it owns both ends here: the phase arithmetic itself is
// settings.ts's and pinning it is tests/modal-phase-test.js's job.
global.closeModal = (el) => {
  closes++;
  el.classList.add("hidden");
};
global.openModal = (el) => el.classList.remove("hidden", "closing");
global.modalOpen = (el) => !(el && el.classList.contains("hidden"));
global.connBusy = false;
global.IS_ANDROID = false;
// the window itself: the user's exit releases THIS window's session in the main
// process (or the Android host) and reloads the page (connLostQuit), and both
// halves are counted here. The verb asks by no name at all — the host takes the
// window from the IPC's own sender (⑤), which is what keeps one window's Cancel
// from being another window's shutdown.
let reloads = 0;
let disconnects = 0;
global.window = {
  location: { reload: () => { reloads++; } },
  clutchApi: {
    releaseSession: async () => { disconnects++; },
  },
  clutchTunnel: {
    status: async () => ({ active: false }),
  },
};
global.switchBackendResolved = async () => global.switchAnswer;
global.switchAnswer = false;
let handleCalls = [];
global.handleSshConnect = async (...args) => {
  handleCalls.push(args);
  return global.handleAnswer;
};
global.handleAnswer = false;

// the module state of the real file: its let-declarations are not visible to an
// indirect eval of one function at a time, so the runner owns the storage here
// (the source checks above assert the wiring; §10 asserts the declarations)
global.connLost = false;
global.connLostTries = 0;
global.connLostAttempting = false;
global.connLostTimer = null;
global.connLostManualOnly = false;
global.CONN_LOST_BACKOFF_MS = [1000, 2000, 4000, 8000, 16000, 32000, 64000, 128000];
global.CONN_LOST_NOTICE_MS = 8000;
global.CONN_LOST_WAITING = "Waiting for you";
global.CONN_LOST_EXIT_MS = 2000;
// the bound on ONE recovery attempt (connLostBounded): an attempt whose redial
// never answers is not waited on forever — that is the field wedge one level down
// ("nothing reconnects until the app is restarted")
global.CONN_LOST_ATTEMPT_MS = 180000;
// the exit's note and the successor's own bound on the teardown it finishes
global.CONN_LOST_EXIT_KEY = "clutch_conn_lost_exit";
global.CONN_LOST_EXIT_BOOT_MS = 1500;
global.connLostExitToreDown = false;
// the bar helper lives in js/conn-flow.js (above this file in the page); the one
// thing the dialog asks of it is "animate this bar until a stage arrives"
let barWaits = 0;
global.connBarWaiting = (bar) => {
  barWaits++;
  bar.classList.remove("hidden");
};

for (const name of [
  "connLostTargetText", "connLostPaint", "connLostChrome", "connectionLost",
  "resolveConnectionLost", "connLostCancel", "connLostNeedsUser", "connLostArm",
  "connLostAttempt", "connLostBounded", "connLostRecover", "connLostAskHost", "connLostRemoteIntent",
  "connLostTunnelUp", "connLostRedial", "connLostAwaitAnswer", "connLostQuit",
  "connLostExitMark", "connLostExitClear", "connLostExitPending",
  "connLostExitBootTeardown", "boundedDisconnect",
]) {
  (0, eval)(fnBody(name));
}

const flush = async () => {
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
};
// put the REAL function back after a section stubbed it out (the eval trick
// defines globals, so a stub is one assignment away from shadowing the source)
const reload = (name) => (0, eval)(fnBody(name));
function runNextTimer() {
  const t = timers.shift();
  if (!t) return false;
  clock += t.ms;
  t.fn();
  return true;
}
async function drainTimers(max = 20) {
  let n = 0;
  while (timers.length && n++ < max) {
    runNextTimer();
    await flush();
  }
}

async function main() {
  // ---- 3. the announcement: one dialog, the first cause names it ----
  global.connLostRecover = async () => false;
  connectionLost("lost the remote connection");
  check(global.connLost === true, "a detected disconnect raises the dialog");
  check(!connLostModal.classList.contains("hidden"), "and shows it");
  check(opens === 1, "one dialog, opened in place");
  check(connLostReasonEl.textContent === "lost the remote connection",
    "named by the cause that got there first");
  check(connLostTargetEl.textContent === "Host: dev@box.example:2222",
    "and it names the host it is going back to: the user re-enters nothing");
  check(connLostWhyEl.textContent === "", "with no stale verdict from an earlier outage");
  check(drops === 1 && selects === 1,
    "the dead base is dropped and the picker stops claiming a connection");
  check(focuses.includes("conn-lost-modal") && !focuses.includes("conn-lost-retry"),
    "the dialog takes the keys itself: the first attempt starts in this same task, and the button is not on screen for it");
  check(!connLostActionsEl.classList.contains("hidden") &&
    connLostRetryEl.classList.contains("hidden") && !connLostProgressEl.classList.contains("hidden"),
    "what it shows instead is the attempt's own progress bar, with Reconnect off the row — and the labelled exit still on it");
  check(barWaits === 1, "animating from the first frame: an attempt with no stage yet is not a still bar");
  await flush();
  check(global.connLostTries === 1 && timers.length === 1,
    "the first recovery attempt is already under way");

  connectionLost("a second detector, same outage");
  connectionLost("the dead stream, same outage");
  check(connLostReasonEl.textContent === "lost the remote connection",
    "a second detector does not re-name the outage");
  check(drops === 1 && selects === 1 && opens === 1,
    "and nothing is announced twice: one dialog for one outage");

  // ---- 4. the connect flow owns its own outcome ----
  resolveConnectionLost();
  timers.length = 0;
  check(global.connLost === false && closes === 1,
    "a session that answered is what closes it");
  check(global.connLostTimer === null && global.connLostManualOnly === false,
    "and the retry machinery is disarmed with it");

  global.connBusy = true;
  connectionLost("the teardown of the tunnel the connect flow just stopped");
  check(global.connLost === false,
    "a connect attempt in flight owns the outcome: its own teardown is not a loss");
  check(opens === 1 && drops === 1,
    "so no dialog and no second drop of the base");
  global.connBusy = false;
  connectionLost("the remote went away");
  await flush();
  check(global.connLost === true && opens === 2,
    "once the flow is done, the next detector raises it");
  timers.length = 0;
  // The dialog's one line about the machine is the HOST's answer, not the page's
  // note — and it is painted twice on purpose: once in the detector's own task, so
  // an outage never shows up with a blank line, and again when the ask comes back.
  // The note only ever held the LAST dial, so with a tab per machine this repaint
  // is what keeps the dialog from naming a host the window was not on.
  global.window.clutchApi.slotStatus = async () => ({
    claimed: true, remote: true, url: "http://127.0.0.1:40555",
    target: { host: "other.example", user: "ops", port: 6001 }, why: "",
  });
  resolveConnectionLost();
  connectionLost("the remote went away");
  check(connLostTargetEl.textContent === "Host: dev@box.example:2222",
    "an outage goes up in the detector's own task, named by the note the page already has");
  await flush();
  check(connLostTargetEl.textContent === "Host: ops@other.example:6001",
    "and the ask repaints it with the machine the host actually served");
  delete global.window.clutchApi.slotStatus;
  timers.length = 0;
  resolveConnectionLost();

  // ---- 5. the growing backoff: a host that is down is not hammered ----
  // (it no longer stops at a small number of tries: the ladder doubles to a held
  // 128s and the dialog keeps trying, because a phone that comes back into signal
  // must reconnect with nobody touching anything. The user's labelled way out is
  // Cancel, below — not exhaustion.)
  global.connLostRecover = async () => false;
  connectionLost("lost the remote connection");
  connLostWhyEl.textContent = "Installing remote server…"; // the flow's line, mid-attempt
  await flush();
  check(global.connLostTries === 1 && timers.length === 1 && timers[0].ms === 1000,
    "the first retry waits the first backoff step");
  check(/^Not back yet/.test(connLostStatusEl.textContent),
    "and says so, instead of claiming the window is back");
  check(!/Installing/.test(connLostStatusEl.textContent) &&
    /Installing/.test(connLostWhyEl.textContent),
    "nor is the flow's own line: it has a line of its own, and the two do not say the same thing twice");
  await drainTimers(1);
  await flush();
  check(global.connLostTries === 2 && timers.length === 1 && timers[0].ms === 2000,
    "the gap doubles while the host stays down");
  check(!/Reconnecting…\)/.test(connLostStatusEl.textContent),
    "the verdict is not quoted back at the user as the reason");
  // the attempt counter is what the user watches WHILE a retry is in flight
  let releaseRecover = null;
  global.connLostRecover = () => new Promise((r) => { releaseRecover = r; });
  timers.length = 0;
  const inflight = connLostAttempt();
  await flush();
  check(/attempt 3/.test(connLostStatusEl.textContent), "and the dialog counts the attempts");
  check(!connLostProgressEl.classList.contains("hidden") &&
    connLostRetryEl.classList.contains("hidden"),
    "an attempt in flight shows the bar and takes Reconnect away with it: there is no second reconnect to start");
  check(connLostWhyEl.textContent === "",
    "and the last attempt's verdict is not carried into this one");
  releaseRecover(false);
  await inflight;
  await flush();
  check(connLostProgressEl.classList.contains("hidden") &&
    !connLostRetryEl.classList.contains("hidden") &&
    focuses[focuses.length - 1] === "conn-lost-retry",
  "the moment it is over the bar goes down, the button comes back, and the keys go with it");
  timers.length = 0;
  global.connLostTries = 6;
  connLostArm();
  check(timers.length === 1 && timers[0].ms === 32000,
    "and the ladder is the same one the LLM client and the ssh hop redial on");
  timers.length = 0;
  global.connLostTries = 40;
  connLostArm();
  check(timers.length === 1 && timers[0].ms === 128000,
    "it stops growing at the top instead of running away: a remote that stays down settles at the longest gap");
  timers.length = 0;
  resolveConnectionLost();

  // ---- 6. recovery order: the remote first, the host only after it ----
  const calls = [];
  let intent = { host: "box.example", user: "dev", port: "2222" };
  let tunnelUp = false;
  let redialOk = true;
  reload("connLostRecover"); // §5 stubbed it; the real decision is under test here
  global.connLostRemoteIntent = () => {
    calls.push("intent");
    return intent;
  };
  global.connLostTunnelUp = async () => {
    calls.push("tunnelUp");
    return tunnelUp;
  };
  global.connLostRedial = async () => {
    calls.push("redial");
    return redialOk;
  };
  global.connLostAskHost = async () => {
    calls.push("askHost");
    return true;
  };

  calls.length = 0;
  check((await connLostRecover()) === true &&
    calls.join(",") === "intent,tunnelUp,redial",
  "a named remote whose hop is down is re-dialled by name, before the host is asked");
  calls.length = 0;
  tunnelUp = true;
  check((await connLostRecover()) === true && calls.join(",") === "intent,tunnelUp,askHost",
  "a working tunnel is not lifted: the dead part behind it is the host's to re-claim");
  calls.length = 0;
  tunnelUp = false;
  intent = null;
  check((await connLostRecover()) === true && calls.join(",") === "intent,askHost",
  "with nothing to re-attempt by name, the host is asked (its heal, a re-claim, a local session)");

  // The reported dead end: the hop still reports itself up (an ssh client that has
  // not noticed the far session died), so no ladder will dial, and the host can
  // only RE-BIND the claim this window parked — it answers "no session" for ever.
  // The dialog looped "Not back yet" while the same host connected in seconds from
  // the welcome page, whose dial does not ask that claim at all.
  intent = { host: "box.example", user: "dev", port: "2222" };
  tunnelUp = true;
  global.connLostAskHost = async () => {
    calls.push("askHost");
    return false; // the host has no session to hand back (parked / doubt)
  };
  calls.length = 0;
  redialOk = true;
  check((await connLostRecover()) === true &&
    calls.join(",") === "intent,tunnelUp,askHost,redial",
  "a hop that claims to be up but yields no session escalates to the same host by name");
  calls.length = 0;
  redialOk = false;
  check((await connLostRecover()) === false &&
    calls.join(",") === "intent,tunnelUp,askHost,redial",
  "and a redial that fails is the attempt's honest answer — not a silent loop");
  check(intent.host === "box.example" && store.get("clutch_ssh_connected") === "1",
  "the escalation stays on that host: no other host, no cleared intent");
  global.connLostAskHost = async () => {
    calls.push("askHost");
    return true;
  };
  tunnelUp = false; // back to a dead hop for the try-counted section below
  redialOk = true;

  // ---- 7. one door: the host this window was on, however many tries it takes ----
  // (a try-counted branch used to clear the standing intent on the desktop and
  // take the host's own local session: the user was moved to another machine
  // without a word, and the picker stopped claiming the host they had asked for.
  // The remote keeps its tries instead -- on the phone AND on the desktop.)
  intent = { host: "box.example", user: "dev", port: "2222" };
  redialOk = false;
  store.set("clutch_ssh_connected", "1");
  global.connLostTries = 1;
  global.IS_ANDROID = false;
  calls.length = 0;
  check((await connLostRecover()) === false && calls.join(",") === "intent,tunnelUp,redial",
  "a remote that just failed is retried by name, not abandoned for another host");
  global.connLostTries = 99;
  calls.length = 0;
  check((await connLostRecover()) === false && calls.join(",") === "intent,tunnelUp,redial",
  "and it keeps those tries: there is no try-counted door to a second host");
  check(store.get("clutch_ssh_connected") === "1",
  "the dialog clears nothing behind the user's back: the intent is theirs to drop");

  global.IS_ANDROID = true;
  calls.length = 0;
  check((await connLostRecover()) === false && calls.join(",") === "intent,tunnelUp,redial",
  "the phone takes the same single path (it has no local session to reach for at all)");
  global.IS_ANDROID = false;
  global.connLostTries = 0;

  // ---- 8. the door itself: the same host, by name, through the picker's path ----
  reload("connLostRemoteIntent"); // §6 stubbed the decision, this section tests the door
  reload("connLostRedial");
  check(JSON.stringify(await connLostRemoteIntent()) ===
    JSON.stringify({ host: "box.example", user: "dev", port: "2222" }),
  "with nothing to ask, the intent is the mirror of the last dial, port and all — the last resort, and it still answers");
  store.delete("clutch_ssh_connected");
  check((await connLostRemoteIntent()) === null,
  "no standing intent = nothing to re-attempt by name (the user left the picker disconnected)");
  store.set("clutch_ssh_connected", "1");
  const host = store.get("clutch_ssh_host");
  store.delete("clutch_ssh_host");
  check((await connLostRemoteIntent()) === null, "and no remembered host is nothing to re-attempt either");
  store.set("clutch_ssh_host", host);

  // …and the question "which machine?" is ASKED, not remembered. The mirror above
  // says box.example; the host that served this window says another one, and that
  // is the one to go back to (a tab per machine, and the mirror only ever held the
  // LAST dial: it is how a window on A redialled B).
  const api = global.window.clutchApi;
  api.slotStatus = async () => ({
    claimed: true, remote: true, url: "http://127.0.0.1:40555",
    target: { host: "other.example", user: "ops", port: 6001 }, why: "",
  });
  check(JSON.stringify(await connLostRemoteIntent()) ===
    JSON.stringify({ host: "other.example", user: "ops", port: "6001" }),
  "the claim the host holds for this slot names the machine: the endpoint's own record beats the page's note");
  // a dropped claim keeps its PIN (host-core's slotTargets outlives the claim), so
  // the machine is still known while slotStatus has nothing to report
  api.slotStatus = async () => ({ claimed: false, executor: null, remote: false, url: null, target: null, why: "" });
  let pin = { kind: "executor", target: { host: "pinned.example", user: "dev", port: "2200" } };
  api.getSlotTarget = async () => pin;
  check(JSON.stringify(await connLostRemoteIntent()) ===
    JSON.stringify({ host: "pinned.example", user: "dev", port: "2200" }),
  "with the claim gone the pin still answers — it survives the drop that took the claim");
  pin = { kind: "executor", id: "me@nowhere:22" }; // a pin by id names no host
  check((await connLostRemoteIntent()).host === "box.example",
  "and a pin that names only an endpoint id is no answer to 'which machine': the mirror is what is left");
  api.slotStatus = async () => { throw new Error("the host is gone with the session"); };
  check((await connLostRemoteIntent()).host === "box.example",
  "an ask that throws is not an answer either: the door still opens on the last dial rather than on nothing");
  delete api.slotStatus;
  delete api.getSlotTarget;

  handleCalls = [];
  global.handleAnswer = true;
  global.connLostAwaitAnswer = async () => true;
  check((await connLostRedial({ host: "box.example", user: "dev", port: "2222" })) === true,
  "a successful redial is only a door, not the verdict");
  check(handleCalls.length === 1 && handleCalls[0][0] === "box.example" &&
    handleCalls[0][1] === "dev" && handleCalls[0][2] === "2222",
  "it runs the picker's own connect path with the remembered parameters");
  check(handleCalls[0][3] === connLostWhyEl,
  "and the flow's verdict lands in its own line, not over the dialog's progress");
  global.handleAnswer = false;
  check((await connLostRedial({ host: "h", user: "u", port: "22" })) === false,
  "a redial that never produced a session is not a recovery");

  // ---- 9. the wait for a real answer is bounded ----
  reload("connLostAwaitAnswer"); // §8 stubbed it
  global.connLost = true;
  const answered = connLostAwaitAnswer(5000);
  global.connLost = false; // the dialog came down: a stream opened (es.onopen)
  await drainTimers();
  check((await answered) === true,
  "the attempt resolves the moment the dialog's cause is gone, not when a door said ok");
  global.connLost = true;
  const never = connLostAwaitAnswer(500);
  await drainTimers();
  check((await never) === false,
  "a door that never produces a session does not hang the attempt: the wait is bounded");
  global.connLost = false;

  // ---- 10. a declined password stops the retrying ----
  global.connLost = true;
  global.connLostTries = 0;
  global.connLostRecover = async () => false;
  connLostNeedsUser();
  check(global.connLostManualOnly === true && /Waiting for you/.test(connLostStatusEl.textContent),
  "a declined password is not 'keep trying': the dialog says it waits for the user");
  connLostArm();
  check(timers.length === 0, "and nothing is armed behind their back");
  await connLostAttempt();
  check(/Waiting for you/.test(connLostStatusEl.textContent) &&
    !/retrying/.test(connLostStatusEl.textContent),
  "an attempt that fails afterwards does not claim it is retrying");
  check(!connLostRetryEl.classList.contains("hidden") &&
    connLostProgressEl.classList.contains("hidden"),
  "and Reconnect is on screen for them: the dialog is not trying anything of its own");
  global.connLost = false;
  global.connLostManualOnly = false;

  // ---- 11. the button is the user's own door back ----
  check(/\$\("#conn-lost-retry"\)\.addEventListener\("click"/.test(CONN_LOST),
  "Reconnect is wired");
  const btnHandler = CONN_LOST.slice(CONN_LOST.lastIndexOf('$("#conn-lost-retry").addEventListener("click"'));
  check(/connLostTries = 0;/.test(btnHandler) && /connLostManualOnly = false;/.test(btnHandler),
  "and it forgets the backoff and the declined prompt: the user asked");
  check(/connLostAttempt\(\);/.test(btnHandler), "then it tries");
  check(/if \(!connLost \|\| connLostAttempting\) return;/.test(btnHandler),
  "and a press cannot land on an attempt already in flight: the button is off screen then, and this is why that is safe");

  // ---- 12. the module state is real, not a per-call local ----
  check(/^export let connLost = false;/m.test(CONN_LOST) &&
    /^export let connLostTries = 0;/m.test(CONN_LOST) &&
    /^export let connLostAttempting = false;/m.test(CONN_LOST) &&
    /^export let connLostManualOnly = false;/m.test(CONN_LOST),
  "the outage is module state: several detectors share one dialog");
  check(/const CONN_LOST_BACKOFF_MS = \[1000, 2000, 4000, 8000, 16000, 32000, 64000, 128000\];/.test(CONN_LOST) &&
    /const CONN_LOST_NOTICE_MS = 8000;/.test(CONN_LOST) &&
    !/CONN_LOST_HOST_FALLBACK_AFTER|CONN_LOST_PROOF_MS/.test(CONN_LOST),
  "and its constants are the ones this runner pins (one door, no try-counted second host, no upper bound on the tries)");
  const chromeFn = connFn("connLostChrome");
  check(/connLostRetryBtn\.classList\.toggle\("hidden", connLostAttempting\)/.test(chromeFn) &&
    /connBarWaiting\(connLostProgressEl\)/.test(chromeFn),
  "the dialog's chrome is drawn in one place, from the one fact that decides it: an attempt in flight");
  check(/connLostActionsEl\.classList\.remove\("hidden"\)/.test(chromeFn),
  "and the actions row is on screen for the whole outage, not just in the gaps: the exit is not something the user has to wait for");
  check((connFn("connLostAttempt").match(/connLostChrome\(\);/g) || []).length === 2,
  "and the attempt itself is what raises it and takes it down again");
  check(!/connLostWhy\(\)/.test(CONN_LOST),
  "nothing quotes the flow's line back into the dialog's own line");

  // ---- 13. the user's own exit: Cancel ends the outage ----
  // The redial has no end of its own any more, so the labelled exit is what keeps
  // the dialog from holding the window hostage. It is not "stop this attempt": it
  // leaves the outage for good, and it lands where a fresh start lands — the
  // welcome page, with no session, no dialog and nothing dialled. Three orders are
  // load-bearing: the standing intent goes before anything else (the teardown it
  // causes is announced as "tunnel:ended", and the renderer reads that as a LOST
  // session only while the intent is still there, js/backend-lifecycle.js), the
  // dialog goes down before the page does, and the teardown goes before the reload
  // (a reload that left the main process's tunnel up would be handed the very
  // session the user just left).
  check(/^export function connLostCancel\(\) \{\n  if \(!connLost\) return;\n  localStorage\.removeItem\("clutch_ssh_connected"\);/m.test(CONN_LOST),
  "Cancel is a no-op with no outage up, and its FIRST act is to drop the standing intent");
  check(!/switchBackendResolved/.test(connFn("connLostCancel")),
  "and it asks the host for nothing: an adopted URL would arrive as a new base and raise this very dialog straight back up");

  const quitFn = connFn("connLostQuit");
  const byeFn = connFn("boundedDisconnect");
  check(!/window\.clutchApi|window\.clutchTunnel/.test(connFn("connLostCancel")) &&
    /boundedDisconnect\(CONN_LOST_EXIT_MS\)/.test(quitFn),
  "the teardown has exactly one owner, and it is the exit: Cancel ends the outage in place and reaches for no host itself, connLostQuit is what leaves");
  check(quitFn.indexOf("boundedDisconnect(CONN_LOST_EXIT_MS)") < quitFn.indexOf("location.reload()"),
  "and the exit tears this window's session down BEFORE it reloads: a page that reloaded over a live claim would be handed its old session back (claimWindowBackend) and raise this dialog again within seconds");
  check(!/clutchTunnel\.disconnect/.test(CONN_LOST),
  "and it tears down no MORE than that: the hop is ONE resource for the whole process while the claim is this window's (⑤), so the exit releases its own claim and the host stops the tunnel only when the last window on it has gone");
  check(/window\.clutchApi\.releaseSession\(\)/.test(byeFn) && !/releaseSession\(\s*[^)]/.test(byeFn),
  "the verb is that window's session and names no window: the host takes the caller from the IPC's own sender, so no renderer can release another window's claim");
  check(/const CONN_LOST_EXIT_MS = 2000;/.test(CONN_LOST) &&
    /Promise\.race\(/.test(byeFn) && /setTimeout\(r, ms\)/.test(byeFn) &&
    /CONN_LOST_EXIT_MS/.test(quitFn) && /CONN_LOST_EXIT_BOOT_MS/.test(connFn("connLostExitBootTeardown")),
  "the wait for it is bounded: a teardown that never answers is not a reason the user cannot leave");
  check(/closeModal\(connLostModal\);\n  connLostQuit\(\);/.test(connFn("connLostCancel")),
  "and leaving is the LAST thing Cancel does: nothing of this dialog is still painting while the page goes");

  const lifecycle = fs.readFileSync(path.join(ROOT, "ui", "src", "renderer", "backend-lifecycle.ts"), "utf8");
  check(/if \(!localStorage\.getItem\("clutch_ssh_connected"\)\) return;/.test(lifecycle),
  "which is exactly why the intent goes first: the renderer's own detector ignores a teardown with no intent behind it");

  // and it holds, driven: a live outage, a redial already armed, then the Cancel
  store.set("clutch_ssh_connected", "1");
  let switchCalls = 0;
  global.switchBackendResolved = async () => {
    switchCalls++;
    return true;
  };
  global.connLostRecover = async () => false; // a host that stays down
  const dropsBefore = drops;
  const selectsBefore = selects;
  const closesBefore = closes;
  timers.length = 0;
  connectionLost("lost the remote connection");
  await flush();
  check(global.connLost === true && timers.length === 1,
  "an outage is up and a redial is already armed — that is the state the user gets out of");
  check(drops === dropsBefore + 1,
  "and the dead base was dropped on the way in, so nothing keeps posting into a port nobody serves");
  const reloadsBefore = reloads;
  const disconnectsBefore = disconnects;
  connLostCancel();
  check(global.connLost === false && global.connLostTimer === null,
  "Cancel ends the outage and disarms the attempt behind it");
  check(!store.has("clutch_ssh_connected"),
  "the standing intent is dropped with the outage: nothing of what Cancel ended is left to re-dial");
  check(statuses[statuses.length - 1] === "idle",
  "the badge is settled honestly: no session means nothing to show and nothing to stop");
  check(global.busy === false,
  "and no stale run is left to make Stop raise this dialog again");
  check(closes === closesBefore + 1 && connLostModal.classList.contains("hidden"),
  "and the dialog comes down — this is the second and last place that closes it");
  check(connLostStatusEl.textContent === "" && connLostWhyEl.textContent === "",
  "with nothing left over to greet the next outage");
  check(selects === selectsBefore + 2, "the picker claims no connection: there is none to claim");
  check(drops === dropsBefore + 1, "and nothing is dropped twice: the Cancel has no base left to retire");
  check(switchCalls === 0 && (await connLostRemoteIntent()) === null,
  "and nothing goes looking for a session: with the intent gone there is no host left to re-dial by name");
  check(store.get("clutch_ssh_host") === "box.example",
  "the Cancel ends this window's outage; it does not forget the host it was on");

  // ...and then the window itself goes: tunnel down, page reloaded. That is what
  // makes the exit equal to quitting and reopening — and the page that comes back
  // must dial nothing, or it would boot straight back into an outage.
  await flush();
  check(disconnects === disconnectsBefore + 1 && reloads === reloadsBefore + 1,
  "and the window leaves the outage the way a fresh start arrives: the tunnel is torn down and the page reloaded");
  check(timers.filter((t) => t.ms === CONN_LOST_EXIT_MS).length === 1,
  "the reload waited on nothing but its own bound: a host that never answers cannot keep the user in the dialog");

  // the page that comes back: boot asks reconciledBackendUrl (js/boot.js), and with
  // the tunnel down and the intent gone there is nothing for it to dial
  loadReconcile();
  check(!store.has("clutch_ssh_connected"),
  "the standing intent — the one thing that would re-dial the remote — is gone by the time the page reloads");
  check((await reconciledBackendUrl()) === null,
  "so the new page resolves no base and opens on the welcome page: a window with no session, which is what a fresh start looks like");
  check(session.get(CONN_LOST_EXIT_KEY) === "1",
  "and the exit really did leave its note behind: the reload cannot outrun it (it is written before anything is torn down)");
  session.clear(); // the intent alone, with no note from any exit behind it
  check((await reconciledBackendUrl()) === null,
  "the note is not what makes that null: with the intent gone the stale-remote branch has nothing to dial either");
  // The welcome page ships visible in the markup and is one of the pane's views:
  // pane.ts decides which view is on screen, from the state, in one loop. Nothing
  // else names the element at all, so no boot path, no reload path and no restore
  // can hide or show it behind the state's back (it used to be a hideWelcome()
  // call each opener had to remember).
  check(/id="welcome" class="welcome" data-view="welcome">/.test(HTML) &&
  !/getElementById\("welcome"\)|querySelector\("#welcome"\)|hideWelcome/.test(APP),
  "and the welcome page is what that is: it ships visible in the markup, and no module hides it — " +
  "it is one of the pane's views, and the state is the only thing that puts another one up");
  check(/for \(const el of Array\.from\(document\.querySelectorAll\("\[data-view\]"\)\)\) \{\n\s*el\.classList\.toggle\("hidden", el\.getAttribute\("data-view"\) !== visible\);/.test(APP),
  "one loop, one owner: the view whose name matches the state is the visible one, and every other is hidden");

  // the window is now honestly session-less: nothing raises the dialog again on
  // its own account, and the detector the teardown feeds decides by the intent
  check(global.connLost === false, "no detector re-raises it for the outage the user just ended");

  // ---- 13b. the exit is usable WHILE an attempt is in flight ----
  // The press the old handler dropped on the floor ("an attempt is running, wait
  // for the gap"). It is the same act either way, so the user must not have to
  // wait out an attempt — let alone a 128s ladder — to leave; and the attempt that
  // comes back to a window that has left has nothing to say.
  const cancelHandler = CONN_LOST.slice(
    CONN_LOST.lastIndexOf('$("#conn-lost-cancel").addEventListener("click"')
  );
  check(!/connLostAttempting/.test(cancelHandler) && /connLostCancel\(\);/.test(cancelHandler),
  "the Cancel button is wired to the exit and to nothing else: no 'an attempt is running' guard, in the handler or on the row");

  store.set("clutch_ssh_connected", "1");
  let releaseAttempt = null;
  global.connLostRecover = () => new Promise((r) => { releaseAttempt = r; });
  timers.length = 0;
  const reloadsBefore2 = reloads;
  const closesBefore2 = closes;
  connectionLost("lost the remote connection");
  await flush();
  check(global.connLostAttempting === true && connLostRetryEl.classList.contains("hidden") &&
    !connLostActionsEl.classList.contains("hidden"),
  "an attempt in flight is exactly when Reconnect is off the row — and the exit is still on it");
  check(!focuses.includes("conn-lost-cancel"),
  "and nothing puts the keys on the way out: a stray tap must not quit the window, so nothing focuses it");
  connLostCancel(); // the press the old handler swallowed
  await flush();
  check(global.connLost === false && closes === closesBefore2 + 1 && reloads === reloadsBefore2 + 1,
  "the press lands mid-attempt: the outage ends and the page reloads, with no gap to wait for");
  const timersAfterExit = timers.slice(); // the ones the exit left armed
  releaseAttempt(false); // the attempt's own door answers at last: too late
  await flush();
  check(global.connLostAttempting === false && timers.every((t) => timersAfterExit.includes(t)),
  "and the attempt that comes back late arms no redial behind the exit");
  check(connLostStatusEl.textContent === "" && connLostModal.classList.contains("hidden"),
  "nor writes its verdict into a dialog that is gone: the user left, and this attempt has nothing to say");
  check(reloads === reloadsBefore2 + 1 && !store.has("clutch_ssh_connected"),
  "one exit, one reload — and the new page still finds no intent to re-dial");

  check(/if \(!connLost\) return;/.test(connFn("connLostChrome")),
  "and the chrome is not painted for a dialog that is already out of the user's way");

  // ---- 13c. the note the exit leaves for the page behind it ----
  // The reload IS the exit, and it is also the one thing that can hand the new page
  // the very session the user just left: the host answers "what is this window's
  // session?" from what it still holds for it (claimWindowBackend), so a boot that
  // asked before the teardown finished takes the old session back and this dialog is
  // up again within seconds — the dead end, one reload later. So the exit writes a
  // note BEFORE it tears anything down, and the page that comes back reads it before
  // it asks anything at all.
  const quitFn2 = connFn("connLostQuit");
  check(/^export async function connLostQuit\(\) \{\n  connLostExitMark\(\);/m.test(CONN_LOST) &&
    quitFn2.indexOf("connLostExitMark()") < quitFn2.indexOf("boundedDisconnect("),
  "the exit writes its note FIRST: the reload must never outrun the word it leaves behind");
  const markFn = connFn("connLostExitMark");
  check(/sessionStorage\.setItem\(CONN_LOST_EXIT_KEY, "1"\)/.test(markFn) &&
    /try \{/.test(markFn) && /catch \(e\) \{/.test(markFn),
  "the note is one key of this page life's own storage — gone with a real quit — and a browser that refuses it costs only the guard");
  check(/const CONN_LOST_EXIT_KEY = "clutch_conn_lost_exit";/.test(CONN_LOST),
  "and the key is the one this runner pins");

  // Both doors a boot can take a session through, and both read the note BEFORE they
  // ask: the ask is app.js hostSessionUrl() — the ONE call site of the host's own
  // answer, and the one that carries this guard — so a read after it would already
  // be too late.
  const resolveFn = fnBody("resolveApiBase");
  check(/connLostExitPending\(\)\) \{\n    await connLostExitBootTeardown\(\);\n    return null;/.test(resolveFn),
  "the boot's own claim (app.js) reads the note, finishes the teardown the exit began, and claims nothing");
  check(resolveFn.indexOf("connLostExitPending()") < resolveFn.indexOf("hostSessionUrl()"),
  "and it reads before it asks — the ask is what hands the old session back");
  const hostUrlFn = fnBody("hostSessionUrl");
  check(/window\.clutchApi\.baseUrl\(/.test(hostUrlFn) &&
    /connLostExitPending\(\)\) return null;/.test(hostUrlFn) &&
    hostUrlFn.indexOf("connLostExitPending()") < hostUrlFn.indexOf("window.clutchApi.baseUrl("),
  "the ask itself reads the note before it asks: one door, so no caller can reach the host's answer without passing that guard");
  // Every ask in the renderer NAMES the session it is for: the window's own
  // (`slot`, hostSessionUrl above) and a tab's (`tab.id`, slots.ts claimTab). Two
  // doors, both explicit — and the boot's claim and the tunnel's reconcile take the
  // first, never the host's answer behind its back. A tab's restore cannot race the
  // note either: boot.ts refuses to restore tabs while it is up.
  const askArgs = [...APP.matchAll(/window\.clutchApi\.baseUrl\(([^)]*)\)/g)].map((m) => m[1].trim());
  check(askArgs.length === 2 && askArgs.includes("slot") && askArgs.includes("tab.id") &&
    !/window\.clutchApi\.baseUrl\(/.test(resolveFn) &&
    !/window\.clutchApi\.baseUrl\(/.test(fnBody("reconciledBackendUrl")),
  "and no claim is made without naming its session: the window's own and a tab's are the only two doors, and both the boot's claim and the tunnel's take the one that knows the note and the supervisor's sentinel");
  const reconciledFn = fnBody("reconciledBackendUrl");
  check(/connLostExitPending\(\)\) return null;/.test(reconciledFn) &&
    reconciledFn.indexOf("connLostExitPending()") < reconciledFn.indexOf("hostSessionUrl("),
  "the second claim entry (a tunnel that still answers) refuses for the same note, also before it asks");
  check(/if \(!state\.apiBase\) return;/.test(fnBody("openStream")),
  "and the stream the boot opens next refuses to open on nothing: no null/api/events ever leaves the window");
  const connConnectFn = fnBody("connConnect");
  check(connConnectFn.indexOf("connLostExitClear()") > -1 &&
    connConnectFn.indexOf("connLostExitClear()") < connConnectFn.indexOf("if (v === connOnValue) {"),
  "the note is spent by the user's own Connect, before any guard: no press of that button is a boot nobody asked for");
  const sshFn = fnBody("handleSshConnect");
  check(sshFn.indexOf("connLostExitClear()") > -1 &&
    sshFn.indexOf("connLostExitClear()") < sshFn.indexOf("window.clutchTunnel"),
  "and the SSH door (the popup, the bar's Retry, the outage redial — js/conn-flow.js) spends it before its first guard");

  // driven: the note itself, and the boot that reads it
  session.clear();
  check(connLostExitPending() === false,
  "with no exit behind it nothing is held back: an ordinary boot claims its session as always");
  connLostExitMark();
  check(connLostExitPending() === true && session.get(CONN_LOST_EXIT_KEY) === "1",
  "the exit's note is one thing to write and one thing to read");
  connLostExitClear();
  check(connLostExitPending() === false && !session.has(CONN_LOST_EXIT_KEY),
  "and the user's own Connect spends it");

  // the page that follows the exit asks the host for NOTHING — and finishes the half
  // of the teardown a reload can beat
  (0, eval)(fnBody("hostSessionUrl"));
  (0, eval)(fnBody("resolveApiBase"));
  loadReconcile();
  let asks = 0;
  // the SAME object the release verb lives on: a boot that asks the host for a
  // session must not lose the teardown's own door (one stub, two facts)
  global.window.clutchApi.baseUrl = async () => { asks++; return "http://127.0.0.1:40555"; };
  global.window.clutchTunnel.status = async () => ({ active: true }); // it still answers: the live-tunnel entry is reached
  global.connLostExitToreDown = false; // a fresh page life
  const disconnectsBefore3 = disconnects;
  connLostExitMark();
  check((await resolveApiBase()) === null && asks === 0,
  "a boot with the note behind it claims nothing: the ask that would hand back the old session is never made");
  check((await reconciledBackendUrl()) === null && asks === 0,
  "the second entry too — the tunnel still answers, and it still claims nothing");
  // ...and the guard lives in the ask itself, not in the callers: driven directly,
  // it is the note (and nothing else) that decides whether the host is asked at all
  check((await hostSessionUrl()) === null && asks === 0,
  "the one ask refuses while the note is up: a caller cannot slip past the guard by asking it themselves");
  session.delete(CONN_LOST_EXIT_KEY); // spent: the user's own Connect
  check((await hostSessionUrl()) === "http://127.0.0.1:40555" && asks === 1,
  "and without it the ask IS the host's answer: the session a boot is allowed to claim comes from here");
  connLostExitMark(); // back to the boot that follows the exit
  check(disconnects === disconnectsBefore3 + 1,
  "and the successor finishes the teardown the exit began: the claim the reload beat is released, once");
  await connLostExitBootTeardown();
  check(disconnects === disconnectsBefore3 + 1,
  "asking twice is asking once: the host releases a claim it no longer holds");
  check(/Promise\.race\(/.test(connFn("boundedDisconnect")) &&
    /boundedDisconnect\(CONN_LOST_EXIT_BOOT_MS\)/.test(connFn("connLostExitBootTeardown")) &&
    /const CONN_LOST_EXIT_BOOT_MS = 1500;/.test(CONN_LOST) &&
    timers.some((t) => t.ms === CONN_LOST_EXIT_BOOT_MS),
  "and the successor's wait is bounded too (the same one teardown, a shorter bound): a claim this window refuses is never a reason a boot cannot finish");
  global.window.clutchTunnel.status = async () => ({ active: false });

  // ...and the user's own Connect is what un-holds the next boot
  session.clear();
  connLostExitMark();
  store.delete("clutch_ssh_connected"); // the local door: nothing to tear down first
  (0, eval)(fnBody("connConnect"));
  global.connOnValue = null;
  let pickerPaints = 0;
  global.refreshPicker = () => { pickerPaints++; };
  const switchCallsBefore = switchCalls;
  await connConnect("local");
  check(connLostExitPending() === false && !session.has(CONN_LOST_EXIT_KEY),
  "the user's own Connect is what spends the note: the next boot claims a session as it always did");
  check(switchCalls === switchCallsBefore + 1 && pickerPaints === 1,
  "and that press really is a claim on the host (js/backend-lifecycle.js), not just a note cleared");

  // ---- 13d. a page nobody is looking at does not pay for the redial ----
  // The arm waits while the page is hidden (the stream itself is suspended then,
  // js/sse-stream.js): a try from behind it only wakes the phone's radio for an answer
  // nobody can see. The redial still needs nobody touching anything — the listener
  // fires the withheld arm the moment the user looks.
  global.document = { hidden: true };
  global.connLost = true;
  global.connLostTries = 0;
  global.connLostManualOnly = false;
  timers.length = 0;
  connLostArm();
  check(timers.length === 0,
  "an arm that lands while the page is hidden arms nothing: the radio is not woken for an answer nobody can see");
  global.document = { hidden: false };
  connLostArm();
  check(timers.length === 1 && timers[0].ms === 1000,
  "the moment the page is visible the redial is armed exactly as before, with nobody touching anything");
  timers.length = 0;
  global.connLostTimer = null;
  global.connLost = false;
  delete global.document;
  check(/^  if \(typeof document !== "undefined" && document\.hidden\) return;$/m.test(connFn("connLostArm")),
  "the rule lives in the arm itself, and it is written for the harnesses too: no document, no rule");
  check(/^if \(typeof document !== "undefined" && document\.addEventListener\) \{$/m.test(CONN_LOST),
  "the listener is registered only where a document can take one: a runner with no document is not a special case to remember");
  const visListener = CONN_LOST.slice(CONN_LOST.lastIndexOf('document.addEventListener("visibilitychange"'));
  check(/if \(typeof document !== "undefined" && document\.hidden\) return;\n    if \(!connLost \|\| connLostAttempting \|\| connLostTimer\) return;\n    connLostAttempt\(\);/.test(visListener),
  "and it is guarded on all three facts — hidden, already trying, already armed: a door for the withheld arm, never a second attempt on the wire");

  summary("conn-lost-modal");
}

main().catch((e) => {
  console.error("FAIL:", (e && (e.stack || e.message)) || e);
  process.exit(1);
});
