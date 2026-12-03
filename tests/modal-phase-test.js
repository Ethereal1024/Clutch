// The modal's three phases — open, closing, closed — and the 200 ms between the
// last two. settings.ts owns them (`_modalPhase`), and this runner is why: until
// this batch the phase WAS the class list, so "is this modal up?" was answered out
// of `hidden` and `closing` together and every reader had to know that a modal on
// its way out still has no `hidden` on it. That is how the file picker stayed
// "open" for the 200 ms of its own dismissal — long enough for a reconnect to
// re-list a directory behind a picker the user had just closed
// (backend-lifecycle.ts refreshBrowsedMachine).
//
// So the two things this pins are the ones that shape made impossible to state:
//   1. the record is written by the two functions and never derived from markup
//      or from the classes they paint; and
//   2. the 200 ms belongs to the animation — no reader outside this block can see
//      that phase, because `modalOpen` answers "open" for exactly one of them.
//
// Run: node tests/modal-phase-test.js

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { check, summary, slicer, runnableSnippet } = require("./harness.js");

const SETTINGS = fs.readFileSync(
  path.join(__dirname, "..", "ui", "src", "renderer", "settings.ts"),
  "utf8"
);
const { region } = slicer(SETTINGS);

// The sheet's own --move, in milliseconds: `.modal.closing` runs for exactly this
// long (ui/style.css), so the constant in settings.ts is a copy of a number that
// lives in the CSS and the two may not drift. Seconds in the sheet, ms in the code
// — `.2s` is 200.
const MOVE_MS = (() => {
  const css = fs.readFileSync(path.join(__dirname, "..", "ui", "style.css"), "utf8");
  const m = css.match(/--move:\s*([\d.]+)s;/);
  if (!m) throw new Error("ui/style.css has no --move in seconds; the modal's timer is a copy of it");
  return Math.round(parseFloat(m[1]) * 1000);
})();

// The element a modal is: the class set the sheet paints, and nothing else. What
// the phase is has to come out of the record, which is the point of the runner.
function overlay(classes) {
  const set = new Set(classes || []);
  return {
    classList: {
      add: (...cs) => cs.forEach((c) => set.add(c)),
      remove: (...cs) => cs.forEach((c) => set.delete(c)),
      contains: (c) => set.has(c),
      toggle: (c, force) => {
        const on = force === undefined ? !set.has(c) : !!force;
        if (on) set.add(c); else set.delete(c);
        return on;
      },
    },
    classes: () => [...set].sort().join(" "),
  };
}

// One page per case: a timer queue this runner drains by hand (so the 200 ms is a
// line of code and not a sleep), and the reduced-motion switch the close reads.
function page({ reduced = false } = {}) {
  const timers = [];
  const ctx = {
    console,
    reducedMotion: () => reduced,
    setTimeout: (fn, ms) => {
      timers.push({ fn, ms });
      return timers.length;
    },
    clearTimeout: () => {},
  };
  vm.createContext(ctx);
  vm.runInContext(runnableSnippet(region("export const MODAL_CLOSE_MS", "closeModal")), ctx, {
    filename: "ui/src/renderer/settings.ts (the modal's phases)",
  });
  return {
    ctx,
    timers,
    // the constant the close arms its timer with (a top-level `const` is a lexical
    // binding, not a property of the vm's global — so it is read, not `ctx.…`)
    MODAL_CLOSE_MS: vm.runInContext("MODAL_CLOSE_MS", ctx),
    // the animation's own 200 ms, with the sheet's duration as the number
    drain() {
      for (const t of timers.splice(0)) t.fn();
    },
  };
}

// ---- 1) an overlay in the page's markup is closed, and says so --------------
{
  const p = page();
  const el = overlay(["modal", "hidden"]); // every modal in ui/index.html starts hidden
  check(p.ctx.modalPhase(el) === "closed" && p.ctx.modalOpen(el) === false,
    "a modal as the markup leaves it is CLOSED — the record is what is asked, not the classes");
}

// ---- 2) opening is the record and the paint, in one move --------------------
{
  const p = page();
  const el = overlay(["modal", "hidden", "closing"]); // mid-dismissal, reopened
  p.ctx.openModal(el);
  check(p.ctx.modalPhase(el) === "open" && p.ctx.modalOpen(el) === true,
    "openModal puts the modal in its open phase");
  check(el.classes() === "modal",
    "and clears the sheet's half of the same fact: neither hidden nor closing is left (" + el.classes() + ")");

  const nothing = overlay(["modal", "hidden"]);
  p.ctx.openModal(null);
  p.ctx.openModal(undefined);
  check(p.ctx.modalPhase(nothing) === "closed",
    "a modal that does not exist is not a failure and not an open modal either");
}

// ---- 3) closing is a phase of its own, and it is invisible from outside ----
{
  const p = page();
  const el = overlay(["modal", "hidden"]);
  p.ctx.openModal(el);
  let done = 0;
  p.ctx.closeModal(el, () => done++);
  check(p.ctx.modalPhase(el) === "closing",
    "a close starts in the CLOSING phase, which is the animation's window");
  check(!el.classList.contains("hidden") && el.classList.contains("closing"),
    "and the modal is still on screen for it: no hidden before the slide has run");
  check(p.ctx.modalOpen(el) === false,
    "while modalOpen already answers NO: the 200 ms is nobody else's business — the picker it belonged to is shut");
  check(p.timers.length === 1 && p.timers[0].ms === p.MODAL_CLOSE_MS && p.MODAL_CLOSE_MS === MOVE_MS,
    "and the one timer it leaves is the sheet's --move, the same number the constant carries (" + p.MODAL_CLOSE_MS + "ms)");
  check(done === 0, "onDone waits for the animation, never for the decision");

  p.drain();
  check(p.ctx.modalPhase(el) === "closed" && el.classList.contains("hidden") && !el.classList.contains("closing"),
    "the timer lands it: closed, hidden, and nothing left of the slide's class");
  check(done === 1, "and the caller's own tidying runs once, at the end");
}

// ---- 4) a close on a closed modal is nothing at all -------------------------
{
  const p = page();
  const el = overlay(["modal", "hidden"]);
  let done = 0;
  p.ctx.closeModal(el, () => done++);
  check(p.ctx.modalPhase(el) === "closed" && p.timers.length === 0 && done === 0,
    "closing a modal that is already closed starts no animation and asks nothing");

  // ...and neither does a second close on one that is on its way out: the first
  // press owns the slide, so the timer count stays 1 and onDone still runs once
  const twice = overlay(["modal", "hidden"]);
  p.ctx.openModal(twice);
  p.ctx.closeModal(twice, () => done++);
  p.ctx.closeModal(twice, () => done++);
  check(p.timers.length === 1, "a second close during the slide is not a second timer");
  p.drain();
  check(done === 1 && p.ctx.modalPhase(twice) === "closed", "so the caller is told once, not twice");
}

// ---- 5) reopened during its own dismissal: the stale timer must not hide it --
{
  // the reported shape: the user closes the picker and the reconnect that was in
  // flight opens it again 100 ms later. The close's timer is still armed.
  const p = page();
  const el = overlay(["modal", "hidden"]);
  p.ctx.openModal(el);
  let done = 0;
  p.ctx.closeModal(el, () => done++);
  p.ctx.openModal(el); // taken back from the slide
  check(p.ctx.modalPhase(el) === "open" && p.ctx.modalOpen(el) === true,
    "opening a modal during its own close puts it back, record and paint together");
  p.drain(); // the first close's timer, now stale
  check(p.ctx.modalPhase(el) === "open" && !el.classList.contains("hidden"),
    "and the stale timer does not hide what the user reopened: a timer that is not the current close does nothing");
  check(done === 0, "the close that was taken back never reports itself as done");
}

// ---- 6) reduced motion pays no tax: the same phases, one call ---------------
{
  const p = page({ reduced: true });
  const el = overlay(["modal", "hidden"]);
  p.ctx.openModal(el);
  let done = 0;
  p.ctx.closeModal(el, () => done++);
  check(p.ctx.modalPhase(el) === "closed" && el.classList.contains("hidden") && done === 1 && p.timers.length === 0,
    "a reader who asked for no motion gets the end state at once — the record, the class and the caller's own tidying");
}

// ---- 7) the record's name is not a class, in the source itself -------------
{
  const body = (name) => region("export const MODAL_CLOSE_MS", "closeModal") && SETTINGS.slice(
    SETTINGS.indexOf("function " + name + "("),
    SETTINGS.indexOf("\n}\n", SETTINGS.indexOf("function " + name + "("))
  );
  check(/_modalPhase/.test(SETTINGS) && /function modalPhase\(overlayEl\) \{\s*return \(overlayEl && overlayEl\._modalPhase\) \|\| "closed";/.test(SETTINGS),
    "the phase is one field on the overlay, defaulting to closed");
  check(!/classList\.contains/.test(body("modalPhase")) && !/classList\.contains/.test(body("modalOpen")),
    "and neither reader consults the class list: the sheet's copy of the fact is not the fact");
  // the comment above openModal quotes the line it replaced, so only code counts
  const code = SETTINGS.split("\n")
    .filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line))
    .join("\n");
  const openers = code.match(/classList\.remove\("hidden", "closing"\)/g) || [];
  check(openers.length === 1 && /function openModal\(overlayEl\) \{/.test(SETTINGS.slice(
    SETTINGS.indexOf("function openModal("), SETTINGS.indexOf("function openModal(") + 400)),
    "so removing the two classes is openModal's own line, and no other code does it by hand (got " + openers.length + ")");
}

summary("modal-phase");
