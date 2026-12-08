"use strict";

// The picker's device reports, in one runner:
//   #1  the file list must never carry connection chatter or errors as rows — the
//       body folds when there is nothing to browse (the conn bar is the picker);
//   #2  the phone has no "Local (this machine)" escape hatch, because there is no
//       backend behind 127.0.0.1 there to escape to;
//   #3  opening the picker dials nothing on its own: a remembered host is not a
//       connection, and a selection is not a dial;
//   #4  choosing a host in the list CONNECTS to it — one act, not two — while the
//       selection the picker LANDS on is not a choice: a list of hosts opens on its
//       first entry (most recent first, i.e. the host this device was last on) with
//       no ✓ on it, nothing dialled, and the one Connect button left — the conn
//       bar's, which exists only while the browser body is folded, in the row's own
//       form, and is disabled while an attempt is in flight — armed to spend that
//       entry. A list with nothing in it is DISABLED, Connect with it: no
//       placeholder entry dressed up as a backend, and no remembered host dialled
//       in its place — Connect's target is what the list holds, or nothing;
//   and on that bar: a connect folds the body too, so the folded Connect must not
//       come back the moment an attempt starts. It belongs to the welcome state
//       (nothing browsed, nothing in flight); while an attempt runs — and after it
//       fails — the attempt's own chrome (the progress bar; Retry/Cancel) is what
//       the bar offers, not a second Connect beside the one already running.
//       An attempt started from the new-connection popup is the popup's own (its own
//       status line, its own progress bar, its own Connect): the bar underneath takes
//       no fold and no Retry/Cancel from it, so closing the popup lands back on the
//       picker the popup was opened from, not on a bar whose Retry would paint into a
//       closed popup.
//   and the same fold means one more thing: the picker is WAITING for a listing. That
//       wait is its own fact (fsListing / setFsListing in js/conn-flow.js), because the
//       fold alone cannot tell it from the welcome bar — and between a successful
//       connect's last act and the listing it starts answering, the bar was exactly
//       that: folded, no attempt in flight, no verdict, so the folded Connect came back
//       for the whole round-trip and left when the listing landed (device report: a
//       Connect flashing at the instant a connection succeeded). The wait is opened
//       where a listing is actually asked for (loadDir, and the picker's own opening,
//       which settles the backend's URL first) and ended by its answer, by the fold
//       retiring it, or by the picker closing.
//
// The runner drives the REAL renderConnSelector / connTarget / updateConnConnect /
// connConnect — plus the two wiring statements conn-flow.js installs — against
// stubs, and drives the picker's state functions (hidePickerBody / showPickerBody /
// setFsConnecting / setFsConnectError / resetConnChrome / setFsListing) to see when that
// button is on the bar, so neither end of the rule can be dropped on its own: what the
// list may offer, what a choice dials, what the folded bar's button can press, and when
// the bar offers it at all. The listing itself is driven for real too (the real loadDir
// against a deferred apiFetch), because the interesting moment is the one BETWEEN the
// ask and the answer.
//
// Run: node tests/fs-picker-test.js

const fs = require("fs");
const path = require("path");
const { check, summary, slicer, uiSource, uiModules, runnableSnippet, stateStub } = require("./harness.js");

async function main() {
  const APP = uiSource(); // the renderer, every module in page load order
  const { fnBody } = slicer(APP);
  const HTML = fs.readFileSync(path.join(__dirname, "..", "ui", "index.html"), "utf8");
  const CSS = fs.readFileSync(path.join(__dirname, "..", "ui", "style.css"), "utf8");
  const CONN_STORE = uiModules().find((m) => m.file === "conn-store.ts").code;
  const CONN_FLOW = uiModules().find((m) => m.file === "conn-flow.ts").code;

  // ---- stub environment (the picker's own nodes, and nothing else) ----
  // Two storages, because the app uses two: the saved hosts and the standing SSH
  // intent are one profile for every window (localStorage), while the URL of the
  // session this window is on names THIS window alone (sessionStorage — see the
  // renderConnSelector comment). The stub keeps them apart so a mix-up is visible
  // here rather than in the second window of a real app.
  const store = new Map();
  // the shared state leaf (ui/src/renderer/state.ts), at its declared defaults:
  // the listing token and the session address are fields of it
  global.state = stateStub();
  global.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  const session = new Map();
  global.sessionStorage = {
    getItem: (k) => (session.has(k) ? session.get(k) : null),
    setItem: (k, v) => session.set(k, String(v)),
    removeItem: (k) => session.delete(k),
  };

  // the picker's <select>: options in, a value in, a disabled flag out, and the
  // change listener the page installs on it
  const connSelect = {
    opts: [],
    value: "",
    disabled: false,
    listeners: [],
    set innerHTML(_v) {
      this.opts.length = 0;
      this.value = "";
    },
    appendChild(o) {
      this.opts.push(o);
    },
    addEventListener(ev, fn) {
      if (ev === "change") this.listeners.push(fn);
    },
    textOf(v) {
      const o = this.opts.find((x) => x.value === v);
      return o ? o.textContent : null;
    },
    fire() {
      for (const fn of this.listeners) fn();
    },
  };
  const connStatus = { textContent: "" };
  // the nodes the bar/body states touch: a classList (the fold, the connect chrome,
  // and the button's own on/off) plus the progress fill the bar animates
  const cls = () => {
    const set = new Set();
    return {
      add: (c) => set.add(c),
      remove: (c) => set.delete(c),
      contains: (c) => set.has(c),
      toggle: (c, on) => (on ? set.add(c) : set.delete(c)),
    };
  };
  const fill = { style: {}, classList: { add() {}, remove() {}, contains: () => false } };
  const node = (extra) => Object.assign({ classList: cls(), querySelector: () => fill }, extra);
  const connectBtn = node({
    disabled: false,
    clicks: [],
    addEventListener(ev, fn) {
      if (ev === "click") this.clicks.push(fn);
    },
    click() {
      for (const fn of this.clicks) fn();
    },
  });
  const newConnectBtn = { disabled: false };
  const fsBody = node({});
  const fsNew = node({});
  const connActions = node({});
  const connProgress = node({});
  const connNewProgress = node({});
  // the picker's other nodes: the list loadDir draws into, and the chrome openFsBrowser
  // sets up. The list is a real (tiny) list so a listing can land in it.
  const fsList = node({
    children: [],
    appendChild(c) {
      this.children.push(c);
    },
  });
  const fsPathInput = node({ value: "" });
  const fsTitle = node({ textContent: "" });
  const fsCreate = node({});
  const fsNameInput = node({ value: "" });
  const fsFilenameInput = node({ value: "", focus() {} });
  const fsUp = node({});
  const fsMkdirBtn = node({});
  const fsModal = node({});
  global.connSelect = connSelect; // the eval'd bodies read the page's global scope
  global.connStatus = connStatus;
  global.$ = (sel) =>
    ({
      "#conn-select": connSelect,
      "#conn-connect": connectBtn,
      "#conn-new-connect": newConnectBtn,
      "#fs-body": fsBody,
      "#fs-new": fsNew,
      "#fs-list": fsList,
      "#fs-path-input": fsPathInput,
      "#fs-title": fsTitle,
      "#fs-create": fsCreate,
      "#fs-name-input": fsNameInput,
      "#fs-filename-input": fsFilenameInput,
      "#fs-up": fsUp,
      "#fs-mkdir-btn": fsMkdirBtn,
      "#fs-modal": fsModal,
      "#conn-actions": connActions,
      "#conn-progress": connProgress,
      "#conn-new-progress": connNewProgress,
    })[sel];
  global.document = { createElement: () => ({}) };
  global.state.apiBase = null;
  global.IS_ANDROID = true;
  global.connOnValue = "";
  global.connBusy = false;
  // conn-store.ts names the storage key ONCE, in a module-level const
  // (`export const CONNS_KEY`), and fnBody() slices the function alone. The
  // declaration has to reach this scope too, or the real bodies below are
  // evaluated without it — read from the module, as `var`, so the indirect eval
  // leaves it where they can see it (the corrupt-record runner pins the same
  // declaration, and the value it carries).
  const connsKey = CONN_STORE.match(/^export const CONNS_KEY = .*$/m);
  if (!connsKey) throw new Error("conn-store.ts no longer declares CONNS_KEY");
  (0, eval)(connsKey[0].replace(/^export const /, "var "));

  // indirect eval in the global scope: the REAL bodies, as the page loads them
  for (const name of [
    "sshConns",
    "connLabel",
    "connTarget",
    "renderConnSelector",
    "updateConnConnect",
    "setConnBusy",
  ]) {
    (0, eval)(fnBody(name));
  }

  const done = [];
  // whether the next dial this runner makes answers like a host that is there (a
  // move that lands) or one that is not (a move that fails, and must leave nothing
  // of itself behind — section 3c)
  let dialOk = true;
  // the tunnel's own answer: which host the hop is for, as the shell reports it
  // (tunnelStatus().target). Null = no hop, which is the common case here: only
  // the guard's own section (11) puts one up.
  let tunnelTarget = null;
  global.window = {
    clutchTunnel: {
      disconnect: async () => done.push("disconnect"),
      status: async () => ({
        active: Boolean(tunnelTarget),
        url: tunnelTarget ? "http://127.0.0.1:41000" : "",
        target: tunnelTarget,
      }),
    },
  };
  global.handleSshConnect = async (host, user, port, statusEl) => {
    done.push(`dial:"${host}" "${user}" "${port}"`);
    // the failed attempt's verdict is written where the flow writes it: on the door
    // that made it (setFsConnectError), so connSwitch has one to put back
    if (!dialOk && statusEl) statusEl.textContent = "connection failed: went nowhere";
    return dialOk;
  };
  global.switchBackendResolved = async () => {
    done.push("switchBackendResolved");
    return true;
  };
  global.resetBackendLocal = async () => done.push("resetBackendLocal");
  global.refreshPicker = () => done.push("refreshPicker");
  // the hop mirror's reader (slots.ts): dropTunnel asks it, after the shell has
  // answered, what hops are up — the cached-view decision (hopUpFor) reads that
  // mirror, and a machine just dropped would still be "up" in it otherwise. Stubbed
  // as a recorder so the sequence below proves the order.
  global.refreshHopMirror = async () => done.push("refreshHopMirror");
  // the failed move's clean-up (js/backend-lifecycle.js): the base names a session
  // whose forward died with the hop it left, so the stub does the one thing the
  // real one does that the picker reads back — it lets go of the base
  global.dropStaleBackend = () => {
    done.push("dropStaleBackend");
    global.state.apiBase = null;
  };
  // the door also spends the exit's note (js/conn-lost.js connLostExitClear) before
  // it validates: that note belongs to its own runner, and this one only needs the
  // call to exist and to stay out of the sequence it is counting
  global.connLostExitClear = () => {};
  // the picker's own teardown (conn-flow.ts dropTunnel): the shell's Disconnect is
  // caller-managed and announces nothing, so the flow re-reads the hop mirror right
  // after it. Its body comes with the two doors that call it, and the reader it waits
  // for (slots.ts refreshHopMirror) is stubbed below — what the stub records is the
  // proof that the re-read happens AFTER the shell's answer and not before it.
  (0, eval)(fnBody("dropTunnel"));
  // the tunnel's own answer, and the two bodies that read it: the door below asks
  // the hop which host it is for before it believes the ✓ (section 11)
  (0, eval)(fnBody("hopLandedFor"));
  (0, eval)(fnBody("sshTargetOf"));
  (0, eval)(fnBody("connConnect"));
  // the move itself (connSwitch in js/conn-flow.js): the one door both host-naming
  // paths go through, so what it leaves behind on a failure is what this runner has
  // to see
  (0, eval)(fnBody("connSwitch"));

  // the REAL wiring from conn-flow.js: the list's change listener and the folded
  // bar's click listener, exactly as the page installs them
  const wireAt = CONN_FLOW.indexOf('connSelect.addEventListener("change"');
  const doorAt = CONN_FLOW.indexOf('$("#conn-connect").addEventListener("click"');
  (0, eval)(CONN_FLOW.slice(wireAt, CONN_FLOW.indexOf("));", doorAt) + 3));
  check(connSelect.listeners.length === 1,
    `the list carries exactly one change listener (got ${connSelect.listeners.length})`);
  check(connectBtn.clicks.length === 1,
    `and the folded bar's Connect exactly one click listener (got ${connectBtn.clicks.length})`);

  const flush = () => new Promise((r) => setTimeout(r, 0));
  const seed = (hosts, extra) => {
    store.clear();
    session.clear();
    if (hosts) store.set("clutch_ssh_connections", JSON.stringify(hosts));
    // saved hosts and the standing intent are the PAGE's records (localStorage);
    // the session URL is not a record at all — it is `state.apiBase`, which the
    // sections that need one set directly (backend-lifecycle.ts switchBackend)
    for (const [k, v] of Object.entries(extra || {})) store.set(k, v);
    connSelect.opts.length = 0;
    connSelect.value = "";
    connSelect.disabled = false;
    connectBtn.disabled = false;
    newConnectBtn.disabled = false;
    global.connOnValue = "";
    global.connBusy = false;
    global.fsListing = false;
    // what the host answered about the machine of the session being browsed
    // (conn-store.ts `browsedOn`, written in the app by refreshBrowsedMachine). No
    // answer here: a section that wants a ✓ seeds it, because the record the picker
    // used to read (clutch_ssh_connected) is no longer what draws it.
    global.browsedOn = null;
    tunnelTarget = null;
    dialOk = true;
    done.length = 0;
  };
  const HOSTS = [
    { host: "new.example.com", user: "me", port: "22" }, // most recent first
    { host: "old.example.com", user: "me", port: "2222" },
  ];
  // what a device that was on a host remembers across a restart: the standing
  // intent (no session yet — that is what clutches API_BASE)
  const INTENT = {
    clutch_ssh_connected: "1",
    clutch_ssh_host: "new.example.com",
    clutch_ssh_user: "me",
    clutch_ssh_port: "22",
  };

  // ---- 1) an empty list is DISABLED, and carries no placeholder entry ----
  seed(null, {});
  renderConnSelector();
  check(connSelect.opts.length === 0,
    `no saved host = no options at all (got ${connSelect.opts.length})`);
  check(connSelect.disabled === true,
    "a phone picker with nothing to pick from is disabled, not padded with a fake backend");
  check(connectBtn.disabled === true,
    "and Connect cannot press what the list cannot offer");
  check(connStatus.textContent === "Not connected — no backend",
    "the picker says what it is (nothing) instead of claiming a host");

  // ---- 2) the welcome page opens ON the first host, and dials nothing ----
  seed(HOSTS, {});
  renderConnSelector();
  check(connSelect.opts.length === 2,
    `the saved hosts are all listed, and nothing else (got ${connSelect.opts.length} entries)`);
  check(connSelect.opts.every((o) => /^ssh:me@/.test(o.value)),
    "one entry per saved host, no Local entry on the phone, and no placeholder entry");
  check(connSelect.value === "ssh:me@new.example.com:22",
    `the list opens on its first entry (most recent first) instead of coming up blank (got ${JSON.stringify(connSelect.value)})`);
  check(!connSelect.opts.some((o) => o.mark),
    "and no host is shown as one this window is on: nothing is connected");
  check(connSelect.disabled === false, "with hosts to pick from, the list is live");
  check(connectBtn.disabled === false && connTarget() === "ssh:me@new.example.com:22",
    `Connect is armed on the host the list landed on: it is the user's press that dials it (got ${JSON.stringify(connTarget())})`);
  check(done.length === 0 && store.get("clutch_ssh_connected") === undefined,
    "while landing there connects to nothing (nothing dialled, nothing moved)");

  // ---- 3) choosing a host in the list IS the connection ----
  global.state.apiBase = "http://127.0.0.1:31001";
  seed(HOSTS, INTENT);
  // ...and the host says the session it is browsing runs on the saved host
  global.browsedOn = { base: "http://127.0.0.1:31001", machine: { host: "new.example.com", user: "me", port: "22" } };
  renderConnSelector();
  check(connSelect.value === "ssh:me@new.example.com:22",
    `a live session shows the host this window is on (got ${JSON.stringify(connSelect.value)})`);
  check(connSelect.opts.find((o) => o.value === "ssh:me@new.example.com:22").mark === "✓",
    "and it is the one marked with the ✓");
  check(connectBtn.disabled === true,
    "Connect is not armed on where the window already is: there is nowhere to move to");
  connSelect.value = "ssh:me@old.example.com:2222"; // the user picks another host...
  connSelect.fire(); // ...and that choice is the dial, with no second press
  await flush();
  check(/dial:"old\.example\.com" "me" "2222"/.test(done.join("|")),
    `choosing a host connects to it, in one act (got ${done.join(",")})`);
  check(!/refreshPicker|switchBackendResolved/.test(done.join("|")),
    "and does nothing else itself: the connect path owns what follows it");
  check(done[0] === "disconnect",
    `leaving one remote for another drops the tunnel first (got ${done.join(",")})`);
  check(done[1] === "refreshHopMirror" && done[2] === 'dial:"old.example.com" "me" "2222"',
    `and the hop mirror is re-read after that drop, before the new host is dialled — the shell's teardown announces nothing, so the record of what is up has to be asked again (got ${done.join(",")})`);
  check(!store.has("clutch_ssh_connected"),
    "the standing intent goes before the drop, so the move is not announced as a loss");
  global.state.apiBase = null;

  // ---- 3c) a move that FAILS leaves no claim behind, and the host it left stays a
  // choice ----
  // The report: this window is on A, the user adds a new host B in the popup, B
  // cannot be reached — and the picker went on saying B was connected, over A's file
  // system (the tunnel had been reused, so the connect "succeeded" for B). And once
  // the lie was there, selecting A again did nothing: A still carried the ✓, and
  // connOnValue said this window was already there (connConnect's first guard), so
  // the previous host could not be dialled at all. Both halves are one rule: a move
  // spends what it leaves (connSwitch) and, when it fails, leaves NOTHING of itself
  // — no intent, no base, no ✓, and the host it left is a choice again.
  global.state.apiBase = "http://127.0.0.1:31001";
  seed(HOSTS, INTENT);
  global.browsedOn = { base: "http://127.0.0.1:31001", machine: { host: "new.example.com", user: "me", port: "22" } };
  renderConnSelector();
  check(connOnValue === "ssh:me@new.example.com:22" && connSelect.value === connOnValue,
    `the window is on new.example.com before the move (got ${JSON.stringify(connOnValue)})`);
  dialOk = false; // the new host is not reachable — the report's failed move
  const moveStatus = { id: "conn-new-status", textContent: "" };
  const moved = await connSwitch("gone.example.com", "me", "22", moveStatus, "popup");
  check(moved === false, `a move to a host that is not there reports the failure (got ${JSON.stringify(moved)})`);
  check(done.join(",") ===
    'disconnect,refreshHopMirror,dial:"gone.example.com" "me" "22",' +
      "disconnect,refreshHopMirror,dropStaleBackend,refreshPicker",
    `the move drops the old hop first, re-reads what is up, dials the new host, and then cleans up after itself (got ${done.join(",")})`);
  check(!store.has("clutch_ssh_connected"),
    "the standing intent is spent by the move and not put back: this window is on nothing");
  check(global.state.apiBase === null,
    "and the base that named the old host's session is dropped with the hop it rode");
  // what refreshPicker does next (a fold, the chrome, and the store redrawn): the
  // redraw is the half this runner can read
  renderConnSelector();
  check(!connSelect.opts.some((o) => o.mark),
    "no host carries a ✓ after the failed move: nothing is connected");
  check(connOnValue === "" && connTarget() === "ssh:me@new.example.com:22",
    `and the host it left is a CHOICE again, not the place this window "already is" (got connOnValue=${JSON.stringify(connOnValue)}, target=${JSON.stringify(connTarget())})`);
  dialOk = true;
  done.length = 0;
  connSelect.fire(); // the user goes back to the host they were on...
  await flush();
  check(/dial:"new\.example\.com" "me" "22"/.test(done.join("|")),
    `...and it is dialled: the previous host can be reached again (got ${done.join(",")})`);

  // the bar's door: the same clean-up, but the bar's own verdict is the bar's (its
  // error stays on the line, with Retry/Cancel under it) — what connSwitch redraws
  // is the store's half, under that verdict
  global.state.apiBase = "http://127.0.0.1:31001";
  seed(HOSTS, INTENT);
  renderConnSelector();
  const realRender = renderConnSelector;
  let renders = 0;
  global.renderConnSelector = () => {
    renders++;
    realRender();
  };
  dialOk = false;
  const barMoved = await connSwitch("gone.example.com", "me", "22", connStatus, "bar");
  global.renderConnSelector = realRender;
  check(barMoved === false && !/refreshPicker/.test(done.join(",")),
    `a failed move from the list reports nothing to the popup's door (got ${done.join(",")})`);
  check(renders === 1, `it redraws the picker under the verdict, once (got ${renders})`);
  check(connStatus.textContent === "connection failed: went nowhere",
    `and the attempt's verdict is still the bar's line (got ${JSON.stringify(connStatus.textContent)})`);
  check(!connSelect.opts.some((o) => o.mark) && connOnValue === "",
    "with no ✓ and nothing this window is on: the bar offers the host it left as the next move");
  global.state.apiBase = null;

  // ---- 3d) the ✓ names the machine the BODY is listing, not the last connect ----
  // The report: the bar read `root@region-46…:31943` and the list under it was THIS
  // machine's directories (「牛头不对马嘴」). One named hop per TAB (slots.ts) is what
  // makes it reachable: the window is on a local tab's session while the standing SSH
  // record still names the remote, and the ✓ — and connOnValue with it — was read off
  // that record. So the picker draws the host's word about the session it browses:
  // this machine means no saved host is ticked, and the remembered host is a choice.
  global.state.apiBase = "http://127.0.0.1:31001";
  seed(HOSTS, INTENT); // the record still says new.example.com is connected
  global.browsedOn = { base: "http://127.0.0.1:31001", machine: null }; // ...the host says: this machine
  renderConnSelector();
  check(!connSelect.opts.some((o) => o.mark),
    "a session on THIS machine ticks no saved host, whatever the standing record says");
  check(connStatus.textContent === "Using http://127.0.0.1:31001",
    `and the line says which session is in use, not that a host is connected (got ${JSON.stringify(connStatus.textContent)})`);
  check(connOnValue === "" && connTarget() === "ssh:me@new.example.com:22",
    `the remembered host is a choice again, so it can be dialled (got connOnValue=${JSON.stringify(connOnValue)}, target=${JSON.stringify(connTarget())})`);
  done.length = 0;
  connSelect.fire();
  await flush();
  check(/dial:"new\.example\.com" "me" "22"/.test(done.join("|")),
    `and choosing it dials it — the host the bar used to refuse as "already here" (got ${done.join(",")})`);

  // an answer about ANOTHER session says nothing about what is browsed now
  global.state.apiBase = "http://127.0.0.1:31001";
  seed(HOSTS, INTENT);
  global.browsedOn = { base: "http://127.0.0.1:31002", machine: { host: "new.example.com", user: "me", port: "22" } };
  renderConnSelector();
  check(!connSelect.opts.some((o) => o.mark) && connOnValue === "",
    "an answer about a session the window is no longer on draws no ✓");

  // a machine the saved list does not hold is still named — by the host's word about
  // the session, never by the record of where this profile last connected
  global.state.apiBase = "http://127.0.0.1:31001";
  seed(HOSTS, INTENT);
  global.browsedOn = { base: "http://127.0.0.1:31001", machine: { host: "10.221.31.227", user: "qianli", port: "22" } };
  renderConnSelector();
  const synth = connSelect.opts.find((o) => o.value === "ssh:__connected__");
  check(synth && synth.mark === "✓" && synth.textContent === "qianli@10.221.31.227:22",
    `a machine the list does not hold is the machine the bar names (got ${synth ? JSON.stringify(synth.textContent) : "no entry"})`);
  check(connOnValue === "ssh:__connected__" && connectBtn.disabled === true,
    "and there is nowhere to move to: the window is already there");
  global.state.apiBase = null;

  // ---- 3b) a session URL in the SHARED storage is not this window's session ----
  // one profile, several windows: the URL of the session one window is on used to sit
  // in localStorage, so the next window read it as its own and the picker claimed
  // "Connected: <the other window's URL>" over a session it never had (⑤). The URL
  // is not stored anywhere now — the base on screen is the record — so a global copy is
  // inert data here, and nothing even migrates it into a per-window key.
  global.state.apiBase = "http://127.0.0.1:31001";
  seed(HOSTS, INTENT);
  store.set("clutch_api_url", "http://127.0.0.1:31001"); // what an older build wrote
  renderConnSelector();
  check(connStatus.textContent !== "Connected: http://127.0.0.1:31001",
    `a URL another window remembered in the shared storage does not make this one connected (got ${JSON.stringify(connStatus.textContent)})`);
  check(!connSelect.opts.some((o) => o.mark),
    "and no host is ticked as one this window is on");
  check(connSelect.value === "ssh:me@new.example.com:22",
    `the list still opens on the host it was last on, as a choice and nothing more (got ${JSON.stringify(connSelect.value)})`);
  check(session.get("clutch_api_url") === undefined,
    "with the shared copy left where it was: nothing here adopts it, or copies it to this window");
  global.state.apiBase = null;

  // ---- 4) a list with nothing in it offers nothing to choose, and nothing to dial ----
  seed(null, INTENT);
  renderConnSelector();
  check(connSelect.opts.length === 0 && connSelect.disabled === true,
    "a phone whose saved hosts are gone has an empty, disabled picker");
  check(connSelect.value === "",
    `and no entry stands in for a host: nothing is chosen (got ${JSON.stringify(connSelect.value)})`);
  connSelect.fire(); // a change on a list with nothing in it (it cannot happen by hand)
  await flush();
  check(done.length === 0, `and a change with nothing chosen dials nothing (got ${done.join(",")})`);
  check(connTarget() === "" && connectBtn.disabled === true,
    `Connect is off with it: a remembered host the list no longer holds is not a target (got ${JSON.stringify(connTarget())})`);

  // ---- 5) the phone's welcome page opens ON the host this device was last on ----
  seed(HOSTS, INTENT);
  renderConnSelector();
  check(connSelect.value === "ssh:me@new.example.com:22",
    `a device that was last on a host opens on it: the list's first entry is that host (got ${JSON.stringify(connSelect.value)})`);
  check(!connSelect.opts.some((o) => o.mark),
    "the standing intent is not shown as a session this window has: no ✓ before a connect");
  check(connectBtn.disabled === false && connTarget() === "ssh:me@new.example.com:22",
    `…which is what the folded bar's Connect is for: it spends that entry (got ${JSON.stringify(connTarget())})`);
  await connectBtn.click();
  await flush();
  check(/dial:"new\.example\.com" "me" "22"/.test(done.join("|")),
    `pressing it dials that host (got ${done.join(",")})`);
  check(!store.has("clutch_ssh_connected"),
    "with the intent cleared before the dial, so the move is not announced as a loss");

  // ---- 6) the desktop keeps its own session as the thing Connect may adopt ----
  global.IS_ANDROID = false;
  seed(HOSTS, {});
  renderConnSelector();
  check(connSelect.opts[0] && connSelect.opts[0].value === "local" && connSelect.value === "local",
    "the desktop lists (and preselects) this machine's own session");
  check(connectBtn.disabled === false,
    "with no session yet, Connect is the press that asks the host for one");
  await connectBtn.click();
  await flush();
  check(done.join(",") === "switchBackendResolved,refreshPicker",
    `Connect on Local adopts this machine's own session (got ${done.join(",")})`);
  check(!store.has("clutch_ssh_connected"), "without inventing a standing SSH intent");
  global.state.apiBase = "http://127.0.0.1:31002";
  renderConnSelector();
  check(connectBtn.disabled === true,
    "once the window is on it, there is nowhere left to connect to");
  done.length = 0;
  await connectBtn.click();
  await flush();
  check(done.length === 0, `and the press does nothing at all (got ${done.join(",")})`);
  global.IS_ANDROID = true;
  global.state.apiBase = null;

  // ---- 7) a connect in flight cannot be taken twice ----
  seed(HOSTS, INTENT);
  renderConnSelector();
  check(connectBtn.disabled === false, "the folded bar's Connect is armed before the attempt");
  setConnBusy(true);
  check(connectBtn.disabled === true,
    "an attempt in flight disables it: a second connect cannot be started");
  check(newConnectBtn.disabled === true,
    "and the new-connection popup's Connect says the same thing");
  setConnBusy(false);
  check(connectBtn.disabled === false && newConnectBtn.disabled === false,
    "when the attempt is over both are back");
  const popupBody = fnBody("handleSshConnect");
  check(/const mine = takeConnDoor\(/.test(popupBody) &&
    popupBody.indexOf("freeConnDoor(mine)") > popupBody.indexOf("finally {"),
    "the one place that runs an attempt is what flags it, and gives the door back either way " +
    "(the busy flag IS the door: conn-flow.ts holds it, with a clock)");
  check(/setConnBusy\(true\);/.test(fnBody("takeConnDoor")) &&
    /setConnBusy\(false\);/.test(fnBody("freeConnDoor")),
    "…and the flag is set and cleared in exactly those two places");

  // ---- 7b) the standing intent follows the CLAIM, not the hop ----
  // `clutch_ssh_connected` was written as soon as the tunnel came up, before the
  // window had a session on that host. A hop can come up while the claim behind it
  // does not (the far side fails to bootstrap), and the flag then named a host the
  // window was NOT on — the reported 「牛头不对马嘴」 reached by another road: the
  // picker drew that host's ✓ over the listing the window still had. No session, no
  // intent: the flag is written only once the claim resolved, and taken back when
  // it did not.
  const dial = fnBody("handleSshConnect");
  check(dial.indexOf("upsertConn(") < dial.indexOf("switchBackendResolved("),
    "the host joins the list when the dial lands — before the claim, which is the attempt's next step");
  check(
    /const (\w+) = await switchBackendResolved\(\);\s*if \(\1\) \{\s*localStorage\.setItem\("clutch_ssh_connected", "1"\);/.test(
      dial
    ),
    "the standing intent is written after the claim resolved, and only when it did"
  );
  check((dial.match(/"clutch_ssh_connected"/g) || []).length === 2,
    "…and nowhere else in the attempt: there is no write of it before the ask");
  // 7c) A hop is not a session. `res.ok` says the ssh hop came up; whether this
  // window got a session behind it is the CLAIM's answer, and a claim can come back
  // with none. That used to be reported as a successful connect — no session, no
  // error, `return true` — so the picker folded onto a window with no backend and
  // the user was back at the welcome bar with no verdict and no reason. The next
  // attempt then did the very same thing (the field report: one failed connection,
  // and afterwards every connect fails until the app is restarted). The no-session
  // arm now takes the intent back, asks the host why, and says so.
  const cleared = dial.indexOf('localStorage.removeItem("clutch_ssh_connected")');
  const failedEnd = dial.indexOf("} else {");
  const noClaim = cleared > 0 && failedEnd > cleared ? dial.slice(cleared, failedEnd) : "";
  check(noClaim !== "",
    "the claim's no-session arm is in the attempt at all, between the intent and the dial's own refusal");
  check(/renderConnSelector\(\)\s*;/.test(noClaim) && noClaim.indexOf("renderConnSelector()") < noClaim.indexOf("setFsConnectError("),
    "the bar is redrawn before the verdict: the redraw writes the bar's line from the base it finds and would replace the reason");
  check(/= await slotRefusal\(\)/.test(noClaim),
    "and asks the host which reason it gave instead of guessing one");
  check(/connection failed: the tunnel is up but no session was started on \$\{host\}/.test(noClaim),
    "the verdict names what happened: the tunnel came up, the session did not");
  check(/\breturn false;/.test(noClaim) && !/\breturn true;/.test(noClaim),
    "and the attempt reports itself as failed, so connSwitch may drop a hop that carries no session");

  // ---- 8) the folded bar's door: the welcome state, never the fold alone ----
  // The state functions are driven for real, against the bar's own nodes seeded as
  // the markup has them.
  global.state.fsListToken = 0;
  global.fsListing = false; // the wait for a listing (a `let` in conn-flow.js, so seeded here)
  global.connBarVerdict = false; // ...and so is the bar's verdict (D3)
  global.fsMode = "open";
  for (const name of [
    "syncConnConnect",
    "showBarVerdict",
    "setFsListing",
    "hidePickerBody",
    "showPickerBody",
    "resetConnChrome",
    "connBarWaiting",
    "setFsConnecting",
    "setFsConnectError",
  ]) {
    (0, eval)(fnBody(name));
  }
  connActions.classList.add("hidden"); // the markup's starting point: no verdict yet
  connProgress.classList.add("hidden");
  connNewProgress.classList.add("hidden");
  connectBtn.classList.add("hidden");
  const doorOn = () => !connectBtn.classList.contains("hidden");

  check(!fsBody.classList.contains("collapsed") && !doorOn(),
    "the body is up with the button off: nothing has said the bar is the picker");
  hidePickerBody(); // openFsBrowser(): nothing is browsed before a backend answers
  check(fsBody.classList.contains("collapsed") && doorOn(),
    "the folded bar is the picker while nothing is browsed, and its Connect is the door");
  showPickerBody(); // loadDir(): a listing is in hand
  check(!fsBody.classList.contains("collapsed") && !doorOn(),
    "a listing up takes it away again: the list is the door");

  setConnBusy(true);
  setFsConnecting("new.example.com", connStatus, "bar");
  check(fsBody.classList.contains("collapsed") && !doorOn(),
    "a connect folds the body but must NOT bring the button back (the reported extra Connect)");
  check(/^Connecting to new\.example\.com/.test(connStatus.textContent) &&
    !connProgress.classList.contains("hidden"),
    "the attempt speaks through the bar's own status line and progress bar instead");
  check(connActions.classList.contains("hidden"),
    "with Retry/Cancel still out of the way while it runs");

  setFsConnectError("connection failed: nope", connStatus, "bar");
  setConnBusy(false); // handleSshConnect's finally
  check(fsBody.classList.contains("collapsed") && !doorOn(),
    "and a failure does not bring it back either: Retry is that same press");
  check(!connActions.classList.contains("hidden") && connProgress.classList.contains("hidden"),
    "the failure's own doors (Retry/Cancel) own the bar");

  resetConnChrome(); // #conn-cancel -> refreshPicker(): the attempt is over
  check(doorOn(), "cancelling clears the attempt's chrome and the folded bar's door is back");
  showPickerBody();
  check(!doorOn(), "with a listing up it leaves again");
  hidePickerBody(); // loadDir() with no backend, or one that does not answer
  check(doorOn(),
    "an unreachable backend folds the body with no attempt and nothing to pick from the list, and Connect is the door again");

  // ---- 8b) the popup door: an attempt it starts is the popup's own ----
  // The new-connection popup is a modal with its own status line, its own progress bar
  // and its own Connect, so the bar underneath is not the actor in an attempt the popup
  // started. Without that, a failure left Retry/Cancel on the folded bar behind the
  // modal, pointing at the popup's status element — and closing the popup then landed
  // on a bar with no door.
  const popupStatus = { textContent: "" };
  showPickerBody(); // the picker is browsing, so the bar's door is off
  connStatus.textContent = "the bar's own line";
  check(!doorOn() && connActions.classList.contains("hidden"),
    "nothing is in flight and no verdict is on the bar before the popup opens");
  setConnBusy(true);
  setFsConnecting("new.example.com", popupStatus, "popup");
  check(!fsBody.classList.contains("collapsed"),
    "a connect from the popup does not fold the body: nothing under the modal is browsed, and the listing in hand is this backend's own");
  check(!connNewProgress.classList.contains("hidden") && connProgress.classList.contains("hidden"),
    "the popup's own bar is the one the attempt animates");
  check(connActions.classList.contains("hidden") && !doorOn(),
    "and it takes no chrome from the bar underneath: no Retry/Cancel behind the modal, and no folded Connect for a popup it did not start");
  check(popupStatus.textContent === "Connecting to new.example.com…",
    "the attempt speaks through the popup's own status line");
  setFsConnectError("connection failed: nope", popupStatus, "popup");
  check(popupStatus.textContent === "connection failed: nope" && connNewProgress.classList.contains("hidden"),
    "a popup failure lands in the popup's own status line, with the popup's own bar retired");
  check(connStatus.textContent === "the bar's own line" && connActions.classList.contains("hidden"),
    "and the bar underneath is untouched: its own status line, and no Retry/Cancel left behind the modal");
  setConnBusy(false); // handleSshConnect's finally
  syncConnConnect(); // ...which settles the bar's door again
  check(!fsBody.classList.contains("collapsed") && !doorOn(),
    "so closing the popup lands back on the listing it was opened from");

  hidePickerBody(); // the other starting point: the welcome bar, nothing browsed
  check(doorOn(), "the welcome bar's door is up before the popup opens");
  setConnBusy(true);
  setFsConnecting("new.example.com", popupStatus, "popup");
  check(!doorOn(), "a popup attempt stands it down while the attempt is in flight");
  setFsConnectError("connection failed: nope", popupStatus, "popup");
  setConnBusy(false);
  syncConnConnect(); // handleSshConnect's finally
  check(doorOn() && connActions.classList.contains("hidden"),
    "and a failure that stays in the popup leaves it standing: closing the popup lands on the welcome bar, not on a bar with no door");

  const popupConnBody = fnBody("setFsConnecting");
  check(popupConnBody.includes('if (door === "bar") {') &&
    popupConnBody.indexOf("hidePickerBody()") > popupConnBody.indexOf('if (door === "bar")'),
    "the source says it too: folding is the bar door's branch, a popup attempt folds nothing");
  check(popupConnBody.includes('door === "popup" ? $("#conn-new-progress")'),
    "and the progress bar it animates is its own door's");
  const popupErrBody = fnBody("setFsConnectError");
  check(popupErrBody.includes('if (door === "popup") {') &&
    popupErrBody.indexOf("return;") < popupErrBody.indexOf("showBarVerdict(true)"),
    "and a failure the popup owns returns before it can raise the bar's verdict (Retry/Cancel)");
  // Which surface an attempt belongs to is the CALLER's statement now: it used to be
  // `doorOf`, a lookup that read a status element's id and mapped it back to the
  // surface — so the DOM held the record of who was dialling, and the three entry
  // points below answered by carrying an id. Each of them names its door as a
  // literal where it dials, and everything downstream (setFsConnecting /
  // setFsConnectError / the progress bar) forwards that same word.
  check(APP.includes('await connSwitch(t.host, t.user, t.port, connStatus, "bar")'),
    "a host picked from the list says the bar is where its attempt is shown");
  check(APP.includes('await connSwitch(host, user, port, connNewStatus, "popup")'),
    "the popup's own Connect says the popup");
  check(APP.includes('setFsConnecting(host, null, "load")'),
    "and opening the picker on a saved host says it is the load's own step, not the reader's attempt");
  check(fnBody("handleSshConnect").includes('if (door === "bar") lastConn = {'),
    "the bar's Retry keeps the last attempt made from the bar: a popup attempt does not steal that press");
  check(fnBody("handleSshConnect").includes("freeConnDoor(mine);\n    syncConnConnect();"),
    "with the attempt's end, either door, the door comes back and then the bar's door is settled");

  // ---- 8d) the disconnect dialog's door: a reconnect reports to the dialog ----
  // The dialog (ui/src/renderer/conn-lost.ts) is the whole UI while it is up, and an attempt it
  // starts reports to its own line (#conn-lost-why) and owns its own chrome: the bar
  // and the Reconnect under it, both rendered from the attempt itself. The picker
  // underneath is neither its actor nor its chrome — Retry/Cancel there would be a
  // second door onto a second attempt behind a dialog that is still up, and the bar's
  // Retry re-uses the last attempt made FROM THE BAR (lastConn), which a reconnect is
  // not.
  const lostStatus = { textContent: "" };
  const foldedBefore = fsBody.classList.contains("collapsed");
  const doorBefore = doorOn();
  connActions.classList.add("hidden");
  connProgress.classList.add("hidden");
  setConnBusy(true);
  setFsConnecting("box.example", lostStatus, "lost");
  check(fsBody.classList.contains("collapsed") === foldedBefore && !doorOn(),
    "a reconnect folds nothing and stands the picker's own door down while it runs, like any attempt in flight");
  check(lostStatus.textContent === "",
    "and adds no second 'connecting to <host>' line: the dialog's own line says it, with the host on the line above");
  check(connProgress.classList.contains("hidden") && connNewProgress.classList.contains("hidden") &&
    connActions.classList.contains("hidden"),
    "the picker's chrome is left exactly as it was: no bar, no Retry/Cancel behind a dialog that is still up");
  setFsConnectError("connection failed: nope", lostStatus, "lost");
  setConnBusy(false);
  syncConnConnect();
  check(lostStatus.textContent === "connection failed: nope" &&
    connActions.classList.contains("hidden") && fsBody.classList.contains("collapsed") === foldedBefore &&
    doorOn() === doorBefore,
    "its failure lands in the dialog's own line, with the picker untouched and its door back where it was");

  const lostConnBody = fnBody("setFsConnecting");
  check(lostConnBody.includes('if (door === "lost") {') &&
    lostConnBody.indexOf("connBarWaiting(") > lostConnBody.indexOf('if (door === "lost") {'),
    "the source says it too: the dialog's door returns before it reaches any of the picker's chrome");
  const lostErrBody = fnBody("setFsConnectError");
  check(lostErrBody.includes('if (door === "lost") {') &&
    lostErrBody.indexOf("return;") < lostErrBody.indexOf("showBarVerdict(true)"),
    "and a verdict the dialog owns returns before it can offer the picker's Retry/Cancel");
  check(APP.includes('handleSshConnect(intent.host, intent.user, intent.port, connLostWhyEl, "lost")'),
    "the dialog is a door of its own, and says so at the line where it dials");
  check(fnBody("updateConnProgress").includes('$("#conn-lost-progress")'),
    "the stage the tunnel reports is painted into the dialog's bar like any other");
  check(APP.includes('connBarWaiting(door === "popup" ? $("#conn-new-progress")') &&
    APP.includes("connBarWaiting(connLostProgressEl)"),
    "and every door arms its bar through the one helper: a bar that never moves is nobody's to create");

  // The button is drawn in ONE place — the invariant that keeps the four reported bugs
  // from returning as a fifth: every write to its on/off class or to its disabled flag
  // lives in syncConnConnect (the render) or in updateConnConnect (the armed half that
  // render asks for). What the rule READS is asserted behaviourally, in 8 / 8b / 8c.
  const buttonWrites = APP.split("\n")
    .map((l) => l.trim())
    .filter((l) => /\$\("#conn-connect"\)\.(classList\.(?:add|remove|toggle)|disabled)/.test(l));
  check(buttonWrites.length === 2 &&
    buttonWrites.every((l) => fnBody("syncConnConnect").includes(l) || fnBody("updateConnConnect").includes(l)),
    `exactly two places write the folded bar's Connect: its render, and the armed half that render asks for (got ${buttonWrites.length})`);
  check(fnBody("syncConnConnect").includes("updateConnConnect();"),
    "so 'shown' and 'armed' are one render: the flow asks the store for the second half");
  const syncBody = fnBody("syncConnConnect");
  check(/\bfsListing\b/.test(syncBody) && /\bconnBusy\b/.test(syncBody) && /\bconnBarVerdict\b/.test(syncBody),
    "from the three facts that make a folded bar the welcome bar: no attempt, no listing outstanding, no verdict");
  check(!/classList\.contains/.test(syncBody) && /conn-actions"\)\.classList\.toggle\("hidden", !on\)/.test(fnBody("showBarVerdict")),
    "and all three of them are STATE: the verdict's element is painted where the verdict is set, never read back here");

  // ---- 8c) the wait for a listing: folded, but not the welcome bar ----
  // The reported ghost lives in the gap the fold alone cannot describe: a connect has
  // succeeded — its `finally` has cleared the attempt — while the listing that success
  // started has not answered yet. Folded with nothing in flight and nothing to pick,
  // the bar read as the welcome state, so the folded Connect came back for the whole
  // round-trip of that listing and left the moment it landed. So the wait is driven FOR
  // REAL here: the real loadDir, with its answer held until the assertions in between
  // have had their say. The door is sampled after every render — syncConnConnect is the
  // one place it is drawn — so a single frame of it being on cannot slip past.
  global.showHidden = false;
  global.fsPath = "";
  global.fsParent = null;
  global.fsRow = (label, kind) => ({ label, kind });
  // the leaves the inline create row and the caret policy live in (module state in
  // fs-browser.ts, seeded here the same way fsPath/fsParent are): the listing is
  // driven for real, so what it reads and writes has to exist in this scope
  global.fsMode = "open";
  global.fsEntries = [];
  global.fsRows = [];
  global.fsCreatedPath = "";
  global.fsFirstLoad = false; // focus policy off: no auto-focus in a headless run
  global.fsNewFolder = null;
  global.cancelNewFolder = () => {}; // the create row itself is exercised by hand
  global.openProject = () => {};
  global.closeModal = () => {};
  global.fsModal = fsModal;
  const listings = []; // the listing asks still unanswered, oldest first
  global.apiFetch = () => new Promise((resolve, reject) => listings.push({ resolve, reject }));
  (0, eval)(fnBody("loadDir"));
  (0, eval)(fnBody("closeFsBrowser"));
  const doorShots = []; // the door, sampled after every render while the gap below is open
  const realSync = global.syncConnConnect;
  global.syncConnConnect = () => {
    realSync();
    if (doorOn()) doorShots.push(connStatus.textContent);
  };
  const answer = (pending, path) =>
    pending.resolve({ path, parent: null, entries: [{ name: "proj", dir: true, path: path + "/proj" }] });

  global.state.apiBase = "http://127.0.0.1:31001"; // the session switchBackendResolved settled
  hidePickerBody(); // the welcome bar the attempt is made from
  check(doorOn(), "the welcome bar's door is up before the attempt");
  setConnBusy(true);
  setFsConnecting("new.example.com", connStatus, "bar"); // the connect: it folds and takes the bar
  const listing = loadDir(""); // refreshPicker()'s own ask, made on the way to the `finally`
  const pending = listings.shift();
  doorShots.length = 0; // from here on: the attempt ends, its listing has not answered
  setConnBusy(false);
  syncConnConnect(); // handleSshConnect's `finally`
  check(fsBody.classList.contains("collapsed") && !doorOn(),
    "the attempt is over and its listing has not answered: the fold is a WAIT here, not the welcome bar");
  await flush(); // nothing in flight, nothing drawn — the bar's own chance to come back
  check(doorShots.length === 0,
    `no frame of the folded Connect comes back while the listing is on its way (saw ${doorShots.length})`);
  answer(pending, "/home/me");
  await listing;
  check(!fsBody.classList.contains("collapsed") && !doorOn(),
    "and the listing landing is what ends the wait: the body unfolds into what it answered with");

  // a listing that comes back after the picker asked for another one is not the answer it
  // is waiting on: ending the wait with it would unfold the body over a directory the
  // picker has already left
  hidePickerBody();
  const first = loadDir("");
  const firstPending = listings.shift();
  const second = loadDir("some/dir"); // the user picked a directory: this ask supersedes the first
  const secondPending = listings.shift();
  answer(firstPending, "/stale");
  await first;
  check(fsBody.classList.contains("collapsed") && !doorOn(),
    "a superseded listing's late answer does not call the newer one's wait over");
  answer(secondPending, "/some/dir");
  await second;
  check(!fsBody.classList.contains("collapsed") && !doorOn(),
    "the ask the picker is actually waiting on is the one that unfolds the body");

  // the other way a wait ends: the listing itself fails, and there is nothing to browse
  hidePickerBody();
  localStorage.removeItem("clutch_fs_last_dir"); // no remembered directory to fall back to
  const failed = loadDir("");
  const failedPending = listings.shift();
  failedPending.reject(new Error("no backend"));
  await failed; // loadDir answers for its own failure; nothing throws out of the picker
  check(fsBody.classList.contains("collapsed") && doorOn(),
    "a listing that fails folds the body and hands the bar its door back: nothing browsed, nothing in flight");

  // A listing that never LANDED is not a base that answered "no" — it is a base that
  // is not there any more, while the far session usually is (a hop that came back, a
  // claim that landed after this page resolved its URL). Painting "cannot reach the
  // backend at <dead port>" then told the user their API was broken while the engine
  // was serving it. So: one ask of the host, and only a base that MOVED earns a retry.
  const realSbr = global.switchBackendResolved;
  let asked = 0;
  global.switchBackendResolved = async () => {
    asked += 1;
    global.state.apiBase = "http://127.0.0.1:31002"; // this window's session, as the host now has it
    return true;
  };
  hidePickerBody();
  connStatus.textContent = "";
  global.state.apiBase = "http://127.0.0.1:31001"; // the forward the page resolved, now dead
  const movedListing = loadDir("");
  listings.shift().reject(new Error("Failed to fetch")); // no .status: it never landed
  await flush(); // the ask, then the retry it earned
  const retryAsk = listings.shift();
  check(asked === 1 && !!retryAsk,
    "a listing that never landed asks the host for this window's session once, and retries against what it names");
  answer(retryAsk, "/home/me");
  await movedListing;
  check(!fsBody.classList.contains("collapsed") && !/Cannot reach backend/.test(connStatus.textContent),
    "and the retry's listing is the picker's truth: the body unfolds, no dead-base banner is painted");

  // The other half: a host that hands the SAME url back has nothing newer to offer,
  // and a second ask would be a poll. That is the one case the banner is honest about.
  global.switchBackendResolved = async () => {
    asked += 1;
    return true; // the same base: nothing moved
  };
  hidePickerBody();
  const stuckListing = loadDir("");
  listings.shift().reject(new Error("Failed to fetch"));
  await stuckListing;
  check(asked === 2 && listings.length === 0 && fsBody.classList.contains("collapsed") &&
    /Cannot reach backend at http:\/\/127\.0\.0\.1:31002/.test(connStatus.textContent),
  "a host that hands the same URL back is not a retry: the fold and the banner stay, once");
  global.switchBackendResolved = realSbr;

  // ---- 8d) the remembered directory is forgotten only when the host says the
  // PLACE is gone ----
  // A failed listing is not a verdict on the folder: the road times out, the port
  // is refused, the forward moved, one entry is unreadable. Dropping the position
  // for any of them sent the next open back to home, for good, and nothing could
  // say why. The one question that separates them is the address bar's own —
  // `/api/fs/stat`, where a path that is not there is DATA (`type: "none"`), never
  // a 404 — so the page asks it about the path the position names, and forgets the
  // position only on its verdict.
  const position = "/home/me/projects";
  global.switchBackendResolved = async () => false; // a base that did not move
  global.state.apiBase = "http://127.0.0.1:31002";
  hidePickerBody();
  connStatus.textContent = "";

  // (a) the folder is gone: the host's directory question is what says so
  localStorage.setItem("clutch_fs_last_dir", position);
  const goneListing = loadDir(position);
  listings.shift().reject(Object.assign(new Error("not a directory: " + position), { status: 200 }));
  await flush(); // the stat ask
  const statAsk = listings.shift();
  check(!!statAsk,
    "a listing the host ANSWERED sends the page to the directory question, not to a guess");
  statAsk.resolve({ path: position, type: "none", error: null });
  await flush(); // the verdict, then the home listing it earned
  const homeAsk = listings.shift();
  check(localStorage.getItem("clutch_fs_last_dir") === null,
    "a place the host says is not there is forgotten: the browsing position goes back to home");
  answer(homeAsk, "/home/me");
  await goneListing;

  // (b) the folder IS there and the listing failed for another reason: the answer
  // is "dir", so nothing is forgotten — the place was not what was wrong
  localStorage.setItem("clutch_fs_last_dir", position);
  connStatus.textContent = "";
  const keptListing = loadDir(position);
  listings.shift().reject(Object.assign(
    new Error("cannot list directory: [Errno 13] Permission denied"), { status: 200 }));
  await flush();
  const keepAsk = listings.shift();
  check(!!keepAsk, "and an answered failure is asked about the same way, before anything is dropped");
  keepAsk.resolve({ path: position, type: "dir", error: null });
  await keptListing;
  check(localStorage.getItem("clutch_fs_last_dir") === position,
    "an answered failure the directory question says is NOT the place being gone keeps the position");
  check(/could not list \/home\/me\/projects/.test(connStatus.textContent) &&
    !/Cannot reach backend/.test(connStatus.textContent),
    `and the bar says what happened instead of claiming an unreachable backend (got ${JSON.stringify(connStatus.textContent)})`);

  // (c) a request that never landed is not a question to put to the host: the road
  // is the failure, so no stat is asked and the position stays where it is
  localStorage.setItem("clutch_fs_last_dir", position);
  connStatus.textContent = "";
  const roadListing = loadDir(position);
  listings.shift().reject(new Error("Failed to fetch")); // no .status
  await roadListing;
  check(listings.length === 0,
    "a listing that never landed asks the directory question about nothing: the road failed, not the folder");
  check(localStorage.getItem("clutch_fs_last_dir") === position,
    "and a dead road does not cost the user their browsing position either");

  // and closing the picker ends the wait on its own: there is no body left to unfold
  hidePickerBody();
  const leftOpen = loadDir("");
  const openPending = listings.shift();
  check(!doorOn(), "an ask while folded keeps the bar a wait, not the welcome bar");
  closeFsBrowser();
  check(doorOn() && global.fsListing === false,
    "closing the picker ends the wait: the folded bar is the picker again, with no listing still wanted");
  answer(openPending, "/late");
  await leftOpen; // a closed modal draws nothing the user sees; settling it keeps the runner clean

  // the two facts the block above cannot see: where the wait is opened, and that it can
  // never be left open (a wait that outlived its listing would take the door away for good)
  const loadBody8c = fnBody("loadDir");
  check(loadBody8c.indexOf("setFsListing(true)") > loadBody8c.indexOf("loading…") &&
    loadBody8c.indexOf("setFsListing(true)") < loadBody8c.indexOf("await apiFetch"),
    "loadDir opens the wait where it asks, not where it draws: the wait covers the round-trip");
  check(/finally \{[\s\S]*?if \(token === state\.fsListToken\) setFsListing\(false\);/.test(loadBody8c),
    "and only the listing the picker is still waiting for may end it: a superseded one leaves it to whoever took over");
  check(/function hidePickerBody\(\) \{\s*state\.fsListToken\+\+;\s*setFsListing\(false\);/.test(fnBody("hidePickerBody")) &&
    /function closeFsBrowser\(\) \{\s*setFsListing\(false\);/.test(fnBody("closeFsBrowser")),
    "the fold retires the wait, and so does closing the picker: the door comes back either way");

  // ---- 8e) a project is what the HOST says it is ----
  // `.clc` is ONE rule and the host is where it lives (agent/browsing.py
  // stat_payload / _fs_list_local, ui/host/fs.js fsList / fsStat): both payloads
  // carry `project`, so the row that opens and the address bar's open read that
  // field and never spell the suffix a second time. The listing below is a host that
  // disagrees with every NAME — notes.txt IS a project, design.clc is NOT — which is
  // exactly what a page classifying by the suffix could not reproduce.
  const rows = []; // every row the listing drew, in order
  global.fsRow = (label, kind, onClick) => {
    const row = { label, kind, onClick: onClick || null };
    rows.push(row);
    return row;
  };
  const opened = []; // what a project row or the address bar asked to open
  global.openProject = (p) => opened.push(p);
  global.clearCreateOffer = () => {};
  global.fsMode = "open";
  global.fsPath = "/home/me";
  global.fsFirstLoad = false;
  global.fsEntries = [];
  global.fsRows = [];
  global.fsCreatedPath = "";
  global.fsNewFolder = null;
  rows.length = 0;
  fsList.children.length = 0;
  hidePickerBody();
  const browsed = loadDir("");
  listings.shift().resolve({
    path: "/home/me",
    parent: null,
    entries: [
      { name: "notes.txt", dir: false, path: "/home/me/notes.txt", project: true },
      { name: "design.clc", dir: false, path: "/home/me/design.clc", project: false },
      { name: "sub", dir: true, path: "/home/me/sub", project: false },
    ],
  });
  await browsed;
  const kinds = rows.map((r) => r.label + ":" + r.kind).join("|");
  check(kinds === "notes.txt:file clc|design.clc:file plain|sub:dir",
    `a row is a project, a plain file, or a folder by the host's own word (got ${kinds})`);
  check(typeof rows[0].onClick === "function" && rows[1].onClick === null,
    "and only the file the host calls a project is a row that opens one: a plain file is a line of text");
  rows[0].onClick();
  check(opened.length === 1 && opened[0] === "/home/me/notes.txt",
    "the row opens the path the host named, not a path with .clc put on the end of it");

  // the address bar is the same question, and reads the same field: a relative name
  // resolves against the folder being browsed, and the answer is what opens
  (0, eval)(runnableSnippet(fnBody("resolvePathInput"))); // its `as HTMLInputElement` is a type, not code
  global.pendingCreate = "";
  global.lastStatInput = "";
  fsFilenameInput.value = "notes.txt";
  const opening = resolvePathInput();
  const openAsk = listings.shift();
  openAsk.resolve({ path: "/home/me/notes.txt", type: "file", project: true });
  await opening;
  check(opened.length === 2 && opened[1] === "/home/me/notes.txt",
    "the address bar opens what the host calls a project, even under a name that is not .clc");

  fsFilenameInput.value = "design.clc";
  const refusing = resolvePathInput();
  const refuseAsk = listings.shift();
  refuseAsk.resolve({ path: "/home/me/design.clc", type: "file", project: false });
  await refusing;
  const parentAsk = listings.shift();
  check(opened.length === 2 && !!parentAsk,
    "while a .clc the host does NOT call a project is not opened: the bar lands on the folder holding it");
  parentAsk.resolve({ path: "/home/me", parent: null, entries: [
    { name: "readme.md", dir: false, path: "/home/me/readme.md", project: false },
  ] });
  await flush();
  check(opened.length === 2,
    "and the folder's own listing opens nothing on the way: one file, one decision");

  // ---- 9) the source: what must NOT be there any more ----
  check(!/autoReconnectAndroid/.test(APP),
    "nothing dials a remembered host on its own any more (boot, picker and lifecycle alike)");
  check(!/waitBackend/.test(APP),
    "and the picker no longer polls for a backend: the listing follows the one announced");

  const loadBody = fnBody("loadDir");
  check(loadBody.includes("hidePickerBody()") && loadBody.includes("showPickerBody()"),
    "loadDir owns the body: it unfolds only with a listing in hand, and folds without one");
  check(!/connecting to backend|backend did not come up|Reset to local backend/.test(loadBody),
    "no connection chatter, no 'did not come up', and no second local-backend door in the list");
  check(!/fsRow\(\s*"Cannot reach backend/.test(loadBody),
    "the unreachable-backend message is not a directory row either");
  check(/connStatus\.textContent\s*=/.test(loadBody),
    "it goes on the conn bar, where the picker's own state belongs");
  check(/if \(!state\.apiBase\) \{[\s\S]*?hidePickerBody\(\);/.test(loadBody),
    "with no session the body is folded before anything is drawn in the list");
  check(/const token = \+\+state\.fsListToken;/.test(loadBody) && /if \(token !== state\.fsListToken\) return;/.test(loadBody),
    "and a listing that comes back late cannot unfold the body over a newer intent");
  check(/function hidePickerBody\(\) \{[\s\S]*?state\.fsListToken\+\+;/.test(fnBody("hidePickerBody")),
    "folding is what retires a listing still in flight");
  check(/openFsBrowser\(mode\) \{[\s\S]*?hidePickerBody\(\);/.test(fnBody("openFsBrowser")),
    "the picker opens folded: nothing is browsed before a backend answers");
  // A run in flight is not a reason to refuse: another project is another TAB, and
  // a tab claims its own session (project.ts), so nothing here has to make way for
  // it. What the run does change is the base reconcile below — switching this
  // window to its default-slot URL would move the base out from under the run.
  check(!/a run is active/.test(fnBody("openFsBrowser")) &&
    /const settled = busy\s*\?\s*Promise\.resolve\(null\)/.test(fnBody("openFsBrowser")),
    "and a run does not refuse it, only skip the base reconcile: the base streaming that run is alive");
  check(!/showPickerBody\(\)/.test(fnBody("refreshPicker")),
    "and no other path unfolds it: the picker resets its connect chrome and the listing decides");
  check(/resetConnChrome\(\)/.test(fnBody("showPickerBody")) &&
    /resetConnChrome\(\)/.test(fnBody("refreshPicker")) &&
    /\$\("#conn-progress"\)\.classList\.add\("hidden"\)/.test(fnBody("resetConnChrome")),
    "while the chrome of a finished attempt (progress, Retry/Cancel) is still cleared");

  // ---- 9) the pins: the list chooses and dials, the folded bar presses ----
  check(!/connSelect\.addEventListener/.test(CONN_STORE),
    "the store that draws the list registers no listener of its own: the dial lives in the flow");
  check(/connSelect\.addEventListener\("change", \(\) => \{[\s\S]*?connConnect\(connSelect\.value\);/.test(CONN_FLOW),
    "the list's change listener hands the choice straight to the door");
  check(/\$\("#conn-connect"\)\.addEventListener\("click", \(\) => connConnect\(connTarget\(\)\)\);/.test(CONN_FLOW),
    "and the folded bar's button presses the same door with the target it can dial");
  check(/async function connConnect\(v\) \{[\s\S]{0,2500}?if \(v === connOnValue\) \{[\s\S]{0,1200}?hopLandedFor\(t\.host, t\.user, t\.port, 0\)\)\) return;/.test(CONN_FLOW),
    "which validates: nowhere to dial is not a dial, and neither is the host the TUNNEL says this window is on " +
    "(the ✓ alone is not the fact — see section 11)");
  check(!/connBusy\s*=/.test(CONN_FLOW),
    "the in-flight flag has one owner (js/conn-store.js); the flow only asks it to change");
  check(/\$\("#conn-connect"\)\.disabled = connBusy \|\| !connTarget\(\);/.test(CONN_STORE) &&
    /\$\("#conn-new-connect"\)\.disabled = connBusy;/.test(CONN_STORE),
    "both Connect buttons are disabled by one function, from the same two facts");
  check(/connSelect\.disabled = IS_ANDROID && !hosts\.length;/.test(CONN_STORE),
    "an empty phone list is disabled at the source, and a list with hosts stays live");
  check(/connSelect\.value = "ssh:" \+ connLabel\(hosts\[0\]\);/.test(CONN_STORE),
    "the phone opens on its first (most recent) host: a list with hosts never comes up blank");
  check(!/Select a host/.test(CONN_STORE) && !/Select a host/.test(HTML),
    "and no placeholder entry stands in for a host: not in the list's source, not in the markup");
  check(/opt\.mark = "✓";/.test(CONN_STORE),
    "the ✓ rides the option as a MARK of its own, never glued into its label");
  check(!/clutch_ssh_connected|clutch_ssh_host/.test(fnBody("connTarget")),
    "and Connect dials what the list holds and nothing else: a remembered host the list no longer offers is not a target");

  // a disabled custom picker must not open: the button is a real <button>, so only
  // the class marks it (the profile picker sets disabled and still opened)
  const select = fnBody("customSelect");
  const openFn = select.slice(select.indexOf("function open()"), select.indexOf("function close()"));
  check(/root\.classList\.contains\("disabled"\)\) return;/.test(openFn) &&
    openFn.indexOf('contains("disabled")') < openFn.indexOf('pop.classList.add("open")'),
    "customSelect refuses to open while it is disabled — and the guard stands before the list is shown");

  // ---- 9b) ＋ New folder makes the folder in the list, the way a desktop does ----
  const mkdirBody = fnBody("beginNewFolder");
  check(/input\.value = "";[\s\S]*?input\.placeholder = "New folder"/.test(mkdirBody),
    "the row starts empty with a placeholder hint, like VS Code");
  check(/listEl\.insertBefore\(row, listEl\.firstChild\)/.test(mkdirBody),
    "and lands where the folder will: the first line of the listing");
  check(/input\.focus\(\)/.test(mkdirBody) && !/input\.select\(\)/.test(mkdirBody),
    "the input is focused but not pre-selected: type to name the folder");
  check(/e\.key === "Escape"[\s\S]*?cancelNewFolder\(\)/.test(mkdirBody) &&
    /input\.addEventListener\("blur"[\s\S]*?commitNewFolder\(true/.test(mkdirBody),
    "Enter or a click elsewhere commits only if a name was typed; empty input leaves nothing behind");
  const commitBody = fnBody("commitNewFolder");
  check(/apiFetch\("\/api\/fs\/mkdir", \{ method: "POST", body: \{ dir, name \} \}\)/.test(commitBody) &&
    !/fs-create/.test(commitBody),
    "one POST makes the folder: there is no second Create to press");
  check(/const token = state\.fsListToken;/.test(commitBody) &&
    /if \(state\.fsListToken !== token\) return;/.test(commitBody),
    "and a listing asked for while it was being made is the user's answer, not undone");
  check(/if \(!name\) \{[\s\S]*?cancelNewFolder\(\);/.test(commitBody),
    "an empty name does not create a folder: the row simply goes away");
  // the offer row the name bar resolves was created as `create-offer` and cleared
  // as `.fs-create-offer`: the miss left one such row per resolve in the list
  check(/querySelector\("\.create-offer"\)/.test(fnBody("clearCreateOffer")),
    "the create offer is cleared by the class it was made with");

  // ---- 10) the markup and the CSS the report is about ----
  const connBar = HTML.slice(HTML.indexOf('<div class="fs-conn">'), HTML.indexOf('<div id="fs-body">'));
  const rowEnd = connBar.search(/\n {8}<\/div>/); // the host row closes at the row's own indent
  const connRow = connBar.slice(connBar.indexOf('<div class="fs-conn-row">'), rowEnd);
  check(rowEnd > 0 && connRow.includes('id="conn-select"') && connRow.includes('id="conn-new"') &&
    connRow.includes('id="conn-connect"'),
    "the picker's Connect is a button of the host row, next to ＋ New SSH connection");
  check(!/width: 100%/.test(connBar) && !/#conn-connect[^{]*\{[^}]*width:/.test(CSS),
    "and it no longer spans the window: the same box as the row's other button");
  check(/<button id="conn-connect" class="primary hidden"/.test(connRow),
    "off in the markup, so the flow is what turns it on");
  check(/#conn-connect:not\(\.hidden\) \{ display: inline-flex; \}/.test(CSS) &&
    !/:has\(\+ #fs-body\.collapsed\)[^{]*#conn-connect/.test(CSS),
    "and the stylesheet states its form, not its state: a fold is not the welcome page on its own");
  check(!/id="conn-connect"[^>]*\n[^<]*<\/button>\s*\n\s*<p id="conn-status"/.test(HTML) ||
    connBar.indexOf('id="conn-connect"') < connBar.indexOf('id="conn-status"'),
    "and it stays above the picker's own status line");

  // the create row is drawn as a row of the listing, so its type and its column
  // are the listing's: `.modal-box input` (0,1,1) owns every field in this dialog
  // and had given the typed name 14px text 11px right of the names under it
  check(/<button id="fs-mkdir-btn"[^>]*>＋ New folder<\/button>/.test(HTML) &&
    !/id="fs-mkdir-row"|id="fs-go"/.test(HTML),
    "the toolbar's ＋ New folder is the only door, and the popup row it opened is gone");
  check(/#fs-list input\.fs-inline-input \{[^}]*font-size: 13px/.test(CSS),
    "the typed name wears the list's own type, not the dialog's field type");
  check(/#fs-list \.fs-edit-error \{[^}]*padding: 0 0 var\(--s1\) 18px/.test(CSS),
    "and its refusal is indented to the name column, not to the field's box");

  // ---- 11) the ✓ is the picker's memory; the tunnel is the fact ----
  // The regression this pins (device report): a window could end up carrying the ✓
  // on a host it was no longer on — the base had been reconciled onto another
  // session (a claim that fell back to this machine, a tab that moved) while the
  // session URL, and so the tick, stayed where it was. connConnect's first guard
  // read the tick as the fact and refused the press, so the one host the user
  // needed was the one entry that did nothing, and only clearing localStorage got
  // the picker back. The guard now asks the tunnel which host its hop is for:
  // still there is not a dial, anywhere else is.
  global.IS_ANDROID = true;
  global.state.apiBase = "http://127.0.0.1:31001";
  seed(HOSTS, INTENT);
  global.browsedOn = { base: "http://127.0.0.1:31001", machine: { host: "new.example.com", user: "me", port: "22" } };
  renderConnSelector();
  check(connOnValue === "ssh:me@new.example.com:22",
    `the ticked entry is the host the picker believes this window is on (got ${JSON.stringify(connOnValue)})`);

  // (a) the tunnel's hop is for ANOTHER host: the tick is stale, so the press dials
  tunnelTarget = { host: "old.example.com", user: "me", port: 2222 };
  done.length = 0;
  await connConnect("ssh:me@new.example.com:22");
  await flush();
  check(/dial:"new\.example\.com" "me" "22"/.test(done.join("|")),
    `a ✓ the tunnel does not confirm is dialled, not refused (got ${done.join(",")})`);

  // (b) the tunnel's hop IS that host: there is nowhere to move to, so nothing moves
  tunnelTarget = { host: "new.example.com", user: "me", port: 22 };
  done.length = 0;
  await connConnect("ssh:me@new.example.com:22");
  await flush();
  check(!/dial:|disconnect/.test(done.join("|")),
    `while a ✓ the tunnel confirms is not a dial at all (got ${done.join(",")})`);

  // (c) no hop behind the ✓ at all: a tick cannot stand for a session that is not up
  tunnelTarget = null;
  done.length = 0;
  await connConnect("ssh:me@new.example.com:22");
  await flush();
  check(/dial:"new\.example\.com" "me" "22"/.test(done.join("|")),
    `and a ✓ with no hop behind it dials rather than refusing (got ${done.join(",")})`);

  // (d) the two entries that name no host are not targets of a verification: there
  // is no host to ask the tunnel about, and nothing to dial either
  check(sshTargetOf("local") === null && sshTargetOf("ssh:__connected__") === null,
    "`local` and the synthetic connected entry parse as no host at all");
  check(sshTargetOf("ssh:me@host.example.com").port === "22" &&
    sshTargetOf("ssh:me@host.example.com:2222").port === "2222",
    "while a saved host parses to the three fields the tunnel dials, port defaulting to 22");
  global.state.apiBase = null;

  summary("fs-picker");
}

main().catch((e) => {
  console.error("FAIL:", (e && e.stack || e.message) || e);
  process.exit(1);
});
