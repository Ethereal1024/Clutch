// The host's own HTTP budgets are statements about the SESSION, and a timer can
// only spend them while this process is scheduled. On the device (0.2.12) the
// system froze the app for 5m 49s with the answer to `GET /api/log` already in
// the tunnel's buffer; on resume the expired 60s timer fired before the readable
// event did, the buffered answer was thrown away, and the turn was reported as
// `run failed: GET http://127.0.0.1:33643/api/log: no answer within 60000ms` —
// over a session that had answered.
//
// So the contract these checks pin, against a real socket:
//   * a silence a loop-watch span covers does NOT fail the request: the budget is
//     re-armed, the answer still arrives, and one sentence says why;
//   * the lease's POST is the same story (`the run claim gets its budget again`),
//     because a frozen heartbeat did not lose the slot either;
//   * a silence nothing covers keeps the original sentence WORD FOR WORD — a
//     session that really went quiet is still a session that went quiet;
//   * no watcher at all (`loop: null`) is that same verdict, not a crash.
//
// Run: node tests/host-deadline-suspension-test.js
"use strict";

const http = require("http");
const { check, summary } = require("./harness.js");
const { createSessionRun } = require("../ui/run-session.js");

const DECLS = {
  declarations: [],
  available: {},
  config: {},
  backends: [],
  facts: {},
  host: {
    ui: {
      group: null,
      chip: "name",
      summary: "",
      preview: "args",
      header: "",
      form: "block",
      body: "text",
      collapse: "never",
      highlight: "",
      chrome: "",
    },
    access: { read: { arg: "path" }, write: { arg: "path" }, command: { arg: "command" } },
    gates: { project: "project", skills: "skills" },
  },
  project: true,
  mode: "work",
};

const SESSION = {
  mode: "work",
  shell: "posix-sh",
  components: "",
  contextWindowBytes: 500_000,
  memory: null,
};

// A watcher whose record holds one span, the shape loop-watch keeps on a device:
// the process was not running from just after the last beat until
// `endedAfterMs` later. Asking about a stamp after the end of the span is 0,
// which is what makes a SECOND expiry charge the session instead of re-arming
// forever.
function frozeFor(endedAfterMs) {
  const started = Date.now();
  const ended = started + endedAfterMs;
  return {
    suspendedSince(stamp) {
      const from = typeof stamp === "number" && isFinite(stamp) ? stamp : -Infinity;
      return Math.max(0, ended - Math.max(from, started));
    },
  };
}
const sawNothing = { suspendedSince: () => 0 };

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// One fake session, faked only at the socket: whatever the loop asks for is the
// answer the real endpoints give for an empty project. `hold(key)` parks that
// answer until `release()` — the freeze, made small enough to test: the request
// is out, its answer exists, and nobody is running to read it.
function fakeSession() {
  const requests = [];
  const parked = [];
  const held = new Set();
  const leaseCalls = [];

  const send = (res, status, body) => {
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };

  const routes = {
    "GET /api/declarations": (res) => send(res, 200, DECLS),
    "GET /api/session": (res) => send(res, 200, SESSION),
    "GET /api/log": (res) => send(res, 200, { items: [], windowBytes: 0, cprStart: 0, lastCompaction: null }),
    "POST /api/run/state": (res, body) => {
      const claim = body || {};
      leaseCalls.push(claim);
      send(
        res,
        200,
        claim.busy ? { busy: true, project: claim.project || null, lease_ms: claim.ttl_ms || 120000 } : { busy: false, released: true }
      );
    },
  };

  const server = http.createServer((req, res) => {
    res.on("error", () => {});
    const chunks = [];
    req.on("error", () => {});
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      let body;
      try {
        body = text ? JSON.parse(text) : undefined;
      } catch (e) {
        body = text;
      }
      const key = `${req.method} ${req.url}`;
      requests.push({ method: req.method, url: req.url, body });
      const route = routes[key];
      if (!route) {
        send(res, 404, { error: `no such endpoint: ${key}` });
        return;
      }
      if (held.has(key)) {
        parked.push(() => route(res, body));
        return;
      }
      route(res, body);
    });
  });

  return new Promise((ready) => {
    server.listen(0, "127.0.0.1", () =>
      ready({
        base: `http://127.0.0.1:${server.address().port}`,
        requests,
        leaseCalls,
        hold(key) {
          held.add(key);
        },
        release() {
          held.clear();
          for (const answer of parked.splice(0)) answer();
        },
        parked: () => parked.length,
        close: () =>
          new Promise((done) => {
            if (server.closeAllConnections) server.closeAllConnections();
            server.close(() => done());
          }),
      })
    );
  });
}

const NOT_THE_SESSION = /^the engine was not running for \d+\.\ds of the last \d+\.\ds: the request's silence was not the session's, waiting again$/;
const CLAIM_BUDGET = /^the engine was not running for \d+\.\ds of the last \d+\.\ds: the run claim gets its budget again$/;

async function main() {
  // ---- 1. construction, frozen: the deadline is re-armed, the session builds ----
  {
    const fake = await fakeSession();
    try {
      fake.hold("GET /api/session");
      const notes = [];
      const building = createSessionRun({
        base: fake.base,
        fetchTimeoutMs: 120,
        loop: frozeFor(5000),
        warn: (line) => notes.push(line),
      });
      await sleep(180); // past the budget: the timer has expired with the answer unread
      fake.release(); // the bytes were there all along
      const session = await building;
      check(typeof session.drive === "function", "a session asked for while the app was frozen still builds (no `no answer within` over an answer that arrived)");
      check(notes.length >= 1, "the re-armed budget is said out loud, not silently forgiven");
      check(notes.length >= 1 && notes.every((n) => NOT_THE_SESSION.test(n)), "…in one sentence, with both spans, and without blaming the session");
    } finally {
      await fake.close();
    }
  }

  // ---- 2. the same silence, nobody watching: the original sentence, word for word ----
  {
    const fake = await fakeSession();
    let err = null;
    try {
      fake.hold("GET /api/session");
      try {
        await createSessionRun({ base: fake.base, fetchTimeoutMs: 120, loop: null });
      } catch (e) {
        err = e;
      }
      fake.release();
      check(err !== null, "a session that never answers is still an error, not a hang");
      check(
        err && err.message === `GET ${fake.base}/api/session: no answer within 120ms`,
        "with no watcher to ask, the budget is spent exactly as it always was"
      );
    } finally {
      await fake.close();
    }
  }

  // ---- 3. a watcher that saw nothing cannot launder a real silence ----
  {
    const fake = await fakeSession();
    const notes = [];
    let err = null;
    try {
      fake.hold("GET /api/session");
      try {
        await createSessionRun({ base: fake.base, fetchTimeoutMs: 120, loop: sawNothing, warn: (l) => notes.push(l) });
      } catch (e) {
        err = e;
      }
      fake.release();
      check(err && /no answer within 120ms/.test(err.message), "a span that does not cover this window changes nothing");
      // The failed request is logged now (that is the granularity this version
      // adds), but nothing in it may claim the budget was the platform's.
      check(
        notes.filter((l) => /the engine was not running|re-arm/.test(l)).length === 0,
        "…and nothing is claimed about a budget the session really spent"
      );
    } finally {
      await fake.close();
    }
  }

  // ---- 4. the run claim: a frozen heartbeat did not lose the slot ----
  {
    const fake = await fakeSession();
    try {
      fake.hold("POST /api/run/state");
      const notes = [];
      const session = await createSessionRun({
        base: fake.base,
        leaseTimeoutMs: 120,
        loop: frozeFor(5000),
        warn: (line) => notes.push(line),
      });
      const driving = session.drive(); // claims the slot, then finds an empty log
      await sleep(180);
      fake.release();
      await driving;
      check(
        fake.leaseCalls.length === 2 && fake.leaseCalls[0].busy === true && fake.leaseCalls[1].busy === false,
        "the turn claims and releases the slot across the freeze (the claim was delayed, not lost)"
      );
      check(notes.some((n) => CLAIM_BUDGET.test(n)), "and the re-armed claim says so, in the claim's own words");
      check(!notes.some((n) => /run state not reported/.test(n)), "a freeze is not reported as the session failing to answer");
    } finally {
      await fake.close();
    }
  }

  summary("host-deadline-suspension");
}

main().then(
  () => {},
  (e) => {
    console.log("FAIL: " + ((e && e.stack) || e));
    process.exit(1);
  }
);
