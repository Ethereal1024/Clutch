// The temporary acceptance patch, held to the same rule as everything else: it
// ships BYTES, it never decides anything. What these checks pin is the four ways
// such a pipe silently lies — a ship with no hop, a delta that re-sends or skips,
// a half line cut in two, and a failed send that moves the offset anyway (the
// outage this patch exists to capture would then be the one thing missing).
//
// Run: node tests/log-ship.test.js
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { check, summary } = require("./harness.js");
const { createLogShip, sources, deviceName, FAR_LOG } = require("../ui/log-ship.js");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "clutch-logship-"));

function home(name) {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, ".clutch"), { recursive: true });
  return dir;
}

function write(file, text, mode = "a") {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs[mode === "a" ? "appendFileSync" : "writeFileSync"](file, text);
}

function fakeTunnel() {
  // `calls` is the SHIPS (an append to the far file); `asks` is every exec, read
  // or write. A ship now asks two questions before it appends (how big is the far
  // side's own log, then its bytes after the offset), and a check that meant "the
  // far side was not touched" must not be fooled by that distinction.
  const calls = [];
  const asks = [];
  let up = true;
  let code = 0;
  let far = ""; // the far machine's /tmp/clutch-server.log, as this fake serves it
  let farQuiet = false; // the far read gets no answer (a hop that went away)
  return {
    calls,
    asks,
    setUp: (v) => (up = v),
    setCode: (v) => (code = v),
    setFar: (v) => (far = v),
    setFarQuiet: (v) => (farQuiet = v),
    tunnelStatus: () => ({ active: up }),
    remoteExec: (cmd, timeoutMs, binary, stdin) => {
      asks.push({ cmd, timeoutMs, binary, stdin });
      if (cmd.startsWith("wc -c < ")) {
        if (farQuiet) return Promise.resolve({ code: 1, stdout: "", stderr: "no route" });
        return Promise.resolve({ code: 0, stdout: String(Buffer.byteLength(far, "utf8")), stderr: "" });
      }
      if (cmd.startsWith("tail -c +")) {
        if (farQuiet) return Promise.resolve({ code: 1, stdout: "", stderr: "no route" });
        const from = Number(/^tail -c \+(\d+)/.exec(cmd)[1]);
        const take = Number(/head -c (\d+)/.exec(cmd)[1]);
        const bytes = Buffer.from(far, "utf8");
        return Promise.resolve({ code: 0, stdout: bytes.subarray(from - 1, from - 1 + take).toString("utf8"), stderr: "" });
      }
      calls.push({ cmd, timeoutMs, binary, stdin });
      return Promise.resolve({ code, stdout: "", stderr: code ? "boom" : "" });
    },
  };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

async function main() {
  // ---- 1. no hop, no ship: the offset must not move either ----
  {
    const h = home("nohop");
    write(path.join(h, ".clutch", "tunnel.log"), "line one\n");
    const t = fakeTunnel();
    t.setUp(false);
    const ship = createLogShip({ tunnel: t, home: h, log: () => {} });
    const r = await ship.ship();
    check(r.ok === false && r.reason === "no hop", "no hop: the ship answers 'no hop'");
    check(t.calls.length === 0 && t.asks.length === 0, "no hop: nothing reaches the far side");
    t.setUp(true);
    const r2 = await ship.ship();
    check(r2.ok === true && r2.bytes > 0, "the hop is back: the lines written while it was down ship now");
    check(String(t.calls[0].stdin).includes("line one"), "…and they are the ORIGINAL lines, not just the new ones");
  }

  // ---- 2. where it lands, and what the command is ----
  {
    const h = home("where");
    write(path.join(h, ".clutch", "tunnel.log"), "[t] hop lost\n");
    write(path.join(h, "boot-trace.log"), "[boot] main entered\n");
    write(path.join(h, "diag.log"), "[t] I/TunnelService [wake] CPU held: wanted\n");
    const t = fakeTunnel();
    const ship = createLogShip({
      tunnel: t,
      home: h,
      log: () => {},
      now: () => new Date("2026-03-04T05:06:07.000Z"),
    });
    await ship.ship();
    const cmd = t.calls[0].cmd;
    check(cmd.includes('mkdir -p "$HOME/.clutch/phone-logs"'), "the remote directory is created on the far side");
    check(cmd.includes("cat >> "), "the ship APPENDS (one file per app life, never a rewrite)");
    check(ship.remoteFile.endsWith(".log") && ship.remoteFile.includes("2026-03-04T05-06-07"), `the file name carries this life's start (${ship.remoteFile})`);
    check(!ship.remoteFile.includes(":"), "…with no colons (a name a shell and a laptop both accept)");
    check(t.calls[0].timeoutMs === 60000 && t.calls[0].binary === false, "the exec is a 60s text call");
    const payload = String(t.calls[0].stdin);
    check(payload.includes("=== clutch phone log"), "the payload says what it is");
    check(payload.includes("=== host ") && payload.includes("=== boot ") && payload.includes("=== android "),
      "all three files travel together (the hop, the boot, the Kotlin shell's wake lines)");
    check(payload.includes("[wake] CPU held"), "…including the Kotlin side, which logcat was the only way to read before");
  }

  // ---- 3. deltas: the second ship carries what the first did not ----
  {
    const h = home("delta");
    const logFile = path.join(h, ".clutch", "tunnel.log");
    write(logFile, "first\n");
    const t = fakeTunnel();
    const ship = createLogShip({ tunnel: t, home: h, log: () => {} });
    await ship.ship();
    const quiet = await ship.ship();
    check(quiet.ok === true && quiet.bytes === 0 && t.calls.length === 1,
      "a ship with nothing new answers ok and touches the far side not at all (an empty append would make the far timeline lie)");
    write(logFile, "second\n");
    await ship.ship();
    const third = String(t.calls[1].stdin);
    check(third.includes("second") && !third.includes("first\n"), "only the new line ships the second time");
    check(third.includes("bytes 6..13 of 13"), `the header names the range it took (${/bytes [0-9.]+ of [0-9]+/.exec(third)})`);
  }

  // ---- 4. a half line waits: the tail offset is a byte count, not a rejoin ----
  {
    const h = home("halfline");
    const logFile = path.join(h, ".clutch", "tunnel.log");
    write(logFile, "whole\n");
    const t = fakeTunnel();
    const ship = createLogShip({ tunnel: t, home: h, log: () => {} });
    await ship.ship();
    write(logFile, "half");
    await ship.ship();
    check(t.calls.length === 1, "a line that has not ended yet is not shipped (and nothing else is sent either)");
    write(logFile, " done\n");
    await ship.ship();
    const whole = String(t.calls[1].stdin);
    check(whole.includes("half done\n"), "…and it ships whole, once the newline arrives");
    check(!whole.includes("whole\n"), "the completed line does not drag the shipped one with it");
  }

  // ---- 5. a roll under us restarts at 0 instead of shipping nothing ----
  {
    const h = home("roll");
    const logFile = path.join(h, ".clutch", "tunnel.log");
    write(logFile, "old line that is long enough\n");
    const t = fakeTunnel();
    const ship = createLogShip({ tunnel: t, home: h, log: () => {} });
    await ship.ship();
    fs.writeFileSync(logFile, "new\n"); // the roll wrote a shorter file
    await ship.ship();
    const second = String(t.calls[1].stdin);
    check(second.includes("new\n"), "a shorter file than the offset is a roll: the new bytes ship");
    check(second.includes("bytes 0..4"), "…from the start of the file");
  }

  // ---- 6. a FAILED send leaves the offset where it was ----
  {
    const h = home("fail");
    const logFile = path.join(h, ".clutch", "tunnel.log");
    write(logFile, "the outage\n");
    const t = fakeTunnel();
    const lines = [];
    const ship = createLogShip({ tunnel: t, home: h, log: (l) => lines.push(l) });
    t.setCode(1);
    const r = await ship.ship();
    check(r.ok === false && /exited 1/.test(r.reason), "a far side that exits non-zero is a failed ship");
    check(ship.state().lastError.includes("exited 1"), "the failure is in the state a report reads");
    check(lines.some((l) => l.startsWith("[log-ship] could not ship")), "…and in the tunnel log, once");
    t.setCode(0);
    await ship.ship();
    check(String(t.calls[1].stdin).includes("the outage"), "the SAME bytes go on the next ship (nothing was lost)");
  }

  // ---- 7. the tail is a tail, and it starts on a line ----
  {
    const h = home("cap");
    const logFile = path.join(h, ".clutch", "tunnel.log");
    const line = (i) => `[t${i}] ${"x".repeat(30)}\n`;
    for (let i = 0; i < 10; i++) write(logFile, line(i));
    const t = fakeTunnel();
    const ship = createLogShip({ tunnel: t, home: h, log: () => {}, maxBytes: 100 });
    await ship.ship();
    const payload = String(t.calls[0].stdin);
    check(payload.includes("of " + fs.statSync(logFile).size), "the header says how big the whole file is");
    check(!payload.includes("[t0]") && !payload.includes("[t1]"), "a first ship of a big file is the TAIL, not the whole file");
    const block = payload.split("=== host ")[1].split("\n").slice(1);
    check(/^\[t\d\]/.test(block[0]), `the span starts on a whole line, never mid-line (${JSON.stringify(block[0])})`);
    check(block[block.length - 1] === "" || /^\[t\d\]/.test(block[block.length - 1]), "…the newest line ends the span");
    check(payload.includes("\n[t9]"), "the newest line is in it");
    // the offset is where the take ended: the very next ship has nothing to add
    await ship.ship();
    check(t.calls.length === 1, "the capped take leaves the offset at its end (no repeat, no gap)");
  }

  // ---- 8. the timer is one, and stop() clears it ----
  {
    const h = home("timer");
    const t = fakeTunnel();
    let armed = null;
    let cleared = null;
    const ship = createLogShip({
      tunnel: t,
      home: h,
      log: () => {},
      intervalMs: 1234,
      setTimer: (fn, ms) => {
        armed = { fn, ms };
        return { id: 1 };
      },
      clearTimer: (h2) => (cleared = h2),
    });
    ship.start();
    ship.start();
    check(armed && armed.ms === 1234, "start() arms one interval at the injected period");
    check(ship.state().running === true, "state() says the timer is running");
    ship.stop();
    check(cleared && cleared.id === 1, "stop() clears the same handle");
    check(ship.state().running === false, "…and state() agrees");
    // the timer's own callback is a ship, and a ship with no hop is silent
    t.setUp(false);
    armed.fn();
    await tick();
    check(t.calls.length === 0, "the tick is a no-op while no hop is up");
  }

  // ---- 9. the files it reads are the three the engine writes ----
  {
    const h = home("sources");
    const names = sources(h).map((s) => path.relative(h, s.file));
    check(names.length === 3 && names.join(",") === [".clutch/tunnel.log", "boot-trace.log", "diag.log"].join(","),
      `the sources are the engine's own three files (${names.join(", ")})`);
  }

  // ---- 10. a held hop is a wire too: the window's own hop is not the only one ----
  {
    const h = home("held");
    write(path.join(h, ".clutch", "tunnel.log"), "over a tab's dial\n");
    const viaInstance = [];
    const own = [];
    // only the ships: a ship also asks how big the far side's log is, and that is
    // a question, not an append
    const appends = (rows) => rows.filter((c) => String(c.cmd).includes("cat >>"));
    const t = {
      // the window's own hop is DOWN (a tab's dial is the only live wire)
      tunnelStatus: () => ({ active: false }),
      remoteExec: (...a) => {
        own.push({ id: null, cmd: a[0], stdin: a[3] });
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      },
      listTunnels: () => [
        { tunnelId: "u@h:22", active: false },
        { tunnelId: "u@h:2222", active: true },
      ],
      tunnelFor: (id) => ({
        remote: {
          remoteExec: (...a) => {
            viaInstance.push({ id, cmd: a[0], stdin: a[3] });
            return Promise.resolve({ code: 0, stdout: "", stderr: "" });
          },
        },
      }),
    };
    const ship = createLogShip({ tunnel: t, home: h, log: () => {} });
    const r = await ship.ship();
    check(r.ok === true && r.bytes > 0, "the logs ship over a hop the window does not drive (a tab's dial is still a wire)");
    check(own.length === 0, "…and not over the window's own hop, which is down");
    check(appends(viaInstance).length === 1 && viaInstance[0].id === "u@h:2222",
      `the hop it used is the one that is UP (${viaInstance.map((c) => c.id).join(",") || "none"} — a listed hop that is down is not a wire)`);
    check(String(appends(viaInstance)[0].stdin).includes("hop: u@h:2222"), "the payload names the hop the bytes went over");
    check(String(appends(viaInstance)[0].stdin).includes("over a tab's dial"), "…and it is the same span, header and all");
    // the window's own hop comes back: it wins, and the held hop is not used
    t.tunnelStatus = () => ({ active: true });
    write(path.join(h, ".clutch", "tunnel.log"), "and then the window's own\n");
    await ship.ship();
    check(appends(own).length === 1 && appends(viaInstance).length === 1, "when the window's own hop is up it carries the bytes (the ladder's hop is the one a report reads first)");
  }

  // ---- 11. a host with no remote exec says so instead of throwing ----
  {
    const h = home("noexec");
    write(path.join(h, ".clutch", "tunnel.log"), "x\n");
    const ship = createLogShip({ tunnel: { tunnelStatus: () => ({ active: true }) }, home: h, log: () => {} });
    const r = await ship.ship();
    check(r.ok === false && /no remote exec/.test(r.reason), "no remote exec: a reason, not a crash");
  }

  // ---- 12. the far file is named after THIS device, not "localhost" ----
  //
  // Android's libnode answers `os.hostname()` with "localhost" for every phone,
  // so two devices' logs landed under names a reader cannot tell apart — and the
  // acceptance run's question is what THAT phone did.
  {
    const h = home("device");
    const local = deviceName({ env: {}, hostname: "localhost", home: h });
    check(/^phone-[0-9a-f]{6}$/.test(local), `a nameless host gets a phone-<6hex> id (${local})`);
    check(deviceName({ env: {}, hostname: "localhost", home: h }) === local, "…and the SAME id next time: it is written down, not re-invented per life");
    check(
      fs.readFileSync(path.join(h, ".clutch", "device-id"), "utf8").trim() === local,
      "…in ~/.clutch/device-id, the one place that survives a relaunch"
    );
    check(deviceName({ env: {}, hostname: "pixel-7", home: h }) === "pixel-7", "a real hostname IS the name a reader wants");
    check(
      deviceName({ env: { CLUTCH_DEVICE: "lab phone 2" }, hostname: "pixel-7", home: h }) === "lab-phone-2",
      "CLUTCH_DEVICE wins (and is made safe for a filename) when a run wants to name the life itself"
    );
    // the name reaches the file the ship writes to
    write(path.join(h, ".clutch", "tunnel.log"), "named\n");
    const t = fakeTunnel();
    const ship = createLogShip({
      tunnel: t,
      home: h,
      device: local, // what deviceName answered above is what createLogShip resolves on the phone
      log: () => {},
      now: () => new Date("2026-03-04T05:06:07.000Z"),
    });
    await ship.ship();
    check(String(t.calls[0].cmd).includes(`${local}-2026-03-04T05-06-07-000Z.log`), "the remote file carries that name and the life's start");
    check(String(t.calls[0].stdin).includes(`device: ${local}`), "…and the payload says which device wrote it");
  }

  // ---- 13. the OTHER timeline: the far side's own log, over the same hop ----
  //
  // The sixth field report was two machines' lines read as one: the phone's
  // tunnel.log said the hop died, and the far supervisor's /tmp/clutch-server.log
  // said when it reaped the session — but nothing shipped that file, so "the reaper
  // took it four minutes earlier" was an inference. This is the pipe for it.
  {
    const h = home("far");
    write(path.join(h, ".clutch", "tunnel.log"), "hop lost\n");
    const t = fakeTunnel();
    const farOne = "2026-12-11T14:32:00.000Z [supervisor] reaping stale session 1506e38f1c83: silent 300.0s\n";
    t.setFar(farOne);
    const ship = createLogShip({ tunnel: t, home: h, log: () => {} });
    await ship.ship();
    check(t.calls.length === 1, "one append carries both timelines");
    const payload = String(t.calls[0].stdin);
    check(payload.includes(`=== far ${FAR_LOG} — bytes 0..${Buffer.byteLength(farOne)} of ${Buffer.byteLength(farOne)} ===`),
      `the far block names the file and the range (${(payload.split("=== far ")[1] || "").split("\n")[0]})`);
    check(payload.includes("reaping stale session 1506e38f1c83"), "…and the line the report could only infer before");
    check(payload.indexOf("=== host ") < payload.indexOf("=== far "), "the phone's own narrative comes first, the far side's after it");
    // nothing new on either side: not one append
    const quiet = await ship.ship();
    check(quiet.ok === true && quiet.bytes === 0 && t.calls.length === 1, "a quiet minute appends nothing, on either timeline");
    // the far log grows while the phone says nothing: only the new line travels
    t.setFar(farOne + "2026-12-11T14:33:00.000Z [supervisor] session 1506e38f1c83 stopped\n");
    await ship.ship();
    const next = String(t.calls[1].stdin);
    check(next.includes("session 1506e38f1c83 stopped"), "a far line written while the phone was quiet still ships");
    check(!next.includes("reaping stale session"), "…and the far side's delta is a delta (no re-send)");
  }

  // ---- 14. a far read that got no answer does not move the offset ----
  //
  // The hop that goes away mid-read is exactly the moment the far log matters, and
  // an offset advanced on a question nobody answered drops the lines the report
  // needs — the same rule the phone's own files already keep.
  {
    const h = home("farquiet");
    write(path.join(h, ".clutch", "tunnel.log"), "one\n");
    const t = fakeTunnel();
    t.setFar("far one\n");
    const ship = createLogShip({ tunnel: t, home: h, log: () => {} });
    await ship.ship();
    check(String(t.calls[0].stdin).includes("far one"), "the first ship takes it");
    t.setFar("far one\nfar two\n");
    t.setFarQuiet(true);
    const r = await ship.ship();
    check(r.ok === true && t.calls.length === 1, "a far read with no answer ships nothing and is not an error");
    t.setFarQuiet(false);
    await ship.ship();
    check(String(t.calls[1].stdin).includes("far two"), "the lines written while it could not be read are still pending afterwards");
    check(!String(t.calls[1].stdin).includes("far one\n"), "…and the line already shipped is not sent twice");
  }

  // ---- 15. a first far read is a TAIL that starts on a whole line ----
  //
  // That file outlives the app and may hold another life's (or another phone's)
  // session; a first ship that took it whole would bury this report in it, and one
  // that cut mid-line would hand a reader half a sentence.
  {
    const h = home("farcap");
    const t = fakeTunnel();
    const rows = [];
    for (let i = 0; i < 40; i++) rows.push(`[far ${i}] ${"z".repeat(20)}\n`);
    t.setFar(rows.join(""));
    const ship = createLogShip({ tunnel: t, home: h, log: () => {}, farMaxBytes: 200 });
    await ship.ship();
    const payload = String(t.calls[0].stdin);
    const block = payload.split("=== far ")[1].split("\n").slice(1);
    check(/^\[far \d+\]/.test(block[0]), `the far span starts on a whole line (${JSON.stringify(block[0])})`);
    check(payload.includes("[far 39]"), "the newest far line is in it");
    check(!payload.includes("[far 0]"), "a first read of a long far log is the TAIL, not the whole file");
    // the offset is where the take ended: the next ship has nothing to add
    await ship.ship();
    check(t.calls.length === 1, "…and the capped take leaves the offset at its end (no repeat, no gap)");
  }

  // ---- 16. the file it reads is the one the start command writes ----
  //
  // A far source pointed at a path nothing redirects to would ship an empty file
  // forever and look exactly like a quiet machine.
  {
    const boot = fs.readFileSync(path.join(__dirname, "..", "ui", "src", "host", "tunnel-bootstrap.ts"), "utf8");
    check(boot.includes(`const START_LOG = "${FAR_LOG}"`), `tunnel-bootstrap's START_LOG is the far log this ship reads (${FAR_LOG})`);
    check(boot.includes(">>${log} 2>&1"), "…and it is APPENDED to by the start command (the previous session's death is the evidence)");
  }

  fs.rmSync(root, { recursive: true, force: true });
  summary("log-ship");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
