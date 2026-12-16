// GENERATED FILE — do not edit; edit src/host/journal.ts and run `npm run build:host`.
// source sha256: a857c29ba84e64f3ffebbe0caa089c09decf99381e2bea7ea16a714097514cf3

"use strict";
// The window's facts, AUTHORED — one narrator per fact, and a vocabulary that
// cannot hold a conclusion.
//
// Six things are true of a window at any moment: whether its page is watching,
// whether its hop is up, whether a turn is open, WHICH SESSION it is bound to,
// who holds the .clc write claim, and whether its LOCAL FORWARD is listening.
// Each of them is an ACT somebody performs: the page hides itself, the tunnel
// closes its socket, the loop writes a durable line, the session says its own
// id, the acquirer takes the lock, the forward binds (or closes) a listener. So
// each of them already has an author, and an author knows what it did.
//
// What this tree did instead was let BYSTANDERS narrate: a stream that went
// quiet was read as "the server died" (sse-stream.ts, sseDegrade), a failed
// fetch as "the session is gone" (render-events.ts, connectionLost), a foreign
// OS lock as "another window is running" (stream-view.ts, `claimed`). Two
// narrators of one fact disagree eventually, and a page whose six detectors each
// translate a symptom ends up saying two things that cannot both be true — the
// field report behind this file: "connection lost", then a successful reconnect,
// then "another window is running" on work this very app had been driving.
//
// The fix is not a better aggregator. A document that is synthesised from
// several observations is still an inference, only a tidier one: it chooses
// between narrators instead of removing them. So this file removes them, and it
// does it MECHANICALLY, in three rules a caller cannot break by accident:
//
//   * one author per fact. A channel is written by its author and by nobody
//     else — `writer()` hands out the ONE channel an author owns, so a caller
//     cannot even name another (`hop.emit` cannot write a turn). A fact that has
//     two narrators is a fact whose author was not asked.
//   * the vocabulary is a closed set of ACTS, never of conclusions. There is no
//     "lost", no "dead", no "failed", no "another window", no "unknown" anywhere
//     in it: those are things a bystander concludes, not things an actor does.
//     The one word a closer is allowed is WHICH closer it was — closed by us, by
//     the far end, or by the wire — because that is what it knows.
//   * a fact that was never heard is `null`, and `null` is not a verdict.
//     Silence says nothing about the session; the fold says "I have not been
//     told", and only a transition an actor performed can make a channel say
//     "gone". This is the rule that makes "no keepalive for 45s" impossible to
//     express as a death.
//
// Order is total (`seq`), and the page renders a FOLD of the last entry per
// channel. There is no second opinion left to contradict the first, which is
// what makes the contradiction structural rather than fixed case by case.
//
// `epoch` is the other half of that. An author's asynchronous tail — a callback
// that read session S, a tunnel round that outlived its hop — may land AFTER the
// thing it describes was replaced. Every entry names the generation it is about
// (its epoch), and an entry older than the channel's last generation is DROPPED
// (`{ stale: true }`), never folded: a dead generation writing its opinion over
// the live one is the bug this file exists to make impossible.
//
// What this file is NOT: it holds no IPC, no UI words, no detection, and it is
// not wired to anything yet. It defines what a fact IS, so that the modules
// which own one can only report what they did. That is deliberately the first
// commit of the reform: every later step is then a deletion, not a patch.
//
// One journal per slot, one writer per author:
//
//   const journal = createJournal({ of: slotKey(winId, slotId) });
//   const page = journal.writer("page");            // the `viewer` fact
//   const hop = journal.writer("tunnel");           // the `hop` fact
//   page.emit("away", { cause: "hidden", epoch: 1 });
//   hop.emit("down", { cause: "closed-by-peer", ident: { detail: "ECONNRESET" } });
//   journal.fold()        // -> the document; a channel never heard is `null`
//   journal.subscribe(fn) // -> the push the page renders (a new fold, per entry)
Object.defineProperty(exports, "__esModule", { value: true });
// ---- who may speak, and about what -------------------------------------------
//
// A BIJECTION on purpose: one channel per author and one author per channel. An
// author who finds itself needing a second channel has found a second fact, and
// that fact needs an author. The table is the whole of the design, so it is data
// — a test pins it (tests/journal-authors.test.js) against the temptation to add
// a "convenience" channel later.
const AUTHORS = {
    viewer: "page", // the page hides and shows itself (visibilitychange/freeze/pagehide)
    hop: "tunnel", // the tunnel dials, opens and closes its own socket
    turn: "loop", // the loop writes the durable line that opens and closes a turn
    binding: "session", // the session says which session it is, in band
    claim: "lock", // the acquirer of the .clc write claim says it took it
    route: "forward", // the local forward binds and closes its listener
};
const CHANNELS = Object.keys(AUTHORS).map((channel) => ({
    channel,
    author: AUTHORS[channel],
}));
// ---- what an author may say --------------------------------------------------
//
// Only acts. Every value below is something its author DOES or CHECKS the state
// of by doing it; none of them is a statement about anybody else's health. That
// is why "down" is a value and "lost" is not, "unbound" is a value and "dead" is
// not, and why a page that cannot hear has nothing to emit at all.
const VOCABULARY = {
    viewer: ["watching", "away"],
    hop: ["dialing", "up", "down"],
    turn: ["opened", "stepped", "closed"],
    binding: ["bound", "unbound"],
    claim: ["acquired", "released"],
    route: ["listening", "closed"],
};
// The closer's own answer to "who closed it" — the only question a socket's
// owner can answer, and the reason a bystander never has to guess whether an
// outage was the far side restarting or the wire going away.
const CAUSES = {
    viewer: ["shown", "hidden", "frozen", "resumed", "unloaded", "restored"],
    hop: ["opened", "closed-by-us", "closed-by-peer", "closed-by-wire"],
    turn: ["user_message", "step", "final"],
    binding: ["claimed", "replaced", "released"],
    claim: ["run", "released", "expired"],
    // opened / released (its owner let it go) / replaced (a rebind put a new
    // listener on the same port) / hop-down (the hop ended and took it with it)
    route: ["opened", "released", "replaced", "hop-down"],
};
// The identities an entry may carry, per channel — and no others. A claim that
// names no session cannot be written (`claim.acquired` without `session` throws),
// which is the whole of "who holds this file" being answerable instead of
// argued about: today the record names a PROCESS (host, pid, start) and the
// client's verdict table tries to turn it into a window. A session id is a fact;
// a pid on a machine is a witness.
const IDENTITY = {
    viewer: [],
    hop: ["where", "detail"],
    turn: ["status"], // the durable `final`'s own word, quoted
    binding: ["session", "where"],
    claim: ["session", "slot", "project"],
    // which listener (supervisor | session), the local url it serves, and the
    // machine (tunnelId) it reaches — "listening where" without a verdict
    route: ["target", "url", "via"],
};
// The turn's ending as the log writes it (agent/events.py FinalEvent.status).
// Quoted, never invented: this file may not decide that a turn failed.
const TURN_STATUS = ["completed", "error", "aborted"];
// The two listeners a route channel holds at once: the hop's supervisor forward
// and each slot's session forward. They have two lifetimes — a rebind replaces
// the first, releasing a claim closes the second — so the document keeps one
// statement per target instead of letting the newer one erase the older one.
const ROUTE_TARGETS = ["supervisor", "session"];
// the identities each act must carry, so the missing one is impossible to forget
const REQUIRED = {
    "binding:bound": ["session"],
    "claim:acquired": ["session", "project"],
    "turn:closed": ["status"],
    "route:listening": ["target", "url"],
    "route:closed": ["target"],
};
// The tables ARE the design, so they are closed at load: without this a module
// that requires the journal early could add the very conclusion the vocabulary
// was built to forbid (`VOCABULARY.hop.push("lost")`) and every later reader
// would inherit it. A "temporary" entry added that way is how the old tree grew
// its six detectors.
Object.freeze(ROUTE_TARGETS);
for (const table of [AUTHORS, VOCABULARY, CAUSES, IDENTITY, REQUIRED, TURN_STATUS]) {
    Object.freeze(table);
    for (const value of Object.values(table)) {
        if (Array.isArray(value))
            Object.freeze(value);
    }
}
function fail(code, message) {
    const e = new Error("journal: " + message);
    e.code = "journal:" + code;
    return e;
}
function assertAct(channel, value, cause, ident) {
    if (typeof value !== "string" || VOCABULARY[channel].indexOf(value) < 0) {
        throw fail("not-an-act", `"${String(value)}" is not something ${AUTHORS[channel]} can do to ${channel} ` +
            `(acts: ${VOCABULARY[channel].join(", ")}) — a conclusion is not an act`);
    }
    if (cause != null && CAUSES[channel].indexOf(cause) < 0) {
        throw fail("not-a-cause", `"${String(cause)}" is not a cause ${AUTHORS[channel]} can name ` +
            `(causes: ${CAUSES[channel].join(", ")})`);
    }
    if (ident) {
        for (const key of Object.keys(ident)) {
            if (IDENTITY[channel].indexOf(key) < 0) {
                throw fail("not-this-channels", `"${key}" is not an identity of ${channel} (identity: ${IDENTITY[channel].join(", ") || "none"})`);
            }
        }
    }
    if (channel === "turn" && value === "closed") {
        const status = ident && ident.status;
        if (TURN_STATUS.indexOf(status) < 0) {
            throw fail("not-a-status", `a closed turn quotes the log's final (${TURN_STATUS.join(", ")})`);
        }
    }
    const need = REQUIRED[channel + ":" + value] || [];
    for (const key of need) {
        if (!ident || ident[key] == null || ident[key] === "") {
            throw fail("no-identity", `"${value}" on ${channel} must name its ${key}`);
        }
    }
    if (channel === "route" && ROUTE_TARGETS.indexOf(ident && ident.target) < 0) {
        throw fail("not-a-target", `a route is one of ${ROUTE_TARGETS.join(", ")}, not "${String(ident && ident.target)}"`);
    }
}
// ---- the journal: an append-only total order, and a fold ----------------------
//
// `now` is injectable because a test that cannot pin the clock cannot pin the
// document. Nothing else here is configurable: the author table, the vocabularies
// and the fold are the module's own, and a caller that could swap them would be
// building a second journal beside this one.
function createJournal(opts = {}) {
    const of = typeof opts.of === "string" ? opts.of : "";
    const now = typeof opts.now === "function" ? opts.now : () => Date.now();
    const entries = [];
    const last = new Map(); // channel -> its newest accepted entry
    const epochs = new Map(); // channel -> the generation being described
    const subscribers = new Set();
    let seq = 0;
    // one channel, one author, one generation — and stale entries are dropped, not
    // folded: an answer about a session that was replaced must not overwrite the
    // session that replaced it.
    function emit(author, channel, value, o = {}) {
        if (AUTHORS[channel] !== author) {
            throw fail("not-this-author", `${author} does not speak for ${channel}`);
        }
        const ident = o.ident || null;
        assertAct(channel, value, o.cause, ident);
        // `route` is one channel with two listeners (the hop's supervisor forward and
        // each slot's session forward): both live in the same document, keyed by the
        // target the author names, so one closing never erases the other's statement
        const key = channel === "route" ? "route:" + ident.target : channel;
        const epoch = Number.isInteger(o.epoch) ? o.epoch : epochs.get(key) || 0;
        const current = epochs.get(key) || 0;
        if (epoch < current)
            return { stale: true, channel: key, epoch, current };
        if (epoch > current)
            epochs.set(key, epoch);
        seq += 1;
        const entry = Object.freeze({
            seq,
            at: now(),
            of,
            author,
            channel,
            value,
            cause: o.cause == null ? null : String(o.cause),
            ident: ident ? Object.freeze(Object.assign({}, ident)) : null,
            epoch,
        });
        entries.push(entry);
        last.set(key, entry);
        const doc = fold();
        for (const fn of Array.from(subscribers)) {
            try {
                fn(doc, entry);
            }
            catch (e) {
                // a subscriber's bug is not the actor's problem: the socket that just
                // closed, or the page that just hid itself, must not be unwound by a
                // renderer that crashed while painting the news
                console.error("[journal] subscriber failed:", (e && e.message) || e);
            }
        }
        return entry;
    }
    // The capability an author gets. It names its author and carries the ONE
    // channel that author owns, so "write somebody else's fact" has no spelling:
    // there is no channel argument to pass.
    function writer(author) {
        const channel = CHANNELS.find((c) => c.author === author);
        if (!channel) {
            throw fail("not-an-author", `"${String(author)}" is not an author (${CHANNELS.map((c) => c.author).join(", ")})`);
        }
        return Object.freeze({
            author,
            channel: channel.channel,
            emit: (value, o) => emit(author, channel.channel, value, o || {}),
        });
    }
    // The document the page renders: the last accepted entry per channel, and the
    // channels that have never been heard as `null`. `unheard` is the absence
    // stated out loud, so a projection can say "I have not been told" instead of
    // inventing a negative.
    function fold() {
        const doc = { of, seq, at: entries.length ? entries[entries.length - 1].at : 0, unheard: [] };
        for (const c of CHANNELS) {
            if (c.channel === "route") {
                const routes = {};
                for (const target of ROUTE_TARGETS) {
                    const entry = last.get("route:" + target);
                    routes[target] = entry || null;
                    if (!entry)
                        doc.unheard.push("route:" + target);
                }
                doc.route = Object.freeze(routes);
                continue;
            }
            const entry = last.get(c.channel);
            doc[c.channel] = entry || null;
            if (!entry)
                doc.unheard.push(c.channel);
        }
        return doc;
    }
    function subscribe(fn) {
        if (typeof fn !== "function")
            throw fail("not-a-subscriber", "subscribe takes a function");
        subscribers.add(fn);
        return () => subscribers.delete(fn);
    }
    return {
        of,
        writer,
        fold,
        subscribe,
        // read-only, for tests and for a re-connect that owes a page the whole
        // document rather than the last entry
        history: () => entries.slice(),
    };
}
// The gap between two authors, stated as what it is: the session says this
// window is BOUND, and the forward that is supposed to carry it has not said its
// session route is listening. This is a sentence about what has NOT been said —
// never a verdict about the session — and it is a pure reading of the document,
// so a caller that needs "is this slot bound without a route?" asks the fold
// itself instead of re-reading `binding` and `route` in its own way.
function routeGap(doc) {
    if (!doc)
        return null;
    const binding = doc.binding;
    if (!binding || binding.value !== "bound")
        return null;
    const route = doc.route && doc.route.session ? doc.route.session : null;
    if (route && route.value === "listening")
        return null;
    const id = binding.ident && binding.ident.session ? " for session " + binding.ident.session : "";
    if (!route)
        return "binding is bound" + id + " and route:session has not been heard";
    return "binding is bound" + id + " and route:session is " + route.value;
}
// ---- the author's own words, quoted ------------------------------------------
//
// A fact is an act its author performed, and its author already knows how to say
// it: the value it used, the cause it named, and the "which one" a reader needs
// to tell two acts apart (which session, which machine, which listener at which
// url). That is the whole of a fact's sentence. So a bystander that has to mention
// the fact REPEATS these words instead of translating them into a conclusion of
// its own: "the session it was using was reaped" is a translation nobody
// authored, while `binding unbound (released) [session s1]` is the session's own
// word for what happened.
//
// The identity keys are the closed set the journal accepts (IDENTITY), in the
// order a reader needs them. `target` is deliberately absent: a route's target is
// the LINE the fact is stated on (`route:supervisor` / `route:session`), so
// repeating it inside the words would name the listener twice.
function wordsOf(entry) {
    if (!entry || typeof entry.value !== "string")
        return null;
    const ident = entry.ident || {};
    let said = entry.value;
    if (entry.cause)
        said += " (" + entry.cause + ")";
    const bits = [];
    for (const key of ["status", "session", "where", "url", "via", "project", "slot", "detail"]) {
        if (ident[key] != null && ident[key] !== "")
            bits.push(key + " " + ident[key]);
    }
    if (bits.length)
        said += " [" + bits.join(", ") + "]";
    return said;
}
// What the document says about the WIRE, in its authors' own words: the hop, its
// supervisor listener, the slot's session listener, and the binding that names
// the session and the machine it is on. Only channels that have been heard appear
// — a channel nobody spoke about is absent, not "unknown" — and a document with
// none of them answers null, so a caller can omit its quotation entirely instead
// of printing an empty parenthesis.
function wireWords(doc) {
    if (!doc)
        return null;
    const route = doc.route || {};
    const rows = [
        ["hop", doc.hop],
        ["route:supervisor", route.supervisor],
        ["route:session", route.session],
        ["binding", doc.binding],
    ];
    const said = [];
    for (const [channel, entry] of rows) {
        const words = wordsOf(entry);
        if (words)
            said.push(channel + " " + words);
    }
    return said.length ? said.join(" · ") : null;
}
module.exports = { AUTHORS, CHANNELS, VOCABULARY, CAUSES, IDENTITY, REQUIRED, TURN_STATUS, createJournal, routeGap, wordsOf, wireWords };
