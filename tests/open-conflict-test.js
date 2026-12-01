"use strict";

// The open-conflict panel: what a phone is told when an IDLE .clc refuses to
// open.
//
// A .clc is claimed by the RUN, never by the window looking at it (0.2.1), and
// agent/api/project.py's open path takes no lock at all — even a run in flight
// answers the open with "a run is active; wait for it to finish" (no
// project_open_conflict code). So a `project_open_conflict` on an OPEN can only
// come from an OLDER server: most often a remote machine that kept the pylibs
// payload the phone which installed it asked for, while the app on that phone
// was replaced. The field report — "Failed to open project: project is open in
// another window" on an idle file — is exactly that pairing, and the sentence is
// 1db4199^'s message, gone from this tree.
//
// This runner drives the REAL openFailureText/askBuild/describeHolder out of
// ui/src/renderer/project.ts against a stub fetch, so the panel names the build
// that answered (and the one act that replaces it) instead of repeating a
// sentence about a window that does not exist.
//
// Run: node tests/open-conflict-test.js

const fs = require("fs");
const path = require("path");
const { check, summary, slicer, runnableSnippet } = require("./harness.js");

const ROOT = path.join(__dirname, "..");
const project = fs.readFileSync(path.join(ROOT, "ui/src/renderer/project.ts"), "utf8");
const { fnBody } = slicer(project);

// the module-level names the sliced functions read (project.ts imports them)
globalThis.machineLabel = (m) => (m && (m.name || m.host)) || "the far machine";

for (const fn of ["describeHolder", "askBuild", "openFailureText"]) {
  (0, eval)(runnableSnippet(fnBody(fn)));
}

// ---- a fetch that answers /api/health however the scenario needs -------------
function serveHealth(behaviour) {
  globalThis.fetch = async (url, opts) => {
    check(/\/api\/health$/.test(url), "the build is asked at /api/health (" + url + ")");
    return behaviour(url, opts);
  };
}
const answering = (body, ok = true) => () => ({
  ok,
  status: ok ? 200 : 500,
  json: async () => body,
});

const conflict = (over) => Object.assign(
  Object.assign(new Error("project is open in another window"), {
    code: "project_open_conflict",
    owner: { pid: 4242, host: "region-46", since: 1700000000 },
  }),
  over || {}
);
const tab = { id: "t1", machine: { name: "region-46" } };

(async () => {
  // 1. every OTHER failure keeps the server's own words: this file must not
  //    rewrite what it does not understand
  let asked = 0;
  globalThis.fetch = async () => { asked++; throw new Error("should not ask"); };
  const plain = await openFailureText(new Error("not a .clc project file"), tab, "http://h:1");
  check(plain === "Failed to open project: not a .clc project file (on region-46)",
    "an ordinary failure is the server's sentence plus where it came from: " + plain);
  check(asked === 0, "no build is asked for a failure this app understands");

  // 2. the field report: conflict + a build that names an older release
  serveHealth(answering({ ok: true, in_flight: false, build: "0.1.55" }));
  const old = await openFailureText(conflict(), tab, "http://h:1");
  check(old.startsWith("Failed to open project: project is open in another window (on region-46)"),
    "the conflict keeps the server's own words: " + old);
  check(/Held by process 4242 on region-46/.test(old),
    "and who the older server thinks holds it, when it wrote a record");
  check(/claims a project only while a run is in flight, never for being open/.test(old),
    "it states this app's contract: the run claims, the window never does");
  check(/an older build \(build 0\.1\.55\)/.test(old),
    "it NAMES the build that answered — the fact the user can act on");
  check(/Reconnect to that machine/.test(old),
    "and the one act that replaces it");

  // 3. a server old enough to have no build field says so, and is not confused
  //    with one that did not answer
  serveHealth(answering({ ok: true, in_flight: false }));
  const anon = await openFailureText(conflict({ owner: null }), tab, "http://h:1");
  check(/no build named/.test(anon), "a reply with no build field says it names none: " + anon);
  check(!/Held by/.test(anon), "a holder that wrote no record is never invented");

  // 4. no answer at all is its own sentence (the forward may have died with
  //    the open), and the panel still explains the contract
  globalThis.fetch = async () => { throw new Error("Failed to fetch"); };
  const dead = await openFailureText(conflict(), tab, "http://h:1");
  check(/an older build \(asked, no answer\)/.test(dead),
    "a health that does not answer is reported as such, not as an old build: " + dead);
  check(/claims a project only while a run is in flight/.test(dead),
    "the contract is stated either way");

  // 5. askBuild itself: "" only for an ANSWER without the field, null otherwise
  serveHealth(answering({ ok: true, in_flight: false }));
  check(await askBuild("http://h:1") === "", "a session with no build field answers \"\"");
  serveHealth(answering({ ok: true, build: "0.2.4" }));
  check(await askBuild("http://h:1") === "0.2.4", "a session names its build");
  serveHealth(answering({ error: "bad" }, false));
  check(await askBuild("http://h:1") === null, "a non-200 is no answer");
  check(await askBuild("") === null, "no base asks nothing");

  // 6. bounded: a health that never answers cannot hold the pane
  let aborted = false;
  const t0 = Date.now();
  globalThis.fetch = (url, opts) => new Promise((resolve, reject) => {
    opts.signal.addEventListener("abort", () => { aborted = true; reject(new Error("aborted")); });
  });
  const hung = await askBuild("http://h:1");
  const spent = Date.now() - t0;
  check(hung === null && aborted, "a health that hangs is abandoned: " + spent + " ms");
  check(spent < 2500, "…inside the panel's own patience (" + spent + " ms)");

  // 7. the open path actually routes its failure text through it, and checks
  //    the open is still the reader's after the ask
  const open = fnBody("openInTab");
  check(/await openFailureText\(e, tab, base\)/.test(open),
    "openInTab builds its panel text from openFailureText");
  check(/const text = await openFailureText\(e, tab, base\);\s*\n\s*if \(isStale\(seq\)\) return null;/.test(open),
    "a reader that moved on while the build was asked gets no panel from the old open");
  check(!/"Failed to open project: " \+ e\.message/.test(open),
    "the old sentence-with-no-explanation is gone");

  // 8. the reported sentence is HISTORY, and the open path that must never
  //    produce it is pinned here: this tree cannot answer an open with a
  //    conflict at all, which is what makes the panel's diagnosis safe to say
  const lockSrc = fs.readFileSync(path.join(ROOT, "agent/core/project_lock.py"), "utf8");
  check(!/project is open in another window/.test(lockSrc),
    "the sentence from the field report is not this tree's lock message");
  check(/another window is running this project/.test(lockSrc),
    "the conflict says a RUN holds the project, never a window looking at it");
  const apiSrc = fs.readFileSync(path.join(ROOT, "agent/api/project.py"), "utf8");
  const openPath = apiSrc.slice(apiSrc.indexOf("def _project_open"), apiSrc.indexOf("def _open_stream_start"));
  check(openPath.length > 0 && !/project_open_conflict/.test(openPath),
    "POST /api/project/open has no conflict answer at all — an idle file opens everywhere");
  check(/NO LOCK IS TAKEN HERE/.test(apiSrc) && apiSrc.indexOf("NO LOCK IS TAKEN HERE") > apiSrc.indexOf("def _project_open"),
    "…and says so where the lock would have been taken");
  check(/"a run is active; wait for it to finish"/.test(openPath),
    "the one refusal an open still has (a run in flight) says what it is, with no code the panel would misread");

  summary("open-conflict");
})().catch((e) => {
  console.log("FAIL: the runner threw: " + (e && e.stack || e));
  process.exit(1);
});
