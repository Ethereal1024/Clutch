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
// There are TWO shells driving the loop — the desktop's (ui/src/host/main.ts,
// ipcMain) and the phone's (android/host/src/android-host.ts, the bridge server) —
// and this judgement is one thing, so it lives in one place: ui/src/host/outage.ts.
// That is not tidiness. 0.2.14 shipped the classifier AND the outage repair in the
// desktop shell only, and the fourth field test (a phone, 2026-12-09) came back
// with `[run] run failed: fetch failed` in the tunnel log and not one
// `re-binding and resuming the turn` — the recovery existed, in the other shell.
// A copy of this file is how that happens, so this test now demands there be none:
//
//   * no status, no code, network-shaped message (or a socket code that arrived as
//     the error's own code) → `no_session`, and the claim's dead forward is
//     dropped so the next claim re-binds the SAME session through the live hop;
//   * anything else — a status, or a code the loop set (project_mismatch,
//     run_elsewhere, run_active) — is the session's own verdict, kept word for
//     word, and nothing is dropped for it.
//
// The classifier and the repair are driven here from the REAL source, not
// re-implemented: both functions are sliced out of ui/src/host/outage.ts and run
// against a stub for the one thing they take from outside (the real NET_CODES /
// looksLikeNetwork come from ui/mirrors.js).
//
// Run: node tests/run-unreachable-test.js

const fs = require("fs");
const path = require("path");
const { check, summary, slicer, runnableSnippet } = require("./harness.js");

const ROOT = path.join(__dirname, "..");
const MAIN = fs.readFileSync(path.join(ROOT, "ui", "main.js"), "utf8"); // what runs (desktop)
const OUTAGE_RUNS = fs.readFileSync(path.join(ROOT, "ui", "outage.js"), "utf8"); // what runs (both)
const OUTAGE_SRC = fs.readFileSync(path.join(ROOT, "ui", "src", "host", "outage.ts"), "utf8");
const ANDROID_RUNS = fs.readFileSync(path.join(ROOT, "android", "host", "android-host.js"), "utf8"); // the phone
const EVENTS = fs.readFileSync(path.join(ROOT, "ui", "src", "renderer", "render-events.ts"), "utf8");
const { looksLikeNetwork, NET_CODES } = require(path.join(ROOT, "ui", "mirrors.js"));

// ---- 1. one classifier, and BOTH shells answer through it ----
check(/const outage = require\("\.\/outage"\);/.test(MAIN) && /outage\.classifyFailure\(err, \{/.test(MAIN),
  "the desktop's runFailure IS ui/src/host/outage.ts's classifier — it names the window, the forward and the log line, and decides nothing itself");
const sites = (MAIN.match(/return runFailure\(err, \{ winId: e\.sender\.id, slotId \}\)/g) || []).length;
check(sites === 5,
  "all five desktop run:* sends (start, step, drive, run, and the guarded stop path) answer a failed send through runFailure — no entry point keeps its own spelling of the code");
check(!/function unreachableSession|function resumeMove/.test(MAIN),
  "…and this shell keeps no copy of the classifier or of the resume rule: a copy is what let the phone ship without them");

// the phone: same module (resolved through useUI, the way every shared module
// reaches the app), same classifier at every entry point that can fail mid-turn
check(/outage = useUI\("outage\.js"\)/.test(ANDROID_RUNS) && /outage\.classifyFailure\(err, \{/.test(ANDROID_RUNS),
  "the phone's host answers failed runs through the same shared classifier — the field failure was read off THIS shell");
const phoneSites = (ANDROID_RUNS.match(/return runFailure\(err, slot(?:Id)?\)/g) || []).length;
check(phoneSites === 5,
  `the phone's five run entries (start, step, drive, run, state) answer a failed send through it (found ${phoneSites})`);
check(!/function unreachableSession|function resumeMove/.test(ANDROID_RUNS),
  "and it keeps no copy either: the copy the phone never had is the reason the freeze ended a turn on 0.2.14");
check((MAIN.match(/code: \(err && err\.code\) \|\| null/g) || []).length === 0 &&
  (ANDROID_RUNS.match(/code: \(err && err\.code\) \|\| null/g) || []).length === 0,
  "…and neither shell decides an error's code on its own any more: the classifier is the only place that can say a failure has no code");
check((OUTAGE_SRC.match(/code: \(err && err\.code\) \|\| null/g) || []).length === 1,
  "the one place that names an error's own code is the classifier's fallback, in the shared module");

// the repair, in the instance builder: a base whose forward carries no bytes is
// dropped and asked for once more through the live hop — in BOTH shells
for (const [who, src] of [["desktop", MAIN], ["phone", ANDROID_RUNS]]) {
  check(/if \(!unreachableSession\(err\)\)\s*throw err;/.test(src) ||
    /if \(!outage\.unreachableSession\(err\)\)\s*throw err;/.test(src),
    `the ${who}'s instance builder refuses to charge a transport failure to the turn: only a reachable-but-refusing session keeps its error`);
  check(/dropSlotForward\(/.test(src) && /re-binding its forward/.test(src),
    `…and it drops the forward that carried no bytes and re-claims once, so the run the user pressed for happens over the session that was there all along (${who})`);
}

// The page paints this code on the attempt's own row and concludes nothing past
// it: one failed call is not evidence that a session is gone (that fact is the
// host's, stated in the journal fold). It is still the right answer for the
// classifier to return — the window can say WHAT failed.
check(/addEvent\(\{ type: "final", status: "error", summary: "run failed: " \+ msg \}\)/.test(EVENTS),
  "the renderer turns this code into the attempt's own row, not a page-side verdict about the session");

// ---- 2. the classifier, driven from the real source ----
// The list itself lives in ui/mirrors.js (`NET_CODES`, beside the classifier that
// needs the same distinction), and outage.ts takes it from there — so the slice
// starts at that destructuring line and `mirrors` is a stub global below, exactly
// like the one thing the classifier touches.
const CLASSIFIER = slicer(OUTAGE_SRC).region("const { NET_CODES, looksLikeNetwork } = mirrors;", "classifyFailure");
check(/const \{ NET_CODES, looksLikeNetwork \} = mirrors;/.test(CLASSIFIER) && /function unreachableSession/.test(CLASSIFIER),
  "the runner found the classifier in ui/src/host/outage.ts — no paraphrase to drift from it");

let drops = [];
let logged = [];
// the stub the slice needs must exist BEFORE it is evaluated: it takes NET_CODES
// from `mirrors` at its first line
global.mirrors = { NET_CODES, looksLikeNetwork }; // the real list, from the same module
const api = (0, eval)(
  runnableSnippet(
    "(function () {" +
      CLASSIFIER +
      "\nreturn { unreachableSession, classifyFailure };\n})()"
  )
);
check(typeof api.unreachableSession === "function" && typeof api.classifyFailure === "function",
  "the classifier itself was sliced out of ui/src/host/outage.ts and is what runs below — no paraphrase to drift from it");

// the two things a shell hands it: how to drop this slot's forward, and how to
// write its own log line. Neither is a decision.
function reset() {
  drops = [];
  logged = [];
}
const where = () => ({
  dropForward: () => {
    drops.push("dropped");
    return true;
  },
  say: (line) => logged.push(String(line)),
});

// the reported failure, exactly: undici's TypeError carries no status and no code
reset();
let r = api.classifyFailure(new TypeError("fetch failed"), where());
check(r.ok === false && r.code === "no_session" && r.error === "fetch failed" && r.owner === null,
  "undici's bare `fetch failed` is answered as no_session — the session could not be reached, and the page can act on that");
check(drops.length === 1,
  "and the claim's dead forward is dropped for that slot, so the next claim does not hand the same port back");
check(logged.some((l) => /the session could not be reached: fetch failed/.test(l)),
  "…and the shell's log says which sentence arrived: a bare 'fetch failed' with no context is what made this take a session to find");

// the socket's other words, and a socket code that arrived as the error's own code
for (const err of [
  new Error("socket hang up"),
  new Error("read ECONNRESET"),
  Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:40563"), { code: "ECONNREFUSED" }),
]) {
  reset();
  r = api.classifyFailure(err, where());
  check(r.code === "no_session" && drops.length === 1,
    `"${err.message}" is still 'could not reach it' (a socket code is not a verdict about this turn)`);
}

// no forward named: still no_session, nothing to drop
reset();
r = api.classifyFailure(new TypeError("fetch failed"), { say: (l) => logged.push(l) });
check(r.code === "no_session" && drops.length === 0,
  "a caller with no slot to drop answers no_session and touches no claim — the base lookup that failed before any claim existed has nothing else to say");

// the session's own verdicts keep their word, and nothing is dropped for them
reset();
r = api.classifyFailure(
  Object.assign(new Error("this project is already open in another window"), { code: "project_mismatch" }),
  where()
);
check(r.code === "project_mismatch" && drops.length === 0,
  "a project_mismatch is the session answering (offer the read-only choice) — never a dead forward, so nothing is dropped");
reset();
r = api.classifyFailure(
  Object.assign(new Error("another window is driving this turn"), { code: "run_elsewhere", owner: "win-3" }),
  where()
);
check(r.code === "run_elsewhere" && r.owner === "win-3" && drops.length === 0,
  "run_elsewhere keeps its code and its owner: the page asks THAT window, and the claim it names is not touched");
reset();
r = api.classifyFailure(Object.assign(new Error("this window is already driving this turn"), { code: "run_active" }), where());
check(r.code === "run_active" && drops.length === 0,
  "run_active keeps its code too: a second wheel this window already has is not a lost session");

// a status is an answer about the request, not a dead socket
reset();
r = api.classifyFailure(Object.assign(new Error("conflict"), { status: 409 }), where());
check(r.code === null && drops.length === 0,
  "an error carrying an HTTP STATUS is left exactly as it was: the session (or a gateway) answered, so no code is invented and no forward is dropped");

// an ordinary failure is an ordinary failure
reset();
r = api.classifyFailure(new Error("the task is empty"), where());
check(r.code === null && r.error === "the task is empty" && drops.length === 0,
  "an ordinary failure keeps the page's inline path: no code, no dialog, no claim dropped");

check(api.classifyFailure(undefined).code === null && api.classifyFailure(null).code === null &&
  !api.unreachableSession(undefined),
  "nothing threw at the classifier is never a lost session");

// a shell that cannot drop its forward still answers (a dead claim is a worse
// answer than the sentence, but neither may throw in the way of the reply)
reset();
r = api.classifyFailure(new TypeError("fetch failed"), {
  dropForward: () => {
    throw new Error("no window here");
  },
  say: (l) => logged.push(l),
});
check(r.code === "no_session",
  "a forward that could not be dropped changes the next claim, never the answer the page gets");

// ---- 3. a turn whose session was REAPED mid-flight: resume it, don't bury it ----
//
// Field report, 0.2.13/0.2.14 on a real phone: platform freezes (8m 57s, 6m 37s,
// then 9m 3s and 13m 27s) with a turn open. The far session's 120 s lease lapsed
// while no beat could be sent, the supervisor reaped it, and the request that was
// in flight when the app was frozen came back "fetch failed" — answered at once,
// so there was no silence to charge to the platform (loop-watch had nothing to
// re-arm). The turn died with a sentence about the socket, and the user's only
// recovery was to close the app.
//
// The recovery the host already knew is applied to an OPEN turn: drop the dead
// forward, re-bind the claim, and continue the turn instead of re-opening it.
const REPAIR = slicer(OUTAGE_SRC).fnBody("redriveAfterOutage");
check(/function redriveAfterOutage\(/.test(REPAIR) && /if \(!unreachableSession\(err\)\)\s*return null;/.test(REPAIR),
  "the outage repair exists and is gated on the classifier: only a transport failure is an outage — an answer carrying a status is the session's verdict about the turn");
const order = [
  "inst.driving = false", // before the builder: it REUSES a driving instance
  "dropForward()", // the forward whose far side was reaped
  "await rebase()", // re-bind the claim to a live session
  "await ensure(payload)", // an instance on THAT base
  "fresh.driving = true",
  "resumeMove(await fresh.run.state())", // the log decides: drive or ask again
].map((s) => REPAIR.indexOf(s));
check(order.every((i) => i >= 0) && order.every((i, n) => n === 0 || i > order[n - 1]),
  "…and it performs the recovery in the only order that works: clear the driving flag, drop the forward, re-bind, rebuild — because both builders reuse a driving instance instead of rebuilding it on the new base");
check((REPAIR.match(/await rebase\(/g) || []).length === 1 && (REPAIR.match(/await ensure\(payload\)/g) || []).length === 1,
  "the attempt is made through ONE closure with one claim and one rebuild — not a loop over rebase calls, which would keep a turn waiting on a device that may not come back at all");
check((REPAIR.match(/await attempt\(\)/g) || []).length === 2 &&
  /if \(unreachableSession\(e\)\) throw e;/.test(REPAIR),
  "…and there are exactly TWO attempts: the first one, and one more only for a failure of the wire under it (a status is rethrown, never retried)");
// The thirteenth field test, 2026-12-14T08:27:45Z: the hop came back between the
// wait's last look and the claim, the claim was answered "no-route", and the repair
// gave up — ten seconds before the bootstrap opened the forward it would have
// needed. A refused claim is the wire's answer, so it is asked again on the same
// patience instead of being believed.
check(/const claimBase = async \(\): Promise<string \| null> =>/.test(REPAIR) &&
  /answered = await rebase\(\);/.test(REPAIR) &&
  /if \(answered\) return answered;/.test(REPAIR) &&
  /HOP_PATIENCE_MS \+ heldSince\(watch, startedAt\)/.test(REPAIR) &&
  /the tunnel did not hand this slot a session within/.test(REPAIR),
  "a claim the hop refuses is waited out on the hop's own patience (in engine time) and asked again — a claim nobody answered decided nothing about the turn");
check((REPAIR.match(/await claimBase\(\)/g) || []).length === 2 &&
  /refused\.claim = true;/.test(REPAIR) &&
  /the slot's claim was still refused under the turn: /.test(REPAIR),
  "…and a base handed back with no session is marked as the CLAIM's refusal, so the log never calls it a moved forward");
// The twelfth field test, 2026-12-14T07:14:08Z: four seconds into the recovery the
// ladder's own re-dial re-bound the slot and closed the forward the recovery held,
// so the resume's first write met `connect ECONNREFUSED 127.0.0.1:44851` — and the
// page drew the connection-lost dialog for a session that was serving. A port that
// refuses a connection never carried this turn.
check(/a newer dial re-bound it/.test(REPAIR) && /ensureSlotBackend|CURRENT base/.test(REPAIR),
  "…and the second attempt is told to claim again (the slot's CURRENT base), because what the slot holds now is the newer dial's forward");
check(!/dropForward\(\)/.test(REPAIR.slice(REPAIR.indexOf("await attempt()"))),
  "…without dropping what the slot holds now: the live forward is the newer dial's, and dropping it would close the base the turn is about to use");
check(/the session it was using was reaped/.test(REPAIR) && /the engine was not running for/.test(REPAIR),
  "and the tunnel log names what happened — the platform's silence (loop-watch's span) and the reaping — instead of a bare 'fetch failed'");

// The turn is RESUMED, never re-asked: run(task) appends the task as the turn's
// next user_message (ui/src/host/run.ts), so re-asking after a mid-turn outage
// would put the reader's sentence on the log twice. drive() continues what the log
// holds open — the same move the page makes by hand ("继续"). resumeMove is the
// whole rule, sliced from the real source.
const RESUME_MOVE = slicer(OUTAGE_SRC).fnBody("resumeMove");
check(/phase === "idle" \? "run" : "drive"/.test(RESUME_MOVE),
  "resumeMove's rule is one line: an idle log has nothing open to continue, anything else does");
const resumeMove = (0, eval)(runnableSnippet("(function () {" + RESUME_MOVE + "\nreturn resumeMove;\n})()"));
check(typeof resumeMove === "function", "the rule itself was sliced out of ui/src/host/outage.ts and is what runs below");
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

// The WIRE is not the repair, and that is the fifth field report (a phone,
// 0.2.14 installed; the log is quoted in ui/src/host/outage.ts): the turn died
// 2.3 s before the hop came back, and a claim made inside that window is refused
// for the redial alone — "the tunnel is not up" — which is no verdict about the
// turn. `untilServing` is that wait: bounded by the module's own patience,
// polled, and never a retry of the claim.
const SERVING = slicer(OUTAGE_SRC).fnBody("untilServing");
// the freeze accounting both waits are built on (engine time, not wall time)
const HELD = slicer(OUTAGE_SRC).fnBody("heldSince");
// the real duration formatting: every span the host writes goes through this
const DESCRIBE = slicer(fs.readFileSync(path.join(ROOT, "ui", "src", "host", "loop-watch.ts"), "utf8")).fnBody("describe");
check(/function untilServing\(/.test(SERVING) && /HOP_PATIENCE_MS/.test(SERVING) && /await sleep\(HOP_POLL_MS\)/.test(SERVING),
  "the wait for the wire is bounded by the module's patience constant and polls — a clock, not a retry of the repair");
check(/the tunnel is not serving this slot yet/.test(SERVING) &&
  /the tunnel is serving again/.test(SERVING) &&
  /the tunnel did not serve this slot again within/.test(SERVING),
  "…and the tunnel log says all three moments: the wait, the return, and the giving up");
// The TENTH field report: the patience was spent in wall time, so a freeze that
// covered the whole budget handed the wait back with its deadline already gone —
// the first look after the resume was the only look it ever took. A deadline that
// expired while the process was not running did not expire, so the budget is
// measured in ENGINE time: the loop is asked how much of the wait it was not
// running for, and that span is added back.
check(/while \(Date\.now\(\) < startedAt \+ HOP_PATIENCE_MS \+ held\(\)\)/.test(SERVING) &&
  /const held = \(\) => heldSince\(loop, startedAt\);/.test(SERVING) &&
  /typeof loop\.suspendedSince === "function"/.test(HELD),
  "the wait's deadline is the patience PLUS the span the host was not running for — a frozen budget is not spent");
check(/typeof loop\.suspendedSince === "function"/.test(HELD) && /ms = 0;/.test(HELD),
  "…and a wait with no watcher, or a watcher that cannot answer, gets its old wall-clock patience: no evidence is not evidence of a freeze");
check(/the engine was not running for \$\{loopWatch\.describe\(back - given\)\} of the wait/.test(SERVING),
  "…and the log says the span it was given back, in the one shape the host writes a duration in");
check(/if \(!\(await untilServing\(opts\.serving, say, watch\)\)\)\s*return null;/.test(REPAIR) &&
  REPAIR.indexOf("dropForward()") < REPAIR.indexOf("await untilServing(") &&
  REPAIR.indexOf("await untilServing(") < REPAIR.indexOf("await rebase()"),
  "the repair drops the dead forward, waits for the hop, and only then claims — so the ONE claim it makes is made on a wire that can carry it");
check(/untilServing\(opts\.serving, say, watch\)/.test(REPAIR) && /\{[^}]*\bwatch\b[^}]*\} = opts;/.test(REPAIR),
  "and the repair hands the wait the caller's own watcher, so the budget is measured against the process that was frozen");

function servingRunner({ patience = 120_000, step = 500, loop = "null" } = {}) {
  return (0, eval)(
    runnableSnippet(
      "(function () {" +
        // a fake clock, so the wait is driven in milliseconds of test time
        "let clock = 1000000; const Date = { now: () => clock };\n" +
        `const HOP_PATIENCE_MS = ${patience}; const HOP_POLL_MS = 4;\n` +
        `const sleep = () => { clock += ${step}; return Promise.resolve(); };\n` +
        // the real describe, sliced from ui/src/host/loop-watch.ts, so the log
        // line this asserts on is the one the host writes
        "const loopWatch = { describe: " + DESCRIBE + " };\n" +
        `const loop = ${loop};\n` +
        HELD +
        SERVING +
        // the watcher is handed over as the ARGUMENT, the way both shells hand it:
        // the parameter shadows anything named `loop` in this scope
        "\nreturn (s, y) => untilServing(s, y, loop);\n})()"
    )
  );
}

// The repair itself, driven from the real source: redriveAfterOutage with the
// classifier, the resume rule and the wait it is made of, and a stub for every
// one of the five things a shell supplies. What is being proved is a DISCIPLINE —
// one claim, one rebuild, one drive per attempt, and exactly two attempts, the
// second one only for a failure of the WIRE under the first.
function repairRunner() {
  return (0, eval)(
    runnableSnippet(
      "(function () {" +
        "const { NET_CODES, looksLikeNetwork } = globalThis.mirrors;\n" +
        `const RECENT_SPAN_MS = ${/const RECENT_SPAN_MS = ([^;]+);/.exec(OUTAGE_SRC)[1]};\n` +
        "const HOP_PATIENCE_MS = 1000; const HOP_POLL_MS = 1; const CLAIM_ASK_MAX_MS = 4;\n" +
        // a fake clock, so a claim that is refused is waited out in milliseconds of
        // test time instead of a second of the runner's own
        "let clock = 1000000; const Date = { now: () => clock };\n" +
        "const sleep = (ms) => { clock += Number(ms) || 1; return Promise.resolve(); };\n" +
        "const loopWatch = { describe: " + DESCRIBE + " };\n" +
        slicer(OUTAGE_SRC).fnBody("unreachableSession") +
        HELD +
        RESUME_MOVE +
        SERVING +
        REPAIR +
        "\nreturn redriveAfterOutage;\n})()"
    )
  );
}

// Both shells' mid-turn entry points go through it. The desktop's two are
// `run:drive` (the page's resume of a turn) and `run:run` (a message on the turn
// the fold still holds open); `run:start` opens a turn and is covered by the
// instance builder's own re-claim. The phone's three are step, drive and run —
// and it was `run` that carried the fourth field test's in-flight turn.
check((MAIN.match(/await redriveAfterOutage\(/g) || []).length === 2,
  "exactly the two desktop mid-turn entry points fall back to the repair — start is not one of them");
check(/const resumed = await redriveAfterOutage\(e\.sender, slotId, \{ mode: inst\.mode, project: inst\.project \}, inst, err\);/.test(MAIN) &&
  /if \(resumed\)\s*return resumed;/.test(MAIN) &&
  /const resumed = await redriveAfterOutage\(e\.sender, slotId, \{ mode: \(payload && payload\.mode\) \|\| got\.inst\.mode/.test(MAIN),
  "and both hand it the same claim the instance was built with, so the re-bound session is the same project (and the run path keeps the task it was asked with)");
const driveSite = MAIN.slice(MAIN.indexOf("await inst.run.drive()"), MAIN.indexOf("await inst.run.drive()") + 700);
check(/catch \(err\)/.test(driveSite) && /if \(resumed\)\s*return resumed;\s*throw err;/.test(driveSite),
  "a repair that could not finish rethrows the ORIGINAL error: the page then shows the real reason instead of an invented one");

const phoneSitesRepair = (ANDROID_RUNS.match(/await redriveAfterOutage\(/g) || []).length;
check(phoneSitesRepair === 3,
  `the phone's three mid-turn entries (step, drive, run) fall back to the repair (found ${phoneSitesRepair}) — the fourth field test failed in \`run\`, the one this shell never covered`);
// Both shells hand the recovery its wire gate, asked of the SLOT's own endpoint
// (`backendExecutor` → that executor's status, the same row the picker draws): a
// slot on a named machine must not be judged by another hop's health, and a slot
// with nothing claimed must not be held for an outage it cannot have.
const servingIn = (src, winExpr) =>
  new RegExp(
    "serving: \\(\\) => \\{\\s*const id = hostCore\\.backendExecutor\\(" + winExpr + ", slotId\\);\\s*if \\(!id\\)\\s*return true;\\s*const ex = executors\\.get\\(id\\);"
  ).test(src);
check(servingIn(MAIN, "wc\\.id"), "the desktop shell hands the repair its slot's own serving gate (wc.id) — no wait, no claim on a hop that is still dialling");
check(servingIn(ANDROID_RUNS, "window\\.id"), "the phone shell hands it the same gate (window.id): the ladder's redial is waited for, not charged to the turn");
// the compiled file puts `}` and `catch` on separate lines, so every spelling here
// has to tolerate the newline the bundler writes
const phoneRunHandler = ANDROID_RUNS.slice(
  ANDROID_RUNS.indexOf("run: async"),
  ANDROID_RUNS.indexOf("// the RESUME question")
);
check(/const result = await got\.run\.run\(task\);\s*return \{ ok: true, result \};\s*\}\s*catch \(err\) \{/.test(phoneRunHandler) &&
  /if \(resumed\)\s*return resumed;\s*throw err;/.test(phoneRunHandler) &&
  /catch \(err\) \{\s*return runFailure\(err, slotId\);/.test(phoneRunHandler),
  "the phone's `run` drives an open turn over a re-bound session, and rethrows the original error when the repair could not finish");
check(/run: async \(first, second\)/.test(phoneRunHandler) &&
  /mode: \(payload && payload\.mode\) \|\| \(inst && inst\.mode\)/.test(phoneRunHandler) &&
  /project: \(payload && payload\.project\) \|\| \(inst && inst\.project\)/.test(phoneRunHandler) &&
  /task,/.test(phoneRunHandler),
  "the phone hands the repair the same payload the press carried (mode, project, and the words, for the idle case)");

// The wait, driven from the real source. A gate that never comes up must end in
// "the turn was not resumed" — not in a turn resumed over a wire nobody checked —
// and a gate that comes up must be waited for, not raced.
async function wire() {
  let says = [];
  const say = (l) => says.push(String(l));
  const noGate = servingRunner();
  check((await noGate(null, say)) === true && says.length === 0,
    "a shell that supplies no gate gets the old behaviour: no wait, one attempt (the claim is the ask)");

  says = [];
  let asks = 0;
  const comesUp = servingRunner();
  const late = await comesUp(
    () => {
      asks += 1;
      return asks > 3; // the ladder needs three polls to re-bind the slot
    },
    say
  );
  check(late === true && asks === 4,
    "a hop that is still redialling is waited for: the claim is made on the ask after the wire came back, not on the failure");
  check(says.some((l) => /the tunnel is not serving this slot yet; waiting up to 120 s/.test(l)) &&
    says.some((l) => /the tunnel is serving again/.test(l)),
    "…and the tunnel log carries both moments, so the 3 s between the death and the resume are explainable afterwards");

  says = [];
  const never = servingRunner(); // 120 s of patience, 500 ms a poll
  const gone = await never(() => false, say);
  check(gone === false,
    "a wire that does not come back inside the patience is given up on — the wait is bounded, not a hang");
  check(says.some((l) => /the tunnel did not serve this slot again within 120 s; the turn was not resumed/.test(l)),
    "…and it says so instead of letting the claim's refusal stand in for the outage");

  says = [];
  const flaky = servingRunner();
  check((await flaky(() => { throw new Error("no status yet"); }, say)) === true,
    "a gate that cannot answer is not evidence of an outage: the claim is attempted, and the claim's own refusal is the answer");

  // The tenth field report, driven: 30 s of patience, each poll costing 5 s of
  // wall clock (six polls and the budget is gone), and a watcher that says 12 s
  // of the wait was spent frozen. The turn is resumed on the TENTH ask — 40 s of
  // wall clock later — because the frozen 12 s were never the wait's to spend.
  // Without the watcher the same run gives up after seven.
  const frozenLoop = "{ suspendedSince: (since) => (clock >= since + 12000 ? 12000 : 0) }";
  says = [];
  let frozenAsks = 0;
  const frozen = servingRunner({ patience: 30_000, step: 5_000, loop: frozenLoop });
  const survived = await frozen(() => { frozenAsks += 1; return frozenAsks > 9; }, say);
  check(survived === true && frozenAsks === 10,
    `a freeze inside the wait does not spend its patience: the turn is resumed after the span was given back (asks=${frozenAsks})`);
  check(says.some((l) => /the engine was not running for 12\.0s of the wait: the wire gets that time back/.test(l)),
    "…and the log names the span it was given back, so the extra 10 s are explainable afterwards");
  check(!says.some((l) => /did not serve this slot again within/.test(l)),
    "…and it is not reported as the wire's failure, because it was not the wire");

  says = [];
  let wallAsks = 0;
  const wallOnly = servingRunner({ patience: 30_000, step: 5_000 }); // the same run, no watcher
  check((await wallOnly(() => { wallAsks += 1; return wallAsks > 9; }, say)) === false && wallAsks === 7,
    `without a watcher the old budget stands: six 5 s polls and the wait is over (asks=${wallAsks}) — no evidence is not evidence of a freeze`);
}

// The repair, driven. The twelfth field report (2026-12-14T07:14:08Z) is the
// first case: the recovery was four seconds into its resume when the ladder's own
// re-dial re-bound the slot and closed the forward it had been handed, so the
// first write after the freeze met ECONNREFUSED — and the page drew the
// connection-lost dialog for a session that was serving.
async function repair() {
  const REFUSED = () =>
    Object.assign(
      new Error("POST http://127.0.0.1:44851/api/log: fetch failed <- connect ECONNREFUSED 127.0.0.1:44851"),
      { code: "ECONNREFUSED" }
    );
  const world = (behaviour, extra = {}) => {
    const w = { attempts: 0, says: [], ensures: 0, drops: 0, rebases: 0 };
    const inst = {
      driving: false,
      run: {
        state: async () => ({ phase: "driving" }),
        drive: async () => {
          w.attempts += 1;
          return behaviour(w.attempts, w);
        },
      },
    };
    const opts = {
      err: Object.assign(new Error("read ETIMEDOUT"), { code: "ETIMEDOUT" }),
      payload: { mode: "work", project: "/p.clc" },
      inst: { driving: true },
      say: (l) => w.says.push(String(l)),
      dropForward: () => {
        w.drops += 1;
        return true;
      },
      rebase: async () => {
        w.rebases += 1;
        return extra.rebase ? extra.rebase(w.rebases, w) : "/base-live";
      },
      ensure: async () => {
        w.ensures += 1;
        return extra.ensure ? extra.ensure(w.ensures, w, inst) : { inst };
      },
      serving: undefined,
      watch: extra.watch,
    };
    return { w, inst, opts };
  };

  // 1. a forward replaced under the attempt is not the turn's verdict
  {
    const { w, opts } = world((n) => {
      if (n === 1) throw REFUSED();
      return { steps: 3 };
    });
    const out = await repairRunner()(opts);
    check(out && out.ok === true && out.result && out.result.steps === 3,
      "a turn whose forward was replaced mid-resume is resumed on the next attempt: the wire moved, the turn did not fail");
    check(w.ensures === 2 && w.rebases === 2 && w.drops === 1,
      `…with exactly one more claim and one more rebuild, and nothing dropped for the second (ensures=${w.ensures}, rebases=${w.rebases}, drops=${w.drops}) — the slot's live forward is the newer dial's`);
    check(w.says.some((l) => /a newer dial re-bound it/.test(l)),
      "…and the log says why a turn that was already being driven was driven again");
    check(w.says.some((l) => /the turn was resumed after the outage/.test(l)),
      "…and the resume itself is the line every other recovery writes");
  }

  // 2. a status is the session's verdict: never retried, never re-driven
  {
    const { w, opts } = world(() => {
      throw Object.assign(new Error("another window is running this project"), { code: "run_elsewhere" });
    });
    const out = await repairRunner()(opts);
    check(out === null,
      "a refusal that carries a code is the session's verdict about the turn: the repair stops instead of putting a second wheel on somebody else's work");
    check(w.ensures === 1 && w.rebases === 1 && w.attempts === 1,
      `…after ONE attempt, with no second claim (ensures=${w.ensures}, rebases=${w.rebases}, attempts=${w.attempts})`);
    check(w.says.some((l) => /the turn could not be resumed \(another window is running this project\)/.test(l)) &&
      !w.says.some((l) => /newer dial/.test(l)),
      "…and it is reported as the verdict it is, without inventing a moved forward");
  }

  // 3. two attempts is the whole budget: the third refusal is the turn's
  {
    const { w, opts } = world(() => {
      throw REFUSED();
    });
    const out = await repairRunner()(opts);
    check(out === null && w.ensures === 2 && w.rebases === 2,
      `a wire that refuses twice is given up on: two attempts, never a loop (ensures=${w.ensures}, rebases=${w.rebases})`);
    check(w.says.filter((l) => /a newer dial re-bound it/.test(l)).length === 1,
      "…with one line about the forward moving, not one per attempt");
    check(w.says.some((l) => /the turn could not be resumed \(POST http:\/\/127\.0\.0\.1:44851/.test(l)),
      "…and the refusal that ended it is quoted, so the next report can be read without a session");
  }

  // 4. the thirteenth field test, 2026-12-14T08:27:45Z: the hop came back between
  //    the wait's last look and the claim, so the claim was answered "no-route" —
  //    and the repair gave up ten seconds before the bootstrap opened the forward
  //    it needed. A claim the wire refuses is waited out and asked again.
  {
    const { w, opts } = world(() => ({ steps: 1 }), {
      rebase: (n) => (n >= 3 ? "/base-live" : null), // refused twice, the forward comes
    });
    const out = await repairRunner()(opts);
    check(out && out.ok === true && out.result && out.result.steps === 1,
      "a claim the hop refuses twice is not believed: the turn is resumed once the forward is there — a claim nobody answered decided nothing about it");
    check(w.rebases === 3 && w.ensures === 1 && w.attempts === 1 && w.drops === 1,
      `…after three asks for a base and ONE rebuild/drive on the one that answered (rebases=${w.rebases}, ensures=${w.ensures}, attempts=${w.attempts}, drops=${w.drops}) — waiting for a claim is not a retry of the turn`);
    check(w.says.some((l) => /the turn was resumed after the outage/.test(l)),
      "…and the resume is the line every other recovery writes");
    check(!w.says.some((l) => /newer dial/.test(l)) && !w.says.some((l) => /could not be resumed|did not hand this slot a session/.test(l)),
      "…and nothing was reported as a verdict: no moved forward, no refusal, no giving up — the wait is not an event of its own");
  }

  // 5. …and the waiting is BOUNDED: a hop that never hands the slot a session
  //    ends on the same patience the wait for the wire gets, with a line that says
  //    the turn was not resumed. Never a loop on a dead device.
  {
    const { w, opts } = world(() => ({ steps: 1 }), { rebase: () => null });
    const out = await repairRunner()(opts);
    check(out === null && w.ensures === 0 && w.attempts === 0,
      `a claim refused for the whole patience ends the repair without ever rebuilding or driving (ensures=${w.ensures}, attempts=${w.attempts})`);
    check(w.says.some((l) => /the tunnel did not hand this slot a session within 1 s; the turn was not resumed/.test(l)),
      "…and it says so in the tunnel log, on the hop's own patience, instead of letting the last refusal stand in for the outage");
    check(w.says.filter((l) => /did not hand this slot a session/.test(l)).length === 1,
      "…once, not once per ask: the asks themselves are the claim's own lines");
  }

  // 6. …on the same engine-time accounting as the wait for the wire (the tenth
  //    field report): a span the host spent not running is given back to this
  //    deadline too, so a freeze does not end the asking.
  {
    const plain = world(() => ({ steps: 1 }), { rebase: () => null });
    await repairRunner()(plain.opts);
    // a span the watcher reports from its 50th ask on (monotone, the way a real
    // `suspendedSince` grows): the deadline moves out by exactly that span
    let handed = 0;
    const frozen = world(() => ({ steps: 1 }), {
      rebase: () => null,
      watch: { suspendedSince: () => (handed++ >= 50 ? 5000 : 0) },
    });
    await repairRunner()(frozen.opts);
    check(plain.w.rebases > 10 && frozen.w.rebases > plain.w.rebases,
      `a freeze inside the asking does not spend its patience: the frozen run asks again after the span was given back (plain=${plain.w.rebases}, frozen=${frozen.w.rebases})`);
    check(frozen.w.ensures === 0 && frozen.w.says.some((l) => /did not hand this slot a session within 1 s/.test(l)),
      "…and it still ends on the deadline, with the same one line — never resumed, never rebuilt against nothing");
  }
}

wire()
  .then(() => repair())
  .then(() => summary("run-unreachable"))
  .catch((e) => {
    console.error("run-unreachable: CRASH", e);
    process.exit(1);
  });
