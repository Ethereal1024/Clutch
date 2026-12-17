// The `forward` author: the local listener says whether it is listening, and why
// it closed — the sixth channel's real authors, not a restatement of the fold.
//
// tests/journal.test.js pins what a `route` fact IS, tests/journal-authors.test.js
// pins that only tunnel-lifecycle.ts may write it, tests/journal-view.test.js pins
// that the page paints it as two lines. This file pins the WIRING that was missing
// in the field (a hop announced `up` 13 s before its local forward existed):
//
//   1. the supervisor forward says `listening` when it opens and `closed` with
//      the cause its own teardown knows (replaced / hop-down), naming the machine
//      it serves (`via`, the same tunnelId executors use);
//   2. a session forward addresses ITS slot's journal only, and closing it by
//      hand says `released`; a hop teardown says `hop-down` for both listeners;
//   3. the local executor's own loopback is still a route: it says `listening`
//      with via=local, so "bound with no route" cannot mean "no listener was
//      needed here";
//   4. a session forward's close is idempotent (one listener, one closing word).
// Run: node tests/journal-route.test.js

const { check, summary } = require("./harness.js");
const { createJournal } = require("../ui/journal");
const { stateFor, tunnelId } = require("../ui/tunnel-core");
const { attach } = require("../ui/tunnel-lifecycle");
const { createExecutors, LOCAL_ID } = require("../ui/executors");

const FAR = { host: "far.example", user: "me", port: 22 };
const FAR_ID = tunnelId(FAR.host, FAR.user, FAR.port);

function attachTo(st) {
  return attach({
    st,
    remote: { remoteExec: async () => ({ stdout: "", stderr: "", code: 0 }) },
    bootstrap: {
      startCommand: () => "true",
      stopServer: async () => ({ ok: true }),
      stopSupervisor: async () => ({ ok: true }),
      remoteServingState: async () => ({ state: "serving" }),
      remoteRunsInFlight: async () => ({ measured: true, runs: 0, doubt: 0 }),
    },
    bridge: { stop: () => {}, port: () => null },
  });
}

async function main() {
  // ---- 1. the supervisor listener, its machine, and its closing cause ----
  {
    const st = stateFor(FAR_ID);
    st.target = FAR;
    st.id = FAR_ID;
    st.currentUrl = "http://127.0.0.1:43123";
    const api = attachTo(st);
    const j = createJournal({ of: "1::" });
    const asked = [];
    api.setRouteJournalSource((info) => {
      asked.push(info);
      return [j];
    });

    api.openSupervisorRoute("http://127.0.0.1:43123");
    let route = j.fold().route.supervisor;
    check(route && route.value === "listening" && route.cause === "opened",
      "the supervisor forward says it is listening, with the cause that opened it");
    check(route.ident.target === "supervisor" && route.ident.url === "http://127.0.0.1:43123",
      "…naming itself and the local url it serves");
    check(route.ident.via === FAR_ID,
      "…and the machine it reaches, in the same tunnelId executors bind by");
    check(asked.length === 1 && asked[0].target === "supervisor" && asked[0].url === "http://127.0.0.1:43123",
      "the journal was chosen by MACHINE, through the injected source");

    api.closeSupervisorRoute("replaced");
    route = j.fold().route.supervisor;
    check(route.value === "closed" && route.cause === "replaced",
      "a rebind replaces the listener and says so");
    check(route.ident.url === "http://127.0.0.1:43123" && route.ident.via === FAR_ID,
      "the closing entry still names the listener it closed, after state.routeOpen is gone");

    api.closeSupervisorRoute("hop-down");
    check(j.fold().route.supervisor.seq === 2,
      "a route that was already closed says nothing more");

    api.openSupervisorRoute("http://127.0.0.1:43124");
    check(j.fold().route.supervisor.value === "listening", "a fresh listener can speak again");
    api.setRouteJournalSource(null);
    api.closeSupervisorRoute("hop-down");
    check(j.fold().route.supervisor.value === "listening",
      "with no source to ask, a close reaches no journal: nothing is invented for a document it does not have");
  }

  // ---- 2. via answers for a hop that lost its target, and names a nameless one ----
  {
    const st = stateFor("me@other.example:22");
    st.target = null;
    const api = attachTo(st);
    const j = createJournal({ of: "2::" });
    api.setRouteJournalSource(() => [j]);
    api.openSupervisorRoute("http://127.0.0.1:43125");
    check(j.fold().route.supervisor.ident.via === "me@other.example:22",
      "a hop that lost its target still answers for the id it was named with");
    api.closeSupervisorRoute("hop-down");

    const st2 = stateFor(null);
    st2.target = null;
    st2.id = null;
    const api2 = attachTo(st2);
    const j2 = createJournal({ of: "3::" });
    api2.setRouteJournalSource(() => [j2]);
    api2.openSupervisorRoute("http://127.0.0.1:43126");
    check(j2.fold().route.supervisor.ident.via === "the window's own tunnel",
      "an unnamed hop says so instead of inventing a host");
    api2.closeSupervisorRoute("hop-down");
  }

  // ---- 3. a session forward speaks to its own slot, and dies with the hop ----
  {
    const st = stateFor(FAR_ID);
    st.target = FAR;
    st.id = FAR_ID;
    st.sshClient = { end() {}, forwardOut() {} };
    const api = attachTo(st);
    const mine = createJournal({ of: "1::tab-1" });
    const other = createJournal({ of: "1::tab-2" });
    const asked = [];
    api.setRouteJournalSource((info) => {
      asked.push(info);
      return [mine, other];
    });

    const fwd = await api.openSessionForward(31001, mine);
    let route = mine.fold().route.session;
    check(route && route.value === "listening" && route.cause === "opened",
      "a session forward says it is listening");
    check(route.ident.url === "http://127.0.0.1:" + fwd.localPort,
      "…at the port it really bound");
    check(route.ident.via === FAR_ID, "…on the machine the hop serves");
    check(other.fold().route.session === null,
      "another slot's journal is not told about a listener it does not own");
    check(asked.length === 0, "a session forward does not ask the source — it knows its slot");

    fwd.close();
    fwd.close();
    route = mine.fold().route.session;
    check(route.value === "closed" && route.cause === "released" && route.seq === 2,
      "closing it by hand says `released` once, however many times close() is called");

    const second = await api.openSessionForward(31002, mine);
    api.openSupervisorRoute("http://127.0.0.1:43127");
    await api.stopTunnel();
    route = mine.fold().route.session;
    check(route.value === "closed" && route.cause === "hop-down",
      "a hop teardown closes the session listener with `hop-down`");
    check(mine.fold().route.supervisor.value === "closed" &&
      mine.fold().route.supervisor.cause === "hop-down",
      "…and the supervisor listener with it");
    check(second && typeof second.close === "function", "the forward handle is still the old shape");
    api.setRouteJournalSource(null);
  }

  // ---- 4. the local executor's loopback is a route too ----
  {
    const st = stateFor(FAR_ID);
    st.target = FAR;
    st.id = FAR_ID;
    const api = attachTo(st);
    const j = createJournal({ of: "1::local-tab" });
    const executors = createExecutors({
      tunnel: {
        primaryTunnel: () => null,
        tunnelFor: () => null,
        listTunnels: () => [],
        openSessionRoute: (...a) => api.openSessionRoute(...a),
      },
      local: null,
      log: () => {},
    });
    const ex = executors.get(LOCAL_ID);
    const fwd = await ex.forward(31003, j);
    check(fwd.localPort === 31003, "the local executor still forwards to the same port (it IS the port)");
    let route = j.fold().route.session;
    check(route && route.value === "listening" && route.ident.url === "http://127.0.0.1:31003",
      "a local slot says its session route is listening, at this machine's own loopback");
    check(route.ident.via === LOCAL_ID,
      "…on the local executor's own id, so a bound local slot never asks why route:session is unheard");
    fwd.close();
    route = j.fold().route.session;
    check(route.value === "closed" && route.cause === "released",
      "releasing the local forward says the session route closed");

    // and a local executor with no route writer at all still forwards (older harnesses)
    const bare = createExecutors({
      tunnel: { primaryTunnel: () => null, tunnelFor: () => null, listTunnels: () => [] },
      local: null,
      log: () => {},
    });
    const plain = await bare.get(LOCAL_ID).forward(31004, j);
    check(plain.localPort === 31004 && typeof plain.close === "function",
      "a tunnel module without openSessionRoute still gets the local forward, unchanged");
  }

  summary("journal-route");
}

const done = main();
if (done && typeof done.catch === "function") {
  done.catch((e) => {
    console.error("FAIL: " + ((e && e.stack) || e));
    process.exit(1);
  });
}
