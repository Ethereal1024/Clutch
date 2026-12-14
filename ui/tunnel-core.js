// GENERATED FILE — do not edit; edit src/host/tunnel-core.ts and run `npm run build:host`.
// source sha256: 7c8595e604182b1a15eafd07db60ca662adc03a68d39dcd5ba6fd14746db17d7

"use strict";
// the tunnel's state object, its wire constants, and the log every phase writes to
//
// The tunnel is one connection with one lifetime, and five modules work on it
// (net, remote, bootstrap, lifecycle, connect). This file is the sixth and the
// only one that declares mutable state: a phase that must remember something
// across calls puts the field here, so the question "who owns this" has
// exactly one answer, and a fresh state object gets a fresh tunnel. Each state
// is reached by its tunnel id (see tunnelId/stateFor), so ONE process can hold
// more than one hop; ssh-tunnel hands each bound instance its own object. The
// ports and timeouts are the wire contract with the remote host; tunnelLog
// appends to ~/.clutch/tunnel.log, which holds whatever the caller passed in —
// including an SSH password in plaintext (see the module header of
// ssh-tunnel.js).
Object.defineProperty(exports, "__esModule", { value: true });
const os = require("os");
const path = require("path");
const fs = require("fs");
// ---- the state factory ----
// Create an independent tunnel state object. Multiple tunnels (to different hosts)
// each have their own state. The global `state` below is created once for
// backward compatibility with existing code.
function createTunnelState(id = null, pinned = false) {
    return {
        // The tunnel's KEY: `user@host:port`, or null on a state no dial has
        // answered for yet. It is the connection record's own name — the same triple
        // as settings-mirror's sshSecretId — and it is never parsed: it is a Map key
        // and an equality test, so upper layers can hold one and compare it without
        // knowing what it is made of. A tab remembers it across restart, which is
        // why the id exists at all and why it cannot be the host's address: loopback
        // is only unique relative to a device (a local supervisor and a remote one
        // are both 127.0.0.1:8890), and the same address under two users is two
        // execution contexts with different homes and locks.
        id,
        // Whether this instance IS the hop its id names (stateFor(id) created it for
        // that key) or the window's own tunnel, which a picker dial may MOVE to
        // another host. A pinned instance never renames: a connect for another
        // endpoint is a DIFFERENT tunnel, and tunnel-connect refuses it instead of
        // moving a wire other tabs are working through.
        pinned,
        sshClient: null,
        // The host THIS hop belongs to: { host, user, port }, or null with no hop.
        // One tunnel carries one host, and connectTunnel may only ever hand it back
        // for that host — a request for another one is a MOVE and has to dial its own
        // wire (see the reuse gate in tunnel-connect). Keeping the target here (and
        // not in the renderer) is what lets the engine ladder, the page's redial and
        // a picker switch share the one answer.
        target: null,
        localSrv: null,
        // The supervisor forward that is LISTENING on this hop right now, as the
        // `forward` author last stated it: { url, via, epoch } or null. It is kept on
        // the state so a teardown (stopTunnel, a wire death) can say which route it
        // closed, with the machine it served, even after state.target is gone.
        routeOpen: null,
        sftpHandle: null,
        sftpUnavailable: false, // the current host has no SFTP subsystem: use exec uploads
        currentUrl: null,
        wasDisconnected: true,
        lastStrategy: null,
        lastHome: null,
        lastProbe: null, // the target's last probe: what a restart has to match
        healTimer: null,
        // The heal round asking RIGHT NOW — the round's own object, or null. A round
        // is several questions over a wire that is already suspect (a patient poll,
        // an exec about the far side's own port), so it routinely outlives the 15 s
        // interval and the timer ticks into a round that has not answered yet. Two
        // rounds in flight both find the forward bad, both rebound it, and the second
        // teardown lands on a window whose streams were fine: that is the field's
        // "Connection lost" over a link that never died. The field holds the
        // IDENTITY of the round (not a boolean) so a round from a hop that is already
        // gone can neither block the next hop's healing nor clear another round's
        // title.
        healing: null,
        // How the CURRENT hop's wire died BY ITSELF ("lost the socket", "closed"),
        // null while it lives and reset at the start of every dial. It exists so a
        // connect that was still building when the far side cut the link can say
        // that, instead of borrowing the verdict for a tunnel the USER stopped:
        // both leave the client null, and they are not the same event.
        wireLost: null,
        // How the CURRENT hop authenticated, in the only form the next dial needs:
        // true when this process offered a secret (typed once, or the cached one),
        // false when it offered none (a key or the agent), undefined when this process
        // never authenticated this hop at all (taken over from another bound tunnel,
        // or dialled by a version that did not record it). The ladder asks THIS to know
        // whether a redial has anything to authenticate with — the hop's own record,
        // instead of a guess read back out of the settings mirror.
        usedSecret: undefined,
        // When this hop last DID something successfully (ms since epoch; null = never):
        // a gate passed, a heal round came back, a forward answered. It is the
        // EVIDENCE behind the status — "is this hop alive?" answered by what it last
        // managed to do, not by whether an ssh client object still exists.
        lastOk: null,
        // What this hop last ANNOUNCED (tunnel-lifecycle's announceHop), as the JSON of
        // its own status. A number would have to name which field changed; the shape
        // said in one string is enough for the one question a call site asks — "is
        // this worth telling anybody?" — and it makes every announcement idempotent.
        announced: null,
        // Who hears that this hop CHANGED (up / dialling / down, its url, its target).
        // Per state, forwarded by ssh-tunnel to the aggregate onHopChanged: the same
        // shape as endListeners, and deliberately not the same channel — an END is a
        // loss a window acts on, and a hop coming UP is not.
        hopListeners: new Set(),
        sessionForwards: new Set(),
        endListeners: new Set(),
    };
}
// ---- the global state (backward compatibility) ----
// One object, not thirteen module-level lets: the field a function assigns is
// visible to every other module on the next call, with no export to keep in step.
//
// `let`, not `const`: the window's own tunnel can be HANDED OVER to the host it is
// on (keepPrimaryHop below — a picker's move that leaves a tab still working
// through that hop), and the primary role then has to move to a fresh, empty state.
// Every reader of the primary takes it from primary()/stateFor(null) at call time,
// which is what makes that swap safe: the handed-over state is still the state its
// id's bound instance was built over, so the claims riding it never notice.
let state = createTunnelState(null);
// ---- tunnel ids ----
// The one place a key is BUILT. Everything else compares two of them.
function tunnelId(host, user, port) {
    return `${String(user || "")}@${String(host || "")}:${Number(port) || 22}`;
}
// ---- multi-tunnel registry ----
// Maps tunnelId to its state object. The default/primary tunnel — the one the
// window's own picker drives — is keyed as "__primary__" and is the object every
// module bound before a host was named works on; a state that has been named by
// a dial is ALSO registered under its id, so a later caller asking for that host
// gets the same object rather than a second, empty one.
const PRIMARY_KEY = "__primary__";
const tunnelRegistry = new Map();
tunnelRegistry.set(PRIMARY_KEY, state);
// Put a state under the id it answers for. Called when stateFor makes a pinned
// instance, and by tunnel-connect when the window's own tunnel is NAMED by a
// dial: the key must then name the state that really speaks for that host, or
// tunnelFor(id) hands back an empty placeholder while the live client sits on
// another object — two answers to one question.
//
// A previous holder that is an empty placeholder (no wire, no host recorded) is
// dropped rather than left beside it: listTunnels() names a host ONCE. A LIVE
// previous holder is never dropped here — its client may be serving windows —
// and the caller has to have seen it before it dialled (tunnel-connect's reuse
// gate). The old key of a state that is being REnamed is dropped by name().
function register(st) {
    if (!st || !st.id)
        return st;
    const previous = tunnelRegistry.get(st.id);
    if (previous && previous !== st && !previous.sshClient && !previous.target) {
        tunnelRegistry.delete(st.id);
    }
    tunnelRegistry.set(st.id, st);
    return st;
}
// Name the window's own tunnel after the host a dial is for. The old key goes
// when it named THIS state (a moved tunnel would otherwise be listed twice, and
// by a host it is no longer on); a pinned instance is never renamed.
function name(st, id) {
    if (!st || st.pinned || !id)
        return st;
    if (st.id && st.id !== id && tunnelRegistry.get(st.id) === st)
        tunnelRegistry.delete(st.id);
    st.id = id;
    return register(st);
}
// The state for `id`: the primary for null/undefined (the un-named tunnel), the
// primary again once a dial has named it with this id, the registered one for a
// key this process already holds, and a fresh registered state for a key it does
// not. Never returns null — an id is a name, not a lookup that can fail.
function stateFor(id) {
    if (id == null)
        return state;
    if (state.id === id)
        return state;
    const known = tunnelRegistry.get(id);
    if (known)
        return known;
    const fresh = createTunnelState(id, true);
    register(fresh);
    return fresh;
}
function primary() {
    return state;
}
// The state this process already holds for `id`, or null. Never creates one:
// it answers "is somebody serving that host right now?" without making an
// endpoint out of the question (tunnel-connect's reuse gate).
function held(id) {
    if (id == null)
        return state;
    if (state.id === id)
        return state;
    return tunnelRegistry.get(id) || null;
}
// ---- the primary role changes hands ----
//
// One state, one bound instance, one wire, one exec bridge (ssh-tunnel's `bound`
// is keyed by the state): the window's own tunnel and a tab's hop to the SAME host
// are the same object as soon as a dial names the primary. That is why one hop
// carries both forwards and why the picker's move could take a working tab with it.
//
// These two are the two directions of the hand-over:
//
//   keepPrimaryHop() — the picker is moving this window OFF the host, but a claim
//   (a tab on that same machine) is still working through the hop. Closing it is
//   what made that tab's session — and the run in flight on it — die with
//   "run state not reported (fetch failed)". So the wire stays, the state answers
//   for the host's id from here on and NOT for the window, and a fresh empty state
//   becomes the window's own: the move really landed (executors.defaultId() reads
//   the new primary and finds no hop), the next dial names the new one, and the tab
//   keeps the very same local forward and URL it was using.
//
//   adoptPrimary(id) — the other direction: the picker connects this window to a
//   host a tab already dialled as its own endpoint. There is exactly one client per
//   machine (the reuse gate in tunnel-connect reuses that hop rather than opening a
//   second), so the window's own tunnel must BE that state — otherwise the window
//   would be "connected" while its default slot still resolves to no hop at all and
//   claims a session on this machine.
function keepPrimaryHop() {
    const kept = state;
    if (!kept.id || !kept.sshClient)
        return null; // no wire, or no host to answer for
    // the one key it answers for from now on: register() keeps the id it was named
    // with, and the primary role goes to a fresh state nobody has dialled
    kept.pinned = true;
    register(kept);
    state = createTunnelState(null);
    tunnelRegistry.set(PRIMARY_KEY, state);
    return kept.id;
}
function adoptPrimary(id, from = state) {
    // the question is the PRIMARY's: a named hop's connect (a ladder's redial for
    // that endpoint) may not hand itself the window's own role
    if (from !== state)
        return null;
    if (id == null || state.pinned || state.sshClient || state.id)
        return null; // the window has a hop of its own
    const hop = held(id);
    if (!hop || hop === state || !hop.sshClient || !hop.currentUrl)
        return null;
    hop.pinned = false; // it is the window's own tunnel now, and that one may MOVE
    state = hop;
    tunnelRegistry.set(PRIMARY_KEY, hop);
    return hop.id;
}
// Every state a dial has named, primary included if it has one. This is what
// "which hops does this process hold" means; it says nothing about liveness.
function tunnels() {
    const list = [];
    for (const st of tunnelRegistry.values()) {
        if (st.id)
            list.push(st);
    }
    return list;
}
// ---- the wire contract ----
const LOG_FILE = path.join(os.homedir(), ".clutch", "tunnel.log");
const REMOTE_API_PORT = 8890;
const CONNECT_TIMEOUT_MS = 15000;
const HEAL_INTERVAL_MS = 15000;
// ---- the reverse channels ----
//
// Everything the far side may open a connection INTO this machine for is one row
// here: the port it asks sshd to listen on, and the loopback listener on THIS
// machine that answers it. The accept handler (tunnel-connect's "tcp
// connection") routes by destPort through this table, so a second channel is a
// row plus the module that starts its listener — the tunnel itself never learns
// another special case, and a port nobody asked for is refused instead of
// dialled blind.
//
// `remote` is where the far side actually listens: null until an install has
// landed (tunnel-connect's installReverseForward writes it), and `preferred` —
// the contract port, when a row has one — while it is still in flight.
const channels = new Map();
// preferred is optional on purpose: a channel that only ever lives on a port the
// far side picks has no contract port, and null says so.
function registerChannel(name, { preferred, local, remote, setRemote, what }) {
    if (typeof name !== "string" || !name)
        throw new Error("a reverse channel needs a name");
    if (typeof local !== "function")
        throw new Error(`reverse channel "${name}" has no local listener to route to`);
    // Where the granted port is remembered: the row's own field, unless the caller
    // brings its own getter/setter pair. Half a pair is a channel that can read
    // where it listens and never write it, which cannot be what anyone meant.
    const hasRemote = typeof remote === "function";
    const hasSetRemote = typeof setRemote === "function";
    if (hasRemote !== hasSetRemote) {
        throw new Error(`reverse channel "${name}" must give both remote() and setRemote(), or neither`);
    }
    const port = Number(preferred);
    const own = { port: null };
    const row = {
        name,
        preferred: Number.isFinite(port) && port > 0 ? port : null,
        local,
        remote: hasRemote ? remote : () => own.port,
        setRemote: hasSetRemote ? setRemote : (granted) => {
            own.port = granted;
        },
        // what the far side is reaching, for the one log line each install writes:
        // "listening 127.0.0.1:<port> -> plugin endpoint :<port>" reads better than
        // a name
        what: what || name,
    };
    channels.set(name, row);
    return row;
}
// The row a connection naming `port` belongs to, or null for a port this process
// never asked the far side for. Order matters and is deliberate: a port some row
// HAS been granted wins over one another row merely prefers, so a channel that
// moved does not answer on its contract port any more — that listener belongs to
// a session that is gone, and answering it would be answering as somebody else.
function channelFor(port) {
    const n = Number(port);
    if (!Number.isFinite(n))
        return null;
    for (const row of channels.values()) {
        const granted = row.remote();
        if (granted != null && Number(granted) === n)
            return row;
    }
    for (const row of channels.values()) {
        if (row.remote() == null && row.preferred === n)
            return row;
    }
    return null;
}
// ---- the log is bounded ------------------------------------------------------
//
// tunnelLog writes every ssh2 debug line of every attempt, unconditionally
// (tunnel-connect.ts), and nothing ever rotated the file: one install's log
// reached 258 MB. It stays this verbose — that is what makes a tunnel failure
// diagnosable — but a runaway file fills a disk and makes every append slower, so
// the file rolls at LOG_CAP into ONE older file, and that older file keeps only
// its tail (the newest lines are the ones that explain the failure). 32 MB is the
// ceiling for the whole archive, whatever the log rate.
const LOG_CAP = 16 * 1024 * 1024;
let logBytes = -1; // -1 = not measured in this process yet
function logSize() {
    try {
        return fs.statSync(LOG_FILE).size;
    }
    catch (e) {
        return 0;
    }
}
// Keep the last `cap` bytes of a file. Reads only that window, so an oversized
// file left by an older build never has to be loaded whole.
function trimTail(file, cap) {
    const size = fs.statSync(file).size;
    if (size <= cap)
        return;
    const buf = Buffer.alloc(cap);
    const fd = fs.openSync(file, "r");
    let got = 0;
    try {
        while (got < cap) {
            const n = fs.readSync(fd, buf, got, cap - got, size - cap + got);
            if (!n)
                break;
            got += n;
        }
    }
    finally {
        fs.closeSync(fd);
    }
    fs.writeFileSync(file, buf.subarray(0, got), { mode: 0o600 });
}
// tunnel.log -> tunnel.log.1, replacing the previous archive.
function rollLog() {
    const prev = LOG_FILE + ".1";
    try {
        fs.rmSync(prev, { force: true });
    }
    catch (e) {
        /* nothing to drop */
    }
    try {
        fs.renameSync(LOG_FILE, prev);
    }
    catch (e) {
        return; // could not move it: the current file stays, and stays bounded by the caller
    }
    try {
        trimTail(prev, LOG_CAP);
    }
    catch (e) {
        /* a log too big to trim is still not the tunnel's problem */
    }
}
// The log is created 0600, never by the first append: it holds whatever the
// caller passed in, and that includes an SSH password in plaintext.
function ensureLog() {
    if (!fs.existsSync(LOG_FILE))
        fs.writeFileSync(LOG_FILE, "", { mode: 0o600 });
}
function tunnelLog(...args) {
    try {
        const dir = path.dirname(LOG_FILE);
        if (!fs.existsSync(dir))
            fs.mkdirSync(dir, { recursive: true });
        ensureLog();
        if (logBytes < 0) {
            // the first line of this process measures the file: a log an older build
            // left huge is rolled ONCE here instead of growing forever
            logBytes = logSize();
            if (logBytes > LOG_CAP) {
                rollLog();
                logBytes = 0;
                ensureLog(); // the roll took the file away; this keeps it 0600
            }
        }
        const line = `[${new Date().toISOString()}] ${args.join(" ")}\n`;
        fs.appendFileSync(LOG_FILE, line, "utf-8");
        logBytes += Buffer.byteLength(line);
        if (logBytes > LOG_CAP) {
            rollLog();
            logBytes = 0;
        }
    }
    catch (e) {
        /* logging must never break the tunnel */
    }
}
// ---- the channels this process serves ----
//
// The frontend plugin endpoint (the channel the far side calls a component that
// runs HERE through) is the only row, and it is registered by the module that
// owns its listener (plugin-link, one registerChannel call at the moment the
// listener starts) — the accept handler routes it with no change here or in
// tunnel-connect. There is no model row: the run's model calls happen on this
// machine (ui/llm-client), so no far-side session reaches a model through the
// tunnel.
// ---- the compat surface ----
//
// Before tunnels were instances, each hop module was a bag of functions and a
// caller could `require("./tunnel-bootstrap")` and call installServer directly.
// That has to keep working — tests and android/host do exactly that — so a hop
// module exports `{ attach, ...compatSurface(part, names) }`: getters that
// resolve the name against the PRIMARY tunnel's attached part AT CALL TIME. A
// getter, not a copied value, because ssh-tunnel is the module that binds the
// primary and it requires the hop modules first: reading at load would close the
// cycle we are trying to avoid.
// `base` is the module's own exports (attach); the compat names are defined ON
// that object as getters rather than copied into it, because a copy — spread,
// Object.assign — evaluates the getter at load, which is exactly the cycle this
// exists to avoid.
function compatSurface(part, names, base = {}) {
    const out = Object.assign({}, base);
    for (const name of names) {
        Object.defineProperty(out, name, {
            enumerable: true,
            configurable: true,
            get() {
                const api = require("./ssh-tunnel").primaryTunnel()[part];
                const value = api && api[name];
                if (value === undefined) {
                    throw new Error(`tunnel: the primary tunnel has no ${part}.${name}`);
                }
                return value;
            },
        });
    }
    return out;
}
module.exports = {
    REMOTE_API_PORT,
    CONNECT_TIMEOUT_MS,
    HEAL_INTERVAL_MS,
    channels,
    registerChannel,
    channelFor,
    tunnelLog,
    tunnelId,
    PRIMARY_KEY,
    stateFor,
    register,
    name,
    primary,
    held,
    tunnels,
    keepPrimaryHop,
    adoptPrimary,
    compatSurface,
};
// `state` is exported through a GETTER: the primary role can be handed over
// (keepPrimaryHop), and a value copied at require time would name the state the
// window has already left. Read through the property, it is always the live one.
Object.defineProperty(module.exports, "state", { enumerable: true, get: () => state });
