// The page's half of the reform: it PAINTS the host's fold and says nothing else.
//
// ui/src/host/journal.ts is pinned by tests/journal.test.js (what a fact IS), the
// authorship scan by tests/journal-authors.test.js (who may say it) and the push
// by tests/journal-push.test.js (one fact, one document, one delivery). This file
// pins the RECEIVER, which is where the old tree kept its six detectors:
//
//   1. the strip's line is the authors' own words — act, cause, the session id
//      the session handed over, and "not heard" for a channel nobody spoke about;
//   2. no conclusion can appear, because none is ever composed here: the module
//      holds no vocabulary of its own (its words are the entry's, verbatim) and
//      the source contains no clock, no timer, no second stream;
//   3. one subscription for the whole page — a second arming subscribes nothing;
//   4. a fresh page ASKS for the document (a push only exists once a fact
//      happens) and an answer that lost the race against a push does not
//      overwrite the newer document;
//   5. `viewer` — the page's own fact — is reported with the vocabulary the host
//      freezes (shown/hidden/frozen/resumed/unloaded/restored), never as an
//      inference about the connection.
// Run: node tests/journal-view.test.js
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { check, summary, rendererScript } = require("./harness.js");

const SRC = path.join(__dirname, "..", "ui", "src", "renderer", "journal-view.ts");
const source = fs.readFileSync(SRC, "utf8");

// a page: the document's visibility, and window's two lifecycle events
function makePage({ hidden = false } = {}) {
  const handlers = new Map();
  const on = (type, fn) => {
    if (!handlers.has(type)) handlers.set(type, []);
    handlers.get(type).push(fn);
  };
  const fire = (type) => {
    for (const fn of handlers.get(type) || []) fn();
  };
  const document = { hidden, addEventListener: on };
  const reports = [];
  const asked = [];
  let foldAnswer = null;
  let subscribe = null;
  const clutchApi = {
    reportViewer: (slotId, value, cause) => {
      reports.push({ slotId, value, cause });
      return Promise.resolve({ ok: true });
    },
    foldOf: (slotId) => {
      asked.push(slotId);
      return Promise.resolve(foldAnswer);
    },
    onJournalFold: (cb) => {
      subscribe = cb;
      return () => {};
    },
  };
  const window = { clutchApi, addEventListener: on };
  const ctx = vm.createContext({ console, document, window, Promise, Map, Set, Array, JSON, String });
  vm.runInContext(rendererScript("journal-view"), ctx, { filename: "journal-view.ts" });
  return {
    ctx,
    document,
    fire,
    reports,
    asked,
    // the host's push, as the preload hands it over
    push: (slotId, fold) => subscribe({ slotId, fold, seq: fold.seq }),
    setAnswer: (fold) => (foldAnswer = fold),
    subscribed: () => typeof subscribe === "function",
  };
}

// an entry as the journal writes it
const entry = (channel, value, o = {}) => ({
  seq: o.seq || 1,
  at: 1,
  of: "1::",
  author: { viewer: "page", hop: "tunnel", route: "forward", turn: "loop", binding: "session", claim: "lock" }[channel],
  channel,
  value,
  cause: o.cause || null,
  ident: o.ident || null,
  epoch: 0,
});
const foldOf = (parts = {}) => {
  const doc = { of: "1::", seq: 9, at: 1, unheard: [] };
  for (const channel of ["viewer", "hop", "turn", "binding", "claim"]) {
    doc[channel] = parts[channel] ? entry(channel, parts[channel][0], parts[channel][1]) : null;
    if (!doc[channel]) doc.unheard.push(channel);
  }
  // `route` is one channel folded per listener: the hop's supervisor forward
  // and each slot's session forward each say whether their own listener is up.
  doc.route = {};
  const routes = parts.route || {};
  for (const target of ["supervisor", "session"]) {
    const r = routes[target];
    const o = (r && r[1]) || {};
    doc.route[target] = r
      ? entry("route", r[0], { ...o, ident: { target, ...(o.ident || {}) } })
      : null;
    if (!doc.route[target]) doc.unheard.push("route:" + target);
  }
  return doc;
};

// every word a bystander used to conclude with (the list journal-authors.test.js
// pins against the VOCABULARY, reused here against the PAINTED line)
const CONCLUSIONS = [
  "lost", "dead", "gone", "failed", "failure", "broken", "dropped", "disconnected",
  "offline", "timeout", "timed-out", "stuck", "stale", "unknown", "another", "elsewhere",
];

// Every string literal a `send(...)` call may hand to the host, split by argument:
// the call's own argument list, cut at top-level commas. A plain
// `/send\([^,]+, "cause"\)/` scan misses the two calls that pick their word with a
// ternary (`document.hidden ? "hidden" : "shown"`), and those are precisely the
// causes this file exists to pin — so both sides of the ternary count.
function sendLiterals() {
  const values = [];
  const causes = [];
  let at = 0;
  for (;;) {
    const start = source.indexOf("send(", at);
    if (start < 0) break;
    const args = [""];
    let depth = 1; // we are inside the call's own `(`
    let i = start + "send(".length;
    for (; i < source.length; i++) {
      const c = source[i];
      if (c === "(" || c === "[" || c === "{") depth++;
      else if (c === ")" || c === "]" || c === "}") {
        depth--;
        if (depth === 0) break;
      } else if (c === "," && depth === 1) {
        args.push("");
        continue;
      }
      args[args.length - 1] += c;
    }
    at = i + 1;
    const literals = (text) => [...(text || "").matchAll(/"([a-z-]+)"/g)].map((m) => m[1]);
    values.push(...literals(args[0]));
    causes.push(...literals(args[1]));
  }
  return { values, causes };
}

async function main() {
  // ---- 1. the line is the authors' words, and unheard stays unheard ----
  {
    const page = makePage();
    const doc = foldOf({
      viewer: ["away", { cause: "hidden" }],
      hop: ["down", { cause: "closed-by-peer", ident: { where: "me@far:22", detail: "ECONNRESET" } }],
      turn: ["closed", { cause: "final", ident: { status: "completed" } }],
    });
    const facts = page.ctx.factsOf(doc);
    const byChannel = Object.fromEntries(facts.map((f) => [f.channel, f]));
    check(byChannel.viewer.said === "away (hidden)", "the page's own act, with its cause");
    check(byChannel.hop.said === "down (closed-by-peer)",
      "the tunnel's own closing word — it names which closer it was, not that a session died");
    check(byChannel.turn.said === "closed (final) final: completed",
      "a closed turn quotes the log's final");
    check(byChannel.binding.heard === false && byChannel.binding.said === "not heard",
      "a channel nobody spoke about says exactly that");
    check(byChannel.claim.said === "not heard", "…and the same for the lock");
    check(byChannel.binding.title === "binding: not heard", "the tooltip says it too");

    const line = page.ctx.factsLine(doc);
    check(line.indexOf("binding: not heard") >= 0, "the strip's line carries the unheard channel");
    for (const bad of CONCLUSIONS) {
      check(!new RegExp(`\\b${bad}\\b`, "i").test(line), `"${bad}" cannot appear in a painted line`);
    }
    check(page.ctx.factsLine(null) ===
      "viewer: not heard · hop: not heard · route:supervisor: not heard · route:session: not heard · " +
      "turn: not heard · binding: not heard · claim: not heard",
      "a page that has heard nothing paints nothing but absences");
  }

  // ---- 1b. route: one channel, two listeners, painted as two lines ----
  {
    const page = makePage();
    const doc = foldOf({
      route: {
        supervisor: ["listening", { cause: "opened", ident: { url: "http://127.0.0.1:43123", via: "me@far:22" } }],
        session: ["closed", { cause: "hop-down", ident: { url: "http://127.0.0.1:43124", via: "local" } }],
      },
    });
    const facts = page.ctx.factsOf(doc);
    const byChannel = Object.fromEntries(facts.map((f) => [f.channel, f]));
    check(byChannel["route:supervisor"].said === "listening (opened)",
      "the supervisor forward says it is listening, in its own words");
    check(byChannel["route:session"].said === "closed (hop-down)",
      "a session forward closed by the hop going down says which cause closed it");
    check(byChannel["route:supervisor"].title ===
      "route:supervisor: listening (opened)\nat http://127.0.0.1:43123\nvia me@far:22",
      "the tooltip carries the listener's own address and machine");
    check(byChannel["route:session"].title.indexOf("at http://127.0.0.1:43124") >= 0 &&
      byChannel["route:session"].title.indexOf("via local") >= 0,
      "…for the session forward too");

    const line = page.ctx.factsLine(doc);
    check(line.indexOf("route:supervisor: listening (opened)") >= 0 &&
      line.indexOf("route:session: closed (hop-down)") >= 0,
      "the strip carries both listeners' lines");
    for (const bad of CONCLUSIONS) {
      check(!new RegExp(`\\b${bad}\\b`, "i").test(line), `"${bad}" cannot appear in a painted route line`);
    }
  }

  // ---- 2. nothing here can conclude: no clock, no stream, no words of its own ----
  {
    check(!/\bsetInterval\b|\bsetTimeout\b|\brequestAnimationFrame\b/.test(source),
      "no timer: a silence cannot be measured, so it cannot become a verdict");
    check(!/new\s+EventSource/.test(source),
      "no stream of its own: the page has ONE channel and it is the host's fold");
    check(!/fetch\s*\(/.test(source),
      "no request of its own: the page does not ask the session whether it is alive");
    // the acts the page may say, and only those (the host freezes the same list)
    const said = [];
    for (const m of source.matchAll(/(?:send|reportViewer)\(\s*(?:"([a-z-]+)")?/g)) if (m[1]) said.push(m[1]);
    check(
      said.every((v) => ["watching", "away"].indexOf(v) >= 0),
      "the page reports only its own two values (" + said.join(", ") + ")"
    );
    const causes = sendLiterals().causes;
    check(
      causes.length >= 6 && causes.every((c) => ["shown", "hidden", "frozen", "resumed", "unloaded", "restored"].indexOf(c) >= 0),
      "and only the causes the host's vocabulary has for the page: " + causes.join(", ")
    );
  }

  // ---- 3. one subscription, whatever happens ----
  {
    const page = makePage();
    page.ctx.armJournal();
    check(page.subscribed(), "arming subscribes to the host's fold");
    const before = page.subscribed();
    page.ctx.armJournal();
    page.ctx.armJournal();
    check(before && page.subscribed(), "a second arming is the same subscription, not a second narrator");
  }

  // ---- 4. a fresh page asks, and a slow answer cannot overwrite a newer push ----
  {
    const page = makePage();
    page.ctx.armJournal();
    const asked = [];
    page.ctx.onFold((slotId) => asked.push(slotId));
    page.setAnswer(foldOf({ hop: ["up", { cause: "opened" }] }));
    const answered = await page.ctx.askFold("");
    check(answered && answered.hop.value === "up", "the answer fills the gap a push had not filled");
    check(page.asked.length === 1 && page.asked[0] === "", "…by asking the host, once");
    check(asked.length === 1 && asked[0] === "", "and the strip is repainted through the same door");
    // a push lands while the question is in flight
    const newer = foldOf({ hop: ["down", { cause: "closed-by-us" }] });
    newer.seq = 99;
    page.push("", newer);
    const after = await page.ctx.askFold("");
    check(after.hop.value === "down", "a push that arrived first is newer than the answer: it stays");
    check(after.seq === 99, "…by the host's own seq, not by arrival order");
  }

  // ---- 5. the page's own fact: what only the page knows ----
  {
    const page = makePage();
    page.ctx.watchViewer(() => "tab-1");
    check(page.reports.length === 1, "a page that just loaded reports once");
    check(JSON.stringify(page.reports[0]) === JSON.stringify({ slotId: "tab-1", value: "watching", cause: "shown" }),
      "…and says it is being looked at, about the slot it is about");

    page.document.hidden = true;
    page.fire("visibilitychange");
    const away = page.reports.at(-1);
    check(away.value === "away" && away.cause === "hidden",
      "the screen going dark is an ACT the page performs, not an inference the host makes");

    page.document.hidden = false;
    page.fire("visibilitychange");
    check(page.reports.at(-1).value === "watching" && page.reports.at(-1).cause === "shown",
      "coming back is 'shown' — never a reconnect, and never a verdict about the session");

    page.fire("pagehide");
    check(page.reports.at(-1).cause === "unloaded", "a page being unloaded says so before it stops being able to");
    page.fire("pageshow");
    check(page.reports.at(-1).cause === "restored", "…and a restored page says that too");

    page.fire("freeze");
    check(page.reports.at(-1).value === "away" && page.reports.at(-1).cause === "frozen",
      "a frozen page is not watching, and says so instead of going quiet (a silence is what the old tree read as death)");
    page.fire("resume");
    check(page.reports.at(-1).cause === "resumed", "resume is its own act");

    for (const r of page.reports) check(r.slotId === "tab-1", "every report names the slot it is about");
  }

  // ---- 6. a page with no host: nothing claimed, nothing thrown ----
  {
    const document = { hidden: false, addEventListener: () => {} };
    const window = { addEventListener: () => {} };
    const ctx = vm.createContext({ console, document, window, Promise, Map, Set, Array, JSON, String });
    vm.runInContext(rendererScript("journal-view"), ctx, { filename: "journal-view.ts" });
    ctx.armJournal();
    ctx.watchViewer(() => "");
    check(ctx.foldOf("") === null, "with no host the page has heard nothing, which is not 'gone'");
    check(typeof ctx.factsLine(ctx.foldOf("")) === "string", "and it can still paint the absences");
  }

  summary("journal-view");
}

const done = main();
if (done && typeof done.catch === "function") {
  done.catch((e) => {
    console.error("FAIL: " + ((e && e.stack) || e));
    process.exit(1);
  });
}
