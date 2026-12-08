// GENERATED FILE — do not edit; edit src/host/loop-watch.ts and run `npm run build:host`.
// source sha256: 999ca286e950d3aa2992fbea5327238e5502ea758ad0082ee3a02011ef27bb1b

"use strict";
// whether the host was RUNNING — the one fact a timer cannot report about itself
//
// Every deadline in the host is a timer, and a timer is a promise the platform
// keeps only while it schedules the process. On a phone that promise is broken:
// the system freezes the app (Android's cached-app freezer, an OEM "background
// freeze"), the loop stops mid-turn, and nothing in this process can notice while
// it is not running. When it comes back, every expired timer fires in one batch
// and each reports the only thing it can see — a wall clock that moved:
//
//   * the model client's chunk-gap budget says "Read timed out: the API sent no
//     data for a long stretch (provider stall or a buffering relay)" — the
//     provider's fault, when the bytes may be sitting in the socket buffer,
//     unread because nobody was scheduled to read them;
//   * a forward says "Connection refused" — because the far side reaped the
//     session while the client was not answering;
//   * the run is marked failed, and the twelve minutes are charged to the wire.
//
// Measured on the device: a life that spent 706.3s frozen left ONE hole in
// `tunnel.log` (no line at all, not even the 5s hop poll) and every verdict
// above, in that order, one millisecond apart on resume. The absence WAS the
// evidence, and nothing wrote it down.
//
// This module writes it down. One heartbeat compares the wall clock with what it
// asked for; a beat that arrives later than it should is a span in which the host
// was not running, kept with both ends. Then:
//
//   * a caller whose own deadline expired can ask `suspendedSince(t)` — "was that
//     silence mine?" — and charge it to the platform instead of the provider;
//   * the shell notes the span on the log timeline (`onGap`), so the record says
//     "not running for 11m 46s" instead of leaving a hole to be inferred;
//   * the phone's acceptance log gains the one line it lacked.
//
// What it deliberately is not: a scheduler, a clock, or a watchdog that acts. It
// reports a span and nothing else — the decision (re-arm a budget, redial, ask
// the user) belongs to whoever owns the deadline.
Object.defineProperty(exports, "__esModule", { value: true });
// A beat is late when the wall clock advanced by more than the interval asked for
// plus the threshold. 2s of slack is deliberately generous: a busy loop, a GC
// pause and a slow I/O flush all cost milliseconds, and calling those
// "suspensions" would teach a reader to ignore the line.
const DEFAULT_EVERY_MS = 1000;
const DEFAULT_THRESHOLD_MS = 2000;
// the newest spans are what a report needs; an app frozen all day does not need
// an unbounded audit trail, it needs the last few
const DEFAULT_KEEP = 16;
// How much of a silence may be the host's own event loop (a beat, a GC pause, a
// slow flush) before it counts as a suspension. The same slack for every owner of
// a deadline: the question these deadlines ask is "was this silence mine?", and a
// different answer per caller would be three dialects of one fact.
const SUSPENSION_SLACK_MS = 3000;
// "706.3s" / "11m 46s" — the same shape a reader of the log will want in every
// sentence that carries a span
function describe(ms) {
    const seconds = Math.max(0, Number(ms) || 0) / 1000;
    if (seconds < 60)
        return `${seconds.toFixed(1)}s`;
    const minutes = Math.floor(seconds / 60);
    return `${minutes}m ${Math.round(seconds - minutes * 60)}s`;
}
/**
 * Was this silence the host's? The one question every deadline in the host asks
 * on expiry, answered in one place so the four of them cannot drift apart.
 *
 * `since` is the stamp the deadline was measured from (when the request was sent,
 * when the last byte arrived — whatever the owner calls activity) and `silence`
 * is how long it has been quiet. The answer is the span the host spent NOT
 * RUNNING inside that window, or 0 when the silence is the other party's to
 * charge. Absence of a watcher (`null`, a harness with no loop of its own) is 0
 * too: no evidence is not evidence of a freeze, and a real stall must keep the
 * sentence it always had.
 *
 * @param {any} loop
 * @param {number} since
 * @param {number} silence
 * @returns {number} ms of `silence` the host was not running for
 */
function suspensionHeld(loop, since, silence) {
    if (!loop || typeof loop.suspendedSince !== "function")
        return 0;
    const held = loop.suspendedSince(since);
    if (!(held > 0))
        return 0;
    if (held < silence - SUSPENSION_SLACK_MS)
        return 0;
    return held;
}
function createLoopWatch({ everyMs = DEFAULT_EVERY_MS, thresholdMs = DEFAULT_THRESHOLD_MS, keep = DEFAULT_KEEP, now = () => Date.now(), setTimer = setInterval, clearTimer = clearInterval, } = {}) {
    const spans = [];
    const listeners = [];
    let last = now();
    let timer = null;
    let recorded = 0;
    // One beat, at `at` (tests hand in the stamp; the timer hands in nothing). A
    // late beat is recorded before the listeners run, so a listener that asks
    // `suspendedSince` sees the span it is being told about.
    function beat(at) {
        const t = typeof at === "number" ? at : now();
        const late = t - last - everyMs;
        if (late >= thresholdMs) {
            const span = { from: last + everyMs, to: t, ms: late };
            spans.push(span);
            while (spans.length > keep)
                spans.shift();
            recorded += 1;
            for (const fn of listeners.slice()) {
                try {
                    fn(span);
                }
                catch (e) {
                    /* a listener that throws is not a reason to stop watching */
                }
            }
        }
        last = t;
        return late;
    }
    // How much of the window that starts at `stamp` the host spent not running. A
    // span that began before `stamp` counts only its overlap, so a caller passing
    // "when I last saw a byte" is charged exactly the silence it did not cause.
    function suspendedSince(stamp) {
        const from = typeof stamp === "number" && isFinite(stamp) ? stamp : -Infinity;
        let total = 0;
        for (const span of spans) {
            if (span.to <= from)
                continue;
            total += span.to - Math.max(span.from, from);
        }
        return total;
    }
    return {
        beat,
        suspendedSince,
        // the spans themselves (a copy: a reader must not reshape the record)
        spans: () => spans.map((s) => ({ from: s.from, to: s.to, ms: s.ms })),
        onGap(fn) {
            listeners.push(fn);
            return () => {
                const at = listeners.indexOf(fn);
                if (at >= 0)
                    listeners.splice(at, 1);
            };
        },
        start() {
            if (timer)
                return;
            timer = setTimer(() => {
                beat();
            }, everyMs);
            if (timer && typeof timer.unref === "function")
                timer.unref();
        },
        stop() {
            if (!timer)
                return;
            clearTimer(timer);
            timer = null;
        },
        state: () => ({ running: Boolean(timer), last, recorded, spans: spans.slice() }),
    };
}
// the host's own watcher: one per process, started on first use, and the one the
// model client reads unless a caller hands in its own
let one = null;
function shared() {
    if (!one) {
        one = createLoopWatch({});
        one.start();
    }
    return one;
}
module.exports = {
    createLoopWatch,
    shared,
    describe,
    suspensionHeld,
    SUSPENSION_SLACK_MS,
    DEFAULT_EVERY_MS,
    DEFAULT_THRESHOLD_MS,
};
