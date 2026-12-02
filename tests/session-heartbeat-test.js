"use strict";

// What this pins: the beat, and the ONE verdict the client is allowed to deliver.
//
// The session's life belongs to the supervisor — agent/procmgr/supervise.py reaps
// a session STALE_S after its LAST beat — and the supervisor is the only thing
// that can answer whether it still holds one: POST /session/beat answers 200 for
// "I hold it" and 404 for "I hold nothing of that id". Everything else (a timeout,
// a refused connection, a 5xx from something in between) is the ABSENCE of an
// answer, and an absent answer is a fact about this client's wire, never about the
// session.
//
// This client used to fold the two together: the first failed beat went straight
// to onFail(), which released the session — i.e. it killed a session whose task
// was still running and re-claimed an empty one, so the window's run vanished and
// the new session's status frame honestly said idle. Then it grew a local copy of
// the host's reap window (300s), called silence inside it a blip and silence past
// it a death: a second clock for a window that belongs to the other machine, and a
// verdict of "gone" computed from a number this side had no business keeping — on
// a wire whose usual failure (a hop that went down) never reaches the supervisor
// at all, so "I have been silent for 300s" is not evidence about anyone's session.
//
// Now there is one verdict and no clock. 404 reports `state: "gone"`, and the claim
// re-asks before it replaces anything (ui/host-core.ts claimOnFail); silence is
// retried on a short cadence forever and reported never, so the run behind it keeps
// going. What this side still owes the far contract is a cadence well inside
// STALE_S — and that is checked against the python constant, not against a copy of
// it.
//
// The runner drives the REAL startSupervisorHeartbeat against a fake fetch and a
// fake clock, so a silent edit that reports a hiccup — or that stops retrying one —
// fails here.
//
// Run: node tests/session-heartbeat-test.js

const fs = require("fs");
const path = require("path");
const { check, summary } = require("./harness.js");

const ROOT = path.join(__dirname, "..");
const SRC = fs.readFileSync(path.join(ROOT, "ui", "supervisor-client.js"), "utf8");
const PY = fs.readFileSync(path.join(ROOT, "agent", "procmgr", "supervise.py"), "utf8");

// ---- the wire contract with the supervisor (agent/procmgr/supervise.py) ----
const num = (re, text, what) => {
  const m = re.exec(text);
  check(!!m, `the ${what} is declared where the other side can be read against it`);
  return m ? Number(m[1]) : NaN;
};
const staleS = num(/^STALE_S = ([\d.]+)/m, PY, "supervisor stale window (STALE_S)");
const beatMs = num(/const HEARTBEAT_INTERVAL_MS = (\d+);/, SRC, "client beat interval");
const retryMs = num(/const HEARTBEAT_RETRY_MS = (\d+);/, SRC, "client retry cadence");
const timeoutMs = num(/const HEALTH_REQUEST_TIMEOUT_MS = (\d+);/, SRC, "request timeout");

check(!/HEARTBEAT_STALE_MS/.test(SRC),
  "the client keeps no copy of the host's reap window: 'gone' is the supervisor's answer, " +
  "never a silence this side timed");
check(beatMs / 1000 < staleS,
  `a beat lands inside the stale window (${beatMs}ms vs ${staleS}s)`);
check(retryMs / 1000 < staleS - timeoutMs / 1000,
  "a retry can still get a beat in before the far side reaps (even after a 2s timeout)");
check(/const SESSION_START_TIMEOUT_MS = [\d_]+;/.test(SRC), "sanity: the module loaded");

// ---- the ladder: every "the wire is dead" claim is made from the outside in --
// Being told "the connection is lost" is a claim about the WIRE, and three
// independent timers decide when to make it, in three different files:
//
//   ssh keepalive   tunnel-connect.js  15s x 3  -> the far end of the tunnel is gone
//   SSE stale       ui/src/renderer/sse-stream.ts  45s    -> this window's event stream is dead
//   supervisor reaps                      300s  -> the host takes the session down
//
// They must be stair-stepped, not stacked: an inner timer that outlived the
// outer one would let a window keep painting a live frame off a socket that is
// already known to be dead, and the operator gets the original complaint back —
// a task that "went idle by itself". The tunnel is also the shortest deliberately
// (see the comment at the keepalive above) so a hop that dies is a CLAIM to
// re-bind, well inside the session's life on the host.
const TUN = fs.readFileSync(path.join(ROOT, "ui", "tunnel-connect.js"), "utf8");
const SSE = fs.readFileSync(path.join(ROOT, "ui", "src", "renderer", "sse-stream.ts"), "utf8");
const SRV = fs.readFileSync(path.join(ROOT, "agent", "server.py"), "utf8");

const kaMs = num(/keepaliveInterval: (\d+),/, TUN, "ssh keepalive interval");
const kaCount = num(/keepaliveCountMax: (\d+),/, TUN, "ssh keepalive miss budget");
const sseBeatMs = num(/const SSE_KEEPALIVE_MS = (\d+);/, SSE, "server keepalive cadence");
// SSE_STALE_MS is WRITTEN as a multiple of the keepalive: read the multiplier, so
// a bare relabelling cannot silently decouple the two.
const sseStaleMul = num(/const SSE_STALE_MS = SSE_KEEPALIVE_MS \* (\d+);/, SSE,
  "the multiple of missed keepalives that counts as dead");
const sseStaleMs = sseBeatMs * sseStaleMul;
const srvBeatS = num(/^SSE_KEEPALIVE_SEC = ([\d.]+)$/m, SRV, "host's own keepalive cadence");

const hostWindowMs = staleS * 1000;
const tunnelDeadMs = kaMs * kaCount;
check(Number.isFinite(tunnelDeadMs) && tunnelDeadMs > 0,
  "the tunnel declares its far end dead on a real budget");
check(tunnelDeadMs <= sseStaleMs,
  `a dead tunnel is called out no later than the stream that rides it ` +
  `(ssh ${tunnelDeadMs}ms <= SSE stale ${sseStaleMs}ms)`);
check(sseStaleMs <= hostWindowMs,
  `the stream goes stale well inside the window the host still holds the session ` +
  `(${sseStaleMs}ms <= ${hostWindowMs}ms)`);
check(tunnelDeadMs < hostWindowMs,
  `a hop that dies is a claim to re-bind, not a session to replace ` +
  `(${tunnelDeadMs}ms < ${hostWindowMs}ms)`);
check(sseBeatMs / 1000 === srvBeatS,
  `the keepalive the window watches is the one the host sends ` +
  `(SSE_KEEPALIVE_MS ${sseBeatMs} vs SSE_KEEPALIVE_SEC ${srvBeatS})`);
check(sseStaleMul > 1,
  `one missed keepalive is a hiccup, not death (x${sseStaleMul})`);

// ---- the loop itself, on a fake clock and a fake network ----
const realNow = Date.now;
let clock = 1_000_000; // far from 0 so a zeroed timestamp cannot pass by accident
Date.now = () => clock;

let timers = []; // { at, fn }
let seq = 0;
global.setTimeout = (fn, ms) => {
  const t = { id: ++seq, at: clock + (ms || 0), fn };
  timers.push(t);
  return t.id;
};
global.clearTimeout = (id) => {
  timers = timers.filter((t) => t.id !== id);
};

async function drain() {
  for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r)); // let the awaited beat settle
}

async function advance(ms) {
  const target = clock + ms;
  for (;;) {
    const due = timers.filter((t) => t.at <= target).sort((a, b) => a.at - b.at)[0];
    if (!due) break;
    timers = timers.filter((t) => t !== due);
    clock = due.at;
    due.fn();
    await drain();
  }
  clock = target;
}

// The supervisor's own answer: a status, or null for a wire that carries nothing.
let answer = 200;
let beats = 0;
global.fetch = async () => {
  beats++;
  if (answer === null) throw new Error("Failed to fetch");
  return { ok: answer >= 200 && answer < 300, status: answer };
};
global.AbortController = class {
  constructor() {
    this.signal = {};
  }
  abort() {}
};

const { startSupervisorHeartbeat } = require(path.join(ROOT, "ui", "supervisor-client.js"));

(async () => {
  const reported = [];
  const logs = [];
  const hb = startSupervisorHeartbeat(
    "http://127.0.0.1:8891",
    "s1",
    (v) => reported.push(v),
    { log: (m) => logs.push(m) }
  );

  // ---- 1) a beat nobody answered is doubt, not a dead session ----
  answer = null;
  await advance(beatMs);
  check(beats === 1, "the beat was attempted");
  check(reported.length === 0,
    "a beat the wire swallowed does NOT release the session (the run was killed here)");
  check(timers.length === 1 && timers[0].at - clock <= retryMs,
    "a retry is armed on the short cadence instead");
  check(logs.filter((m) => /could not be asked about/.test(m)).length === 1,
    "and the doubt is said once, in the log");

  // ---- 2) the wire comes back: the retry landed inside the far side's window ----
  answer = 200;
  await advance(retryMs);
  check(beats === 2, "the retry beat reached the supervisor");
  check(reported.length === 0, "contact re-established: nothing was released, the run goes on");
  check(timers.length === 1 && timers[0].at - clock === beatMs,
    "and the ordinary beat cadence is back");
  check(logs.filter((m) => /answered again after \d+ ms/.test(m)).length === 1,
    "the recovery is said once — it is what lets a field log be read as a blip");
  const answeredAgain = logs.filter((m) => /answered again after \d+ ms/.test(m))[0] || "";
  check(Number((answeredAgain.match(/after (\d+) ms/) || [])[1]) < hostWindowMs,
    `…and the silence it measured is inside the window the host honours (${answeredAgain})`);

  // ---- 3) the supervisor does not hold it any more: the ONE report ----
  answer = 404;
  await advance(beatMs);
  check(reported.length === 1, "404 is reported: the supervisor looked and holds nothing");
  check(reported[0] && reported[0].state === "gone",
    "…as state 'gone', the only verdict a beat may deliver");
  check(/no longer holds/.test((reported[0] && reported[0].why) || ""),
    "…with the why the claim puts in its log line");
  const beatsAtVerdict = beats;
  await advance(beatMs * 10);
  check(beats === beatsAtVerdict && reported.length === 1,
    "and the loop stops: nothing keeps asking about a session that is gone");

  // ---- 4) an ANSWERED failure is still not an answer about the session ----
  // A proxy in front of the supervisor (a hop's own service, a 502, a 500) talks
  // all day without ever having seen the session. Only 404 means "I looked".
  answer = 503;
  const refused = [];
  const logs2 = [];
  const hb3 = startSupervisorHeartbeat(
    "http://127.0.0.1:8891",
    "s3",
    (v) => refused.push(v),
    { log: (m) => logs2.push(m) }
  );
  const beatsBeforeRefusal = beats;
  await advance(beatMs + retryMs * 50);
  check(beats - beatsBeforeRefusal >= 40, "a supervisor that keeps refusing is asked again and again");
  check(refused.length === 0, "…and never reports: a 5xx is the wire talking, not the session");
  check(timers.length === 1, "…with exactly one retry armed, not a ladder of them");
  hb3.stop();

  // ---- 5) stop() disarms the loop (window closed / backend released) ----
  answer = 200;
  let more = 0;
  const hb2 = startSupervisorHeartbeat("http://127.0.0.1:8891", "s2", () => more++);
  hb2.stop();
  const beatsBefore = beats;
  await advance(120_000);
  check(beats === beatsBefore && more === 0, "a stopped heartbeat never beats again");

  // ---- 6) EVERY claim names the window that made it, local or tunnelled ----
  // The claim is (host, pid, start tick): host is the machine the window runs
  // on, and that identity is the ONLY thing that can say later whether the window
  // is still there — a heartbeat cannot, because a frozen window sends none. So
  // the claim travels with every session start, and this client is the one place
  // that attaches it (ui/supervisor-client.js). The reported 5-minute "open
  // read-only" after a crash is exactly the case a claim that named nothing
  // leaves behind: "unclaimed" is a state nothing may end.
  const os = require("os");
  const procstat = require(path.join(ROOT, "ui", "procstat.js"));
  const { supervisorSessionStart } = require(path.join(ROOT, "ui", "supervisor-client.js"));
  const sent = [];
  global.fetch = async (url, opts) => {
    const body = opts && opts.body ? JSON.parse(opts.body) : null;
    sent.push({ url, body });
    return { ok: true, status: 200, json: async () => ({ session_id: "s9", port: 31009 }) };
  };

  const tick = procstat.starttime(process.pid);
  await supervisorSessionStart("http://127.0.0.1:8890");
  const local = sent.at(-1).body;
  check(local.claim_pid === process.pid,
    "a claim names THIS host process, never the renderer behind the window");
  check(local.claim_host === os.hostname(),
    "and the machine it lives on — the only kernel that can ever check it");
  check(("claim_start" in local) === !!tick && (!tick || local.claim_start === tick),
    "with its start tick where the host has one, so a recycled pid cannot answer for it");

  await supervisorSessionStart("http://127.0.0.1:8891");
  const remote = sent.at(-1).body;
  check(remote.claim_host === os.hostname() && remote.claim_pid === process.pid,
    "a tunnelled claim names the same window: the far side records it and asks this machine later, " +
    "instead of guessing until its 300 s timer runs out");
  // The start body carries the claim and nothing about a model. A run's model
  // calls happen in THIS process (ui/llm-client), so there is no base URL or
  // model name for the far side to be handed — and none for it to go stale on.
  check(!("base_url" in remote) && !("model" in remote) &&
        !("reasoning_effort" in remote) && !("api_protocol" in remote),
    "and nothing about a model rides along: the far side is never pointed at an endpoint");

  // A caller that tries to name somebody else's process is ignored: the client
  // is the only authority for what its own claim is.
  await supervisorSessionStart("http://127.0.0.1:8890", { claim_pid: 4242 });
  check(sent.at(-1).body.claim_pid === process.pid,
    "a caller cannot name somebody else's process as the claim: the client is the authority for what it is");

  // ---- 7) a stop the supervisor ANSWERS with "no such session" IS the release --
  // The registered sessions belong to the supervisor PROCESS. A hop that
  // re-bootstraps the far side therefore hands the slot's session id to a
  // supervisor that has never heard of it, and the one honest answer left is
  // 404 "unknown". Read as a refusal to release, that answer parked the claim
  // forever: every later claim re-asked, got the same 404, parked again and
  // returned nothing — the reported fix-train tab sitting at "no session there
  // right now" while nothing was running on that machine.
  const { supervisorSessionStop } = require(path.join(ROOT, "ui", "supervisor-client.js"));
  let status = null; // the status the fake supervisor replies with; null = unreachable
  global.fetch = async () => {
    if (status === null) throw new Error("Failed to fetch");
    return { ok: status >= 200 && status < 300, status };
  };
  const stopAsking = async (s) => {
    status = s;
    return supervisorSessionStop("http://127.0.0.1:8891", "s1");
  };
  check((await stopAsking(404)).ok === true,
    "a stop answered 404 ('no such session') is the release, not a failure: the supervisor proved it holds nothing");
  check((await stopAsking(500)).ok === false,
    "a supervisor that refused the stop (500) did NOT release: the claim stays kept");
  check((await stopAsking(null)).ok === false,
    "an unreachable supervisor is doubt, never a release: its session may still be running");
  check((await supervisorSessionStop("http://127.0.0.1:8891", "")).ok === true,
    "a claim that names no session had nothing to release");

  Date.now = realNow;
  summary("session-heartbeat");
})();
