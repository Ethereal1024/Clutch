// The wheel: a handler that raises `driving` puts it down on EVERY answer.
//
// 0.2.15 taught the phone's unified `run` the outage recovery, and the `catch`
// it wrapped around the drive took the `finally` with it: `inst.driving = true`
// was raised before the try and lowered only on a failure. A turn that ENDED
// NORMALLY therefore left the flag up for the life of the instance. From then
// on nothing in that tab could run again, and every symptom was downstream of
// one boolean:
//
//   * `run:state` answered `driven: true` about a turn nobody was stepping, so
//     the page's resume (render-events.ts resumeTurn) painted a finished session
//     "running" and returned without driving anything — "it came back running
//     and the conversation goes nowhere";
//   * the Run button's own entry point (`run:run`) met refuseIfDriving and
//     answered `run_active` before it touched the loop — "the message is never
//     sent", because the page keeps it in the box on that refusal and paints
//     "running" beside it;
//   * Stop lowered nothing either: stopAndFlush drives an idle fold, announces
//     idle, and the very next press meets the same stale flag. Only killing the
//     app cleared it, which is why it read as a session that had "become
//     running by itself".
//
// The desktop shell has always had the `finally` (ui/src/host/main.ts run:run),
// which is what makes this a leak rather than a design: the two shells write
// the same handler, and one of them forgot the closing bracket of the promise
// it makes to the page. So the rule is stated once, over both shells, per
// handler: every `driving = true` is lowered in a `finally`, after the raise.
"use strict";

const fs = require("fs");
const path = require("path");
const { check, summary, slicer } = require("./harness.js");

const ROOT = path.join(__dirname, "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");

// The run entry points of a shell, as [name, text] pairs. Two shapes, one idea:
// the desktop registers one `ipcMain.handle("run:x")` per door, the phone lists
// them as keys of its `clutchRun` object. Both are cut here so the assertions
// below can name the handler that broke the rule.
function handlers(name, src) {
  const out = [];
  if (name === "desktop") {
    const re = /ipcMain\.handle\("(run:[a-z]+)"/g;
    const marks = [];
    let m;
    while ((m = re.exec(src))) marks.push([m[1], m.index]);
    for (let i = 0; i < marks.length; i++) {
      const [key, at] = marks[i];
      const end = i + 1 < marks.length ? marks[i + 1][1] : src.length;
      out.push([key, src.slice(at, end)]);
    }
    return out;
  }
  // the phone: the handlers object of createAndroidHost
  const at = src.indexOf("clutchRun: {");
  check(at !== -1, "the phone's host has one handlers object for the run loop");
  const open = src.indexOf("{", at);
  const object = src.slice(open, slicer(src).bodyEnd(open));
  const keys = [...object.matchAll(/^ {6}([a-z]+): async \(/gm)].map((m) => [m[1], m.index]);
  check(keys.length > 0, "and it lists its run doors as keys");
  for (let i = 0; i < keys.length; i++) {
    const [key, start] = keys[i];
    const end = i + 1 < keys.length ? keys[i + 1][1] : object.length;
    out.push(["run:" + key, object.slice(start, end)]);
  }
  return out;
}

function main() {
  // ---- 1. both shells keep the promise, handler by handler ------------------
  const shells = [
    ["the phone's host", "phone", "android/host/src/android-host.ts", 4],
    ["the desktop's host", "desktop", "ui/src/host/main.ts", 4],
  ];
  for (const [label, shape, file, expected] of shells) {
    const all = handlers(shape, read(file));
    const driving = all.filter(([, body]) => /\.driving = true;/.test(body));
    // start, step, drive and the unified run: the four doors a wheel can come
    // through. A count that moved means a handler was added or removed, and the
    // rule below has to be looked at again rather than silently checking less.
    check(
      driving.length === expected,
      `${label}: ${expected} run entry points raise the wheel (found ${driving.length})`
    );
    for (const [key, body] of driving) {
      const raised = (body.match(/\.driving = true;/g) || []).length;
      const lowered = (body.match(/\.driving = false;/g) || []).length;
      check(raised === lowered, `${label} ${key}: raises the wheel ${raised}x and lowers it ${lowered}x`);
      const tail = body.match(/finally\s*\{[^}]*\.driving = false;/);
      check(Boolean(tail), `${label} ${key}: the lowering is in a finally — on every answer, not only on a failure`);
      if (tail) {
        check(
          body.indexOf(tail[0]) > body.indexOf(".driving = true;"),
          `${label} ${key}: and it closes the try the wheel was raised before`
        );
      }
    }
  }

  // ---- 2. the regression itself: the unified run puts it down ----------------
  // The phone's `run` handler is the one the Run button reaches. Named
  // separately so a failure here reads as the field report it came from.
  const phone = read("android/host/src/android-host.ts");
  const runAt = phone.indexOf("run: async (first, second) =>");
  const stateAt = phone.indexOf("state: async (first, second) =>", runAt);
  check(runAt !== -1 && stateAt > runAt, "the phone's host has a unified run handler followed by state");
  const handler = runAt === -1 ? "" : phone.slice(runAt, stateAt);
  check(/redriveAfterOutage\(/.test(handler), "it hands a failed drive to the recovery (0.2.15's change)");
  check(
    /\}\s*finally\s*\{[^}]*\.driving = false;/.test(handler),
    "and the recovery's catch did not cost it the finally: the wheel is lowered on the turn's own ending too"
  );

  // ---- 3. what ships is what was fixed --------------------------------------
  // The APK runs android/host/android-host.js (scripts/sync-android-host.sh
  // copies it into the assets), so the source above is only half the answer: a
  // compiled file without the finally would ship the bug anyway.
  const built = read("android/host/android-host.js");
  const builtAt = built.indexOf("run: async (first, second) =>");
  const builtState = built.indexOf("state: async (first, second) =>", builtAt);
  check(builtAt !== -1 && builtState > builtAt, "the compiled android-host.js has the same two handlers");
  const builtHandler = builtAt === -1 || builtState === -1 ? "" : built.slice(builtAt, builtState);
  check(
    /finally\s*\{[^}]*if \(inst\)\s*\n?\s*inst\.driving = false;/.test(builtHandler),
    "the compiled android-host.js the APK ships carries the finally too (node android/build-host.js)"
  );

  summary("run-wheel", "the wheel is put down on every answer, in both shells");
}

try {
  main();
} catch (e) {
  console.log("FAIL: the runner threw: " + ((e && e.stack) || e));
  process.exit(1);
}
