"use strict";

// WHICH session a reconcile is about, and what it may claim about it.
//
// Two device reports, one rule. Opening the file picker on a remote host listed
// THIS machine's files, and the remote .clc then would not open ("not a .clc
// project file"): the picker's reconcile asked the host for the WINDOW's session
// (slot "") — a claim of its own, which with a live tunnel and no URL answered a
// LOCAL session — and adopted the answer, moving the whole window off the machine
// its tab was still on. And the picker went on showing the host as connected:
// the same branch wrote the standing SSH intent for ANY adopted claim, including
// the local one it had just manufactured.
//
// So this runner drives the REAL app.ts hostSessionUrl and backend-lifecycle.ts
// claimedByTunnel / reconciledBackendUrl against stubs, and reads fs-browser.ts
// for the one call site that has to name a slot:
//   * the ask names the session it is for — a tab id when a tab asked, "" when
//     the window itself did (a boot, the welcome page);
//   * the standing intent is written only for a claim that really is the
//     tunnel's, and never on a host that cannot be asked;
//   * a claim that is not the tunnel's is still returned (the caller adopts what
//     the host actually holds) — what it may not do is call it a connection.
//
// Run: node tests/backend-reconcile-test.js

const { check, summary, slicer, uiModules, runnableSnippet } = require("./harness.js");
const fs = require("fs");
const path = require("path");

async function main() {
  const mods = uiModules();
  const src = (file) => {
    const m = mods.find((x) => x.file === file);
    if (!m) throw new Error("module not in the page's load order: " + file);
    return m.code;
  };
  const APP = src("app.ts");
  const LIFECYCLE = src("backend-lifecycle.ts");
  const PICKER = src("fs-browser.ts");
  // slots.ts is imported, not a step of the page's load order (uiModules lists the
  // side-effect chain), so its two leaf helpers are read from the tree directly
  const SLOTS = fs.readFileSync(path.join(__dirname, "..", "ui", "src", "renderer", "slots.ts"), "utf8");
  const { fnBody } = slicer(APP + "\n" + LIFECYCLE + "\n" + SLOTS);

  // ---- the page's stores, and the three facts the ask is made of ----
  const store = new Map();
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
  global.state = { apiBase: null, activeTabId: null, tabs: [] };
  global.SUPERVISOR_BASE = "http://127.0.0.1:8890";
  global.IS_ANDROID = false;

  let switches = 0;
  global.switchBackendResolved = async () => {
    switches++;
    return true;
  };

  // What the main process would answer. `asks` records the SLOT each ask was
  // made for, because that is the half that used to be wrong.
  const asks = [];
  let claim = { claimed: true, remote: true, url: "http://127.0.0.1:40555", target: null };
  let tunnel = { active: true, url: "http://127.0.0.1:41000" };
  global.window = {
    clutchApi: {
      baseUrl: async (slotId) => {
        asks.push(slotId === undefined ? "<undefined>" : String(slotId));
        return claim.url;
      },
      slotStatus: async (slotId) => {
        asks.push("status:" + (slotId === undefined ? "<undefined>" : String(slotId)));
        return { claimed: claim.claimed, remote: claim.remote, url: claim.url, target: claim.target };
      },
    },
    clutchTunnel: { status: async () => tunnel },
  };

  (0, eval)(fnBody("hostSessionUrl"));
  (0, eval)(fnBody("claimedByTunnel"));
  (0, eval)(fnBody("heldBase"));
  (0, eval)(runnableSnippet(fnBody("tabForSlot")));
  (0, eval)(fnBody("reconciledBackendUrl"));

  const reset = () => {
    store.clear();
    session.clear();
    asks.length = 0;
    switches = 0;
    claim = { claimed: true, remote: true, url: "http://127.0.0.1:40555", target: null };
    // the two holders a reconcile may compare against: the base on screen, and a
    // background tab's own (backend-lifecycle.ts heldBase). Storage is NOT one.
    global.state.apiBase = null;
    global.state.tabs = [];
    global.window.clutchApi.slotStatus = async (slotId) => {
      asks.push("status:" + (slotId === undefined ? "<undefined>" : String(slotId)));
      return { claimed: claim.claimed, remote: claim.remote, url: claim.url, target: claim.target };
    };
    tunnel = { active: true, url: "http://127.0.0.1:41000" };
  };

  // ---- 1) the ask names the session it is for ----
  reset();
  check((await hostSessionUrl("tab-7")) === "http://127.0.0.1:40555" && asks.join(",") === "tab-7",
    `the ask carries the slot it is about (asked for ${JSON.stringify(asks)})`);
  reset();
  await hostSessionUrl();
  check(asks.length === 1 && asks[0] === "",
    `and a window with no tab asks for the window's own session — the empty slot, not undefined (asked for ${JSON.stringify(asks)})`);
  reset();
  claim.url = "http://127.0.0.1:40556";
  check((await hostSessionUrl()) === "http://127.0.0.1:40556",
    "and the answer is the host's own, never a guess assembled here");
  check((await hostSessionUrl("tab-7")) === "http://127.0.0.1:40556" && asks.join("|") === "|tab-7",
    `a slot changes WHO is asked, not WHAT is answered (asked for ${JSON.stringify(asks)})`);

  // ---- 2) a reconcile asks that same slot, and adopts only what it is handed ----
  reset();
  global.state.apiBase = "http://127.0.0.1:39999"; // this window is on another session
  const target = await reconciledBackendUrl("tab-7");
  check(target === "http://127.0.0.1:40555",
    `the reconcile hands back the host's answer for that slot (got ${JSON.stringify(target)})`);
  check(asks[0] === "tab-7" && asks.includes("status:tab-7"),
    `both questions in it — the URL, and whether the claim is on another machine — are asked about the TAB (asked ${JSON.stringify(asks)})`);
  check(asks.every((a) => !a.endsWith("<undefined>")),
    "nothing in it is asked without a slot: an unnamed ask is the window's default session, which is the one that gets claimed");

  // ---- 2b) "is there anything to adopt?" is answered by the HOLDER ----
  // The comparison that decides this used to be against the last value written
  // into sessionStorage. A remembered string is a copy, and a copy gives the
  // wrong answer in both directions: it skips a base the window does not hold
  // (a reload, a page that forbids storage) and adopts one it already has. The
  // holders are state.apiBase and the tab's own base; storage is never asked.
  reset();
  global.state.tabs = [{ id: "tab-7", base: "http://127.0.0.1:40555" }];
  session.set("clutch_api_url", "http://127.0.0.1:39999"); // a stale copy, naming another base
  check((await reconciledBackendUrl("tab-7")) === null,
    "a tab already on the host's answer is not moved — and its own base is what says so, not the copy");

  reset();
  global.state.tabs = [{ id: "tab-7", base: "http://127.0.0.1:39999" }];
  session.set("clutch_api_url", "http://127.0.0.1:40555"); // the copy names the answer
  check((await reconciledBackendUrl("tab-7")) === "http://127.0.0.1:40555",
    "and a base the copy already named is still adopted: a stored string is not the window being there");

  reset();
  global.state.activeTabId = "tab-7";
  global.state.apiBase = "http://127.0.0.1:40555"; // the ACTIVE tab: the base on screen is its own
  check((await reconciledBackendUrl("tab-7")) === null,
    "the visible tab is answered by the base on screen (state.apiBase), which every switch moves");
  global.state.activeTabId = null;

  // ---- 3) the standing intent is written only for a claim that IS the tunnel's ----
  reset();
  global.state.apiBase = "http://127.0.0.1:39999";
  await reconciledBackendUrl("tab-7");
  check(store.get("clutch_ssh_connected") === "1",
    "a claim the host says is the tunnel's is the connection the picker may show");

  reset();
  global.state.apiBase = "http://127.0.0.1:39999";
  claim.remote = false; // the fallback: a session on THIS machine, tunnel still up
  const local = await reconciledBackendUrl("tab-7");
  check(local === "http://127.0.0.1:40555",
    `the local claim is still returned — the caller adopts what the host holds (got ${JSON.stringify(local)})`);
  check(!store.has("clutch_ssh_connected"),
    "but it is NOT written down as an SSH connection: the picker would tick a host this window is not on, " +
    "and refuse to dial it (connConnect) — the dead end the report came from");
  check(switches === 0,
    "and a local claim is not treated as a stale remote either: this branch neither dials nor falls back");

  reset();
  global.state.apiBase = "http://127.0.0.1:39999";
  claim.claimed = false; // nothing claimed for that slot
  await reconciledBackendUrl("tab-7");
  check(!store.has("clutch_ssh_connected"),
    "an unclaimed slot is not a connection either, whatever URL the host volunteered");

  // ---- 4) a host that cannot be asked is not a host to claim ----
  reset();
  global.state.apiBase = "http://127.0.0.1:39999";
  delete global.window.clutchApi.slotStatus;
  const noStatus = await reconciledBackendUrl("tab-7");
  check(noStatus === "http://127.0.0.1:40555" && !store.has("clutch_ssh_connected"),
    `a build with no slot:status still gets its base, and writes no intent it cannot check (got ${JSON.stringify(noStatus)})`);

  reset();
  global.state.apiBase = "http://127.0.0.1:39999";
  global.window.clutchApi.slotStatus = async () => {
    throw new Error("ipc went away");
  };
  check((await reconciledBackendUrl("tab-7")) === "http://127.0.0.1:40555" && !store.has("clutch_ssh_connected"),
    "and a throwing status is the same answer as a missing one: no connection is invented over an error");

  // ---- 5) nothing the page keeps stands in front of the ask ----
  // The exit's note used to veto a boot here (a window that had just dismissed a
  // "connection lost" dialog claimed nothing until told otherwise). That dialog
  // was the page concluding a session was gone; with the fact author back on the
  // host, a boot asks and is answered, so there is no note to read first — and no
  // stored copy that could answer instead of the host.
  reset();
  const hostFnSrc = fnBody("hostSessionUrl");
  check(!/connLostExitPending|localStorage|getItem/.test(hostFnSrc),
    "the ask consults no page-side note and no stored record: the host is the only author of 'is there a session'");
  check((await hostSessionUrl("tab-7")) === "http://127.0.0.1:40555" && asks.join(",") === "tab-7",
    "a boot's ask is made, and made for the slot it is about");
  asks.length = 0;
  check((await reconciledBackendUrl("tab-7")) !== null && asks[0] === "tab-7",
    "and the reconcile that names a slot goes to the same door, for the same slot");

  // ---- 6) the picker asks for ITS tab ----
  check(/import \{ activeSlotId \} from "\.\/slots";/.test(PICKER),
    "the picker names its tab the way the rest of the page does (slots.ts activeSlotId)");
  const openFn = slicer(PICKER).fnBody("openFsBrowser");
  check(/reconciledBackendUrl\(activeSlotId\(\)\)/.test(openFn),
    "and reconciles THAT slot: the picker browses the session of the tab it was opened from, so the ask " +
    "re-uses it instead of claiming the window's default session");
  check(!/reconciledBackendUrl\(\)/.test(openFn),
    "never the empty one: that call is what started a second session (this machine's, with no tunnel URL yet) " +
    "and adopted it under the tab's feet");
  check(/await refreshBrowsedMachine\(\)/.test(openFn) &&
    openFn.indexOf("refreshBrowsedMachine()") < openFn.indexOf("renderConnSelector()"),
    "and it asks WHICH machine that session is on before the picker's bar is drawn: the ✓ is the host's answer, " +
    "not the standing SSH record's");

  // The ask names the session it is for, and in the page's own load order there is
  // ONE of it: the window's (hostSessionUrl). A tab's claim is the other door, in
  // slots.ts (claimTab, with its own tab id).
  const APPALL = mods.map((m) => m.code).join("\n");
  check((APPALL.match(/window\.clutchApi\.baseUrl\(/g) || []).length === 1,
    "and the ask itself is still the only door to the host's session in that order: one call site, so the " +
    "supervisor sentinel is refused on every boot path");
  check(/window\.clutchApi\.baseUrl\(slot\)/.test(hostFnSrc),
    "and it passes the slot on instead of deciding which session a window means");

  // ---- 7) a stale flag does not send the reconcile to ANOTHER session ----
  // Same lie by another route. With one named hop per TAB (slots.ts) the window's
  // own tunnel can be down while the tab's session is up and remote; a stale
  // clutch_ssh_connected used to send this branch to switchBackendResolved() — the
  // WINDOW's default slot, which with no URL claims a session on THIS machine and
  // adopts it. That is how a picker opened on a remote tab listed this machine's
  // files, and how the whole window was moved off the tab's session.
  reset();
  tunnel = { active: false, url: "" }; // the window's own hop is not up...
  claim = {
    claimed: true,
    remote: true,
    url: "http://127.0.0.1:40555",
    target: { host: "region-46.seetacloud.com", user: "root", port: 31943 },
  };
  store.set("clutch_ssh_connected", "1"); // ...but the standing intent still names a host
  global.state.apiBase = "http://127.0.0.1:39999";
  const kept = await reconciledBackendUrl("tab-7");
  check(kept === "http://127.0.0.1:40555",
    `the reconcile hands back the TAB's own live remote session instead of claiming another (got ${JSON.stringify(kept)})`);
  check(switches === 0,
    "and nothing is switched behind the caller's back: no session of the window's own was manufactured");
  check(store.get("clutch_ssh_connected") === "1",
    "the standing intent is kept: the claim it stood for is still up, and still on that machine");
  check(asks.join(",") === "status:tab-7,tab-7",
    `and every question in it is about the TAB (asked ${JSON.stringify(asks)})`);

  reset();
  tunnel = { active: false, url: "" };
  store.set("clutch_ssh_connected", "1");
  global.state.tabs = [{ id: "tab-7", base: "http://127.0.0.1:40555" }]; // the tab already holds it
  check((await reconciledBackendUrl("tab-7")) === null && switches === 0,
    "a slot whose live claim is already the base is not moved at all");

  // the fallback is not gone — it is about the SLOT's claim, not the flag's word
  reset();
  tunnel = { active: false, url: "" };
  claim = { claimed: true, remote: false, url: "http://127.0.0.1:40555", target: null };
  store.set("clutch_ssh_connected", "1");
  check((await reconciledBackendUrl("tab-7")) === null && switches === 1,
    "a slot whose claim really is on THIS machine still falls back to the window's own session, once");
  check(!store.has("clutch_ssh_connected"),
    "and the flag that named a host nobody is on goes with it");

  // ---- 8) the picker's ✓ comes from the host, about the session it BROWSES ----
  // conn-store.ts draws the ✓ / the "Connected:" line from `browsedOn`, and this is
  // its only writer. It answers one question — WHICH machine is the session this
  // window's base is on — and records nothing when the answer is not about that
  // session: a moved base, an unaskable host or a remote with no name is no name to
  // tick (no ✓ is a smaller lie than a ✓ on the wrong machine).
  let noted = "<never asked>";
  global.noteBrowsedOn = (base, machine) => {
    noted = base ? { base: String(base), machine: machine || null } : null;
  };
  (0, eval)(runnableSnippet(fnBody("activeSlotId")));
  (0, eval)(runnableSnippet(fnBody("asMachine")));
  (0, eval)(runnableSnippet(fnBody("refreshBrowsedMachine")));
  global.state.activeTabId = "tab-7";

  reset();
  global.state.apiBase = "http://127.0.0.1:40555/";
  claim = {
    claimed: true,
    remote: true,
    url: "http://127.0.0.1:40555",
    target: { host: "region-46.seetacloud.com", user: "root", port: "31943" },
  };
  await refreshBrowsedMachine();
  check(noted && noted.base === "http://127.0.0.1:40555" && noted.machine &&
    noted.machine.host === "region-46.seetacloud.com" && noted.machine.user === "root" &&
    noted.machine.port === "31943",
    `the answer names the machine the browsed session is on, by its own name (got ${JSON.stringify(noted)})`);
  check(asks.join(",") === "status:tab-7",
    `asked about the tab the picker browses — and about nothing else (asked ${JSON.stringify(asks)})`);

  reset();
  global.state.apiBase = "http://127.0.0.1:40555";
  claim = { claimed: true, remote: false, url: "http://127.0.0.1:40555", target: null };
  await refreshBrowsedMachine("tab-7");
  check(noted && noted.machine === null,
    "a session on THIS machine is recorded as this machine (null), not as a host");

  reset();
  global.state.apiBase = "http://127.0.0.1:40555";
  global.window.clutchApi.slotStatus = async () => {
    // the base moves while the host is answering
    global.state.apiBase = "http://127.0.0.1:40556";
    return {
      claimed: true,
      remote: true,
      url: "http://127.0.0.1:40555",
      target: { host: "region-46.seetacloud.com", user: "root", port: "31943" },
    };
  };
  await refreshBrowsedMachine("tab-7");
  check(noted === null,
    "an answer about a session the window has already left is not recorded: the ✓ cannot move to the new base");

  reset();
  global.state.apiBase = "http://127.0.0.1:40555";
  claim = { claimed: true, remote: true, url: "http://127.0.0.1:40555", target: null };
  await refreshBrowsedMachine("tab-7");
  check(noted === null, "a remote with no named target is no name to tick either");

  reset();
  global.state.apiBase = "http://127.0.0.1:40555";
  delete global.window.clutchApi.slotStatus;
  await refreshBrowsedMachine("tab-7");
  check(noted === null, "and a host that cannot be asked records nothing: no ✓ is the safe half");

  summary("backend-reconcile");}

main().catch((e) => {
  console.error("FAIL:", (e && e.stack) || e.message || e);
  process.exit(1);
});
