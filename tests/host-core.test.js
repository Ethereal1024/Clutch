// Hermetic check of the session-claim state machine (ui/host-core.js).
// Everything platform-shaped is faked, so the machine that main.js AND the
// future Android host both run is exercised directly: claim/dedup, remote vs
// local claims, heartbeat self-heal, re-bind over a bounced hop, supersede
// guards, shutdown fan-out.
//
// The "where does it run" half is the REAL executor table (ui/executors.js) over
// a fake hop module and a fake local supervisor — the point of the table is that
// this test does not have to re-implement its decisions, and that host-core sees
// one kind of endpoint either way.
// Run: node tests/host-core.test.js
const assert = require("assert");
const { createHostCore } = require("../ui/host-core");
const { createExecutors, LOCAL_ID } = require("../ui/executors");

const tick = () => new Promise((r) => setImmediate(r));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// this machine's supervisor, and the one machine a hop could be open to
const LOCAL_BASE = "http://127.0.0.1:8890";
const FAR = { host: "far.example", user: "me", port: 22 };
const FAR_ID = "me@far.example:22"; // tunnel-core's tunnelId spelling: user@host:port
const FAR_BASE = "http://127.0.0.1:8891";

function fakeSessions() {
  const calls = { started: [], stopped: [], shutdown: [], forwards: [], heartbeats: [], reclaims: [] };
  let seq = 0;
  const beats = [];
  const self = {
    calls,
    beats,
    // what the far supervisor answers to "may this stranded claim be revoked?"
    // (POST /api/locks/reclaim): { revoked, why, before } — scenarios replace it
    reclaimAnswer: null,
    supervisorReclaimLock: async (base, project, witness) => {
      calls.reclaims.push({ base, project, witness });
      if (self.reclaimAnswer) return self.reclaimAnswer(base, project, witness);
      return { revoked: true, why: "revoked", before: { held: true } };
    },
    // what the supervisor answers to "is this session still there?" — the
    // re-claim's first question, in the client's own three states: true (it
    // vouches for the session), false (it says it no longer holds it) and null
    // (the question could not be asked — no route to the supervisor). Scenarios
    // flip it to say the far host really dropped the session instead of just
    // this client's forward to it.
    sessionAlive: true,
    supervisorSessionStart: async (base, ...rest) => {
      calls.started.push({ base, rest });
      return { sessionId: "s" + ++seq, port: 30000 + seq };
    },
    supervisorSessionStop: (base, sid) => calls.stopped.push({ base, sid }),
    supervisorSessionHeartbeat: async (base, sid) => {
      calls.heartbeats.push({ base, sid });
      return self.sessionAlive;
    },
    startSupervisorHeartbeat: (base, sid, onFail) => {
      const h = { base, sid, onFail, stopped: false };
      beats.push(h);
      return { stop: () => (h.stopped = true) };
    },
    supervisorShutdown: (base) => calls.shutdown.push(base),
  };
  return self;
}

function fakeWin(id) {
  return {
    id,
    destroyed: false,
    sent: [],
    isDestroyed() {
      return this.destroyed;
    },
    send(ch, payload) {
      this.sent.push([ch, payload]);
    },
  };
}

// deps factory; each knob is reconfigurable per scenario via .over
//
// `tunnel` is the mutable hop the fake module reports (active/url/target/
// execBridge): scenarios flip it to model a hop that comes back with a new
// forward URL, one that is up but serving nothing, or one that is gone.
//   over.openSessionForward / over.restartRemoteServer  the hop's two verbs
//   over.local        the local supervisor (null = a host with no local mode)
//   over.sessions     the supervisor HTTP client, faked
function makeCore({ tunnel = { active: false, url: null }, over = {} } = {}) {
  const sessions = over.sessions || fakeSessions();
  const state = { wakes: [], logs: [] };
  const log = (...a) => state.logs.push(a.join(" "));

  const hop = {
    tunnelId: FAR_ID,
    lifecycle: {
      tunnelStatus: () => ({
        active: !!tunnel.active,
        url: tunnel.url || null,
        target: tunnel.target === undefined ? FAR : tunnel.target,
        execBridge: tunnel.execBridge,
      }),
      openSessionForward:
        over.openSessionForward ||
        (async (port) => {
          sessions.calls.forwards.push(port);
          return { localPort: port + 1000, close: () => (sessions.calls.forwards.closed = true) };
        }),
      restartRemoteServer: over.restartRemoteServer || (async () => ({ ok: true })),
    },
  };
  // the hop module's surface (ui/ssh-tunnel.ts): primaryTunnel / tunnelFor / listTunnels
  const tunnelModule = {
    primaryTunnel: () => hop,
    tunnelFor: (id) => (id === FAR_ID ? hop : null),
    listTunnels: () => (tunnel.active || tunnel.url ? [hop] : []),
  };
  const local =
    over.local === undefined
      ? {
          base: () => LOCAL_BASE,
          wake: async () => {
            state.wakes.push(1);
            return { ok: true, mine: true, code: "mine", build: "0.0.0-test", error: "" };
          },
        }
      : over.local;

  const executors =
    over.executors || createExecutors({ tunnel: tunnelModule, local, log });
  const core = createHostCore({ executors, log, sessions, clocks: over.clocks });

  // "a session was started on THIS machine": the base the supervisor client was
  // handed is the one and only tell — a local session is an ordinary session on
  // this machine's supervisor, not a second code path
  const localStarts = () => sessions.calls.started.filter((c) => c.base === LOCAL_BASE);
  const localStops = () => sessions.calls.stopped.filter((c) => c.base === LOCAL_BASE);

  return { core, sessions, state, deps: { executors, local, sessions, log }, localStarts, localStops };
}

async function main() {
  // 1. hop active: a remote claim through the tunnel's forwarded supervisor
  {
    const { core, sessions } = makeCore({ tunnel: { active: true, url: FAR_BASE } });
    const url = await core.ensureSlotBackend(fakeWin(1));
    assert.strictEqual(url, "http://127.0.0.1:31001", "remote claim forwards the session port");
    assert.strictEqual(sessions.calls.started[0].base, FAR_BASE);
    // Nothing about a model travels with the claim: the run's model calls are
    // made in THIS process (ui/llm-client), so the far side is never handed an
    // endpoint, a model name or a knob — and never has one to go stale on. The
    // ONE extra argument is the log sink (`say`), which is how a start that
    // failed gets its port and its cause into the tunnel log.
    assert.deepStrictEqual(
      sessions.calls.started[0].rest.map((m) => (m && typeof m === "object" ? Object.keys(m).sort().join(",") : m)),
      ["say"],
      "the claim names the supervisor and nothing else",
    );
    // second ensure: same window reuses its backend, no new session child
    assert.strictEqual(await core.ensureSlotBackend(fakeWin(1)), url, "existing remote backend is reused");
    assert.strictEqual(sessions.calls.started.length, 1);
    assert.strictEqual(core.backendCount(), 1);
  }

  // 2. notify=true pushes backend:base-changed
  {
    const { core, sessions } = makeCore();
    const w = fakeWin(2);
    const url = await core.ensureSlotBackend(w, "", true);
    // TWO pushes, two facts, one author each: the session says which session
    // this slot is bound to (its fold), and the shell says where the page should
    // talk to it. Neither is derived from the other.
    const folds = w.sent.filter(([ch]) => ch === "journal:fold");
    assert.strictEqual(folds.length, 1, "one accepted fact, one push");
    assert.deepStrictEqual(folds[0][1].fold.binding.ident, { session: "s1", where: LOCAL_ID },
      "the binding names the session the supervisor handed back and the machine it runs on");
    assert.deepStrictEqual(
      folds[0][1].fold.unheard,
      ["viewer", "hop", "turn", "claim", "route:supervisor", "route:session"],
      "the channels nobody has spoken about are unheard, not false"
    );
    assert.deepStrictEqual(
      w.sent.filter(([ch]) => ch !== "journal:fold"),
      [["backend:base-changed", url]],
      "local claim notifies"
    );
    assert.strictEqual(url, "http://127.0.0.1:30001",
      "a local session needs no forward: the port it listens on IS the URL");
  }

  // 3. overlapping claims share ONE in-flight session (no double spawn)
  {
    const sessions = fakeSessions();
    const orig = sessions.supervisorSessionStart;
    sessions.supervisorSessionStart = async (...a) => {
      await sleep(40);
      return orig(...a);
    };
    const { core, localStarts } = makeCore({ over: { sessions } });
    const w = fakeWin(3);
    const [a, b] = await Promise.all([core.ensureSlotBackend(w), core.ensureSlotBackend(w)]);
    assert.strictEqual(a, b, "concurrent ensures get the same URL");
    assert.strictEqual(localStarts().length, 1, "one session child for overlapping claims");
  }

  // 4. Android shape: no hop serving and no local mode -> null (renderer shows
  //    "not running"). There is no endpoint at all, which is what the table says
  //    when this build has no supervisor of its own.
  {
    const { core, state } = makeCore({ over: { local: null } });
    const w = fakeWin(4);
    assert.strictEqual(await core.ensureSlotBackend(w), null, "no hop + no local mode -> null");
    assert.strictEqual(core.backendCount(), 0);
    assert(state.logs.some((l) => l.includes("no local mode")), "absence is logged");
  }

  // 5. remote supervisor dead: restartRemoteServer + retry once
  {
    const sessions = fakeSessions();
    let calls = 0;
    const orig = sessions.supervisorSessionStart;
    sessions.supervisorSessionStart = async (...a) => {
      if (++calls === 1) return { error: "boom" };
      return orig(...a);
    };
    let restarts = 0;
    const { core } = makeCore({
      tunnel: { active: true, url: FAR_BASE },
      over: { sessions, restartRemoteServer: async () => (++restarts, { ok: true }) },
    });
    const url = await core.ensureSlotBackend(fakeWin(5));
    assert.strictEqual(restarts, 1, "dead remote supervisor triggers one restart");
    assert.strictEqual(calls, 2, "session start retried after restart");
    assert.ok(url, "retry succeeds");
  }

  // 6. remote heartbeat failure with the session STILL on the far host: the
  //    dead thing is this client's own forward — re-bind the SAME session over
  //    the current hop (stop + start here is what SIGTERMed runs in flight)
  {
    let n = 0;
    const { core, sessions } = makeCore({
      tunnel: { active: true, url: FAR_BASE },
      over: { openSessionForward: async () => ({ localPort: 31000 + ++n, close: () => {} }) },
    });
    const w = fakeWin(6);
    const first = await core.ensureSlotBackend(w);
    sessions.beats[0].onFail(); // supervisor stopped answering
    await tick();
    await tick();
    await tick();
    const sent = w.sent.find(([ch]) => ch === "backend:base-changed");
    assert(sent, "self-heal pushes base-changed");
    assert.notStrictEqual(sent[1], first, "the pushed URL is the re-opened forward, never the dead one");
    assert.strictEqual(sessions.calls.started.length, 1,
      "the SAME session is kept: no stop + start over work in flight");
    assert.deepStrictEqual(sessions.calls.stopped, [], "and the far-side session is never told to stop");
    assert.deepStrictEqual(sessions.calls.heartbeats, [{ base: FAR_BASE, sid: "s1" }],
      "the re-claim asks the supervisor first: it alone knows the session is still there");
  }

  // 7. supersede guard: a heartbeat from a replaced backend must not fire
  {
    const { core, sessions } = makeCore({ tunnel: { active: true, url: FAR_BASE } });
    const w = fakeWin(7);
    await core.ensureSlotBackend(w);
    await core.releaseWindowBackends(w.id); // window closed; heartbeat still armed
    sessions.beats[0].onFail();
    await tick();
    await tick();
    assert.strictEqual(core.backendCount(), 0, "superseded heartbeat re-claims nothing");
    assert.strictEqual(sessions.calls.started.length, 1, "no extra session after release");
  }

  // 8. the beat's verdict is answered the same way for a session HERE as for one
  //    behind a hop: re-ASK the supervisor. A local session is a child of this
  //    machine's supervisor, so a failed beat says nothing about it — the one rule
  //    ("re-bind, replace only on an answer") has no local exception. The exception
  //    it used to have released the session on the spot, i.e. it killed a task that
  //    was still running and re-claimed an empty one.
  {
    // 8a. the supervisor confirms it no longer holds it: only then is it replaced
    const { core, sessions } = makeCore();
    sessions.sessionAlive = false;
    const w = fakeWin(8);
    const first = await core.ensureSlotBackend(w);
    assert.strictEqual(first, "http://127.0.0.1:30001");
    sessions.beats[0].onFail({ state: "gone", why: "the supervisor no longer holds this session" });
    await tick();
    await tick();
    await tick();
    assert.strictEqual(sessions.calls.stopped.length, 1, "a session the supervisor disowned is released");
    assert.strictEqual(sessions.calls.started.length, 2, "and exactly one fresh session is claimed in its place");
    const sent = w.sent.find(([ch]) => ch === "backend:base-changed");
    assert(sent && sent[1] !== first, "the window is told where it landed");
    assert.deepStrictEqual(sessions.calls.heartbeats, [{ base: LOCAL_BASE, sid: "s1" }],
      "the question went to the supervisor, not to a guess about the process");
  }

  // 8b. the beat failed but the supervisor still holds it: the claim is kept and
  //     re-bound. This is the phone coming back, and also a local supervisor that
  //     was asleep — the same answer either way, because the answer is the host's.
  {
    const { core, sessions } = makeCore();
    const w = fakeWin(81);
    const first = await core.ensureSlotBackend(w);
    sessions.beats[0].onFail({ state: "gone", why: "the supervisor no longer holds this session" });
    await tick();
    await tick();
    await tick();
    assert.deepStrictEqual(sessions.calls.stopped, [], "a session the supervisor still holds is never stopped");
    assert.strictEqual(sessions.calls.started.length, 1, "no second session is started over its work");
    assert.deepStrictEqual(sessions.calls.heartbeats, [{ base: LOCAL_BASE, sid: "s1" }],
      "the re-ask is the whole check: the supervisor's answer is the verdict");
    assert.strictEqual(core.backendCount(), 1, "and the claim is still held");
    assert.strictEqual(core.slotStatus(w.id).url, first, "on the same session, at the same URL");
  }

  // 9. stopAllBackends: stops sessions + closes forwards + shutdown both supervisors
  {
    const { core, sessions } = makeCore({ tunnel: { active: true, url: FAR_BASE } });
    await core.ensureSlotBackend(fakeWin(9)); // remote backend
    await core.stopAllBackends();
    assert.strictEqual(sessions.calls.forwards.closed, true, "session forward closed");
    assert.deepStrictEqual(
      [...sessions.calls.shutdown].sort(),
      [LOCAL_BASE, FAR_BASE],
      "shutdown reaches the local AND the remote supervisor"
    );
    assert.strictEqual(sessions.calls.stopped.length, 1, "session stop told to the remote supervisor");
    assert.strictEqual(core.backendCount(), 0);
  }

  // 10. Android shutdown: no local supervisor -> only the remote is told
  {
    const { core, sessions } = makeCore({
      tunnel: { active: true, url: FAR_BASE },
      over: {
        local: {
          base: () => null,
          wake: async () => ({ ok: false, mine: false, code: "unspawnable", build: "", error: "no local supervisor" }),
        },
      },
    });
    await core.ensureSlotBackend(fakeWin(10));
    await core.stopAllBackends();
    assert.deepStrictEqual(sessions.calls.shutdown, [FAR_BASE], "no local shutdown on a local-mode-less host");
  }

  // 11. transient local boot failure: the retried claim is a claim like any
  //     other — it carries a heartbeat too (regression: the retried session used
  //     to heal nobody)
  {
    const sessions = fakeSessions();
    let calls = 0;
    const orig = sessions.supervisorSessionStart;
    sessions.supervisorSessionStart = async (...a) => {
      if (++calls === 1) return { error: "mid-spawn hiccup" };
      return orig(...a);
    };
    const { core, state } = makeCore({ over: { sessions } });
    const w = fakeWin(11);
    assert.strictEqual(await core.ensureSlotBackend(w), "http://127.0.0.1:30001", "one failure then a landed retry");
    assert.strictEqual(calls, 2, "exactly one retry");
    assert.strictEqual(sessions.beats.length, 1, "the retried claim is watched like any other");
    assert.strictEqual(state.wakes.length, 2, "the wake ran before the ask and once as the reboot");
    sessions.beats[0].onFail(); // the retried session's heartbeat dies later
    await tick();
    await tick();
    await tick();
    const sent = w.sent.find(([ch]) => ch === "backend:base-changed");
    assert(sent, "retry-session self-heal still re-points the window");
    assert.strictEqual(calls, 2,
      "…on the SAME session: the supervisor still holds it, so no second session is spawned over it");
    assert.deepStrictEqual(sessions.calls.stopped, [], "and nothing is told to stop");
  }

  // 12. a hop end drops the window's forward but NOT its claim: the session
  //     is a process on the far host that outlives the hop (a run in flight
  //     must outlive it too), so the returning hop re-opens a forward over the
  //     SAME session — never stop + start over work in flight (the shells call
  //     this from their tunnel-end notification, BEFORE they tell the renderer)
  {
    const ts = { active: true, url: FAR_BASE };
    let closedForwards = 0;
    let n = 0;
    const { core, sessions } = makeCore({
      tunnel: ts,
      over: {
        // the port number can repeat across tunnels: the guard cannot lean on it
        openSessionForward: async () => ({ localPort: 31000 + ++n, close: () => closedForwards++ }),
      },
    });
    const w = fakeWin(12);
    const first = await core.ensureSlotBackend(w);
    assert.deepStrictEqual(await core.releaseTunnelBackends(), [{ winId: 12, slotId: "" }],
      "the end drops the window's forward, and names the slot it dropped");
    assert.strictEqual(closedForwards, 1, "and the forward is closed exactly once: a detach is idempotent");
    assert.strictEqual(core.backendCount(), 1, "the CLAIM survives the hop: it names the far-side process, not the dead forward");
    assert.deepStrictEqual(sessions.calls.stopped, [],
      "the session behind it is not told to stop: its run is in flight and the reaper collects it when idle");
    // the tunnel comes back (a new hop): the claim re-binds over the same session
    ts.url = "http://127.0.0.1:9999";
    const again = await core.ensureSlotBackend(w);
    assert.strictEqual(sessions.calls.started.length, 1, "the returning hop keeps the session child it had");
    assert.deepStrictEqual(sessions.calls.heartbeats, [{ base: "http://127.0.0.1:9999", sid: "s1" }],
      "re-bound only after the supervisor vouched for the session");
    assert.notStrictEqual(again, first, "and the window is handed the re-opened forward, never the dead hop's port");
  }

  // 13. the reuse guard: a forward opened through ANOTHER hop is never handed
  //     back (the notification may race the re-claim that follows it) — what is
  //     handed back is a forward the CURRENT hop opened, over the same session
  {
    const ts = { active: true, url: FAR_BASE };
    const opened = [];
    const { core, sessions } = makeCore({
      tunnel: ts,
      over: {
        openSessionForward: async (port) => {
          opened.push(port);
          return { localPort: 31000 + opened.length, close: () => {} };
        },
      },
    });
    const w = fakeWin(13);
    const first = await core.ensureSlotBackend(w);
    assert.strictEqual(await core.ensureSlotBackend(w), first, "the same hop reuses its forward");
    assert.strictEqual(sessions.calls.started.length, 1, "without spawning a second session");
    ts.url = "http://127.0.0.1:9999"; // a new hop, same window
    const again = await core.ensureSlotBackend(w);
    assert.notStrictEqual(again, first, "a forward from the dead hop is not reused");
    assert.strictEqual(sessions.calls.started.length, 1,
      "and the session is kept across the hop: never stop + start over work in flight");
    assert.strictEqual(opened.length, 2, "the new hop's own forward is the answer");
  }

  // 14. a hop end leaves a LOCAL backend alone: its session never went through
  //     the tunnel (the desktop keeps its local claim; the phone has none)
  {
    const { core, localStarts } = makeCore();
    const w = fakeWin(14);
    const local = await core.ensureSlotBackend(w);
    assert.deepStrictEqual(await core.releaseTunnelBackends(), [], "nothing remote-shaped to drop");
    assert.strictEqual(core.backendCount(), 1, "the local session is still this window's backend");
    assert.strictEqual(await core.ensureSlotBackend(w), local, "and it is still the same URL");
    assert.strictEqual(localStarts().length, 1);
  }

  // 14b. the list is a per-window verdict, not a count: the hop's end names the
  //      windows it owned and no others. That is what the shells turn into
  //      `{ lost }` for each renderer (ui/main.js `tunnel:ended`), and it is the
  //      whole difference between "your session is gone" and "a hop you are not
  //      on went away" — raising the reconnect dialog (and re-dialling a stranger's
  //      host) in a window that was working fine is the reported bug.
  {
    const tunnel = { active: false, url: null };
    const { core } = makeCore({ tunnel });
    const mine = fakeWin(21);
    const theirs = fakeWin(22);
    const localUrl = await core.ensureSlotBackend(mine); // this machine's own session
    tunnel.active = true;
    tunnel.url = FAR_BASE;
    await core.ensureSlotBackend(theirs); // and this window went over the hop
    assert.strictEqual(core.backendCount(), 2, "two windows, two sessions");
    assert.deepStrictEqual(await core.releaseTunnelBackends(), [{ winId: 22, slotId: "" }],
      "the hop names the window it owned — the local one is not in the list");
    assert.strictEqual(core.backendCount(), 2, "and that window's claim outlives its forward");
    assert.strictEqual(core.backendRemote(mine.id), false,
      "the untouched window is still on its own session, unharmed by a hop it never used");
    assert.strictEqual(core.backendExecutor(mine.id), LOCAL_ID, "and the executor it names is this machine");
    assert.strictEqual(core.backendRemote(theirs.id), true, "while the other window's claim is the hop's");
    assert.strictEqual(localUrl, "http://127.0.0.1:30001",
      "and that session is this machine's own, never the hop's forward");
  }

  // 14c. only the LAST window on the tunnel may stop it (anyTunnelWindow, the
  //      `session:release` rule in ui/main.js): releasing one window's claim must
  //      leave the hop up for the windows still on it
  {
    const { core } = makeCore({ tunnel: { active: true, url: FAR_BASE } });
    const a = fakeWin(31);
    const b = fakeWin(32);
    await core.ensureSlotBackend(a);
    await core.ensureSlotBackend(b);
    assert.strictEqual(core.anyTunnelWindow(), true, "two windows are on the hop");
    await core.releaseWindowBackends(a.id);
    assert.strictEqual(core.anyTunnelWindow(), true,
      "one window left, so the tunnel is still somebody's: it must not be stopped");
    assert.strictEqual(core.backendRemote(b.id), true, "and the other window's claim is untouched");
    await core.releaseWindowBackends(b.id);
    assert.strictEqual(core.anyTunnelWindow(), false, "nobody is left on it: now the tunnel may go");
  }

  // 15. heartbeat failure and the session is PROVABLY gone: only then is it
  //     replaced — "re-bind first" answers a stale forward, never a stale guess
  {
    const { core, sessions } = makeCore({ tunnel: { active: true, url: FAR_BASE } });
    const w = fakeWin(15);
    await core.ensureSlotBackend(w);
    sessions.sessionAlive = false; // the supervisor no longer holds it
    sessions.beats[0].onFail();
    await tick();
    await tick();
    await tick();
    assert.strictEqual(sessions.calls.started.length, 2, "a provably gone session is replaced");
    assert.strictEqual(sessions.calls.started[1].base, FAR_BASE);
    const sent = w.sent.find(([ch]) => ch === "backend:base-changed");
    assert(sent, "and the window is pointed at the replacement");
  }

  // 16. the re-bind supersede guard: a claim that changed hands while the
  //     question was in flight is not replaced behind the new holder's back
  {
    const ts = { active: true, url: FAR_BASE };
    const sessions = fakeSessions();
    const slow = { ...sessions };
    slow.supervisorSessionHeartbeat = async (base, sid) => {
      await sleep(30);
      return sessions.supervisorSessionHeartbeat(base, sid);
    };
    const { core } = makeCore({ tunnel: ts, over: { sessions: slow } });
    const w = fakeWin(16);
    await core.ensureSlotBackend(w);
    sessions.beats[0].onFail(); // the re-claim puts its question...
    await tick();
    await core.releaseWindowBackends(w.id); // ...and the window goes away mid-ask
    await sleep(60);
    assert.strictEqual(core.backendCount(), 0, "the closed window keeps no claim");
    assert.strictEqual(sessions.calls.started.length, 1, "and no session is spawned for it");
  }

  // 17. the reuse guard keys on the HOP, never the port number: a new hop with
  //     the same local port on offer still re-opens a forward of its own
  {
    const ts = { active: true, url: FAR_BASE };
    const opened = [];
    const { core, sessions } = makeCore({
      tunnel: ts,
      over: {
        openSessionForward: async (port) => {
          opened.push(port);
          return { localPort: 31001, close: () => {} };
        },
      },
    });
    const w = fakeWin(17);
    await core.ensureSlotBackend(w);
    ts.url = "http://127.0.0.1:9999";
    await core.ensureSlotBackend(w);
    assert.deepStrictEqual(opened, [30001, 30001],
      "the dead hop's forward is not reused, even for the same port number: a new one is opened over the same session");
    assert.deepStrictEqual(sessions.calls.heartbeats.map((h) => h.sid), ["s1"], "and the re-open went through the supervisor's answer");
  }

  // 18. hop unreachable is NOT "session gone": the supervisor could not be
  //     asked, so the claim is kept (parked) and the NEXT claim re-binds it.
  //     Replacing it on a guess starts a second session over the first one's
  //     work — the far host then reports "this project is already open in
  //     another window", which is exactly the ssh-drop -> reconnect outage
  {
    const ts = { active: true, url: FAR_BASE };
    let n = 0;
    const { core, sessions } = makeCore({
      tunnel: ts,
      over: { openSessionForward: async () => ({ localPort: 31000 + ++n, close: () => {} }) },
    });
    const w = fakeWin(18);
    await core.ensureSlotBackend(w);
    sessions.sessionAlive = null; // no route to the supervisor (the hop is down)
    sessions.beats[0].onFail();
    await tick();
    await tick();
    await tick();
    assert.strictEqual(core.backendCount(), 1, "an unconfirmed claim is kept, not replaced");
    assert.strictEqual(sessions.calls.started.length, 1, "no second session over the old one's work");
    assert.deepStrictEqual(sessions.calls.stopped, [], "and nothing is told to stop on a guess");
    // the hop returns: the next claim (the reconnect's api:base) re-binds
    ts.url = "http://127.0.0.1:9999";
    sessions.sessionAlive = true;
    const again = await core.ensureSlotBackend(w);
    assert.strictEqual(sessions.calls.started.length, 1, "the returning hop keeps the session child it had");
    assert.deepStrictEqual(
      sessions.calls.heartbeats.map((h) => h.base),
      [FAR_BASE, FAR_BASE, "http://127.0.0.1:9999"],
      "the supervisor was asked, recovered, asked again — then the re-claim asked the supervisor through the hop that is up now",
    );
    assert.ok(again, "and the window is handed a live forward again");
  }

  // 18b. the supervisor that reaped the session then IDLE-EXITED: the heartbeat
  //      gets silence (not 404), which neither keeps nor releases the claim. The
  //      field report: after a 6m27s phone freeze the far supervisor had reaped
  //      the session and exited; every reconnect answered "a second one was not
  //      started" until the app was restarted. The endpoint is recovered first
  //      (forward repaired or dead supervisor restarted), then the SAME question
  //      is asked again — a 404 is the proof that releases the old claim and
  //      starts its replacement.
  {
    const sessions = fakeSessions();
    let down = false;
    let restarts = 0;
    let aliveAnswer = true;
    sessions.supervisorSessionHeartbeat = async (base, sid) => {
      sessions.calls.heartbeats.push({ base, sid });
      if (down) return null;
      return aliveAnswer;
    };
    const { core, state } = makeCore({
      tunnel: { active: true, url: FAR_BASE },
      over: {
        sessions,
        restartRemoteServer: async () => {
          restarts++;
          down = false;
          aliveAnswer = false; // the fresh supervisor holds nothing of the old session
          return { ok: true };
        },
      },
    });
    const w = fakeWin(181);
    core.setSlotTarget(w.id, "tab", { kind: "executor", target: FAR });
    const first = await core.ensureSlotBackend(w, "tab");
    assert.ok(first, "the slot starts with a session");
    const j = core.journalFor(w, "tab");
    assert.strictEqual(j.fold().binding.ident.session, "s1");

    down = true; // the supervisor reaped the session and idle-exited
    core.dropSlotForward(w.id, "tab");
    const second = await core.ensureSlotBackend(w, "tab");
    assert.strictEqual(restarts, 1, "the silent supervisor is recovered once before the claim gives up");
    assert.strictEqual(sessions.calls.started.length, 2, "the 404 after recovery replaces the reaped claim");
    assert.ok(second, "and the slot is handed a live session again");
    assert.strictEqual(j.fold().binding.ident.session, "s2", "the binding names the replacement, not the reaped session");
    assert(
      state.logs.some((l) => /asking me@far\.example:22 to recover its supervisor/.test(l)),
      "the recovery is on the record: " + JSON.stringify(state.logs)
    );
  }

  // 19. a claim whose machine cannot be ASKED never blocks the slot for good.
  //
  //     While the far hop is down nobody can say whether its session is still
  //     there. Silence is not proof, so the session is NOT retired (retiring it
  //     starts a second session over the first one's project, which the far host
  //     reports as "Already open elsewhere — open it read-only?"). But the old
  //     answer to that silence was a REFUSAL, and nothing could ever lift it: every
  //     later claim for the slot — on any machine, and on this one — was compared
  //     against that same row and failed until the app was restarted (the field
  //     report: 一次连接失败之后，任何连接都失败，除非退出重进). So the row is parked
  //     ASIDE (strandClaim) and the claim on the machine the window can actually
  //     reach goes ahead; the far hop returning brings the slot back onto it, and
  //     it takes its own session back instead of starting another.
  {
    const ts = { active: true, url: FAR_BASE };
    const { core, sessions, localStarts, localStops } = makeCore({ tunnel: ts });
    const w = fakeWin(19);
    await core.ensureSlotBackend(w);
    sessions.sessionAlive = null;
    sessions.beats[0].onFail();
    await tick();
    await tick();
    await tick();
    ts.active = false;
    ts.url = null; // the hop is gone again before any claim ran
    assert.ok(await core.ensureSlotBackend(w), "a machine that cannot be asked no longer blocks the slot");
    assert.strictEqual(localStarts().length, 1, "the honest fallback fires: this machine's session");
    assert.strictEqual(core.backendCount(), 1, "the slot holds that one claim");
    assert.strictEqual(core.strandedCount(), 1, "and the far claim is parked aside, not retired");
    assert.deepStrictEqual(sessions.calls.stopped, [], "nothing was told to stop on a guess");

    // the far hop returns: the slot walks back onto it and takes ITS session back
    ts.active = true;
    ts.url = "http://127.0.0.1:9999";
    sessions.sessionAlive = true;
    assert.ok(await core.ensureSlotBackend(w), "the returning machine serves the slot again");
    assert.strictEqual(core.strandedCount(), 0, "the parked claim was taken back");
    assert.strictEqual(sessions.calls.started.length, 2,
      "the far session it already had is re-bound, not replaced: only the stopgap was ever started");
    assert.deepStrictEqual(
      sessions.calls.heartbeats.map((h) => h.sid),
      ["s1", "s1", "s1"],
      "and it was asked about through the hop that is up now",
    );
    assert.strictEqual(localStops().length, 1, "this machine's stopgap session was released");
  }

  // 20. the claiming window is named in ONE place — the supervisor client, with
  //     (host, pid, start tick) on every session start, local or tunnelled — so
  //     the state machine hands the claim nothing and cannot get it wrong. That
  //     pid is the HOST process (the Electron main / Android host), never the
  //     renderer behind `wc.getOSProcessId()`: a reload or a crash recovery
  //     replaces the renderer while the app lives, and the session's watchdog
  //     ends a session whose claim pid is gone (agent/core/claim_watch.py), so
  //     naming the renderer would let a routine reload look like "app gone".
  //     What the claim actually carries is asserted in
  //     tests/session-heartbeat-test.js, on the client that builds it.
  {
    const { core, sessions } = makeCore();
    const w = fakeWin(23);
    w.getOSProcessId = () => 4242; // the renderer's pid: NOT something to claim by
    assert.ok(await core.ensureSlotBackend(w), "a window claims as usual");
    // The claim still has ONE author (the supervisor client): what host-core may
    // hand over is only the log sink, which builds no part of the claim.
    assert.deepStrictEqual(
      sessions.calls.started[0].rest.map((m) => (m && typeof m === "object" ? Object.keys(m).sort().join(",") : m)),
      ["say"],
      "host-core hands the session start nothing: the claim has one author");

    const { core: core2, sessions: sessions2 } = makeCore();
    assert.ok(await core2.ensureSlotBackend(fakeWin(24)), "a handle without getOSProcessId still claims");
    assert.strictEqual(sessions2.calls.started.length, 1,
      "and the claim does not depend on the window handle at all");
  }

  // 21. one window, two SLOTS: each tab claims its own session child, releases
  //     independently, and every notification names the slot it is about —
  //     the whole point of the tab refactor (old windows = old sessions).
  {
    const { core, sessions, localStarts, localStops } = makeCore();
    const w = fakeWin(25);
    const a = await core.ensureSlotBackend(w, "tab-a", true);
    const b = await core.ensureSlotBackend(w, "tab-b", true);
    assert.notStrictEqual(a, b, "two tabs are two sessions");
    assert.strictEqual(localStarts().length, 2, "each claim spawned its own child");
    assert.strictEqual(core.backendCount(), 2, "the window holds both");
    assert.deepStrictEqual(
      w.sent.filter(([ch]) => ch !== "journal:fold"),
      [
        ["backend:base-changed", { slotId: "tab-a", url: a }],
        ["backend:base-changed", { slotId: "tab-b", url: b }],
      ],
      "a named slot's notification names the slot (a bare URL stays the default slot's shape)",
    );
    // ...and each slot has its OWN document: a fact about tab-a must never be
    // painted in tab-b (that is the tab-activation bug this registry prevents)
    const foldFor = (slotId) =>
      w.sent.filter(([ch, p]) => ch === "journal:fold" && p.slotId === slotId).pop();
    assert.ok(foldFor("tab-a") && foldFor("tab-b"), "each tab got its own fold");
    assert.notStrictEqual(foldFor("tab-a")[1].fold.binding.ident.session,
      foldFor("tab-b")[1].fold.binding.ident.session, "two tabs, two sessions");
    assert.deepStrictEqual(core.slotStatus(w.id, "tab-a"), {
      claimed: true, executor: LOCAL_ID, remote: false, url: a, target: null, why: "",
    }, "a claim on this machine names the reserved local executor and no machine record");
    assert.strictEqual(await core.ensureSlotBackend(w, "tab-a"), a, "re-asking a slot reuses its session");
    assert.strictEqual(localStarts().length, 2, "no second child for the same tab");
    await core.releaseSlot(w.id, "tab-a");
    assert.deepStrictEqual(core.slotStatus(w.id, "tab-a"), {
      claimed: false, executor: null, remote: false, url: null, target: null, why: "",
    });
    assert.strictEqual(core.slotStatus(w.id, "tab-b").claimed, true, "the other tab is untouched");
    assert.strictEqual(localStops().length, 1, "only the released tab's child was stopped");
    await core.releaseWindowBackends(w.id);
    assert.strictEqual(core.backendCount(), 0, "closing the window releases the rest");
    assert.strictEqual(localStops().length, 2, "each stop is per session");
  }

  // 22. a slot whose FILE LIVES ON A MACHINE is never served by a local session
  //
  // The reported dead end: a restored remote tab claimed a slot while the hop
  // was not serving it, the host fell back to a local session, and the open
  // answered "not a .clc project file" — a refusal that names neither the
  // machine nor the way back. slots.ts pins the MACHINE for such a tab
  // (prepareTabMachine), and that pin is the host's licence to refuse.
  {
    const { core, state, localStarts } = makeCore(); // no hop at all
    const w = fakeWin(25);
    core.setSlotTarget(w.id, "tab-far", { kind: "executor", target: FAR });
    assert.strictEqual(await core.ensureSlotBackend(w, "tab-far"), null,
      "no hop and a machine's file: no base (the pane then names the machine)");
    assert.strictEqual(localStarts().length, 0, "and no local session was ever started over that path");
    // …and the slot reports the HOST's reason, not just "no": the renderer shows
    // this sentence instead of guessing a cause (slotStatus().why)
    assert.deepStrictEqual(core.slotStatus(w.id, "tab-far"), {
      claimed: false, executor: null, remote: false, url: null, target: null,
      why: "the tunnel to me@far.example:22 is not up",
    }, "the refusal names the machine the slot is pinned to");
    assert(state.logs.some((l) => /slot .*tab-far.* is on a machine .*no local session/.test(l)),
      "the refusal is on the record: " + JSON.stringify(state.logs.filter((l) => /tab-far/.test(l))));
  }

  // 22b. a pin may also name an endpoint by its id (the picker's own answer),
  //      not only by the machine triple a tab remembers
  {
    const { core, localStarts } = makeCore({ tunnel: { active: true, url: FAR_BASE } });
    const w = fakeWin(29);
    core.setSlotTarget(w.id, "tab-here", { kind: "executor", id: LOCAL_ID });
    assert.strictEqual(await core.ensureSlotBackend(w, "tab-here"), "http://127.0.0.1:30001",
      "an id pin claims on exactly that endpoint, whatever the hop is doing");
    assert.strictEqual(localStarts().length, 1);
  }

  // 25b. the hop is up but between forwards (active, no url): same answer
  {
    const { core, localStarts } = makeCore({ tunnel: { active: true, url: null } });
    const w = fakeWin(25);
    core.setSlotTarget(w.id, "tab-far", { kind: "executor", target: FAR });
    assert.strictEqual(await core.ensureSlotBackend(w, "tab-far"), null, "a hop with no URL serves nothing");
    assert.strictEqual(localStarts().length, 0, "and it is still not an invitation to open the far path here");
  }

  // 25c. the hop is up and the FAR supervisor will not start a session: the
  // claim fails, instead of "falling back" onto this machine's filesystem
  {
    const sessions = fakeSessions();
    sessions.supervisorSessionStart = async () => ({ error: "no python on the far side" });
    const { core, state, localStarts } = makeCore({
      tunnel: { active: true, url: FAR_BASE },
      over: { restartRemoteServer: async () => ({ ok: false, code: "busy", error: "a run is live there" }), sessions },
    });
    const w = fakeWin(25);
    core.setSlotTarget(w.id, "tab-far", { kind: "executor", target: FAR });
    assert.strictEqual(await core.ensureSlotBackend(w, "tab-far"), null, "a far-side failure is the claim's failure");
    assert.strictEqual(localStarts().length, 0, "no local session for a slot whose file is on a machine");
    assert(state.logs.some((l) => /is on a machine and no tunnel session could be started/.test(l)),
      "and the log says which it was: " + JSON.stringify(state.logs.filter((l) => /tab-far/.test(l))));
    assert(!state.logs.some((l) => /falling back to a local session/.test(l)),
      "the old fallback line is not printed for this slot");
    // …and a restart that was REFUSED (a run would have been killed) is said
    // out loud, rather than looking like the healer never tried
    assert(state.logs.some((l) => /not restarted: a run is live there/.test(l)),
      "a refused restart is logged with the far side's reason: " + JSON.stringify(state.logs));
    // …and the renderer gets that reason, not a bare "no session": the field
    // report was a user told to connect in the picker while the picker WAS
    // connected, because the page had to guess a cause it could not see
    const why = core.slotStatus(w.id, "tab-far").why;
    assert(/^me@far\.example:22 could not start a session there: no python on the far side$/.test(why || ""),
      "the refusal carries the far side's own words: " + JSON.stringify(why));
  }

  // 25c-bis. the reason is per SLOT and it is cleared when the slot is answered:
  // a stale sentence over a live session would be the same guess in a new place.
  {
    const ts = { active: false, url: null };
    const { core } = makeCore({ tunnel: ts });
    const w = fakeWin(25);
    core.setSlotTarget(w.id, "tab-far", { kind: "executor", target: FAR });
    assert.strictEqual(await core.ensureSlotBackend(w, "tab-far"), null);
    assert(core.slotStatus(w.id, "tab-far").why, "a refused claim is explained");
    assert.strictEqual(core.slotStatus(w.id, "tab-other").why, "", "another slot is not given this one's answer");
    // the hop comes up: the next claim succeeds, and the explanation goes with it
    ts.active = true;
    ts.url = FAR_BASE;
    const url = await core.ensureSlotBackend(w, "tab-far");
    assert.ok(url, "the hop is up: the claim is answered");
    assert.strictEqual(core.slotStatus(w.id, "tab-far").why, "", "a claim that succeeded is not still explained");
    // …and a new pin is a new question: the old answer is not carried over
    core.setSlotTarget(w.id, "tab-far", { kind: "executor", target: FAR });
    assert.strictEqual(core.slotStatus(w.id, "tab-far").why, "", "setting a target clears the last refusal");
  }

  // 25d. control: the SAME window without the pin keeps its local fallback — a
  // tab known to live here must not change behaviour. The default endpoint is
  // "the hop that is serving, else this machine", and this hop serves nothing.
  {
    const { core, localStarts } = makeCore({ tunnel: { active: true, url: null } });
    const w = fakeWin(25);
    const url = await core.ensureSlotBackend(w, "tab-local");
    assert.strictEqual(url, "http://127.0.0.1:30001", "an unpinned slot still falls back to a local session");
    assert.strictEqual(localStarts().length, 1);
  }

  // 23. a release the supervisor did NOT confirm keeps the claim, PARKED
  //
  // The reported defect: a tab that had been open for WRITE came back after a
  // reconnect with "Already open elsewhere — open it read-only?", though the
  // session was that tab's own. The far side is a PROCESS, not a socket: when the
  // release cannot reach it — the usual case, since the hop the release travels
  // over is the very thing that just died — dropping the local record leaves the
  // far session alive and still holding the .clc's flock, and the next claim
  // starts a SECOND session over the first one's project. project_open_conflict,
  // and the page offers read-only. So the claim is parked instead: detached (its
  // forward and heartbeat died with the hop), invisible to anyTunnelWindow — the
  // picker's Disconnect and the outage's Cancel must still be able to end a hop
  // no window is using — and re-bindable by the next claim.
  {
    const ts = { active: true, url: FAR_BASE };
    const { core, sessions, state } = makeCore({ tunnel: ts });
    sessions.supervisorSessionStop = async () => ({ ok: false }); // the release never left this machine
    const w = fakeWin(26);
    const url = await core.ensureSlotBackend(w, "tab-a");
    assert.ok(url, "the tab claims a far-side session");
    assert.strictEqual(core.anyTunnelWindow(ts.url), true, "a live claim holds the hop open");
    await core.releaseSlot(w.id, "tab-a");
    assert.strictEqual(core.backendCount(), 1, "an unconfirmed stop is not a stopped session: the claim is kept");
    assert.strictEqual(core.slotStatus(w.id, "tab-a").url, null, "…detached: it hands out no URL");
    assert.strictEqual(core.anyTunnelWindow(ts.url), false,
      "a parked claim is not a window on the hop: Cancel and Disconnect can still end it");
    assert(state.logs.some((l) => /tab-a.*release was not confirmed; keeping the claim/.test(l)),
      "the parking is on the record: " + JSON.stringify(state.logs.filter((l) => /tab-a/.test(l))));

    // …and the reconnect's claim ADOPTS it: the same far session, one process
    ts.url = "http://127.0.0.1:9999";
    sessions.sessionAlive = true;
    const again = await core.ensureSlotBackend(w, "tab-a");
    assert.ok(again, "the next hop hands the tab a live forward again");
    assert.strictEqual(sessions.calls.started.length, 1,
      "no second session: the far one is re-bound, so nothing is opened twice over the same project");
    assert.deepStrictEqual(sessions.calls.heartbeats.map((h) => h.sid), ["s1"],
      "the re-bind asked the far supervisor about THAT session");
    assert.strictEqual(core.slotStatus(w.id, "tab-a").url, again, "and the slot is claimed on the rebound forward");
  }

  // 26b. a release the supervisor DID confirm drops the claim outright: a
  // parked claim exists only for the doubt, never as a place to hide a stop
  {
    const ts = { active: true, url: FAR_BASE };
    const { core, sessions, state } = makeCore({ tunnel: ts });
    sessions.supervisorSessionStop = async () => ({ ok: true });
    const w = fakeWin(26);
    await core.ensureSlotBackend(w, "tab-a");
    await core.releaseSlot(w.id, "tab-a");
    assert.strictEqual(core.backendCount(), 0, "a confirmed stop is a stopped session");
    assert(!state.logs.some((l) => /release was not confirmed/.test(l)), "and nothing claims otherwise");
  }

  // 26c. the APP is leaving: nothing will ever re-bind, so nothing is parked —
  // a claim kept on the way out is a claim nobody can ask about again
  {
    const ts = { active: true, url: FAR_BASE };
    const { core, sessions } = makeCore({ tunnel: ts });
    sessions.supervisorSessionStop = async () => ({ ok: false });
    const w = fakeWin(26);
    await core.ensureSlotBackend(w, "tab-a");
    await core.releaseSlot(w.id, "tab-a", { leaving: true });
    assert.strictEqual(core.backendCount(), 0, "a quitting app keeps no claim for a hop that will never come");
  }

  // 26d. only a REMOTE claim is parked. A local session's release runs on the
  // same machine as the session, so a stop that reported failure there is not
  // the far-side leak the parking exists for (and a local stop reports nothing)
  {
    const { core, localStops } = makeCore();
    const w = fakeWin(26);
    await core.ensureSlotBackend(w, "tab-a");
    await core.releaseSlot(w.id, "tab-a");
    assert.strictEqual(core.backendCount(), 0, "a local claim goes when its window lets it go");
    assert.strictEqual(localStops().length, 1, "and its session was told to stop");
  }

  // 26e. THE SEVENTH FIELD REPORT: a session the supervisor has ANSWERED about
  // is not "kept for the next hop".
  //
  // On the phone, after a foreground return, every retry said the same sentence:
  //   keep-backend lives on ubuntu@124.220.181.209:22 — no session there right
  //   now: the previous session there could not be released, so it is kept for
  //   the next hop
  // and quitting the app was the only way out — after which the task resumed. The
  // log the 0.2.21 build shipped shows why, in three consecutive lines:
  //   heartbeat 127.0.0.1:35939 answered 404: the supervisor holds nothing of 8855f19b68c4
  //   stop      127.0.0.1:37939 FAILED: connect ECONNREFUSED 127.0.0.1:37939
  //   slot … session 8855f19b68c4 release was not confirmed; keeping the claim
  // The 404 is the ONE proof there is that the far side holds nothing; the stop
  // then went to the base the claim was MADE through (a forward that died with
  // the old hop) and failed by definition. Read as doubt, it parked a session
  // already proven gone, so the next retry repeated the same three lines forever.
  // A restart worked because a fresh process has no row left to confirm.
  {
    const ts = { active: true, url: FAR_BASE };
    const { core, sessions, state } = makeCore({ tunnel: ts });
    const OLD = FAR_BASE;
    const NEW = "http://127.0.0.1:9999"; // the hop after the bounce: 35939 in the field
    // a stop posted to the dead forward fails; the same call through the live hop
    // is the supervisor's own "I hold nothing of it" — which is a release
    sessions.supervisorSessionStop = async (base, sid) => {
      sessions.calls.stopped.push({ base, sid });
      return base === OLD ? { ok: false, error: "fetch failed <- connect ECONNREFUSED 127.0.0.1:38939" } : { ok: true };
    };

    const w = fakeWin(26);
    assert.ok(await core.ensureSlotBackend(w, "keep-backend"), "the tab claims a far-side session");
    assert.strictEqual(sessions.calls.started.length, 1);

    ts.url = NEW; // the hop bounced: same far machine, new local forward
    sessions.sessionAlive = false; // and its supervisor says it holds nothing of s1

    const url = await core.ensureSlotBackend(w, "keep-backend");
    assert.ok(url, "the retry is ANSWERED: a session the supervisor answered about is not kept for the next hop");
    assert.strictEqual(sessions.calls.started.length, 2,
      "a provably gone session is replaced — exactly what quitting the app achieved, without quitting");
    assert.deepStrictEqual(
      sessions.calls.stopped.map((s) => s.base),
      [NEW],
      "the release is said to the supervisor on the hop serving now, never to the dead forward the claim was made through"
    );
    assert(
      !state.logs.some((l) => /release was not confirmed/.test(l)),
      "and nothing claims a release it never asked about: " + JSON.stringify(state.logs.filter((l) => /keep-backend/.test(l)))
    );
    assert.strictEqual(core.slotStatus(w.id, "keep-backend").url, url, "the slot is claimed on the new session");
    assert.strictEqual(core.slotStatus(w.id, "keep-backend").why, "", "and the old refusal is gone with it");

    // the retry that follows a successful claim reuses it (one session, no churn):
    // what the field report's repeated presses should have done after the first
    assert.strictEqual(await core.ensureSlotBackend(w, "keep-backend"), url);
    assert.strictEqual(sessions.calls.started.length, 2, "and the recovery did not start a third session");
  }

  // 27. the executor table itself: this machine is a row like any other, and a
  //     slot that names nothing follows the hop that is serving — or this
  //     machine when none is — in ONE place instead of per caller
  {
    const tunnel = { active: false, url: null };
    const { deps } = makeCore({ tunnel });
    const ex = deps.executors;
    assert.strictEqual(ex.defaultId(), LOCAL_ID, "no hop serving: this machine is the default endpoint");
    assert.deepStrictEqual(
      ex.list().map((r) => [r.id, r.remote]),
      [[LOCAL_ID, false]],
      "and the list says so, with its capabilities",
    );
    assert.strictEqual(ex.get(LOCAL_ID).capabilities().supervisor, true, "this machine can hold a session");
    assert.deepStrictEqual(ex.get(LOCAL_ID).forward(4123).then ? "promise" : "value", "promise",
      "a local forward is awaited like any other");
    tunnel.active = true;
    tunnel.url = FAR_BASE;
    assert.strictEqual(ex.defaultId(), FAR_ID, "a serving hop takes the default");
    assert.deepStrictEqual(
      ex.list().map((r) => [r.id, r.remote, r.base]),
      [[LOCAL_ID, false, LOCAL_BASE], [FAR_ID, true, FAR_BASE]],
      "both endpoints are rows: this machine first, then the hop",
    );
    const far = ex.get(FAR_ID);
    assert.deepStrictEqual(far.target(), FAR, "a remote endpoint remembers the machine it is");
    assert.strictEqual(ex.get(LOCAL_ID).target(), null, "and this machine has no machine record to be");
    assert.strictEqual(far.ready && (await far.ready()), true,
      "the far supervisor starts itself: nothing here may wake it");
  }

  // 28. a claim whose window may be gone: settled HERE or not at all. The
  //     record names a process on the machine that claimed it, and only that
  //     machine's kernel can prove it exited — a doubt is never a death, and
  //     only a proven death is carried to the host that HOLDS the lock.
  {
    const os = require("os");
    const procstat = require("../ui/procstat");
    const { spawnSync } = require("child_process");
    const ts = { active: true, url: FAR_BASE };
    const w = fakeWin(28);
    const { core, sessions } = makeCore({ tunnel: ts });
    await core.ensureSlotBackend(w, "tab-a");
    const project = "/work/p.clc";
    assert.strictEqual(core.supervisorBaseFor(w.id, "tab-a"), FAR_BASE,
      "the base a claim was opened through is the host to ask about that project's lock");
    const owner = { claim_host: os.hostname(), claim_pid: 4242, claim_start: "111" };

    // THE FIRST ANSWER IS NOT ABOUT A WINDOW AT ALL: the record names a session
    // this client is bound to (claim-owner), so the lock is this client's own
    // work — not an orphan, not a stranger, nothing to reclaim. This branch
    // outranks every kernel question below, or a session of mine that restarts
    // under the same id would have its own fresh lock reclaimed as an orphan.
    const mine = await core.settleClaim(w.id, "tab-a", project, {
      session: "s1",
      claim_host: "some-other-machine", // where it runs is not who it is
      claim_pid: 4242,
      claim_start: "111",
    });
    assert.strictEqual(mine.verdict, "ours", "my own session's claim is mine, before any machine is asked");
    assert.strictEqual(mine.session, "s1");
    assert.strictEqual(mine.slot, "tab-a", "and it names which of my tabs");
    assert.strictEqual(sessions.calls.reclaims.length, 0, "a client's own session is no orphan: nothing is reclaimed");
    // …even when the record's process is plainly alive here: the lookup decides,
    // not the process table
    assert.strictEqual(
      (await core.settleClaim(w.id, "tab-a", project, {
        session: "s1",
        claim_host: os.hostname(),
        claim_pid: process.pid,
        claim_start: procstat.starttime(process.pid),
      })).verdict,
      "ours",
    );
    // …and a name this client does NOT hold falls through to the kernel path: a
    // session it stopped watching is not "mine" on the strength of a guess
    assert.strictEqual(
      (await core.settleClaim(w.id, "tab-a", project, { session: "s-nope", claim_host: "some-other-machine", claim_pid: 4242 }))
        .verdict,
      "elsewhere",
      "an unknown name is no shortcut past the machine that can answer",
    );
    assert.strictEqual(sessions.calls.reclaims.length, 0);

    // another machine's window: this one cannot see that process table, and a
    // guess here is how a live window loses its work
    const elsewhere = await core.settleClaim(w.id, "tab-a", project, {
      ...owner,
      claim_host: "some-other-machine",
    });
    assert.strictEqual(elsewhere.verdict, "elsewhere");
    assert.strictEqual(sessions.calls.reclaims.length, 0, "and it asks nobody: only that machine may speak");

    // a record naming no window answers nothing at all
    assert.strictEqual((await core.settleClaim(w.id, "tab-a", project, {})).verdict, "doubt");
    assert.strictEqual((await core.settleClaim(w.id, "tab-a", "", owner)).verdict, "doubt");
    assert.strictEqual(sessions.calls.reclaims.length, 0);

    // a window that is STILL THERE is the pill telling the truth: no button takes
    // a running window's project away
    const live = await core.settleClaim(w.id, "tab-a", project, {
      claim_host: os.hostname(),
      claim_pid: process.pid,
      claim_start: procstat.starttime(process.pid),
    });
    assert.strictEqual(live.verdict, "live");
    assert.strictEqual(sessions.calls.reclaims.length, 0, "a live owner is not asked about");

    // …and a pid that is gone IS: the witness names the claim exactly, identity
    // and all, so the far side can refuse it if it is not the same claim
    const gone = spawnSync(process.execPath, ["-e", ""], { stdio: "ignore" });
    const deadPid = gone.pid;
    sessions.reclaimAnswer = null;
    const reclaimed = await core.settleClaim(w.id, "tab-a", project, {
      claim_host: os.hostname(),
      claim_pid: deadPid,
      claim_start: "0",
    });
    assert.strictEqual(reclaimed.verdict, "reclaimed");
    assert.strictEqual(sessions.calls.reclaims.length, 1);
    assert.strictEqual(sessions.calls.reclaims[0].base, FAR_BASE, "asked at the host that holds the file");
    assert.strictEqual(sessions.calls.reclaims[0].project, project);
    assert.deepStrictEqual(
      sessions.calls.reclaims[0].witness,
      { host: os.hostname(), pid: deadPid, start: "0" },
      "the witness is the record the claim itself holds",
    );

    // the far side may refuse: "kept" is an answer, not a failure
    sessions.reclaimAnswer = () => ({ revoked: false, why: "not a proven orphan", before: { held: true } });
    assert.strictEqual((await core.settleClaim(w.id, "tab-a", project, owner)).verdict, "kept");
    // …somebody else may have freed it between the frame and this call
    sessions.reclaimAnswer = () => ({ revoked: false, why: "already free", before: { held: false } });
    assert.strictEqual((await core.settleClaim(w.id, "tab-a", project, owner)).verdict, "free");
    // …and the question itself may not land
    sessions.reclaimAnswer = () => ({ error: "no route to the far supervisor" });
    assert.strictEqual((await core.settleClaim(w.id, "tab-a", project, owner)).verdict, "doubt");
    // no supervisor to ask: nothing is invented
    sessions.supervisorReclaimLock = undefined;
    assert.strictEqual((await core.settleClaim(w.id, "tab-a", project, owner)).verdict, "doubt");
  }

  // 29. THE FIELD REPORT: one failed connection must not poison the slot.
  //
  //     The window was on a named hop (fanshu@host:6001 in the report), the hop
  //     went away, and its session could no longer be asked about. Every later
  //     claim for that slot — this machine, another machine, the same machine
  //     again — was then refused against that same row, and nothing in the app
  //     could ever lift it: only a restart did ("此后进行任何连接都失败，除非把软件
  //     退出重进"). A machine that cannot be asked is parked ASIDE instead
  //     (strandClaim): the claim on the machine the user is asking for goes ahead,
  //     and the far session stays adoptable for when that machine comes back.
  {
    const OTHER = { host: "other.example", user: "me", port: 22 };
    const OTHER_ID = "me@other.example:22";
    const OTHER_BASE = "http://127.0.0.1:8892";
    const sessions = fakeSessions();
    // two real endpoints, each with its own hop: the second machine is the one
    // the window moves to while the first cannot be reached
    const world = {
      far: { active: true, url: FAR_BASE },
      other: { active: true, url: OTHER_BASE },
    };
    const hopFor = (id) => {
      const st = () => (id === OTHER_ID ? world.other : world.far);
      return {
        tunnelId: id,
        lifecycle: {
          tunnelStatus: () => ({
            active: !!st().active,
            url: st().url || null,
            target: id === OTHER_ID ? OTHER : FAR,
            execBridge: true,
          }),
          openSessionForward: async (port) => {
            sessions.calls.forwards.push({ id, port });
            return { localPort: port + (id === OTHER_ID ? 2000 : 1000), close: () => {} };
          },
          restartRemoteServer: async () => ({ ok: true }),
        },
      };
    };
    const tunnelModule = {
      primaryTunnel: () => hopFor(FAR_ID),
      tunnelFor: (id) => (id === FAR_ID || id === OTHER_ID ? hopFor(id) : null),
      listTunnels: () => [hopFor(FAR_ID), hopFor(OTHER_ID)],
    };
    const executors = createExecutors({
      tunnel: tunnelModule,
      local: { base: () => LOCAL_BASE, wake: async () => ({ ok: true, mine: true, code: "mine", build: "0.0.0-test", error: "" }) },
      log: () => {},
    });
    const logs = [];
    const core = createHostCore({ executors, log: (...a) => logs.push(a.join(" ")), sessions });
    const w = fakeWin(30);

    // the window is on the first machine
    core.setSlotTarget(w.id, "tab", { kind: "executor", target: FAR });
    assert.strictEqual(await core.ensureSlotBackend(w, "tab"), "http://127.0.0.1:31001");
    assert.strictEqual(sessions.calls.started.length, 1, "one session on the first machine");

    // its hop goes away: the session cannot be asked about any more
    world.far.active = false;
    world.far.url = null;

    // ...and the user asks for the OTHER machine. This used to be refused for
    // good — "a second one was not started" — and so was every later claim.
    core.setSlotTarget(w.id, "tab", { kind: "executor", target: OTHER });
    assert.strictEqual(
      await core.ensureSlotBackend(w, "tab"),
      "http://127.0.0.1:32002",
      "a machine that cannot be asked does not refuse the machine the user asked for",
    );
    assert.strictEqual(sessions.calls.started[1].base, OTHER_BASE, "the second machine started its own session");
    assert.strictEqual(core.strandedCount(), 1, "the unreachable machine's claim is parked aside, still named");
    assert.strictEqual(core.slotStatus(w.id, "tab").claimed, true, "and the slot holds the session it just claimed");
    assert.strictEqual(core.slotStatus(w.id, "tab").why, "", "a claim that succeeded carries no refusal");
    assert.strictEqual(core.backendCount(), 1, "one claim per slot, whichever machine it is on");
    assert(sessions.calls.stopped.length === 0, "nothing was told to stop on a guess");
    assert(logs.some((l) => /kept aside for the next claim on that machine/.test(l)),
      "the decision is on the record: " + JSON.stringify(logs));

    // the second hop is left behind too (the move that got here stopped it), and
    // the first machine answers again: the slot takes ITS OWN session back instead
    // of starting a third one over work that is still there
    world.other.active = false;
    world.other.url = null;
    world.far.active = true;
    world.far.url = "http://127.0.0.1:9999";
    core.setSlotTarget(w.id, "tab", { kind: "executor", target: FAR });
    assert.strictEqual(await core.ensureSlotBackend(w, "tab"), "http://127.0.0.1:31001",
      "the returning machine serves the session the window already had");
    assert.strictEqual(sessions.calls.started.length, 2, "no session was started over the far one's work");
    assert.ok(
      sessions.calls.heartbeats.some((h) => h.sid === "s1" && h.base === "http://127.0.0.1:9999"),
      "the far session was asked about through the hop that is up now",
    );
    assert.strictEqual(core.strandedCount(), 1, "the second machine's claim took its place, parked aside");
  }

  // 30. "one disconnect and NOTHING reconnects until the app is restarted" — the
  //     field report, one level down. The hop that was just disconnected is a hop
  //     that never answers, and the claim's FORWARD was the one step with no clock
  //     of its own. Two things followed. The forward's promise never settled, so
  //     the claim never answered; and `backendClaims` shared that dead promise with
  //     every later api:base on the same slot — every reconnect after the
  //     disconnect, on ANY host, since they all land on that slot — while the
  //     window showed "connecting". The clocks below are the fix: the forward is
  //     a bounded question (a verdict the claim can act on), and even a body
  //     wedged anywhere else answers its caller and gives the slot back.
  {
    const forwardsSeen = [];
    const openSessionForward = () => {
      forwardsSeen.push("hung");
      return new Promise(() => {}); // the hop that stopped answering: never settles
    };
    // (a) the forward's own clock: a hop that cannot open a listener is refused
    const pinnedSessions = fakeSessions();
    const a = makeCore({
      tunnel: { active: true, url: FAR_BASE },
      over: { sessions: pinnedSessions, openSessionForward, clocks: { forwardMs: 30 } },
    });
    const wa = fakeWin(30);
    a.core.setSlotTarget(wa.id, "tab", { kind: "executor", target: FAR });
    assert.strictEqual(
      await Promise.race([a.core.ensureSlotBackend(wa, "tab"), sleep(3000).then(() => "HUNG")]),
      null,
      "a forward that never opens is refused, not awaited forever",
    );
    assert(
      /forward/.test(a.core.slotStatus(wa.id, "tab").why),
      "the refusal names the forward: " + a.core.slotStatus(wa.id, "tab").why,
    );
    assert(
      a.state.logs.some((l) => /forward failed/.test(l) && /had not opened/.test(l)),
      "the deadline is on the record: " + JSON.stringify(a.state.logs),
    );

    // (b) the claim's own clock: whatever wedges the body, the caller is answered
    //     and the row is dropped, so the NEXT claim starts a new attempt instead
    //     of joining a dead one forever
    const b = makeCore({
      tunnel: { active: true, url: FAR_BASE },
      over: { openSessionForward, clocks: { forwardMs: 60, claimMs: 20 } },
    });
    const wb = fakeWin(31);
    b.core.setSlotTarget(wb.id, "tab", { kind: "executor", target: FAR });
    const before = forwardsSeen.length;
    assert.strictEqual(
      await Promise.race([b.core.ensureSlotBackend(wb, "tab"), sleep(3000).then(() => "HUNG")]),
      null,
      "a claim whose body is wedged still answers its caller",
    );
    assert(
      b.state.logs.some((l) => /claim did not answer within/.test(l)),
      "the give-up is on the record: " + JSON.stringify(b.state.logs),
    );
    assert.strictEqual(
      await Promise.race([b.core.ensureSlotBackend(wb, "tab"), sleep(3000).then(() => "HUNG")]),
      null,
      "and the next attempt also answers",
    );
    assert(
      forwardsSeen.length > before + 1,
      "the next claim started a NEW attempt instead of joining the dead one: " + forwardsSeen.length,
    );
  }

  console.log("host-core: all checks passed");
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error("FAIL:", e && (e.stack || e.message || e));
    process.exit(1);
  });
