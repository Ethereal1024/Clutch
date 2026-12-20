// GENERATED FILE — do not edit; edit src/host/outage.ts and run `npm run build:host`.
// source sha256: 0e762406287f433581cefe21cc76d35171e32c015498bce8eb2e641ca88d872b

"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
// "The session could not be reached" is ONE sentence, with ONE recovery — for
// every shell that owns a run bridge.
//
// Two shells drive the loop: the desktop (ui/src/host/main.ts, over ipcMain) and
// the phone (android/host/src/android-host.ts, over the bridge server). Each
// keeps its own copy of the run bridge because the transports differ, but this
// part must not be copied: it is the difference between a network failure and a
// failed turn.
//
// It was copied once, and the copy is what the fourth field test read. 0.2.14
// taught the DESKTOP shell to re-bind the claim and resume an open turn after a
// platform freeze (field report: two freezes, 8m 57s and 6m 37s, both answered
// `run failed: fetch failed`); the phone — the machine the report came from —
// still answered the bare sentence, because its bridge had no such branch. The
// log of 2026-12-09 19:41:24Z is that difference: `[run] run failed: fetch
// failed` in the tunnel log (android-host.ts's own `run` catch) with not one
// `re-binding and resuming the turn` anywhere, on an APK built from the release
// that had the fix. So it lives here, both shells require it, and the test
// (tests/run-unreachable-test.js) drives THIS source: a shell that grows another
// spelling of "could not reach it" is the bug this file prevents.
//
// The three pieces below are the ones the two shells must agree about:
//   * unreachableSession — what a transport failure looks like (vs the session's
//     own verdict: a status, or a code the loop set);
//   * classifyFailure — the answer the page gets for it (`no_session`), and the
//     dead forward dropped so the next claim does not hand the same port back;
//   * redriveAfterOutage — the recovery for a turn that was already OPEN when the
//     session was reaped: drop the forward, re-bind the claim, and CONTINUE the
//     turn instead of burying it. A claim the hop refuses (it is between forwards)
//     is waited out like the hop itself, and a base replaced under an attempt is
//     claimed again — neither is a verdict about the turn.
const mirrors = require("./mirrors");
// the one answer to "was that silence mine?" — a deadline that expires while the
// process was not running did not expire (see untilServing and loop-watch)
const loopWatch = require("./loop-watch");
// the one sentence about "bound, and its session route is not listening" — read
// from the same fold this recovery waits on, so the log names the two facts
// instead of guessing a cause — and the authors' own words for the wire, which
// every sentence about somebody else's fact quotes (see wireQuote/withWire)
const { routeGap, wireWords } = require("./journal");
// the socket's own codes count as "could not reach it" wherever they arrive: the
// list lives in ui/mirrors.js beside the classifier that needs the same
// distinction, so the two cannot disagree about what a socket failure looks like.
const { NET_CODES, looksLikeNetwork } = mirrors;
// ---- a fact about the wire is QUOTED, never paraphrased -----------------------
//
// This recovery performs two acts of its own — it waits, and it resumes (or does
// not) — and those it states in its own voice. Everything it says about the hop,
// the forward or the binding is somebody else's fact, and the module that owns
// that fact has already put it into words (journal.wireWords). So the rule here
// is mechanical: the sentence says what THIS module did, and the parens beside it
// carry the authors' words. That is how "the session it was using was reaped"
// (a conclusion no actor ever wrote) stops being expressible in this file: no
// sentence below names a cause the document did not state.
function wireQuote(journal) {
    try {
        const doc = journal && typeof journal.fold === "function" ? journal.fold() : null;
        return wireWords(doc);
    }
    catch (e) {
        return null; // a document that cannot answer is not a fact about the wire
    }
}
function withWire(sentence, journal) {
    const said = wireQuote(journal);
    return said ? `${sentence} (${said})` : sentence;
}
// A failure with no HTTP status and no code the loop invented is a failure to
// REACH the session, not a verdict about the turn. undici says only "fetch
// failed" and hangs the socket's own words off `cause`; a shell that wrapped one
// may hand the code itself, and `ECONNREFUSED` is not an answer about this turn —
// it is the forward's far side not being there.
function unreachableSession(err) {
    if (!err)
        return false;
    if (err.status)
        return false;
    if (err.code)
        return NET_CODES.has(err.code);
    // nothing structured: the class of failure has to come from the sentence, and
    // that is the one case this classifier is for
    return looksLikeNetwork(err);
}
// What to do with the turn once its session has been re-bound after an outage.
//
// The loop's two entry points are not interchangeable on an open turn: `run(task)`
// writes the task as the turn's NEXT user_message (ui/src/host/run.ts run()), so
// re-asking after a mid-turn outage would put the reader's sentence on the log a
// second time. `drive()` continues whatever the log holds open, and is exactly
// the move the page already makes by hand ("继续"). The fold is the authority on
// which one applies: `state()` answers the phase, and any phase that is not
// "idle" is a turn that is still open on the log.
function resumeMove(state) {
    const phase = state && state.phase;
    if (typeof phase !== "string")
        return null; // no answer is not an answer
    return phase === "idle" ? "run" : "drive";
}
// The answer a failed send gets. `where` is the shell's: a function that drops
// this slot's dead forward, a function that writes the shell's log line, and the
// slot's journal so the line quotes what the wire's authors said instead of
// describing the socket in the classifier's own words.
//
//   * a transport failure → `no_session`, and the claim's dead forward is
//     dropped so the next claim re-binds the SAME session through the live hop
//     instead of handing this dead port back;
//   * anything else (a status, or a code the loop set — project_mismatch,
//     run_elsewhere, run_active) is the session's own verdict and keeps its word.
function classifyFailure(err, where) {
    const error = String((err && err.message) || err);
    if (unreachableSession(err)) {
        if (where && typeof where.dropForward === "function") {
            try {
                where.dropForward();
            }
            catch (e) {
                /* a forward that cannot be dropped changes the next claim, not this answer */
            }
        }
        if (where && typeof where.say === "function") {
            where.say(withWire(`the session could not be reached: ${error}`, where && where.journal));
        }
        return { ok: false, error, code: "no_session", owner: null };
    }
    return { ok: false, error, code: (err && err.code) || null, owner: (err && err.owner) || null };
}
// A span this fresh is the outage being recovered from (the watcher's last span
// ended within this window of the failure, so the freeze IS the explanation).
const RECENT_SPAN_MS = 120_000;
// How long the recovery waits for the WIRE before it gives up on it. It is ONE
// redial's own budget: the wire this waits for is an attempt already in flight,
// and an attempt that gets no answer for 120 s is the one the ladder abandons
// (ui/src/host/tunnel-connect.ts). The tenth field report is what a shorter wait
// costs — after a 4 m 28 s freeze the ladder's next attempt began on resume and
// the hop was serving 56 s later, while the 30 s wait this used to be had already
// given up 28 s before it. This is still not a budget for the far machine's
// health, which the claim's own deadline keeps.
const HOP_PATIENCE_MS = 120_000;
// How much of the span since `from` the host spent NOT RUNNING — 0 without a
// watcher, because no evidence is not evidence of a freeze. Every deadline in
// this module is measured in ENGINE time for the tenth field report's reason: a
// budget that ran out while the process was not running did not run out.
function heldSince(loop, from) {
    let ms = 0;
    try {
        if (loop && typeof loop.suspendedSince === "function")
            ms = Number(loop.suspendedSince(from)) || 0;
    }
    catch (e) {
        ms = 0; // a watcher that cannot answer gives back nothing
    }
    return ms > 0 ? ms : 0;
}
// ---- the wire, as the slot's OWN document says it ------------------------------
//
// This recovery used to ASK the shell's endpoint (the executor's `status().active`)
// and, when the answer was no, ask again every 500 ms — and then poll the claim the
// same way. Both were a bystander narrating. The module that knows a listener has come
// back is the forward that opened it, and it already says so: `route` for the two
// listeners, `hop` for the socket under them, `binding` for the machine the
// session is on. So the waits below SUBSCRIBE to the slot's journal and wake on
// its facts; the only timer left is the deadline itself.
//
// Three answers, not two: `true` = the document says there is a way to the
// session's supervisor; `false` = it says there is not (a hop down or dialling, a
// supervisor route closed); `null` = nobody has spoken about it. No evidence is
// not evidence of an outage, so `null` is never waited on.
function wireState(doc) {
    if (!doc)
        return null;
    const binding = doc.binding;
    const where = binding && binding.ident && binding.ident.where;
    // this machine has no hop to be down: its session listens on its own loopback,
    // and the identity forward states that route (ui/src/host/executors.ts)
    if (binding && binding.value === "bound" && where === "local")
        return true;
    const hop = doc.hop;
    if (hop && hop.value === "up")
        return true;
    // `dialing` is an act of this hop, not the existence of a socket object: while
    // it is being dialled or is down, a claim would be refused for that alone
    if (hop && (hop.value === "down" || hop.value === "dialing"))
        return false;
    const sup = doc.route && doc.route.supervisor;
    if (sup && sup.value === "listening")
        return true;
    if (sup && sup.value === "closed")
        return false;
    return null;
}
// The wire's IDENTITY — what the document says about the way to this session's
// machine, without the slot's own forward. `route:session` is deliberately out:
// that listener is opened by the claim this recovery is asking for, so counting
// it would make every refused attempt look like news and turn the wait into a
// spin. A change HERE (a hop up, a supervisor route reopened, the binding naming
// another machine) is the one thing worth asking the claim again for.
function wireSignature(doc) {
    const d = doc || {};
    const part = (entry) => entry ? `${entry.value}:${(entry.ident && (entry.ident.detail || entry.ident.url || entry.ident.where)) || ""}` : "-";
    return [part(d.hop), part(d.route && d.route.supervisor), part(d.binding)].join("|");
}
// Wait until the document says something that `wake` accepts, or the budget is
// spent. ONE subscription, ONE deadline timer, no polling: `journal.subscribe`
// fires on every accepted fact, `loop.onGap` gives the frozen span back the
// moment the process runs again, and the timer is the deadline itself. Answers
// `true` when a fact woke it and `false` when the budget ran out.
//
// `sayGap` is the caller's log line for a span the host was not running for; the
// deadline is ENGINE time for the tenth field report's reason (see heldSince).
function waitForFact(journal, wake, loop, startedAt, budgetMs, sayGap) {
    return new Promise((resolve) => {
        let done = false;
        let timer = null;
        let unsub = null;
        let unsubGap = null;
        let given = 0;
        const held = () => heldSince(loop, startedAt);
        const fold = () => {
            try {
                return journal && typeof journal.fold === "function" ? journal.fold() : null;
            }
            catch (e) {
                return null; // a document that cannot answer says nothing new
            }
        };
        const noteGap = () => {
            if (!sayGap)
                return;
            const back = held();
            if (back > given) {
                // only the part just given back, and in the same words every other
                // deadline in the host uses for a span it did not cause
                sayGap(`the engine was not running for ${loopWatch.describe(back - given)} of the wait: the wire gets that time back`);
                given = back;
            }
        };
        const finish = (ok) => {
            if (done)
                return;
            done = true;
            if (timer)
                clearTimeout(timer);
            if (unsub) {
                try {
                    unsub();
                }
                catch (e) {
                    /* a subscription that cannot be dropped is not the wait's verdict */
                }
            }
            if (unsubGap) {
                try {
                    unsubGap();
                }
                catch (e) {
                    /* same */
                }
            }
            resolve(ok);
        };
        // the deadline, re-armed with the span a freeze gave back. NOT unref'd: this
        // timer is a pending recovery's clock, not a background poll — a process that
        // dropped it would drop the turn it is waiting for.
        const arm = () => {
            if (done)
                return;
            if (timer)
                clearTimeout(timer);
            noteGap();
            const left = startedAt + budgetMs + held() - Date.now();
            if (left <= 0) {
                finish(false);
                return;
            }
            timer = setTimeout(arm, Math.ceil(left));
        };
        if (journal && typeof journal.subscribe === "function") {
            try {
                unsub = journal.subscribe((doc) => {
                    if (done)
                        return;
                    let woken = false;
                    try {
                        woken = !!wake(doc || fold());
                    }
                    catch (e) {
                        woken = false; // a fact that cannot be read is not a reason to give up
                    }
                    if (woken)
                        finish(true);
                });
            }
            catch (e) {
                unsub = null;
            }
        }
        if (loop && typeof loop.onGap === "function") {
            try {
                unsubGap = loop.onGap(() => {
                    if (!done)
                        arm(); // a frozen deadline did not expire: re-arm it
                });
            }
            catch (e) {
                unsubGap = null;
            }
        }
        // A fact may have arrived between the caller's look and this subscription (a
        // `rebase` was awaited in between): read the document ONCE more, then wait.
        let wokeNow = false;
        try {
            wokeNow = !!wake(fold());
        }
        catch (e) {
            wokeNow = false;
        }
        if (wokeNow)
            finish(true);
        else
            arm();
    });
}
// Wait for the hop to serve again, or say that it did not. A shell with no
// document to read gets the old behaviour: no wait, one attempt (the claim is the
// ask).
//
// The budget is spent in ENGINE time, not wall time — the tenth field report is
// why. 2026-12-13 14:21:27Z: `the tunnel is not serving this slot yet; waiting up
// to 30 s` (the app had just come back from a 2 m 21 s freeze and the hop was
// still healing); 14:21:29Z the system froze the app again; 14:25:57Z, two
// seconds after the resume, `the tunnel did not serve this slot again within 30 s;
// the turn was not resumed`, `run failed: GET …/api/log … other side closed` — and
// the hop was serving again at 14:26:54Z. Not one of those 30 s was spent WAITING:
// the deadline expired while the process was not running, and the first look after
// the resume was the only look it ever took. loop-watch already answers the one
// question a timer cannot answer about itself, so this wait now gives back exactly
// the span it was not running for and spends its budget only while it can listen.
async function untilServing(journal, say, loop) {
    if (!journal || typeof journal.fold !== "function" || typeof journal.subscribe !== "function")
        return true;
    let state;
    try {
        state = wireState(journal.fold());
    }
    catch (e) {
        return true; // a document that cannot answer is not evidence of an outage
    }
    // `true` is the wire saying it is there; `null` is nobody having said anything,
    // which is not an outage either. Only a document that positively says "not yet"
    // is waited on.
    if (state !== false)
        return true;
    const seconds = Math.round(HOP_PATIENCE_MS / 1000);
    say(withWire(`the tunnel is not serving this slot yet; waiting up to ${seconds} s for it to come back`, journal));
    const startedAt = Date.now();
    const woke = await waitForFact(journal, (doc) => wireState(doc) === true, loop, startedAt, HOP_PATIENCE_MS, (line) => say(line));
    if (woke) {
        say(withWire("the tunnel is serving again", journal));
        return true;
    }
    say(withWire(`the tunnel did not serve this slot again within ${seconds} s; the turn was not resumed`, journal));
    return false;
}
// The recovery for a turn that was already open when its session was reaped.
//
// A platform freeze longer than the session's lease (agent/api/run_state.py,
// 120 s) ends the far session while the forward still accepts connections: the
// first request after the freeze meets a port whose far side is gone, is answered
// at once ("fetch failed"), so there is no silence to charge to the platform and
// nothing for loop-watch to re-arm. What there is, is a recovery the host
// already knows: drop the dead forward, re-bind the claim to a live session, and
// drive the turn the log still holds open.
//
// ONE claim per attempt, and only for a transport failure: a repair that retried
// freely would keep a turn waiting on a device that may not come back at all, and
// an answer carrying a status is the session's verdict about the turn — re-driving
// that would put a second wheel on somebody else's work. There are exactly TWO
// attempts, and the second one is for a failure of the WIRE under the first (a
// forward replaced by a newer dial, which is not evidence about the turn either).
//
// But the WIRE is not the repair, and that distinction is the second field
// report this module answers (2026-12-10, a phone, 0.2.14 installed):
//
//   [hop] ok                           04:44:48.054Z  last healthy line
//   ...                                              22 s with no hop at all
//   [run] run failed: fetch failed     04:45:10.403Z  <- the turn dies here
//   [connect] OK url=…                 04:45:12.711Z  the hop is serving again
//   [ladder] slot … re-bound           04:45:13.523Z  (a new forward, 3 s later)
//
// A claim made at 04:45:10.4 is refused ("the tunnel is not up") because the
// ladder's redial is still in flight — so a recovery that rebased at once would
// hand the user the same `fetch failed` the outage did, 2 s before the wire came
// back. `journal` is the gate for that: the slot's own document says when its hop
// is up and its supervisor route is listening, so the rebase waits for that FACT,
// bounded, without ever retrying the claim itself.
//
// The shell supplies the things only it knows:
//   say(line)          one tunnel-log body, already prefixed with `[run] slot …:`
//   watch              its loop watcher (ui/loop-watch.js), for the span's words
//   dropForward()      drop this slot's dead forward (host-core dropSlotForward)
//   rebase()           re-bind the claim, answering the new base URL or null
//   ensure(payload)    build/reuse an instance on that base ({inst} or {error})
//   journal            this slot's fact document (host-core journalFor): the wire
//                      says when it is back, so nothing here has to ask
async function redriveAfterOutage(opts) {
    const { err, payload, inst, watch, say, dropForward, rebase, ensure, journal } = opts;
    if (!unreachableSession(err))
        return null;
    // The failure that brought us here was painted `error` on the page (the run
    // host's own status before the error was handed up). Recovery is still the
    // SAME turn, so say `running` again while it re-binds: otherwise the Stop
    // button falls back to Run mid-recovery, and the next press meets
    // `run_active` or starts a second wheel.
    const sayRunning = (i) => {
        try {
            if (i && i.run && typeof i.run.status === "function")
                i.run.status("running");
        }
        catch (e) {
            /* display only: an instance without a status helper still recovers */
        }
    };
    sayRunning(inst);
    // name the platform when the watcher can: a sentence that says "the engine was
    // not running for 6m 37s" is the difference between a mystery and a fact. What
    // happened to the far session in that span is NOT this file's to say — the
    // session, the binding and the forward say it themselves, in the quotation the
    // sentence ends with (withWire).
    let why = `the session answered nothing (${(err && err.message) || err})`;
    try {
        const spans = watch && typeof watch.shared === "function" ? watch.shared().spans() : [];
        const last = spans && spans.length ? spans[spans.length - 1] : null;
        if (last && Date.now() - last.to <= RECENT_SPAN_MS) {
            why = `the engine was not running for ${watch.describe(last.ms)}`;
        }
    }
    catch (e) {
        /* a watcher that cannot answer changes the wording, not the recovery */
    }
    say(withWire(`${why}; re-binding and resuming the turn`, journal));
    // The old instance must not look like a live driver to the builder: it is
    // driving a session that is gone, and both shells' builders REUSE a driving
    // instance instead of rebuilding it on the new base.
    if (inst)
        inst.driving = false;
    dropForward();
    // ...and the wire may still be re-dialing: the claim would be refused for that
    // reason alone, which is not the turn's verdict. Wait for the fact that says it
    // is back (bounded), then make the ONE claim.
    if (!(await untilServing(journal, say, watch)))
        return null;
    // A base this recovery may drive on. `rebase()` answers `null` for a reason that
    // belongs to the WIRE and not to the turn: the slot's claim was refused because
    // the hop serving it is between forwards — the ladder's own re-dial, or the
    // bootstrap's forward that comes up seconds after a resume. Believing the first
    // `null` is what the thirteenth field test cost (2026-12-14T08:27:45Z): an
    // 18 m 53 s freeze ended with the session reaped, the claim answered "no-route"
    // 0.1 s after the resume, the repair gave up — and the forward the bootstrap
    // opened at 08:27:55 was ten seconds away. The page drew "the session could not
    // be reached" over a turn that was drivable again before the user had let go of
    // the screen. So a refused claim is WAITED OUT.
    //
    // Waited out on a FACT, not on a clock: the document in `journal` is where the
    // wire says it moved (a hop up, a supervisor route reopened, the binding naming
    // another machine), so this is ONE subscription plus ONE deadline, and the claim
    // is asked again only when the wire has something new to say. `route:session` is
    // deliberately out of that signature (wireSignature): that listener is what this
    // claim opens, so counting it would make every refusal look like news and turn
    // the wait into a spin.
    const seconds = Math.round(HOP_PATIENCE_MS / 1000);
    const canListen = !!(journal && typeof journal.fold === "function" && typeof journal.subscribe === "function");
    const signature = () => {
        try {
            return wireSignature(journal.fold());
        }
        catch (e) {
            return "-"; // a document that cannot answer is not news either
        }
    };
    const claimBase = async () => {
        const startedAt = Date.now();
        for (;;) {
            const before = canListen ? signature() : null;
            let answered = null;
            try {
                answered = await rebase();
            }
            catch (e) {
                answered = null; // a claim that threw answered nothing either
            }
            if (answered)
                return answered;
            // a fact landed WHILE the claim was in flight: the refusal is about a wire
            // that no longer exists, so ask again at once instead of waiting for news
            // that has already arrived
            if (canListen && signature() !== before)
                continue;
            if (!canListen) {
                // no document to read: the ask IS the answer, and asking again on a clock
                // is the polling this recovery exists to delete
                say(`the tunnel did not hand this slot a session within ${seconds} s; the turn was not resumed`);
                return null;
            }
            const woke = await waitForFact(journal, (doc) => wireSignature(doc) !== before, watch, startedAt, HOP_PATIENCE_MS, (line) => say(line));
            if (!woke) {
                // the fold names the two facts instead of guessing a cause: bound, and its
                // session route not listening (journal.routeGap) — or, when that gap is
                // not the shape of it, the authors' own words about the wire (wireWords)
                let gap = "";
                try {
                    const said = routeGap(journal.fold()) || wireWords(journal.fold());
                    if (said)
                        gap = ` (${said})`;
                }
                catch (e) {
                    gap = "";
                }
                say(`the tunnel did not hand this slot a session within ${seconds} s; the turn was not resumed` + gap);
                return null;
            }
        }
    };
    // ONE claim per attempt: an instance on the slot's current base, the log's own
    // move, and the drive. It is a closure because the attempt can be made TWICE —
    // for exactly one reason, below — and never with a different question.
    const attempt = async () => {
        const got = await ensure(payload);
        if (!got || !got.inst) {
            // no base was handed back at all: the CLAIM was refused, which is the wire's
            // answer about this endpoint and never a verdict about the turn. Marked so
            // the second chance happens and so the log does not call it a moved forward.
            const refused = new Error((got && got.error) || "the slot has no session to drive");
            refused.claim = true;
            throw refused;
        }
        const fresh = got.inst;
        fresh.driving = true;
        try {
            const move = resumeMove(await fresh.run.state());
            const asked = String((payload && payload.task) || "");
            // a turn that is gone from the log has nothing to drive, and re-asking is
            // only this caller's move when it has the words to ask with
            if (!move || (move === "run" && !asked))
                return null;
            sayRunning(fresh);
            const result = move === "drive" ? await fresh.run.drive() : await fresh.run.run(asked);
            say("the turn was resumed after the outage");
            return { ok: true, result };
        }
        catch (e) {
            // the WIRE again, not the session's verdict: the caller below is the only
            // one allowed to decide, and it decides exactly one more attempt
            if (unreachableSession(e))
                throw e;
            say(`the turn could not be resumed (${(e && e.message) || e})`);
            return null;
        }
        finally {
            fresh.driving = false;
        }
    };
    try {
        if (!(await claimBase()))
            return null;
        return await attempt();
    }
    catch (e) {
        // Two things can end an attempt on the wire, and they are not the same fact.
        //   * a base that was replaced UNDER it — the ladder's own re-dial re-bound the
        //     slot a few seconds into the recovery and closed the forward it held (the
        //     twelfth field test, 2026-12-14T07:14:08Z: the resume wrote to a port that
        //     refused the connection 6 ms later, and the page drew the connection-lost
        //     dialog for a session that was serving);
        //   * a claim that was refused again after the wait — the hop came back but
        //     the slot's endpoint would not take a claim through it (the thirteenth).
        // Neither is the turn's verdict: a port that refuses a connection never carried
        // this turn, and a claim nobody answered decided nothing about it. WHO moved
        // the forward is not this file's to guess (it used to name another dial as the
        // cause): the line quotes the error and the wire's own authors (withWire) and
        // asks for a fresh base.
        say(withWire((e && e.claim
            ? `the slot's claim was still refused under the turn: `
            : `the session could not be reached under the turn: `) +
            `${(e && e.message) || e}`, journal));
    }
    // The second attempt claims again — both shells' `ensure` resolves the slot's
    // CURRENT base first (ensureSlotBackend), so it is handed the live forward
    // instead of the one this attempt lost. Nothing is dropped here on purpose: what
    // the slot holds now is the forward a newer dial opened, not the dead one.
    try {
        if (!(await claimBase()))
            return null;
        return await attempt();
    }
    catch (e) {
        say(`the turn could not be resumed (${(e && e.message) || e})`);
        return null;
    }
}
module.exports = {
    unreachableSession,
    resumeMove,
    classifyFailure,
    redriveAfterOutage,
    untilServing,
    RECENT_SPAN_MS,
    HOP_PATIENCE_MS,
};
