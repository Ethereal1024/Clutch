"use strict";

// Regression test for the reported sentence on the phone:
//
//   explore lives on fanshu@124.220.181.209:6001 — no session there right now:
//     connect to it in the file picker to open it
//
// — over a file the picker WAS connected to. Two gaps on the Android bridge made
// every per-tab question unanswerable, and the sentence then guessed a cause:
//
//  1. `clutchApi` had no setSlotTarget / getSlotTarget / settleClaim, so
//     slots.ts's pinSlot() — called for every tab whose file lives on a machine —
//     was rejected by the bridge shim and swallowed there. The pin never reached
//     the host, so the claim followed the PRIMARY hop, which after a move or a
//     re-dial is empty; on the phone there is no local supervisor to fall back to
//     (N4), so baseUrl() was null over a hop that WAS serving that machine.
//  2. `clutchTunnel.status()` ignored its machine argument and always answered
//     for the primary hop, while the renderer asks PER TAB (slots.ts tunnelNow /
//     hopUpFor, before every claim): a tab whose own hop was up read as down (a
//     needless re-dial), a window that had moved read a dead machine as up.
//
// The fix: the missing verbs on the Android surface, a status that honours the
// endpoint the page named (lookup-only, so listTunnels() never grows a device
// this phone is not on), and the host's own reason for a refused claim carried
// into the visible sentence (slotStatus().why) — so the next field report names
// its cause instead of telling the user to do what they already did.
//
// Run: node tests/android-slot-target-test.js

const path = require("path");
const { check, summary, uiSource } = require("./harness.js");

const ROOT = path.join(__dirname, "..");
const { createAndroidHost } = require(path.join(ROOT, "android", "host", "android-host.js"));
const tunnelCore = require(path.join(ROOT, "ui", "tunnel-core.js"));

// The machine the tab's file lives on, and the id tunnel-core builds for it
// (user@host:port). The page never builds this id — endpointId() in the host does.
const MACHINE = { host: "124.220.181.209", user: "fanshu", port: 6001 };
const MACHINE_ID = "fanshu@124.220.181.209:6001";

// A hop module as executors.ts reads it ({tunnelId, lifecycle}) plus the flat
// names the rest of the host calls. Two hops: the window's OWN (empty — the
// window moved off it) and the one serving the tab's machine.
function fakeTunnel() {
  const own = { active: false, url: null, target: null };
  const there = { active: true, url: "http://127.0.0.1:8891", target: MACHINE };
  const forwards = []; // [hopId, port]
  const lifecycles = {};
  function lifecycle(id, status, forward) {
    const lc = {
      tunnelStatus: () => status,
      restartRemoteServer: async () => ({ ok: true }),
      openSessionForward: async (port) => {
        forwards.push([id, port]);
        return { localPort: forward(port), close: () => {} };
      },
    };
    lifecycles[id] = lc;
    return lc;
  }
  const OWN_ID = "me@own.example:22";
  const primaryHop = {
    tunnelId: OWN_ID,
    lifecycle: lifecycle(OWN_ID, own, () => {
      throw new Error("the window's own hop is not up");
    }),
  };
  const namedHop = {
    tunnelId: MACHINE_ID,
    lifecycle: lifecycle(MACHINE_ID, there, (port) => port + 2000),
  };
  const fake = {
    own,
    there,
    forwards,
    lifecycles,
    primaryTunnel: () => primaryHop,
    tunnelFor: (id) => (id === MACHINE_ID ? namedHop : id === OWN_ID ? primaryHop : null),
    // the real ssh-tunnel answers an unknown id by binding a fresh instance; the
    // host is not allowed to ASK that way (held() first), so an empty answer here
    // is the stricter model
    statusOf: (id) => {
      const hop = fake.tunnelFor(id);
      return hop ? hop.lifecycle.tunnelStatus() : {};
    },
    listTunnels: () => [primaryHop, namedHop],
    tunnelStatus: () => primaryHop.lifecycle.tunnelStatus(),
    restartRemoteServer: () => primaryHop.lifecycle.restartRemoteServer(),
    openSessionForward: (port) => primaryHop.lifecycle.openSessionForward(port),
    connectTunnel: async () => ({ ok: true, url: there.url }),
    stopTunnel: async () => {},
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
  const asked = [];
  return {
    asked,
    supervisorSessionStart: async (base) => {
      asked.push(base);
      return { sessionId: "s" + ++seq, port: 30000 + seq };
    },
    supervisorSessionStop: async () => {},
    startSupervisorHeartbeat: () => ({ stop: () => {} }),
    supervisorShutdown: async () => {},
  };
}

async function main() {
  const tunnel = fakeTunnel();
  const sessions = fakeSessions();
  const logs = [];
  const host = createAndroidHost({
    tunnel,
    sessions,
    log: (...a) => logs.push(a.join(" ")),
  });
  const api = host.handlers.clutchApi;

  // ---- 1. the verbs the page already calls exist on the phone ----
  for (const verb of ["setSlotTarget", "getSlotTarget", "settleClaim"]) {
    check(typeof api[verb] === "function", `clutchApi.${verb} is on the Android bridge`);
  }

  // ---- 2. the reported state: a claim with no pin, over an empty primary hop ----
  // (this is the field's null baseUrl: the tab then says "no session there")
  const beforePin = await api.baseUrl("tabA");
  check(beforePin === null, `an unpinned claim on an empty window gets null (got ${beforePin})`);
  const whyUnpinned = (await api.slotStatus("tabA")).why;
  check(/no tunnel is serving this window and this build has no supervisor of its own/.test(whyUnpinned),
    `and the host says why (got ${JSON.stringify(whyUnpinned)})`);
  check((await api.getSlotTarget("tabA")) === null, "no pin was recorded for that slot");

  // ---- 3. the pin the renderer sends (slots.ts pinSlot) reaches the host ----
  const PIN = { kind: "executor", target: MACHINE };
  const set = await api.setSlotTarget("tabA", PIN);
  check(set && set.ok === true, "setSlotTarget answers ok");
  const got = await api.getSlotTarget("tabA");
  check(got && got.kind === "executor" && got.target && got.target.host === MACHINE.host,
    `and the pin reads back (got ${JSON.stringify(got)})`);
  // a new pin is a new question: the old refusal answered the old one
  check((await api.slotStatus("tabA")).why === "",
    "setting a pin clears the previous refusal");

  // ---- 4. the pinned claim lands on the NAMED hop, not the primary ----
  const url = await api.baseUrl("tabA");
  check(url === "http://127.0.0.1:32001", `the pinned slot claims through its own hop (got ${url})`);
  const picked = tunnel.forwards.filter(([, p]) => p === 30001);
  check(picked.length === 1 && picked[0][0] === MACHINE_ID,
    `the session this client started is forwarded over ${MACHINE_ID} (got ${JSON.stringify(tunnel.forwards)})`);
  check(!tunnel.forwards.some(([id]) => id !== MACHINE_ID),
    "the window's own (empty) hop was never asked to forward anything");
  check(sessions.asked.length === 1 && sessions.asked[0] === "http://127.0.0.1:8891",
    `the session was started on the machine that serves the file (got ${JSON.stringify(sessions.asked)})`);

  const st = await api.slotStatus("tabA");
  check(st.claimed === true && st.executor === MACHINE_ID && st.remote === true,
    `the slot reports the machine it claimed on (got ${JSON.stringify(st)})`);
  check(st.target && st.target.host === MACHINE.host && String(st.target.port) === "6001",
    "and the machine record a tab has to remember");
  check(st.why === "", "a successful claim records no refusal");
  check(st.running === false, "and nothing is driving a turn yet");

  // ---- 5. clutchTunnel.status answers about the hop the page NAMED ----
  // A hop this process is ON is a bound instance in tunnel-core's registry — that
  // is what the dial leaves behind, and what `held()` (the host's lookup-only
  // gate) answers from. Registering it here is the dial's half; the page's half
  // is the machine triple it names.
  tunnelCore.stateFor(MACHINE_ID);
  const onHop = await host.handlers.clutchTunnel.status(MACHINE);
  check(onHop && onHop.active === true && onHop.url === "http://127.0.0.1:8891",
    `status(machine) reports THAT machine's hop (got ${JSON.stringify(onHop)})`);
  check(onHop.target && onHop.target.host === MACHINE.host,
    "and names it, so the page's mirror records the right device");
  const byId = await host.handlers.clutchTunnel.status(MACHINE_ID);
  check(byId && byId.active === true, "a hop id answers the same way as its machine");
  const own = await host.handlers.clutchTunnel.status();
  check(own && own.active === false,
    `no argument still means the window's own hop (got ${JSON.stringify(own)})`);

  // ---- 6. a machine this phone is NOT on: no hop invented, no phantom device ----
  const elsewhere = { host: "else.example", user: "me", port: 22 };
  const elsewhereId = tunnelCore.tunnelId(elsewhere.host, elsewhere.user, elsewhere.port);
  check(tunnelCore.held(elsewhereId) === null, "the registry does not hold an un-dialled machine");
  const nowhere = await host.handlers.clutchTunnel.status(elsewhere);
  check(nowhere && nowhere.active === false && nowhere.url === null,
    `status of a machine nobody dialled is inactive (got ${JSON.stringify(nowhere)})`);
  check(tunnelCore.held(elsewhereId) === null,
    "and asking did not put it in the registry (a phantom device in the picker)");

  // ---- 7. a pin to a machine with no hop names the machine, not a guess ----
  const badPin = await api.setSlotTarget("tabB", { kind: "executor", target: elsewhere });
  check(badPin && badPin.ok === true, "a pin to a machine with no hop is still recorded");
  check((await api.baseUrl("tabB")) === null, "its claim has nowhere to land");
  const whyBad = (await api.slotStatus("tabB")).why;
  check(whyBad === "the tunnel to me@else.example:22 is not up",
    `and the refusal names the machine (got ${JSON.stringify(whyBad)})`);
  // the refusals are per slot: tabA's claim is untouched by tabB's
  check((await api.slotStatus("tabA")).why === "", "a refusal on one slot is not another's");

  // releasing a slot drops its claim but not the pin (the tab still lives there)
  await api.releaseSession("tabA");
  check(api.getSlotTarget("tabA") !== null, "releasing a session keeps the tab's machine");

  // ---- 8. the renderer carries that reason into the sentence the user sees ----
  // (source-level: the sentence is the only place a user can read a cause — the
  // host's own log lives on the phone and no report reaches it)
  const APP = uiSource();
  check(/function noSessionThere\(tab: Tab, why\?: string\): string \{/.test(APP),
    "noSessionThere takes the host's reason");
  check(/if \(why\) return `\$\{where\} — no session there right now: \$\{why\}`;/.test(APP),
    "and puts it in place of the old guess");
  check(/no session there right now: connect to it in the file picker to open it/.test(APP),
    "the guess survives only for a host that cannot say why");
  check(/async function claimRefusal\(tab: Tab\): Promise<string> \{[\s\S]*?slotStatus\(tab\.id\)[\s\S]*?typeof st\.why === "string" \? st\.why : ""/.test(APP),
    "claimRefusal reads slotStatus().why and answers \"\" on an old host");
  check(/if \(tab\.machine\) tab\.unreachable = noSessionThere\(tab, await claimRefusal\(tab\)\);/.test(APP),
    "claimTab's null base passes that reason to the sentence");
  check(/tab\.unreachable = noSessionThere\(\s*tab,\s*"the session the host started is on this machine, and this machine does not have that folder"\s*\);/.test(APP),
    "and the local-session case says which machine does not have the folder");

  summary("android-slot-target");
}

main().catch((e) => {
  console.error("FAILED:", e && e.stack ? e.stack : e);
  process.exit(1);
});
