"use strict";

// Regression test for the field report of 2026-12-02:
//
//   实测通过ssh命令连接可以连接上fanshu@124.220.181.109:6001，但Clutch连接时会持续
//   卡在Connecting提示部分，且连接时会挤掉Clutch对ubuntu@124.220.181.109:22的连接
//
// Two facts, one order. `ssh -p 6001 fanshu@…` works from the user's shell, and the
// hop Clutch already had (ubuntu@…:22) went down the moment the move to
// fanshu@…:6001 was ASKED for. That is the picker's move spending before proving:
// the old hop was dropped/renamed first, and the new dial — over a port that has
// not answered yet — then had nothing to fall back on and the page sat in
// "Connecting" with the working connection already gone.
//
// The fix is make-before-break: a move to a DIFFERENT host while a hop is live is
//   (1) prove the target as its own hop (`connectTunnelOn`, under its own id —
//       exactly what a tab's dial does), and only if that answered
//   (2) give up the old hop (`leaveHop`/`leavePrimaryHop`), and
//   (3) adopt the proven hop as the window's own.
// A proof that fails stops nothing, releases nothing and renames nothing — and it
// says which hop is still standing (`kept`) instead of pretending the window moved.
//
// This runner drives the REAL Android host against a fake tunnel and records the
// order of the calls, because the order IS the fix: an outcome-only test passes on
// the drop-first code too, as long as the dial eventually answers.
//
// Run: node tests/android-switch-test.js

const fs = require("fs");
const os = require("os");
const path = require("path");

// The host writes its wake marker under os.homedir() the moment the ladder's
// standing intent changes (tunnel-ladder's onState), and a switch disarms the old
// intent and arms the new one — so this runner drives exactly that write. Point
// HOME at a scratch dir BEFORE the host is required: the marker lands in the
// test's own tree instead of the user's home.
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "clutch-android-switch-"));
process.env.HOME = HOME;

const { check, summary, uiSource, slicer } = require("./harness.js");

const ROOT = path.join(__dirname, "..");
const { createAndroidHost } = require(path.join(ROOT, "android", "host", "android-host.js"));
const { tunnelId } = require(path.join(ROOT, "ui", "tunnel-core.js"));

// The two machines of the report: the one the window was working on (and that the
// report says was kicked out) and the one it moved to (the port that answers for
// the user's shell but sat in "Connecting" in Clutch).
const HERE = { host: "124.220.181.109", user: "ubuntu", port: 22 };
const HERE_ID = "ubuntu@124.220.181.109:22";
const HERE_URL = "http://127.0.0.1:8891";
const WANT = { host: "124.220.181.109", user: "fanshu", port: 6001 };
const WANT_ID = "fanshu@124.220.181.109:6001";
const WANT_URL = "http://127.0.0.1:8892";
// what `keepPrimaryHop()` answers: the old wire, still up, under its own id
const KEPT_ID = "fanshu@124.220.181.209:6001";

// A tunnel module as the host uses it. Only the primary/"own" hop is modelled in
// state (that is all `tunnelStatus()` reads here); every mutation is RECORDED, so
// the test can assert both that the proof came first and which verbs were never
// reached when it failed.
function fakeTunnel(proof, primary) {
  const calls = [];
  const state = { primary: primary || { active: true, url: HERE_URL, target: { ...HERE } } };
  // the window's own hop as executors.ts reads it (a named endpoint claim goes
  // through the same shape), so a tab can actually ride the hop under test
  const hop = {
    tunnelId: HERE_ID,
    lifecycle: {
      tunnelStatus: () => state.primary,
      restartRemoteServer: async () => ({ ok: true }),
      openSessionForward: async (port) => ({ localPort: port + 2000, close: () => {} }),
    },
  };
  const fake = {
    calls,
    state,
    proof,
    plain: { ok: true, url: "http://127.0.0.1:8893" },
    tunnelStatus: () => state.primary,
    connectTunnelOn: async (id, cfg, progress) => {
      calls.push(["connectTunnelOn", id]);
      if (typeof progress === "function") progress("handshake", 0.4);
      return fake.proof;
    },
    connectTunnel: async (cfg, progress) => {
      calls.push(["connectTunnel", tunnelId(cfg.host, cfg.user, cfg.port)]);
      if (typeof progress === "function") progress("handshake", 0.4);
      return fake.plain;
    },
    keepPrimaryHop: () => {
      calls.push(["keepPrimaryHop"]);
      return KEPT_ID;
    },
    stopTunnelOn: async (id) => {
      calls.push(["stopTunnelOn", id]);
    },
    stopTunnel: async () => {
      calls.push(["stopTunnel"]);
    },
    adoptPrimary: (id) => {
      calls.push(["adoptPrimary", id]);
      state.primary = { active: true, url: WANT_URL, target: { ...WANT } };
      return id;
    },
    listTunnels: () => [],
    statusOf: () => state.primary,
    primaryTunnel: () => hop,
    tunnelFor: (id) => (id === HERE_ID ? hop : null),
    restartRemoteServer: async () => ({ ok: true }),
    openSessionForward: async (port) => ({ localPort: port + 2000, close: () => {} }),
    onTunnelEnd: () => {},
    onHopChanged: () => {},
    // the journal's seam (ui/src/host/ssh-tunnel.ts): a fake that speaks
    // no facts still has to be announceable without one
    setJournalSource: () => {},
    tunnelLog: () => {},
  };
  return fake;
}

function fakeSessions() {
  let seq = 0;
  return {
    supervisorSessionStart: async () => ({ sessionId: "s" + ++seq, port: 30000 + seq }),
    supervisorSessionStop: async () => {},
    startSupervisorHeartbeat: () => ({ stop: () => {} }),
    supervisorShutdown: async () => {},
  };
}

function makeHost(tunnel) {
  const logs = [];
  const host = createAndroidHost({
    tunnel,
    sessions: fakeSessions(),
    log: (...a) => logs.push(a.join(" ")),
  });
  return { host, logs, switchTo: host.handlers.clutchTunnel.switchTo };
}

const names = (calls) => calls.map((c) => c[0]);

async function main() {
  // ---- 1. a proof that FAILS costs the working hop nothing ----
  {
    const tunnel = fakeTunnel({ ok: false, error: "SSH handshake timed out (6001)" });
    const { switchTo } = makeHost(tunnel);
    const res = await switchTo({ ...WANT });
    check(res && res.ok === false, "a dial that never answered is a failed move");
    check(res.kept === HERE_ID, `and it names the hop that is still standing (got ${res.kept})`);
    check(/timed out/.test(res.error || ""), `with the dial's own reason (got ${JSON.stringify(res.error)})`);
    check(
      JSON.stringify(names(tunnel.calls)) === JSON.stringify(["connectTunnelOn"]),
      `nothing else was touched: one proof attempt and no teardown (got ${JSON.stringify(tunnel.calls)})`
    );
    check(
      tunnel.calls[0][1] === WANT_ID,
      `the proof was dialled under the TARGET's own id, not the old hop's (got ${tunnel.calls[0][1]})`
    );
    const st = tunnel.tunnelStatus();
    check(
      st.active === true && st.url === HERE_URL && st.target && st.target.user === HERE.user,
      `the old hop is exactly as it was (got ${JSON.stringify(st)})`
    );
    check(
      res.code === "unknown",
      `and a verdict with no code of its own is classified, not forwarded as prose (got ${JSON.stringify(res.code)})`
    );
  }

  // ---- 1b. the refused proof keeps the CODE, because that is what asks for the
  // password ---------------------------------------------------------------
  //
  // The page decides "ask for a secret" from `code === "auth"` /
  // `"auth-passphrase"` (conn-flow.ts handleSshConnect) — never from the sentence.
  // The phone's handler answered a failed proof with `{ ok:false, error, kept }`
  // and no code, so a password host's refusal was drawn as
  // "connection failed: authentication failed (wrong password or no matching SSH
  // key)" and the dialog never opened. A phone almost always holds a live hop, so
  // every connect is a MOVE and every move comes through here: "no password box
  // for ANY host". (The desktop's copy carried the code since 45fa034; this one
  // was added by 27dfe6a and never got it.)
  {
    const tunnel = fakeTunnel({
      ok: false,
      code: "auth",
      error: "authentication failed (wrong password or no matching SSH key)",
    });
    const { switchTo } = makeHost(tunnel);
    const res = await switchTo({ ...WANT });
    check(
      res && res.ok === false && res.code === "auth",
      `the refused proof answers with the shell's own code (got ${JSON.stringify(res)})`
    );
    check(res.kept === HERE_ID, "and the hop that is still standing is named with it");
    check(
      JSON.stringify(names(tunnel.calls)) === JSON.stringify(["connectTunnelOn"]),
      "still one proof attempt and no teardown"
    );
  }

  // ---- 2. a proof that ANSWERS is adopted, and the old hop is spent after it ----
  {
    const tunnel = fakeTunnel({ ok: true, url: WANT_URL });
    const { switchTo } = makeHost(tunnel);
    const res = await switchTo({ ...WANT });
    check(res && res.ok === true, `a proven hop completes the move (got ${JSON.stringify(res)})`);
    check(res.from === HERE_ID && res.url === WANT_URL,
      `and the answer says which hop it came from and what came up (got ${JSON.stringify(res)})`);
    check(res.kept === KEPT_ID, `the old wire was handed over, not cut (got ${res.kept})`);
    const order = names(tunnel.calls);
    check(
      order.join(" ") === ["connectTunnelOn", "keepPrimaryHop", "stopTunnelOn", "adoptPrimary"].join(" "),
      `the order is prove -> hand over -> stop the old -> adopt (got ${JSON.stringify(tunnel.calls)})`
    );
    check(
      tunnel.calls[0][1] === WANT_ID && tunnel.calls[3][1] === WANT_ID,
      "the hop that was proved is the hop this window ends up on"
    );
    check(tunnel.calls[2][1] === KEPT_ID, "and the hop that was stopped is the hand-over's, not the target's");
    check(
      tunnel.tunnelStatus().target && tunnel.tunnelStatus().target.user === WANT.user,
      "the primary now answers for the machine the user moved to"
    );
  }

  // ---- 2b. a first-host tab riding the old hop survives a picker handover ----
  {
    const tunnel = fakeTunnel({ ok: true, url: WANT_URL });
    const { host } = makeHost(tunnel);
    const tabUrl = await host.hostCore.ensureSlotBackend(host.window, "tab-a");
    check(typeof tabUrl === "string" && tabUrl.length > 0, "a first-host tab is riding the old hop");
    tunnel.calls.length = 0;
    const res = await host.handlers.clutchTunnel.switchTo({ ...WANT });
    check(
      res && res.ok === true && res.kept === KEPT_ID,
      `the move hands the old hop over, not away (got ${JSON.stringify(res)})`
    );
    check(
      names(tunnel.calls).join(" ") === "connectTunnelOn keepPrimaryHop adoptPrimary",
      `prove -> hand over (no stop while a tab rides it) -> adopt (got ${JSON.stringify(tunnel.calls)})`
    );
    const st = host.hostCore.slotStatus(host.window.id, "tab-a");
    check(
      st.claimed && st.url === tabUrl,
      `and the first-host tab keeps its claim and URL (got ${JSON.stringify(st)})`
    );
  }

  // ---- 3. nothing to lose (no live hop, or the same one): the ordinary path ----
  {
    const tunnel = fakeTunnel({ ok: true, url: WANT_URL }, { active: false, url: null, target: null });
    const { switchTo } = makeHost(tunnel);
    const res = await switchTo({ ...WANT });
    check(res && res.ok === true, "with no hop up the switch is just a connect");
    check(
      names(tunnel.calls).join(" ") === "connectTunnel",
      `and it uses the ordinary dial, with no teardown (got ${JSON.stringify(tunnel.calls)})`
    );
  }
  {
    const tunnel = fakeTunnel({ ok: true, url: WANT_URL }, { active: true, url: WANT_URL, target: { ...WANT } });
    const { switchTo } = makeHost(tunnel);
    const res = await switchTo({ ...WANT });
    check(res && res.ok === true, "asking for the hop that is already up is not a move either");
    check(
      names(tunnel.calls).join(" ") === "connectTunnel",
      `the dial's own reuse gate answers it (got ${JSON.stringify(tunnel.calls)})`
    );
  }

  // ---- 4. disconnect is the same step as the switch's second half ----
  // (one implementation, so the wire is handed over before it is stopped on BOTH
  // paths — the second half of "leaving a host means the same thing")
  {
    const tunnel = fakeTunnel({ ok: true, url: WANT_URL });
    const { host } = makeHost(tunnel);
    const res = await host.handlers.clutchTunnel.disconnect();
    check(res && res.ok === true, "disconnect answers ok");
    check(
      names(tunnel.calls).join(" ") === "stopTunnel",
      `with nobody riding the hop it stops it directly (got ${JSON.stringify(tunnel.calls)})`
    );
  }
  {
    // …but a tab on that machine is a reason to keep the wire: the picker's
    // Disconnect ends this window's claim, not the tab's session
    const tunnel = fakeTunnel({ ok: true, url: WANT_URL });
    const { host } = makeHost(tunnel);
    const tabUrl = await host.hostCore.ensureSlotBackend(host.window, "tab-a");
    check(typeof tabUrl === "string" && tabUrl.length > 0, "a tab claimed a session over the window's hop");
    tunnel.calls.length = 0;
    const res = await host.handlers.clutchTunnel.disconnect();
    check(
      res && res.ok === true && res.kept === KEPT_ID,
      `disconnect says which hop it handed over (got ${JSON.stringify(res)})`
    );
    check(
      names(tunnel.calls).join(" ") === "keepPrimaryHop",
      `the rider keeps the wire: nothing is stopped or released (got ${JSON.stringify(tunnel.calls)})`
    );
    const st = host.hostCore.slotStatus(host.window.id, "tab-a");
    check(
      st.claimed && st.url === tabUrl,
      `and the tab keeps its claim and URL untouched (got ${JSON.stringify(st)})`
    );
  }

  // ---- 4b. a tab's dial is its machine's own hop, not the window's tunnel ----
  {
    const tunnel = fakeTunnel({ ok: true, url: WANT_URL });
    const { host } = makeHost(tunnel);
    const resA = await host.handlers.clutchTunnel.connect({ ...HERE, endpoint: true });
    check(resA && resA.ok === true, "a first-host tab's endpoint dial answers ok");
    check(
      tunnel.calls.length === 1 && tunnel.calls[0][0] === "connectTunnelOn" && tunnel.calls[0][1] === HERE_ID,
      `it dials that endpoint's own hop (got ${JSON.stringify(tunnel.calls)})`
    );
    tunnel.calls.length = 0;
    const resB = await host.handlers.clutchTunnel.connect({ ...WANT, endpoint: true });
    check(resB && resB.ok === true, "a second-host tab's endpoint dial answers ok");
    check(
      tunnel.calls.length === 1 && tunnel.calls[0][0] === "connectTunnelOn" && tunnel.calls[0][1] === WANT_ID,
      `a second host is a second hop, not the window's tunnel (got ${JSON.stringify(tunnel.calls)})`
    );
    tunnel.calls.length = 0;
    await host.handlers.clutchTunnel.connect({ ...WANT });
    check(
      tunnel.calls.length === 1 && tunnel.calls[0][0] === "connectTunnel" && tunnel.calls[0][1] === WANT_ID,
      `while the picker's own connect still goes through the window's primary seam (got ${JSON.stringify(tunnel.calls)})`
    );
  }

  // ---- 5. the desktop shell makes the same move, in the same order ----
  // (source-level: the Electron handler needs a window, an ipcMain and a real ssh
  // client — the phone's runner above proves the behaviour, and these lines keep
  // the desktop's copy from drifting back to drop-first.)
  {
    const HOSTSRC = fs.readFileSync(path.join(ROOT, "ui", "src", "host", "main.ts"), "utf8");
    const open = HOSTSRC.indexOf('ipcMain.handle("tunnel:switch"');
    check(open > 0, "the desktop shell has a tunnel:switch handler");
    const body = slicer(HOSTSRC).bodyEnd(HOSTSRC.indexOf("{", open));
    const handler = HOSTSRC.slice(open, body);
    const prove = handler.indexOf("tunnel.connectTunnelOn(");
    const spend = handler.indexOf("leavePrimaryHop(e.sender.id");
    const adopt = handler.indexOf("tunnel.adoptPrimary(");
    check(prove > 0, "it proves the target as its own hop");
    check(
      prove < spend && spend < adopt,
      `in the order prove -> spend -> adopt (prove ${prove}, spend ${spend}, adopt ${adopt})`
    );
    check(
      /if \(!proof \|\| !proof\.ok\) \{[\s\S]*?return \{ ok: false, code: [^}]*error, kept: hereId \};/.test(handler),
      "a failed proof answers with the hop that is still standing"
    );
    const beforeSpend = handler.slice(0, spend);
    check(
      !/stopTunnelOn\(|stopTunnel\(|keepPrimaryHop\(|adoptPrimary\(/.test(beforeSpend),
      "and nothing is stopped, kept or renamed before the proof has answered"
    );
    check(
      /async function stopIdleTunnels\(except = null\) \{/.test(HOSTSRC) &&
        /if \(except && t\.url === except\) continue;/.test(HOSTSRC),
      "the idle reaper is told which just-proved hop not to reap"
    );
    check(
      /leavePrimaryHop\(e\.sender\.id, \{ handover: true, except: proof\.url \}\)/.test(handler),
      "the switch asks for the hand-over explicitly, leaving the proven hop alone"
    );
    check(
      /ipcMain\.handle\("tunnel:disconnect", async \(e, what\) => \{[\s\S]*?const left = await leavePrimaryHop\(e\.sender\.id\);/.test(HOSTSRC),
      "tunnel:disconnect is the same step, so both paths hand over before they stop"
    );
  }

  // ---- 5b. the phone's copy of that handler answers in the same shape ----
  // (the desktop and the phone each have a `switchTo`; the code that lets the page
  // ask for a password was added to one and not the other once already)
  {
    const ANDSRC = fs.readFileSync(
      path.join(ROOT, "android", "host", "src", "android-host.ts"),
      "utf8"
    );
    check(
      /return \{ ok: false, code: \(proof && proof\.code\) \|\| "unknown", error, kept: hereId \};/.test(ANDSRC),
      "the phone's refused proof carries the code the page asks about"
    );
    check(
      /proof = \{ ok: false, code: "unknown", error: String\(\(e && e\.message\) \|\| e\) \};/.test(ANDSRC),
      "and a throw out of the dial is classified, not forwarded as prose"
    );
  }

  // ---- 6. the page asks for the move, and does not spend it first ----
  {
    const APP = uiSource();
    check(
      /const dial = typeof opts\.dial === "function" \? opts\.dial : \(cfg\) => window\.clutchTunnel\.connect\(cfg\);/.test(APP),
      "handleSshConnect takes the dial from its caller (one attempt, either kind of move)"
    );
    check(
      /if \(door === "bar"\) lastConn = \{ host, user, port, statusEl, dial \};/.test(APP),
      "the bar's Retry remembers WHICH move it was"
    );
    // the door is the CALLER's statement (conn-flow's handleSshConnect takes it as
    // an argument now instead of guessing it back out of an element id), so the
    // press that repeats the bar's attempt has to name the bar: `lastConn` is only
    // ever set by a bar attempt, and the verdict it writes must land on the bar
    const retryAt = APP.indexOf('$("#conn-retry")');
    const retryPress = APP.slice(retryAt, retryAt + 400);
    check(
      /handleSshConnect\(lastConn\.host, lastConn\.user, lastConn\.port, lastConn\.statusEl, "bar", \{\s*dial: lastConn\.dial,\s*\}\);/.test(retryPress),
      "so a Retry repeats the same make-before-break move, and says the bar is where it is shown"
    );
    const open = APP.indexOf("export async function connSwitch(");
    check(open > 0, "connSwitch is the picker's move");
    const body = APP.slice(open, APP.indexOf("\n}\n", open));
    const switchBranch = body.indexOf('typeof window.clutchTunnel.switchTo === "function"');
    const drop = body.indexOf("await dropTunnel();");
    check(switchBranch > 0, "the renderer prefers the shell's switch (prove first)");
    check(
      switchBranch < drop,
      `and reaches for it before any drop-first path (switch ${switchBranch}, drop ${drop})`
    );
    check(
      /dial: \(cfg\) => window\.clutchTunnel\.switchTo\(cfg\)/.test(body),
      "the move it makes IS the switch, not a connect that spends the old hop"
    );
    const move = body.indexOf("const ok = await handleSshConnect(");
    const mirror = body.indexOf("await refreshHopMirror();");
    check(
      move > switchBranch && mirror > move,
      `and it re-reads which hops are up afterwards: the shell stopped one without announcing it (move ${move}, mirror ${mirror})`
    );
    const upToSwitch = body.slice(body.indexOf("const leaving ="), switchBranch);
    check(
      upToSwitch.indexOf("localStorage.removeItem") < 0 && upToSwitch.indexOf("dropTunnel(") < 0,
      "and the standing intent is not cleared (nor the hop dropped) on the way to it"
    );
  }

  fs.rmSync(HOME, { recursive: true, force: true });
  summary("android-switch");
}

main().catch((e) => {
  try {
    fs.rmSync(HOME, { recursive: true, force: true });
  } catch (_e) {
    /* the assertion output matters more than the scratch dir */
  }
  console.error("FAILED:", e && e.stack ? e.stack : e);
  process.exit(1);
});
