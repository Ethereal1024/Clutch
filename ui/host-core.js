// GENERATED FILE — do not edit; edit src/host/host-core.ts and run `npm run build:host`.
// source sha256: 52f3bbac3cea9397b6f0653c03f6a1e637d9d711acfd5f457591d4f1e2e26607

"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
// Session-claim state machine, extracted from the Electron main process (R2)
// so the Android host can drive the exact same logic. Everything platform-
// shaped enters through `deps`; a window handle only needs
// { id, isDestroyed(), send(channel, payload) } — which Electron webContents
// already satisfies, and the Android bridge wraps with its SSE notifier.
//
// deps:
//   executors             the execution endpoints this process can claim on
//                         (ui/executors.ts): this machine and every hop. The
//                         whole of "where does this session run" is one lookup
//                         there — there is no local path and tunnel path here,
//                         only an endpoint that does or cannot serve.
//   log(...args)          => sink (tunnelLog on desktop)
//   sessions              => pure supervisor HTTP client (supervisor-client.js;
//                            injectable so tests can run the machine hermetically)
//   clocks                { forwardMs, claimMs } — the two deadlines this machine
//                         puts on a claim (see forwardWithin / backendClaims).
//                         Injectable ONLY so a test can prove the bound without
//                         waiting out the field's 20 s and 4 min.
const defaultSessions = require("./supervisor-client");
// the one renderer of a failed call's sentence and cause chain (wire.ts): a
// refusal that says "fetch failed" names node, not the machine
const wire = require("./wire");
const { LOCAL_ID } = require("./executors");
const os = require("os");
const procstat = require("./procstat");
const { claimOwner } = require("./claim-owner");
const { createJournal } = require("./journal");
// the one channel the machine itself pushes to the renderer; a healthy
// session overrides the boot placeholder via `backend:base-changed`
const BASE_CHANGED = "backend:base-changed";
function createHostCore(deps) {
    const { executors, log = () => { }, sessions = defaultSessions, clocks = {} } = deps;
    // per-SLOT backend state:
    //   `${winId}::${slotId}` -> {executor, remote, target, sessionId, url, ...}
    //
    // A slot is ONE TAB's session. The supervisor already spawns one agent child
    // per claim, so a second tab is a second process with its own open project and
    // its own run lease — the old multi-window parallelism, keyed by tab instead
    // of by window. An empty slotId is the window's default slot, which keeps
    // single-tab clients (and every call site that predates tabs) working
    // unchanged.
    const windowBackends = new Map();
    const slotKey = (winId, slotId) => (slotId ? `${winId}::${slotId}` : String(winId));
    // ---- the window's facts, AUTHORED (journal.ts) -----------------------------
    //
    // One journal per SLOT, and this file is where it lives — not because the
    // state machine is the most important author, but because this is where a slot
    // is BORN and DIES and it is the only module both shells share (desktop's
    // ui/src/host/main.ts and the Android host). A journal created in a shell's
    // main would leave the phone without one.
    //
    // The four other authors reach their journal through `journalFor` (a slot's
    // own document) or `journalsOnHop` (the tunnel's, which is one socket serving
    // several slots): they write their own channel in their own file, so the scan
    // in tests/journal-authors.test.js can still prove who speaks for what.
    //
    // The push is ONE channel — `journal:fold` — carrying the whole document.
    // The page does not keep a second one (a page-side copy would be the second
    // narrator again, only in the UI); it paints what it was told and says "not
    // heard" for the channels nobody has spoken about yet.
    //
    // `epoch` is the generation of the BINDING: a rebind or a new session bumps
    // it, so an answer about the session that was replaced — an async tail from
    // rebindSessionBackend, a beat's verdict about the row that is gone — is
    // dropped by the journal instead of folded over the live one. It is also why
    // a NEW session's `bound` can never be overwritten by the old one's.
    const journals = new Map(); // slotKey -> { key, winId, slotId, wc, journal, epoch }
    function journalRow(wc, slotId = "") {
        const key = slotKey(wc.id, slotId);
        let row = journals.get(key);
        if (!row) {
            const journal = createJournal({ of: key });
            row = { key, winId: wc.id, slotId: slotId || "", wc, journal, epoch: 0 };
            journal.subscribe((doc, entry) => {
                // one accepted entry, one push: the page paints the document as it is
                // now. A destroyed window is not an error its author has to hear about
                // — the shell's close handler releases the claim that window held.
                const w = row.wc;
                if (!w || (typeof w.isDestroyed === "function" && w.isDestroyed()))
                    return;
                w.send("journal:fold", { slotId: row.slotId, fold: doc, seq: entry.seq });
            });
            journals.set(key, row);
        }
        // the newest handle wins: a reloaded page (or a re-attached webContents) is
        // the one to push to, and a stale handle would push into nothing
        if (wc && !(typeof wc.isDestroyed === "function" && wc.isDestroyed()))
            row.wc = wc;
        return row;
    }
    // The journal for one slot — the seam the other authors are wired through
    // (the shells pass `deps.journalFor`, the tunnel gets it via
    // setJournalSource). Having a journal is not having a fact: an untouched one
    // folds to five `null`s, which is "nothing was said", never "nothing is true".
    function journalFor(wc, slotId = "") {
        if (!wc)
            return null;
        return journalRow(wc, slotId).journal;
    }
    // Is this the machine that record names? The triple tunnelled ids are built
    // from (tunnel-core's tunnelId), compared as values so an executor and a hop
    // announcement need not agree on how they wrote the port.
    function sameTarget(a, b) {
        if (!a || !b)
            return false;
        return (String(a.host || "") === String(b.host || "") &&
            String(a.user || "") === String(b.user || "") &&
            (Number(a.port) || 22) === (Number(b.port) || 22));
    }
    // The journals of the slots riding one MACHINE — the tunnel is ONE socket
    // serving several tabs, so its fact belongs in each of their documents. This
    // hands the tunnel documents, not a vote: the tunnel is still the only author
    // of `hop`.
    //
    // The recipient is the MACHINE, never the URL: after a redial the old URL names
    // the dead port the new listener replaced, so a hop fact filtered by url would
    // reach nobody exactly when it matters (a redial's `up`). `hop.id` is the
    // tunnelId of the state that dialled and `hop.target` is the host it is for;
    // `wb.executor` holds the same key, and `wb.target` the same triple. This is
    // the same rule routeJournals follows, in the same key space.
    function journalsOnHop(hop) {
        const out = [];
        const wanted = !hop ? "" : typeof hop === "string" ? hop : hop.id ? String(hop.id) : "";
        const target = hop && typeof hop === "object" ? hop.target || null : null;
        for (const row of journals.values()) {
            const wb = windowBackends.get(row.key);
            if (!wb || !wb.remote)
                continue;
            if (wanted || target) {
                const sameMachine = (wanted && wb.executor === wanted) || sameTarget(wb.target, target);
                if (!sameMachine)
                    continue;
            }
            out.push(row.journal);
        }
        return out;
    }
    // The journals of the slots riding one MACHINE — the forward author's own
    // recipient list (journal.ts `route`). By executor id, never by URL: after a
    // redial the old URL names the dead port the new listener replaced, so a route
    // fact filtered by url would reach nobody exactly when it matters. `info.via` is
    // the tunnelId of the listener's hop; `wb.executor` holds the same key.
    function routeJournals(info) {
        if (!info || info.target !== "supervisor" || !info.via)
            return [];
        const out = [];
        for (const row of journals.values()) {
            const wb = windowBackends.get(row.key);
            if (!wb || !wb.remote)
                continue;
            if (wb.executor !== info.via)
                continue;
            out.push(row.journal);
        }
        return out;
    }
    // The `session` author's one sentence: WHICH session this slot is bound to.
    //
    // `bound` is written wherever a claim enters `windowBackends` and `unbound`
    // wherever it leaves — never from a timeout, a failed request or a silence.
    // The cause is the one thing this module knows about the move: it claimed the
    // session, replaced the local half of it, or let it go.
    //
    // A row that is parked ASIDE (strandClaim) is not reported: the session is
    // still this slot's session (its id and port name it on that machine), what
    // died is the hop — and the tunnel says that in `hop`, in its own words.
    function speakBinding(wb, value, cause) {
        if (!wb || !wb.wc)
            return;
        const row = journalRow(wb.wc, wb.slotId || "");
        if (value === "bound")
            row.epoch += 1;
        const ident = value === "bound" ? { session: wb.sessionId, where: wb.executor } : null;
        try {
            row.journal.writer("session").emit(value, { cause, ident, epoch: row.epoch });
        }
        catch (e) {
            log(`[journal] slot ${row.key} could not report ${value}: ${(e && e.message) || e}`);
        }
    }
    function bindBackend(key, wb, cause) {
        windowBackends.set(key, wb);
        speakBinding(wb, "bound", cause);
        return wb;
    }
    function unbindBackend(key, wb, cause) {
        windowBackends.delete(key);
        if (!wb || !wb.wc)
            return;
        const row = journals.get(slotKey(wb.winId, wb.slotId || ""));
        // a slot nobody ever spoke about gets no `unbound`: an absence invented here
        // would be a fact with no history, and the fold of a channel nobody spoke is
        // already `null`
        if (row)
            speakBinding(wb, "unbound", cause);
    }
    // per-SLOT execution endpoint:
    //   slotKey -> { kind: "executor", target: {host, user, port} }  a named machine
    //            | { kind: "executor", id: string }                  an endpoint by id
    //
    // A slot with no entry follows the default endpoint — the hop that is serving,
    // else this machine — which is the rule every call site that predates tabs
    // already obeys. A pin is the promise that no OTHER machine's session is an
    // acceptable answer for this slot: the claim is made on the endpoint the pin
    // names, or not at all.
    const slotTargets = new Map();
    // The host's own words for the LAST refusal of a claim on this slot.
    //
    // A claim comes back with no base for five different reasons — no hop is
    // serving the machine, the hop is up but its supervisor is not answering yet, a
    // session that outlived its hop could not be re-bound, the far side refused to
    // start one — and every one of them used to reach the page as a bare null. The
    // page then had to guess a cause, and it guessed the wrong one in the field: a
    // user was told to "connect to it in the file picker" while the picker WAS
    // connected to that machine (the report this field exists for). So the refusal
    // is recorded per slot, read back with slotStatus() (slot:status, the bridge's
    // slotStatus), and cleared the moment a claim succeeds and when a new pin is
    // set — a pin is a new question, not an old answer.
    const slotRefusals = new Map(); // slotKey -> sentence
    function refuse(key, why) {
        slotRefusals.set(key, String(why || ""));
        return null;
    }
    // The endpoint this slot claims on, or null when there is none. `pinned` says
    // whether the slot named it — the difference between "this is where the file
    // is" (a failure is final) and "nothing said, so try the default" (a hop that
    // cannot serve leaves this machine as the honest answer). `pin` is the record
    // itself, for a refusal that has to name the machine the slot asked for.
    function slotExecutor(winId, slotId = "") {
        const pin = slotTargets.get(slotKey(winId, slotId));
        if (pin) {
            const id = executors.resolve(pin);
            return { ex: id ? executors.get(id) : null, pinned: true, pin };
        }
        const id = executors.defaultId();
        return { ex: id ? executors.get(id) : null, pinned: false, pin: null };
    }
    // How a pin is named in a sentence: the machine it names, or the endpoint id.
    function pinLabel(pin) {
        const t = pin && pin.target;
        if (t && t.host)
            return `${t.user ? t.user + "@" : ""}${t.host}:${Number(t.port) || 22}`;
        return pin && pin.id ? String(pin.id) : "the machine this slot names";
    }
    // Set the endpoint for a specific slot. target is:
    //   { kind: "executor", target: {host,user,port} } — the machine the file is on
    //   { kind: "executor", id: string }               — an endpoint, by its id
    //   null | undefined                               — clear (follow the default)
    function setSlotTarget(winId, slotId = "", target) {
        const key = slotKey(winId, slotId);
        // a new pin is a new question: the last refusal answered the old one
        slotRefusals.delete(key);
        if (target === null || target === undefined) {
            slotTargets.delete(key);
        }
        else {
            slotTargets.set(key, target);
        }
    }
    // Returns the recorded target for a slot, or null for the global default.
    function getSlotTarget(winId, slotId = "") {
        return slotTargets.get(slotKey(winId, slotId)) || null;
    }
    // The default slot's notification keeps its pre-tabs shape (a bare URL): the
    // renderer that predates tabs reads it as a string. A named slot gets the
    // { slotId, url } pair, because a window can now hold several sessions and the
    // page has to know which one moved.
    function notifyBase(wc, slotId, url) {
        if (!wc || wc.isDestroyed())
            return;
        wc.send(BASE_CHANGED, slotId ? { slotId, url } : url);
    }
    // A release the supervisor did not confirm is not a stopped session.
    //
    // The far side is a process, not a socket: it outlives the hop and it keeps
    // the .clc it opened for write LOCKED (agent/core/project_lock.py — the lock is
    // the kernel's, and it is held until that process dies). Dropping the local
    // record on a `stop` that could not reach it — the exact situation a release
    // runs in during an outage, since the hop is down — is what makes the NEXT claim
    // start a second session over the first one's project. The far host answers
    // that with `project_open_conflict`, and the page turns it into "Already open
    // elsewhere — open it read-only?": a tab that was open for write comes back
    // read-only. That is the reported read-only offer after a successful reconnect.
    //
    // So the claim is PARKED: detached (its heartbeat and forward died with the hop)
    // but still re-bindable, because session id + remote port name a process that is
    // still there. `parked` is the fact that says "no window depends on this any
    // more" — anyTunnelWindow ignores it, so the picker's Disconnect and the outage's
    // Cancel still end the hop (a session nobody watches is the reaper's, not the
    // window's). The next claim for this slot adopts it instead of starting a second
    // session (claimSlotBackend's rebind path).
    function parkIfUnconfirmed(key, wb, stopped, opts) {
        // only a session on ANOTHER machine leaks this way: this machine's session is
        // a child of this machine's supervisor, and a stop that could not reach that
        // supervisor is a session that died with it
        if (!wb || !wb.remote || !wb.sessionId)
            return;
        if (opts && opts.leaving)
            return; // the app is leaving: nothing will re-bind
        // ...and neither is a release the SUPERVISOR has already answered for. This
        // path is only reached with `gone` set, which means the hop serving NOW
        // answered 404 about this very session id — the one proof there is that the
        // far side holds nothing (rebindSessionBackend's verdict). The stop below is
        // then a call with no question left in it, and it goes to the base the claim
        // was made through, which on this hop is a dead forward: it fails with
        // ECONNREFUSED every time, and was read as doubt every time. That parked a
        // session that was already proven gone, and every later claim for the slot
        // was refused with "the previous session there could not be released, so it
        // is kept for the next hop" until the app was restarted (the seventh field
        // report — and the restart worked for exactly one reason: a fresh process has
        // no row left to confirm). A stop that cannot be delivered cannot un-prove an
        // answer.
        if (opts && opts.gone)
            return;
        if (!stopped || stopped.ok !== false)
            return; // the supervisor stopped it
        if (windowBackends.has(key))
            return; // a newer claim owns the slot
        wb.parked = true;
        // the release was not confirmed, so the session is still this slot's: the
        // binding comes back (a new generation of the SAME session) rather than
        // being reported as ended
        bindBackend(key, wb, "claimed");
        // the release's own words go in: "release was not confirmed" on its own could
        // be a refused stop or a stop that never reached a port, and those are two
        // different machines
        log(`[backend] slot ${key} session ${wb.sessionId} release was not confirmed` +
            `${stopped.error ? ` (${stopped.error})` : ""}; keeping the claim for the next hop`);
    }
    // A claim this slot had to walk away from because the machine holding it could
    // not be asked whether the session is still there.
    //
    // Silence is not proof: the session id + port name a process on that machine
    // that may still be working, so the claim is not retired (retiring it is how a
    // second session gets started over the first one's project, which the far host
    // answers with "Already open elsewhere — open it read-only?"). But it may not
    // stay in the slot's way either: the old answer to this was a refusal, and
    // nothing could ever lift it — every later claim for the slot, on ANY machine,
    // was compared against that same row and failed until the app was restarted.
    // That is the field report ("一次连接失败之后，任何连接都失败，除非退出重进").
    //
    // So the row is parked ASIDE instead of in the slot: keyed by the slot AND the
    // machine it belongs to, out of windowBackends, and therefore invisible to
    // anything that asks "is a window still working through this hop"
    // (anyTunnelWindow / claimsOnTunnel / releaseTunnelBackends treat it as nobody's
    // — which it is: its forward and heartbeat died with the hop). The next claim
    // for that very machine takes it back (adoptStranded below) and the ordinary
    // re-bind path answers for it, so its session is still re-opened rather than
    // re-started.
    const strandedBackends = new Map(); // `${slotKey}\n${executorId}` -> wb
    const strandKey = (key, executor) => `${key}\n${executor}`;
    function strandClaim(key, wb, why) {
        if (!wb)
            return;
        if (typeof wb.detach === "function")
            wb.detach(); // its local half died with the hop
        wb.parked = true; // nobody is watching this session any more
        wb.stranded = true; // ...and it is not this slot's current claim either
        if (windowBackends.get(key) === wb)
            windowBackends.delete(key);
        // NO binding fact here on purpose: the slot has parked the session ASIDE,
        // not let it go — the record still names a process on that machine. What
        // ended is the hop, and the tunnel says so in `hop` (see speakBinding).
        strandedBackends.set(strandKey(key, wb.executor), wb);
        log(`[backend] slot ${key} session ${wb.sessionId} on ${wb.executor} cannot be reached (${why}); ` +
            "kept aside for the next claim on that machine");
    }
    // Take a stranded claim back, because the slot is claiming on the machine it
    // belongs to again. It goes back into windowBackends FIRST: everything below
    // (the same-endpoint branch, rebindSessionBackend with its supersede guard)
    // then answers for it exactly as it would for any claim whose hop came back.
    function adoptStranded(key, executor) {
        if (!executor)
            return null;
        const sk = strandKey(key, executor);
        const wb = strandedBackends.get(sk);
        if (!wb)
            return null;
        strandedBackends.delete(sk);
        bindBackend(key, wb, "claimed");
        log(`[backend] slot ${key} taking back its session ${wb.sessionId} on ${executor}`);
        return wb;
    }
    // Forget a parked-aside claim WITHOUT asking anyone: the machine it belongs to is
    // unreachable by definition, so there is no supervisor to tell. A released slot
    // has no session of its own any more — a row parked aside must not become the
    // next claim's surprise — and a closed window's rows must not outlive the window.
    // (The far process is the far machine's reaper's business, exactly as for a
    // `parked` row: nobody is watching it.)
    function dropStranded(match) {
        for (const [sk, wb] of [...strandedBackends]) {
            if (!match(sk, wb))
                continue;
            strandedBackends.delete(sk);
            log(`[backend] slot ${sk.split("\n")[0]} forgets its parked session ${wb.sessionId} on ${wb.executor}`);
        }
    }
    // Drop one claim. `opts.leaving` says the APP is quitting (not just this
    // slot): the release then tells the supervisor to stop the session through
    // its SIGTERM ladder, so a `released` final is written. Awaitable so the quit
    // gate can wait for the answer instead of exiting first.
    //
    // `opts.gone` is the caller SAYING the supervisor already answered: the hop
    // serving now returned 404 for this very session id, so the release is a fact
    // rather than a question (parkIfUnconfirmed). `opts.stopBase` is the supervisor
    // to say it to — the live hop's, never the dead forward the claim was made
    // through.
    async function releaseSlot(winId, slotId = "", opts = {}) {
        const key = slotKey(winId, slotId);
        const wb = windowBackends.get(key);
        // The slot's session is over as far as this window is concerned, so a claim it
        // parked aside (strandClaim) goes with it: no row may sit waiting for a machine
        // nobody is going back to. `opts.keepStranded` is the one exception — a release
        // that is a step INSIDE a claim (a move to another endpoint, a beat's
        // re-establish) is not the slot giving up its sessions, and the parked row is
        // exactly what that claim is about to take back.
        if (!opts.keepStranded)
            dropStranded((sk) => sk.startsWith(key + "\n"));
        if (!wb)
            return;
        unbindBackend(key, wb, "released");
        // the claim speaks `base` (the supervisor to post the release to); the caller
        // says `stopBase` (the one that just ANSWERED). Translate here so no caller has
        // to know a claim's private spelling.
        const ask = { leaving: !!opts.leaving, base: opts.stopBase || undefined };
        let stopped;
        try {
            stopped = await wb.stop(ask);
        }
        catch (e) {
            stopped = { ok: false };
        }
        parkIfUnconfirmed(key, wb, stopped, opts);
    }
    // every slot the window claimed (window close, window crash). A window's slots
    // are independent sessions; one leaving must not touch another window's.
    async function releaseWindowBackends(winId, opts = {}) {
        dropStranded((sk, wb) => wb.winId === winId); // a closed window's parked rows go too
        for (const [key, wb] of [...windowBackends]) {
            if (wb.winId !== winId)
                continue;
            unbindBackend(key, wb, "released");
            let stopped;
            try {
                stopped = await wb.stop(opts);
            }
            catch (e) {
                stopped = { ok: false };
            }
            parkIfUnconfirmed(key, wb, stopped, opts);
        }
        // the window is gone: its documents go with it (a reloaded page asks for a
        // new claim, and a new claim is a new generation of the binding)
        for (const [key, row] of [...journals]) {
            if (row.winId === winId)
                journals.delete(key);
        }
    }
    // The one answer that ends a claim arrived: the supervisor looked and does not
    // hold this session any more. Nothing about WHERE the session runs changes the
    // path from here — a session here is a child of this machine's supervisor and
    // one behind a hop is a child of that machine's — so both re-establish the same
    // way, and neither invents a verdict the supervisor did not give.
    //
    // The heartbeat only ever delivers that one answer (silence is doubt and is
    // retried there, never reported), so what this does is re-ASK: wake whatever has
    // to be woken, then put the same question the beat asked. A session that turned
    // up alive in between is kept — the failure may have been this client's own
    // stale forward while the far host ran the task all along, which is exactly the
    // phone returning from the background and also exactly a local supervisor that
    // was asleep. Only a second "gone" replaces the claim, because a second gone is
    // the same fact confirmed, not a guess made twice.
    function claimOnFail(wc, slotId, ex, sessionId) {
        const key = slotKey(wc.id, slotId);
        return (answer) => {
            const why = (answer && answer.why) || "the supervisor no longer holds this session";
            log(`[backend] slot ${key} session ${sessionId}: ${why}; re-establishing`);
            (async () => {
                const cur = windowBackends.get(key);
                if (!cur || cur.sessionId !== sessionId)
                    return; // superseded / closed
                // A supervisor that has to be started before it can be asked is asked by
                // `ready()`; for a hop it is a no-op, because there the executor answers
                // for the live connection — the one a reconnect that landed since the last
                // beat put in place, which is the one the re-bind must go through.
                await ex.ready();
                const again = await rebindSessionBackend(wc, slotId, ex, cur);
                if (again.verdict === "kept") {
                    if (!wc.isDestroyed())
                        notifyBase(wc, slotId, again.url);
                    return;
                }
                if (windowBackends.get(key) !== cur)
                    return; // the claim changed hands while we were asking: replacing now would spawn a session nobody is waiting for
                if (again.verdict !== "gone") {
                    // doubt (no route to the supervisor, a forward that would not open):
                    // NOT provably gone, so the claim stays — detached, its forward and
                    // heartbeat already dropped — and the next claim (the reconnect's
                    // api:base) re-binds it. Replacing it here would start a second session
                    // over the first one's work, which the far host reports as "this project
                    // is already open in another window".
                    log(`[backend] slot ${key} session ${sessionId} not provably gone again ` +
                        `(${again.why}); keeping the claim for the next hop`);
                    return;
                }
                await releaseSlot(wc.id, slotId, { keepStranded: true });
                const url = await ensureSlotBackend(wc, slotId);
                if (!wc.isDestroyed())
                    notifyBase(wc, slotId, url);
            })();
        };
    }
    // the shape of a claim. It is the same shape whether the session runs here or
    // behind a hop: what survives a hop is the SESSION — its id and the port it
    // listens on name a process on that machine — and what the claim owns is the
    // local half (the forward and its URL, the heartbeat). `detach` drops exactly
    // that half, ONCE: a detached claim is detached again when it is stopped or
    // re-bound, and one close is all a forward needs.
    function sessionClaim(wc, slotId, ex, supBase, sessionId, sessionPort, fwd, hb) {
        let dropped = false;
        const wb = {
            // the endpoint this claim is on, as an id: what a re-claim compares to know
            // whether it is looking at the same machine
            executor: ex.id,
            // does the work happen somewhere other than this process? That — not the
            // executor's name — is what decides whether a hop can strand the session
            remote: !!ex.remote,
            // the machine, for a tab that has to remember it (null for this one)
            target: ex.target(),
            // the window handle this claim answers to: the journal's push (`journal:fold`)
            // and the `session` fact both need somebody to tell, and a claim that did not
            // carry it would have to be looked up by an id the shell may already have
            // reloaded. It is a handle, not a copy of the window's state.
            wc,
            winId: wc.id,
            slotId,
            sessionId,
            // the port the session listens on where it runs: the session is a process
            // on that machine and outlives any hop to it, so a bounced hop re-opens
            // this forward instead of replacing the session (rebindSessionBackend)
            sessionPort,
            // the base the forward was opened through: a URL opened through one hop
            // names a dead port on the next one
            tunnelUrl: supBase,
            url: `http://127.0.0.1:${fwd.localPort}`,
            // drop this claim's LOCAL half (heartbeat + forward) and nothing else:
            // the far-side session is left to its own lifecycle, and the claim stays
            // re-bindable (session id + session port name it, not the dead forward)
            detach: () => {
                if (dropped)
                    return;
                dropped = true;
                hb.stop();
                fwd.close();
                wb.url = null; // never hand out a port whose forward is gone
            },
            stop: (opts = {}) => {
                wb.detach();
                // `say` is the tunnel log: a release that could not be confirmed must
                // name the call, the port and the wait, not just fail quietly.
                //
                // `base` is the hop serving NOW (releaseSlot's stopBase). A release after
                // a bounce used to post to the base the claim was MADE through — a local
                // forward that died with the old hop — so the one call that could have
                // confirmed it never reached the supervisor at all: the seventh field log
                // has `stop 127.0.0.1:37939 FAILED: connect ECONNREFUSED` in the same
                // breath as `heartbeat 127.0.0.1:35939 answered 404` for the same session.
                return sessions.supervisorSessionStop(opts && opts.base ? opts.base : supBase, sessionId, {
                    leaving: !!(opts && opts.leaving),
                    say: log,
                });
            },
        };
        return wb;
    }
    // ---- a forward that ANSWERS -------------------------------------------------
    //
    // Every other step of a claim has a clock of its own: starting a supervisor
    // session times out at 35 s, the re-claim's heartbeat at 2 s, a session's stop
    // has its release budget. The FORWARD had none — it is a local listener opened
    // through the hop, and the hop's own open is a promise nobody bounded. So the
    // one step that waits on a hop was the one with no way out, and a hop that had
    // just been disconnected was exactly the hop that stopped answering: the claim
    // stayed in flight forever, `backendClaims` handed that same promise to every
    // later api:base, and the window's connect door — which reads "no base yet" as
    // "still connecting" — stayed held. That is the field report (「一次断连之后，
    // 后续重连全部失效，无法连接任何远程主机，重启后又可以」): one disconnect wedged
    // every later claim, on every host, for the life of the process.
    //
    // A forward is not a question worth waiting on indefinitely: either a listener
    // is up within FORWARD_DEADLINE_MS, or this endpoint cannot carry the session
    // right now — a verdict the claim can act on ("doubt"/no-forward for a session
    // that proved it is alive, an error for a start). A forward that arrives AFTER
    // the deadline serves nobody and is closed here instead of being leaked.
    const FORWARD_DEADLINE_MS = Number(clocks.forwardMs) > 0 ? Number(clocks.forwardMs) : 20000;
    async function forwardWithin(ex, port, journal = null, ms = FORWARD_DEADLINE_MS) {
        let timer = null;
        let won = false;
        const ask = Promise.resolve().then(() => ex.forward(port, journal));
        const deadline = new Promise((_res, reject) => {
            timer = setTimeout(() => reject(new Error(`the forward had not opened within ${Math.round(ms / 1000)} s`)), ms);
            if (timer && typeof timer.unref === "function")
                timer.unref();
        });
        try {
            const fwd = await Promise.race([ask, deadline]);
            won = true;
            return fwd;
        }
        finally {
            if (timer)
                clearTimeout(timer);
            if (!won) {
                // a listener that was already on its way: nobody will dial it now
                ask.then((f) => {
                    if (!f || typeof f.close !== "function")
                        return;
                    try {
                        f.close();
                    }
                    catch (e) {
                        /* the deadline already owns the verdict */
                    }
                }, () => { } // a rejection the race has already reported
                );
            }
        }
    }
    // Ask ONE endpoint for a session and hold what it hands back. This is the whole
    // of "claim a session": the endpoint knows whether a supervisor has to be woken
    // first or whether the far side starts its own, and how a port here reaches a
    // port there. Nothing above it needs to know which kind of machine it is.
    // Returns { url } or { error } — a caller decides whether a failure is final
    // (a slot pinned to a machine) or a reason to try this machine instead.
    async function startSessionOn(wc, slotId, ex) {
        const key = slotKey(wc.id, slotId);
        await ex.ready();
        let supBase = ex.base();
        if (!supBase)
            return { error: `no supervisor URL for ${ex.id}` };
        // The claiming window is named in ONE place — the supervisor client, which
        // sends (host, pid, start tick) with every session start, local or tunnelled
        // — so this state machine hands the claim nothing and cannot get it wrong.
        // The pid there is the host process (the Electron main / Android host), never
        // the renderer: a reload or a crash recovery replaces the renderer while the
        // app lives, and the session's watchdog polls that pid once a second
        // (agent/core/claim_watch.py). Naming the renderer would make those routine
        // events look exactly like "the app is gone" and end a live session.
        let res = await sessions.supervisorSessionStart(supBase, { say: log });
        if (res.error) {
            // it is up (or was) and is not answering: a remote supervisor idle-exited,
            // a local one crashed between the wake and the ask. Reboot and ask once —
            // unless the reboot was REFUSED, which is a different fact: the far host
            // may be running something a restart would kill, so nothing was touched and
            // the slot's own failure (with the far side's words) stands.
            log(`[backend] slot ${key} session start failed on ${ex.id} (${res.error}); asking ${ex.id} to restart`);
            const restarted = await ex.restart();
            if (restarted && restarted.ok) {
                supBase = ex.base() || supBase;
                res = await sessions.supervisorSessionStart(supBase, { say: log });
                if (res.error)
                    log(`[backend] slot ${key} session retry failed: ${res.error}`);
            }
            else if (restarted && restarted.error) {
                log(`[backend] slot ${key} not restarted: ${restarted.error}`);
            }
        }
        if (res.error)
            return { error: res.error };
        let fwd;
        try {
            fwd = await forwardWithin(ex, res.port, journalFor(wc, slotId));
        }
        catch (e) {
            log(`[backend] slot ${key} session ${res.sessionId} forward failed: ${(e && e.message) || e}`);
            return { error: `forward failed: ${(e && e.message) || e}` };
        }
        const hb = sessions.startSupervisorHeartbeat(supBase, res.sessionId, claimOnFail(wc, slotId, ex, res.sessionId), { log });
        const wb = sessionClaim(wc, slotId, ex, supBase, res.sessionId, res.port, fwd, hb);
        bindBackend(key, wb, "claimed");
        return { url: wb.url };
    }
    // A claim that outlived its hop. The SESSION is a process on the far host
    // and survives every tunnel bounce; what died is only this client's local
    // forward to it (and the URL that forward had). So re-open the forward to
    // the SAME session through the current hop instead of stop + start: stop
    // SIGTERMs the session mid-run (agent/server.py record_release writes "the
    // host released this session while the run was in flight" into work nobody
    // abandoned) and start hands the window a second session while the first
    // one is still working. The verdict is three-way, and only one of the three
    // may ever replace a claim:
    //   { verdict: "kept", url } — the forward is back on the SAME session
    //   { verdict: "gone" }      — the supervisor answered that it no longer
    //                              holds the session (the one proof there is)
    //   { verdict: "doubt" }     — the question could not be asked, or the
    //                              answer could not be acted on (no route to the
    //                              supervisor, a forward that would not open, a
    //                              claim that changed hands mid-ask): the claim
    //                              is kept, detached, for the next hop. `why` says
    //                              WHICH of those it is, because they are not the
    //                              same fact: "no-route" and "unreachable" are
    //                              silence (nothing was answered, so nothing is
    //                              known), while "no-forward" is a session that
    //                              PROVED it is alive and an endpoint that cannot
    //                              carry it — and "superseded" means the row is not
    //                              this claim's any more. A move to another machine
    //                              may park a silent claim aside (strandClaim) but
    //                              never a proven-alive one.
    async function rebindSessionBackend(wc, slotId, ex, existing) {
        if (!existing || !existing.sessionId || !existing.sessionPort) {
            return { verdict: "gone" };
        }
        let supBase = ex ? ex.base() : null;
        // the question can only be asked through a supervisor, and a claim whose
        // endpoint cannot name one is not one this client may replace on a guess
        if (!supBase)
            return { verdict: "doubt", why: "no-route" };
        if (typeof existing.detach === "function")
            existing.detach(); // the old forward/heartbeat are dead weight
        // the supervisor is the authority on "is the session still there", and the
        // beat doubles as the re-claim: it re-arms the window contract the reaper
        // judges staleness by
        const doubt = {};
        let alive = await sessions.supervisorSessionHeartbeat(supBase, existing.sessionId, { say: log, into: doubt });
        if (alive == null && ex && typeof ex.restart === "function") {
            // The supervisor did not answer. That is silence about the SESSION only
            // because the supervisor is the one who could answer it: a far supervisor
            // that reaped a stale session and then idle-exited leaves nobody to ask,
            // and keeping the claim on that silence left every later claim refusing
            // "a second one was not started" until the app was restarted (the field:
            // a 6m27s phone freeze, the supervisor reaped at 5m and idle-exited at
            // 5m43s, and the reconnect hung on the dead claim for the rest of the
            // session). Recover the endpoint first (re-open its forward, or restart a
            // supervisor the far host proves is gone and idle), then ask the SAME
            // question again: a 404 is the proof that releases the claim, an answer
            // keeps it. A refusal (a run may be live there) or continued silence
            // stands as doubt and starts no second session.
            log(`[backend] session ${existing.sessionId} could not be asked about (${doubt.why || "unreachable"}); ` +
                `asking ${ex.id} to recover its supervisor`);
            let restarted = null;
            try {
                restarted = await ex.restart();
            }
            catch (e) {
                restarted = { ok: false, code: "unknown", error: (e && e.message) || String(e) };
            }
            if (restarted && restarted.ok) {
                supBase = ex.base() || supBase;
                const again = {};
                alive = await sessions.supervisorSessionHeartbeat(supBase, existing.sessionId, { say: log, into: again });
                if (alive == null && again.why)
                    doubt.why = again.why;
            }
            else if (restarted && restarted.error) {
                log(`[backend] session ${existing.sessionId} not asked again: ${ex.id} was not recovered: ${restarted.error}`);
            }
        }
        // unreachable is not gone — and the reason it could not be asked is what a
        // report needs: a port with nothing behind it, a wire that stopped moving, a
        // hop that went away mid-question
        if (alive == null)
            return { verdict: "doubt", why: "unreachable", detail: doubt.why || "" };
        if (!alive)
            return { verdict: "gone" };
        let fwd;
        try {
            fwd = await forwardWithin(ex, existing.sessionPort, journalFor(wc, slotId));
        }
        catch (e) {
            const why = wire.describe(e);
            log(`[backend] session ${existing.sessionId} forward to ${existing.sessionPort} failed: ${why}`);
            // the session PROVED itself alive above; a forward that will not open is
            // this endpoint's failing, not the session's — keep the claim and try again
            return { verdict: "doubt", why: "no-forward", detail: why };
        }
        const hb = sessions.startSupervisorHeartbeat(supBase, existing.sessionId, claimOnFail(wc, slotId, ex, existing.sessionId), { log });
        const wb = sessionClaim(wc, slotId, ex, supBase, existing.sessionId, existing.sessionPort, fwd, hb);
        if (windowBackends.get(slotKey(wc.id, slotId)) !== existing) {
            // superseded while we worked (a newer claim, or the window closed):
            // what we opened serves nobody, and what changed hands is not replaced
            // behind the new holder's back
            wb.detach();
            return { verdict: "doubt", why: "superseded" };
        }
        bindBackend(slotKey(wc.id, slotId), wb, "replaced");
        return { verdict: "kept", url: wb.url };
    }
    // Decide (and, if needed, create) this slot's backend URL.
    //
    // ONE path for every endpoint: the slot names a machine (or follows the default
    // one), that endpoint is asked whether it can serve, and then it is asked for a
    // session. "Local" and "the tunnel" are not two branches here — they are two
    // rows of the same table (ui/executors.ts), and the difference that matters is
    // only what the claim does with a failure (a pinned slot's failure is final,
    // because no other machine has the file).
    async function claimSlotBackend(wc, slotId = "", notify = false) {
        const key = slotKey(wc.id, slotId);
        const { ex, pinned, pin } = slotExecutor(wc.id, slotId);
        // What the slot already holds comes FIRST — asking a supervisor for a second
        // session while the first one is working is the failure this whole state
        // machine exists to avoid.
        const existing = windowBackends.get(key);
        if (existing && ex && existing.executor === ex.id) {
            // The URL it holds was opened through the base that is serving it now: that
            // is the answer already. Reusing a forward opened through an EARLIER hop
            // would point the window at a socket nobody serves — the EventSource then
            // errors into the phone's "lost the live stream" while the drop already
            // happened.
            if (existing.url && existing.tunnelUrl === ex.base()) {
                slotRefusals.delete(key);
                return existing.url;
            }
            // a different hop (or a claim whose forward went with the last one): the
            // session outlives every hop, so re-open its forward — never stop + start,
            // which is what killed runs in flight
            const kept = await rebindSessionBackend(wc, slotId, ex, existing);
            if (kept.verdict === "kept") {
                slotRefusals.delete(key);
                if (notify && !wc.isDestroyed())
                    notifyBase(wc, slotId, kept.url);
                return kept.url;
            }
            if (kept.verdict !== "gone") {
                // doubt: the session is not provably gone, so no second session may be
                // started over its work — the window waits at "not running" for the next
                // claim to re-bind it
                log(`[backend] slot ${key} kept session ${existing.sessionId} (${kept.why})` +
                    `${kept.detail ? `: ${kept.detail}` : ""}; a second one was not started`);
                return refuse(key, "the session already running there could not be re-bound over the current tunnel, " +
                    "so a second one was not started");
            }
            // The supervisor on the hop serving NOW answered 404 about this very
            // session id — the one proof there is that it holds nothing — so the
            // release below asks nobody anything: it says it to that same supervisor
            // (`stopBase`) and is not parked on an unconfirmed stop (`gone`). Posting
            // it to the base the claim was made through is what broke the seventh
            // field report: that forward died with the old hop, so the release failed
            // with ECONNREFUSED and the proven-gone session was parked as doubt.
            await releaseSlot(wc.id, slotId, { keepStranded: true, gone: true, stopBase: ex.base() });
        }
        if (!ex) {
            // Nothing to claim on: the slot named no machine, no hop is serving, and
            // this host has no supervisor of its own (Android, N4). The renderer's
            // api:base placeholder shows "not running" — there is nothing to fall back to.
            log(`[backend] slot ${key} has no endpoint to claim on: no hop is serving it and this build has no local mode`);
            return refuse(key, pinned
                ? `no tunnel to ${pinLabel(pin)} is up`
                : "no tunnel is serving this window and this build has no supervisor of its own");
        }
        if (!ex.capabilities().supervisor) {
            // The endpoint exists and cannot serve a claim: a hop that is up but between
            // forwards, or a far host whose server is not answering. Nothing is
            // retired for that — the session the slot may still hold out there is not
            // provably gone, and the next hop is the answer for it.
            // asked of the executor's own status, and `active` means the hop's gates
            // passed — a forward listening and a supervisor answering through it — so
            // this answers "did the tunnel get through?" and not "is there a client".
            // A hop still dialling therefore reads "not up", which is what the window
            // waiting on it needs to hear.
            const up = !!(ex.status() || {}).active;
            if (pinned || ex.remote) {
                // a session that will never start on the far side is a FAILURE of this
                // claim, never a reason to pretend the file is here: a local session
                // cannot have the path, and its answer — "not a .clc project file" —
                // names neither the machine nor the way back
                log(`[backend] slot ${key} is on a machine and the hop is not serving it; no local session for it`);
                const where = pinned ? `the tunnel to ${pinLabel(pin)}` : "the tunnel";
                return refuse(key, up ? `${where} is up but not serving its supervisor yet` : `${where} is not up`);
            }
            log(`[backend] slot ${key} has no supervisor to claim a session on`);
            return refuse(key, "the supervisor on this machine is not answering");
        }
        if (existing) {
            // The slot is MOVING to another endpoint — a pin that names a different
            // machine, or a default that moved. What it walks away from is a session on
            // the old endpoint, and only an answered question may retire it: a move onto
            // THIS machine while a far-side session is not provably gone starts a second
            // window over work the far host still holds ("Already open elsewhere — open
            // it read-only?"), which is the reported read-only offer after a reconnect.
            //
            // But a question that cannot be ASKED has no answer, and refusing on it made
            // the slot's claim permanent: the row was compared against a machine that
            // was never coming back, so every later claim for this slot — on any other
            // machine, and on this one — was refused too, until the app was restarted
            // (the field report). Silence is still not proof, so the session is neither
            // retired nor left in the slot's way: it is parked aside with its id and
            // port intact (strandClaim), the claim on the machine the user is asking for
            // goes ahead, and the next claim on the old machine takes the session back
            // for the ordinary re-bind (adoptStranded).
            let parkedAside = false;
            let goneBase = null; // the supervisor that ANSWERED "it holds nothing of this"
            if (existing.remote) {
                const from = executors.get(existing.executor);
                if (existing.stranded || !(from && from.base())) {
                    // no hop to it, or it is not one of this host's endpoints at all: there
                    // is nobody to ask, now or later, so a refusal here could never lift
                    strandClaim(key, existing, from ? "no hop to that machine is serving" : "it is not an endpoint of this host any more");
                    parkedAside = true;
                }
                else {
                    const verdict = await rebindSessionBackend(wc, slotId, from, existing);
                    if (verdict.verdict === "doubt" &&
                        (verdict.why === "no-route" || verdict.why === "unreachable") &&
                        windowBackends.get(key) === existing) {
                        // asked and not answered: the hop went away mid-question, or its
                        // supervisor has stopped speaking. Silence either way — park it aside
                        // rather than refuse the machine the user is asking for.
                        strandClaim(key, existing, (verdict.why === "no-route"
                            ? "the hop to that machine went away while it was being asked"
                            : "its supervisor is not answering any more") + (verdict.detail ? `: ${verdict.detail}` : ""));
                        parkedAside = true;
                    }
                    else if (verdict.verdict !== "gone") {
                        log(`[backend] slot ${key} is moving off ${existing.executor} and its session is not provably gone (${verdict.why}` +
                            `${verdict.detail ? `: ${verdict.detail}` : ""}); keeping the claim for the next hop`);
                        return refuse(key, `the session still running on ${existing.executor} could not be proven gone, ` +
                            "so a second one was not started");
                    }
                    else {
                        // it answered 404: the far side holds nothing of that session, so the
                        // release below has a fact to state, not a question to ask — and the
                        // machine to state it to is the one on the OLD endpoint, which is
                        // exactly the endpoint that just answered (`from`), not this slot's
                        // new one.
                        goneBase = from.base();
                    }
                }
            }
            if (!parkedAside) {
                await releaseSlot(wc.id, slotId, { keepStranded: true, gone: !!goneBase, stopBase: goneBase });
                const parked = windowBackends.get(key);
                if (parked && parked.parked) {
                    // the release was not confirmed
                    return refuse(key, "the previous session there could not be released, so it is kept for the next hop");
                }
            }
        }
        // Nothing claims on this endpoint yet — and a session this slot PARKED ASIDE
        // when this very machine stopped answering is still this slot's session
        // (strandClaim). Take it back now that the slot is free, and let the ordinary
        // paths answer for it: the claim re-binds the same session through the live hop
        // (rebindSessionBackend), releases it when the supervisor says it is gone, or
        // asks again — never a second session over work that may still be running
        // there.
        if (!windowBackends.has(key) && adoptStranded(key, ex.id)) {
            return await claimSlotBackend(wc, slotId, notify);
        }
        let attempt = await startSessionOn(wc, slotId, ex);
        if (attempt.error) {
            const there = attempt.error; // the failure this fallback answers
            if (pinned) {
                log(`[backend] slot ${key} is on a machine and no tunnel session could be started; not claiming a local session`);
                return refuse(key, `${pinLabel(pin)} could not start a session there: ${there}`);
            }
            // The slot named no machine, so this machine is the honest fallback: a
            // window that named no host has no host to fail on, and one that cannot
            // work there can still work here.
            const local = executors.isLocal(ex.id) ? null : executors.get(LOCAL_ID);
            if (!local || !local.capabilities().supervisor) {
                log(`[backend] slot ${key} session failed: ${there}`);
                return refuse(key, `could not start a session: ${there}`);
            }
            log(`[backend] slot ${key} could not get a session on ${ex.id} (${there}); falling back to a local session`);
            attempt = await startSessionOn(wc, slotId, local);
            if (attempt.error) {
                log(`[backend] slot ${key} local session failed: ${attempt.error}`);
                return refuse(key, `no session could be started there (${there}) or here (${attempt.error})`);
            }
        }
        slotRefusals.delete(key);
        if (notify && !wc.isDestroyed())
            notifyBase(wc, slotId, attempt.url);
        return attempt.url;
    }
    // one in-flight claim per SLOT: overlapping api:base calls (renderer boot,
    // retries) must share a single session claim, not spawn two session children.
    //
    // A shared promise is a trap when it never settles, and it did: a claim waiting
    // on a hop that had just been disconnected answered nobody, so every later
    // api:base for that slot — every reconnect after the disconnect, for ANY host,
    // since they all land on the same window slot — waited on the same dead promise
    // while the window showed "connecting". So the row carries an identity now:
    // { id, promise }. Whoever waits on it is answered within CLAIM_DEADLINE_MS
    // whatever the body does, and on expiry the row is dropped ONLY if it is still
    // this claim's (`held.id === mine`) — a newer claim that already replaced it is
    // not deleted behind its back. The body is not cancelled: it has its own
    // bounded clocks now (the forward is bounded in forwardWithin), and if it does
    // finish later, what it installs is this slot's claim anyway.
    const backendClaims = new Map(); // slotKey -> { id, promise }
    const CLAIM_DEADLINE_MS = Number(clocks.claimMs) > 0
        ? Number(clocks.claimMs)
        : 240000; // far above the body's own sum of clocks: 2×35 s starts + 2×20 s forwards
    const CLAIM_EXPIRED = { expired: true };
    let claimSeq = 0;
    function ensureSlotBackend(wc, slotId = "", notify = false) {
        const key = slotKey(wc.id, slotId);
        const inflight = backendClaims.get(key);
        if (inflight)
            return inflight.promise;
        const mine = ++claimSeq;
        const body = (async () => {
            try {
                return await claimSlotBackend(wc, slotId, notify);
            }
            finally {
                const held = backendClaims.get(key);
                if (held && held.id === mine)
                    backendClaims.delete(key); // done (or threw): this slot may claim again
            }
        })();
        let timer = null;
        const deadline = new Promise((resolve) => {
            timer = setTimeout(() => {
                const held = backendClaims.get(key);
                if (held && held.id === mine)
                    backendClaims.delete(key); // a wedged claim is not this slot's only future
                resolve(CLAIM_EXPIRED);
            }, CLAIM_DEADLINE_MS);
            if (timer && typeof timer.unref === "function")
                timer.unref();
        });
        const promise = Promise.race([body, deadline]).then((res) => {
            if (timer)
                clearTimeout(timer);
            if (res !== CLAIM_EXPIRED)
                return res;
            log(`[backend] slot ${key} claim did not answer within ${Math.round(CLAIM_DEADLINE_MS / 1000)} s; ` +
                "the slot is free to ask again");
            return refuse(key, `claiming a session there did not answer within ${Math.round(CLAIM_DEADLINE_MS / 1000)} s; ` +
                "the next attempt starts a new claim");
        });
        backendClaims.set(key, { id: mine, promise });
        return promise;
    }
    // Every window's claim at once, WITHOUT asking any supervisor to exit (the
    // machine may still serve other windows — their sessions keep running on it).
    // The QUIT GATE's act, and nothing else. The picker's own Disconnect used to
    // come through here ("every window was on the tunnel the user just dropped"),
    // and that premise died with per-endpoint hops: a session on THIS machine never
    // went through a hop, and a tab on another machine holds a different one — so
    // that disconnect releases only the claims on the hop it stops
    // (releaseTunnelBackends + releaseSlot, ui/main.ts tunnel:disconnect). A window
    // leaving an outage releases its OWN claim instead (releaseWindowBackends,
    // through the `session:release` handler): dropping every window's session
    // because one of them pressed Cancel is how a disconnect in one window used to
    // take the other windows' work down with it.
    async function releaseAllBackends(opts = {}) {
        // a claim parked aside is nobody's any more (its machine is unreachable — that
        // is why it was parked): the app is leaving, so the memory of it goes too
        dropStranded(() => true);
        for (const [key, wb] of [...windowBackends]) {
            unbindBackend(key, wb, "released");
            try {
                await wb.stop(opts);
            }
            catch (e) {
                /* best effort */
            }
        }
    }
    // A tunnel is gone. Every window's forward through it died with it (stopTunnel
    // closes all of them, and a tunnel whose ssh hop ended serves nothing either),
    // so no window may keep pointing at one — a cached URL would be the port of a
    // dead hop. Both shells call this from their tunnel-end notification, BEFORE
    // they tell the renderer, so nothing races a half-closed forward. The CLAIMS
    // themselves survive: session id + remote port name a process on the far host
    // that outlives the hop (a run in flight must outlive it too — the session is
    // left running and the reaper collects it when it goes idle), so a re-claim
    // after the reconnect re-opens its forward instead of starting a new session
    // over the old one's work.
    //
    // Returns the SLOTS whose forward it dropped — {winId, slotId} records, not a
    // count. A hop is a process-wide resource — and, since per-endpoint hops, one
    // of SEVERAL — while the sessions are not: a shell's tunnel-end notification
    // has to name the slots the hop actually owned, or every other tab is told it
    // lost a session that is still running fine (see the `lost` flag the shells
    // compute from this list). This is also what makes the picker's own Disconnect
    // safe to scope by URL (ui/main.ts tunnel:disconnect).
    //
    // `tunnelUrl` (optional): when given, only releases backends whose forward
    // was opened through that tunnel. Slots on a different tunnel are untouched.
    // Omit to release ALL tunnel backends: the shell could not say which hop died
    // (a tunnel end with no URL), so no forward may be left pointing at a port
    // nobody serves any more.
    async function releaseTunnelBackends(tunnelUrl) {
        const affected = [];
        for (const [key, wb] of [...windowBackends]) {
            // a session on THIS machine never went through a hop
            if (!wb.remote)
                continue;
            // With per-endpoint routing a slot may be on a different tunnel than the one
            // that just ended. Only detach the forwards that actually died.
            if (tunnelUrl && wb.tunnelUrl && wb.tunnelUrl !== tunnelUrl)
                continue;
            if (typeof wb.detach === "function")
                wb.detach();
            else {
                unbindBackend(key, wb, "released");
                try {
                    wb.stop();
                }
                catch (e) {
                    /* best effort */
                }
            }
            affected.push({ winId: wb.winId, slotId: wb.slotId });
        }
        return affected;
    }
    // A forward that carries no bytes is worse than no forward at all: the claim
    // keeps its URL, so every later claim hands the same dead port back and every
    // request over it ends the same way — undici's bare "fetch failed" in the run
    // loop, an EventSource error in the page, and a user pressing Run or Reconnect
    // into a socket nobody serves. The claim is right about the SESSION (what died
    // is the local half: a hop that bounced, or a session the far host ended under
    // a listener that still accepts connections) — so exactly that half is dropped
    // here, and the claim stays re-bindable.
    //
    // `detach` is the whole of it (sessionClaim): the URL goes with the forward
    // that owned it, the session id and port stay, and the next claim takes the
    // re-bind path (rebindSessionBackend) — the SAME session, re-opened through the
    // live hop, never a second session over the first one's work.
    function dropSlotForward(winId, slotId = "") {
        const wb = windowBackends.get(slotKey(winId, slotId));
        if (!wb || !wb.remote || typeof wb.detach !== "function")
            return false;
        wb.detach();
        return true;
    }
    // Is any window still working over the tunnel? The tunnel is a shared resource
    // and stopping it is a machine-wide act, so only a caller that is about to
    // release the LAST window on it may stop it (ui/main.js `session:release`).
    // `tunnelUrl` (optional): when given, checks only windows on that tunnel.
    function anyTunnelWindow(tunnelUrl) {
        for (const wb of windowBackends.values()) {
            if (!wb.remote)
                continue;
            // a PARKED claim is a memory of a far-side session nobody is looking at
            // any more (its release could not be confirmed): keeping the hop up for it
            // would make the outage's Cancel — and the picker's Disconnect — unable to
            // end a connection no window is using
            if (wb.parked)
                continue;
            if (tunnelUrl && wb.tunnelUrl && wb.tunnelUrl !== tunnelUrl)
                continue;
            return true;
        }
        return false;
    }
    // The claims still WORKING through this hop, as {winId, slotId}: the same
    // question anyTunnelWindow answers with a yes, asked so a caller can say whose
    // work it is. The picker's move needs exactly this — "is somebody else riding
    // the hop this window is leaving?" — because closing a hop that still serves a
    // tab is what killed that tab's session (and its run in flight) with "fetch
    // failed" (ui/main.ts tunnel:disconnect keeps the hop instead).
    //
    // Parked claims are absent, for the same reason they are absent above: their
    // release could not be confirmed, nobody is watching the session, and keeping a
    // wire alive for one would make every Disconnect unable to end anything.
    function claimsOnTunnel(tunnelUrl) {
        const out = [];
        if (!tunnelUrl)
            return out;
        for (const wb of windowBackends.values()) {
            if (!wb.remote || wb.parked)
                continue;
            if (wb.tunnelUrl && wb.tunnelUrl !== tunnelUrl)
                continue;
            out.push({ winId: wb.winId, slotId: wb.slotId });
        }
        return out;
    }
    // The app is leaving: release every claim and then tell every supervisor to
    // die. `opts.leaving` must be true here — this IS the quit gate, and it is
    // the only place allowed to say so.
    async function stopAllBackends(opts = {}) {
        const bases = supervisorBases(); // before the claims (and their bases) go
        await releaseAllBackends(opts);
        await requestSupervisorShutdown(bases);
    }
    // The SUPERVISOR that owns this window's session — and therefore the only
    // process that can speak about locks on the machine the work happens on: a
    // lock is freed by the host that holds it, never by the client. A remote claim
    // means that machine's supervisor (through the base its forward was opened on);
    // a claim here (or no claim yet) means this machine's.
    //
    // `wb.tunnelUrl` records which base the claim was opened through — that is the
    // supervisor to use, not the current default endpoint (which may be a different
    // device entirely).
    function supervisorBaseFor(winId, slotId = "") {
        const wb = windowBackends.get(slotKey(winId, slotId));
        if (wb) {
            if (!wb.remote)
                return wb.tunnelUrl || executors.base(LOCAL_ID);
            // The claim already knows the base it was opened through; an unrooted
            // claim asks its own endpoint what is serving it now
            return wb.tunnelUrl || executors.base(wb.executor) || null;
        }
        return executors.base(LOCAL_ID);
    }
    // ---- a claim nobody can use ----------------------------------------------
    //
    // "Another window is running this project" is a claim, and a claim is only as
    // good as the window behind it. A window that is GONE — the app killed, a crash,
    // a machine closed mid-turn — leaves a record naming a process that no longer
    // exists, and nothing on the host that holds the lock can tell: the session that
    // took it may run on a far machine (a remote claim), whose reaper refuses a claim
    // it cannot see rather than guess (agent/core/lock_reconcile.py remote_claim).
    // The machine named by the record is the only one that can answer, and this
    // process is on it exactly when the record's claim_host is this hostname.
    //
    // So the answer is asked HERE, of this kernel — identity is (pid, start tick),
    // never a bare pid (procstat.state, the same three verdicts as
    // agent/core/procstat.py) — and a positive "dead" is carried to the host that
    // holds the file as the witness of its reclaim (POST /api/locks/reclaim). The
    // far side then decides: it revokes the holder only when the witness names the
    // very claim its record holds, and it never touches a claim this machine cannot
    // account for.
    //
    // Every answer that is NOT a reclaim is a real one and is reported as such:
    //   "elsewhere" — the claim is another machine's window: only that machine may
    //                 speak for it, and this one must not (it cannot see that
    //                 process table, and guessing is how a live window loses work)
    //   "live"      — the window is still there: this app's own second instance,
    //                 another tab's session. The pill is telling the truth, and no
    //                 button takes a running window's project away
    //   "unknown"   — this host cannot read that process's table (Windows, a kernel
    //                 without /proc): a doubt, and doubt never frees anything
    //   "doubt"     — the question could not be asked at all (no supervisor for the
    //                 slot's machine, a reclaim that errored)
    //
    // …and the FIRST answer is not about a window at all: when the record names a
    // session this client is bound to, the lock is its own work ("ours", claim-owner.ts
    // — a lookup of the record's `session` against this client's bindings). That
    // branch must come first, because the pid below belongs to a DIFFERENT question:
    // "is the window that wrote this record still there?" A session of mine that
    // just restarted leaves a record naming a pid that is gone, and reclaiming that
    // record would revoke a lock my own new session is about to take — the client
    // knows whose it is, so it never has to guess from a process table.
    function boundSessions() {
        // what `windowBackends` knows about "my sessions": one entry per live slot
        // binding. This store stays here — claim-owner never learns its shape, so a
        // second bookkeeping of "which session is mine" cannot grow beside it.
        const out = [];
        for (const wb of windowBackends.values()) {
            if (!wb || !wb.sessionId)
                continue;
            out.push({ session: wb.sessionId, slot: wb.slotId || "" });
        }
        return out;
    }
    async function settleClaim(winId, slotId = "", project, owner) {
        const path = typeof project === "string" ? project : "";
        if (!path)
            return { verdict: "doubt", why: "no project named" };
        const rec = owner && typeof owner === "object" ? owner : null;
        const whose = claimOwner(rec, boundSessions());
        if (whose.holder === "mine") {
            // this client's own session holds the file: not an orphan, and not a
            // stranger. Nothing to reclaim and nothing to warn about.
            return { verdict: "ours", session: whose.session, slot: whose.slot };
        }
        const host = rec && typeof rec.claim_host === "string" ? rec.claim_host : "";
        const pid = rec && Number.isInteger(rec.claim_pid) ? rec.claim_pid : 0;
        if (!host || pid <= 0) {
            return { verdict: "doubt", why: "the claim names no window" };
        }
        if (host !== os.hostname()) {
            return { verdict: "elsewhere", why: `claimed by a window on ${host}` };
        }
        const started = rec && typeof rec.claim_start === "string" ? rec.claim_start : "";
        const holder = procstat.state(pid, started);
        if (holder === "live") {
            return { verdict: "live", why: `process ${pid} on ${host} is still running` };
        }
        if (holder !== "dead") {
            return { verdict: "unknown", why: `this machine cannot tell whether process ${pid} is gone` };
        }
        if (typeof sessions.supervisorReclaimLock !== "function") {
            return { verdict: "doubt", why: "this host has no way to ask for a reclaim" };
        }
        // the host that HOLDS the file: the machine this slot's session runs on (a
        // lock is freed there, never here), reached through the base its claim was
        // opened on
        const base = supervisorBaseFor(winId, slotId);
        if (!base)
            return { verdict: "doubt", why: "no supervisor to ask about this project's lock" };
        const answer = await sessions.supervisorReclaimLock(base, path, { host, pid, start: started });
        if (!answer || answer.error) {
            return { verdict: "doubt", why: String((answer && answer.error) || "the reclaim answered nothing") };
        }
        const before = answer.before && typeof answer.before === "object" ? answer.before : {};
        if (answer.revoked)
            return { verdict: "reclaimed", why: String(answer.why || ""), base };
        if (before.held === false) {
            // somebody else freed it between the frame and this call: nothing is held,
            // which is the outcome the caller asked for
            return { verdict: "free", why: String(answer.why || "the lock was already free"), base };
        }
        return { verdict: "kept", why: String(answer.why || "the holder is not a proven orphan"), base };
    }
    // The supervisors this client has to tell when it leaves. Read BEFORE the
    // claims are dropped: a claim's `tunnelUrl` is the only record of the base it
    // was opened through, and releaseAllBackends deletes that record.
    function supervisorBases() {
        // A session may hold claims on several supervisors (one per machine) and all
        // of them need to know the client is leaving.
        const bases = new Set();
        const local = executors.base(LOCAL_ID);
        if (local)
            bases.add(local);
        for (const wb of windowBackends.values()) {
            if (wb.remote && wb.tunnelUrl)
                bases.add(wb.tunnelUrl);
        }
        // Also include the endpoint a slot with no claim would land on, so a hop that
        // is up but has not been claimed yet hears it too
        const fallback = executors.base(executors.defaultId());
        if (fallback)
            bases.add(fallback);
        return [...bases];
    }
    // Machine-wide half: arm the supervisor's own exit. It is NOT a kill switch —
    // a machine-wide supervisor may serve windows other than this one, so what
    // this client's sessions get is the explicit per-session {leaving:true}
    // release above; arming only makes the supervisor process itself go once its
    // sessions are gone. AWAITED so the POST leaves before the process exits.
    async function requestSupervisorShutdown(bases) {
        const list = bases || supervisorBases();
        // supervisorShutdown() appends /api/shutdown itself — hand it bases, not URLs
        await Promise.all(list.map((base) => sessions.supervisorShutdown(base)));
    }
    // The endpoint a window's session runs on, as an executor id (null when it has
    // not claimed one yet), and whether that endpoint is this machine. The
    // components page needs both: components live on a machine's supervisor, so
    // "install where this window works" means the far side of a hop, and a hop
    // being up is not the same claim — a window that fell back to a session here is
    // working HERE.
    function backendExecutor(winId, slotId = "") {
        const wb = windowBackends.get(slotKey(winId, slotId));
        return wb ? wb.executor : null;
    }
    function backendRemote(winId, slotId = "") {
        const wb = windowBackends.get(slotKey(winId, slotId));
        return !!(wb && wb.remote);
    }
    // The session this slot is bound to ("" when it holds none): the name the
    // `lock` author has to put on a claim it takes. A claim about a lock that
    // names no session cannot be written at all (journal.ts REQUIRED), and that is
    // the property that makes "whose run is this" answerable instead of argued.
    function sessionIdFor(winId, slotId = "") {
        const wb = windowBackends.get(slotKey(winId, slotId));
        return wb && wb.sessionId ? String(wb.sessionId) : "";
    }
    // What the renderer needs to know about one slot without claiming it: whether
    // a session exists (a page reload re-attaches instead of spawning a second
    // one), which machine it runs on, where it is, and — for a tab that has to
    // remember it across a restart — the machine record itself. `why` is the host's
    // own words for the last REFUSED claim on this slot ("" when none): the page
    // shows it instead of guessing a cause it cannot see (see slotRefusals).
    function slotStatus(winId, slotId = "") {
        const key = slotKey(winId, slotId);
        const wb = windowBackends.get(key);
        const why = slotRefusals.get(key) || "";
        if (!wb)
            return { claimed: false, executor: null, remote: false, url: null, target: null, why };
        return {
            claimed: true,
            executor: wb.executor,
            remote: !!wb.remote,
            url: wb.url || null,
            target: wb.target || null,
            why,
        };
    }
    return {
        ensureSlotBackend,
        releaseSlot,
        dropSlotForward,
        releaseWindowBackends,
        releaseAllBackends,
        releaseTunnelBackends,
        stopAllBackends,
        anyTunnelWindow,
        claimsOnTunnel,
        backendExecutor,
        backendRemote,
        // the window's facts (journal.ts): one document per slot, the seam every
        // author writes through, and the session id a claim has to name
        journalFor,
        journalsOnHop,
        routeJournals,
        sessionIdFor,
        slotStatus,
        // how many live claims this host holds (diagnostics and tests)
        backendCount: () => windowBackends.size,
        // ...and how many sessions are parked aside because their machine stopped
        // answering (strandClaim): they belong to no slot until that machine is claimed
        // on again, which is exactly why they are counted separately
        strandedCount: () => strandedBackends.size,
        supervisorBaseFor,
        settleClaim,
        setSlotTarget,
        getSlotTarget,
    };
}
module.exports = { createHostCore, BASE_CHANGED };
