// the connect flow — progress, password, and the picker's own popups
//
// One attempt at a host (`handleSshConnect`) and the chrome around it: the
// coarse progress stages the tunnel reports over IPC, the password prompt shown
// only after key auth fails, the new-connection popup, and Retry/Cancel.
//
// This file is a MODULE: what it uses, it imports above; what the others use,
// it exports. ui/build-renderer.js bundles the whole renderer (entry boot.ts,
// whose imports are the old page order) into ui/renderer.js, because Electron
// loads the page over file://, where Chromium refuses module scripts.

import { IS_ANDROID } from "./env";
import {
  dropStaleBackend, refreshBrowsedMachine, switchBackendResolved,
} from "./backend-lifecycle";
import {
  connBusy, connNewHost, connNewPort, connNewUser, connOnValue, connSelect,
  connStatus, connTarget, passInput, passLabel, passModal,
  renderConnSelector, setConnBusy, updateConnConnect, upsertConn,
} from "./conn-store";
import { $ } from "./dom";
import { loadDir } from "./fs-browser";
import { paneHopSettled, reportHopStage } from "./pane";
import { closeModal, dismissOnOverlayPress, openModal } from "./settings";
import { refreshHopMirror } from "./slots";
import { state } from "./state";

// restore the picker after a connect/disconnect: the bar's connect chrome is over,
// and the body follows whatever the listing the picker is about to ask for answers
// with (loadDir owns that visibility — a folded body is folded only until a backend
// answers, and no answer means it stays folded). The ask itself is a fact the bar's
// door reads (fsListing, setFsListing below): while the listing is on its way, the
// folded bar is WAITING for a body, which is not the welcome page.
export function refreshPicker() {
  resetConnChrome();
  loadDir("", false); // re-list the (new) backend from home; keep the remembered dir
  // ...and draw the bar from the host's word about the session just adopted, not
  // from the connect that was just attempted. Deferred so this redraw cannot land
  // on top of the verdict the attempt wrote (a failed move keeps its own line and
  // its Retry): the store's half follows, one ask later, and is right.
  void refreshBrowsedMachine().then(() => renderConnSelector());
}

export function showPasswordPrompt(label) {
  return new Promise((resolve) => {
    passLabel.textContent = label;
    passInput.value = "";
    state.passResolve = resolve;
    openModal(passModal);
    passInput.focus();
  });
}

export function closePasswordPrompt() {
  // resolve immediately (the connect flow is waiting); only the visual close animates
  closeModal(passModal);
  if (state.passResolve) state.passResolve(null);
  state.passResolve = null;
}

export let lastConn = null; // { host, user, port, statusEl, dial } of the last BAR attempt (Retry)

// Monotonic token for the file listing (loadDir in fs-browser.ts): a listing
// that comes back after the user asked for something else — another directory, a
// connect that folded the body — must not paint itself, nor unfold the body, over
// the newer intent.

// A listing has been asked for and has not answered yet. The fold says the body is not
// up; WHY it is not up is this: the picker is waiting to be shown something to browse
// (loadDir in fs-browser.ts — and the picker's own opening, which settles the
// backend's URL before it can list at all). Without this fact the only way to tell "the
// bar is the picker" from "the bar is waiting for an answer" was the fold itself, and the
// two read alike: the folded bar's Connect came back for the whole round-trip of the
// listing a successful connect starts, then left again the moment it landed (device
// report: a Connect flashing at the instant a connection succeeded).
export let fsListing = false;
export function setFsListing(on) {
  if (fsListing === on) return;
  fsListing = on;
  syncConnConnect(); // the door follows the wait, not only the fold
}

// The folded bar is carrying the last attempt's VERDICT — a sentence and the two
// doors that answer it (Retry / Cancel). That is the picker's own state, decided by
// this file, and it used to be read back off "#conn-actions has no hidden class":
// the bar's Connect was then decided by a class this same file had just written.
// Kept beside the wait instead, so the three facts that make the bar the picker (no
// attempt in flight, no listing outstanding, no verdict standing) are all state.
export let connBarVerdict = false;
export function showBarVerdict(on) {
  connBarVerdict = on;
  $("#conn-actions").classList.toggle("hidden", !on);
}

// ...and the picker's own body, folded or browsing. Same shape, same reason: the
// `.collapsed` class is what the sheet draws, and the two calls below are the only
// ones that fold it — so the record is here, beside them, and syncConnConnect reads
// it instead of the class its own file just wrote.
export let pickerFolded = false;

// The folded bar's Connect is the welcome state's own door (ui/index.html): with nothing
// browsed, the conn bar IS the picker and the host this device was last on — the list's
// first entry — is one press away. The fold alone is not that state — a connect folds the
// body to retire it, and a listing in flight folds it to wait — so the button follows the
// three facts that make the bar the picker: no attempt in flight (connBusy,
// conn-store.ts), no listing outstanding (fsListing above), and no failure verdict on
// the bar (Retry/Cancel, setFsConnectError below). Reading the fold alone is what put the
// button back the instant an attempt started: a second Connect beside the one already
// running, greyed only because that attempt had disabled it.
//
// This is the ONE place the button is drawn, both halves of it, so that "shown" and
// "armed" cannot disagree: the armed half is conn-store.ts's (updateConnConnect, the
// store owning the target and the in-flight flag), asked for from here.
export function syncConnConnect() {
  const folded = pickerFolded;
  const busy = connBusy || fsListing || connBarVerdict;
  $("#conn-connect").classList.toggle("hidden", !folded || busy);
  updateConnConnect(); // ...and the other half, from the same facts
  syncLinkPill(); // the composer's door follows the same facts (and the base)
}

// The composer's own door back to a host.
//
// The field report (twice, on the phone): the tunnel dropped, nothing could be sent
// any more, and there was no way to reconnect short of restarting the app. Both
// halves are this page holding a base the host had already let go of — the send is
// refused ("the backend is not running") and the picker still draws the host as
// connected, so its Connect is greyed and the entry it would dial is the one already
// selected. The page now drops that base on the host's word (backend-lifecycle.ts
// dropStaleBackend, reconcileOnWake) and the picker's bar is honest again — but the
// picker is behind File → Open Project, which is not a door anybody finds while
// staring at a composer that will not send.
//
// So the fact "this window HAD a session and has none" gets a control. This file owns
// only WHEN it shows (the same facts the bar's Connect follows); the PRESS is
// project.ts's retryTab, because that is the act — "this tab again, from the top":
// it re-claims the session, which dials the machine the TAB names
// (slots.ts autoConnect) and reports into the pane's own load card, asking for a
// password from conn-flow's connectTabMachine if the hop wants one. The press used to
// open the file browser instead, and 0.2.19's device report is exactly why that was
// wrong: 「它是直接接到重连设备，进入文件浏览器的，这导致我需要在文件浏览器中重新选中
// 当前会话文件」— a door that leads to a listing you must find your own .clc in again
// has not given anything back. The file browser is for choosing another project; this
// strip is for coming back to this one.
// `linkHadBase` is what keeps this honest in the other direction: a page that never
// had a base (the boot before the first claim, the welcome page) has not LOST one,
// and saying so would be an alarm about nothing.
let linkHadBase = false;

export function syncLinkPill() {
  if (state.apiBase) linkHadBase = true;
  // an attempt in flight is not a lost link: the bar owns that stretch (connBusy,
  // and its own progress/verdict chrome)
  $("#link-pill").classList.toggle("hidden", !(linkHadBase && !state.apiBase && !connBusy));
}

// …and the press lives where the act does (project.ts, next to retryTab), so this
// module keeps no opinion about what reconnecting MEANS.
// the base moves through ONE door (backend-lifecycle.ts switchBackend) and leaves
// through one (dropStaleBackend): both say so on this event, so the pill cannot be
// stale about either
document.addEventListener("clutch:backend-changed", () => syncLinkPill());

// collapse the picker body during a connect/failure; only the conn bar remains.
// Folding is also what retires a listing that is still in flight: its answer decides
// nothing any more, so the wait ends with it (a retired listing returns early and never
// clears the wait itself, which would leave fsListing true for good and the door with it).
export function hidePickerBody() {
  state.fsListToken++;
  setFsListing(false);
  pickerFolded = true;
  $("#fs-body").classList.add("collapsed");
  syncConnConnect(); // the bar is the picker now — unless an attempt owns it
}
export function showPickerBody() {
  pickerFolded = false;
  $("#fs-body").classList.remove("collapsed");
  resetConnChrome();
}
// the connect chrome on the conn bar (progress, Retry/Cancel) belongs to an attempt
// that is over the moment the picker is back in its browsing state
export function resetConnChrome() {
  $("#conn-progress").classList.add("hidden");
  $("#conn-new-progress").classList.add("hidden");
  showBarVerdict(false);
  syncConnConnect(); // the attempt's chrome is over: the folded bar's door is back
}

export let activeConnStatus = null; // status element of the modal currently connecting
// ...and the door that attempt came from, named once where it started (the
// element alone cannot say it: the tab's own load reports into the PANE's state,
// which is no element at all — pane.ts). updateConnProgress reads this.
let activeDoor = "";

// connection progress bar: the tunnel reports coarse stages over IPC
export const CONN_STAGES = {
  auth: { pct: 10, label: "Connecting…" },
  probe: { pct: 22, label: "Inspecting remote…" },
  // the gate's own stage: a remote that already runs our version never reaches
  // "install", so reconnecting to a healthy server must not claim it does
  check: { pct: 30, label: "Checking remote server…" },
  install: { pct: 35, label: "Installing remote server…" },
  // the artifact itself: a Release download (or a first-time build on the
  // desktop), and the only part of an install that can take minutes. It has its
  // own stage so it cannot hide inside the check above — that is what made a
  // connect on a phone look like it "only checks the remote server" and never
  // installs (report #5)
  "install:fetch": { pct: 40, label: "Preparing remote server…" },
  // `span`: the stage has measured work to show, and a fraction of it moves the
  // bar. The upload is 78 MB of bundle and takes as long as the link takes — a
  // label frozen at 45% for a minute is how a live transfer reads as a hung one
  "install:upload": { pct: 45, span: 25, label: "Uploading server…" },
  "install:start": { pct: 70, label: "Starting server…" },
  forward: { pct: 90, label: "Starting tunnel…" },
};

// How much of the tab's own loading bar (#open-progress) the HOP may fill is
// pane.ts's business: one load is one bar moving one way, and the file that owns
// that arithmetic (HOP_SHARE, the replay's phases) is the same one that paints it.
// This flow only REPORTS a stage (reportHopStage) — it never touches the bar.

// A transfer's own speed, in the units a person reads: 13 KB/s is the number that
// matters when the far side is writing at a crawl, because it is the one that
// says "this is slow, not stuck".
export function fmtRate(bps) {
  const n = Number(bps) || 0;
  if (n >= 1048576) return (n / 1048576).toFixed(1) + " MB/s";
  if (n >= 1024) return Math.round(n / 1024) + " KB/s";
  return Math.round(n) + " B/s";
}

// ...and how much longer, coarse on purpose: an ETA that counts seconds during a
// hundred-minute upload is noise.
export function fmtEta(secs) {
  const s = Math.max(0, Math.round(Number(secs) || 0));
  if (s >= 3600) {
    const h = Math.floor(s / 3600);
    const m = Math.round((s % 3600) / 60);
    return h + " h" + (m ? " " + m + " min" : "");
  }
  if (s >= 60) return Math.round(s / 60) + " min";
  return s + " s";
}

// A stage name, or { stage, frac, bps, eta } for a stage that has measured work to
// show. The fraction is read only for the stage it belongs to: a number with no
// stage is nothing to paint. bps/eta are the transfer's own (see tunnel-remote):
// they are shown next to the percent and never turn the stage into an error.
export function updateConnProgress(update) {
  // a stage (or an upload chunk's fraction) is the attempt saying it is alive:
  // the door's clock starts again — an attempt is given up on for SILENCE, never
  // for taking a long time (a 78 MB upload on a phone's link is minutes of news)
  touchConnDoor();
  const stage = typeof update === "string" ? update : update && update.stage;
  const frac =
    update && typeof update === "object" && typeof update.frac === "number"
      ? Math.max(0, Math.min(1, update.frac))
      : null;
  const bps =
    update && typeof update === "object" && typeof update.bps === "number" && update.bps > 0
      ? update.bps
      : null;
  const eta =
    update && typeof update === "object" && typeof update.eta === "number" && update.eta > 0
      ? update.eta
      : null;
  const s = CONN_STAGES[stage];
  // The tab's own loading bar (#open-progress, door "load") has a percent of its
  // own at the right end, so its note says the STAGE and the speed and never the
  // number: "Uploading server 42% 42%" is what a shared label would read. That
  // note is the pane's state, not an element (pane.ts), so this door writes
  // nothing here: it REPORTS the stage below.
  const pane = activeDoor === "load";
  let label = "Working…";
  if (s) {
    label = s.label;
    // "Uploading server 42%": the ellipsis is the promise that something is
    // coming, so a number replaces it rather than following it
    if (frac !== null) label = s.label.replace(/\s*…$/, "") + (pane ? "" : " " + Math.round(frac * 100) + "%");
    // ...and the rate (with what is left) when the transfer measured one: a
    // percent that is real but crawling was the last thing that read as a hang
    if (frac !== null && bps) {
      label += " · " + fmtRate(bps);
      if (eta) label += " · " + fmtEta(eta) + " left";
    }
  }
  if (activeConnStatus) activeConnStatus.textContent = label;
  const pct = s ? s.pct + (frac !== null ? (s.span || 0) * frac : 0) : null;
  // the same stage arithmetic as the picker's bars, reported as the hop's own
  // fraction — the pane turns it into its share of the bar (one load, one bar)
  if (pane) reportHopStage(pct, label);
  for (const bar of [$("#conn-progress"), $("#conn-new-progress")]) {
    if (bar.classList.contains("hidden")) continue;
    const fill = bar.querySelector(".conn-progress-fill");
    if (s) {
      fill.classList.remove("indeterminate");
      fill.style.width = s.pct + (frac !== null ? (s.span || 0) * frac : 0) + "%";
    } else {
      fill.classList.add("indeterminate"); // unknown stage: keep the bar animating
      fill.style.width = "";
    }
  }
}

// One bar, one way to say "no stage yet": it animates until the tunnel reports
// where it is (updateConnProgress above). Every door that puts a bar up says it
// through this call, so no door can leave a bar that never moves — and there is one
// place to change how a bar waits.
export function connBarWaiting(bar) {
  bar.classList.remove("hidden");
  const fill = bar.querySelector(".conn-progress-fill");
  fill.classList.add("indeterminate");
  fill.style.width = "";
}

// An attempt reports to the status element of the door that started it: the picker's
// own line (#conn-status) or the new-connection popup's (#conn-new-status). The two
// carry different chrome, and each door owns its own: the popup has its status line,
// its progress bar, its Connect to press again. So the bar underneath is not the
// actor in a popup attempt — and an attempt of a popup's is not the bar's: it takes
// no fold from it, no progress bar, no Retry/Cancel, and leaves the folded bar's
// Connect where the fold put it. Reading an attempt as one thing is what left a
// failed popup attempt with Retry/Cancel on the folded bar behind the modal,
// pointing at the popup's status element: closing the popup then showed a bar whose
// Retry painted the next attempt into a closed popup, with no Connect door back.
//
// WHICH door it is, is a fact of the call and not of the element the call happens to
// write into: the door that starts an attempt NAMES itself at that moment — "bar" for
// the picker's list and its Retry, "popup" for the new-connection popup, "load" for a
// tab's own hop (connectTabMachine below) — and the functions below act for the name
// they were handed. It used to be read back out of the status element's id
// (`conn-new-status` → popup), which made the element's identity stand in for the
// caller's; the door the DOM could not spell at all is the tab's load, whose surface
// is the pane's state (pane.ts) and no element here.

export function setFsConnecting(host, statusEl, door) {
  activeConnStatus = statusEl;
  activeDoor = door;
  if (door === "load") {
    // the tab's loading card is the whole chrome here: its NOTE is the pane's
    // state (pane.ts), so even this first sentence is a report (and the bar under
    // it, with the stage and the transfer's speed, follows through
    // updateConnProgress). The picker's bars, its Retry/Cancel and its fold
    // belong to another door, and moving them from a boot would paint chrome onto
    // a picker nobody opened.
    reportHopStage(null, "Connecting to " + host + "…");
    syncConnConnect(); // ...but the picker's Connect still stands down while it runs
    return;
  }
  statusEl.textContent = "Connecting to " + host + "…";
  if (door === "bar") {
    showBarVerdict(false); // an attempt replaces the last verdict
    // and retires the listing in flight (hidePickerBody ends that wait): the fold is
    // what the bar's door reads
    hidePickerBody();
  }
  // animate the bar under the active modal (the new-connection popup has its own)
  connBarWaiting(door === "popup" ? $("#conn-new-progress") : $("#conn-progress"));
  syncConnConnect(); // an attempt is in flight, either door: the door stands down
}

export function setFsConnectError(msg, statusEl, door) {
  activeConnStatus = statusEl;
  activeDoor = door;
  statusEl.textContent = msg;
  if (door === "popup") {
    // the verdict is the popup's, with its own Connect armed again by setConnBusy:
    // the bar underneath keeps whatever it was already offering, and keeps it once
    // the popup closes
    $("#conn-new-progress").classList.add("hidden");
    return;
  }
  if (door === "load") {
    // the tab's own panel is where a failed hop is read (project.ts showBlocked
    // from the claim's verdict): the bar only carried the attempt, and the caller
    // takes it down — writing the sentence into a vanishing note would lose it
    return;
  }
  $("#conn-progress").classList.add("hidden");
  $("#conn-new-progress").classList.add("hidden");
  showBarVerdict(true); // offer Retry / Cancel
  hidePickerBody(); // and the verdict owns the folded bar, Retry/Cancel included
}

// Did a hop for EXACTLY this host land while this attempt was being reset by it?
//
// A connect is not alone on the wire: the engine's own redial ladder
// (ui/tunnel-ladder.js) and a second window dial the same host, and whichever
// dial loses is reset by the one that won. The loser's words are the socket's —
// "read ECONNRESET" — and shown as "connection failed" they say the opposite of
// what happened: the user IS on the host they asked for. So a failed attempt
// asks the shell which host its hop is for before it believes itself:
//
//   * a live hop for this host, with its url up → the connect succeeded, by the
//     other attempt; report it as the success it is;
//   * anything else on the wire → not ours, and not a success;
//   * nothing at all → a plain failure, answered at once (the common case: a
//     connect that genuinely could not get through must not spend seconds
//     pretending somebody else might arrive — that is a slower lie).
//
// The wait is only for the case in between: a hop for this host still bootstrapping
// (dialling, no url yet), which is the winner this attempt lost to, a few seconds
// behind its dial. That wait used to be a 150 ms poll for up to 5 s, which turned
// "the winner is slow" into "connection failed" — a deadline, not a fact. The shell
// now ANNOUNCES a hop's shape (`tunnel:hop`, ui/src/host/ssh-tunnel.ts
// onHopChanged), so the announcement is the trigger and `status(where)` is still
// the fact: an event is a moment, and another window may already have moved the
// hop on. The budget stays as the answer to silence, not as the wait.
export async function hopLandedFor(host, user, port, budgetMs = 5000) {
  const api = window.clutchTunnel;
  if (!api || typeof api.status !== "function") return false;
  const want = { host: String(host), user: String(user), port: Number(port) || 22 };
  // "yes" | "no" | "waiting" — the three answers the status can give about THIS
  // machine, in the words the wait below needs
  const ask = async () => {
    let s = null;
    try {
      // ask about THIS machine, not "the tunnel": with a hop per endpoint the
      // window's own hop may well be up and pointed somewhere else, and reading
      // its target would answer somebody else's question
      s = await api.status(want);
    } catch (e) {
      return "no"; // an unanswerable question is not a live hop
    }
    const t = s && s.target;
    const mine =
      t && t.host === want.host && t.user === want.user && (Number(t.port) || 22) === want.port;
    if (!s || !mine) return "no";
    // the hop's own tri-state, not a boolean anybody has to interpret: `up` is the
    // gates passed (a forward listening and a supervisor answering through it) and
    // a url to reach it, `dialling` is the winner this attempt lost to, and `down`
    // is nothing. A shell that predates the tri-state answers with `active`, which
    // is the same fact as `up`.
    const where = s.state || (s.active ? "up" : "down");
    if (where === "up") return "yes";
    return where === "dialling" ? "waiting" : "no";
  };
  const first = await ask();
  if (first !== "waiting") return first === "yes";
  // a shell that cannot announce has nothing to wake on: the dialling hop is its
  // own answer, and waiting out the budget would only delay the verdict
  const onHop = typeof api.onHop === "function" ? api.onHop : null;
  if (!onHop) return false;
  return new Promise((resolve) => {
    let settled = false;
    let off = () => {};
    const finish = (v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        off();
      } catch (e) {
        /* the unsubscribe is best effort: the verdict is not */
      }
      resolve(v);
    };
    const timer = setTimeout(() => {
      ask().then((v) => finish(v === "yes"));
    }, budgetMs);
    // the subscription is made here, one turn after the ask above: a hop that came
    // up in between is caught by the re-ask below, and one that comes up later by
    // the announcement — which is what the loop this replaced could never be sure of
    off = onHop((hop) => {
      // another machine's news is not this question; the ask below decides anyway
      if (hop && hop.target && hop.target.host !== want.host) return;
      ask().then((v) => {
        if (v !== "waiting") finish(v === "yes");
      });
    });
    // …and the re-ask, for the window the announcement fell into
    ask().then((v) => {
      if (v !== "waiting") finish(v === "yes");
    });
  });
}

// "ssh:user@host:port" — the list's own spelling (conn-store.ts connLabel), read
// back as the three fields the tunnel dials. `local`, and the synthetic
// "ssh:__connected__" entry a session with no saved host draws, are not hosts:
// there is nothing to dial, and nothing to verify against the tunnel either.
function sshTargetOf(v) {
  if (!v || !v.startsWith("ssh:") || v.includes("__connected__")) return null;
  const [user, hostPort] = v.slice(4).split("@");
  if (!user || !hostPort) return null;
  const [host, port] = hostPort.split(":");
  if (!host) return null;
  return { user, host, port: port || "22" };
}

// The host's own words for why a claim on this window's own slot came back with no
// session (host-core.ts slotRefusals, read back through the bridge's slotStatus —
// "claimed" is not asked: a claim that is refused may still be held, parked, and
// its `why` is the answer either way). "" when the shell cannot say: a build with
// no slotStatus, a claim that never got far enough to refuse. A sentence is shown
// instead of a guessed cause — "no session" with no reason is what let a failed
// connect read as a successful one.
async function slotRefusal() {
  if (!(window.clutchApi && window.clutchApi.slotStatus)) return "";
  try {
    const st = await window.clutchApi.slotStatus("");
    return st && st.why ? String(st.why) : "";
  } catch (e) {
    return "";
  }
}

// ---- the door: ONE attempt holds it, and never for longer than its cause ------
//
// `connBusy` (conn-store.ts) is what keeps two dials from fighting over the
// shell: both doors below answer a press with "connecting…" while it is set. It
// is module state, so nothing outside the attempt that set it can ever give it
// back — which makes every way an attempt can end WITHOUT running its own
// `finally` a permanent wedge: the page then answers every press, on every
// machine, with "connecting…" and never dials again, until the app is restarted.
// That is the field report, twice over
// (「此后进行任何连接都失败，除非把软件退出重进」 / 「一次断连之后，后续重连全部
// 失效，无法连接任何远程主机，重启后又可以」).
//
// Three ways it happened, all of them closed here:
//   * the chrome call before the `try` (`setFsConnecting`) threw, so the attempt
//     never reached its own `finally`. The setup is inside the `try` now.
//   * `connectTabMachine`'s `finally` ran `paneHopSettled(up)` FIRST — the pane's
//     own code, run exactly while a disconnect was tearing that pane down — and a
//     throw there never reached the `setConnBusy(false)` after it. The release is
//     first now, and the pane's report cannot escape.
//   * the shell never answered the dial (a promise that never settles: a socket
//     going away mid-step, a claim behind it that never came back). There was no
//     `finally` left to run at all. That is the CLOCK below: the door is held for
//     as long as the attempt is MAKING PROGRESS, not for as long as its promise
//     happens to live.
//
// The door also carries a TOKEN: only the attempt that took it may give it back,
// so a late answer from an attempt already given up on can neither release a
// newer attempt's door nor hide one behind it.
const CONN_STALL_MS = 120000; // no stage, no chunk, no gate: the attempt is not coming back

let connAttempts = 0; // how many attempts have taken the door
let connDoor = 0; // which one holds it now (0 = nobody)
let connStallTimer = null;
let connStallSay = null; // what to say when the clock runs out (this attempt's own door)
let connDoorPaused = false; // a question the USER is answering is not a stalled attempt

function armConnDoor(mine, say) {
  if (connStallTimer) clearTimeout(connStallTimer);
  connStallSay = typeof say === "function" ? say : null;
  if (connDoorPaused) {
    connStallTimer = null;
    return;
  }
  connStallTimer = setTimeout(() => connDoorExpired(mine), CONN_STALL_MS);
}

function takeConnDoor(say) {
  const mine = ++connAttempts;
  connDoor = mine;
  connDoorPaused = false;
  setConnBusy(true); // no second attempt can start while this one is in flight
  armConnDoor(mine, say);
  return mine;
}

// a stage is news — the attempt is alive, so its clock starts again
function touchConnDoor() {
  if (!connDoor || connDoorPaused) return;
  armConnDoor(connDoor, connStallSay);
}

function pauseConnDoor() {
  connDoorPaused = true;
  if (connStallTimer) clearTimeout(connStallTimer);
  connStallTimer = null;
}

function resumeConnDoor() {
  connDoorPaused = false;
  touchConnDoor();
}

// Give the door back. FALSE when a newer attempt owns it: an older attempt's
// `finally` (a dial that finally answered, an exception that finally surfaced)
// must not shut a door somebody else is using.
function freeConnDoor(mine) {
  if (connDoor !== mine) return false;
  if (connStallTimer) clearTimeout(connStallTimer);
  connStallTimer = null;
  connStallSay = null;
  connDoorPaused = false;
  connDoor = 0;
  setConnBusy(false);
  return true;
}

// The clock ran out: this page is not waiting for that attempt any more. Its own
// promise may still be out there (the token keeps whatever it does later from
// touching anything newer), but the door is the page's, and the page opens it:
// the whole point of the report is that a stuck attempt must not outlive itself.
function connDoorExpired(mine) {
  connStallTimer = null;
  if (connDoor !== mine) return;
  const say = connStallSay;
  connStallSay = null;
  connDoor = 0;
  connDoorPaused = false;
  setConnBusy(false);
  if (say) {
    try {
      say();
    } catch (e) {
      /* the door is the point; the sentence is a courtesy */
    }
  }
  syncConnConnect();
}

// What the page says when an attempt stops hearing from the shell. Not a verdict
// on the machine — the attempt may still be out there — but the truth about THIS
// page: it is not waiting any more, and its doors are its own again.
function giveUpSentence(host, statusEl, door) {
  // the tab's own card is where a load's verdict belongs, and it is not this
  // page's to draw: the pane keeps the bar it has, and the door is back
  if (door === "load") return;
  setFsConnectError(
    `connection failed: nothing came back from ${host} and this attempt was given up on; connect again`,
    statusEl,
    door
  );
}

// Does this failure mean "ask for a secret"? The shell's connect answers with a
// `code` (ui/src/host/tunnel-connect.ts failureCode), and the two codes a user can
// answer by TYPING something are the auth family — tested here, inline, because
// connectTabMachine is sliced out and driven on its own by tests/tab-restore-test.js
// and a module-level helper would not travel with it. This used to be a regex over
// the sentence the shell had produced (`/authentication/i` on res.error): a decision
// that crossed the process boundary as prose, so rewording a verdict in the host
// could silently stop the page from ever asking for a password again.
export async function handleSshConnect(host, user, port, statusEl, door, opts: any = {}) {
  // WHICH call into the shell makes the attempt. The default is a plain connect
  // (`tunnel:connect`), which on a window that already has a hop is a MOVE the
  // shell pays for before it dials. A shell that can prove the new hop first
  // offers `switchTo` instead, and connSwitch hands it in here — one attempt, the
  // same stages, the same prompt, the same verdict; only the order inside the
  // shell differs (make-before-break, ui/main.ts).
  const dial = typeof opts.dial === "function" ? opts.dial : (cfg) => window.clutchTunnel.connect(cfg);
  if (!window.clutchTunnel) {
    statusEl.textContent = "SSH requires the desktop app (Electron).";
    return;
  }
  if (connBusy) {
    statusEl.textContent = "connecting…";
    return;
  }
  if (!host || !user) {
    statusEl.textContent = "host and user are required";
    return;
  }
  // which door this attempt belongs to, told by the caller that raised it: everything
  // below acts for that name
  // the bar's Retry re-uses the last attempt made FROM THE BAR: a popup attempt is
  // the popup's own press (its Connect is that retry), so it does not claim it.
  // The DIAL travels with it: a Retry of a make-before-break move must be the same
  // move (proved first), not the drop-first one it replaced.
  if (door === "bar") lastConn = { host, user, port, statusEl, dial };
  // the door, and its clock (see the note above): taken here so that everything
  // below — the chrome included — is the attempt's, and given back even when this
  // attempt never hears another word from the shell
  const mine = takeConnDoor(() => giveUpSentence(host, statusEl, door));
  try {
    // the chrome belongs INSIDE the attempt: a throw here used to leave the door
    // shut for the life of the process (no finally was ever reached)
    setFsConnecting(host, statusEl, door); // status text + progress bar, on that door's chrome
    // try keys/agent first (plus any secret the tunnel has cached for this
    // host); only prompt when auth still fails
    let res = await dial({ host, user, port: Number(port) });
    if (!res.ok && (res.code === "auth" || res.code === "auth-passphrase")) {
      // a question the USER answers is not a stalled attempt: the clock stops
      // while the prompt is up, and starts again when it is answered
      pauseConnDoor();
      const pw = await showPasswordPrompt("Password / key passphrase for " + user + "@" + host);
      resumeConnDoor();
      if (!pw) {
        setFsConnectError("connection cancelled", statusEl, door);
        return;
      }
      res = await dial({ host, user, port: Number(port), password: pw });
    }
    // The loser of a race is not a failed connect (see hopLandedFor): a concurrent
    // attempt can reset this one and then come up, and the hop the user asked for
    // is up. Read that as the success it is, not as the socket's words — the field
    // report behind this is a user told "connection failed: read ECONNRESET" about
    // a tunnel that was already carrying their file list.
    if (!res.ok && (await hopLandedFor(host, user, port))) res = { ok: true, url: null };
    if (res.ok) {
      upsertConn(host, user, port);
      // The standing intent is written only once this window is really ON that
      // host's session. A hop can come up while the claim behind it does not (the
      // far side fails to bootstrap its agent), and the flag used to be written
      // before the ask: the next picker then named the host it had just dialled
      // over the file system it was still browsing — the reported transfer of the
      // same lie (「牛头不对马嘴」) by another route. No session, no intent: the
      // picker asks the host which machine the base is on and draws that.
      // the tunnel URL is the supervisor control channel; the API base is the
      // per-window session, decided by the main process
      const claimed = await switchBackendResolved();
      if (claimed) {
        localStorage.setItem("clutch_ssh_connected", "1");
        refreshPicker();
        return true;
      }
      // A HOP is not a SESSION. The shell's `ok` says the ssh hop came up; whether
      // this window got a session behind it is the claim's answer, and a claim can
      // come back with none (the far supervisor is not answering yet, the slot's
      // session could not be re-bound, another machine's session is in the way).
      // This used to report that as a successful connect: the picker folded, the
      // listing had nothing to ask, the intent flag was cleared — and the window
      // sat on the welcome bar with no verdict and no Retry, so the user's next
      // attempt did the same thing again (the field report: one failed connection,
      // then every connection fails until the app is restarted). The attempt did
      // not get there, so it says so, in the host's own words.
      localStorage.removeItem("clutch_ssh_connected");
      const why = await slotRefusal();
      // the store's half FIRST, the verdict LAST: renderConnSelector writes the
      // bar's line from the base it finds, so a redraw after the sentence would
      // replace it ("Not connected — no backend") and take the reason with it.
      // Same order as a failed move in connSwitch below.
      renderConnSelector();
      setFsConnectError(
        `connection failed: the tunnel is up but no session was started on ${host}` +
          (why ? ` — ${why}` : ""),
        statusEl,
        door
      );
      return false;
    } else {
      // There is no second route: the session is the far side's own agent
      // server, so a hop that came up but could not bootstrap has no API base
      // to point this window at. res.error is the bootstrap verdict (e.g. the
      // pylibs index 404) — never drop it: the bare "unreachable" hid a whole
      // class of supply-line failures behind a symptom.
      setFsConnectError(
        "connection failed: " + (res.error || "could not connect"),
        statusEl,
        door
      );
    }
  } catch (e) {
    setFsConnectError("connection failed: " + e.message, statusEl, door);
  } finally {
    // the door comes back FIRST. Everything below is chrome of the attempt's
    // own and must not be able to keep the window's door shut: that ordering is
    // the field report (a `finally` whose first statement threw left the page
    // answering "connecting…" to every press until the app was restarted).
    freeConnDoor(mine);
    syncConnConnect(); // the attempt is over, either door: no longer in flight, so the
    // folded bar reads its fold again — and a listing still outstanding (fsListing) keeps
    // that a WAIT rather than the welcome state, which is what kept the door from
    // flashing back the instant a connect succeeded (a popup failure never took the
    // bar's chrome, so there is nothing else on the bar to settle here)
  }
}

// ---- the tab's own load: the hop its file needs ------------------------------
//
// A tab whose file lives on a far machine cannot claim a session until the hop to
// that machine is up (slots.ts prepareTabMachine), so that hop IS a step of
// loading the tab — and it belongs in the tab's own loading bar, not behind a
// Connect button somewhere else.
//
// The tab's record is the intent. The user opened that file on that machine, the
// connect that got them there won, and the secret it typed is in the settings
// mirror (ssh_secrets) for the next dial — so this is a RECONNECT: one attempt,
// the cached secret first, and the password dialog only when the far side refuses
// that secret (a changed password, a host whose secret was never cached). A
// question asked while the tab is loading is still one press, and it is the ONLY
// press the user has to make: nothing here sends them to the picker to do it.
//
// REPORTS into the tab's own load (door "load", above) — the stage and the
// transfer's speed as the card's note, the fraction as the bar's first share of
// one whole load. The arithmetic belongs to pane.ts, which also continues that
// same bar with the replay (project.ts openInTab). Returns "" when the hop is up,
// or the sentence the tab's panel should carry.
//
// It does NOT switch this window's backend: that is the claim's business and the
// caller is about to make it (claimTab → the tab's own slot). Resolving the
// window's default session here would claim one for the window itself — a session
// nobody is looking at, which is what boot.ts exists to avoid.
export async function connectTabMachine(machine): Promise<string> {
  const host = machine && machine.host;
  const user = machine && machine.user;
  const port = Number((machine && machine.port) || 22);
  if (!host || !user) return ""; // nothing named: not this path's question
  if (!(window.clutchTunnel && window.clutchTunnel.connect)) {
    return "this shell cannot open an SSH tunnel";
  }
  if (connBusy) return "another connection is already in progress";
  // the tab's own card carries a load's verdict, so this attempt takes the door
  // with no sentence of its own (giveUpSentence)
  const mine = takeConnDoor(null);
  let up = false;
  try {
    // inside the attempt, like the picker's: a throw here must reach the finally
    setFsConnecting(host, null, "load");
    // `endpoint: true` — the shell names this hop after the machine, so a tab on
    // a second host gets the hop for THAT host instead of renaming the window's
    // own (tunnel-core: a pinned, named hop never renames — it is refused)
    let res = await window.clutchTunnel.connect({ host, user, port, endpoint: true });
    if (!res.ok && (res.code === "auth" || res.code === "auth-passphrase")) {
      // the cached secret did not authenticate (changed password, or none was ever
      // cached for this host): ask HERE, once, and let the host cache what wins so
      // the next boot needs no dialog at all
      // a question the USER answers is not a stalled attempt (see pauseConnDoor)
      pauseConnDoor();
      const pw = await showPasswordPrompt("Password / key passphrase for " + user + "@" + host);
      resumeConnDoor();
      if (!pw) return "connection cancelled";
      res = await window.clutchTunnel.connect({ host, user, port, password: pw, endpoint: true });
    }
    // the loser of a concurrent dial is not a failed connect (hopLandedFor)
    if (!res.ok && (await hopLandedFor(host, user, port))) res = { ok: true, url: null };
    if (res.ok) {
      upsertConn(host, user, port);
      localStorage.setItem("clutch_ssh_connected", "1");
      up = true;
      return "";
    }
    // No second route here: a tab whose FILE is on that machine needs the hop's
    // session, and there is no local stand-in for it. The honest verdict is this
    // attempt's own words.
    return "connection failed: " + (res.error || "could not connect");
  } catch (e) {
    return "connection failed: " + ((e && e.message) || e);
  } finally {
    // the door FIRST, and the pane's own report behind a guard: this finally runs
    // exactly when a tab's machine is going away, and a throw out of the pane's
    // code used to leave `connBusy` set for the life of the process — every later
    // connect on every machine then answered "connecting…" and never dialled
    const freed = freeConnDoor(mine);
    // Up: the bar keeps the hop's share and says what is happening now (the
    // session spawns, then the replay — project.ts continues the same bar). Down:
    // no bar at all, because the panel that carries the verdict takes the pane.
    try {
      paneHopSettled(up);
    } catch (e) {
      /* the pane is somebody else's state, and it is not allowed to wedge the door */
    }
    // the attempt's chrome is cleared only while it is still this page's: a newer
    // attempt's status element is not an older attempt's to blank
    if (freed || activeConnStatus === null) {
      activeConnStatus = null;
      activeDoor = "";
    }
    syncConnConnect();
  }
}


// and the new-connection popup's Connect — are attempts to BE on that host, and a
// window is on one host at a time. The ORDER of the two halves is the whole of
// connSwitch below, and the field moved it (report 2026-12-02): choosing
// fanshu@124.220.181.109:6001 while the window was working on
// ubuntu@124.220.181.109:22 killed the working hop FIRST and then sat in
// "Connecting" — the move was paid for before it had proved anything, and a dial
// that never answered took a connection that was fine with it.
//
// So a move no longer spends anything up front. The shell is asked to prove the
// target as its own hop (`clutchTunnel.switchTo`, the same dial and bootstrap as
// any connect) and gives up the old hop only once the new one has answered. The
// standing intent, the base, the listing, the ✓ and the working hop all survive a
// move that fails — which is why that failure no longer drops a stale base: there
// is nothing stale to drop, because nothing was spent.
//
// A shell that cannot do that still gets the drop-first move below, and for IT a
// failed move must leave no claim behind.
// The MOVE's one call into the shell, and the one thing it must do after it. The
// picker has no Disconnect button: this runs when the window goes to ANOTHER
// machine (or back to local), which the host treats as exactly that — one move,
// not every tab leaving. The shell's teardown is caller-managed and announces
// NOTHING (tunnel-lifecycle.ts stopTunnel(notify = false): the renderer asked, and
// re-claims in the same turn), which is right for the tunnel and wrong for the
// record this window keeps of it: `hopUpFor` (slots.ts) answers from the hop mirror
// while the cached-view decision is being made, and a machine that was just dropped
// would still be "up" there — so every tab on it takes the cached path and paints a
// transcript over a hop nobody serves. The mirror is only ever written from an
// ANSWER, so ask: the shell has one, now that the teardown has landed.
async function dropTunnel() {
  if (!window.clutchTunnel) return;
  try {
    await window.clutchTunnel.disconnect();
  } catch (e) {
    /* the host is gone or unreachable: the list below is still the honest one */
  }
  await refreshHopMirror();
}

export async function connSwitch(host, user, port, statusEl, door) {
  // a request with nothing to dial (or no engine to dial it with, or an attempt
  // already in flight) is not a move: the flow answers it in place, and the host
  // this window is on is left exactly where it is
  if (!host || !user || !window.clutchTunnel || connBusy) {
    return await handleSshConnect(host, user, port, statusEl, door);
  }
  const leaving = Boolean(localStorage.getItem("clutch_ssh_connected"));
  // MAKE-BEFORE-BREAK (see above). The intent is deliberately NOT cleared here: it
  // names the host this window is on, and that is still true until the move lands.
  // handleSshConnect writes it again from the claim behind the new hop — so a move
  // that fails leaves the picker's ✓, its listing and the working session alone.
  if (leaving && typeof window.clutchTunnel.switchTo === "function") {
    const ok = await handleSshConnect(host, user, port, statusEl, door, {
      dial: (cfg) => window.clutchTunnel.switchTo(cfg),
    });
    // WHICH hops are up is only known to the shell (`switchTo` stops the old one on
    // success, notifies nobody — tunnel-lifecycle's caller-managed teardown), and
    // the page answers `hopUpFor` from its own mirror of them: ask. Without this a
    // tab on the machine the window just left still reads "up" there and paints its
    // cached picture over a hop nobody serves (dropTunnel's note below).
    await refreshHopMirror();
    return ok;
  }
  if (leaving) {
    // the intent goes FIRST, so the teardown below is the user leaving on purpose
    // and is not announced as a lost session (backend-lifecycle.ts)
    localStorage.removeItem("clutch_ssh_connected");
    await dropTunnel();
  }
  const ok = await handleSshConnect(host, user, port, statusEl, door);
  if (!ok && leaving) {
    // the attempt may have left a partial dial (a hop the failure path could not
    // tear down): the move is over either way, so nothing of it may outlive the
    // verdict
    await dropTunnel();
    dropStaleBackend(); // API_BASE names a session whose forward died with the hop
    if (door === "popup") {
      // nothing of the popup's attempt is drawn on the picker: it folds, forgets
      // the old listing and shows the host it left as a choice again, while the
      // popup keeps the error that explains why the new host is not there
      refreshPicker();
    } else {
      // the bar's attempt owns the bar's verdict (its error, then Retry/Cancel):
      // redraw only the store's half — no ✓, and the host it left is a choice
      // again — and put the verdict back on top of the honest state
      const verdict = statusEl.textContent;
      renderConnSelector();
      statusEl.textContent = verdict;
    }
  }
  return ok;
}

// Connect — the user's own act. The picker has two doors onto it: choosing a host
// in the list (below), and pressing Connect while the body is folded — the welcome
// state, where the list's first entry (the host this device was last on) is one
// press away (connTarget() in conn-store.ts). connOnValue is the backend this
// window is already on, so a choice that does not move the window is not a dial.
export async function connConnect(v) {
  if (!v) return;
  if (v === connOnValue) {
    // The ✓ is the picker's memory of a connect; the tunnel's own target is the
    // fact. A window whose base moved off that host — a claim that fell back to a
    // session on THIS machine, a reconcile that adopted another one — still carries
    // the tick, and refusing the press here is what left the host undiallable: the
    // one entry the user needed was the one entry that did nothing. So the guard
    // asks the tunnel instead of the picker: still on it is not a dial, anywhere
    // else is (and `local` and the synthetic connected entry are no host at all).
    const t = sshTargetOf(v);
    if (!t || (await hopLandedFor(t.host, t.user, t.port, 0))) return;
  }
  if (v === "local") {
    if (localStorage.getItem("clutch_ssh_connected")) {
      // the standing intent goes FIRST: it names the host this window is leaving,
      // and it is the key the tunnel-end handler reads to tell a deliberate leave
      // from a loss (backend-lifecycle.ts). The disconnect below is caller-managed
      // and announces nothing by itself (tunnel-lifecycle's stopTunnel(notify =
      // false)) — the window re-claims THIS machine's session in the same turn —
      // but a hop that dies while the move is in flight must not arrive as
      // "lost the remote connection".
      localStorage.removeItem("clutch_ssh_connected");
      await dropTunnel();
    }
    // this machine's own session, by asking the host for it: with no session yet
    // the honest answer is still "not connected", never a guessed local port
    await switchBackendResolved();
    refreshPicker();
    return;
  }
  if (v.startsWith("ssh:") && !v.includes("__connected__")) {
    // switching: the standing intent and the tunnel it names are spent first, then
    // the new host is dialled (connSwitch owns both halves, and the failed move's
    // clean-up: see above)
    const t = sshTargetOf(v);
    if (!t) return;
    await connSwitch(t.host, t.user, t.port, connStatus, "bar");
  }
}
// The list's door: choosing a host connects to it, immediately — selection IS the
// dial (device report #4: the extra press the picker briefly required is gone).
// The selection the picker LANDS on is not a choice — a list of hosts opens on its
// first entry (conn-store.ts) and dials nothing, because only the user's own act
// fires this listener; the folded bar's Connect below spends that same entry.
connSelect.addEventListener("change", () => {
  updateConnConnect(); // the folded bar's Connect follows the new choice
  connConnect(connSelect.value);
});
// The folded bar's door: it dials what the picker holds (connTarget()), so it can
// never dial more than the list offers — an empty list leaves it with nothing.
$("#conn-connect").addEventListener("click", () => connConnect(connTarget()));

// new-connection popup (only shown when the user asks to add an SSH host)
export const connNewModal = $("#conn-new-modal");
export const connNewStatus = $("#conn-new-status");

export function openConnNew() {
  connNewHost.value = localStorage.getItem("clutch_ssh_host") || "";
  connNewUser.value = localStorage.getItem("clutch_ssh_user") || "";
  connNewPort.value = localStorage.getItem("clutch_ssh_port") || "22";
  connNewStatus.textContent = "";
  openModal(connNewModal);
  connNewHost.focus();
}
export function closeConnNew() {
  closeModal(connNewModal);
}
$("#conn-new").addEventListener("click", openConnNew);
$("#conn-new-cancel").addEventListener("click", closeConnNew);
$("#conn-new-connect").addEventListener("click", async () => {
  const host = connNewHost.value.trim();
  const user = connNewUser.value.trim();
  const port = connNewPort.value.trim() || "22";
  // the popup names a host exactly like the list does: a move, not a second
  // connection beside the one this window is on (see connSwitch)
  const ok = await connSwitch(host, user, port, connNewStatus, "popup");
  if (ok) closeConnNew(); // stay in the picker
});
dismissOnOverlayPress(connNewModal, closeConnNew);
connNewHost.addEventListener("keydown", (e) => {
  if (e.key === "Enter") $("#conn-new-connect").click();
});
$("#conn-retry").addEventListener("click", () => {
  if (lastConn)
    // the Retry is the bar's own press: lastConn is only ever set by a BAR attempt
    handleSshConnect(lastConn.host, lastConn.user, lastConn.port, lastConn.statusEl, "bar", {
      dial: lastConn.dial,
    });
});
$("#conn-cancel").addEventListener("click", async () => {
  localStorage.removeItem("clutch_ssh_connected");
  // the bar's Cancel belongs to the picker's own attempt (a popup attempt keeps
  // its verdict inside the popup), so no popup should be up here; closing one anyway
  // is the cheap guarantee that none is (closeModal returns early on a closed modal)
  closeConnNew();
  if (!IS_ANDROID) {
    // desktop only: "cancel" goes back to this machine's local session. There
    // is no local backend on the phone, so that path could only point the app
    // at 127.0.0.1:8890 — a port nothing there serves.
    await switchBackendResolved();
  }
  refreshPicker();
});
if (window.clutchTunnel && window.clutchTunnel.onProgress) {
  window.clutchTunnel.onProgress(updateConnProgress); // drive the connect progress bar
}
$("#ssh-pass-ok").addEventListener("click", () => {
  const pw = passInput.value;
  closeModal(passModal);
  if (state.passResolve) state.passResolve(pw);
  state.passResolve = null;
});
$("#ssh-pass-cancel").addEventListener("click", closePasswordPrompt);
dismissOnOverlayPress(passModal, closePasswordPrompt);
passInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") $("#ssh-pass-ok").click();
});
