// Standalone checks for ssh-tunnel.js: the exec upload path (byte-exact
// chunks under the sshd cap) and the end-of-tunnel notification, which is
// what tells the renderer that its session URL is gone.
// Run: node tests/ssh-tunnel.test.js
//
// Text must be written byte-exactly (printf chunks) and binary via base64, and
// every exec command must stay under the chunk cap (~8KB on minimal sshd). The
// injectable `exec` runs through local sh, so no real SSH host is needed.

"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { exec: shExec, execFile: shExecFile, execFileSync } = require("child_process");
const UI_DIR = path.join(__dirname, "..", "ui");
// ui/ssh-tunnel.js is only the public face: the tunnel is six files over one
// shared state object. The source assertions below slice whichever file holds
// the function, so they read the whole module, in dependency order.
// the SOURCES, not the emitted .js: the assertions below are about how the code
// is written, and the compiler re-prints statements (a one-line `if (x) y();`
// becomes a block), which would make every one of them fail for no reason.
const TUNNEL_FILES = [
  "ssh-tunnel",
  "tunnel-core",
  "tunnel-net",
  "tunnel-remote",
  "tunnel-bootstrap",
  "tunnel-lifecycle",
  "tunnel-connect",
].map((f) => path.join(UI_DIR, "src", "host", f + ".ts"));
const TUNNEL_SRC = TUNNEL_FILES.map((f) => fs.readFileSync(f, "utf8")).join("\n");

// stopTunnel appends to ~/.clutch/tunnel.log -- the forensic record of the
// frozen-window incident -- so point HOME at a scratch dir before the module
// is loaded: a test line in the real log would be evidence tampering.
const SCRATCH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "clutch-home-"));
process.env.HOME = SCRATCH_HOME;
if (process.platform === "win32") process.env.USERPROFILE = SCRATCH_HOME;

const { uploadFileViaExec, stopTunnel, onTunnelEnd } = require("../ui/ssh-tunnel");
const { check, summary, slicer } = require("./harness");
const { fnBody } = slicer(TUNNEL_SRC);

// The mock remote is a POSIX shell: the real remote's exec bridge runs `sh -c`
// there. On Windows child_process.exec is cmd.exe, which cannot run printf /
// base64 / heredocs, so run the mock through a real bash (Git for Windows /
// MSYS2) — mirrors agent/tools/localshell.py's detection, including the WSL
// launcher exclusion (System32\bash.exe is a different filesystem). No bash at
// all => the check SKIPS (an environment limit, not a product bug); a real
// remote always has a POSIX shell.
function findPosixSh() {
  if (process.platform !== "win32") return null; // exec's default is /bin/sh
  const sysDir = path.resolve(process.env.SystemRoot || "C:\\Windows", "System32").toLowerCase();
  const candidates = [
    process.env.CLUTCH_BASH,
    "C:\\Program Files\\Git\\bin\\bash.exe",
    "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
    "C:\\Program Files (x86)\\Git\\bin\\bash.exe",
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs\\Git\\bin\\bash.exe"),
  ].filter(Boolean);
  for (const cand of candidates) {
    try {
      if (!fs.existsSync(cand) || path.resolve(cand).toLowerCase().startsWith(sysDir + path.sep)) continue;
      if (execFileSync(cand, ["-c", "echo clutch-bash-ok"], { stdio: "pipe" }).includes("clutch-bash-ok")) {
        return cand;
      }
    } catch (e) {
      /* broken install: try the next candidate */
    }
  }
  return null;
}

const POSIX_SH = findPosixSh();

// A SECOND, private instance of the module: stopTunnel is a singleton (its end
// latch lives in the shared tunnel-core state), and the latch must start fresh
// here. Dropping the whole tunnel from the require cache and requiring it again
// yields a private instance that still resolves "./llm-proxy" etc. from ui/; it
// exposes only the flag a successful connect would have set, so the
// notification itself stays unmodified.
function loadFreshTunnel() {
  for (const f of TUNNEL_FILES) delete require.cache[require.resolve(f)];
  const inst = require("../ui/ssh-tunnel");
  inst.__testMarkLive = (v) => {
    require("../ui/tunnel-core").state.wasDisconnected = v;
  };
  return inst;
}

// Simulated remote sh: run each exec command locally, recording the peak
// command length (what the chunk cap must bound).
let maxCmdLen = 0;
function mockExec(cmd, timeoutMs) {
  maxCmdLen = Math.max(maxCmdLen, Buffer.byteLength(cmd));
  const opts = { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 };
  const done = (err, stdout, stderr) => ({
    code: err ? (err.code == null ? 1 : err.code) : 0,
    stdout: String(stdout || ""),
    stderr: String(stderr || ""),
  });
  return new Promise((resolve) => {
    if (POSIX_SH) {
      shExecFile(POSIX_SH, ["-c", cmd], opts, (err, stdout, stderr) => resolve(done(err, stdout, stderr)));
      return;
    }
    shExec(cmd, opts, (err, stdout, stderr) => resolve(done(err, stdout, stderr)));
  });
}

async function main() {
  if (process.platform === "win32" && !POSIX_SH) {
    console.log("SKIP: no POSIX shell on this host (Windows without Git Bash / MSYS2)");
    console.log("      the mock remote runs `sh -c` like exec-bridge.js on a real remote;");
    console.log("      cmd.exe cannot run printf/base64, so this check needs one.");
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "clutch-upload-"));

  // 1. text with special chars + trailing newline: byte-exact
  let src = path.join(tmp, "src1.txt");
  const tricky = "l1\nwith $VAR `bt` 'sq' \"dq\"\n\ttab\tend\n";
  fs.writeFileSync(src, tricky);
  await uploadFileViaExec(src, path.join(tmp, "dst1.txt"), 30000, mockExec);
  check(fs.readFileSync(path.join(tmp, "dst1.txt"), "utf8") === tricky, "text upload byte-exact (special chars + trailing newline)");

  // 2. text without trailing newline: no newline is invented
  src = path.join(tmp, "src2.txt");
  fs.writeFileSync(src, "no trailing newline");
  await uploadFileViaExec(src, path.join(tmp, "dst2.txt"), 30000, mockExec);
  check(fs.readFileSync(path.join(tmp, "dst2.txt"), "utf8") === "no trailing newline", "text upload byte-exact (no invented newline)");

  // 3. empty file is still created
  src = path.join(tmp, "src3.txt");
  fs.writeFileSync(src, "");
  await uploadFileViaExec(src, path.join(tmp, "dst3.txt"), 30000, mockExec);
  check(fs.existsSync(path.join(tmp, "dst3.txt")) && fs.readFileSync(path.join(tmp, "dst3.txt")).length === 0, "empty text file created");

  // 4. large text (>10KB, with quotes): byte-exact + every exec under the cap
  src = path.join(tmp, "src4.txt");
  const big = Array.from({ length: 300 }, (_, i) => `line ${i} with 'quotes' and $VAR\n`).join("");
  fs.writeFileSync(src, big);
  await uploadFileViaExec(src, path.join(tmp, "dst4.txt"), 30000, mockExec);
  check(fs.readFileSync(path.join(tmp, "dst4.txt"), "utf8") === big, "large text upload byte-exact (chunked)");

  // 5. binary (null bytes): byte-exact via base64 chunks
  src = path.join(tmp, "src5.bin");
  const bin = Buffer.from(Array.from({ length: 20000 }, (_, i) => i % 256));
  fs.writeFileSync(src, bin);
  await uploadFileViaExec(src, path.join(tmp, "dst5.bin"), 30000, mockExec);
  check(fs.readFileSync(path.join(tmp, "dst5.bin")).equals(bin), "binary upload byte-exact (base64 chunks)");

  // 6. every exec command stays under the sshd's ~8KB drop threshold
  const cap = 3500 + 400; // chunk content + shq/wrapper overhead
  check(maxCmdLen <= cap, `all exec commands under the chunk cap (max ${maxCmdLen} bytes)`);

  fs.rmSync(tmp, { recursive: true, force: true });

  // 7. the end-of-tunnel notification: until it arrives the renderer keeps a
  // session URL and a Stop button that post into whatever the SSH hop left
  // behind. An intentional disconnect (the picker, window close) is handled by
  // its caller and stays silent; a teardown the renderer did NOT ask for -- the
  // healer giving up, or an unexpected death -- must be announced, even though
  // stopTunnel nulls state.sshClient before end(), which is exactly why the ssh
  // end handler cannot deliver it (its currency guard suppresses it).
  const solo = loadFreshTunnel();
  let ends = 0;
  solo.onTunnelEnd(() => {
    ends++;
  });
  await solo.stopTunnel();
  check(ends === 0, "an intentional disconnect stays silent (the caller clears its own flag)");
  solo.__testMarkLive(false); // what a successful connect has set by then
  await solo.stopTunnel(true);
  check(ends === 1, "a teardown the renderer did not ask for is announced");
  await solo.stopTunnel(true);
  check(ends === 1, "the latch keeps the end from being announced twice");

  // 8. the paths a behavioural test cannot reach, asserted on the source: the
  // notice must come AFTER the ports are closed (a listener that re-claims must
  // not land on a half-alive tunnel), the last resort of the healer must
  // notify, and a request racing the teardown must fail its own socket instead
  // of throwing on a null client in the main process.
  const stopBody = fnBody("stopTunnel");
  check(/function stopTunnel\(notify = false, verdict = null\)/.test(stopBody),
    "stopTunnel takes the notify flag (default: the caller manages its own disconnect) and the caller's verdict");
  // `notifyEnd` is given WHICH hop and URL this is: an end that cannot name its
  // own tunnel makes every other tunnel's forwards look dead (main.js) — and the
  // caller's verdict with it, which is the only thing that can tell a window WHY
  // the hop was given up (ui/src/renderer/backend-lifecycle.ts)
  check(stopBody.indexOf("if (notify) notifyEnd(endedId, endedUrl, verdict);") > stopBody.indexOf("stopExecBridge();"),
    "the announcement follows the port teardown, not the reverse");
  check(/function stopTunnel\(notify = false, verdict = null\)/.test(stopBody) &&
    /cb\(id, url, verdict\)/.test(fnBody("notifyEnd")),
    "and the healer's verdict rides with it to the listener, unread: only the healer knows why");
  check(/await stopTunnel\(true, verdict\)/.test(fnBody("healOnce")),
    "the healer announces the teardown of its last resort, with the verdict that caused it");
  check(/if \(!state\.sshClient\) return sock.destroy\(\);/.test(fnBody("forwardServer")),
    "a request racing the teardown fails its own socket (the guard lives in the shared forward factory)");
  check(/forwardServer\(remotePort\)/.test(fnBody("openSessionForward")),
    "…and a session forward is that factory, so the guard covers it too");
  const fwdBody = slicer(TUNNEL_SRC).region("async function establishForwardAndHealth", "establishForwardAndHealth");
  check(/if \(!state\.sshClient\) return sock.destroy\(\);/.test(fwdBody),
    "a stale local forward fails its socket instead of throwing in the main process");

  // 9. a connect that ALWAYS answers. Every door upstream reads "the shell
  // answered" as "the attempt is over" (the page gives its door back, the ladder
  // clears its inFlight), so an attempt whose promise never settles does not
  // merely fail — it takes the door with it and nothing in the process can give
  // it back. That is the field report (「一次断连之后，后续重连全部失效，无法连接任何
  // 远程主机，重启后又可以」): one disconnect left an attempt awaiting an answer
  // that was never coming. The wrapper below is the rule, in the one place it
  // can be stated, and these checks are the rule staying there.
  const wrapperBody = fnBody("connectTunnel");
  check(/Promise\.race\(/.test(wrapperBody) && /connectAttempt\(cfg, report, wire\)/.test(wrapperBody),
    "the connect races its own body against a clock, so an attempt that never answers still gives one");
  check(/res\.__clock/.test(wrapperBody) && /abandonConnect\(cfg, res\.__clock, wire\)/.test(wrapperBody),
    "an expired attempt answers with a verdict instead of its dead promise");
  check(/clock\.stop\(\)/.test(wrapperBody), "…and the clock is disarmed whatever the answer is");
  check(/const report = \(update\) => \{\s*clock\.touch\(\);/.test(wrapperBody),
    "a moving attempt is not a stalled one: progress pushes the clock back (a 78 MB upload is never killed)");
  const abandonBody = fnBody("abandonConnect");
  check(/state\.sshClient === client/.test(abandonBody),
    "a give-up releases only the wire it owns — never a newer dial's");
  check(/wire\.abandoned = true/.test(abandonBody),
    "…and marks the abandoned body, so it cannot install anything later");
  const attemptBody2 = fnBody("connectAttempt");
  check(/if \(wire\) wire\.client = c;/.test(attemptBody2),
    "the attempt keeps the handle of its OWN wire (that is what a give-up releases)");
  check(attemptBody2.indexOf("wire.abandoned") > 0 &&
    attemptBody2.indexOf("wire.abandoned") < attemptBody2.indexOf("return await establishForwardAndHealth"),
    "a body given up on BEFORE the forward opens no listener of its own");

  fs.rmSync(SCRATCH_HOME, { recursive: true, force: true });
  summary("ssh-tunnel");
}

main();
