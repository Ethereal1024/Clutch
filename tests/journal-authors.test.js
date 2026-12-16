// The constitution of the window's facts: WHO may speak, about WHAT, in WHICH
// words — and the mechanical proof that the rest of the tree has not (yet, or
// ever again) grown a second narrator beside it.
//
// tests/journal.test.js drives the module's behaviour. This runner pins the
// table itself, because the table IS the reform: the bug it removes was six
// detectors each translating a symptom, and every one of those detectors began
// as a "convenience" — a channel whose author was vague, a vocabulary word that
// was really a verdict, a page allowed to write what it had merely observed.
// A behaviour test cannot see the absence of a word; this one can.
//
// The enforcement half scans the tree rather than trusting tonight's wiring:
// `writer("tunnel")` may only appear in the file that owns the tunnel, and no
// renderer may construct a journal at all (the page RENDERS a fold; it does not
// keep a second one). Today that scan finds no call sites, which is the honest
// state of the first commit — and it will keep passing, without edits, as the
// authors get wired one deletion at a time.
//
// Run: node tests/journal-authors.test.js
const fs = require("fs");
const path = require("path");
const { check, summary } = require("./harness.js");
const {
  AUTHORS, CHANNELS, VOCABULARY, CAUSES, IDENTITY, REQUIRED, TURN_STATUS, createJournal,
} = require("../ui/journal.js");

const ROOT = path.join(__dirname, "..");

// ---- the table, quoted so a diff to it is a diff to this file -----------------
//
// Written out rather than derived: a test that describes the table from the
// table would agree with any edit to it. These are the six facts and their one
// author each, and adding a seventh is a decision that has to be argued here.
const EXPECTED_AUTHORS = {
  viewer: "page", //   whether the page is watching
  hop: "tunnel", //    whether the socket to the session machine is up
  turn: "loop", //     whether a turn is open, and how it ended
  binding: "session", // WHICH session this window is talking to
  claim: "lock", //    who holds the .clc write claim
  route: "forward", // whether the local forward is listening, and why it closed
};

// Only ACTS. Every word below is something its author does (or checks by
// doing); none is a statement about anybody else's health. "down" is an act, a
// socket closing its own socket; "lost" is what a bystander watching it says.
const EXPECTED_VOCABULARY = {
  viewer: ["watching", "away"],
  hop: ["dialing", "up", "down"],
  turn: ["opened", "stepped", "closed"],
  binding: ["bound", "unbound"],
  claim: ["acquired", "released"],
  route: ["listening", "closed"],
};

// The closer's own answer to "who closed it", per channel.
const EXPECTED_CAUSES = {
  viewer: ["shown", "hidden", "frozen", "resumed", "unloaded", "restored"],
  hop: ["opened", "closed-by-us", "closed-by-peer", "closed-by-wire"],
  turn: ["user_message", "step", "final"],
  binding: ["claimed", "replaced", "released"],
  claim: ["run", "released", "expired"],
  route: ["opened", "released", "replaced", "hop-down"],
};

// What an entry may be identified BY, per channel: the identity is how a reader
// answers "which session / which slot / which project" without a verdict table.
const EXPECTED_IDENTITY = {
  viewer: [],
  hop: ["where", "detail"],
  turn: ["status"],
  binding: ["session", "where"],
  claim: ["session", "slot", "project"],
  route: ["target", "url", "via"],
};

// An act that would otherwise leave its subject unnamed.
const EXPECTED_REQUIRED = {
  "binding:bound": ["session"],
  "claim:acquired": ["session", "project"],
  "turn:closed": ["status"],
  "route:listening": ["target", "url"],
  "route:closed": ["target"],
};

// agent/events.py FinalEvent.status, quoted — the journal may not invent an
// ending, which is why `error` is allowed HERE and nowhere in an act.
const EXPECTED_STATUS = ["completed", "error", "aborted"];

// Words that are conclusions about somebody else, in any phrasing the old tree
// used. None of them may reach an act or a cause: that is the whole difference
// between "the tunnel closed its socket, by the wire" and "the server is dead".
const CONCLUSIONS = [
  "lost", "dead", "failed", "failure", "unhealthy", "unreachable", "offline",
  "unknown", "gone", "disconnected", "timeout", "timed-out", "stuck", "stale",
  "another", "elsewhere", "foreign", "doubt", "reclaimed", "alive",
];

// ---- who will own each channel, as data --------------------------------------
//
// SITE is the forward half of the bijection: the author table says one channel
// per author, and this says one FILE per author. A channel wired somewhere else
// is a second narrator in the making, so the scan below refuses it.
//
// `page` speaks for the viewer through the host's IPC handler, because the
// page's own report (visibilitychange/freeze/pagehide) is the only thing that
// knows the page went away; the renderer therefore hands the report up and
// paints the fold it gets back.
//
// An author has one or more SHELLS, never more than its shells: the desktop's
// `main.ts` receives that report over Electron IPC and the phone's
// `android-host.ts` receives the same report over the bridge route — two
// transports of ONE sentence, not two narrators. Anything else on this list
// would be a second place a fact could be invented, so the list is written
// down here rather than discovered from the tree.
const SITE = {
  page: ["ui/src/host/main.ts", "android/host/src/android-host.ts"],
  tunnel: ["ui/src/host/ssh-tunnel.ts"],
  loop: ["ui/src/host/run.ts"],
  session: ["ui/src/host/host-core.ts"],
  lock: ["ui/src/host/run-session.ts"],
  forward: ["ui/src/host/tunnel-lifecycle.ts"],
};

// every source tree that could speak for a window
function sources(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      out.push(...sources(full));
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
      out.push(full);
    }
  }
  return out;
}

function rel(full) {
  return path.relative(ROOT, full).split(path.sep).join("/");
}

function main() {
  // ---- 1. six facts, one author each, and no seventh ----
  {
    check(
      JSON.stringify(AUTHORS) === JSON.stringify(EXPECTED_AUTHORS),
      "the author table is exactly the six facts and their authors"
    );
    check(Object.keys(AUTHORS).length === 6, "six channels, no more");
    check(new Set(Object.values(AUTHORS)).size === 6, "and six distinct authors (the bijection)");

    const derived = Object.keys(AUTHORS).map((channel) => ({ channel, author: AUTHORS[channel] }));
    check(JSON.stringify(CHANNELS) === JSON.stringify(derived), "CHANNELS is derived from the table, not kept beside it");
  }

  // ---- 2. the vocabulary is acts; a conclusion has no spelling ----
  {
    check(JSON.stringify(VOCABULARY) === JSON.stringify(EXPECTED_VOCABULARY), "the acts are exactly the closed set");
    check(JSON.stringify(CAUSES) === JSON.stringify(EXPECTED_CAUSES), "the causes are exactly the closed set");
    check(JSON.stringify(IDENTITY) === JSON.stringify(EXPECTED_IDENTITY), "the identities are exactly the closed set");
    check(JSON.stringify(REQUIRED) === JSON.stringify(EXPECTED_REQUIRED), "the required identities are exactly the closed set");
    check(JSON.stringify(TURN_STATUS) === JSON.stringify(EXPECTED_STATUS), "the turn's endings are the log's own three");

    // every channel names every cause it may use, and no channel is left out of
    // the three tables (a channel with no acts would be a fact nobody can state)
    for (const channel of Object.keys(EXPECTED_AUTHORS)) {
      check(Array.isArray(VOCABULARY[channel]) && VOCABULARY[channel].length > 0, `${channel} has acts`);
      check(Array.isArray(CAUSES[channel]), `${channel} has a cause list (possibly empty)`);
      check(Array.isArray(IDENTITY[channel]), `${channel} has an identity list (possibly empty)`);
    }

    // the words themselves, as text — not just as keys
    const spoken = [];
    for (const table of [VOCABULARY, CAUSES]) {
      for (const list of Object.values(table)) spoken.push(...list);
    }
    const words = spoken.join(" ");
    for (const bad of CONCLUSIONS) {
      check(!new RegExp(`\\b${bad}\\b`, "i").test(words), `"${bad}" is not an act or a cause: that is a conclusion`);
    }
    check(TURN_STATUS.indexOf("error") >= 0, "while the log's own `error` stays quotable as a turn's ending");
    check(!/\berror\b/i.test(words), "and is still not an ACT (a channel cannot say \"error\" about itself)");
  }

  // ---- 3. the module is what ships, and its surface is closed ----
  {
    const shipped = fs.readFileSync(path.join(ROOT, "ui", "journal.js"), "utf8");
    check(
      shipped.indexOf("// GENERATED FILE — do not edit; edit src/host/journal.ts") === 0,
      "ui/journal.js is the generated artifact, not a hand-kept copy"
    );

    const exports = Object.keys(require("../ui/journal.js")).sort();
    check(
      JSON.stringify(exports) ===
        JSON.stringify([
          "AUTHORS",
          "CAUSES",
          "CHANNELS",
          "IDENTITY",
          "REQUIRED",
          "TURN_STATUS",
          "VOCABULARY",
          "createJournal",
          "routeGap",
          "wireWords",
          "wordsOf",
        ]),
      "the module exports the tables, the factory, the gap reading and the authors' own words, and nothing else (no second way in)"
    );
    check(typeof createJournal === "function", "createJournal is the factory");
    check(typeof createJournal({ of: "slot-1" }).fold === "function", "and a journal folds");
  }

  // ---- 4. the tree: one definition of the facts, and only its authors speak ----
  {
    const files = [...sources(path.join(ROOT, "ui", "src")), ...sources(path.join(ROOT, "android", "host", "src"))];
    check(files.length > 20, `the scan reads the real tree (${files.length} sources)`);

    const JOURNAL_TS = "ui/src/host/journal.ts";
    const SITE_FILES = new Set(Object.values(SITE).flat());
    for (const [author, files] of Object.entries(SITE)) {
      check(files.length > 0, `${author} has at least one site`);
      for (const file of files) check(fs.existsSync(path.join(ROOT, file)), `${author}'s site exists: ${file}`);
    }
    // the phone shell exists for one reason: the same report, a different wire.
    // Two shells max (desktop + phone) — a third would need saying out loud.
    check(
      Object.values(SITE).every((files) => files.length <= 2),
      "no author has more than the two shells (desktop + phone)"
    );

    // no file but the journal may DEFINE the vocabulary — a copy is a second
    // opinion even before it is used
    const definitions = [];
    const claims = [];
    const constructions = [];
    const pageConstructions = [];
    for (const full of files) {
      const file = rel(full);
      if (file === JOURNAL_TS) continue;
      const src = fs.readFileSync(full, "utf8");
      if (/const\s+(AUTHORS|VOCABULARY|CAUSES|IDENTITY|REQUIRED)\s*=/.test(src)) definitions.push(file);
      for (const m of src.matchAll(/\.writer\(\s*"([^"]+)"\s*\)/g)) claims.push({ file, author: m[1] });
      if (/createJournal\s*\(/.test(src)) {
        constructions.push(file);
        if (file.startsWith("ui/src/renderer/")) pageConstructions.push(file);
      }
    }

    check(definitions.length === 0, `only journal.ts defines the fact tables (found in: ${definitions.join(", ") || "none"})`);
    for (const { file, author } of claims) {
      const channel = Object.keys(AUTHORS).find((c) => AUTHORS[c] === author);
      check(channel != null, `${file} claims an author that exists (${author})`);
      check(
        channel != null && SITE[author].indexOf(file) >= 0,
        `${author}'s acts are written in ${SITE[author].join(" or ")}, not ${file}`
      );
    }
    for (const file of constructions) {
      check(SITE_FILES.has(file), `a journal is constructed in an author's own module: ${file}`);
    }
    check(pageConstructions.length === 0, "no renderer constructs a journal: the page renders the host's fold");
    if (!claims.length && !constructions.length) {
      console.log("      (nothing is wired yet: the first commit defines the facts, it does not speak them)");
    }
  }

  summary("journal-authors");
}

main();
