"use strict";

// Scope regression test (⑤): ONE window's dropped connection must not raise the
// "the session is gone" verdict — and must not re-dial a host it was never on — in any other
// window of the same app.
//
// The cause was a scope mismatch, not a detection bug. A hop is ONE resource for
// the whole process — and, since per-endpoint hops, one of SEVERAL: ui/host-core.js
// holds one claim per window in `windowBackends`, ui/main.js holds the hops
// (`ladders`, one per endpoint). A SESSION, on the other hand,
// belongs to the window that claimed it (`wc.id`).
//
// The old notification threw that distinction away: every window was sent a bare
// "the tunnel ended" with nothing saying whether THAT window had anything on the
// hop, and each window then decided from a GLOBAL localStorage key
// (clutch_ssh_connected — one profile for every window). So one window's outage
// became every window's outage: a reconnect dialog went up in windows that were
// working, its recovery read the global host/user/port and re-dialled another
// device, and the exit's teardown released every window's claim. The dialog is
// gone now — the page announces no verdict about a session — but the scope
// question it exposed is the host's to answer, and these pins still hold.
//
// The fix, in four pieces — each has a section below:
//   1. the host answers PER WINDOW: releaseTunnelBackends() returns the window ids
//      the hop actually owned, and the shells put that verdict in the message
//      (`{ lost }`, ui/main.js / android/host/android-host.js). The desktop shell
//      scopes it further, to the hop named in the notification: with a bound
//      instance per endpoint (tunnel-core) a tab on ANOTHER machine is working
//      fine, and its forward must survive somebody else's outage;
//   2. the renderer's tunnel-end handler reads it (js/backend-lifecycle.js): a
//      window the hop never owned keeps its session, its stream and its work;
//   3. leaving an outage releases THIS window's claim and stops the shared tunnel
//      only when it was the last window on it (`session:release`); the picker's
//      move (tunnel:disconnect — there is no Disconnect button, that call IS the
//      move) ends exactly ONE session, the asking window's own default slot on the
//      hop it stops, and PARKS every other claim: a tab on that machine keeps its
//      session id and port and its next claim re-binds the SAME session, and a tab
//      on THIS machine (which never went through a hop) is not touched at all;
//   4. what the renderer remembers about its session URL is per window
//      (sessionStorage), so one window's base is never the next window's memory.
//
// The behavioral half drives the REAL host core and the REAL tunnel-end handler,
// and passes one window's own verdict from the first to the second — the same two
// hops the shipped notification makes.
//
// Run: node tests/tunnel-scope-test.js

const fs = require("fs");
const path = require("path");
const { check, summary, slicer, uiSource } = require("./harness.js");
const { createHostCore } = require("../ui/host-core");
const { createExecutors, LOCAL_ID } = require("../ui/executors");

const ROOT = path.join(__dirname, "..");
const APP = uiSource(); // the renderer, every module in page load order
const MAIN = fs.readFileSync(path.join(ROOT, "ui", "main.js"), "utf8");
const HOST = fs.readFileSync(path.join(ROOT, "android", "host", "android-host.js"), "utf8");
const PRELOAD = fs.readFileSync(path.join(ROOT, "ui", "preload.js"), "utf8");
const SHIM = fs.readFileSync(path.join(ROOT, "ui", "src", "renderer", "bridge-shim.ts"), "utf8");
const LIBS = fs.readFileSync(path.join(ROOT, "ui", "src", "renderer", "backend-lifecycle.ts"), "utf8");

// ---- 1. the host answers per window, and says so in the message ----
const sendAt = MAIN.indexOf('tunnel.onTunnelEnd');
// the handler's own end: `createWindow()` is the next statement in start(). A
// fixed character budget was a test that broke whenever the handler was
// explained better, and this handler earned two more comments with named hops.
const sendEnd = sendAt < 0 ? -1 : MAIN.indexOf("createWindow();", sendAt);
const notify = sendAt < 0 ? "" : MAIN.slice(sendAt, sendEnd < sendAt ? sendAt + 4000 : sendEnd);
check(/const affected = url\s*\?\s*await hostCore\.releaseTunnelBackends\(url\)/.test(notify) &&
  /endedId == null\s*\?\s*await hostCore\.releaseTunnelBackends\(\)/.test(notify) &&
  /ladderFor\(endedId\)\.hopLost\(\)/.test(notify) &&
  /send\("tunnel:ended", \{ lost: lost\.has\(id\), slots, reason: reason \|\| null \}\)/.test(notify),
  "the desktop shell tells every window about the hop — each one with its OWN verdict, computed from the slots the hop owned, plus the host's own reason for giving it up");
check(!/send\("tunnel:ended"\)/.test(MAIN) && !/broadcast\("tunnel:ended"\)/.test(HOST),
  "and no shell sends a bare tunnel end any more: the message says whose loss it is");
check(/const affected = url\s*\?\s*await hostCore\.releaseTunnelBackends\(url\)/.test(HOST) &&
  /endedId == null\s*\?\s*await hostCore\.releaseTunnelBackends\(\)/.test(HOST) &&
  /bus\.broadcast\("tunnel:ended", \{ lost: slots\.length > 0, slots \}\)/.test(HOST),
  "the phone asks the same question of the same core for the hop that ended (one window there, so the answer is its own claim)");

// ---- 2. leaving an outage is a WINDOW act; the picker's Disconnect is ONE HOP ----
const releaseAt = MAIN.indexOf('ipcMain.handle("session:release"');
const releaseHandler = releaseAt < 0 ? "" : MAIN.slice(releaseAt, releaseAt + 1000);
check(/hostCore\.releaseSlot\(e\.sender\.id, slotId\)/.test(releaseHandler) &&
  /hostCore\.releaseWindowBackends\(e\.sender\.id\)/.test(releaseHandler),
  "one window's exit releases THAT window's claim — the shell names it from e.sender, so a renderer cannot release another window's session");
check(/if \(!hostCore\.anyTunnelWindow\(\)\) \{[\s\S]{0,400}await tunnel\.stopTunnel\(\)/.test(releaseHandler),
  "and the shared hop is stopped only when no window is left on it: one window's Cancel is not another window's shutdown");
check(/if \(!hostCore\.anyTunnelWindow\(\)\) \{[\s\S]{0,200}ladder\.noteUserLeft\(\)/.test(releaseHandler),
  "…and that exit disarms the standing reconnect intent too (ui/tunnel-ladder.js): nothing may redial a host the user is done with");
// the handler got longer with named hops — its one-endpoint branch comes first —
// so the budget is the whole handler up to `session:release`, no further: a
// machine-wide release that MOVED back into it must still fail this
const discAt = MAIN.indexOf('ipcMain.handle("tunnel:disconnect"');
const discEnd = discAt < 0 ? -1 : MAIN.indexOf('ipcMain.handle("session:release"', discAt);
const handler = discAt < 0 || discEnd < discAt ? "" : MAIN.slice(discAt, discEnd);
// The rules moved into ONE shared step (`leavePrimaryHop`), because the
// make-before-break switch spends the old hop by exactly the same rules — so the
// move is the handler PLUS that function, and the handler is the call.
const leaveAt = MAIN.indexOf("async function leavePrimaryHop(");
const leaveEnd = leaveAt < 0 ? -1 : MAIN.indexOf("// The plugin tab's backend:", leaveAt);
const leave = leaveAt < 0 || leaveEnd < leaveAt ? "" : MAIN.slice(leaveAt, leaveEnd);
const disconnect = handler + "\n" + leave;
check(/const st = tunnel\.tunnelStatus\(\)/.test(disconnect) &&
  /const url = st && st\.url \? st\.url : null/.test(disconnect) &&
  /const affected = url \? await hostCore\.releaseTunnelBackends\(url\) : \[\]/.test(disconnect) &&
  /for \(const s of affected\) \{\s*if \(s\.slotId\)\s*continue;\s*if \(s\.winId !== winId\)\s*continue;\s*await hostCore\.releaseSlot\(s\.winId, s\.slotId, \{ leaving: true \}\);\s*\}/.test(disconnect),
  "the picker's MOVE ends one session — the asking window's own default slot on the hop it stops — and parks every tab claim and every other window's claim: their sessions outlive the hop, and the next claim re-binds the same one");
// …unless a tab is STILL WORKING through that hop. Then the hop is handed to its
// host instead of closed (tunnel-core keepPrimaryHop), because a tab on the same
// machine as this window's own tunnel has no hop of its own: closing it is the
// field's "switching the file browser to local kills the tab I am looking at".
const keptAt = leave.indexOf("if (keptId) {");
const ridersAt = keptAt < 0 ? -1 : leave.indexOf("if (riders.length) {", keptAt);
const ridden = ridersAt < 0 ? "" : leave.slice(ridersAt, leave.indexOf("else {", ridersAt));
const alone = ridersAt < 0 ? "" : leave.slice(leave.indexOf("else {", ridersAt), leave.indexOf("return { keptId }", ridersAt));
check(/const onHop = url \? hostCore\.claimsOnTunnel\(url\) : \[\]/.test(leave) &&
  /const riders = onHop\.filter\(/.test(leave) &&
  /const keptId = handover \|\| riders\.length \? tunnel\.keepPrimaryHop\(\) : null/.test(leave),
  "…and the move asks who is riding the hop before it may close it: a tab (or another window) on that same machine is a reason to keep it, not to park it");
check(keptAt > 0 && /for \(const s of mine\)\s*await hostCore\.releaseSlot\(s\.winId, s\.slotId, \{ leaving: true \}\)/.test(leave) &&
  ridden &&
  !/tunnel\.stopTunnel\(\)/.test(ridden) && !/stopTunnelOn\(/.test(ridden) && !/releaseTunnelBackends/.test(ridden),
  "and while somebody rides it the hop is NOT closed: only this window's own claim ends, and the tab keeps the wire, the forward, the URL and the run in flight on it");
check(alone && /await tunnel\.stopTunnelOn\(keptId\)/.test(alone) &&
  /left\.keptId \? \{ ok: true, kept: left\.keptId \} : \{ ok: true \}/.test(handler),
  "a hand-over with nobody on it only empties this window's role, so the kept wire goes — and the page is told which one it was");
check(!/releaseAllBackends/.test(disconnect) &&
  /await tunnel\.stopTunnel\(\)/.test(disconnect) && /stopIdleTunnels\(except\)/.test(disconnect),
  "…and nothing else: no machine-wide release, because a tab on THIS machine never went through a hop and a tab on another machine is not on this one");
check(/releaseSession: async \(slotId\) => \{[\s\S]{0,500}hostCore\.releaseSlot\(window\.id, slotId\)/.test(HOST) &&
  /releaseSession: async \(slotId\) => \{[\s\S]{0,700}hostCore\.releaseWindowBackends\(window\.id\)/.test(HOST) &&
  /releaseSession: async \(slotId\) => \{[\s\S]{0,900}anyTunnelWindow\(\)/.test(HOST),
  "the phone's handler is the same rule, one for one");
check(/releaseSession: \(slotId\) => ipcRenderer\.invoke\("session:release", slotId\)/.test(PRELOAD) &&
  /releaseSession: \(slotId\) => call\("clutchApi", "releaseSession", \[slotId\]\)/.test(SHIM),
  "both renderer surfaces carry the verb and no window id (parity is asserted in bridge-shim.test.js)");

// ---- 3. the renderer's tunnel-end handler reads the verdict ----
// the handler is pulled out WHOLE and driven below, so the pins and the behavior
// are about the same text
const cbAt = LIBS.indexOf("window.clutchTunnel.onEnd(");
const cbStart = cbAt < 0 ? -1 : cbAt + "window.clutchTunnel.onEnd(".length;
const cbEnd = cbStart < 0 ? -1 : LIBS.indexOf("});", cbStart);
const onEndSrc = cbStart < 0 || cbEnd < 0 ? "" : LIBS.slice(cbStart, cbEnd + 1);
check(/^\(info\) => \{/.test(onEndSrc) && /refreshPicker\(\)/.test(onEndSrc),
  "the tunnel-end handler is one function of the verdict (and this runner found its real text)");
check(/if \(info && info\.lost === false\) return;/.test(onEndSrc),
  "a window the hop never owned returns immediately: no dialog, nothing re-dialled — the innocent-window bug's own line");
check(!/clutch_degrade/.test(onEndSrc),
  "the hop's end has no degrade mode to drop: that mode died with the exec bridge, so nothing here reads or clears it");
check(!/clutch_ssh_connected/.test(onEndSrc),
  "and it does not read the standing intent: a global key is exactly what cannot decide whose session died");
check(!/connectionLost\s*\(|connLost|conn-lost/.test(onEndSrc),
  "nothing is announced from here: the window's own dialog is gone, and a hop's end is not a verdict about a session");
check(!/handleSshConnect|switchBackendResolved|reconnectRemote|redial/i.test(onEndSrc),
  "and nothing here dials: the redial ladder is the host's, and the session it re-establishes arrives as onBaseChanged");
// the hop list is re-read FIRST, before either early return: a window whose session
// was not on that hop still has tabs that name that machine, and their cached
// views must stop being offered (slots.ts hopUpFor reads the mirror this refreshes)
check(/refreshHopMirror\(\)/.test(onEndSrc) &&
  onEndSrc.indexOf("refreshHopMirror()") < onEndSrc.indexOf("info.lost === false"),
  "and the hop list is re-read before the handler decides anything about this window: a hop ended, whichever window owned it");

// ---- 3b. the picker's own Disconnect: caller-managed, but the MIRROR is not ----
//
// The shell keeps the user's own Disconnect caller-managed — stopTunnel(notify =
// false), because the renderer asked and re-claims in the same turn — so NO
// `tunnel:ended` ever reaches this window for it. That is right for the tunnel and
// wrong for the record the window keeps of it: `hopUpFor` (slots.ts) answers from
// the hop mirror while the cached-view decision is being made, so the machine the
// user just left would stay "up" there and every tab on it would paint its cached
// picture over a hop nobody serves. The flow therefore asks the shell for the list
// itself, once the teardown has landed, on every door that drops a tunnel.
const FLOW = fs.readFileSync(path.join(ROOT, "ui", "src", "renderer", "conn-flow.ts"), "utf8");
const drop = slicer(FLOW).fnBody("dropTunnel");
check(/await window\.clutchTunnel\.disconnect\(\)/.test(drop) &&
  drop.indexOf("await window.clutchTunnel.disconnect()") < drop.indexOf("await refreshHopMirror()"),
  "the picker's Disconnect re-reads the hop list AFTER the shell's teardown landed: a mirror is only ever written from an answer");
check(!/\.disconnect\(\)/.test(FLOW.replace(drop, "")),
  "…and no door in the flow calls the shell's disconnect around it: the move, the failed move and the one to this machine all go through the re-read");
check(/import \{[^}]*refreshHopMirror[^}]*\} from "\.\/slots"/.test(FLOW),
  "the list it re-reads is the mirror slots.ts answers hopUpFor from — one record, not a second opinion");

// ---- 4. the session URL is held in ONE place ----
// A window's base is `state.apiBase` (and, per tab, `tab.base` in slots.ts). There
// is no stored copy of it: the page used to keep one in sessionStorage "for a
// reload", but a reload re-asks the host (app.ts resolveApiBase), and a copy that
// can be stale is exactly what a reader must not be handed — the picker's
// reconcile compared against it instead of against the base it was browsing
// (backend-reconcile-test.js section 2b). No storage key of that name is written,
// read or cleared, in either store.
check(!/clutch_api_url/.test(APP),
  "this window's session URL is not kept in storage at all: the base on screen is the record, so there is no copy to go stale");

// ---- 5. driven: the host's verdict, and what each window does with it ----
function fakeWin(id) {
  return {
    id,
    destroyed: false,
    sent: [],
    isDestroyed() {
      return this.destroyed;
    },
    send(ch, payload) {
      this.sent.push([ch, payload]);
    },
  };
}

// the smallest host core that can hold two claims (the state machine itself is
// exercised in host-core.test.js; here it only has to answer "whose was the hop?").
// The endpoint table is the REAL one (ui/executors.js) over a fake hop module and
// a fake local supervisor: "here" and "the hop" are two rows of one table, and
// the assertion below is about which ROW a window's claim landed on.
const LOCAL_BASE = "http://127.0.0.1:8890";
const FAR = { host: "far.example", user: "me", port: 22 };
const FAR_ID = "me@far.example:22"; // tunnel-core's tunnelId spelling: user@host:port

function makeCore(tunnel) {
  let sseq = 0;
  // what the supervisor was asked, so a test can tell a RE-bind (no start, the
  // same session port) from a fresh session over abandoned work
  tunnel.starts = 0;
  tunnel.stops = [];
  tunnel.forwards = [];
  const hop = {
    tunnelId: FAR_ID,
    lifecycle: {
      tunnelStatus: () => ({ active: !!tunnel.active, url: tunnel.url || null, target: FAR }),
      openSessionForward: async (port) => {
        tunnel.forwards.push(port);
        // a real hop hands out whatever local port it got: never the same twice
        return { localPort: 20000 + tunnel.forwards.length, close: () => {} };
      },
      restartRemoteServer: async () => ({ ok: true }),
    },
  };
  const tunnelModule = {
    primaryTunnel: () => hop,
    tunnelFor: (id) => (id === FAR_ID ? hop : null),
    listTunnels: () => (tunnel.active ? [hop] : []),
  };
  const local = {
    base: () => LOCAL_BASE,
    wake: async () => ({ ok: true, mine: true, code: "mine", build: "0.0.0-test", error: "" }),
  };
  const executors = createExecutors({ tunnel: tunnelModule, local, log: () => {} });
  return createHostCore({
    executors,
    log: () => {},
    sessions: {
      supervisorSessionStart: async () => {
        tunnel.starts++;
        return { sessionId: "s" + ++sseq, port: 30000 + sseq };
      },
      supervisorSessionStop: (base, sessionId, opts) => {
        tunnel.stops.push({ sessionId, leaving: !!(opts && opts.leaving) });
        return { ok: true };
      },
      supervisorSessionHeartbeat: async () => true,
      startSupervisorHeartbeat: () => ({ stop: () => {} }),
      supervisorShutdown: () => {},
    },
  });
}

// the renderer's own storage: one profile, shared by every window — the standing
// intent from the window that WAS on the remote is what this window sees
const store = new Map([
  ["clutch_ssh_connected", "1"],
]);
global.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};
// the funnels a page-side verdict would go through: they exist so that one that
// crept back in fails a check instead of throwing
let losts = 0;
global.connectionLost = () => {
  losts++;
};
// the badge watchers on a dead forward (backend-lifecycle.ts unwatchAll)
let unwatches = 0;
global.unwatchAll = () => {
  unwatches++;
};
let pickerPaints = 0;
global.refreshPicker = () => {
  pickerPaints++;
};
// the hop mirror's refresh: the REAL one asks the shell for its hop list, and this
// runner has no shell — what it has to prove is that the handler asks, for EVERY
// window, before it decides whether this window lost anything
let hopRefreshes = 0;
global.refreshHopMirror = () => {
  hopRefreshes++;
};
global.fsIsOpen = () => true; // the picker is open: this handler owes it a repaint of what it claims

async function main() {
  const onEnd = (0, eval)("(" + onEndSrc + ")");

  const tunnel = { active: false, url: null };
  const core = makeCore(tunnel);
  const mine = fakeWin(7); // this window: this machine's own session
  const theirs = fakeWin(8); // the other window: the one over the hop
  await core.ensureSlotBackend(mine);
  tunnel.active = true;
  tunnel.url = "http://127.0.0.1:8891";
  await core.ensureSlotBackend(theirs);
  check(core.backendExecutor(mine.id) === LOCAL_ID && !core.backendRemote(mine.id) &&
    core.backendExecutor(theirs.id) === FAR_ID && core.backendRemote(theirs.id),
    "two windows, one app: one on its own local session, one over the shared hop");

  // the hop dies, and the shell notifies each window with its own verdict —
  // this is ui/main.js's own loop, driven
  const affected = new Set((await core.releaseTunnelBackends()).map((s) => s.winId));
  for (const w of [mine, theirs]) w.send("tunnel:ended", { lost: affected.has(w.id) });
  // a window's channel also carries the host's journal fold (the fact author's
  // pushes), so the verdict is read off the tunnel:ended frame by name
  const ended = (w) => w.sent.filter(([ch]) => ch === "tunnel:ended");
  check(ended(mine).length === 1 && ended(mine)[0][1].lost === false,
    "the window that was never on the hop is told so");
  check(ended(theirs).length === 1 && ended(theirs)[0][1].lost === true,
    "and the window that was on it is told the truth about itself");
  check(core.backendExecutor(mine.id) === LOCAL_ID && core.backendExecutor(theirs.id) === FAR_ID,
    "the hop's end dropped the claims of nobody: a session outlives the hop that carried it");

  // ...and now each window's own handler, with its own verdict
  await onEnd(ended(mine)[0][1]);
  check(losts === 0 && pickerPaints === 0,
    "the innocent window says nothing and repaints nothing: it still has its session, its stream and its work");
  check(unwatches === 0,
    "and its badge watchers survive: they point at a session that is still running");
  check(store.get("clutch_ssh_connected") === "1",
    "and it does not touch what the hop implied: the standing intent is the user's, not this handler's");
  check(hopRefreshes === 1,
    "but it DOES re-read the shell's hop list before returning: its own tabs may name the machine that just went away");

  await onEnd(ended(theirs)[0][1]);
  check(losts === 0,
    "the window the hop owned announces no loss: 'no session for this window' is the host's to state, and it does");
  check(unwatches === 1,
    "what it does instead is its own: drop the watchers that pointed at the dead forward");
  check(pickerPaints === 1,
    "and re-list the picker, which must stop claiming a connection that no longer exists");

  // the same window, a second time: the same three moves, still nothing announced
  await onEnd(ended(theirs)[0][1]);
  check(losts === 0 && unwatches === 2 && pickerPaints === 2 && ended(mine).length === 1,
    "and the innocent window is never told again: the hop's end is broadcast once, and it is not this window's news");

  // no verdict at all (an older host, or a channel that arrives without one): the
  // handler does its own three moves, because they are cheap and idempotent...
  const unwatchesBefore = unwatches;
  await onEnd(undefined);
  await onEnd({});
  check(losts === 0 && unwatches === unwatchesBefore + 2,
    "a message with no verdict still drops the watchers, and still invents no loss");

  // ...and the standing intent changes nothing here, because nothing here reads it:
  // the user's own disconnect (the picker) and an outage are the same shape to a
  // window that only re-reads what the host says
  store.delete("clutch_ssh_connected");
  const paintsBefore = pickerPaints;
  await onEnd({ lost: true });
  await onEnd({ lost: false });
  check(losts === 0 && pickerPaints === paintsBefore + 1 && unwatches === unwatchesBefore + 3,
    "no intent = the user left on purpose: the handler's moves are the same either way, and no dialog exists to raise");

  // ---- 6. driven: the picker's MOVE ends one session and parks the rest ----
  //
  // The reported bug: connecting to another device in the picker (its only caller
  // of .disconnect() is exactly that move) told the host "the user is leaving",
  // and the host took that to mean EVERY claim on the hop. A tab already open on
  // that machine lost its session — SIGTERM, so its next claim started a FRESH
  // session with no project open, which is what "it did not connect" looked like —
  // and a run already in flight answered "run failed: fetch failed" over a forward
  // whose far side was gone. A move replaces exactly ONE session: the moving
  // window's own default slot. Every other claim is PARKED — its forward goes with
  // the hop while its session id and port stay — so its next claim re-binds the
  // SAME session through whatever hop exists then.
  const picker = { active: true, url: "http://127.0.0.1:8893" };
  const core2 = makeCore(picker);
  const localTab = fakeWin(11); // a tab on this machine: pinned there, no hop
  core2.setSlotTarget(localTab.id, "", { kind: "executor", id: LOCAL_ID });
  const mover = fakeWin(12); // the window the user is moving: its DEFAULT slot is on the hop
  const otherWindow = fakeWin(13); // a second window, sharing the picker's hop
  await core2.ensureSlotBackend(localTab);
  await core2.ensureSlotBackend(mover);
  await core2.ensureSlotBackend(mover, "tab-a"); // a TAB of the same window on that machine
  await core2.ensureSlotBackend(otherWindow);
  const localBefore = core2.slotStatus(localTab.id);
  const startsBefore = picker.starts;
  check(!localBefore.remote && /^http:\/\/127\.0\.0\.1:\d+$/.test(localBefore.url || "") &&
    core2.slotStatus(mover.id).remote && core2.slotStatus(mover.id, "tab-a").remote &&
    core2.slotStatus(otherWindow.id).remote,
    "the move starts from one tab on this machine, the moving window's default slot on the hop, and a tab plus a second window on that same hop");

  // ui/main.ts's own sequence, driven word for word: tunnelStatus().url ->
  // releaseTunnelBackends -> releaseSlot({leaving:true}) for the ASKING window's
  // DEFAULT slot only
  const dying = await core2.releaseTunnelBackends(picker.url);
  for (const s of dying) {
    if (s.slotId) continue;
    if (s.winId !== mover.id) continue;
    await core2.releaseSlot(s.winId, s.slotId, { leaving: true });
  }
  check(dying.length === 3,
    "every claim whose forward went through that hop was DETACHED — the hop's name is the scope, exactly as in the one-endpoint branch");
  check(!core2.slotStatus(mover.id).claimed && picker.stops.length === 1 && picker.stops[0].leaving === true,
    "the moving window's own default slot is the ONE session the move ends, and it is ended as leaving (a `released` final) while the hop is still up");
  check(core2.slotStatus(localTab.id).claimed && core2.slotStatus(localTab.id).url === localBefore.url &&
    core2.backendExecutor(localTab.id) === LOCAL_ID,
    "the tab on THIS machine keeps its session and its base: nothing of the picker's hop was ever in its path — that is the tab that showed fetch failed");
  check(core2.slotStatus(mover.id, "tab-a").claimed && core2.slotStatus(mover.id, "tab-a").url === null &&
    core2.slotStatus(otherWindow.id).claimed && core2.slotStatus(otherWindow.id).url === null,
    "the tab on the hop and the other window's claim are PARKED, not released: their forward went with the hop, their session did not");

  // ...and the next claim re-binds the SAME session: no session start, the same
  // remote port through the hop, and a URL again (the run in flight keeps its work)
  const fwdsBefore = picker.forwards.slice();
  const tabUrl = await core2.ensureSlotBackend(mover, "tab-a");
  const otherUrl = await core2.ensureSlotBackend(otherWindow);
  check(picker.starts === startsBefore,
    "no session was started for either parked claim: the sessions those tabs were working in are still the ones they come back to");
  check(typeof tabUrl === "string" && typeof otherUrl === "string" && tabUrl !== otherUrl &&
    JSON.stringify(picker.forwards.slice(fwdsBefore.length)) === JSON.stringify(fwdsBefore.slice(1)),
    "both re-opened a forward to their OWN session port — the same session id and port, over the hop that exists now");

  // runFailure's repair (ui/main.ts): a claimed slot whose forward carries no
  // bytes is dropped, so the next claim does not hand the dead port back
  const deadUrl = core2.slotStatus(otherWindow.id).url;
  check(core2.dropSlotForward(otherWindow.id) === true && core2.slotStatus(otherWindow.id).claimed &&
    core2.slotStatus(otherWindow.id).url === null,
    "dropSlotForward drops exactly the local half: the claim stays, the URL that named the dead forward does not");
  const rebound = await core2.ensureSlotBackend(otherWindow);
  check(typeof rebound === "string" && rebound !== deadUrl && picker.starts === startsBefore,
    "and the next claim re-binds that claim's session over the live hop instead of handing back the port nobody serves");

  summary("tunnel-scope");
}

main().catch((e) => {
  console.error("FAIL:", (e && (e.stack || e.message)) || e);
  process.exit(1);
});
