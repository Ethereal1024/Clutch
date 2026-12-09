// The read budget is a statement about the PROVIDER, and the phone bug was that
// it was being spent while nobody was listening: the system froze the app for
// twelve minutes, the 240s chunk-gap timer expired on resume a millisecond before
// the bytes it was holding became readable, and the turn died saying "Read timed
// out: the API sent no data for a long stretch (provider stall or a buffering
// relay)." — the provider had answered; the process had not been running.
//
// So the contract these checks pin, over a real socket:
//   * a silence a loop-watch span covers does NOT kill the response — the budget
//     is re-armed, a note says why, and the rest of the answer still arrives;
//   * a silence nothing covers keeps the original sentence WORD FOR WORD, because
//     a real provider stall is still a real provider stall and the log's wording
//     is what a report is read against.
//
// Run: node tests/llm-loop-suspension-test.js
"use strict";

const http = require("http");
const { check, summary } = require("./harness.js");
const { createLlmClient } = require("../ui/llm-client.js");

const MSGS = [{ role: "user", content: "do it" }];
const TIMED_OUT = "Read timed out: the API sent no data for a long stretch (provider stall or a buffering relay).";

const head = (res) => res.writeHead(200, { "Content-Type": "text/event-stream" });
const chunk = (res, obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
const end = (res) => res.end("data: [DONE]\n\n");
const say = (text) => ({ choices: [{ delta: { content: text }, finish_reason: null }] });
const stop = () => ({ choices: [{ delta: {}, finish_reason: "stop" }] });

// A provider that answers at once, then goes quiet for `stallMs`, then finishes
// the answer. That quarter second of silence is the freeze, made small enough to
// test: the client's read budget is set below it, so the timer fires while the
// bytes are still on their way.
function stalled({ first = "the answer ", rest = "arrives late", stallMs = 700 } = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    req.resume();
    requests.push(req.url);
    res.on("error", () => {});
    res.socket && res.socket.on("error", () => {});
    head(res);
    chunk(res, say(first));
    const timer = setTimeout(() => {
      if (res.destroyed) return;
      try {
        chunk(res, say(rest));
        chunk(res, stop());
        end(res);
      } catch (e) {
        /* the socket is gone: the control case below */
      }
    }, stallMs);
    timer.unref();
    res.on("close", () => clearTimeout(timer));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () =>
      resolve({
        requests,
        base: `http://127.0.0.1:${server.address().port}`,
        close: () =>
          new Promise((done) => {
            if (server.closeAllConnections) server.closeAllConnections();
            server.close(() => done());
          }),
      })
    );
  });
}

async function collect(client) {
  const events = [];
  for await (const ev of client.stream({ messages: MSGS })) events.push(ev);
  return events;
}

// A watcher whose record has a span with both ends, the shape loop-watch keeps on
// a device: the process was not running from just after the last byte until
// `endedAfterMs`, and has been running since. Asking about a stamp after the end
// is therefore 0 — which is what makes the SECOND expiry (were the socket to stay
// silent) charge the provider again instead of re-arming forever.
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

async function main() {
  // ---- 1. the silence was the platform's: the budget is re-armed, not spent ----
  {
    // the answer's second half lands after ONE re-arm, not two: this is the shape
    // a real freeze has (the app comes back and the bytes are already there)
    const peer = await stalled({ stallMs: 300 });
    const notes = [];
    try {
      const client = createLlmClient({
        baseUrl: peer.base,
        model: "m",
        apiKey: "k",
        readTimeoutMs: 200,
        stallMs: 1,
        probe: null, // the watchdog's liveness question is not what this file tests
        loop: frozeFor(150), // a freeze that ended before the budget could expire twice
        note: (line) => notes.push(line),
      });
      const events = await collect(client);
      const finish = events[events.length - 1];
      check(!events.some((e) => e.type === "retry"), "the turn is not redialled: nothing failed, the engine was not running");
      check(
        events.filter((e) => e.type === "text").map((e) => e.delta).join("") === "the answer arrives late",
        "the answer the socket was holding arrives WHOLE (the response was never destroyed)"
      );
      check(
        finish && finish.type === "finish" && finish.content === "the answer arrives late",
        "the finish carries both halves: the chunk read before the freeze and the one waiting behind it"
      );
      check(peer.requests.length === 1, "one request served the whole turn (no second attempt on the wire)");
      check(notes.length === 1, "exactly one note was written for the re-armed budget");
      check(
        notes.length === 1 &&
          /^the engine was not running for \d+\.\ds of the last \d+\.\ds: the read budget was not the provider's to spend, listening again$/.test(
            notes[0]
          ),
        "…and it says what happened, with both spans, in one sentence a reader can act on"
      );
    } finally {
      await peer.close();
    }
  }

  // ---- 2. the silence was nobody's but the provider's: the original sentence ----
  {
    const peer = await stalled();
    let err = null;
    try {
      const client = createLlmClient({
        baseUrl: peer.base,
        model: "m",
        apiKey: "k",
        readTimeoutMs: 200,
        stallMs: 1,
        probe: null,
        midStreamRetry: false, // a partly delivered attempt the caller cannot re-run
        loop: sawNothing,
      });
      await collect(client);
    } catch (e) {
      err = e;
    } finally {
      await peer.close();
    }
    check(err && err.message === TIMED_OUT, "a watcher that saw nothing cannot launder a real stall: the sentence is unchanged");
  }

  // ---- 3. no watcher at all is the same verdict, not a crash ----
  {
    const peer = await stalled();
    let err = null;
    try {
      const client = createLlmClient({
        baseUrl: peer.base,
        model: "m",
        apiKey: "k",
        readTimeoutMs: 150,
        stallMs: 1,
        probe: null,
        midStreamRetry: false,
        loop: null, // a caller with no loop of its own (a harness, a one-shot script)
      });
      await collect(client);
    } catch (e) {
      err = e;
    } finally {
      await peer.close();
    }
    check(err && err.message === TIMED_OUT, "with no watcher to ask, the read budget is spent exactly as it always was");
  }

  summary("llm-loop-suspension");
}

main().then(
  () => {},
  (e) => {
    console.log("FAIL: " + ((e && e.stack) || e));
    process.exit(1);
  }
);
