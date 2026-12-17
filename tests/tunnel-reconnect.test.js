// Reconnecting to a remote that was already set up. Everything here comes from
// the field report: after a disconnect the client "kept installing the server"
// and could never get the session back ("only restarting the server helps").
//
// Two facts are pinned, and they fail independently:
//   1. the stop command must cover every spelling of the far-side server —
//      `python3 -m agent.supervisor` (the pylibs strategy) matches none of the
//      bundle binary names, and a survivor holding 8890 makes the replacement
//      die with "cannot bind … port in use" while the port still answers, so
//      every later attempt skips the install and dies at the health gate;
//   2. a remote whose VERSION already matches is NOT an install: it must not
//      announce one, and it must not stop/start anything.
// Run: node tests/tunnel-reconnect.test.js
//
// The bootstrap runs against a FAKE remote (its remoteExec/uploadFile and the
// artifact provider are swapped at the module seam): one little machine with a
// port, a version file, and a process table, so the decision path is exercised
// for real instead of being read off the source.

"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const Module = require("module");
const { EventEmitter } = require("events");
const { check, summary } = require("./harness");

// tunnelLog appends synchronously to $HOME/.clutch/tunnel.log; a few checks below
// read it back, because "where did it stop?" is the report these come from. HOME
// is redirected to a scratch dir FIRST, the way tests/tunnel-reverse-channel-test.js
// does: a runner that reads the log must not also scribble on the developer's own
// ~/.clutch/tunnel.log (it used to, and the real log became unreadable as field
// evidence for exactly that reason).
const SCRATCH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "clutch-reconnect-"));
process.env.HOME = SCRATCH_HOME;
if (process.platform === "win32") process.env.USERPROFILE = SCRATCH_HOME;

const TUNNEL_LOG = path.join(os.homedir(), ".clutch", "tunnel.log");

function tunnelLogText() {
  try {
    return fs.readFileSync(TUNNEL_LOG, "utf-8");
  } catch {
    return "";
  }
}

process.env.CLUTCH_TUNNEL_STOP_GRACE_MS = process.env.CLUTCH_TUNNEL_STOP_GRACE_MS || "250";

const UI_DIR = path.join(__dirname, "..", "ui");
const BOOTSTRAP = path.join(UI_DIR, "tunnel-bootstrap.js");
const BOOTSTRAP_SRC = fs.readFileSync(BOOTSTRAP, "utf8");
// the sources, not the build output: these assert on how the files are written
const CONNECT_SRC = fs.readFileSync(path.join(UI_DIR, "src", "host", "tunnel-connect.ts"), "utf8");
const LIFECYCLE_SRC = fs.readFileSync(path.join(UI_DIR, "src", "host", "tunnel-lifecycle.ts"), "utf8");
const HOST_CORE_SRC = fs.readFileSync(path.join(UI_DIR, "src", "host", "host-core.ts"), "utf8");

// ---- the fake far side ----
//
// rport: is anything bound to 8890, and does it answer /api/health? Those are
// different questions on purpose — the wedged survivor of an earlier session
// keeps the socket bound with nothing behind it.
const remote = {
  bound: false,
  serving: false,
  version: null, // the VERSION file, i.e. the install gate
  stubborn: false, // a process pkill cannot remove (another user's server)
  installFails: false, // the unpack-and-swap chain returns nonzero on the far side
  // can this far side tell whether its own port is bound at all? The field's GPU
  // box could not: no python3 to open a socket with and no `ss` to list with, so
  // the only answer the port question had was UNKNOWN.
  measurable: true,
  // does the start command actually bring a supervisor up? A start that runs and
  // leaves the port empty is the one failure the verdict has to carry by itself.
  startFails: false,
  // Does the far side's SHELL keep the start's channel open for as long as the
  // daemon lives? bash does — `cd X && nohup … &` backgrounds an AND-list, and
  // the subshell left holding the channel's stdout outlives the shell that ran
  // it. That is the field's 26 s: the start's exec returned when the SERVER
  // exited, not when it answered. `true` makes fakeRemoteExec model it.
  holdChannel: false,
  // What is RUNNING behind that port — the question a restart asks before its
  // pkill: `runs` sessions answered a run in flight, `doubt` session children
  // could not be asked whether one is, and `procfs: false` is a host this probe
  // cannot look at at all (a Mac, a BSD).
  runs: 0,
  doubt: 0,
  procfs: true,
  stopped: 0,
  started: 0,
  commands: [],
  // how many start execs the bootstrap asked for the MARKER (instead of for the
  // channel's close): 1 per start, and the number the field's failure was about
  untilCalls: 0,
  // how many times the far host was asked about its OWN port over the exec
  // channel (one per heal round): the count is what says how many rounds the
  // healer actually spent, instead of a race with the clock
  selfAsks: 0,
  reset({
    bound = false,
    serving = false,
    version = null,
    stubborn = false,
    installFails = false,
    measurable = true,
    startFails = false,
    holdChannel = false,
    runs = 0,
    doubt = 0,
    procfs = true,
  } = {}) {
    this.bound = bound;
    this.serving = serving;
    this.version = version;
    this.stubborn = stubborn;
    this.installFails = installFails;
    this.measurable = measurable;
    this.startFails = startFails;
    this.holdChannel = holdChannel;
    this.runs = runs;
    this.doubt = doubt;
    this.procfs = procfs;
    this.stopped = 0;
    this.started = 0;
    this.commands = [];
    this.untilCalls = 0;
    this.selfAsks = 0;
  },
};

// What the start command's LAST LINE says, and what starting it did to the fake
// world. Both exec shapes (wait-for-close and wait-for-marker) end with this, so
// the fake world is not the thing under test -- the shape the bootstrap asks for is.
function fakeStartAnswer(cmd) {
  if (/agent-supervisor|agent\.supervisor/.test(cmd) && cmd.includes("nohup")) {
    remote.started++;
    if (!remote.startFails) {
      remote.bound = true;
      remote.serving = true; // the freshly started supervisor answers
    }
  }
  const verdict = !remote.measurable
    ? "UNMEASURABLE"
    : remote.serving
    ? "SERVING"
    : remote.bound
    ? "WEDGED"
    : "DOWN";
  return { code: 0, stdout: `\n__CLUTCH_START__ ${verdict}\n`, stderr: "" };
}

function fakeRemoteExec(cmd) {
  remote.commands.push(cmd);
  // what the far host says is RUNNING behind its port — the restart's question,
  // asked before it pkills anything (see tunnel-bootstrap remoteRunsCmd). Answered
  // before the /api/health branch below: this command carries that path as text.
  if (cmd.includes("__CLUTCH_RUNS__")) {
    const said = remote.procfs ? `__CLUTCH_RUNS__ ${remote.runs} ${remote.doubt}` : "__CLUTCH_RUNS__ NOPROC";
    return Promise.resolve({ code: 0, stdout: said + "\n", stderr: "" });
  }
  // The start and the wait for its own port are ONE command now: the machine that
  // owns the port answers both, and its last line is the verdict. So the fake
  // executes that command as a world would — run the start, then say what a wait
  // loop would have found at the end of its budget.
  if (cmd.includes("__CLUTCH_START__")) {
    const answer = fakeStartAnswer(cmd);
    // A shell that holds the channel says nothing more until the daemon under it
    // dies -- and this fake's daemon never does. That is the field's shape exactly:
    // the server answered 0.7 s after the start and its exec returned 26 s later,
    // when the server reaped itself. So a call that waits for the CLOSE waits
    // forever, and only a call that reads the marker line gets an answer.
    if (remote.holdChannel) return new Promise(() => {});
    return Promise.resolve(answer);
  }
  if (cmd.startsWith("pkill")) {
    remote.stopped++;
    if (!remote.stubborn) {
      remote.bound = false;
      remote.serving = false;
    }
    return Promise.resolve({ code: 0, stdout: "", stderr: "" });
  }
  if (cmd.includes("ss -ltn")) {
    // the fallback probe: a far side with no python3 to open a socket with
    if (!remote.measurable) return Promise.resolve({ code: 0, stdout: "UNKNOWN\n", stderr: "" });
    return Promise.resolve({ code: 0, stdout: remote.bound ? "UP\n" : "DOWN\n", stderr: "" });
  }
  if (cmd.includes("socket") && cmd.includes("connect")) {
    remote.selfAsks++;
    return Promise.resolve({ code: 0, stdout: remote.bound ? "UP\n" : "DOWN\n", stderr: "" });
  }
  if (cmd.includes("/api/health")) {
    return Promise.resolve({ code: 0, stdout: remote.serving ? "200\n" : "DOWN\n", stderr: "" });
  }
  if (/agent-supervisor|agent\.supervisor/.test(cmd) && cmd.includes("nohup")) {
    remote.started++;
    remote.bound = true;
    remote.serving = true; // the freshly started supervisor answers
    return Promise.resolve({ code: 0, stdout: "", stderr: "" });
  }
  if (/^echo .* > .*VERSION/.test(cmd)) {
    remote.version = cmd.split("echo ")[1].split(" ")[0];
    return Promise.resolve({ code: 0, stdout: "", stderr: "" });
  }
  // the unpack-and-swap chain `pylibsInstallCmd` builds (it is the only command
  // that names the staging tree): what the far side answers there
  if (/pylibs\.stage/.test(cmd)) {
    return Promise.resolve(
      remote.installFails
        ? { code: 1, stdout: "", stderr: "tarfile.ReadError: not a gzip file\n" }
        : { code: 0, stdout: "", stderr: "" }
    );
  }
  return Promise.resolve({ code: 0, stdout: "", stderr: "" });
}

// The one command whose answer is a line: the fake answers with it whatever its
// shell would have done with the channel (holdChannel), because that is the point
// of the shape. A marker the command does not print is a caller bug, not silence.
function fakeRemoteExecUntil(cmd, marker) {
  remote.commands.push(cmd);
  remote.untilCalls++;
  if (!String(cmd).includes(String(marker))) {
    return Promise.reject(
      new Error(`fake remote: asked for ${marker}, which this command never prints`)
    );
  }
  return Promise.resolve(fakeStartAnswer(cmd));
}

let tarFetches = 0;
const fakeArtifacts = {
  platformTag: () => "linux-x86_64",
  hasLocalBundle: () => false,
  ensureBundle: () => Promise.reject(new Error("no bundle on this side")),
  // the gate's question: WHICH artifact this release ships — no bytes. On the
  // phone this is the few-KB release catalogue.
  resolvePyLibsVersion: () => Promise.resolve(VERSION),
  // the bytes, counted: a connect to a remote that already runs this version
  // must never ask for them (report #5 — the whole transfer used to happen
  // inside the "Checking remote server…" stage)
  ensurePyLibsTar: () => {
    tarFetches++;
    return Promise.resolve({ path: "/nowhere/pylibs.tar.gz", version: VERSION });
  },
};

const VERSION = "aaaaaaaaaaaaaaaa"; // 16 hex, exactly what the gate compares

let uploads = 0;
const fakeTunnelRemote = {
  remoteExec: fakeRemoteExec,
  // the start's own shape: the answer is the marker LINE, so the channel's fate
  // (held open by one shell, closed by another) is not part of the contract
  remoteExecUntil: fakeRemoteExecUntil,
  uploadFile: () => {
    uploads++;
    return Promise.resolve();
  },
  uploadFileViaExec: () => Promise.resolve(),
};

// Swap at the module seam: bootstrap's own imports of the ARTIFACTS, everything
// else (parseProbe, the commands, the decision) is the production code. The wire
// is a part of the bound tunnel now (ui/ssh-tunnel.js bind), not a require the
// bootstrap makes — a hop module reaches the wire through the instance it was
// attached to.
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (parent && parent.filename === BOOTSTRAP) {
    if (request === "./server-bundle") return fakeArtifacts;
  }
  return origLoad.apply(this, arguments);
};

const hop = require("../ui/ssh-tunnel").bind({ parts: { remote: fakeTunnelRemote } });
const { installServer, stopServerCmd, stopSupervisorCmd, startCommand, parseProbe } = hop.bootstrap;

const PROBE = {
  os: "Linux",
  arch: "x86_64",
  home: "/home/u",
  libc: "glibc",
  python: "3.12",
  installedVersion: VERSION,
};

// The probe the caller would have built from THIS remote: everything the fake
// box is asked about lives in the probe (the port check is only asked when the
// probe carries a python3), and the install gate reads the VERSION file the
// remote is currently holding — so it has to be derived, not fixed.
// `extra` is how a case says what the far side's TREE answered (the probe's
// `__TREE__` section); a case that says nothing about it is a remote whose tree
// answer never arrived, which the gate must not read as a broken tree.
function probeFor(extra) {
  return { ...PROBE, installedVersion: remote.version || "", ...(extra || {}) };
}

async function main() {
  // ---- 1. the stop command covers every spelling ----
  //
  // The patterns are read OUT of the real command, so this cannot drift from
  // what is shipped. Ordered so the comment in the source is not mistaken for
  // a pattern: every quoted pkill argument is a case.
  const stopCmd = stopServerCmd("pylibs");
  const patterns = [...stopCmd.matchAll(/pkill\s+(?:-\S+\s+)?-f\s+'([^']+)'/g)].map((m) => m[1]);
  check(patterns.length >= 4, `the stop command kills every server spelling (${patterns.length} patterns)`);

  const realWorld = {
    "bundle supervisor": "/home/u/.clutch-server/agent-supervisor --port 8890 --idle-timeout 25 --agent-cmd /home/u/.clutch-server/agent-server",
    "bundle session child": "/home/u/.clutch-server/agent-server --port 0",
    "pylibs supervisor": "python3 -m agent.supervisor --port 8890 --idle-timeout 25",
    "pylibs supervisor (prefixed interpreter)": "/usr/bin/python3 -m agent.supervisor --port 8890 --idle-timeout 25",
    "pylibs session child": "/usr/bin/python3 -m agent.server --port 0",
    "the nohup shell that started a pylibs supervisor":
      "bash -c cd /home/u/.clutch-server && nohup setsid env PYTHONPATH=site-packages python3 -m agent.supervisor --port 8890 --idle-timeout 25",
    "the pkill shell itself":
      "sh -c pkill -f '[a]gent-supervisor' 2>/dev/null; pkill -f '[a]gent\\.supervisor' 2>/dev/null; true",
    "pkill's own process": "pkill -f [a]gent-supervisor",
    "an unrelated process": "/usr/bin/python3 -m agent.tools.inst --workspace /home/u/proj",
  };
  for (const [what, cmdline] of Object.entries(realWorld)) {
    const hit = patterns.some((p) => new RegExp(p).test(cmdline));
    const want = !["the pkill shell itself", "pkill's own process", "an unrelated process"].includes(what);
    check(hit === want, `stop patterns ${want ? "match" : "spare"} ${what}`);
  }
  // the pylibs spelling is the one the shipped command was missing: it must be
  // in the list on its own, not merely covered by `agent.server` (which is a
  // different module, and `agent.server` does not match "agent.supervisor")
  check(
    patterns.includes("[a]gent\\.supervisor"),
    "the pylibs supervisor spelling is killed by name"
  );
  check(
    /pkill -9 -f/.test(stopServerCmd("pylibs", "-9")),
    "the escalation signal reaches pkill (-9) when SIGTERM is not enough"
  );

  // The restart/recovery path must stop ONLY the supervisor: a session child
  // owns its live session and survives the control plane being replaced. The
  // full stop (children included) is left to reinstall, where the binary and
  // tree actually change.
  const supCmd = stopSupervisorCmd("pylibs");
  const supPatterns = [...supCmd.matchAll(/pkill\s+(?:-\S+\s+)?-f\s+'([^']+)'/g)].map((m) => m[1]);
  check(supPatterns.length >= 2, `the supervisor-only stop covers both supervisor spellings (${supPatterns.length})`);
  for (const [what, cmdline] of Object.entries(realWorld)) {
    const isSupervisor = /supervisor/.test(cmdline) && !/pkill/.test(cmdline);
    const hit = supPatterns.some((p) => new RegExp(p).test(cmdline));
    check(hit === isSupervisor, `supervisor-only stop patterns ${isSupervisor ? "match" : "spare"} ${what}`);
  }
  check(
    /pkill -9 -f/.test(stopSupervisorCmd("pylibs", "-9")),
    "the supervisor-only stop escalates to pkill -9 too"
  );

  // ---- the remote log survives the session that died in it ----
  //
  // The failure worth reading is the one the PREVIOUS session died of, and a `>`
  // redirect erases exactly that at the moment someone reconnects to look: the
  // remote supervisor appends, so the file is a history of attempts rather than
  // the last one (agent/procmgr/stdio.py stamps each line with its clock, which
  // is what makes several attempts in one file readable).
  for (const strategy of ["bundle", "pylibs"]) {
    const cmd = startCommand(strategy, "/home/u");
    check(
      cmd.includes(">>/tmp/clutch-server.log 2>&1") &&
        !/[^>]>\/tmp\/clutch-server\.log/.test(cmd),
      `${strategy}: the remote log is appended to, never truncated`
    );
  }

  // ---- 1b. the start reports its own verdict, on its own machine ----
  //
  // "did the server I just started answer?" is a question about the FAR port, so
  // it is asked THERE: one exec — the start, then a wait loop — whose last line is
  // the verdict. The client used to ask the port itself forty times over the very
  // wire that had just carried an install, and "no answer yet" became "it did not
  // come up", after which it went looking in the log and in `ps` for a reason it
  // had already been told. A slow link could pass for a slow server that way, and a
  // fast server for a link that timed out.
  const { startWaitCmd, parseStartVerdict } = hop.bootstrap;
  const wait = startWaitCmd(PROBE);
  check(wait.includes("__CLUTCH_START__ SERVING"), "the start waits on the far side and reports SERVING");
  check(
    /UNMEASURABLE/.test(wait) && /WEDGED/.test(wait) && /DOWN/.test(wait),
    "…and says WEDGED, DOWN or UNMEASURABLE — a port it cannot measure is not a failure"
  );
  check(
    parseStartVerdict("chatter\n__CLUTCH_START__ serving\n") === "SERVING",
    "the verdict is read off the LAST marker, case-insensitively"
  );
  check(
    parseStartVerdict("") === "" && parseStartVerdict("__CLUTCH_START__ nonsense") === "",
    "…and an absent or unreadable report is no verdict at all"
  );

  // ---- 1c. the start's answer is a LINE, not the shell letting go ----
  //
  // The field's regression, twice over. `cd X && nohup … &` backgrounds the whole
  // AND-list, so in bash — what sshd runs for a login user — a subshell survives
  // as the daemon's parent holding the exec channel's stdout. The start's exec then
  // returns when the SERVER exits, not when it answers: the phone read "SERVING"
  // 26 s late, at the supervisor's own idle exit, opened its forward onto an empty
  // port and said "nothing is listening on the far side's 127.0.0.1:8890 (its
  // server is not running) — reconnect". 0.2.5 survived it because its start had a
  // 10 s budget and gave up first; 0.2.7 waits for the answer.
  //
  // The fake far side below is that shell: with holdChannel its start exec NEVER
  // settles. Only a client that reads the marker line can come back at all, so
  // this check fails outright if the bootstrap ever waits for the close again.
  remote.reset({ version: VERSION, holdChannel: true });
  const startAsked = Date.now();
  const held = await Promise.race([
    installServer(probeFor(), { force: "pylibs", progress: () => {} }).then((r) => ({
      ...r,
      ms: Date.now() - startAsked,
    })),
    new Promise((r) =>
      setTimeout(
        () =>
          r({
            ok: false,
            error:
              "the start's exec never came back: the client is waiting for the far side's shell " +
              "to let go of a channel the daemon it started still holds",
          }),
        3000
      )
    ),
  ]);
  check(
    held.installed === true,
    `a start whose channel the far shell holds open still connects (got: ${held.error || "ok"})`
  );
  check(
    typeof held.ms === "number" && held.ms < 3000,
    `…and at once, not when the daemon dies (${held.ms} ms, deadline 3000)`
  );
  check(
    remote.started === 1 && remote.untilCalls === 1,
    `…after one start, read for its marker exactly once (started ${remote.started}, marker reads ${remote.untilCalls})`
  );

  // ---- 1d. the daemon holds no part of the channel ----
  //
  // The client fix reads the answer early whatever the shell does; this is the
  // other half, and the one that makes the CLOSE honest too: the daemon is started
  // inside a subshell whose own fds point at the log, so no writer of the channel
  // outlives the shell. It has to run under bash — dash collapses the subshell away
  // (that is why no test on this repo's /bin/sh ever saw the delay) — and the
  // CONTROL below is the same daemon without the parentheses, which is the shape
  // that held the field's channel for 26 s.
  const bash = ["/bin/bash", "/usr/bin/bash", "/usr/local/bin/bash"].find((f) => fs.existsSync(f));
  if (!bash) {
    check(true, "no bash on this box: the shell that holds the channel cannot be exercised here");
  } else {
    const { spawn } = require("child_process");
    const { detachDaemon } = hop.bootstrap;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clutch-detach-"));
    const log = path.join(dir, "daemon.log");
    // how long the START's stdout stays open, in ms — EOF, or the kill that says
    // it never came. Read a pipe exactly as remoteExec reads the channel.
    const channelMs = (script, killAtMs) =>
      new Promise((resolve) => {
        const t0 = Date.now();
        let settled = false;
        let out = "";
        const child = spawn(bash, ["-c", script], { stdio: ["ignore", "pipe", "pipe"] });
        const done = (hung) => {
          if (settled) return;
          settled = true;
          clearTimeout(killer);
          resolve({ ms: Date.now() - t0, hung, out });
        };
        const killer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch (e) {
            /* already gone */
          }
          done(true);
        }, killAtMs);
        child.stdout.on("data", (d) => (out += d));
        child.stderr.on("data", (d) => (out += d));
        child.on("close", () => done(false));
      });

    // the daemon answers ONLY after the shell has gone, which is the question the
    // exec asks: "is the far side still running my command?"
    const wrappedMark = path.join(dir, "wrapped");
    const bareMark = path.join(dir, "bare");
    const wrapped = await channelMs(
      `cd ${dir} && ${detachDaemon(`sh -c 'sleep 1.2; echo alive >> ${wrappedMark}'`, log)}`,
      3000
    );
    check(
      !wrapped.hung && wrapped.ms < 700,
      `a start's channel closes when the shell is done, not when the daemon dies (${wrapped.ms} ms under bash)`
    );
    const bare = await channelMs(
      `cd ${dir} && sh -c 'sleep 1.2; echo alive >> ${bareMark}' >>${log} 2>&1 </dev/null &`,
      3000
    );
    check(
      bare.ms > 900,
      `…and the control: without the parentheses the same daemon holds the channel for its whole life ` +
        `(${bare.ms} ms, the daemon slept 1200) — the field's 26 s is that, at full length`
    );
    await new Promise((r) => setTimeout(r, 1500));
    check(
      fs.existsSync(wrappedMark),
      "…while the daemon the shell released keeps running: this is a detach, not a kill"
    );
  }
  for (const strategy of ["bundle", "pylibs"]) {
    check(
      /(^|&& )\( nohup setsid /.test(startCommand(strategy, "/home/u")),
      `${strategy}: the daemon is started inside the subshell (the only form whose exec returns)`
    );
  }

  // a start that ran and left the port empty: the failure sentence is the start's
  // own report — not a state this side inferred from a silence it timed itself
  remote.reset({ version: VERSION, startFails: true });
  const noStart = await installServer(probeFor(), { force: "pylibs", progress: () => {} });
  check(noStart.ok === false, "a start that leaves nothing listening fails the install");
  check(
    /the start command reported DOWN/.test(noStart.error || ""),
    `…and says what the start reported (got: ${noStart.error})`
  );
  check(remote.started === 1, "…after exactly one start");

  // ---- 2. a remote that already runs our version is not an install ----
  uploads = 0;
  tarFetches = 0;
  remote.reset({ bound: true, serving: true, version: VERSION });
  const progress = [];
  const already = await installServer(probeFor(), {
    force: "pylibs",
    progress: (s) => progress.push(s),
  });
  check(already.installed === true, "an up-to-date remote installs nothing and reports success");
  check(!progress.includes("install"), "…and never announces 'Installing remote server…'");
  check(remote.stopped === 0 && remote.started === 0, "…and neither stops nor restarts the server");
  check(uploads === 0, "…and uploads nothing");
  check(tarFetches === 0, "…and never fetches the pylibs tar: the check is a check (report #5)");

  // ---- 2b. a port we cannot MEASURE is started, not assumed to be running ----
  //
  // The field's second failure (region-46.seetacloud.com, 2026-11-24, seven
  // attempts): a remote with no python3 and no `ss`, holding the version we ship,
  // whose supervisor had reaped itself after its last session (`--idle-timeout
  // 25`). Every reconnect asked its port, got UNKNOWN back from the fallback
  // probe, read that as "already running" — and skipped the start, which is the
  // only place in this client that ever starts it. All seven then died at the
  // health gate with "backend not reachable on the remote host", over an install
  // that was intact and a port that was empty. An unmeasurable port must be
  // STARTED: a start when one is already running is refused by the far side's own
  // bind and costs nothing, while a skipped start cannot be recovered anywhere.
  remote.reset({ bound: false, serving: false, version: VERSION, measurable: false });
  const unmeasured = await installServer(probeFor({ python: "" }), { force: "pylibs", progress: () => {} });
  check(unmeasured.installed === true, "an unmeasurable remote still connects");
  check(
    remote.started === 1,
    "…because its server is STARTED, not assumed to be running (the field's deadlock: nothing was ever listening)"
  );
  check(remote.stopped === 0, "…and nothing is stopped: an unmeasured port is not proved to be wedged");
  // …and the sentence at the gate, when it does fail, says which of the two
  // machines is the casualty (tunnel-connect's health gate asks the far side over
  // exec, the path the failed forward does not share).
  const gateAt = CONNECT_SRC.indexOf('waitForServer("http://127.0.0.1:" + localPort');
  const gate = gateAt > 0 ? CONNECT_SRC.slice(gateAt, gateAt + 2400) : "";
  check(
    gate.includes("remoteServingState(state.lastProbe"),
    "a failed health gate asks the FAR SIDE about its own port before it blames one machine"
  );
  check(
    /far === "SERVING"/.test(gate) && /forwarded port never answered/.test(gate),
    "…and its verdict names the wire when the far side is serving, not a server the user would restart for nothing"
  );

  // ---- 3. a bound port with nothing behind it is replaced ----
  remote.reset({ bound: true, serving: false, version: VERSION });
  const wedged = await installServer(probeFor(), { force: "pylibs", progress: () => {} });
  check(wedged.installed === true, "a wedged survivor (bound, not answering) is cleared and the server comes up");
  check(remote.stopped >= 1, "the wedged process is stopped");
  check(remote.started === 1, "exactly one replacement is started");
  check(uploads === 0, "replacing a wedged survivor is not an install: nothing is uploaded");

  // ---- 4. a version mismatch IS an install, and it says so ----
  uploads = 0;
  tarFetches = 0;
  remote.reset({ bound: true, serving: true, version: "bbbbbbbbbbbbbbbb" });
  const stages = [];
  const stale = await installServer(probeFor(), { force: "pylibs", progress: (s) => stages.push(s) });
  check(stale.installed === true, "a remote running another version is installed over");
  check(stages.includes("install"), "…and that IS announced as an install");
  check(remote.stopped >= 1, "…which stops the old server first");
  check(remote.started === 1, "…and starts the new one");
  check(uploads === 1, "…after one artifact upload");
  check(tarFetches === 1, "…and the tar is fetched exactly once, for that install");
  check(
    stages.indexOf("install:fetch") > stages.indexOf("install") && stages.includes("install:upload"),
    "…with its own 'Preparing remote server…' stage between the announcement and the upload"
  );
  check(remote.version === VERSION, "…and the VERSION gate file is rewritten");

  // ---- 5. a process we cannot kill is reported, not looped on ----
  remote.reset({ bound: true, serving: true, version: "bbbbbbbbbbbbbbbb", stubborn: true });
  const stuck = await installServer(probeFor(), { force: "pylibs", progress: () => {} });
  check(stuck.ok === false, "a port this client cannot free fails the install instead of retrying forever");
  check(/8890/.test(stuck.error || ""), "…and names the port it is stuck on");
  check(remote.started === 0, "…and does not start a supervisor that would bind-fail");
  check(remote.commands.some((c) => c.startsWith("pkill -9")), "…after escalating to SIGKILL");

  // ---- 5b. the VERSION file is a claim; the tree is the evidence ----
  //
  // The field's "no backend": a site-packages that had been installed OVER (a
  // merge of three releases) held two generations of pydantic/pydantic_core and
  // raised SystemError at import — under a VERSION file that matched the
  // release being connected to exactly. So the gate said "already installed" on
  // every reconnect, the install was skipped, and the far side's server died at
  // import with nothing on this side to show for it. The gate now asks the tree
  // as well, and a marker over a tree that cannot import is an install. The
  // wheels are gone (the agent is stdlib-only); the mechanism is not — the tree
  // still has to import its own code, and leftover metadata from an older
  // release is still the shape a merge leaves.
  uploads = 0;
  tarFetches = 0;
  remote.reset({ bound: true, serving: true, version: VERSION });
  const noAnswer = await installServer(probeFor(), { force: "pylibs", progress: () => {} });
  check(
    noAnswer.installed === true && uploads === 0 && tarFetches === 0,
    "a probe that never carried the tree's answer is not read as a broken tree (nothing is installed on a hunch)"
  );
  for (const [tree, what] of [
    ["", "an answer that came back empty"],
    ["NOPY", "a remote with no python3 to ask with"],
    ["OK", "a tree that imports the far side's own code and carries one generation of metadata"],
  ]) {
    uploads = 0;
    tarFetches = 0;
    remote.reset({ bound: true, serving: true, version: VERSION });
    const clean = await installServer(probeFor({ pylibsTree: tree }), { force: "pylibs", progress: () => {} });
    check(
      clean.installed === true && uploads === 0 && tarFetches === 0 && remote.stopped === 0,
      `a matching VERSION over ${what} is not an install (${tree || "no answer"})`
    );
  }
  for (const tree of ["DUP:pydantic_core", "IMPORT:ImportError", "IMPORT:SyntaxError", "NONE"]) {
    uploads = 0;
    tarFetches = 0;
    remote.reset({ bound: true, serving: true, version: VERSION });
    const logAt = tunnelLogText().length;
    const over = await installServer(probeFor({ pylibsTree: tree }), { force: "pylibs", progress: () => {} });
    check(
      over.installed === true && uploads === 1 && tarFetches === 1 && remote.stopped >= 1,
      `the same matching VERSION over a tree that answered ${tree} IS an install`
    );
    check(
      tunnelLogText()
        .slice(logAt)
        .includes(`the VERSION file matches but its tree does not (${tree})`),
      `…and the log says why, where the next reader of the field's log will look (${tree})`
    );
  }
  // ---- 5c. an install that does not land does not get a VERSION file ----
  //
  // The unpack-and-swap is one shell chain, and the exit status is the only
  // thing that says whether the trees changed. Writing the marker anyway is what
  // made the field's remote look installed while it was not — so the failure
  // stops the install before the marker, and reports itself.
  {
    uploads = 0;
    remote.reset({ bound: true, serving: true, version: "bbbbbbbbbbbbbbbb", installFails: true });
    const failed = await installServer(probeFor({ pylibsTree: "OK" }), { force: "pylibs", progress: () => {} });
    check(failed.ok === false, "a pylibs install that fails on the far side fails the connect");
    check(
      /could not unpack the artifact/.test(failed.error || "") && /not a gzip file/.test(failed.error || ""),
      "…naming what went wrong on the far side: " + (failed.error || "")
    );
    check(remote.version === "bbbbbbbbbbbbbbbb", "…and the VERSION marker is NOT written over a tree that did not land");
    check(remote.started === 0, "…and no supervisor is started on top of it");
  }
  check(
    /if \(landed\.code !== 0\)/.test(BOOTSTRAP_SRC),
    "the marker write is guarded by the install's own exit status (asserted on the source: the fake remote cannot show the order)"
  );

  // ---- 6. a stale forward over a still-serving far side is rebound, never killed ----
  //
  // The field report's second death: the phone froze in the background, came
  // back to a stale local forward, and the healer read "nothing answers" as
  // "the far server died" — `restartRemoteServer` pkill'ed the supervisor AND
  // every session child under it, ending a run in flight (the run's record then
  // said "the host released this session while the run was in flight"). A
  // failed poll is a QUESTION: the far host is asked about ITSELF over exec (a
  // path the dead forward does not share), and a far host that answers is never
  // touched — its forward is rebound on the same local port the claims name.
  {
    const http = require("http");
    const net = require("net");
    const { state } = require("../ui/tunnel-core");
    const { freePort } = require("../ui/tunnel-net");
    const { healOnce } = hop.lifecycle;

    // the far supervisor as the rebound forward reaches it: the fake ssh
    // client's forwardOut pipes whatever crosses the local listener here
    const far = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"ok": true, "in_flight": true}');
    });
    await new Promise((r) => far.listen(0, "127.0.0.1", r));
    let forwardedTo = null;
    const fakeClient = {
      forwardOut(_src, _sport, _dst, dport, cb) {
        forwardedTo = dport;
        const s = net.connect(far.address().port, "127.0.0.1");
        s.once("connect", () => cb(null, s));
        s.once("error", (e) => cb(e));
      },
    };

    remote.reset({ bound: true, serving: true, version: VERSION }); // answers about itself
    const port = await freePort();
    state.sshClient = fakeClient;
    state.localSrv = null;
    state.lastProbe = probeFor();
    state.lastStrategy = "pylibs";
    state.currentUrl = `http://127.0.0.1:${port}`; // nothing bound: the stale forward

    await healOnce();

    check(forwardedTo === 8890, "the rebound forward targets the far supervisor's port");
    check(
      remote.stopped === 0 && remote.started === 0 && !remote.commands.some((c) => c.includes("pkill")),
      "a far side that answers about itself is never stopped, restarted, or pkilled"
    );
    check(state.currentUrl === `http://127.0.0.1:${port}`, "the window's URL survives the bounce unchanged");
    check(
      state.localSrv && state.localSrv.listening && state.localSrv.address().port === port,
      "the forward is rebound on the same local port the window claims name"
    );
    const code = await new Promise((resolve) => {
      http
        .get(state.currentUrl + "/api/health", (r) => {
          r.resume();
          resolve(r.statusCode);
        })
        .on("error", () => resolve(0));
    });
    check(code === 200, "and the claim's own URL answers again through it");

    // the heal is not a teardown: unwind its listeners by hand
    state.localSrv.close();
    state.localSrv = null;
    state.sshClient = null;
    await new Promise((r) => far.close(r));
  }

  // ---- 6b. one more tick before the verdict: a blip is not a teardown ----
  //
  // The healer's last resort ends the tunnel, and the renderer turns that into a
  // dialog plus a whole reconnect. A round that never suspected the far host
  // ("this client's own forward is dead") is asked once more first, one step of
  // the ladder later (HEAL_RETRY_MS = the first step of the hop's own ladder), so
  // a phone that lost its radio for a moment gets its session back with nobody
  // touching anything. The channel below is dead for the first attempts of round
  // ONE and works afterwards — by CALL COUNT, never by wall clock, so the check
  // cannot turn into a timing test.
  {
    const http = require("http");
    const net = require("net");
    const { state } = require("../ui/tunnel-core");
    const { freePort } = require("../ui/tunnel-net");
    // the heal asks the far side about ITSELF over exec, so it has to run on the
    // instance attached to the fake wire (see the top of this file)
    const { healOnce, onTunnelEnd } = hop.lifecycle;

    const far = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"ok": true, "in_flight": true}');
    });
    await new Promise((r) => far.listen(0, "127.0.0.1", r));
    // The channel is dead until the far host has been asked about its own port
    // TWICE — i.e. until round two — so this blip has a known shape instead of
    // being a race with the clock. Round one therefore cannot recover, and with
    // no second tick the only way out of this box would be a teardown.
    let forwardedTo = null;
    const flakyClient = {
      end() {},
      forwardOut(_src, _sport, _dst, dport, cb) {
        forwardedTo = dport;
        if (remote.selfAsks < 2) return cb(new Error("the channel is gone"));
        const s = net.connect(far.address().port, "127.0.0.1");
        s.once("connect", () => cb(null, s));
        s.once("error", (e) => cb(e));
      },
    };

    remote.reset({ bound: true, serving: true, version: VERSION }); // answers about itself
    const port = await freePort();
    state.sshClient = flakyClient;
    state.localSrv = null;
    state.lastProbe = probeFor();
    state.lastStrategy = "pylibs";
    state.currentUrl = `http://127.0.0.1:${port}`; // nothing bound: the stale forward
    // a successful connect has cleared this by now (tunnel-connect.js), so the
    // teardown this section forbids WOULD announce itself and `ends` means
    // something: an unset flag would let it end silently and pass by accident
    state.wasDisconnected = false;

    let ends = 0;
    const off = onTunnelEnd(() => ends++);
    await healOnce();
    off();

    check(ends === 0, "a session that answers on the SECOND tick is healed, not announced as a teardown");
    check(remote.selfAsks === 2, "the far host was asked about itself twice: one bad round is not a verdict");
    check(
      !remote.commands.some((c) => c.includes("pkill")),
      "and a far host that never stopped serving was never stopped, restarted or pkilled"
    );
    const code = await new Promise((resolve) => {
      http
        .get(state.currentUrl + "/api/health", (r) => {
          r.resume();
          resolve(r.statusCode);
        })
        .on("error", () => resolve(0));
    });
    check(code === 200, "the rebound forward serves the window's URL again — which is the whole point of waiting");
    check(forwardedTo === 8890, "…on the far supervisor's own port");

    // the heal is not a teardown: unwind its listeners by hand
    state.localSrv.close();
    state.localSrv = null;
    state.sshClient = null;
    await new Promise((r) => far.close(r));
  }

  // ---- 6b-2. one round at a time: a tick that lands mid-ask asks nothing ----
  //
  // The reported popup: "Connection lost … lost the remote connection" while ssh
  // itself was fine, and a Cancel that fell back to the welcome page. The healer's
  // round is several questions over a wire that is already suspect, so a round can
  // easily outlive the interval that ticks it. Two rounds then judge the SAME
  // forward, both find it bad, both bounce it — and the loser tears down the hop
  // the winner just repaired. The field log shows exactly that: duplicated
  // "[heal] far side reports SERVING" 3 ms apart and duplicated exec probes. The
  // guard is taken before the round's first await, so an overlapping tick never
  // gets to ask anything at all.
  {
    const http = require("http");
    const { state } = require("../ui/tunnel-core");
    const { healOnce } = hop.lifecycle;

    let asks = 0;
    const slow = http.createServer((req, res) => {
      asks++;
      // answering, but not in this turn: the round is still out when the timer
      // fires its overlapping tick
      setTimeout(() => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end('{"ok": true}');
      }, 120);
    });
    await new Promise((r) => slow.listen(0, "127.0.0.1", r));
    remote.reset({ bound: true, serving: true, version: VERSION });
    state.sshClient = { forwardOut() {} }; // never dialled: the ask answers on its own
    state.localSrv = null;
    state.lastProbe = probeFor();
    state.lastStrategy = "pylibs";
    state.currentUrl = `http://127.0.0.1:${slow.address().port}`; // a forward that answers, slowly

    const first = healOnce();
    const overlapping = healOnce(); // the 15 s timer ticking into a round still asking
    await Promise.all([first, overlapping]);

    check(asks === 1, `the overlapping tick asked nothing: one health ask, not two (${asks})`);
    check(
      tunnelLogText().includes("[heal] a round is still asking; this tick is skipped"),
      "and it says so instead of judging a forward another round is already looking at"
    );
    check(state.healing === null, "the round that owned the guard gave it back when it was done");
    check(remote.selfAsks === 0, "a healthy forward never reaches the far host's exec channel");
    state.sshClient = null;
    await new Promise((r) => slow.close(r));
  }

  // ---- 6c. a teardown carries WHY, unread, to whoever has to say so ----
  //
  // A round that gives up has always known which of the three cases it is; the
  // window's dialog could not, because only a sentence went to the log. The verdict
  // ({ code, detail }) now rides the end notification, so the dialog names the
  // failure the log recorded (ui/src/renderer/backend-lifecycle.ts) — and it is
  // passed THROUGH here: this file asked nobody anything to say it.
  {
    const { state } = require("../ui/tunnel-core");
    const { stopTunnel, onTunnelEnd } = hop.lifecycle;
    state.wasDisconnected = false;
    state.sshClient = { end() {} };
    state.currentUrl = "http://127.0.0.1:1"; // a forward nobody serves
    let heard = null;
    const off = onTunnelEnd((id, url, reason) => (heard = { id, url, reason }));
    const verdict = { code: "restart", detail: "the restart did not recover" };
    await stopTunnel(true, verdict);
    off();
    check(
      heard && heard.reason && heard.reason.code === "restart" &&
        heard.reason.detail === "the restart did not recover",
      "a caller's verdict reaches the end listener with the id and the url, unread"
    );
    check(!state.sshClient && !state.currentUrl,
      "and the teardown itself is unchanged: the verdict is a passenger, not a new step");
  }

  // ---- 6d. ask before the destructive act: only a MEASURED run in flight
  //          refuses; an unaskable child or host no longer blocks a restart ----
  //
  // `restartRemoteServer` replaces the supervisor ONLY — it no longer pkills
  // session children — so a child that cannot be asked (an old wedged process
  // from an earlier week) keeps running untouched and is not a reason to refuse
  // forever. What still refuses is a child that PROVES a run in flight: the
  // supervisor keeps the session record in memory, and replacing it would hand
  // a reconnecting client 404 for a turn that is still working. A refusal
  // touched nothing (which is why it is not a "restart failed").
  {
    const { state } = require("../ui/tunnel-core");
    const { healOnce, onTunnelEnd } = hop.lifecycle;

    remote.reset({ bound: false, serving: false, version: VERSION }); // the supervisor is gone
    remote.runs = 1;
    state.sshClient = { end() {} };
    state.localSrv = null;
    state.lastProbe = probeFor(); // carries the python3 the question is asked with
    state.lastStrategy = "pylibs";
    state.lastHome = "/home/u";
    state.currentUrl = "http://127.0.0.1:1"; // a forward nobody serves
    state.wasDisconnected = false;

    let heard = null;
    const off = onTunnelEnd((id, url, reason) => (heard = { id, url, reason }));
    await healOnce();
    off();
    state.sshClient = null;

    check(
      remote.stopped === 0 && remote.started === 0 && !remote.commands.some((c) => c.includes("pkill")),
      "a run in flight: nothing on the far host was killed or started"
    );
    check(
      heard && heard.reason && heard.reason.code === "busy" &&
        /1 session, so its server was not restarted/.test(heard.reason.detail || ""),
      "a run in flight: the round says so instead of 'the restart did not recover': " +
        JSON.stringify(heard && heard.reason)
    );
  }
  // A far side with children that cannot be asked, or no /proc at all, still
  // gets its supervisor restarted: every session child is left running.
  for (const flavour of [
    { what: "twelve children that would not answer", runs: 0, doubt: 12, procfs: true },
    { what: "a host with no /proc to look at", runs: 0, doubt: 0, procfs: false },
  ]) {
    const http = require("http");
    const { state } = require("../ui/tunnel-core");
    const { healOnce, onTunnelEnd } = hop.lifecycle;

    remote.reset({ bound: false, serving: false, version: VERSION });
    remote.runs = flavour.runs;
    remote.doubt = flavour.doubt;
    remote.procfs = flavour.procfs;
    const local = http.createServer((req, res) => {
      if (!remote.started) {
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"ok": true}');
    });
    await new Promise((r) => local.listen(0, "127.0.0.1", r));
    state.sshClient = { end() {} };
    state.localSrv = null;
    state.lastProbe = probeFor();
    state.lastStrategy = "pylibs";
    state.lastHome = "/home/u";
    state.currentUrl = `http://127.0.0.1:${local.address().port}`;
    state.wasDisconnected = false;

    let ends = 0;
    const off = onTunnelEnd(() => ends++);
    await healOnce();
    off();
    state.sshClient = null;
    await new Promise((r) => local.close(r));

    const pkills = remote.commands.filter((c) => c.startsWith("pkill"));
    check(
      ends === 0 && remote.started === 1 && remote.stopped >= 1,
      `${flavour.what}: the supervisor is restarted and the hop survives`
    );
    check(
      pkills.length > 0 &&
        pkills.every((c) => c.includes("[a]gent-supervisor") || c.includes("[a]gent\\.supervisor")) &&
        !pkills.some((c) => c.includes("[a]gent-server") || c.includes("[a]gent\\.server")),
      `${flavour.what}: only the supervisor was stopped, no session child was pkilled`
    );
  }

  // ---- 6e. …and a far host that PROVES nothing is running is restarted ----
  //
  // The gate must not turn "a run may be live there" into "never heal": the
  // ordinary crash-and-restart is still the only way back, and it is still taken
  // once the answer is a measured zero.
  {
    const http = require("http");
    const { state } = require("../ui/tunnel-core");
    const { healOnce, onTunnelEnd } = hop.lifecycle;

    remote.reset({ bound: false, serving: false, version: VERSION }); // the supervisor is gone
    // the local forward the claims name: it answers only once the far server is
    // BACK, which is exactly what the restart has to wait for
    const local = http.createServer((req, res) => {
      if (!remote.started) {
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"ok": true}');
    });
    await new Promise((r) => local.listen(0, "127.0.0.1", r));

    state.sshClient = { end() {} };
    state.localSrv = null;
    state.lastProbe = probeFor();
    state.lastStrategy = "pylibs";
    state.currentUrl = `http://127.0.0.1:${local.address().port}`;
    state.wasDisconnected = false;

    let ends = 0;
    const off = onTunnelEnd(() => ends++);
    await healOnce();
    off();
    state.sshClient = null;
    await new Promise((r) => local.close(r));

    check(ends === 0, "a far host that proves nothing is running is restarted, and the hop survives: no teardown");
    check(
      remote.stopped >= 1 && remote.started === 1,
      `the ordinary crash-and-restart still happens (stopped=${remote.stopped}, started=${remote.started})`
    );
    const pkills = remote.commands.filter((c) => c.startsWith("pkill"));
    check(
      pkills.length > 0 &&
        pkills.every((c) => c.includes("[a]gent-supervisor") || c.includes("[a]gent\\.supervisor")) &&
        !pkills.some((c) => c.includes("[a]gent-server") || c.includes("[a]gent\\.server")),
      "the restart stops only the supervisor, never a session child"
    );
  }

  // ---- 6e-bis. a claim whose supervisor stopped answering asks the same
  //      question the healer does: a far side that is still SERVING only needs
  //      its forward repaired (never a pkill), a proven-dead one goes through
  //      restartRemoteServer's idle check, and a refusal leaves it untouched ----
  {
    const http = require("http");
    const { state } = require("../ui/tunnel-core");
    const { recoverSupervisor } = hop.lifecycle;
    const setWorld = (local) => {
      state.sshClient = { end() {} };
      state.localSrv = null;
      state.lastProbe = probeFor();
      state.lastStrategy = "pylibs";
      state.lastHome = "/home/u";
      state.currentUrl = `http://127.0.0.1:${local.address().port}`;
      state.wasDisconnected = false;
    };

    // (a) the far server is alive: the answer itself is the evidence, never a restart
    remote.reset({ bound: true, serving: true, version: VERSION });
    const alive = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"ok": true}');
    });
    await new Promise((r) => alive.listen(0, "127.0.0.1", r));
    setWorld(alive);
    const kept = await recoverSupervisor();
    state.sshClient = null;
    await new Promise((r) => alive.close(r));
    check(kept.ok === true && remote.started === 0 && remote.stopped === 0,
      "a far side that still SERVING gets its forward repaired, not its server pkilled");

    // (b) the far server is proven gone and idle: restarted, and answers again
    remote.reset({ bound: false, serving: false, version: VERSION });
    const back = http.createServer((req, res) => {
      if (!remote.started) {
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"ok": true}');
    });
    await new Promise((r) => back.listen(0, "127.0.0.1", r));
    setWorld(back);
    const restarted = await recoverSupervisor();
    state.sshClient = null;
    await new Promise((r) => back.close(r));
    check(restarted.ok === true && remote.started === 1 && remote.stopped >= 1,
      "a far side proven DOWN and idle is restarted once and answers again");

    // (c) a run may be live there: refused, nothing touched
    remote.reset({ bound: false, serving: false, version: VERSION });
    remote.runs = 1;
    const busy = http.createServer((req, res) => {
      res.writeHead(503);
      res.end();
    });
    await new Promise((r) => busy.listen(0, "127.0.0.1", r));
    setWorld(busy);
    const refused = await recoverSupervisor();
    state.sshClient = null;
    await new Promise((r) => busy.close(r));
    check(refused.ok === false && refused.code === "busy" && remote.stopped === 0 && remote.started === 0,
      "a far host that reports a run in flight is refused with code busy, and nothing is touched");

    // (d) the far server is DOWN and old children cannot be asked: still
    //     restarted, because only the supervisor is replaced and every child is
    //     left running untouched (the field's 12 wedged children).
    remote.reset({ bound: false, serving: false, version: VERSION });
    remote.doubt = 12;
    const doubtBack = http.createServer((req, res) => {
      if (!remote.started) {
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"ok": true}');
    });
    await new Promise((r) => doubtBack.listen(0, "127.0.0.1", r));
    setWorld(doubtBack);
    const recovered = await recoverSupervisor();
    state.sshClient = null;
    await new Promise((r) => doubtBack.close(r));
    const doubtPkills = remote.commands.filter((c) => c.startsWith("pkill"));
    check(recovered.ok === true && remote.started === 1,
      "a far side proven DOWN with children that cannot be asked is restarted once");
    check(
      doubtPkills.length > 0 &&
        doubtPkills.every((c) => c.includes("[a]gent-supervisor") || c.includes("[a]gent\\.supervisor")) &&
        !doubtPkills.some((c) => c.includes("[a]gent-server") || c.includes("[a]gent\\.server")),
      "…stopping only the supervisor, leaving every unaskable session child running"
    );
  }

  // ---- 6f. the question itself: asked of the children, on their own ports ----
  //
  // A session child is started with `--port 0`, so only its own sockets know
  // where it listens: the ports come out of /proc (its argv, its socket inodes,
  // the kernel's LISTEN table), and then each one is asked. A host with no
  // interpreter cannot answer this question at all, and an unasked host is not
  // an idle one — so the probe says `measured: false` instead of running a shell
  // grep at the socket table and calling its silence "nothing is running".
  {
    const { remoteRunsCmd, remoteRunsInFlight } = hop.bootstrap;
    const runs = remoteRunsCmd(PROBE);
    check(
      /\/proc\/net\/tcp/.test(runs) && /\/proc\/net\/tcp6/.test(runs) && /'0A'/.test(runs),
      "the probe finds each child's listening ports in the kernel's own socket table"
    );
    check(
      /agent\.server/.test(runs) && /agent-server/.test(runs),
      "…for every spelling a session child can take"
    );
    check(
      !/agent\.supervisor|agent-supervisor/.test(runs),
      "and not for the supervisor's: a supervisor is not a run, and replacing it is what the question is about"
    );
    check(
      /\/api\/health/.test(runs) && /in_flight/.test(runs),
      "the answer it asks for is the child's own in_flight — the field the supervisor reads before it stops one"
    );
    const noPy = await remoteRunsInFlight({ os: "Linux", arch: "x86_64" }, 2000);
    check(
      noPy.measured === false && /no interpreter/.test(noPy.why || ""),
      "a far host with no python3 is not measurable, rather than 'nothing is running'"
    );
    const src = runs.slice(runs.indexOf('-c "') + 4, runs.lastIndexOf('"'));
    check(
      !/["$`]/.test(src),
      "the source rides inside one double-quoted argument: no quote of its own, and nothing the shell would expand"
    );
  }

  // ---- 7. the paths a fake remote cannot reach, asserted on the source ----
  //
  // report #4 (0.1.47: "still stuck on Starting tunnel…", deterministic, on a good
  // network). The clock added in 0.1.47 bounded the wait but left the SHAPE the
  // report was about: the hop's verdict still depended on the far side answering a
  // global request. What the connect builds is a hop — a local forward to a live
  // supervisor — and nothing else: no reverse forward of its own is part of the
  // verdict (a channel is installed by the claim that could use it).
  check(
    !/await installReverseForward\(client\)/.test(CONNECT_SRC),
    "no reverse forward is awaited by the connect"
  );
  check(
    /establishForwardAndHealth\(localPort, client(?:, secret)?\)/.test(CONNECT_SRC) &&
      !/could not be given a listener/.test(CONNECT_SRC),
    "a far side that never gets its listener can no longer hold the connect open, let alone fail it"
  );
  check(
    !/progress\("install"\)/.test(CONNECT_SRC),
    "connectTunnel no longer announces an install before the gate decides"
  );
  check(
    /if \(!probe\.os \|\| !probe\.home\)/.test(CONNECT_SRC),
    "an exec that came back without the probe's markers is not read as 'nothing installed'"
  );
  check(
    /stopSupervisor\(state\.lastProbe \|\| \{\}, state\.lastStrategy\)/.test(LIFECYCLE_SRC),
    "the healer's restart proves the old supervisor actually went away"
  );
  const restartSrc = LIFECYCLE_SRC.split("async function restartRemoteServer")[1].split("async function healOnce")[0];
  check(
    /remoteRunsInFlight\(state\.lastProbe \|\| \{\}, HEAL_EXEC_MS\)/.test(restartSrc) &&
      restartSrc.indexOf("await remoteRunsInFlight(") < restartSrc.indexOf("await stopSupervisor("),
    "…asks the far host what is RUNNING there before it kills anything"
  );
  check(
    /live\.measured && live\.runs > 0/.test(restartSrc) &&
      !/stopServer\(/.test(restartSrc),
    "…refuses only a MEASURED run in flight, and never stops session children on a restart"
  );
  check(
    /ok: false, code: "busy"/.test(restartSrc),
    "…and answers a refusal with its own code, instead of the boolean that could only say 'did not recover'"
  );
  check(
    /code: "held"/.test(restartSrc) &&
      /code: "silent"/.test(restartSrc) &&
      (restartSrc.match(/ok: false/g) || []).length === (restartSrc.match(/\bcode: "/g) || []).length,
    "every way it can fail is a verdict of its own: the port would not let go, or the far server did not answer"
  );
  check(
    /const STOP_GRACE_MS/.test(BOOTSTRAP_SRC) && /waitForRemotePortFree/.test(BOOTSTRAP_SRC),
    "the stop is verified against the port, not assumed from pkill's exit code"
  );
  check(
    !parseProbe("").os && !parseProbe("").installedVersion,
    "an exec that answered nothing carries no probe markers, so the gate can refuse it by name"
  );
  // report #5, asserted on the source because a fake remote cannot show it: the
  // gate's input is resolved BEFORE it decides, and the tar is fetched only
  // after an install has been announced — the other order made every check a
  // multi-megabyte transfer, which is the connect dying on a phone link.
  check(
    /version = await resolvePyLibsVersion\(target\)/.test(BOOTSTRAP_SRC),
    "the gate resolves 'which artifact' without the artifact's bytes"
  );
  check(
    BOOTSTRAP_SRC.indexOf('progress("install")') < BOOTSTRAP_SRC.indexOf("ensurePyLibsTar(target)") &&
      BOOTSTRAP_SRC.indexOf('progress("install:fetch")') < BOOTSTRAP_SRC.indexOf("ensurePyLibsTar(target)"),
    "the tar is fetched only after the connect has announced an install, under its own stage"
  );

  // the healer's retry is the first step of the SAME ladder that redials the hop
  // (ui/src/host/tunnel-ladder.ts, the one ladder left now that the page owns
  // none): two ends of a blinking link have to mean the same thing by "a first
  // retry", and a hand-picked number here would drift
  const LADDER_SRC = fs.readFileSync(path.join(UI_DIR, "src", "host", "tunnel-ladder.ts"), "utf8");
  const step1 = Number(/const DEFAULT_DELAYS_MS = \[(\d+)/.exec(LADDER_SRC)[1]);
  const healStep = Number(/const HEAL_RETRY_MS = (\d+);/.exec(LIFECYCLE_SRC)[1]);
  check(
    healStep === step1 && healStep > 0,
    `the healer asks again after the ladder's own first step (${healStep}ms)`
  );
  check(
    /await new Promise\(\(r\) => setTimeout\(r, HEAL_RETRY_MS\)\)/.test(LIFECYCLE_SRC) &&
      /round\.verdict && !round\.remoteTouched/.test(LIFECYCLE_SRC),
    "and the one thing it will not repeat is a round that touched the far server"
  );
  // ...and the round answers in two halves, because two different readers ask: a
  // `code` for whatever must act on it and a `detail` sentence for whoever must read
  // it. A single sentence was all a round used to have, so the window could only be
  // told "lost the remote connection" while the log knew which of the three it was.
  const roundSrc = LIFECYCLE_SRC.split("async function healRound")[1].split("async function startHealing")[0];
  check(
    ["forward", "restart", "busy", "wire"].every((c) => roundSrc.includes(`code: "${c}"`)),
    "every way a round can fail has its own code: the forward is dead, the far side may be running " +
      "something, the restart did not recover, or the wire is unusable"
  );
  check(
    /let remoteTouched = false;/.test(roundSrc) &&
      /remoteTouched = restarted\.code !== "busy";/.test(roundSrc) &&
      roundSrc.indexOf("await restartRemoteServer()") < roundSrc.indexOf("remoteTouched = restarted.code"),
    "which the round marks at the restart and nowhere else — and a REFUSED restart marks nothing, " +
      "so it is the one failure the round asks again about"
  );
  const healOnceSrc = LIFECYCLE_SRC.split("async function healOnce")[1].split("async function healRound")[0];
  check(/function healSentence\(verdict\)/.test(LIFECYCLE_SRC) &&
    /healSentence\(round\.verdict\)/.test(LIFECYCLE_SRC) &&
    /healSentence\(verdict\)/.test(healOnceSrc),
    "and ONE formatter turns it into prose, so the log line and the dialog cannot drift apart");
  check(/await stopTunnel\(true, verdict\)/.test(healOnceSrc) &&
    /const verdict = round\.verdict;/.test(healOnceSrc),
    "the LAST round's verdict is what the teardown is announced with: it is the one the teardown happens because of");

  summary("tunnel-reconnect");
}

main().catch((e) => {
  console.error("FAIL:", (e && e.stack) || e);
  process.exit(1);
});
