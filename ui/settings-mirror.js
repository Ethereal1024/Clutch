// GENERATED FILE — do not edit; edit src/host/settings-mirror.ts and run `npm run build:host`.
// source sha256: 2b58783544f520130589161b40b9c88303b40b098e13416a710e6385acefde4b

"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
// The ~/.clutch/settings.json mirror (shared by the Electron shell and the
// Android host): the UI's localStorage is the source of truth, this flat file
// is what session children + the LLM proxy actually read. os.homedir()
// resolves per platform (Android: N2 sets HOME to the app's filesDir before
// Node boots, so the same call lands in the right place on both).
//
// ssh_secrets (below) is the one map whose source of truth IS this file: the
// tunnel layer caches the per-host auth secret (password or key passphrase)
// here, the same shape api_key already has — an explicit caller value first,
// then this file (cf. llm-proxy.js getApiKey). Like api_key it is plaintext
// in a 0600 file; forgetSshSecret (or deleting the map) clears it.
const fs = require("fs");
const os = require("os");
const path = require("path");
function mirrorPath() {
    return path.join(os.homedir(), ".clutch", "settings.json");
}
// The mirror as it is on disk. ABSENT (no file yet, or an empty one) is null —
// a machine that has never been configured, which every caller reads as "nothing
// set yet". A file that EXISTS and does not parse is NOT that: it is a fact about
// bytes the user may have hand-edited, and ssh_secrets — the only copy of a
// cached password — lives nowhere else. Answering "nothing set" for it is what
// let the next save, heal or forget write a one-key object over the whole file,
// so this throws instead. Every caller has a place to say it: the
// UI save answers {ok:false, error}, the LLM proxy answers 502 with it, a session
// start and a download fail with it.
//
// Throwing is right for every READER, because none of them knows what those bytes
// held. The one caller that does is the whole-document heal (ensureSettingsMirror):
// the renderer's config, the file's source, is in hand there, and it is the single
// place allowed to move such a file — aside, as settings.json.corrupt, never over
// an earlier kept one. "Fix or delete that file" cannot be the only way out on the
// phone, where the file sits under the app's own filesDir and no file manager ever
// reaches it.
// One error for "this file exists and is not settings": the sentence a refusing
// caller shows the user (it says what to do), and `reason` alone for the one caller
// that does not refuse — the boot heal, which keeps the bytes aside. Both are built
// here so the two can never drift.
function unreadable(reason) {
    const e = new Error(`~/.clutch/settings.json ${reason}; it was left untouched — fix or delete that file`);
    e.reason = reason;
    return e;
}
function readMirror() {
    let raw;
    try {
        raw = fs.readFileSync(mirrorPath(), "utf-8");
    }
    catch (e) {
        if (e && e.code === "ENOENT")
            return null;
        throw e;
    }
    if (!raw.trim())
        return null;
    let doc;
    try {
        doc = JSON.parse(raw);
    }
    catch (e) {
        throw unreadable(`cannot be read (${e && e.message})`);
    }
    // parses, but is not the object this file holds (an array, a number, a
    // string): the same "exists and is not readable as settings" case the parse
    // error is, just later. Folding it to {} would let the next write replace it.
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
        throw unreadable("does not hold a settings object");
    }
    return doc;
}
// A legacy {profiles, active} file resolves to the active profile's values, the
// same rule the LLM proxy applies. An `active` name with no profile behind it is
// a broken file, not an empty config: folding it to {} would write one profile
// over all of them on the next save.
function activeProfile(cur) {
    if (!cur || !cur.profiles)
        return cur;
    const p = cur.active ? cur.profiles[cur.active] : null;
    if (!p) {
        throw new Error(`~/.clutch/settings.json names LLM profile "${cur.active}" and holds no such profile; fix or delete that file`);
    }
    return p;
}
// The one way these bytes reach disk: a temp file beside the real one, fsync'd,
// then a rename over it.
//
// writeFileSync alone OPENS WITH O_TRUNC, so the window between "the file is
// empty" and "the file is written" contains a file that exists and does not
// parse — and the app can be killed in exactly that window (Android reclaims the
// process, the user swipes it away, the engine is stopped). What is left then is
// not "no settings yet": it is settings NOBODY CAN READ, which every reader above
// refuses, so every later launch reports "Could not rebuild ~/.clutch/settings.json"
// and the file stays broken until somebody deletes it by hand. A rename is one
// step: a reader sees the old document or the whole new one, never a tear.
function writeMirrorFile(doc) {
    const p = mirrorPath();
    const tmp = `${p}.${process.pid}.tmp`;
    fs.mkdirSync(path.dirname(p), { recursive: true });
    try {
        fs.unlinkSync(tmp); // a temp left by a kill is not this write's file
    }
    catch (e) {
        /* none there */
    }
    // 0600 at creation: it holds api_key and ssh_secrets
    const fd = fs.openSync(tmp, "wx", 0o600);
    try {
        fs.writeFileSync(fd, JSON.stringify(doc, null, 2));
        fs.fsyncSync(fd); // the bytes are durable BEFORE the name points at them
    }
    finally {
        fs.closeSync(fd);
    }
    fs.renameSync(tmp, p);
}
// The flat mirror the backend + LLM proxy read; (re)written on every UI save.
/**
 * @param {any} data the renderer's config object ({} when nothing is set yet)
 */
function writeSettingsMirror(data) {
    const stored = readMirror() || {}; // unreadable: throws, nothing is written over it
    const secrets = stored.ssh_secrets; // not profile state: must survive the fold below
    const cur = activeProfile(stored) || {}; // legacy map: keep the active profile's values
    const upd = {};
    for (const k of ["base_url", "model"]) {
        if (data && data[k])
            upd[k] = data[k];
    }
    if (data && data.api_key)
        upd.api_key = data.api_key;
    // empty string clears the knob (provider default), undefined keeps it
    if (data && data.reasoning_effort !== undefined)
        upd.reasoning_effort = data.reasoning_effort;
    if (data && data.api_protocol !== undefined)
        upd.api_protocol = data.api_protocol;
    // the source mirror (ui/net-fetch.js reads it per fetch, and the Android host's
    // artifact downloads read the same key): same rule as the knobs above — an
    // empty string clears it, undefined keeps whatever is there. It is written
    // through this path on purpose: on the phone this file is the ONLY place
    // mirrorPrefix() can read a mirror from, so a UI save is the only way to set
    // one there at all (report: downloads still needed a VPN).
    if (data && data.source_mirror !== undefined)
        upd.source_mirror = String(data.source_mirror || "").trim();
    const flat = Object.assign({}, cur, upd);
    if (secrets)
        flat.ssh_secrets = secrets;
    writeMirrorFile(flat);
}
// Move bytes readMirror refused OUT of the way, never out of existence: one
// rename, so neither name is ever half a document, and a name no earlier
// quarantine is holding (a second break must not be the end of the first copy).
// Returns the name it landed on, for the caller to say out loud.
function quarantineMirror(why) {
    const p = mirrorPath();
    for (let i = 0;; i++) {
        const kept = i ? `${p}.corrupt.${i}` : `${p}.corrupt`;
        if (fs.existsSync(kept))
            continue;
        try {
            fs.renameSync(p, kept);
        }
        catch (e) {
            throw new Error(`${(why && why.reason) || (why && why.message) || why}; and keeping it as ~/.clutch/${path.basename(kept)} failed (${(e && e.message) || e})`);
        }
        return path.basename(kept);
    }
}
// Self-heal the mirror: it is derived state that only a UI save recreates — if it
// went missing or blank while localStorage still holds the config, the next
// session silently boots with an EMPTY LLM config. Rebuild from the renderer's
// copy, but ONLY then, and never over a file that PARSES: an existing readable one
// may hold intentional manual edits, and nothing here is entitled to replace them.
//
// A file that exists and does not parse is the one case this call may not answer
// with "fix or delete that file": the config it was derived from is right here, and
// on the phone the file lives under the app's own filesDir where nothing can reach
// it, so that answer repeats on every launch with the LLM config unusable for good.
// The bytes are not ours to destroy, though — they are moved aside as
// settings.json.corrupt (quarantineMirror), the same answer the page already gives
// a localStorage record that will not parse. readMirror's throw goes on protecting
// the file from every caller that does NOT hold the config: a save, a forget, the
// proxy.
/**
 * @param {any} data the renderer's config object ({} when nothing is set yet)
 * @param {(msg: string) => void} [log] one line per heal, for the tunnel log
 * @returns {{ ok: boolean, healed: boolean, kept: string }} kept is the name the
 *   unreadable bytes were moved to, "" when nothing was moved
 */
function ensureSettingsMirror(data, log = () => { }) {
    let cur;
    let kept = "";
    try {
        cur = readMirror();
    }
    catch (e) {
        kept = quarantineMirror(e);
        cur = null;
        const why = (e && e.reason) || `could not be read (${(e && e.message) || e})`;
        log(`[settings] ~/.clutch/settings.json ${why} — kept as ~/.clutch/${kept}, rebuilt from the UI config`);
    }
    if (cur && (cur.base_url || cur.api_key || cur.model))
        return { ok: true, healed: false, kept };
    writeSettingsMirror(data);
    if (!kept)
        log("[settings] mirror missing — rebuilt ~/.clutch/settings.json from the UI config");
    return { ok: true, healed: true, kept };
}
// The settings as the backend + LLM proxy read them back: a legacy
// {profiles, active} map resolves to the active profile. Absent is {} (callers
// treat "not configured yet" as no endpoint); unreadable THROWS, because {} here
// is a claim about the user's configuration that nobody ever checked.
function readSettings() {
    const cur = activeProfile(readMirror());
    return cur && typeof cur === "object" ? cur : {};
}
// ---- the per-host SSH secret cache (ssh_secrets) ----
//
// One entry per host, keyed the way the picker labels a host: user@host:port.
// Written when a typed secret authenticates, read back on the next connect —
// the same "explicit value first, then this file" read llm-proxy does for
// api_key. Empty string = nothing cached.
function sshSecretId(host, user, port) {
    return `${user}@${host}:${port || 22}`;
}
function readRawSettings() {
    // the whole file, unfurled (ssh_secrets is not profile state): absent is {},
    // unreadable throws — see readMirror
    return readMirror() || {};
}
function getSshSecret(host, user, port) {
    const cur = readRawSettings();
    const v = cur.ssh_secrets && cur.ssh_secrets[sshSecretId(host, user, port)];
    return typeof v === "string" ? v : "";
}
// what worked is reused next time (reconnect, app restart, either shell)
function saveSshSecret(host, user, port, secret) {
    const cur = readRawSettings();
    const secrets = Object.assign({}, cur.ssh_secrets || {});
    const id = sshSecretId(host, user, port);
    if (secrets[id] === String(secret))
        return; // already this value: no rewrite
    secrets[id] = String(secret);
    writeMirrorFile(Object.assign({}, cur, { ssh_secrets: secrets }));
}
// a cached secret that stops working is dropped (and one the user replaces is
// overwritten by saveSshSecret) — never a stale secret that keeps prompting
function forgetSshSecret(host, user, port) {
    const cur = readRawSettings();
    const id = sshSecretId(host, user, port);
    if (!cur.ssh_secrets || !(id in cur.ssh_secrets))
        return;
    delete cur.ssh_secrets[id];
    writeMirrorFile(cur);
}
// ---- what the file HOLDS, for the page ----
//
// The page kept its own localStorage copy of these knobs and every reader of it
// (the status bar's model, the components panel's "reads are sent under X",
// settings.ts's own save) answered a question about the FILE out of that copy.
// The copy is this window's memory of the last save IT made, which is wrong in
// three ways the page cannot see: another window — or a text editor — wrote the
// file since; the save was refused and the copy was written anyway; and on a
// phone HOME is the app's filesDir, where the copy and the file are not even
// about the same settings. So the page asks, and this is the answer.
//
// The same fold the loop and the proxied fetches read (readSettings → the active
// profile), the source mirror as net-fetch will resolve it, and the key as a
// BOOLEAN: a page needs to know that one is configured, never which one.
// Unreadable THROWS — the caller answers with the reason — because "nothing set
// yet" would be a claim about bytes nobody read.
function describeSettings() {
    const raw = readMirror();
    const folded = activeProfile(raw);
    const cur = folded && typeof folded === "object" ? folded : {};
    const str = (v) => (typeof v === "string" ? v : "");
    // net-fetch's mirrorPrefix() answers the environment first and the file second:
    // a page that named the file's value while this run's environment overrode it
    // would be wrong in the one case the sentence exists for (a mirror that is not
    // the one the user set). Both are said, and which one is in force is the page's
    // call to make from them.
    const env = str(process.env.CLUTCH_SOURCE_MIRROR).trim().replace(/\/+$/, "");
    return {
        base_url: str(cur.base_url),
        model: str(cur.model),
        reasoning_effort: str(cur.reasoning_effort),
        api_protocol: str(cur.api_protocol),
        source_mirror: str(cur.source_mirror),
        source_mirror_env: /^https?:\/\//i.test(env) ? env : "",
        api_key_set: !!str(cur.api_key),
        // absent is a real answer ("this machine has never been configured"), and
        // different from an unreadable one, which does not come back at all
        exists: !!raw,
    };
}
module.exports = {
    writeSettingsMirror,
    ensureSettingsMirror,
    readSettings,
    describeSettings,
    sshSecretId,
    getSshSecret,
    saveSshSecret,
    forgetSshSecret,
};
