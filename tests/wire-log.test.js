// What a failed call to the far side actually said.
//
// The sixth field report had three lines for one outage — `run failed: fetch
// failed`, `session … could not be asked about`, `backend unreachable through the
// live tunnel (closed)` — and not one of them named a port, a syscall or a socket
// code, so "the hop is down", "the forward points at a port nobody serves" and
// "the far side reaped the session" could not be told apart. ui/wire.js is the
// single renderer of that sentence; these checks pin the parts a reader needs and
// the parts a log must not be buried under.
//
// Run: node tests/wire-log.test.js
"use strict";

const { check, summary } = require("./harness.js");
const wire = require("../ui/wire.js");

// the shape node 18's fetch actually rejects with, cause chain and all
function undiciChain() {
  const reset = new Error("read ECONNRESET");
  reset.code = "ECONNRESET";
  reset.errno = -104;
  reset.syscall = "read";
  reset.address = "127.0.0.1";
  reset.port = 44991;
  const socket = new Error("other side closed");
  socket.name = "SocketError";
  socket.code = "UND_ERR_SOCKET";
  socket.cause = reset;
  const top = new TypeError("fetch failed");
  top.cause = socket;
  return top;
}

function main() {
  // ---- 1. the whole chain, not just the outermost sentence ----
  {
    const line = wire.describe(undiciChain());
    check(line.startsWith("fetch failed <- SocketError: other side closed"), `the chain is outermost first (${line})`);
    check(/code=ECONNRESET/.test(line), "the socket code survives");
    check(/errno=-104/.test(line), "…and the errno");
    check(/syscall=read/.test(line), "…and the syscall");
    check(/address=127\.0\.0\.1/.test(line) && /port=44991/.test(line), "…and the address and port a reader locates the call by");
    check(line.length <= 400, "one line stays one line in a log a reader scrolls");
    check(!/TypeError: /.test(line) && !/^Error: /.test(line), "node's own `Error`/`TypeError` names are not printed (they say nothing)");
  }

  // ---- 2. a `fetch failed` with no cause is still a line, not a blank ----
  {
    const bare = wire.describe(new TypeError("fetch failed"));
    check(bare === "fetch failed", `the sentence with nothing under it (${bare})`);
    check(wire.describe(null) === "no error text", "a null is named, never rendered as an empty line");
    check(wire.describe("just a string") === "just a string", "a thrown string passes through clipped");
  }

  // ---- 3. the cycle guard: a cause naming itself terminates ----
  {
    const loop = new Error("loop");
    loop.cause = loop;
    const line = wire.describe(loop);
    check(line === "loop <- …", `a self-referencing cause does not repeat the line (${line})`);
    // a chain longer than the cap is clipped, not walked forever
    let deep = new TypeError("fetch failed");
    let cur = deep;
    for (let i = 0; i < 12; i++) {
      const next = new Error("level " + i);
      cur.cause = next;
      cur = next;
    }
    const long = wire.describe(deep);
    check(/level 2/.test(long) && !/level 3/.test(long), `the depth cap stops at four levels (${long})`);
    check(long.endsWith("…"), "…and says so with an ellipsis");
  }

  // ---- 4. a dual-stack connect fails twice, and both halves are the fact ----
  {
    const agg = new Error("connect failed");
    agg.name = "AggregateError";
    const v6 = new Error("connect ECONNREFUSED ::1:8890");
    v6.code = "ECONNREFUSED";
    v6.address = "::1";
    v6.port = 8890;
    const v4 = new Error("connect ECONNREFUSED 127.0.0.1:8890");
    v4.code = "ECONNREFUSED";
    v4.address = "127.0.0.1";
    v4.port = 8890;
    agg.errors = [v6, v4];
    const line = wire.describe(agg);
    check(/AggregateError: connect failed/.test(line), `the aggregate is named (${line})`);
    check(/also:/.test(line) && /::1/.test(line) && /127\.0\.0\.1/.test(line), "both children travel with it");
  }

  // ---- 5. `where()` is the port and the path, and nothing that balloons ----
  {
    check(wire.where("http://127.0.0.1:44991/api/exec") === "127.0.0.1:44991/api/exec", "host and path");
    const long = wire.where("http://127.0.0.1:36411/api/events?project=" + "x".repeat(400) + "&since=7");
    check(!long.includes("?"), `the query is dropped (${long.slice(0, 40)}…)`);
    check(wire.where("not a url") === "not a url", "a non-URL is clipped, not thrown on");
  }

  // ---- 6. a failed call carries HOW LONG it waited (3 ms and 2000 ms are two machines) ----
  {
    const ip = wire.failed({ what: "POST /api/exec", url: "http://127.0.0.1:44991/api/exec", ms: 3, err: undiciChain() });
    check(ip.startsWith("[wire] POST /api/exec 127.0.0.1:44991/api/exec FAILED after 3 ms: fetch failed <- "), `the call, its address, its wait and its cause (${ip})`);
    const timeout = wire.failed({ what: "POST /api/session/start", url: "http://127.0.0.1:44991/api/session/start", ms: 35000, err: new Error("This operation was aborted") });
    check(/after 35000 ms/.test(timeout), "this build's own timeout is readable as one");
  }

  // ---- 7. success is not logged unless it is worth it ----
  {
    check(!wire.isSlow(12) && wire.isSlow(1000) && wire.isSlow(2500), "only a slow answer crosses the line (1 s)");
    const slow = wire.answered({ what: "GET /api/state", url: "http://127.0.0.1:44991/api/state", ms: 1500, status: 200 });
    check(slow === "[wire] GET /api/state 127.0.0.1:44991/api/state answered 200 in 1500 ms", `a slow success names its wait (${slow})`);
    const verdict = wire.answered({ what: "POST /api/session/heartbeat", url: "http://127.0.0.1:44991/api/session/heartbeat", ms: 4, status: 404, note: "the supervisor holds nothing of a7e3fd7c4231" });
    check(/answered 404/.test(verdict) && /holds nothing of a7e3fd7c4231/.test(verdict), `a verdict carries the far side's own words (${verdict})`);
  }

  // ---- 8. it never decides anything: no classification, only text ----
  {
    const src = require("fs").readFileSync(require("path").join(__dirname, "..", "ui", "src", "host", "wire.ts"), "utf8");
    check(!/fetch\(/.test(src), "wire.ts makes no call of its own (it is a renderer)");
    check(!/process\.exit|throw /.test(src), "…and never throws at a caller reporting a failure");
  }

  summary("wire-log");
}

try {
  main();
} catch (e) {
  console.error(e);
  process.exit(1);
}
