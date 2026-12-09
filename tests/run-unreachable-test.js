"use strict";

// A run that could not REACH its session is not a run that failed (the field
// report: connect to another device, then Run on the tab that was left behind —
// "run failed: fetch failed" over a session that was not there, with nothing the
// user could do about it).
//
// The failure was classified in the wrong place. node's fetch says only "fetch
// failed" (no status, no code — the socket's own words are in `cause`), the main
// process passed `code: null` through, ui/bridge-shim.js turned that null into
// "host_error", and the page drew it as a transcript line instead of raising the
// connection-lost dialog it already had. And the claim kept handing the same dead
// local port back, so every later Run and every Reconnect said the same thing.
//
// ui/main.ts now answers every run:* send through ONE classifier:
//   * no status, no code, network-shaped message (or a socket code that arrived as
//     the error's own code) → `no_session`, and the claim's dead forward is
//     dropped so the next claim re-binds the SAME session through the live hop;
//   * anything else — a status, or a code the loop set (project_mismatch,
//     run_elsewhere, run_active) — is the session's own verdict, kept word for
//     word, and nothing is dropped for it.
//
// The classifier is driven here from the REAL source, not re-implemented: both
// functions and the real `slotOf` are sliced out of ui/src/host/main.ts and run
// against stubs for the three things they touch (hostCore, tunnelLog, and the
// real looksLikeNetwork from ui/mirrors.js).
//
// Run: node tests/run-unreachable-test.js

const fs = require("fs");
const path = require("path");
const { check, summary, slicer, runnableSnippet } = require("./harness.js");

const ROOT = path.join(__dirname, "..");
const MAIN = fs.readFileSync(path.join(ROOT, "ui", "main.js"), "utf8"); // what runs
const MAIN_SRC = fs.readFileSync(path.join(ROOT, "ui", "src", "host", "main.ts"), "utf8");
const EVENTS = fs.readFileSync(path.join(ROOT, "ui", "src", "renderer", "render-events.ts"), "utf8");
const { looksLikeNetwork, NET_CODES } = require(path.join(ROOT, "ui", "mirrors.js"));

// ---- 1. every run:* entry point answers through the one classifier ----
const sites = (MAIN.match(/return runFailure\(err, \{ winId: e\.sender\.id, slotId \}\)/g) || []).length;
check(sites === 5,
  "all five run:* sends (start, step, drive, run, and the guarded stop path) answer a failed send through runFailure — no entry point keeps its own spelling of the code");
check((MAIN.match(/code: \(err && err\.code\) \|\| null/g) || []).length === 1,
  "…and the one place that still names an error's code is the classifier's own fallback: nothing else can decide that a failure has no code");

// the repair, in the instance builder: a base whose forward carries no bytes is
// dropped and asked for once more through the live hop
check(/if \(!unreachableSession\(err\)\)\s*throw err;/.test(MAIN) &&
  /hostCore\.dropSlotForward\(winId, slotId\)/.test(MAIN) &&
  /const again = await hostCore\.ensureSlotBackend\(wc, slotId\);/.test(MAIN) &&
  /if \(!again \|\| again === base\)\s*throw err;/.test(MAIN),
  "the instance builder drops the forward that carried no bytes and re-claims once, so the run the user pressed for happens over the session that was there all along");

// The page paints this code on the attempt's own row and concludes nothing past
// it: one failed call is not evidence that a session is gone (that fact is the
// host's, stated in the journal fold). It is still the right answer for the
// classifier to return — the window can say WHAT failed — but the door it used to
// open (the page's own "connection lost" dialog) is gone with the dialog.
check(/addEvent\(\{ type: "final", status: "error", summary: "run failed: " \+ msg \}\)/.test(EVENTS),
  "the renderer turns this code into the attempt's own row, not a page-side verdict about the session");
check(!/connectionLost\s*\(|connLost|conn-lost/.test(EVENTS),
  "and it announces nothing else: the fact 'this window has no session' is the host's to state");

// ---- 2. the classifier, driven from the real source ----
// `slotOf` is a one-line const arrow (not a function declaration), so it is lifted
// by its own line and the two functions by their bodies; they run together in one
// closure, which is how the file has them.
const SLOT_OF = (MAIN_SRC.match(/^const slotOf = .*$/m) || [""])[0];
check(/typeof slotId === "string"/.test(SLOT_OF),
  "the runner found the real slotOf — a slot id that is not a string is the window's default slot, and that rule is not restated here");
// The list itself lives in ui/mirrors.js now (`NET_CODES`, beside the classifier
// that needs the same distinction), and main.ts takes it from there — so the
// slice starts at that import line and `mirrors` is a stub global below, exactly
// like the two other things the classifier touches.
const CLASSIFIER = slicer(MAIN_SRC).region("const { NET_CODES } = mirrors;", "runFailure");
check(/const \{ NET_CODES \} = mirrors;/.test(CLASSIFIER) && /function unreachableSession/.test(CLASSIFIER),
  "the runner found the classifier in ui/src/host/main.ts — no paraphrase to drift from it");

let drops = [];
let logged = [];
// the stubs the slice needs must exist BEFORE it is evaluated: it takes NET_CODES
// from `mirrors` at its first line
global.mirrors = { NET_CODES }; // the real list, from the same module
const api = (0, eval)(
  runnableSnippet(
    "(function () {" +
      SLOT_OF +
      "\n" +
      CLASSIFIER +
      "\nreturn { unreachableSession, runFailure };\n})()"
  )
);
check(typeof api.unreachableSession === "function" && typeof api.runFailure === "function",
  "the classifier itself was sliced out of ui/src/host/main.ts and is what runs below — no paraphrase to drift from it");

global.hostCore = {
  dropSlotForward: (winId, slotId) => {
    drops.push([winId, slotId]);
    return true;
  },
};
global.tunnelLog = (line) => logged.push(String(line));
global.looksLikeNetwork = looksLikeNetwork; // the real one, shared with the mirror fallback

function reset() {
  drops = [];
  logged = [];
}

// the reported failure, exactly: undici's TypeError carries no status and no code
reset();
let r = api.runFailure(new TypeError("fetch failed"), { winId: 7, slotId: "tab-a" });
check(r.ok === false && r.code === "no_session" && r.error === "fetch failed" && r.owner === null,
  "undici's bare `fetch failed` is answered as no_session — the session could not be reached, and the page can act on that");
check(drops.length === 1 && drops[0][0] === 7 && drops[0][1] === "tab-a",
  "and the claim's dead forward is dropped for THAT slot, so the next claim does not hand the same port back");
check(logged.some((l) => /\[run\] the session could not be reached: fetch failed/.test(l)),
  "…and the tunnel log says which sentence arrived: a bare 'fetch failed' with no context is what made this take a session to find");

// the socket's other words, and a socket code that arrived as the error's own code
for (const err of [
  new Error("socket hang up"),
  new Error("read ECONNRESET"),
  Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:40563"), { code: "ECONNREFUSED" }),
]) {
  reset();
  r = api.runFailure(err, { winId: 7, slotId: "t" });
  check(r.code === "no_session" && drops.length === 1,
    `"${err.message}" is still 'could not reach it' (a socket code is not a verdict about this turn)`);
}

// no slot named: still no_session (the page must reconnect), nothing to drop
reset();
r = api.runFailure(new TypeError("fetch failed"));
check(r.code === "no_session" && drops.length === 0,
  "with no slot named there is no forward to drop, and the answer is still no_session — the base lookup that failed before any claim existed has nothing else to say");

// the session's own verdicts keep their word, and nothing is dropped for them
reset();
r = api.runFailure(
  Object.assign(new Error("this project is already open in another window"), {
    code: "project_mismatch",
  }),
  { winId: 7, slotId: "t" }
);
check(r.code === "project_mismatch" && drops.length === 0,
  "a project_mismatch is the session answering (offer the read-only choice) — never a dead forward, so nothing is dropped");
reset();
r = api.runFailure(
  Object.assign(new Error("another window is driving this turn"), {
    code: "run_elsewhere",
    owner: "win-3",
  }),
  { winId: 7, slotId: "t" }
);
check(r.code === "run_elsewhere" && r.owner === "win-3" && drops.length === 0,
  "run_elsewhere keeps its code and its owner: the page asks THAT window, and the claim it names is not touched");
reset();
r = api.runFailure(Object.assign(new Error("this window is already driving this turn"), { code: "run_active" }), {
  winId: 7,
  slotId: "t",
});
check(r.code === "run_active" && drops.length === 0,
  "run_active keeps its code too: a second wheel this window already has is not a lost session");

// a status is an answer about the request, not a dead socket
reset();
r = api.runFailure(Object.assign(new Error("conflict"), { status: 409 }), { winId: 7, slotId: "t" });
check(r.code === null && drops.length === 0,
  "an error carrying an HTTP STATUS is left exactly as it was: the session (or a gateway) answered, so no code is invented and no forward is dropped");

// an ordinary failure is an ordinary failure
reset();
r = api.runFailure(new Error("the task is empty"), { winId: 7, slotId: "t" });
check(r.code === null && r.error === "the task is empty" && drops.length === 0,
  "an ordinary failure keeps the page's inline path: no code, no dialog, no claim dropped");

check(api.runFailure(undefined).code === null && api.runFailure(null).code === null && !api.unreachableSession(undefined),
  "nothing threw at the classifier is never a lost session");

// the two answers a slot's default claim gets: "" and the tab's id both reach
// dropSlotForward through the file's own slotOf, never through a caller's spelling
reset();
api.runFailure(new TypeError("fetch failed"), { winId: 7 });
api.runFailure(new TypeError("fetch failed"), { winId: 7, slotId: 12 });
check(drops.length === 2 && drops[0][1] === "" && drops[1][1] === "",
  "a slot id that is not a string IS the window's default slot: one rule, in the one place that knows it");

// ---- 3. a turn whose session was REAPED mid-flight: resume it, don't bury it ----
//
// Field report, 0.2.13 on a real phone: two platform freezes (8m 57s, 6m 37s) with
// a turn open. The far session's 120 s lease lapsed while no beat could be sent,
// the supervisor reaped it, and the first request after the freeze met a forward
// whose far side was gone — "fetch failed", answered at once, so there was no
// silence to charge to the platform (loop-watch had nothing to re-arm). The turn
// died with a sentence about the socket, and the user's only recovery was to close
// the app.
//
// The recovery the host already knew is now applied to an OPEN turn: drop the dead
// forward, re-bind the claim, and continue the turn instead of re-opening it.
const REPAIR = slicer(MAIN).fnBody("redriveAfterOutage");
check(/async function redriveAfterOutage\(/.test(REPAIR) && /if \(!unreachableSession\(err\)\)\s*return null;/.test(REPAIR),
  "the outage repair exists and is gated on the classifier: only a transport failure is an outage — an answer carrying a status is the session's verdict about the turn");
const order = [
  "inst.driving = false", // before the builder: it REUSES a driving instance
  "hostCore.dropSlotForward(wc.id, slotId)", // the forward whose far side was reaped
  "hostCore.ensureSlotBackend(wc, slotId)", // re-bind the claim to a live session
  "ensureRunInstance(wc, slotId, payload)", // an instance on THAT base
  "fresh.driving = true",
  "resumeMove(await fresh.run.state())", // the log decides: drive or ask again
].map((s) => REPAIR.indexOf(s));
check(order.every((i) => i >= 0) && order.every((i, n) => n === 0 || i > order[n - 1]),
  "…and it performs the recovery in the only order that works: clear the driving flag, drop the forward, re-bind, rebuild — because ensureRunInstance reuses a driving instance instead of rebuilding it on the new base");
check((REPAIR.match(/dropSlotForward/g) || []).length === 1 && (REPAIR.match(/ensureSlotBackend/g) || []).length === 1,
  "one attempt, not a loop: a repair that retried would keep a turn waiting on a device that may not come back at all");
check(/the session it was using was reaped/.test(REPAIR) && /the engine was not running for/.test(REPAIR),
  "and the tunnel log names what happened — the platform's silence (loop-watch's span) and the reaping — instead of a bare 'fetch failed'");

// The turn is RESUMED, never re-asked: run(task) appends the task as the turn's
// next user_message (ui/src/host/run.ts), so re-asking after a mid-turn outage
// would put the reader's sentence on the log twice. drive() continues what the log
// holds open — the same move the page makes by hand ("继续"). resumeMove is the
// whole rule, sliced from the real source.
const RESUME_MOVE = slicer(MAIN_SRC).fnBody("resumeMove");
check(/phase === "idle" \? "run" : "drive"/.test(RESUME_MOVE),
  "resumeMove's rule is one line: an idle log has nothing open to continue, anything else does");
const resumeMove = (0, eval)(runnableSnippet("(function () {" + RESUME_MOVE + "\nreturn resumeMove;\n})()"));
check(typeof resumeMove === "function", "the rule itself was sliced out of ui/src/host/main.ts and is what runs below");
check(resumeMove({ phase: "idle" }) === "run",
  "an idle fold means the turn is over (or never opened): this caller has to ask again, and only it has the words");
for (const phase of ["driving", "waiting", "reading", "paused"]) {
  check(resumeMove({ phase }) === "drive", `a fold in "${phase}" is a turn still open on the log: it is DRIVEN, never re-asked`);
}
for (const state of [null, undefined, {}, { phase: null }, { phase: 7 }, "driving"]) {
  check(resumeMove(state) === null, `${JSON.stringify(state)} is no answer about the turn — and no answer is not an answer`);
}
check(/if \(!move \|\| \(move === "run" && !asked\)\)\s*return null;/.test(REPAIR),
  "a turn that is gone from the log is left to fail on its own error, and re-asking happens only when the caller brought the words");

// Both entry points that can be hit mid-turn go through it: `run:drive` (the page's
// retry of an attempt whose reply never landed) and `run:run` (another task on a
// turn the fold still holds open). `run:start` opens a turn and is already covered
// by the instance builder's own re-claim.
check((MAIN.match(/await redriveAfterOutage\(/g) || []).length === 2,
  "exactly the two mid-turn entry points fall back to the repair — start is not one of them");
check(/const resumed = await redriveAfterOutage\(e\.sender, slotId, \{ mode: inst\.mode, project: inst\.project \}, inst, err\);/.test(MAIN) &&
  /if \(resumed\)\s*return resumed;/.test(MAIN) &&
  /const resumed = await redriveAfterOutage\(e\.sender, slotId, \{ mode: \(payload && payload\.mode\) \|\| got\.inst\.mode/.test(MAIN),
  "and both hand it the same claim the instance was built with, so the re-bound session is the same project (and the run path keeps the task it was asked with)");
const driveSite = MAIN.slice(MAIN.indexOf("await inst.run.drive()"), MAIN.indexOf("await inst.run.drive()") + 700);
check(/catch \(err\)/.test(driveSite) && /if \(resumed\)\s*return resumed;\s*throw err;/.test(driveSite),
  "a repair that could not finish rethrows the ORIGINAL error: the page then shows the real reason instead of an invented one");

summary("run-unreachable");
