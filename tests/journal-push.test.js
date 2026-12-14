// One accepted fact, one push: the wire between the journal and the page.
//
// The journal itself is pinned by tests/journal.test.js (what a fact IS) and the
// authorship scan by tests/journal-authors.test.js (who may say it). This file
// pins the third thing — the PUSH — because a fact the page is never told is a
// fact the page will infer instead, and inferring it is the whole disease:
//
//   1. every accepted entry produces exactly ONE `journal:fold` with the whole
//      document ({slotId, fold, seq}), and nothing else rides on that channel;
//   2. a channel nobody has spoken about folds to `null` and is named in
//      `unheard` — "not heard" is not "false", and the page must be able to tell
//      them apart;
//   3. an entry about a generation that has been replaced is DROPPED
//      ({stale:true}) and pushes nothing: the async tail of a session that is
//      gone must not overwrite the session that replaced it;
//   4. a slot nobody ever spoke about gets no invented `unbound` — the absence
//      stays an absence;
//   5. the tunnel's ONE socket reaches every journal riding it, and no other
//      slot's (a hop that is down is not a fact about a tab on another machine);
//   6. a destroyed window is not pushed to (the shell's close handler releases
//      the claim; the journal owes a dead page nothing).
// Run: node tests/journal-push.test.js
const assert = require("assert");
const { createHostCore } = require("../ui/host-core");
const { createExecutors, LOCAL_ID } = require("../ui/executors");

const LOCAL_BASE = "http://127.0.0.1:8890";
const FAR = { host: "far.example", user: "me", port: 22 };
const FAR_ID = "me@far.example:22";
const FAR_BASE = "http://127.0.0.1:8891";

function fakeSessions() {
  let seq = 0;
  const calls = { started: [], stopped: [], forwards: [] };
  return {
    calls,
    supervisorSessionStart: async (base, ...rest) => {
      calls.started.push({ base, rest });
      return { sessionId: "s" + ++seq, port: 30000 + seq };
    },
    supervisorSessionStop: (base, sid) => calls.stopped.push({ base, sid }),
    supervisorSessionHeartbeat: async () => true,
    startSupervisorHeartbeat: () => ({ stop: () => {} }),
    supervisorShutdown: async () => {},
  };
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

function makeCore({ tunnel = { active: false, url: null }, local } = {}) {
  const sessions = fakeSessions();
  const log = () => {};
  const hop = {
    tunnelId: FAR_ID,
    lifecycle: {
      tunnelStatus: () => ({
        active: !!tunnel.active,
        url: tunnel.url || null,
        target: FAR,
      }),
      openSessionForward: async (port) => {
        sessions.calls.forwards.push(port);
        return { localPort: port + 1000, close: () => {} };
      },
      restartRemoteServer: async () => ({ ok: true }),
    },
  };
  const tunnelModule = {
    primaryTunnel: () => hop,
    tunnelFor: (id) => (id === FAR_ID ? hop : null),
    listTunnels: () => (tunnel.active ? [hop] : []),
  };
  const executors = createExecutors({
    tunnel: tunnelModule,
    local:
      local === undefined
        ? { base: () => LOCAL_BASE, wake: async () => ({ ok: true, mine: true, code: "mine" }) }
        : local,
    log,
  });
  const core = createHostCore({ executors, log, sessions });
  return { core, sessions, executors };
}

const folds = (w) => w.sent.filter(([ch]) => ch === "journal:fold").map(([, p]) => p);
const other = (w) => w.sent.filter(([ch]) => ch !== "journal:fold");

async function main() {
  // 0. a slot nothing was said about: seven null readings, no push
  {
    const { core } = makeCore();
    const w = fakeWin(1);
    const journal = core.journalFor(w, "");
    const fold = journal.fold();
    assert.deepStrictEqual(
      fold.unheard,
      ["viewer", "hop", "turn", "binding", "claim", "route:supervisor", "route:session"],
      "every channel is unheard before anybody speaks"
    );
    assert.strictEqual(fold.viewer, null, "unheard is null, never false");
    assert.deepStrictEqual(w.sent, [], "reading the document is not an event");
    assert.strictEqual(core.journalFor(w, ""), journal, "one slot, one journal");
    assert.notStrictEqual(core.journalFor(w, "tab-2"), journal, "a second tab is a second document");
  }

  // 1. one accepted fact, one push — and the push is the whole document
  {
    const { core } = makeCore();
    const w = fakeWin(2);
    const journal = core.journalFor(w, "tab-1");

    const page = journal.writer("page");
    const first = page.emit("away", { cause: "hidden" });
    assert.strictEqual(first.stale, undefined, "a first fact is accepted");
    let pushed = folds(w);
    assert.strictEqual(pushed.length, 1, "one accepted fact, one push");
    assert.strictEqual(pushed[0].slotId, "tab-1", "the push names the slot it is about");
    assert.strictEqual(pushed[0].seq, first.seq, "the push carries the entry's seq");
    assert.strictEqual(pushed[0].fold.viewer.value, "away", "the fold is the entry's channel");
    assert.strictEqual(pushed[0].fold.viewer.cause, "hidden", "and the cause the page named");
    assert.strictEqual(pushed[0].fold.of, "2::tab-1", "the document names the slot it belongs to");

    // six authors, six facts, seven pushes (route holds two listeners): the
    // channel is the document, not a diff
    const hop = journal.writer("tunnel").emit("down", { cause: "closed-by-peer", ident: { where: FAR_ID, detail: "ECONNRESET" } });
    const turn = journal.writer("loop").emit("closed", { cause: "final", ident: { status: "completed" } });
    const binding = journal.writer("session").emit("bound", { cause: "claimed", ident: { session: "s1", where: LOCAL_ID } });
    const claim = journal.writer("lock").emit("acquired", { cause: "run", ident: { session: "s1", slot: "tab-1", project: "/p" } });
    const supRoute = journal
      .writer("forward")
      .emit("listening", { cause: "opened", ident: { target: "supervisor", url: FAR_BASE, via: FAR_ID } });
    const sesRoute = journal
      .writer("forward")
      .emit("listening", { cause: "opened", ident: { target: "session", url: "http://127.0.0.1:41001", via: FAR_ID } });
    assert.ok(hop && turn && binding && claim && supRoute && sesRoute, "each author can state its own fact");

    pushed = folds(w);
    assert.strictEqual(pushed.length, 7, "seven facts, seven pushes");
    assert.deepStrictEqual(
      pushed.map((p) => p.seq),
      [first.seq, hop.seq, turn.seq, binding.seq, claim.seq, supRoute.seq, sesRoute.seq].sort((a, b) => a - b),
      "…in the order the authors spoke"
    );
    const last = pushed[pushed.length - 1].fold;
    assert.deepStrictEqual(last.unheard, [], "after six authors nothing is unheard");
    assert.strictEqual(other(w).length, 0, "the journal pushes on ONE channel and nothing else");
    // the document is a FOLD: one entry per channel, not a log the page has to replay
    const channels = Object.keys(last).filter((k) => last[k] && last[k].channel);
    assert.strictEqual(channels.length, 5, "five single-entry channels, one entry each");
    assert.strictEqual(last.route.supervisor.channel, "route", "and the route fold keeps the supervisor listener");
    assert.strictEqual(last.route.supervisor.ident.target, "supervisor");
    assert.strictEqual(last.route.session.channel, "route", "beside the session listener");
    assert.strictEqual(last.route.session.ident.target, "session");
  }

  // 2. the vocabulary is enforced at the wire, not by convention
  {
    const { core } = makeCore();
    const w = fakeWin(3);
    const journal = core.journalFor(w, "");
    // the refusal names its reason on the error's `code`, so a caller can tell
    // them apart without reading prose
    const refuses = (fn, code) =>
      assert.throws(fn, (e) => !!e && e.code === "journal:" + code, `refused with ${code}`);

    refuses(() => journal.writer("page").emit("lost", {}), "not-an-act");
    refuses(() => journal.writer("tunnel").emit("down", { cause: "timed-out" }), "not-a-cause");
    refuses(() => journal.writer("loop").emit("closed", { ident: { status: "failed" } }), "not-a-status");
    refuses(() => journal.writer("lock").emit("acquired", { cause: "run", ident: { slot: "x" } }), "no-identity");
    refuses(() => journal.writer("page").emit("away", { ident: { status: "hidden" } }), "not-this-channels");
    refuses(() => journal.writer("nobody").emit("away", {}), "not-an-author");
    refuses(() => journal.writer("page").emit("down", {}), "not-an-act");
    assert.deepStrictEqual(w.sent, [], "a refused fact pushes nothing: the page is never told a guess");
  }

  // 3. a stale generation is dropped, not folded
  {
    const { core } = makeCore();
    const w = fakeWin(4);
    const journal = core.journalFor(w, "");
    const session = journal.writer("session");
    const bounds = [];
    journal.subscribe((doc, entry) => bounds.push(entry));

    const first = session.emit("bound", { cause: "claimed", ident: { session: "s1", where: LOCAL_ID }, epoch: 1 });
    const before = folds(w).length;
    // the async tail of the session that was replaced: it read s1, and s2 is live
    const late = session.emit("bound", { cause: "replaced", ident: { session: "s1", where: LOCAL_ID }, epoch: 0 });
    assert.strictEqual(late.stale, true, "an entry from a replaced generation is stale");
    assert.strictEqual(late.current, 1, "…and the journal says which generation is current");
    assert.strictEqual(folds(w).length, before, "and it pushes nothing");
    assert.strictEqual(bounds.length, 1, "no subscriber sees a stale entry either");
    assert.strictEqual(journal.fold().binding.ident.session, "s1", "the live entry is untouched");
    assert.strictEqual(journal.fold().binding.seq, first.seq, "…still the newest accepted one");

    // the generation moving FORWARD is accepted and pushes
    const next = session.emit("bound", { cause: "claimed", ident: { session: "s2", where: LOCAL_ID }, epoch: 2 });
    assert.strictEqual(next.stale, undefined);
    assert.strictEqual(folds(w).length, before + 1, "a newer generation is a fact like any other");
    assert.strictEqual(folds(w).at(-1).fold.binding.ident.session, "s2");
  }

  // 4. the claim's real life: claimed -> bound, released -> unbound with no identity
  {
    const { core } = makeCore();
    const w = fakeWin(5);
    const url = await core.ensureSlotBackend(w, "");
    assert.ok(url, "the claim produced a session");
    assert.strictEqual(core.sessionIdFor(w.id, ""), "s1", "the session id is the claim's identity");
    let pushed = folds(w);
    assert.strictEqual(pushed.length, 1, "the binding is the only fact a claim produces here");
    assert.strictEqual(pushed[0].fold.binding.value, "bound");
    assert.strictEqual(pushed[0].fold.binding.cause, "claimed");
    assert.strictEqual(pushed[0].fold.binding.epoch, 1, "the first binding opens generation 1");

    await core.releaseSlot(w.id, "");
    pushed = folds(w);
    assert.strictEqual(pushed.length, 2, "letting go is a fact too");
    assert.strictEqual(pushed[1].fold.binding.value, "unbound");
    assert.strictEqual(pushed[1].fold.binding.cause, "released");
    assert.strictEqual(pushed[1].fold.binding.ident, null, "an unbound slot names no session");
    assert.strictEqual(core.sessionIdFor(w.id, ""), "", "and the host has no session id for it");
  }

  // 5. a slot nobody ever spoke about gets no invented unbound
  {
    const { core } = makeCore();
    const w = fakeWin(6);
    await core.releaseSlot(w.id, "never-claimed");
    assert.deepStrictEqual(w.sent, [], "releasing nothing says nothing");
  }

  // 6. the tunnel reaches every journal on its hop — and only those
  {
    const { core } = makeCore({ tunnel: { active: true, url: FAR_BASE } });
    const a = fakeWin(7);
    const b = fakeWin(8);
    await core.ensureSlotBackend(a, "tab-a");
    await core.ensureSlotBackend(b, "tab-b");
    await core.ensureSlotBackend(a, "tab-a"); // idempotent: still one journal

    // the recipient is the MACHINE the hop serves — its tunnel id, or its
    // host/user/port — and never the URL. A redial replaces the URL every few
    // minutes, and a fact that arrived at the old one would be a fact nobody saw.
    const onHop = core.journalsOnHop({ id: FAR_ID, target: FAR, url: FAR_BASE });
    assert.strictEqual(onHop.length, 2, "one socket, two slots riding it");
    assert.strictEqual(core.journalsOnHop({ id: FAR_ID }).length, 2, "the tunnel id names the machine");
    assert.strictEqual(core.journalsOnHop({ target: FAR }).length, 2, "…and so does its host/user/port");
    assert.strictEqual(
      core.journalsOnHop({ target: { host: "far.example", user: "me", port: 2222 } }).length,
      0,
      "another port is another machine"
    );
    assert.strictEqual(core.journalsOnHop({ id: "me@other.example:22" }).length, 0,
      "a hop no slot rides is nobody's document");
    assert.strictEqual(
      core.journalsOnHop({ id: FAR_ID, url: "http://127.0.0.1:9999" }).length,
      2,
      "a redial that changed the URL still reaches the same machine"
    );
    assert.strictEqual(core.journalsOnHop(FAR_BASE).length, 0,
      "a bare string is a machine id: a URL names no machine and reaches nobody");
    assert.strictEqual(core.journalsOnHop(null).length, 2, "no hop at all means every slot on any machine");

    const before = folds(a).length;
    for (const journal of onHop) {
      journal.writer("tunnel").emit("up", { cause: "opened", ident: { where: FAR_ID, detail: FAR_BASE } });
    }
    assert.strictEqual(folds(a).length, before + 1, "the tab on the hop was told");
    assert.strictEqual(folds(a).at(-1).fold.hop.value, "up");
    assert.strictEqual(folds(b).at(-1).fold.hop.value, "up", "…and so was the other one");

    // the forward author's recipient list: by MACHINE (executor id), never by
    // the URL a redial has already replaced
    assert.strictEqual(
      core.routeJournals({ target: "supervisor", via: FAR_ID, url: "http://127.0.0.1:1" }).length,
      2,
      "the supervisor route reaches every slot bound to that machine"
    );
    assert.strictEqual(
      core.routeJournals({ target: "supervisor", via: "me@other.example:22" }).length,
      0,
      "…and no slot bound to another machine"
    );
    assert.strictEqual(
      core.routeJournals({ target: "supervisor", via: FAR_ID, url: "http://127.0.0.1:9999" }).length,
      2,
      "the recipient is the machine, not the URL a redial replaced"
    );
    assert.strictEqual(
      core.routeJournals({ target: "session", via: FAR_ID }).length,
      0,
      "a session route goes to its own slot's journal, never to the machine's list"
    );

    // …and the reach of the hop follows the CLAIM, not the journal's existence: a
    // tab that let its session go no longer rides the socket, so the socket's
    // next word is not its fact.
    await core.releaseSlot(b.id, "tab-b");
    const still = core.journalsOnHop({ id: FAR_ID, target: FAR });
    assert.strictEqual(still.length, 1, "one slot left on the hop");
    assert.strictEqual(still[0].of, "7::tab-a", "the one that still holds its claim");
    assert.strictEqual(
      core.routeJournals({ target: "supervisor", via: FAR_ID }).length,
      1,
      "and a released slot no longer rides the machine's listener"
    );
  }

  // 7. a destroyed window is not pushed to
  {
    const { core } = makeCore();
    const w = fakeWin(10);
    const journal = core.journalFor(w, "");
    journal.writer("page").emit("watching", { cause: "shown" });
    assert.strictEqual(folds(w).length, 1);
    w.destroyed = true;
    journal.writer("page").emit("away", { cause: "unloaded" });
    assert.strictEqual(folds(w).length, 1, "a dead page is owed nothing");
    assert.strictEqual(journal.fold().viewer.value, "away", "the fact still happened");
  }

  console.log("journal-push: all checks passed");
}

main().catch((e) => {
  console.error("journal-push: FAILED\n" + ((e && e.stack) || e));
  process.exit(1);
});
