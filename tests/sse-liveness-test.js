"use strict";

// Regression test for the frozen-window disconnect: the UI sat on "thinking"
// with a Stop button that did nothing, while the run went on and the record
// later showed messages the view had never displayed. The live stream had died
// silently -- a half-open socket raises no error in EventSource, the old
// keepalive was a `: comment` (invisible to every listener) and stop() swallowed
// each failure -- so `busy`, a CACHED server state refreshed only by that
// stream, stayed true forever.
//
// The answer is a HEAL on a named keepalive, and nothing more. This runner used
// to also pin the verdicts the page raised from silence (a timed-out base, a
// second silent window, each of them a dialog); those are gone on purpose — a
// quiet socket is a fact about the PIPE, and "the session is gone" is the host's
// to state (the journal fold's `hop` and `binding`). So what is pinned here is
// both halves: the heal still happens, however long the silence lasts, and no
// amount of silence turns into an announcement in this page.
//
// Like stream-render-test.js this runner does NOT re-implement the fix: it pulls
// the real functions out of the renderer and drives them against a fake
// EventSource, so a silent edit that reintroduces the freeze fails here.
//
// Run: node tests/sse-liveness-test.js

const { check, summary, slicer, uiSource, stateStub, runnableSnippet } = require("./harness.js");

const src = uiSource(); // the renderer, every module in page load order
const { fnBody } = slicer(src);

// ---- the wire contract with the server (agent/server.py) ----
check(/const SSE_KEEPALIVE_MS = 15000;/.test(src),
  "renderer keepalive window matches the 15s keepalive the server sends");
check(/es\.addEventListener\("ping", sseFrame\)/.test(src),
  "the keepalive is consumed as a NAMED event: an idle stream can prove it lives");
check(/const SSE_STALE_MS = SSE_KEEPALIVE_MS \* 3;/.test(src),
  "three missed keepalives are one silent window, and a silent window is healed");
// The timers and counters that turned silence into a verdict: a count of failed
// connects, a window in which "the base did not answer", a count of silent
// windows. All three answered "the session is gone" from the page's side of the
// wire, and all three are gone: the re-read below is idempotent, so it costs
// nothing to heal a pipe that was fine, and nothing it sees can become a fact
// about a session.
check(!/sseDegrade|sseErrorsSince|SSE_ERROR_WINDOW_MS|sseSilentWindows/.test(src),
  "silence is healed, never counted into a verdict: the dead-base timer and the silence count are gone");
check(/es\.onerror = \(\) => \{[\s\S]{0,600}?settleCatchUp\(\);/.test(src) &&
  !/sseDegrade/.test(src),
  "es.onerror settles the catch-up block and says nothing else: the browser retries the same URL");
// The disconnect dialog was the page's own answer to a dead stream. It is deleted,
// and no module may put one back: the page draws `hop`/`binding` from the fold
// (journal-view.ts) and the redial ladder is the HOST's (ui/src/host/ssh-tunnel.ts).
check(!/connectionLost\s*\(/.test(src) && !/conn-lost/.test(src),
  "no page module constructs a lost session: that fact belongs to the host's journal");
check(/notice\("could not stop the task \(/.test(src),
  "stop() says the request did not land instead of swallowing the failure");
// `export let`: the bindings are the stream's own module state, exported because
// the watchdog and the resume path read them from other modules — a per-stream
// local would reset with every reconnect and lose the gap the resume forgives
check(/^export let sseLastFrameAt = 0;/m.test(src) &&
  /^export let sseWatchdog = null;/m.test(src) &&
  /^export let sseSuspended = false;/m.test(src),
  "the liveness state is real module state, not a per-stream local");

// ---- stub environment ----
const notices = [];
const statuses = [];
let reconnects = 0;
let probes = 0;
const instances = [];

class FakeEventSource {
  constructor(url) {
    this.url = url;
    this.listeners = {};
    this.closed = false;
    instances.push(this);
  }
  addEventListener(type, cb) {
    (this.listeners[type] = this.listeners[type] || []).push(cb);
  }
  close() {
    this.closed = true;
  }
  fireOpen() {
    if (this.onopen) this.onopen();
  }
  fireError() {
    if (this.onerror) this.onerror();
  }
  firePing() {
    for (const cb of this.listeners.ping || []) cb();
  }
}

// the shared state leaf (ui/src/renderer/state.ts), at its declared defaults:
// the painted watermark and the live blocks are fields of it, not globals
global.state = stateStub();
global.EventSource = FakeEventSource;
global.setInterval = () => 1; // the watchdog timer is driven by hand below
global.state.apiBase = "http://127.0.0.1:43761";
global.es = null;
global.busy = false;
// how far this window has painted (project.ts): a fresh window has nothing
// to ask for, so the stream serves the resident window
global.state.streamHighOffset = null;
// the module-level stream state of the renderer: its let-declarations are NOT
// visible to an indirect eval of one function at a time, so the runner owns
// the storage here (the block above asserts the source declares it for real)
global.sseLastFrameAt = 0;
global.sseSuspended = false; // the page is running here: android-resume covers the other case
global.sseWatchdog = null;
global.SSE_KEEPALIVE_MS = 15000;
global.setTimeout = () => 1;
global.clearTimeout = () => {};
// the watchdog reads visibility now (a hidden page is not a witness); these
// runners drive one function at a time, so the page state is the runner's
global.document = { hidden: false };
global.SSE_STALE_MS = 45000;
// settleCatchUp() (stream-events.ts) closes the catch-up bracket with
// endCatchUp, which is stream-view.ts's one move: the drain and that move are
// tests/catch-up-paint-test.js's subject, so the bracket's move is stubbed here
// and the real settleCatchUp (in the eval list below) still runs.
global.endCatchUp = () => {};
global.setStatus = (s) => {
  statuses.push(s);
  global.busy = s === "running" || s === "waiting";
};
global.notice = (m) => notices.push(m);
global.connBusy = false;
global.reconnectSSE = () => {
  reconnects++;
};
global.switchBackendResolved = async () => {
  probes++;
  return true;
};
global.addEvent = () => {};
// The workspace tree this window reads: on open it is read only when no project
// is named — a named project is resolved by the session AFTER the headers this
// frame reports, so the read belongs to the `replayed` frame (section 8 below).
let treeRefreshes = 0;
global.refreshTree = () => {
  treeRefreshes++;
};
// The reconnect's teardown of the blocks the dead stream drew lives in
// stream-events.js (dropOrphanLive) and is driven for real by
// mid-stream-retry-test.js; this runner loads sse-stream.js alone, so it only
// needs to count that the reconnect ASKS for it.
let orphansDropped = 0;
global.dropOrphanLive = () => {
  orphansDropped++;
};
global.cancelAnimationFrame = () => {};
global.state.textRenderRaf = 0;
global.state.lastTextEl = null;
global.state.lastTextContent = "";
global.state.thinkingEl = null;
global.state.thinkingContent = "";
global.state.toolGroupEl = null;

// The run loop is the HOST's (P1-4): Stop and Run are IPC calls into
// window.clutchRun, and there is no page-side /api/stop any more. The host's
// answers arrive in two shapes — ui/preload.js resolves {ok,error} and
// ui/src/renderer/bridge-shim.ts rejects (an unreachable bridge IS a dead channel) — so the
// stub can be either, and hostCall() (loaded below) is what normalises them.
let hostStop = async () => ({ ok: true });
const hostStops = { count: 0 };
global.window = {
  clutchRun: {
    start: async () => ({ ok: true }),
    drive: async () => ({ ok: true }),
    stop: () => {
      hostStops.count++;
      return hostStop();
    },
  },
};

// ---- load the real code ----
// connectSSE ADOPTS a log and openStream opens the socket; closeSocket is the one
// function that ends one, and it settles the catch-up block first — what a drain
// paints, and when it must happen, is tests/catch-up-paint-test.js's subject.
for (const name of ["hostCall", "sseFrame", "sseWatchdogTick", "startSseWatchdog",
  "connectSSE", "closeSocket", "openStream", "settleCatchUp", "sseSuspend", "sseResume", "stop"]) {
  (0, eval)(runnableSnippet(fnBody(name)));
}

(async () => {
  // ---- 1) a stream is armed: one stream, keepalive listened for BY NAME ----
  // the pane adopts the log it shows, and that adoption is what names the stream
  connectSSE("/tmp/demo.clc");
  const es1 = instances[instances.length - 1];
  check(es1 && es1.url.includes("/api/events?"), "connectSSE opens the events stream");
  check((es1.listeners.ping || []).length === 1, "the named keepalive is listened for by name");
  check(!/replay/.test(es1.url) && !/[?&]since=/.test(es1.url),
    "a window that has painted nothing asks for the log it adopted, not an offset");

  // ---- 2) half-open stream: silent past a keepalive window, no ES error at all --
  es1.fireOpen();
  check(orphansDropped === 1, "a reconnect drops the live blocks the dead stream left (the frozen 'thinking… N chars')");
  setStatus("running");
  check(global.busy === true, "an open stream with a run in flight keeps the button on Stop");
  global.sseLastFrameAt = Date.now() - global.SSE_STALE_MS - 1;
  sseWatchdogTick();
  check(reconnects === 1,
    "the stream is simply HEALED: the socket is closed and the log re-read from the watermark");
  check(notices.length === 0 && statuses[statuses.length - 1] === "running",
    "and nothing is announced: a quiet keepalive is not a verdict about the session");

  // ---- 3) a second window spent in silence is STILL only a quiet pipe ----
  // This is the case the deleted dialog was raised on ("no keepalive for 90s").
  // What the window knows after it is exactly what it knew before: the socket has
  // delivered nothing. Whether a session still lives behind it is the HOST's
  // fact — its ladder redials, and its journal states `hop`/`binding` — so the
  // page heals again and says nothing.
  global.sseLastFrameAt = Date.now() - global.SSE_STALE_MS - 1;
  sseWatchdogTick();
  check(reconnects === 2, "a second silent window is healed exactly like the first");
  check(notices.length === 0 && global.busy === true &&
    statuses[statuses.length - 1] === "running",
    "and still nothing is announced: the cached run state waits for the host's own status frame");

  // ---- 3b) one heal per stale window, not one per tick ----
  global.sseLastFrameAt = Date.now() - global.SSE_STALE_MS - 1;
  const reconnectsAfterOutage = reconnects;
  sseWatchdogTick();
  check(reconnects === reconnectsAfterOutage + 1,
    "a window that stays stale retries the link once, not once per 5s tick");

  // ---- 4) any frame, event or keepalive, proves the pipe ----
  const es2 = instances[instances.length - 1];
  es2.firePing();
  const quietReconnects = reconnects;
  global.sseLastFrameAt = Date.now();
  sseWatchdogTick();
  check(reconnects === quietReconnects && notices.length === 0,
    "a live stream triggers nothing");

  // ---- 5) a base that is GONE: EventSource retries forever in silence ----
  // No count and no window of failures may become a statement about the session:
  // a phone whose tunnel is mid-redial fails a whole handful of connects in the
  // first seconds of the outage, and every one of them is the same silence this
  // window already knows how to heal. The browser retries the same URL on its
  // own; what the event does say — that the catch-up block must close — is left
  // to settleCatchUp (tests/catch-up-paint-test.js drives it for real).
  connectSSE("/tmp/demo.cljc".replace(".cljc", ".clc"));
  const es3 = instances[instances.length - 1];
  es3.fireOpen();
  const beforeErrors = { notices: notices.length, reconnects };
  es3.fireError();
  es3.fireError();
  for (let i = 0; i < 20; i++) es3.fireError();
  check(notices.length === beforeErrors.notices,
    "a base that fails a whole handful of connects is not reported: the bridge retries the same URL");
  check(reconnects === beforeErrors.reconnects,
    "and no second stream is opened behind the browser's own retry");
  check(statuses[statuses.length - 1] === "running",
    "the badge is not settled by the page: the host's status frame is the answer");

  // ---- 6) Stop that cannot be delivered: the click answers, and heals ----
  // The click is one host call now (no second POST /api/stop path — a page-side
  // stop would leave the host loop driving a turn nobody owns). An unreachable
  // bridge rejects with no code at all, which is the reported "Failed to fetch":
  // a toast says it, and says only what this window knows.
  setStatus("running");
  const stopsBefore = hostStops.count;
  hostStop = async () => {
    throw new Error("Failed to fetch");
  };
  const noticesBeforeFailedStop = notices.length;
  await stop();
  check(hostStops.count === stopsBefore + 1,
    "the click is handed to the host loop, not to a page-side stop of its own");
  check(notices.length === noticesBeforeFailedStop + 1 &&
    /could not stop the task \(Failed to fetch\)/.test(notices[notices.length - 1] || ""),
    "an undeliverable Stop says so, with the answer the call got");
  check(/it may still be running/.test(notices[notices.length - 1] || ""),
    "and does not pretend the task ended: the loop may still be driving it");
  check(global.busy === false && statuses[statuses.length - 1] === "idle",
    "an undeliverable Stop stops pretending the window is running it");
  check(probes === 1, "an undeliverable Stop re-resolves this session (the heal)");

  // ---- 6b) a host that ANSWERED and refused: the same line, its own reason --
  // {ok:false, code} is ui/preload.js's shape: the session is reachable, so the
  // only thing worth saying is what it said — no invented verdict about the link.
  setStatus("running");
  hostStop = async () => ({ ok: false, code: "run_active", error: "another window is driving this run" });
  const noticesBeforeRefusal = notices.length;
  await stop();
  check(notices.length === noticesBeforeRefusal + 1 &&
    /another window is driving this run/.test(notices[notices.length - 1] || ""),
    "a refusal says so inline, carrying the host's own reason");
  check(global.busy === false && probes === 2,
    "a refusal still gives the button back and re-resolves the session");

  // ---- 6c) a build with no host loop: an honest absence, not a fake POST ----
  const noLoop = global.window.clutchRun.stop;
  delete global.window.clutchRun.stop;
  const noticesBeforeNoLoop = notices.length;
  await stop();
  check(/no host run loop/.test(notices[notices.length - 1] || "") && notices.length === noticesBeforeNoLoop + 1,
    "a page without the loop says it cannot stop, rather than inventing a second stop path");
  global.window.clutchRun.stop = noLoop;

  // ---- 7) Stop that lands: nothing is claimed on its behalf ----
  const before = notices.length;
  hostStop = async () => ({ ok: true });
  setStatus("running");
  await stop();
  check(notices.length === before && probes === 2,
    "a delivered Stop stays quiet: the stream carries the aborted final");
  check(global.busy === true, "a delivered Stop leaves the stream in charge of the status");

  // ---- 8) the workspace tree is read where the SESSION has answered ----
  // A session replaced under this window (a tunnel end, the host's self-heal, a
  // re-claim — ui/host-core.js claimWindowBackend) starts with no project: it
  // ADOPTS the one this stream names, and it does so AFTER the response headers
  // that fire onopen. A tree read from onopen can therefore race that open and
  // be answered "nothing open" — the reported blank workspace panel after a
  // reconnect, which only recovered when the user sent a task. So a window that
  // names a project reads the tree when the block the server brackets around
  // that answer closes instead (stream-events.ts `replayed`, driven for real
  // by replay-dedupe-test.js).
  const opened = treeRefreshes;
  connectSSE("/tmp/demo.clc");
  instances[instances.length - 1].fireOpen();
  check(treeRefreshes === opened,
    "onopen does not read the tree for a named project: it would race the session's own open");
  // the session's own resident window ("", what a boot with no tab adopts) names
  // no project, so the tree cannot race anything and it is still read here
  connectSSE("");
  instances[instances.length - 1].fireOpen();
  check(treeRefreshes === opened + 1,
    "the session's resident window still resyncs the tree on open, as it always did");

  summary("sse-liveness");
})();
