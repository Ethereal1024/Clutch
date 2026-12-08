// The one fact a timer cannot report about itself: whether the process was
// RUNNING while the clock moved. Everything here runs on a fake clock and fake
// timers — the behaviour under test is arithmetic over two timestamps, and asking
// a real machine to freeze for twelve minutes is not a test.
//
// What is pinned, and why each one matters to a reader of the log:
//   * a beat that arrives on time is nothing (a watcher that cries "suspended" at
//     every GC pause teaches the reader to ignore the line);
//   * a beat that arrives late IS a span, kept with both ends, so the note can say
//     "11m 46s" and "from → to" instead of leaving a hole to be guessed at;
//   * `suspendedSince(t)` charges only the OVERLAP with the window the caller
//     names, because the caller is asking "how much of MY silence was yours?" —
//     the model client's read budget is exactly that question;
//   * the span is recorded BEFORE the listeners run, so a listener that asks
//     `suspendedSince` about the gap it is being told about sees it;
//   * `suspensionHeld` — the one question every deadline in the host asks on
//     expiry ("was this silence mine?") — charges only a silence a span covers
//     all but the slack, and answers 0 for a caller with no watcher at all;
//   * `stop()` really stops (a test process must be able to end), and the record
//     is capped so an app frozen all day does not grow an audit trail.
// Run: node tests/loop-watch.test.js
"use strict";

const { check, summary } = require("./harness.js");
const {
  createLoopWatch,
  shared,
  describe,
  suspensionHeld,
  SUSPENSION_SLACK_MS,
} = require("../ui/loop-watch.js");

// a clock the test moves, and timers that only fire when it does
function rig({ everyMs = 1000, thresholdMs = 2000, keep = 16, start = true } = {}) {
  let t = 0;
  const timers = [];
  let nextId = 1;
  const watch = createLoopWatch({
    everyMs,
    thresholdMs,
    keep,
    now: () => t,
    setTimer: (fn, ms) => {
      const handle = { id: nextId++, fn, ms, live: true };
      timers.push(handle);
      return handle;
    },
    clearTimer: (handle) => {
      if (handle) handle.live = false;
    },
  });
  if (start) watch.start();
  return {
    watch,
    now: () => t,
    // move the clock WITHOUT a beat: what a frozen process does
    advance: (ms) => {
      t += ms;
    },
    // move the clock and let the interval fire once, at the new time
    fire: (ms) => {
      t += ms;
      for (const handle of timers.slice()) if (handle.live) handle.fn();
    },
    live: () => timers.filter((h) => h.live).length,
  };
}

async function main() {
  // ---- 1. the sentence a span is written into ----
  {
    check(describe(706300) === "11m 46s", "a 706.3s span reads '11m 46s' (the measured freeze, in the words the log uses)");
    check(describe(1500) === "1.5s", "a short span keeps a tenth of a second: '1.5s'");
    check(describe(0) === "0.0s" && describe(-5) === "0.0s", "zero and nonsense are 0.0s, never a negative that reads as a bug");
    check(describe(60000) === "1m 0s", "a whole minute is '1m 0s', not a bare '60.0s'");
  }

  // ---- 2. on time is not news ----
  {
    const r = rig();
    for (let i = 0; i < 5; i++) r.fire(1000);
    check(r.watch.spans().length === 0, "five beats a second apart: no span (a busy loop is not a suspension)");
    check(r.watch.state().recorded === 0, "…and the recorded count agrees");
    r.watch.stop();
  }

  // ---- 3. a pause under the threshold is still not news ----
  {
    const r = rig();
    r.fire(1000);
    r.fire(2500); // the beat lands at 3500: 1500ms late, a GC pause / a slow flush
    check(r.watch.spans().length === 0, "a beat 1.5s late stays below the 2s threshold: no span");
  }

  // ---- 4. a late beat is a span with both ends ----
  {
    const r = rig();
    r.fire(1000);
    r.fire(1000);
    r.fire(10000); // the clock jumps to 12000: the process was not running for 9s
    const spans = r.watch.spans();
    check(spans.length === 1, "a beat 10s late is exactly one span");
    check(
      spans[0].from === 3000 && spans[0].to === 12000 && spans[0].ms === 9000,
      "the span runs from the missed beat (3000) to the beat that arrived (12000), and says 9000ms"
    );
    check(r.watch.state().recorded === 1 && r.watch.state().last === 12000, "the state counts the span and remembers the newest beat");
    // and it does not double count: the next on-time beat adds nothing
    r.fire(1000);
    check(r.watch.spans().length === 1, "the beat after a span is on time again: no second span for the same pause");
  }

  // ---- 5. suspendedSince charges only the overlap ----
  {
    const r = rig();
    r.fire(1000);
    r.fire(1000);
    r.fire(10000); // span 3000..12000 (9000ms)
    check(r.watch.suspendedSince(2000) === 9000, "a window that opens before the span is charged the whole 9000ms");
    check(r.watch.suspendedSince(3000) === 9000, "a window that opens exactly at the span's start is charged the whole span");
    check(r.watch.suspendedSince(5000) === 7000, "a window that opens inside the span is charged only its half: 7000ms");
    check(r.watch.suspendedSince(12000) === 0, "a window that opens at the span's end was not frozen at all: 0");
    check(r.watch.suspendedSince(13000) === 0, "and a window entirely after it is 0");
    check(r.watch.suspendedSince() === 9000, "no stamp means 'since the beginning', which is every span on record");
    check(r.watch.suspendedSince(NaN) === 9000, "a nonsense stamp cannot silently excuse a provider (it reads as 'since the beginning')");
  }

  // ---- 6. a listener is told, and can already ask about the gap ----
  {
    const r = rig();
    const seen = [];
    const off = r.watch.onGap((span) => {
      seen.push({ span, held: r.watch.suspendedSince(span.from - 1) });
    });
    r.fire(1000);
    r.fire(90000); // the clock jumps to 91000: 89s frozen
    check(seen.length === 1 && seen[0].span.ms === 89000, "onGap fires once, with the span");
    check(
      seen[0].held === 89000,
      "inside the listener the span is already on record — the note and the verdict cannot disagree"
    );

    off();
    r.fire(1000);
    r.fire(200000); // and then a 199s one
    check(seen.length === 1, "unsubscribed: later spans reach nobody (a shell that tore down must not be called)");
    check(r.watch.spans().length === 2, "…but they are still recorded for anyone who asks afterwards");
  }

  // ---- 7. the record is capped, the newest kept ----
  {
    const r = rig({ keep: 4 });
    r.fire(1000);
    for (let i = 0; i < 10; i++) r.fire(60000);
    const spans = r.watch.spans();
    check(spans.length === 4, "only the newest spans are kept (keep=4): an app frozen all day has no audit trail to read");
    check(r.watch.state().recorded === 10, "…while the recorded count still says how many there were");
    check(spans[spans.length - 1].to === r.now(), "the newest span is the last pause the clock saw");
  }

  // ---- 8. start/stop, once ----
  {
    const r = rig({ start: false });
    r.watch.start();
    r.watch.start();
    check(r.live() === 1, "start twice is one timer (the host calls this from several places)");
    check(r.watch.state().running === true, "…and the state says it is running");
    r.watch.stop();
    r.watch.stop();
    check(r.live() === 0, "stop twice is off, not an error");
    const before = r.watch.spans().length;
    r.fire(120000);
    check(r.watch.spans().length === before, "a stopped watch has no timer, so a jumped clock records nothing");
    check(r.watch.state().running === false, "…and the state says so");
  }

  // ---- 9. the one question every deadline in the host asks ----
  //
  // Four callers now expire a budget and then ask "was this silence mine?": the
  // model client's read and connect budgets, the session's own HTTP budgets, and
  // the run claim's. They ask in one place so they cannot drift apart.
  {
    const r = rig({ start: false });
    r.advance(1000);
    r.watch.beat(); // on time: nothing
    r.advance(4000);
    r.watch.beat(); // 4s late: the span is 2000 → 5000
    const spans = r.watch.spans();
    check(spans.length === 1 && spans[0].from === 2000 && spans[0].to === 5000, "the span under test is 2000 → 5000");
    check(
      suspensionHeld(r.watch, 2000, 3000) === 3000,
      "a silence the span covers is the host's, in full: the caller must not charge it"
    );
    check(
      suspensionHeld(r.watch, 2600, 1000) === 2400,
      "a window that starts inside the span is charged only its overlap (the caller's own silence is not forgiven)"
    );
    check(suspensionHeld(r.watch, 5000, 1000) === 0, "a window that starts after the app came back is the caller's to charge");
    check(
      suspensionHeld(r.watch, 2000, 3000 + SUSPENSION_SLACK_MS) === 3000,
      "the slack is allowed: a span covering all but the heartbeat's own granularity still counts"
    );
    check(
      suspensionHeld(r.watch, 2000, 3000 + SUSPENSION_SLACK_MS + 1) === 0,
      "…and one millisecond past it is a silence the platform does not explain"
    );
    check(
      suspensionHeld(null, 0, 10000) === 0 && suspensionHeld({}, 0, 10000) === 0,
      "no watcher — or one that cannot answer — is not evidence of a freeze (a real stall keeps its sentence)"
    );
  }

  // ---- 10. the host's own watcher is one instance ----
  {
    const a = shared();
    const b = shared();
    check(a === b, "shared() is one watcher per process (two would be two truths about the same loop)");
    check(a.state().running === true, "…and it is running as soon as anyone asks for it");
    a.stop(); // leave no timer behind in this runner
  }

  summary("loop-watch");
}

main().then(
  () => {},
  (e) => {
    console.log("FAIL: " + ((e && e.stack) || e));
    process.exit(1);
  }
);
