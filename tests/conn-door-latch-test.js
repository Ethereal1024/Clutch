// The connect DOOR (ui/src/renderer/conn-flow.ts) — the one latch whose failure
// outlives its cause.
//
// The field report: after a single disconnect, every later connect failed, on
// every host, and only a restart of the app brought it back. The cause was this
// door: `connBusy` is module state, the page answers every press with
// "connecting…" while it is held, and an attempt that never came back left it
// held for the life of the process.
//
// So the door is held by an ATTEMPT with a TOKEN and a CLOCK, and the checks
// below drive the real block out of the renderer source (no re-implementation):
// the window shrunk to milliseconds, the two things it calls stubbed.
//   * silence through the whole stall window gives the door back — and says so;
//   * any progress (a stage, an upload chunk, a gate) re-arms it, so a slow but
//     moving transfer is never killed;
//   * a question the user is answering (a password prompt) pauses it;
//   * only the owner may give it back: a late answer from an attempt already
//     given up on cannot shut a newer attempt's door.
//
// Run: node tests/conn-door-latch-test.js
"use strict";

const fs = require("fs");
const path = require("path");
const { check, summary, slicer } = require("./harness");

const SRC = fs.readFileSync(
  path.join(__dirname, "..", "ui", "src", "renderer", "conn-flow.ts"),
  "utf8"
);
const BLOCK_START = "const CONN_STALL_MS";
const BLOCK_END = "// What the page says when an attempt stops hearing";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The door block, out of the source, with its window shrunk. `setConnBusy` and
// `syncConnConnect` are the only two things it needs from the page.
const BLOCK = (() => {
  const a = SRC.indexOf(BLOCK_START);
  const b = SRC.indexOf(BLOCK_END);
  check(a > 0 && b > a, "the door block is where this test expects it");
  const block = SRC.slice(a, b);
  const field = /const CONN_STALL_MS = (\d+);/.exec(block);
  check(field && Number(field[1]) === 120000, "the window is the field's 120 s, got " + (field && field[1]));
  return block;
})();

function makeDoor(stallMs) {
  const block = BLOCK.replace(/const CONN_STALL_MS = \d+;/, "const CONN_STALL_MS = " + stallMs + ";");
  check(block !== BLOCK, "the test shrinks the window; the field's stays what it is");
  const state = { busy: null, opens: 0, syncs: 0 };
  const api = new Function(
    "setConnBusy",
    "syncConnConnect",
    block +
      "\nreturn { takeConnDoor, freeConnDoor, touchConnDoor, pauseConnDoor, resumeConnDoor };"
  )(
    (v) => {
      state.busy = v;
      if (v === false) state.opens += 1;
    },
    () => {
      state.syncs += 1;
    }
  );
  return Object.assign(api, { state });
}

async function main() {
  // 1. silence: the attempt gives the door back, exactly once, and says why
  {
    const d = makeDoor(30);
    const said = [];
    const mine = d.takeConnDoor(() => said.push("expired"));
    check(d.state.busy === true, "taking the door holds the window's busy gate");
    check(said.length === 0, "nothing is said while the attempt is young");
    await sleep(120);
    check(d.state.busy === false, "silence through the window opens the gate: the next press can DIAL");
    check(said.length === 1, "the page says the attempt was given up on — once");
    check(d.state.syncs === 1, "and re-reads its chrome, so the bar stops saying 'connecting'");
    check(d.freeConnDoor(mine) === false, "the late owner cannot free a door that is already free");
    check(d.state.opens === 1, "the gate is opened exactly once");
  }

  // 2. progress: an attempt that keeps reporting is never given up on
  {
    const d = makeDoor(40);
    const said = [];
    d.takeConnDoor(() => said.push("expired"));
    for (let i = 0; i < 6; i++) {
      await sleep(15);
      d.touchConnDoor();
    }
    check(said.length === 0 && d.state.busy === true,
      "a stage every 15 ms keeps the door held for four stall windows");
    await sleep(200);
    check(said.length === 1 && d.state.busy === false,
      "…and real silence from there still ends it");
  }

  // 3. a question the user is answering is not a stalled attempt
  {
    const d = makeDoor(30);
    const said = [];
    d.takeConnDoor(() => said.push("expired"));
    d.pauseConnDoor();
    await sleep(150);
    check(said.length === 0 && d.state.busy === true,
      "a password prompt on screen is not silence: the attempt keeps its door");
    d.resumeConnDoor();
    await sleep(15);
    check(said.length === 0, "the clock starts again when the answer comes, not before");
    await sleep(80);
    check(said.length === 1, "…and silence after the answer does end it");
  }

  // 4. the token: only the holder may open the door, so a late answer from an
  //    attempt already given up on cannot strand a newer one behind it
  {
    const d = makeDoor(60);
    const said = [];
    const first = d.takeConnDoor(() => said.push("first"));
    const second = d.takeConnDoor(() => said.push("second"));
    check(first !== second, "every attempt gets its own token");
    check(d.freeConnDoor(first) === false,
      "an older attempt's finally cannot shut a newer attempt's door");
    check(d.state.busy === true, "…and the newer attempt still holds the gate");
    await sleep(150);
    check(said.join(",") === "second",
      "only the newer attempt's own clock speaks, got " + JSON.stringify(said));
    check(d.state.busy === false, "the newer attempt's expiry is what opens the gate");
    check(d.freeConnDoor(second) === false, "its late finally opens nothing a second time");
  }

  // 5. the two call sites, as WRITTEN: the orderings that used to keep the door
  //    shut (chrome before the try, the pane's code before the release)
  {
    const { fnBody } = slicer(SRC);

    const popup = fnBody("handleSshConnect");
    const take = popup.indexOf("const mine = takeConnDoor(");
    const tryAt = popup.indexOf("try {", take);
    const chrome = popup.indexOf("setFsConnecting(");
    const free = popup.indexOf("freeConnDoor(mine)");
    check(take > 0 && tryAt > take && chrome > tryAt,
      "the popup's chrome runs INSIDE the attempt's try (a throw there cannot skip the finally)");
    check(free > chrome, "…and the door is given back in the finally");
    check(popup.slice(free).indexOf("syncConnConnect()") > 0,
      "the bar is re-read only after the door comes back");
    check(/pauseConnDoor\(\);[\s\S]{0,240}resumeConnDoor\(\);/.test(popup),
      "the password prompt pauses the clock and resumes it after the answer");

    const tab = fnBody("connectTabMachine");
    const tabTake = tab.indexOf("takeConnDoor(null)");
    const freed = tab.indexOf("freeConnDoor(mine)");
    const hop = tab.indexOf("paneHopSettled(up)");
    check(tabTake > 0 && tab.indexOf("setFsConnecting(") > tab.indexOf("try {", tabTake),
      "the tab's chrome runs inside the try too");
    check(freed > 0 && hop > freed,
      "the tab's door comes back BEFORE the pane's own report can throw");
    check(/try \{\s*paneHopSettled\(up\);\s*\} catch/.test(tab),
      "…and a throw out of the pane cannot escape the finally");
    check(/pauseConnDoor\(\);[\s\S]{0,240}resumeConnDoor\(\);/.test(tab),
      "…and its password prompt pauses the clock");

    const progress = fnBody("updateConnProgress").replace(/\/\/[^\n]*\n/g, "\n");
    check(/function updateConnProgress\([^)]*\) \{\s*touchConnDoor\(\);/m.test(progress),
      "every progress report pokes the clock before it paints");
  }

  summary("conn-door-latch");
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error("FAIL:", (e && (e.stack || e.message)) || e);
    process.exit(1);
  }
);
