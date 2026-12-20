// GENERATED FILE — do not edit; edit src/host/run-session.ts and run `npm run build:host`.
// source sha256: 51ffd9dfc5fa758850b43b00b92415a7136721dca4a3ba501c15b68af0515b6a

// Composition root for one session's run loop (P3-2 wiring).
//
// The loop (ui/run-host.js) needs six ports: log, llm, tools, session,
// contextWindowBytes and limits. All six are now concrete: the log lives at the
// session's HTTP (ui/log-client.js), the model speaks one of two OpenAI wire
// protocols (ui/llm-client.js), the tools are read from the session's
// declarations (ui/tool-decl.js), and the session facts — including the numbers
// its loop must end a turn with — come from GET /api/session. This file is the
// ONE place that fetches those two endpoints and wires everything together.
//
//   createSessionRun({
//     base,            session base URL (http://127.0.0.1:<port>)
//     mode?,           "work" | "chat" — overrides the session's own mode when
//                      provided (for tests that do not start a real session)
//     project?,        the .clc path the caller believes it is running in. The
//                      session has ONE open project and the loop appends to it,
//                      so this is a claim to be CHECKED, not a destination: a
//                      mismatch is refused (code "project_mismatch") instead of
//                      writing this turn into another window's log.
//     onEvent?(event), forwarded to createRunHost as-is
//     warn?(msg),      forwarded to createRunHost and createTools as-is
//     onBusy?(busy),   "a turn is being driven on THIS device right now" — the
//                      native wake-lock signal (P5-2). Called true when the first
//                      entry point starts and false when the last one returns; a
//                      marker written from it is what the phone's foreground
//                      service polls, because the desktop has no such service and
//                      passes nothing.
//   }) -> Promise<{start, stop, step, drive, state}>
//
// Construction is async because it must fetch the two session endpoints before
// it can build the tools and LLM client. The returned object is createRunHost's
// own answer — there is one state machine and no second vocabulary — plus the
// LEASE on the session's run slot (P2-3): every entry point claims it before
// working and gives it back when the log holds no open turn, so /api/health, the
// status frame a reconnecting window is handed, and the project-switch gates all
// see the host's turn. See the block above the `return`.
//
// Desktop (ui/main.js) and Android (android/host/android-host.js) wire the
// same function to their respective `run:*` handlers. A test can drive it
// against a fake HTTP server that serves the two endpoints.
//
// LLM credentials come from ui/llm-proxy.js (getUpstream/getApiKey/
// readSettingsFile) — the same source the proxy itself reads, so a settings
// save is honored immediately on the next run.
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const { createRunHost } = require("./run-host");
const { createLogClient } = require("./log-client");
const { createToolClient } = require("./tool-client");
const { createTools } = require("./tool-decl");
const { createLlmClient } = require("./llm-client");
const { getUpstream, getApiKey } = require("./llm-proxy");
// whether this process was RUNNING during the silence a deadline just measured —
// the one fact a timer cannot report (see loop-watch)
const loopWatch = require("./loop-watch");
// one line for a call that did not happen, with the socket own words in it
const wire = require("./wire");
// readSettingsFile is not a named export of llm-proxy.js but we need it for
// model / api_protocol / reasoning_effort. Require it from settings-mirror,
// which is the shared settings reader on both desktop and Android.
const { readSettings } = require("./settings-mirror");
// One JSON GET from the session — no body, plain fetch with a timeout.
const FETCH_TIMEOUT_MS = 30_000;
/**
 * The budget is a statement about the SESSION, so it may only be spent while this
 * process is running. On a phone the system can freeze the app for minutes with
 * the answer already in the tunnel's buffer; the expired timer then fires before
 * the readable does, and a session that answered is reported as one that never
 * did. So expiry first asks whether a loop-watch span covers the silence: if it
 * does, the deadline re-arms and one sentence says why; only the silence the
 * session really kept becomes the error.
 *
 * @param {string} url
 * @param {{ timeoutMs: number, loop?: any, note?: (line: string) => void }} opts
 */
async function fetchJson(url, { timeoutMs, loop, note }) {
    const ctl = new AbortController();
    // the stamp the budget is measured from, and what every re-arm moves to "now"
    let since = Date.now();
    // ...and the stamp a FAILURE is measured from: a re-armed budget must not make
    // a request that waited 40 s read like one that waited 3 s
    const started = since;
    let timer = null;
    const arm = () => {
        timer = setTimeout(() => {
            const silence = Date.now() - since;
            const held = loopWatch.suspensionHeld(loop, since, silence);
            if (held > 0) {
                if (typeof note === "function") {
                    note(`the engine was not running for ${loopWatch.describe(held)} of the last ` +
                        `${loopWatch.describe(silence)}: the request's silence was not the session's, waiting again`);
                }
                since = Date.now();
                arm();
                return;
            }
            ctl.abort();
        }, timeoutMs);
    };
    arm();
    let r;
    let text;
    try {
        r = await fetch(url, { signal: ctl.signal });
        text = await r.text();
    }
    catch (e) {
        // the whole failure, not node's word for it (ui/src/host/wire.ts): a claim
        // that re-bound against `fetch failed` could not say which end had gone
        const why = ctl.signal.aborted ? `no answer within ${timeoutMs}ms` : wire.describe(e);
        if (typeof note === "function")
            note(wire.failed({ what: "GET", url, ms: Date.now() - started, err: ctl.signal.aborted ? why : e }));
        if (ctl.signal.aborted)
            throw new Error(`GET ${url}: ${why}`);
        const err = new Error(`GET ${url}: ${why}`);
        err.cause = e;
        throw err;
    }
    finally {
        clearTimeout(timer);
    }
    let parsed;
    try {
        parsed = text ? JSON.parse(text) : {};
    }
    catch (e) {
        throw new Error(`GET ${url}: response is not JSON (${r.status})`);
    }
    if (!r.ok) {
        const why = (parsed && parsed.error) || `${r.status} ${r.statusText}`;
        const err = new Error(`GET ${url} answered ${r.status}: ${why}`);
        err.status = r.status;
        throw err;
    }
    return parsed;
}
function sessionBase(base) {
    if (typeof base !== "string" || !base.trim()) {
        throw new TypeError("run-session: base is required (http://127.0.0.1:<port>)");
    }
    return base.replace(/\/+$/, "");
}
/**
 * Open a project on a session that has none open — the run builder's own open.
 *
 * `POST /api/project/open` answers NDJSON (meta, count, every event of the
 * window, done) because the page REPLAYS it into a pane. A run needs only the
 * verdict — the project is open now, or the session refused — so the whole body
 * is drained and dropped, and the first `error` line (or a non-200) is thrown
 * with the session's own code (`not_a_project`, `no_such_file`, and the 409 of a
 * session already running a turn). Callers must not guess at a partial open: the
 * stream is the acknowledgment, and `done` is the only proof this was a
 * successful one.
 *
 * The body is bounded: a lazy open replays the model WINDOW (since the newest
 * compaction line), not the whole file, so one request budget covers it.
 */
async function openProjectHere(url, path, { timeoutMs, loop, note }) {
    const ctl = new AbortController();
    const started = Date.now();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
        let r;
        try {
            r = await fetch(url, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ path }),
                signal: ctl.signal,
            });
        }
        catch (e) {
            const why = ctl.signal.aborted ? `no answer within ${timeoutMs}ms` : wire.describe(e);
            if (typeof note === "function")
                note(wire.failed({ what: "POST", url, ms: Date.now() - started, err: ctl.signal.aborted ? why : e }));
            throw new Error(`POST ${url}: ${why}`);
        }
        const text = await r.text();
        if (!r.ok) {
            let parsed = null;
            try {
                parsed = text ? JSON.parse(text) : null;
            }
            catch (e) {
                parsed = null;
            }
            const why = (parsed && parsed.error) || `${r.status} ${r.statusText}`;
            const err = new Error(`POST ${url} answered ${r.status}: ${why}`);
            err.status = r.status;
            err.code = (parsed && parsed.code) || null;
            throw err;
        }
        // NDJSON: one message per line, and the last one says the open landed
        let opened = false;
        for (const line of String(text || "").split("\n")) {
            const trimmed = line.trim();
            if (!trimmed)
                continue;
            let msg;
            try {
                msg = JSON.parse(trimmed);
            }
            catch (e) {
                continue; // an undecodable line is not the verdict; `done` is
            }
            if (!msg || typeof msg !== "object")
                continue;
            if (msg.error) {
                const err = new Error(`POST ${url}: ${msg.error}`);
                err.code = msg.code || null;
                throw err;
            }
            if (msg.done)
                opened = true;
        }
        if (!opened)
            throw new Error(`POST ${url}: the open did not finish (no done line)`);
        if (typeof note === "function")
            note(`the session opened ${path} for this run`);
    }
    finally {
        clearTimeout(timer);
    }
}
/**
 * `loop` is the host's own watcher unless a caller says otherwise (see
 * loop-watch): `undefined` asks `loopWatch.shared()`, `null` turns the question
 * off. `fetchTimeoutMs` / `leaseTimeoutMs` exist because those two budgets are
 * the numbers a test has to shrink to watch them expire at all.
 *
 * @param {{ base?: string, mode?: string, project?: string, onEvent?: (ev: any) => void, warn?: (msg: string) => void, onBusy?: (busy: boolean) => void, loop?: any, fetchTimeoutMs?: number, leaseTimeoutMs?: number }} [opts]
 */
async function createSessionRun({ base, mode: modeOverride, project, onEvent, warn, onBusy, journalFor, session, slot, loop: watcher, fetchTimeoutMs = FETCH_TIMEOUT_MS, leaseTimeoutMs, } = {}) {
    const root = sessionBase(base);
    // The one voice for everything this instance says about itself — warnings,
    // a re-armed budget, lease trouble. Declared before the first request because
    // a budget that re-arms has a sentence to say about it.
    const say = typeof warn === "function" ? warn : () => { };
    const watch = watcher === undefined ? loopWatch.shared() : watcher;
    // Fetch the two session endpoints in parallel — both are cheap GETs that
    // answer in milliseconds on loopback; nothing in the loop can proceed until
    // both arrive. They are `let` because a session with NO project open gets it
    // opened below, and both answers then describe a session that no longer exists
    // (see "the project a run names, on a session that has none open").
    let [declsData, sessionData] = await Promise.all([
        fetchJson(`${root}/api/declarations`, { timeoutMs: fetchTimeoutMs, loop: watch, note: say }),
        fetchJson(`${root}/api/session`, { timeoutMs: fetchTimeoutMs, loop: watch, note: say }),
    ]);
    // Validate the session response — these are the six keys the loop's ports
    // need; a missing contextWindowBytes is a session that cannot be driven safely.
    if (!sessionData || typeof sessionData !== "object") {
        throw new TypeError("run-session: GET /api/session must answer an object");
    }
    if (typeof sessionData.contextWindowBytes !== "number" ||
        !Number.isFinite(sessionData.contextWindowBytes) ||
        sessionData.contextWindowBytes <= 0) {
        throw new TypeError("run-session: GET /api/session must answer a positive contextWindowBytes");
    }
    // ---- the project a run names, on a session that has none open --------------
    //
    // The session has ONE open project, and every port appends to it implicitly
    // (`GET/POST /api/log`, the execution endpoint) — there is no path in an
    // append. So a caller that names a project makes a claim to be checked, not a
    // destination to honor: with two windows on two projects sharing one session, a
    // run that quietly landed in the other one's .clc would paint a stranger's
    // transcript into this page. `memory.path` IS that open project
    // (agent/api/session.py).
    //
    // But "none open" and "another one open" are two different facts, and only the
    // second is a refusal. A session that has opened NOTHING has not told this run
    // it is wrong — it has simply never been told which .clc the turn belongs to,
    // and opening one is a READ (agent/api/project.py: no lock is taken, the claim
    // is what runs a project). Refusing that case is how the ninth field report's
    // 110-step turn died: `run failed: run-session: the session has no project
    // open, but this run names /home/ubuntu/Clutch/keep-backend.clc`, on a session
    // the page had just been re-bound to after the old one was reaped — the one
    // moment a run can only be arriving on a project nobody has opened yet. So the
    // named project is opened here, exactly as the page does when the user opens it
    // by hand, and a DIFFERENT open project is still refused.
    if (typeof project === "string" && project) {
        let openProject = sessionData.memory && typeof sessionData.memory.path === "string" ? sessionData.memory.path : null;
        if (openProject === null) {
            say(`this session has no project open; opening ${project} for this run`);
            await openProjectHere(`${root}/api/project/open`, project, {
                timeoutMs: fetchTimeoutMs,
                loop: watch,
                note: say,
            });
            // Both answers above were read BEFORE the open, and a session with no
            // project is a different session's worth of facts: the declarations are
            // where "a project is open at all" is answered (tool surface, workspace
            // facts) and `memory` is the fact this guard just used. Ask again, so the
            // loop is wired to the session this run will really append to.
            [declsData, sessionData] = await Promise.all([
                fetchJson(`${root}/api/declarations`, { timeoutMs: fetchTimeoutMs, loop: watch, note: say }),
                fetchJson(`${root}/api/session`, { timeoutMs: fetchTimeoutMs, loop: watch, note: say }),
            ]);
            openProject = sessionData && sessionData.memory && typeof sessionData.memory.path === "string" ? sessionData.memory.path : null;
        }
        if (openProject !== project) {
            const why = openProject === null
                ? `the session has no project open, but this run names ${project}`
                : `this session has ${openProject} open, not ${project}`;
            const err = new Error(`run-session: ${why}`);
            err.code = "project_mismatch";
            throw err;
        }
    }
    const { mode, shell, components, contextWindowBytes, memory } = sessionData;
    // The session's termination numbers (`limits`, agent/api/session.py): the turn
    // budget and the doom-loop guard used to be the backend loop's checks, and the
    // loop is this half's now (P4-3), so the work happens where the turns are
    // taken. The wire speaks the config's own snake_case names; the loop speaks
    // camelCase, and this is the one place that translates. A session that serves
    // no `limits` imposes none (both off), which is what a build older than the key
    // means; a value of the wrong type is "absent", like every other tolerant
    // default in this file.
    const rawLimits = sessionData.limits && typeof sessionData.limits === "object" ? sessionData.limits : null;
    const limits = rawLimits
        ? {
            maxTurns: Number.isInteger(rawLimits.max_turns) ? rawLimits.max_turns : 0,
            doomLoopLimit: Number.isInteger(rawLimits.doom_loop_limit) ? rawLimits.doom_loop_limit : 0,
            abortOnDoomLoop: Boolean(rawLimits.abort_on_doom_loop),
        }
        : undefined;
    // mode: caller override wins (allows chat sessions from the same endpoint),
    // otherwise trust the session.
    const resolvedMode = typeof modeOverride === "string" ? modeOverride : (typeof mode === "string" ? mode : "work");
    // Tool surface: the declarations data, the session mode and the log's open
    // state (whether a project is open) all feed createTools. `project` is encoded
    // in the declarations response, asked of the machine that owns the workspace.
    const tools = createTools({
        declarations: Array.isArray(declsData.declarations) ? declsData.declarations : [],
        available: declsData.available && typeof declsData.available === "object" ? declsData.available : {},
        config: declsData.config && typeof declsData.config === "object" ? declsData.config : {},
        backends: Array.isArray(declsData.backends) ? declsData.backends : [],
        facts: declsData.facts && typeof declsData.facts === "object" ? declsData.facts : {},
        host: declsData.host && typeof declsData.host === "object" ? declsData.host : {},
        project: Boolean(declsData.project),
        mode: resolvedMode,
        warn: typeof warn === "function" ? warn : undefined,
    });
    // LLM client: credentials from the local settings file — the same source the
    // proxy reads — so a settings save is honored on the next run without restarting.
    const settings = readSettings();
    const llm = createLlmClient({
        baseUrl: getUpstream(),
        apiKey: getApiKey(),
        model: settings.model || "",
        protocol: settings.api_protocol || "chat",
        reasoningEffort: settings.reasoning_effort || undefined,
        // A sentence about this turn that is not an event — a suspension that ate a
        // budget, a deadline re-armed because the process was not running — goes
        // where every other run line goes, so it lands on the same log timeline as
        // the turn it explains.
        note: (line) => say(`llm: ${line}`),
    });
    // Log and tool clients: one base URL, the mode from the resolved session.
    // The log ports carry the watcher too: `GET /api/log` is the read that failed
    // on the device, with its answer already in the tunnel's buffer.
    const logClient = createLogClient({ base: root, loop: watch, note: say });
    const toolClient = createToolClient({ base: root, mode: resolvedMode, note: say });
    // ---- a claim that lapsed under a turn that is still open -------------------
    //
    // The claim on the run slot is a LEASE, and the session gives it up BY ITSELF
    // when no heartbeat renews it for 120 s (agent/base.py LEASE_DEFAULT_S,
    // agent/server.py claim_watch_loop's claim_watch loop). A host that is still
    // driving the turn but has not been RUNNING — the eighth field report: the
    // Android build froze the process for 3 m 59 s in the middle of a run — comes
    // back holding nothing, and the append that ends the frozen step can arrive
    // BEFORE the heartbeat that would have taken the slot back. That is exactly
    // what happened on 2026-12-13: 12:54:35.264Z `POST /api/log` answered 409
    // `not_running`, and 12:54:35.266Z `POST /api/run/state` answered 200 — the
    // claim was taken again two milliseconds later (/tmp/clutch-server.log, with
    // `[loop] the engine was not running for 3m 59s` on the phone's side).
    //
    // Nothing about that turn was wrong. The slot was free, this window was the
    // one driving the turn, and the next request got it back. Yet the 409 failed
    // the run, and the page painted "run failed: POST …/api/log answered 409: this
    // session is not running the project; its lines belong to the run" over a turn
    // that was one write away from continuing — which is also why leaving the
    // session and coming back really did "fix" it: a fresh host process claims
    // from scratch, where a live one was still holding a claim the session had
    // dropped.
    //
    // So `not_running` is not read as the turn's verdict until the claim has been
    // asked for once more. Asking again is safe by construction: every one of
    // these refusals is answered BEFORE anything is written or executed
    // (agent/api/log.py's and agent/api/exec.py's `_write_refusal`), so a retry can
    // only do the work a second time if the first attempt did it — and the first
    // attempt did not.
    //
    // It is `hold()` and not a bare run-state POST because a window must not help
    // itself to a slot another window is really driving: that answers
    // `run_elsewhere` ("another window is running this project"), which is the
    // honest refusal of this file and has to reach the page, never be swallowed
    // into a retry.
    //
    // ONCE. A second `not_running` after the claim was asked for is not this
    // window's to heal, and it is thrown exactly as it came.
    function claimLapsed(e) {
        return Boolean(e) && e.status === 409 && e.code === "not_running";
    }
    async function afterLapse(what, again) {
        say(`${what}: the session no longer had this window's run claim (the lease lapsed while ` +
            `this device was not running); taking the claim again and going on`);
        await hold(); // throws `run_elsewhere` when another window really is driving
        return again();
    }
    // The loop's ports, with that one reading added. `read` is untouched: a GET
    // does not write, and its own answer is the snapshot the derive needs.
    const log = {
        read: () => logClient.read(),
        async append(event) {
            try {
                return await logClient.append(event);
            }
            catch (e) {
                if (!claimLapsed(e))
                    throw e;
                return afterLapse("append", () => logClient.append(event));
            }
        },
        async slideWindow(offset) {
            try {
                return await logClient.slideWindow(offset);
            }
            catch (e) {
                if (!claimLapsed(e))
                    throw e;
                return afterLapse("slideWindow", () => logClient.slideWindow(offset));
            }
        },
    };
    // createRunHost is synchronous; all async work is above.
    const loop = createRunHost({
        log,
        llm,
        tools: {
            schemas: () => tools.schemas(),
            ui: (name) => tools.ui(name),
            pathArg: (name) => tools.pathArg(name),
            async run({ call, signal }) {
                try {
                    return await toolClient.run({ call, signal });
                }
                catch (e) {
                    // the same lapse, caught before the tool ever ran: /api/exec refuses
                    // the claim before it dispatches (agent/api/exec.py), so the repeat
                    // cannot run the call twice
                    if (!claimLapsed(e))
                        throw e;
                    return afterLapse("exec", () => toolClient.run({ call, signal }));
                }
            },
        },
        session: {
            mode: resolvedMode,
            components: typeof components === "string" ? components : "",
            shell: typeof shell === "string" ? shell : "",
            memory: memory || null,
        },
        contextWindowBytes,
        limits,
        onEvent,
        // A tick's ask: continue the turn if nothing else is. Never a second wheel —
        // the session's own inflight counter decides (see wakeSoon below).
        wake: () => {
            void wakeSoon();
        },
        journalFor: typeof journalFor === "function" ? journalFor : undefined,
        warn: typeof warn === "function" ? warn : undefined,
    });
    // ---- the lease on the run slot (P2-3) --------------------------------------
    //
    // The loop lives here now, so "a run is in flight" has to be said from here.
    // Every other reader on the session side asks that one flag — /api/health's
    // in_flight (what the supervisor's reaping and the ready-check read), the
    // status frame a window gets when it reconnects, the project-switch gates,
    // the rollback gate, and the release handler's "write this run a final".
    // Until this existed only the retired backend loop (POST /api/run) wrote it,
    // so a window reconnecting mid-turn was told "idle" and a session could be
    // reaped under a live turn.
    //
    // It is a LEASE, not a latch. We renew it every HEARTBEAT_MS while a turn is
    // open, and a host that dies — kill -9, an OS reclaiming a phone, a tunnel cut
    // mid-turn — cannot renew, so the claim expires instead of locking the
    // session's project forever. The deadline is six heartbeats long on purpose:
    // the two wrong answers do not cost the same. A wrong "busy" delays a project
    // switch; a wrong "idle" paints a live run idle and can have the session
    // reaped under the turn that is using its .clc.
    //
    // A claim is AWAITED: "another driver holds this turn" (409 run_active) has to
    // stop this loop before it writes anything, or two drivers write one turn
    // twice. Everything else about the lease is bookkeeping and never refuses the
    // work: a session build without the endpoint (404) is remembered and never
    // asked again, and a transport failure is warned once — the turn can run, the
    // session will just report the wrong status until the next claim.
    const LEASE_MS = 120_000;
    const HEARTBEAT_MS = 20_000;
    const LEASE_TIMEOUT_MS = 10_000;
    // the claim's POST gets LEASE_TIMEOUT_MS unless a caller (a test) shrank it
    const leaseBudgetMs = typeof leaseTimeoutMs === "number" ? leaseTimeoutMs : LEASE_TIMEOUT_MS;
    const leaseProject = typeof project === "string" && project ? project : undefined;
    let leaseHeld = false;
    let leaseTimer = null;
    let leaseUnsupported = false; // the session has no /api/run/state (older build)
    let leaseWarned = false; // one warning per loss, not one per heartbeat
    // ---- the `lock` author (journal.ts) ---------------------------------------
    //
    // A claim on the run slot is something this file DOES: it posts busy=true, it
    // renews it, it gives it back. So it is the one that says so — not the page,
    // which can only watch a status frame, and not a watchdog, which can only
    // decide that not hearing anything means something. Those two are what used to
    // turn "my own window is driving" into "another window is running this".
    //
    // The entry names the SESSION and the PROJECT, because a claim nobody can
    // attribute is exactly what had to be guessed at before. Nothing is said when
    // there is no session to name: a claim about a lock with no subject is not a
    // fact (journal.ts's `claim:acquired` requires both), and inventing one here is
    // how a bystander's guess becomes a document.
    function sayClaim(value, cause) {
        if (typeof journalFor !== "function")
            return;
        let journal;
        try {
            journal = journalFor();
        }
        catch (e) {
            return;
        }
        if (!journal)
            return;
        const named = typeof session === "function" ? String(session() || "") : "";
        if (!named)
            return;
        try {
            journal.writer("lock").emit(value, {
                cause,
                ident: { session: named, slot: String(slot || ""), project: String(leaseProject || "") },
            });
        }
        catch (e) {
            // the claim itself stands; only the report failed
            say(`the run claim could not be reported (${(e && e.message) || e})`);
        }
    }
    async function leasePost(busy) {
        const ctl = new AbortController();
        // The claim's own budget, re-armed when the silence it measured was the
        // host's and not the session's: a heartbeat that expired because the app was
        // frozen did not lose the slot, and reporting "run state not reported" about
        // it on resume would be a warning about the platform written as a fault.
        let since = Date.now();
        let timer = null;
        const arm = () => {
            timer = setTimeout(() => {
                const silence = Date.now() - since;
                const held = loopWatch.suspensionHeld(watch, since, silence);
                if (held > 0) {
                    say(`the engine was not running for ${loopWatch.describe(held)} of the last ` +
                        `${loopWatch.describe(silence)}: the run claim gets its budget again`);
                    since = Date.now();
                    arm();
                    return;
                }
                ctl.abort();
            }, leaseBudgetMs);
        };
        arm();
        let r;
        let text;
        try {
            r = await fetch(`${root}/api/run/state`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    busy,
                    ...(leaseProject ? { project: leaseProject } : {}),
                    ttl_ms: LEASE_MS,
                }),
                signal: ctl.signal,
            });
            text = await r.text();
        }
        catch (e) {
            if (ctl.signal.aborted) {
                throw new Error(`POST /api/run/state: no answer within ${leaseBudgetMs}ms`);
            }
            throw e;
        }
        finally {
            clearTimeout(timer);
        }
        let parsed = {};
        try {
            parsed = text ? JSON.parse(text) : {};
        }
        catch (e) {
            parsed = {};
        }
        if (r.ok)
            return parsed;
        const err = new Error(`POST /api/run/state answered ${r.status}: ${(parsed && parsed.error) || r.statusText}`);
        err.status = r.status;
        err.code = (parsed && parsed.code) || null;
        // a refusal about somebody ELSE carries their own statement about themselves
        // (pid, session, since): the page names them, and knows which session's run
        // to wait for
        err.owner = (parsed && parsed.owner) || null;
        throw err;
    }
    // A lease that could not be renewed or released is not the turn's failure: it
    // only means the session's status may be stale. Said ONCE per loss, and never
    // thrown from a timer — a dead session must not fill the log every 20 s.
    function leaseTrouble(e) {
        if (leaseUnsupported)
            return;
        if (e && e.status === 404) {
            leaseUnsupported = true;
            say(`the session has no run-state endpoint (older build): ${e.message}`);
            return;
        }
        if (leaseWarned)
            return;
        leaseWarned = true;
        say(`run state not reported (${e && e.message ? e.message : e})`);
    }
    function heartbeat() {
        if (leaseTimer)
            return;
        leaseTimer = setInterval(() => {
            leasePost(true).catch((e) => leaseTrouble(e));
        }, HEARTBEAT_MS);
        // the heartbeat must not be a reason for the host process to stay alive
        if (typeof leaseTimer.unref === "function")
            leaseTimer.unref();
    }
    // Claim the run (or renew the claim we already hold). Throws only when the RUN
    // is somebody else's — the one answer the work must not ignore. That refusal
    // is `run_elsewhere`, never `run_active`: `run_active` already means "this
    // window is driving this turn" (ui/src/host/main.ts refuseIfDriving), which
    // the page treats as a fact and stays on, while this one is another window's
    // run on the same .clc, which the page must show as read-only instead.
    async function hold() {
        if (leaseUnsupported)
            return;
        let answer;
        try {
            answer = await leasePost(true);
        }
        catch (e) {
            if (e && e.code === "run_active") {
                const err = new Error("another window is running this project");
                err.status = e.status;
                err.code = "run_elsewhere";
                err.owner = e.owner || null;
                throw err;
            }
            leaseTrouble(e);
            return;
        }
        if (answer && answer.busy === false) {
            // a claim that answers "not busy" is not a claim: a session build that
            // accepts the request but does not know the field is not one we can lean on
            leaseTrouble(new Error("the session did not take the claim"));
            return;
        }
        leaseHeld = true;
        leaseWarned = false;
        sayClaim("acquired", "run");
        heartbeat();
    }
    // Give the slot back. Always safe to call: Stop can arrive twice, a step can
    // fail after the lease already expired, and the session answers the release
    // with "I was not holding it" rather than an error.
    function release() {
        const held = leaseHeld;
        leaseHeld = false;
        if (leaseTimer) {
            clearInterval(leaseTimer);
            leaseTimer = null;
        }
        if (leaseUnsupported)
            return Promise.resolve();
        return leasePost(false).then((answer) => {
            if (held && answer && answer.released === false) {
                // our claim was gone before we released it: it expired, or another
                // driver took the slot while this turn was still writing to the log
                say("the run slot was no longer ours when the turn ended (the lease expired or another driver took it)");
                sayClaim("released", "expired");
            }
            else if (held) {
                sayClaim("released", "released");
            }
        }, (e) => leaseTrouble(e));
    }
    // Does the log still hold an open turn? Open keeps the lease and the
    // heartbeat; closed (a final was written, Stop was flushed, or there was
    // nothing to drive) gives it back. Asking the LOG rather than trusting this
    // file's own memory is the same rule the loop follows: no state, only the log.
    async function settle() {
        let phase = null;
        try {
            const st = await loop.state();
            phase = st && typeof st.phase === "string" ? st.phase : null;
        }
        catch (e) {
            // a log we cannot read is not proof the turn ended: keep the claim and let
            // it expire if this really was the end
            heartbeat();
            return;
        }
        if (phase === "idle") {
            await release();
            return;
        }
        heartbeat();
    }
    // A rejected entry point is not always the end of the turn. `run_active` is
    // the exception that matters: it means this window's OTHER wheel is already
    // driving the same turn (the Stop flush that arrives before the drive under it
    // unwinds — ui/src/host/main.ts stopAndFlush), and releasing here took the
    // claim away from that wheel while it was still writing its `aborted` final.
    // The append then answered 409 `not_running` (agent/api/base.py) and the page
    // painted the server's refusal as "run failed: POST …/api/log answered 409".
    // So that one case asks the LOG instead (settle): open keeps the claim, idle
    // gives it back. Every other failure gives the slot back at once — a start on
    // an already open turn, or a session that went away, wrote nothing and must
    // not leave the session reporting busy (section 19 of tests/run-session).
    async function settleFailure(e) {
        if (e && e.code === "run_active")
            await settle();
        else
            await release();
    }
    // "A turn is being driven on this device right now" (P5-2). Not the same fact
    // as the lease: the lease also stays held between two page calls while the turn
    // is open (settle keeps the heartbeat), and a phone must not keep its CPU awake
    // for a turn nobody is stepping. What the wake lock may follow is work that is
    // actually pending, so this counts the entry points themselves: true when the
    // first one enters, false when the last one returns. A counter, not a boolean,
    // because Stop's flush can arrive while a drive is still unwinding — the outer
    // call must not clear a marker the inner one still needs.
    let inflight = 0;
    function noteBusy(delta) {
        const was = inflight > 0;
        inflight += delta;
        const now = inflight > 0;
        if (was === now)
            return;
        if (typeof onBusy !== "function")
            return;
        try {
            onBusy(now);
        }
        catch (e) {
            // the marker is a courtesy to a native service, never the turn's business
            say(`could not report ${now ? "busy" : "idle"}: ${(e && e.message) || e}`);
        }
    }
    // A tick's ask (client-tools.ts's `wake`): continue the turn if nothing else
    // is. Never a second wheel — a step already in flight has its next derive
    // coming, and that derive reads the tick's own line. With nothing in flight
    // the appended message IS a durable open turn, so run("") drives it; `start`
    // would refuse an empty task and refuses from a non-idle turn anyway. The
    // phase is read first because a drive that finished between the tick's append
    // and this call leaves nothing open, and run("") on an idle log is a
    // TypeError, not a turn. The lease is taken by run() like any other drive, so
    // a session that has lost its slot answers 409 and this is a warning, not a
    // failed turn.
    async function wakeSoon() {
        if (inflight > 0)
            return;
        let now;
        try {
            now = await loop.state();
        }
        catch (e) {
            say(`tick: could not read the turn: ${(e && e.message) || e}`);
            return;
        }
        if (!now || now.phase === "idle")
            return;
        try {
            await run("");
        }
        catch (e) {
            say(`tick: could not continue the turn: ${(e && e.message) || e}`);
        }
    }
    async function start(task) {
        noteBusy(1);
        try {
            await hold();
            try {
                const out = await loop.start(task);
                await settle();
                return out;
            }
            catch (e) {
                await settleFailure(e); // run_active keeps the claim: the other wheel is still writing
                throw e;
            }
        }
        finally {
            noteBusy(-1);
        }
    }
    async function step() {
        noteBusy(1);
        try {
            await hold();
            try {
                const out = await loop.step();
                await settle();
                return out;
            }
            catch (e) {
                await settleFailure(e); // run_active keeps the claim: the other wheel is still writing
                throw e;
            }
        }
        finally {
            noteBusy(-1);
        }
    }
    async function drive() {
        noteBusy(1);
        try {
            await hold();
            try {
                const out = await loop.drive();
                await settle();
                return out;
            }
            catch (e) {
                await settleFailure(e); // run_active keeps the claim: the other wheel is still writing
                throw e;
            }
        }
        finally {
            noteBusy(-1);
        }
    }
    async function run(task) {
        noteBusy(1);
        try {
            await hold();
            try {
                const out = await loop.run(task);
                await settle();
                return out;
            }
            catch (e) {
                await settleFailure(e); // run_active keeps the claim: the other wheel is still writing
                throw e;
            }
        }
        finally {
            noteBusy(-1);
        }
    }
    // Stop stays SYNCHRONOUS: ui/main.js's stopAndFlush() calls it and then steps,
    // which is where the aborted final is written and settle() sees idle — but
    // only when no drive of this instance is in flight. With one in flight, that
    // wheel writes the final itself and the flush must not drive again
    // (ui/src/host/main.ts stopAndFlush, `driving`). A stop that never gets that
    // step leaves the turn open on disk and lets the lease expire by itself — the
    // honest picture either way.
    function stop() {
        loop.stop();
    }
    async function state() {
        return loop.state();
    }
    // The shell tells the page that a recovery it is carrying out is still the
    // same turn (outage.ts redriveAfterOutage): without it an outage painted
    // `error` and the button fell back to Run while the session was being
    // re-bound under the user's Stop.
    function status(value) {
        if (typeof onEvent !== "function")
            return;
        try {
            onEvent({ type: "state_update", key: "execution_status", value });
        }
        catch (e) {
            /* display only: a page that cannot be painted has not changed the work */
        }
    }
    return { start, stop, step, drive, run, state, status };
}
// The LLM facts a run instance is BUILT from. A settings save must reach the
// next turn of an existing tab, so callers compare this before reusing a cached
// instance; the key is part of the fingerprint but never logged.
function llmSettingsRev() {
    const s = readSettings() || {};
    return JSON.stringify({
        upstream: getUpstream(),
        key: getApiKey(),
        model: s.model || "",
        protocol: s.api_protocol || "",
        effort: s.reasoning_effort || "",
    });
}
module.exports = { createSessionRun, FETCH_TIMEOUT_MS, llmSettingsRev };
