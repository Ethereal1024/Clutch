// ui/journal.js is the one place that says what a FACT is: six channels, one
// author each, a closed vocabulary of acts, and a fold that reports a channel it
// was never told about as `null` instead of guessing. These checks drive the real
// module, because every rule below is the reason the reform can be a deletion:
// if an author could speak for somebody else's fact, a conclusion could be
// emitted in an act's place, or a silent channel could be folded into a verdict,
// the old tree's six narrators would simply move in rather than move out.
//
// Run: node tests/journal.test.js
const { check, summary } = require("./harness.js");
const { AUTHORS, VOCABULARY, CAUSES, IDENTITY, TURN_STATUS, createJournal, routeGap, wordsOf, wireWords } = require("../ui/journal.js");

// the error a call throws, as `journal:<code>` — the code IS the assertion: a
// refusal that happens for the wrong reason (a TypeError, a typo) must not pass
// as "the journal said no"
function refusal(fn) {
  try {
    fn();
    return "no-throw";
  } catch (e) {
    return (e && e.code) || "no-code:" + ((e && e.message) || e);
  }
}

// a clock a test can pin: nothing in the document may depend on Date.now()
function clock(start = 1000) {
  let t = start;
  return () => (t += 10);
}

// console.error is how a subscriber's bug is reported (it must not unwind the
// actor), so a test that makes one fail has to take the noise out of its own
// output without hiding a genuine uncaught error
function quietly(fn) {
  const real = console.error;
  const seen = [];
  console.error = (...args) => seen.push(args);
  try {
    fn();
  } finally {
    console.error = real;
  }
  return seen;
}

function main() {
  // ---- 1. an author gets ONE channel, and cannot name another ----
  {
    const j = createJournal({ of: "slot-1", now: clock() });
    const page = j.writer("page");
    check(page.channel === "viewer", "the page's single channel is `viewer`");
    check(page.author === "page", "the writer names its author");
    check(Object.isFrozen(page), "the capability is frozen: it cannot be re-pointed at another channel");
    // there is no channel argument to pass: emit(value, opts) can only ever
    // write the channel the writer was handed, which is what makes "the page
    // said the hop is down" unspellable rather than merely discouraged
    check(page.emit.length === 2, "emit takes an act and its identities, never a channel");
    check(page.emit("away", { cause: "hidden" }).channel === "viewer", "and it writes under that channel");

    check(refusal(() => j.writer("browser")) === "journal:not-an-author", "an unknown author is refused");
    check(refusal(() => j.writer("")) === "journal:not-an-author", "so is an empty one");
    check(refusal(() => j.writer()) === "journal:not-an-author", "and a missing one");

    // the author table is a bijection, so `page` cannot be handed two facts
    const authors = Object.values(AUTHORS);
    check(new Set(authors).size === authors.length, "one channel per author (no author appears twice)");
    check(new Set(Object.keys(AUTHORS)).size === 6, "one author per channel (six channels, six authors)");
  }

  // ---- 2. the vocabulary holds acts, and nothing else ----
  {
    const j = createJournal({ of: "slot-1" });
    const page = j.writer("page");
    const hop = j.writer("tunnel");
    const loop = j.writer("loop");
    const session = j.writer("session");
    const lock = j.writer("lock");

    // a bystander's word for somebody else's health is not an act any of these
    // six can perform — for EVERY channel, not just the one in the report
    for (const [channel, author] of Object.entries(AUTHORS)) {
      const w = j.writer(author);
      for (const word of ["lost", "dead", "failed", "unknown", "gone", "offline", "unreachable", "another window"]) {
        check(
          refusal(() => w.emit(word)) === "journal:not-an-act",
          `${author} cannot call ${channel} "${word}"`
        );
      }
    }

    check(refusal(() => page.emit("up")) === "journal:not-an-act", "the page cannot say the hop is up");
    check(refusal(() => hop.emit("watching")) === "journal:not-an-act", "the tunnel cannot say the page is watching");
    check(refusal(() => loop.emit("acquired")) === "journal:not-an-act", "the loop cannot say the claim was acquired");
    check(refusal(() => lock.emit("bound")) === "journal:not-an-act", "the lock cannot say a session is bound");
    check(refusal(() => session.emit("stepped")) === "journal:not-an-act", "the session cannot say the turn stepped");

    check(page.emit("watching", { cause: "shown" }).value === "watching", "an act from the channel's own list is accepted");
    check(hop.emit("dialing").value === "dialing", "as is a hop act");

    // the closer names which closer it was — the one question a socket's owner
    // can answer, and the only reason a bystander never has to guess
    for (const cause of ["opened", "closed-by-us", "closed-by-peer", "closed-by-wire"]) {
      check(
        refusal(() => hop.emit("down", { cause })) !== "journal:not-a-cause",
        `closed-by: "${cause}" is a cause the tunnel can name`
      );
    }
    check(refusal(() => hop.emit("down", { cause: "lost" })) === "journal:not-a-cause", "and \"lost\" is not one of them");
    check(refusal(() => hop.emit("down", { cause: "timeout" })) === "journal:not-a-cause", "nor is a watchdog's \"timeout\"");
    check(refusal(() => page.emit("away", { cause: "hidden-and-forgotten" })) === "journal:not-a-cause", "a page names only its own transitions");
  }

  // ---- 3. identity: an act may carry only what its channel is about ----
  {
    const j = createJournal({ of: "slot-1" });
    const hop = j.writer("tunnel");
    const loop = j.writer("loop");
    const session = j.writer("session");
    const lock = j.writer("lock");
    const page = j.writer("page");

    check(refusal(() => hop.emit("down", { ident: { status: "completed" } })) === "journal:not-this-channels", "a hop cannot quote a turn's status");
    check(refusal(() => hop.emit("down", { ident: { session: "s1" } })) === "journal:not-this-channels", "a hop is not about a session");
    check(refusal(() => page.emit("away", { ident: { where: "x" } })) === "journal:not-this-channels", "the page carries no identity at all");
    check(refusal(() => loop.emit("opened", { ident: { session: "s1" } })) === "journal:not-this-channels", "a turn is not identified by a session id");
    check(hop.emit("down", { ident: { where: "10.0.0.2:22", detail: "ECONNRESET" } }).ident.where === "10.0.0.2:22", "the tunnel may say where it was and what the wire said");

    // the identities an act MUST carry: the missing one is a fact that would
    // otherwise have to be guessed by whoever reads the fold
    check(refusal(() => session.emit("bound")) === "journal:no-identity", "a bound session must name its session");
    check(refusal(() => session.emit("bound", { ident: { session: "" } })) === "journal:no-identity", "an empty id is not a name");
    check(refusal(() => session.emit("bound", { ident: { where: "hop" } })) === "journal:no-identity", "naming where is not naming which");
    check(session.emit("bound", { ident: { session: "s-42", where: "hop" } }).ident.session === "s-42", "with its id it is a fact");

    check(refusal(() => lock.emit("acquired")) === "journal:no-identity", "an acquired claim must name its session");
    check(refusal(() => lock.emit("acquired", { ident: { session: "s-42" } })) === "journal:no-identity", "and the project it holds");
    check(
      lock.emit("acquired", { ident: { session: "s-42", project: "/work/x.clc", slot: "slot-1" } }).ident.project === "/work/x.clc",
      "with both it is the answer to \"who holds this file\""
    );
    check(refusal(() => lock.emit("released")) !== "journal:no-identity", "a release needs no identity: letting go is not a claim");

    // the turn's ending is QUOTED from the durable final (agent/events.py)
    check(refusal(() => loop.emit("closed")) === "journal:not-a-status", "a closed turn must quote the log's final");
    check(refusal(() => loop.emit("closed", { ident: { status: "failed" } })) === "journal:not-a-status", "and \"failed\" is not a status the log writes");
    check(refusal(() => loop.emit("closed", { ident: { status: "timeout" } })) === "journal:not-a-status", "nor is a watchdog's word");
    for (const status of TURN_STATUS) {
      check(
        loop.emit("closed", { ident: { status }, cause: "final" }).ident.status === status,
        `the log's own "${status}" is quotable`
      );
    }
    check(refusal(() => loop.emit("closed", { ident: { status: "completed" }, cause: "timeout" })) === "journal:not-a-cause", "a closer still names a cause it performed");
  }

  // ---- 4. order is total, and the fold is the last entry per channel ----
  {
    const j = createJournal({ of: "slot-1", now: clock(5000) });
    const empty = j.fold();
    check(empty.of === "slot-1", "the document names the slot it is about");
    check(empty.seq === 0 && empty.at === 0, "and is empty before anything was said");
    check(empty.unheard.length === 7, "with all seven channel readings unheard (route is two listeners)");
    for (const channel of ["viewer", "hop", "turn", "binding", "claim"]) {
      check(empty[channel] === null, `an unheard ${channel} folds to null, not to a negative`);
      check(empty.unheard.includes(channel), `and ${channel} is listed as unheard`);
    }
    check(empty.route.supervisor === null && empty.route.session === null,
      "and so does each route listener, folded per target");
    check(empty.unheard.includes("route:supervisor") && empty.unheard.includes("route:session"),
      "with both listener readings listed as unheard");

    const page = j.writer("page");
    const hop = j.writer("tunnel");
    const loop = j.writer("loop");
    page.emit("watching", { cause: "shown" });
    hop.emit("dialing");
    hop.emit("up", { cause: "opened" });
    loop.emit("opened", { cause: "user_message" });
    const doc = j.fold();
    check(doc.viewer.value === "watching", "the fold keeps the page's last act");
    check(doc.hop.value === "up", "and the hop's newest entry (not the first)");
    check(doc.turn.value === "opened", "and the turn's");
    check(doc.seq === 4, "seq counts every accepted entry, in the order they happened");
    check(doc.at === 5040, "and the document is stamped with the newest entry's own clock");
    check(doc.binding === null && doc.unheard.join(",") === "binding,claim,route:supervisor,route:session",
      "only the channels never heard are unheard");

    // a fold is a NEW document each time: a page that kept the old one and
    // painted over it would be the second narrator this module removes
    check(j.fold() !== doc, "every fold() is a fresh object");
    check(j.fold().hop === doc.hop, "sharing the frozen entry, never the document");

    const history = j.history();
    check(history.length === 4, "history() is the whole stream, not the fold");
    check(history.map((e) => e.seq).join(",") === "1,2,3,4", "with seq as a total order");
    history.push({ seq: 99 });
    check(j.history().length === 4, "and it is a copy: a caller cannot append to the journal");
    check(Object.isFrozen(history[0]), "entries are frozen");
    check(history[0].seq === 1 && history[0].channel === "viewer" && history[0].author === "page", "an entry says who said what, and when");
    check(history[0].cause === "shown" && history[0].epoch === 0, "with its cause and the generation it describes");
  }

  // ---- 5. silence is not a verdict, and a stale generation cannot speak ----
  {
    const j = createJournal({ of: "slot-1" });
    const hop = j.writer("tunnel");
    let pushes = 0;
    j.subscribe(() => pushes++);

    hop.emit("up", { epoch: 2 });
    check(pushes === 1, "a subscriber is told about an accepted entry");

    const stale = hop.emit("down", { cause: "closed-by-wire", epoch: 1 });
    check(stale.stale === true, "an entry about an older generation is refused");
    check(stale.current === 2, "and says which generation is current");
    check(j.fold().hop.value === "up", "the live generation is untouched by it");
    check(j.history().length === 1, "it is not in the stream at all");
    check(pushes === 1, "and nobody is told: a dropped entry is not news");

    hop.emit("down", { cause: "closed-by-us", epoch: 2 });
    check(j.fold().hop.value === "down", "the same generation may move on");
    check(j.fold().hop.epoch === 2, "carrying its generation");

    hop.emit("dialing", { epoch: 3 });
    check(j.fold().hop.value === "dialing", "and a new generation takes over");
    check(hop.emit("up", { epoch: 2 }).stale === true, "after which the old one is stale forever");
    check(j.fold().hop.value === "dialing", "the new hop was not overwritten by the dead one's opinion");
  }

  // ---- 5b. route: two listeners in one channel, each with its own generation ----
  {
    const j = createJournal({ of: "slot-1" });
    const fwd = j.writer("forward");
    check(refusal(() => fwd.emit("listening", { ident: { target: "session" } })) === "journal:no-identity",
      "a listening route must name where it listens");
    check(refusal(() => fwd.emit("closed", { ident: {} })) === "journal:no-identity",
      "a closed route must name which listener closed");
    check(refusal(() => fwd.emit("listening", { ident: { target: "elsewhere", url: "http://127.0.0.1:1" } })) === "journal:not-a-target",
      "a route is one of the two listeners, not an invented third");
    check(
      refusal(() => fwd.emit("listening", { ident: { target: "supervisor", url: "http://127.0.0.1:1", where: "x" } })) ===
        "journal:not-this-channels",
      "a route names only the listener, its url and the machine"
    );

    const sup = fwd.emit("listening", {
      ident: { target: "supervisor", url: "http://127.0.0.1:40000", via: "me@far:22" },
      cause: "opened",
      epoch: 2,
    });
    const ses = fwd.emit("listening", {
      ident: { target: "session", url: "http://127.0.0.1:40001", via: "me@far:22" },
      cause: "opened",
      epoch: 1,
    });
    check(sup && ses && sup.channel === "route" && ses.channel === "route", "both statements are the route channel");
    const doc = j.fold();
    check(doc.route.supervisor.value === "listening" && doc.route.supervisor.ident.target === "supervisor",
      "the supervisor forward is kept under its target");
    check(doc.route.session.value === "listening" && doc.route.session.ident.url === "http://127.0.0.1:40001",
      "the session forward is kept beside it, not over it");
    check(doc.unheard.join(",") === "viewer,hop,turn,binding,claim", "both listeners stated: nothing of route is unheard");

    // the two generations are independent: closing the session route cannot touch the supervisor's
    const stale = fwd.emit("closed", { cause: "released", ident: { target: "session" }, epoch: 0 });
    check(stale.stale === true && stale.channel === "route:session" && stale.current === 1,
      "an older session route generation is dropped, and names the listener it was about");
    check(doc.route.supervisor.seq === sup.seq, "the other listener is never disturbed by it");
    fwd.emit("closed", { cause: "released", ident: { target: "session" }, epoch: 1 });
    fwd.emit("closed", { cause: "replaced", ident: { target: "supervisor" }, epoch: 2 });
    check(j.fold().route.session.value === "closed" && j.fold().route.session.cause === "released",
      "a released session forward says so");
    check(j.fold().route.supervisor.cause === "replaced", "and a rebound supervisor forward names its replacement");

    // routeGap: the one sentence about binding and its route, read from the fold
    check(routeGap(null) === null, "no document, no gap");
    check(routeGap(j.fold()) === null, "an unbound slot has no gap to report");
    const b = j.writer("session");
    b.emit("bound", { cause: "claimed", ident: { session: "s-9", where: "local" }, epoch: 1 });
    check(routeGap(j.fold()) === "binding is bound for session s-9 and route:session is closed",
      "a bound slot whose session route is closed is a gap, named by the two facts");
    fwd.emit("listening", { cause: "opened", ident: { target: "session", url: "http://127.0.0.1:40001" }, epoch: 2 });
    check(routeGap(j.fold()) === null, "once the session route is listening there is no gap");
    const fresh = createJournal({ of: "slot-2" });
    fresh.writer("session").emit("bound", { cause: "claimed", ident: { session: "s-10", where: "local" }, epoch: 1 });
    check(routeGap(fresh.fold()) === "binding is bound for session s-10 and route:session has not been heard",
      "a silent route is said to be unheard, not called closed");

    // wordsOf / wireWords: a fact quoted in its author's own words, never translated
    check(wordsOf(null) === null, "no entry, no words to quote");
    check(
      wordsOf({ value: "closed", cause: "hop-down", ident: { target: "session" } }) === "closed (hop-down)",
      "a route's words are its act and cause: the target is the line it is stated on, not part of the sentence"
    );
    check(
      wordsOf(j.fold().binding) === "bound (claimed) [session s-9, where local]",
      "the binding's words name the session and the machine it is bound on"
    );
    check(
      wireWords(j.fold()) ===
        "route:supervisor closed (replaced) · route:session listening (opened) [url http://127.0.0.1:40001] · binding bound (claimed) [session s-9, where local]",
      "the wire's words are each HEARD channel in its author's words; an unheard channel is absent, not 'unknown'"
    );
    check(
      wireWords(null) === null && wireWords({}) === null,
      "a document that said nothing about the wire has no words — null, so a caller omits its quotation entirely"
    );
  }

  // ---- 6. a subscriber's crash is not the actor's problem ----
  {
    const j = createJournal({ of: "slot-1" });
    const hop = j.writer("tunnel");
    const seen = [];
    const offCrashy = j.subscribe(() => {
      throw new Error("renderer exploded");
    });
    j.subscribe((doc, entry) => seen.push(entry.value));

    const errors = quietly(() => {
      hop.emit("up", { cause: "opened" });
    });
    check(seen.join(",") === "up", "another subscriber still hears the news");
    check(j.fold().hop.value === "up", "and the entry is in the journal regardless");
    check(errors.length === 1 && String(errors[0][0]).includes("subscriber"), "the failure is reported, not swallowed silently");
    offCrashy();

    const off = j.subscribe(() => seen.push("more"));
    off();
    hop.emit("down", { cause: "closed-by-us" });
    check(!seen.includes("more"), "unsubscribe stops the push");
    check(refusal(() => j.subscribe("nope")) === "journal:not-a-subscriber", "and subscribe takes a function, not a value");
  }

  // ---- 7. the tables are closed at load ----
  {
    // a require-time monkeypatch is how a "temporary" conclusion gets in and
    // stays; the tables are frozen so the only way to add a word is to edit the
    // file, which is where a reviewer will see it
    check(Object.isFrozen(AUTHORS), "the author table is frozen");
    check(Object.isFrozen(VOCABULARY) && Object.isFrozen(VOCABULARY.hop), "the vocabulary is frozen, arrays included");
    check(Object.isFrozen(CAUSES), "the causes are frozen");
    check(Object.isFrozen(IDENTITY), "the identity whitelist is frozen");
    check(Object.isFrozen(TURN_STATUS), "and the log's statuses are frozen");

    let refused = false;
    try {
      VOCABULARY.hop.push("lost");
    } catch (e) {
      refused = true;
    }
    check(refused && VOCABULARY.hop.indexOf("lost") < 0, "a conclusion cannot be pushed into the vocabulary");
  }

  // ---- 8. the document is what ships, not a re-print ----
  {
    // the source and the emitted module must agree about who may speak; the
    // freshness check lives in tests/host-built.test.js
    const fs = require("fs");
    const path = require("path");
    const src = fs.readFileSync(path.join(__dirname, "..", "ui", "src", "host", "journal.ts"), "utf8");
    check(/const AUTHORS = \{/.test(src), "the source still declares the author table as data");
    check(/module\.exports = \{ AUTHORS/.test(src), "and exports it the way every host module does");
    check(!/^export /m.test(src), "with no ES export syntax (the host build is CommonJS)");
  }

  summary("journal");
}

main();
