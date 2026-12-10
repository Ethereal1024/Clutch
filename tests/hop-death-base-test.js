// The link died: the page must not keep a base the host has let go of.
//
// The field report (twice on the phone, the second time on 0.2.18): after the
// tunnel dropped, nothing could be sent any more, and there was no way to
// reconnect short of killing the app. Both halves were ONE stale fact: the page
// went on holding the session URL of a hop that had died. A send into it is
// refused ("no endpoint to claim on ... this build has no local mode"), and the
// picker draws "connected" from the same URL — so the ✓ sits on the host the user
// would redial, its Connect is greyed (`connTarget()` answers "" when the list
// already holds the connected entry), and choosing that entry fires no change.
//
// Three things have to stay true, and this runner holds all three:
//   * the HOST says it, in its own words, when a hop ends — a null base per slot
//     it released, on the phone (android-host.ts) and on the desktop (main.ts);
//   * the PAGE asks when it wakes, because a frozen renderer never hears a push —
//     and the answer drops only a base the host no longer holds (the real
//     reconcileOnWake, driven here against a stubbed host);
//   * the composer keeps a DOOR: the link pill, shown only when this page HAD a
//     base and has none, one press re-opens THIS tab (project.ts retryTab: dial the
//     machine the tab names, re-claim, replay) — never the file browser, which
//     would make the user find their own .clc in a listing again.
//
// Run: node tests/hop-death-base-test.js
"use strict";

const fs = require("fs");
const path = require("path");
const { check, summary, slicer, runnableSnippet } = require("./harness");

const ROOT = path.join(__dirname, "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");

const PHONE = read("android", "host", "src", "android-host.ts");
const PHONE_JS = read("android", "host", "android-host.js");
const DESKTOP = read("ui", "src", "host", "main.ts");
const LIFECYCLE = read("ui", "src", "renderer", "backend-lifecycle.ts");
const CONN_FLOW = read("ui", "src", "renderer", "conn-flow.ts");
const PROJECT = read("ui", "src", "renderer", "project.ts");
const INDEX = read("ui", "index.html");

// ---- 1. the host announces it -------------------------------------------------
//
// Both shells release the forwards of the hop that died and then tell the window
// which slots those were. The null base has to come AFTER the release (before it,
// the slot still has a URL and the announcement would be a lie), and it has to be
// per slot in the shape the pre-tabs renderer already reads: a bare null for the
// window's own slot, { slotId, url: null } for a tab.
function endBlock(src, marker, tail) {
  const a = src.indexOf(marker);
  check(a > 0, marker.slice(0, 60) + " … is where this test expects it");
  const b = tail ? src.indexOf(tail, a) : -1;
  if (tail) check(b > a, "…and the block it announces in ends at its tail marker");
  return src.slice(a, b > a ? b : a + 4000);
}

for (const [label, src] of [
  ["the phone's host", PHONE],
  ["the desktop's host", DESKTOP],
]) {
  const block = endBlock(src, "tunnel.onTunnelEnd(", null);
  const released = block.indexOf("releaseTunnelBackends(");
  const announced = block.indexOf("backend:base-changed");
  check(announced > released, label + ": the slots' bases are announced after their forward is released");
  check(
    /"backend:base-changed",\s*\w+\.slotId\s*\?\s*\{\s*slotId:\s*\w+\.slotId,\s*url:\s*null\s*\}\s*:\s*null/.test(
      block
    ),
    label + ": the announcement is a null URL per slot (a bare null for the window's own)"
  );
  // …and it is made for every slot the hop carried, not once for the window
  check(/for\s*\(const \w+ of \w+\)\s*\{[^}]*backend:base-changed/.test(block),
    label + ": every slot the hop carried is named, not just the window");
}

// the compiled phone host ships it (the APK runs android-host.js, not the .ts)
check(PHONE_JS.includes('"backend:base-changed", s.slotId ? { slotId: s.slotId, url: null } : null'),
  "the phone's COMPILED host carries the announcement (android/build-host.js output)");

// ---- 2. the page asks when it wakes -------------------------------------------
//
// The announced event is a push, and a frozen renderer (Android suspends the
// WebView while the engine keeps running) is not there to receive it: the bridge
// drops a frame with no client attached. So waking asks, and the answer is the
// host's — host-core's slotStatus, which claims nothing.
const fn = slicer(LIFECYCLE).fnBody("reconcileOnWake");
const runnable = runnableSnippet(fn + "\nmodule.exports = reconcileOnWake;");
const RECONCILE = new Function("module", "state", "activeSlotId", "dropStaleBackend",
  "refreshBrowsedMachine", "renderConnSelector", "window", runnable + "\nreturn module.exports;");

function makeWake({ base, status, askThrows = false, onAsk = null }) {
  const calls = { drop: 0, asks: 0, redraws: 0 };
  const state = { apiBase: base };
  const host = {
    clutchApi: {
      slotStatus: async () => {
        calls.asks += 1;
        if (onAsk) onAsk(state);
        if (askThrows) throw new Error("bridge is down");
        return typeof status === "function" ? status() : status;
      },
    },
  };
  const run = RECONCILE(
    { exports: null },
    state,
    () => "1",
    () => {
      calls.drop += 1;
      state.apiBase = null; // the real dropStaleBackend
    },
    async () => {},
    () => {
      calls.redraws += 1;
    },
    host
  );
  return { run, calls, state, reconcile: run() };
}

(async () => {
  const BASE = "http://127.0.0.1:51000";

  // the host still holds exactly this session: nothing to do, and no redraw
  let w = makeWake({ base: BASE, status: { claimed: true, remote: true, url: BASE + "/" } });
  check((await w.reconcile) === false, "a live claim on the same URL: the base stays");
  check(w.calls.drop === 0 && w.calls.redraws === 0, "a live claim drops nothing and redraws nothing");

  // the hop died under the page (releaseTunnelBackends detached the forward: the
  // claim is parked aside, so it answers with no URL at all)
  w = makeWake({ base: BASE + "/", status: { claimed: true, remote: true, url: null } });
  check((await w.reconcile) === true, "a claim with no URL (its hop is gone): the base is dropped");
  check(w.calls.drop === 1, "…through dropStaleBackend, once");
  check(w.calls.redraws === 1, "…and the picker is redrawn from the store (the ✓ and the greyed Connect are re-decided)");

  // no claim at all for this window: the session was released, the URL is a leftover
  w = makeWake({ base: BASE, status: { claimed: false, remote: false, url: null } });
  check((await w.reconcile) === true, "no claim for this slot: a leftover base is dropped");

  // a claim on ANOTHER URL: not the session on screen
  w = makeWake({ base: BASE, status: { claimed: true, remote: true, url: "http://127.0.0.1:52000" } });
  check((await w.reconcile) === true, "a claim on another session: the base on screen is not that one");

  // the host could not be asked: the last thing it said is still the best fact
  w = makeWake({ base: BASE, status: null, askThrows: true });
  check((await w.reconcile) === false, "an unaskable host drops nothing (no invention)");
  check(w.calls.drop === 0, "…not even once");

  // the page already has no base: waking is not a question, and must not ask
  w = makeWake({ base: null, status: { claimed: false } });
  check((await w.reconcile) === false, "a page with no base has nothing to reconcile");
  check(w.calls.asks === 0, "…and does not ask the host about a session it does not hold");

  // the base moved while the answer was in flight (a connect landed): the answer is
  // about a session nobody holds any more
  w = makeWake({
    base: BASE,
    status: { claimed: false, url: null },
    onAsk: (state) => {
      state.apiBase = "http://127.0.0.1:53000";
    },
  });
  check((await w.reconcile) === false, "a base that moved during the ask is not dropped by the old answer");

  // ---- registered on every platform's "running again" moment -------------------
  for (const event of ['"visibilitychange"', '"pageshow"', '"resume"']) {
    const at = LIFECYCLE.indexOf(event);
    check(at > 0 && LIFECYCLE.slice(at, at + 260).includes("reconcileOnWake"),
      "the page reconciles on " + event);
  }
  // …and the drop tells the page: the status bar and the composer's pill are painted
  // from this event, so a strip naming a dead port is the same lie as the picker's ✓
  const drop = slicer(LIFECYCLE).fnBody("dropStaleBackend");
  check(/state\.apiBase = null;[\s\S]*clutch:backend-changed[\s\S]*detail: null/.test(drop),
    "dropStaleBackend announces the null base (clutch:backend-changed) instead of going quiet");

  // ---- 3. the composer keeps a door -------------------------------------------
  check(/id="link-pill"/.test(INDEX), "the composer has a link pill (index.html #link-pill)");
  const pill = INDEX.indexOf('id="link-pill"');
  check(pill > 0 && INDEX.slice(pill - 300, pill + 600).includes("reconnect"),
    "…and it says what it is for in words");
  const sync = slicer(CONN_FLOW).fnBody("syncLinkPill");
  check(/linkHadBase && !state\.apiBase && !connBusy/.test(sync),
    "the pill shows only for a page that HAD a base and has none, and not mid-attempt");
  check(/state\.apiBase\) linkHadBase = true/.test(sync),
    "…so a boot with no base yet is not an alarm about a link that was never up");
  // The press is "this tab again, from the top" (project.ts retryTab), NOT the file
  // browser. 0.2.19 shipped the picker door and the device report was immediate:
  // 「它是直接接到重连设备，进入文件浏览器的，这导致我需要在文件浏览器中重新选中当前会话
  // 文件」. retryTab re-claims the session, which dials the machine the TAB names
  // (slots.ts autoConnect) and reports into the pane's own load card — the same route
  // a click on the tab runs — so coming back needs no listing and no second choice.
  const door = PROJECT.indexOf('document.getElementById("link-pill")');
  check(door > 0, "the pill's press is wired in project.ts, where the act lives");
  const handler = door > 0 ? PROJECT.slice(door, door + 700) : "";
  check(/retryTab\(tab\)/.test(handler) && /activeTab\(\)/.test(handler),
    "…and it runs retryTab on the active tab (the tab's own route: dial, re-claim, replay)");
  check(!/openFsBrowser/.test(handler),
    "…never the file browser: that lists OTHER projects and makes the user find this .clc again");
  check(!/openFsBrowser/.test(CONN_FLOW),
    "…and conn-flow keeps no opinion about what reconnecting means (visibility only)");
  const conn = slicer(CONN_FLOW).fnBody("syncConnConnect");
  check(/syncLinkPill\(\)/.test(conn),
    "the pill follows the same facts the bar's Connect does (one place decides both)");

  summary("hop-death-base", "all checks passed — a dead hop leaves a page that can reconnect");
})().catch((e) => {
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
});
