// settleClock (ui/tunnel-net.ts) — the clock that lets a caller STOP WAITING on
// work it cannot cancel.
//
// The field report this exists for: after one disconnect, every later connect
// failed, on every host, until the app was restarted. Every door upstream reads
// "the shell answered" as "the attempt is over", so an attempt that never
// answers takes the door with it — and nothing in the process can give it back.
// The connect therefore races its own body against this clock. Two properties
// matter and nothing else does:
//
//   * it fires on SILENCE, and every `touch()` (a stage, an upload chunk, a gate)
//     pushes it back — a slow but moving transfer must never be killed;
//   * `stop()` disarms it, so a finished attempt leaves no timer behind (a live
//     timer would keep the host process awake for the length of a ceiling).
//
// Run: node tests/settle-clock-test.js
"use strict";

const { check, summary } = require("./harness");
const { settleClock } = require("../ui/tunnel-net");

const tick = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  // 1. silence expires — and the clock says WHICH bound was crossed.
  //    (The clock's own timers are unref'd — a connect clock must never keep the
  //    host process alive — so the wait is raced with a REF'd tick: with nothing
  //    else on the loop node would simply exit, which is the property itself.)
  {
    const c = settleClock(40, 5000);
    const why = await Promise.race([c.expired, tick(2000).then(() => "NEVER")]);
    check(why === "stalled", "a clock nobody touches reports a stall, got " + why);
    check(c.why() === "stalled", "why() answers the same fact afterwards");
    c.stop();
  }

  // 2. a moving attempt is not a stalled one: touches keep it alive well past
  //    the stall window, and only real silence ends it (the 78 MB upload)
  {
    const c = settleClock(40, 5000);
    let fired = false;
    c.expired.then(() => (fired = true));
    for (let i = 0; i < 12; i++) {
      await tick(15); // 180 ms of life, four and a half stalls long
      c.touch();
      if (fired) break;
    }
    check(!fired, "an attempt that keeps reporting progress is never given up on");
    await tick(90); // …and silence from here does end it
    check(fired, "an attempt that goes quiet afterwards is given up on");
    c.stop();
  }

  // 3. the ceiling is absolute, however chatty: a loop that keeps touching
  //    still expires once its whole life is spent
  {
    const c = settleClock(40, 120);
    let fired = false;
    c.expired.then(() => (fired = true));
    for (let i = 0; i < 40 && !fired; i++) {
      await tick(10);
      c.touch();
    }
    check(fired, "a chatty attempt still ends at its ceiling");
    check(c.why() === "timeout", "…and says it was the ceiling, got " + c.why());
    c.stop();
  }

  // 4. a finished attempt leaves nothing armed: stop() must win a race against
  //    the stall window it is called inside
  {
    const c = settleClock(60, 5000);
    let fired = false;
    c.expired.then(() => (fired = true));
    c.stop();
    await tick(120);
    check(!fired, "stop() disarms the clock: a completed attempt never reports a stall");
  }

  summary("settle-clock");
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error("FAIL:", (e && (e.stack || e.message)) || e);
    process.exit(1);
  }
);
