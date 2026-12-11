// GENERATED FILE — do not edit; edit src/host/log-ship.ts and run `npm run build:host`.
// source sha256: e5c37f8df4f5de3104d4c4cb3cbeab0fad9709f80aef9942fc3d0cf50adf8cef

"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
// TEMPORARY (acceptance patch for the next release — remove once the phone's
// off-screen run has been read on a real device):
//
// The phone's own logs, on the remote host. The engine writes three files into
// its sandbox — `~/.clutch/tunnel.log` (every tunnel step, ui/tunnel-core.ts
// tunnelLog), `boot-trace.log` (the boot forensics in android-host.ts) and
// `diag.log` (the Kotlin shell's own lines, io.clutch.mobile.Diag) — and on a
// machine with no cable there is no way to read any of them: `adb logcat` needs
// a host machine and a USB device, which is exactly what the acceptance run does
// not have. The one wire a phone in a pocket does have is the tunnel, so this
// ships the logs over it.
//
// It ships DELTAS, appended to one file per app life on the far side, because the
// question the acceptance run asks is a sequence, not a snapshot: "the screen
// went off at 10:04, the hop died at 10:06, did the ladder dial at 10:07, did the
// turn's next step land at 10:08". A reader that only ever sees the last 200 KB
// can answer none of it. The remote file name carries the life's start, so a
// relaunch appends nowhere and overwrites nothing.
//
// What it deliberately does not do: it never asks the page, never reads a
// decision, and never writes anything the host acts on — it is a pipe from three
// files to one file, and a ship that fails is a line in the log and nothing else.
// The hop is the only precondition (`tunnelStatus().active`, the same gate the
// ladder reads): no hop means nothing to ship over, and the offsets stay put so
// the outage's lines leave on the first ship after the hop is back.
//
// It also carries the OTHER end of the timeline: the far side's own
// `/tmp/clutch-server.log` (FAR_LOG below), read over the same hop by byte offset.
// A report of "it worked, then it failed" is two machines' lines and one clock,
// and shipping only this phone's half left the sixth field report inferring what
// the far supervisor did when it could have read it.
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
// The name the far side's file carries. `os.hostname()` was the obvious answer
// and it is the wrong one on the device this patch exists for: Android's libnode
// answers "localhost" for every phone, so a reader holding two phones' logs (or a
// phone's beside a laptop's) cannot tell which life wrote which file, and the
// acceptance run's whole question is "what did THAT phone do".
//
// The order is deliberate:
//   * CLUTCH_DEVICE — an acceptance run may want to name the life itself;
//   * a real hostname — on a laptop that IS the name a reader wants;
//   * `~/.clutch/device-id` — assigned on the first life and kept, the only one
//     of the three that survives a relaunch;
//   * and nothing else: a name that could not be written down is still this
//     life's name, so a ship never depends on a writable file.
function cleanName(value) {
    return String(value || "")
        .trim()
        .replace(/[^A-Za-z0-9._-]/g, "-")
        .replace(/^[-.]+|[-.]+$/g, "");
}
function deviceName({ env = process.env, hostname = os.hostname(), home = os.homedir(), } = {}) {
    const given = cleanName(env && env.CLUTCH_DEVICE);
    if (given)
        return given;
    const host = cleanName(hostname);
    if (host && host.toLowerCase() !== "localhost")
        return host;
    const file = path.join(home, ".clutch", "device-id");
    try {
        const held = cleanName(fs.readFileSync(file, "utf8"));
        if (held)
            return held;
    }
    catch (e) {
        /* first life on this device */
    }
    const fresh = "phone-" + crypto.randomBytes(3).toString("hex");
    try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, fresh + "\n");
    }
    catch (e) {
        /* a name that cannot be kept is still this life's name */
    }
    return fresh;
}
// The files, in the order a reader wants them (the tunnel log is the narrative).
// `diag.log` is the Kotlin shell's, and it is A DIFFERENT WRITER on purpose: the
// wake-lock lines ("CPU held", "engine exited") live only there, and the whole
// point of the exercise is to see the CPU and the hop on one timeline.
function sources(home) {
    return [
        { name: "host", file: path.join(home, ".clutch", "tunnel.log") },
        { name: "boot", file: path.join(home, "boot-trace.log") },
        { name: "android", file: path.join(home, "diag.log") },
    ];
}
const REMOTE_DIR = "$HOME/.clutch/phone-logs";
// One ship is a tail, not a transfer: the log rolls at 16 MB (tunnel-core
// LOG_CAP) and a phone that ran all day would otherwise push megabytes over a
// link whose whole job is to stay up. A busy minute is well under this.
const MAX_BYTES = 256 * 1024;
const INTERVAL_MS = 60 * 1000;
// THE FAR SIDE'S OWN LOG, from the same hop this ship crosses.
//
// A report of "it worked, then it failed" is two timelines, and until now only
// one of them was in the file: the phone's `tunnel.log` says the hop died and the
// claim was parked, while the machine on the other end's `/tmp/clutch-server.log`
// says when its supervisor reaped the session, refused a start, or found the port
// already taken. Without that half, the sixth field report could only INFER that
// the reaper took the session four minutes before the failure — the far side's
// lines were never read at all (nothing shipped them, and `tail -n 40` in the
// heal path is not a log).
//
// The path is the one the start command redirects to (`START_LOG` in
// tunnel-bootstrap.ts, `>>/tmp/clutch-server.log 2>&1`). It is a fixed path on
// the far machine, not a per-user one, because that is what the redirect writes —
// and a ship that named a different file would quietly capture nothing.
const FAR_LOG = "/tmp/clutch-server.log";
// The far log outlives the phone's app and grows across connects, so a first ship
// takes its TAIL and later ones take deltas from the same byte offset the phone's
// own files use. Smaller than MAX_BYTES on purpose: two blocks of forensics in
// one append is plenty, and a log roll on that side is not this patch's business.
const FAR_MAX_BYTES = 96 * 1024;
function createLogShip({ tunnel, log = () => { }, home = os.homedir(), remoteDir = REMOTE_DIR, intervalMs = INTERVAL_MS, maxBytes = MAX_BYTES, device: deviceOverride = "", now = () => new Date(), setTimer = setInterval, clearTimer = clearInterval, farLog = FAR_LOG, farMaxBytes = FAR_MAX_BYTES, far = true, }) {
    // the far file is per app life: an ISO stamp with the characters a shell and a
    // laptop's `ls` both like (no colons)
    const stamp = now().toISOString().replace(/[:.]/g, "-");
    const device = cleanName(deviceOverride) || deviceName({ home });
    const remoteFile = `${device}-${stamp}.log`;
    // how much of each file the far side already has. In memory, deliberately: a
    // new life is a new remote file, so there is nothing to carry over and nothing
    // to duplicate.
    const offsets = new Map();
    let timer = null;
    let inFlight = false;
    let shippedBytes = 0;
    let ships = 0;
    let lastError = "";
    // the far side's log: one byte offset, since there is one such file per machine
    let farSeen = false;
    let farOffset = 0;
    let farAligned = true; // does farOffset sit just past a newline?
    // The span a reader has not seen: from the offset to the end of the file, and
    // never past `maxBytes`. Two properties matter more than completeness here:
    //   * a roll under us (the file is SHORTER than the offset) starts over at 0,
    //     because the bytes on that side of a roll are gone, not pending;
    //   * the span ends on a WHOLE line. A half line shipped now is two half lines
    //     on the far side (the tail offset is a byte count, and a reader cannot
    //     rejoin them), so a trailing fragment waits for the next ship — which is
    //     also why the offset advances by the bytes actually taken.
    function span(file) {
        let size = 0;
        try {
            size = fs.statSync(file).size;
        }
        catch (e) {
            return null; // never written in this life (diag.log on a build without it)
        }
        let start = offsets.get(file) || 0;
        if (size < start)
            start = 0; // the file rolled: those bytes are gone, not pending
        if (size - start > maxBytes)
            start = size - maxBytes;
        if (size <= start)
            return { text: "", start: size, end: size, size };
        // A resumed offset always sits just past a newline (the takes below end on
        // one), but a FIRST ship of a big file has to jump into the middle of it, and
        // a fragment of a line is not something a reader can rejoin with the part that
        // scrolled away. So the jump is checked against the byte in front of it: a
        // span that does not start at a line start begins one line later.
        let raw;
        const fd = fs.openSync(file, "r");
        try {
            if (start > 0) {
                const before = Buffer.allocUnsafe(1);
                fs.readSync(fd, before, 0, 1, start - 1);
                if (before[0] !== 0x0a) {
                    const probe = Buffer.allocUnsafe(Math.min(maxBytes, size - start));
                    fs.readSync(fd, probe, 0, probe.length, start);
                    const first = probe.indexOf(0x0a);
                    if (first < 0)
                        return { text: "", start, end: start, size }; // no whole line in the window
                    start += first + 1;
                }
            }
            if (size <= start)
                return { text: "", start, end: start, size };
            raw = Buffer.allocUnsafe(size - start);
            fs.readSync(fd, raw, 0, raw.length, start);
        }
        finally {
            fs.closeSync(fd);
        }
        const last = raw.lastIndexOf(0x0a);
        if (last < 0)
            return { text: "", start, end: start, size };
        return { text: raw.subarray(0, last + 1).toString("utf8"), start, end: start + last + 1, size };
    }
    // The far side's log, read the same way: how big it is, then the bytes after the
    // offset, then the offset moves past the last WHOLE line taken. The properties
    // are the local span's, and two more that only a file on the other end of a hop
    // has:
    //   * a first ship is a TAIL (`size - farMaxBytes`), because that file outlives
    //     this app and may be megabytes of another phone's session;
    //   * a jump into the middle of it is not a line start, so the fragment before
    //     the first newline is dropped rather than shipped as half a line;
    //   * no answer at all (the hop went away mid-read) is `null`, never "no bytes":
    //     the offset must not move on a question that was not answered.
    async function farSpan(exec) {
        let size = 0;
        try {
            const r = await exec(`wc -c < "${farLog}" 2>/dev/null || echo 0`, 20000, false);
            const said = (String((r && r.stdout) || "").trim().split(/\s+/).pop() || "0").trim();
            size = Number(said);
        }
        catch (e) {
            return null;
        }
        if (!isFinite(size) || size <= 0)
            return null; // nothing was ever written there
        let start = farSeen ? farOffset : 0;
        let aligned = farSeen ? farAligned : true;
        if (size < start) {
            start = 0; // the far log was emptied (a /tmp clear, a reboot): gone, not pending
            aligned = true;
        }
        if (size - start > farMaxBytes) {
            start = size - farMaxBytes; // the first ship (and any overflow) is the tail
            aligned = false;
        }
        if (size <= start)
            return { text: "", start: size, end: size, size, aligned: true };
        let raw = "";
        try {
            const r = await exec(`tail -c +${start + 1} "${farLog}" 2>/dev/null | head -c ${farMaxBytes}`, 30000, false);
            if (!r || (typeof r.code === "number" && r.code !== 0))
                return null;
            raw = String(r.stdout || "");
        }
        catch (e) {
            return null;
        }
        const firstNl = aligned ? -1 : raw.indexOf("\n");
        if (!aligned && firstNl < 0)
            return { text: "", start, end: start, size, aligned }; // no whole line in the window
        const from = aligned ? 0 : firstNl + 1;
        const last = raw.lastIndexOf("\n");
        if (last < from)
            return { text: "", start, end: start, size, aligned };
        return {
            text: raw.slice(from, last + 1),
            start,
            // bytes, not characters: `head -c` counts bytes, and the count is taken up to
            // the last whole line, so the next read starts on one
            end: start + Buffer.byteLength(raw.slice(0, last + 1), "utf8"),
            size,
            aligned: true,
        };
    }
    // "Nothing is up" and "this shell cannot exec at all" are different answers,
    // and a report that cannot tell them apart sends a reader hunting a hop when
    // the wire is missing from the build. A shell has the capability if it holds
    // either half of it: the window's own exec, or the list of hops it has bound.
    function hasExec(t) {
        return Boolean(t && (typeof t.remoteExec === "function" || typeof t.listTunnels === "function"));
    }
    // WHICH wire carries the bytes. The window's own hop first (that is the one the
    // picker dialled and the ladder redials), and — when that one is not up — any hop
    // this process still holds: a tab's dial can be the only live wire (tunnel-core
    // keepPrimaryHop hands the window's hop to its id while a tab keeps working
    // through it), and a log that only ships over the window's own hop would be
    // silent in exactly the state a report needs it. Nothing up is nothing to ship
    // over, and an unanswerable question is not a live hop either.
    function wire() {
        try {
            const own = tunnel && tunnel.tunnelStatus ? tunnel.tunnelStatus() : null;
            if (own && own.active && typeof tunnel.remoteExec === "function")
                return { id: null, exec: tunnel.remoteExec };
        }
        catch (e) {
            /* fall through to the held hops */
        }
        let listed = [];
        try {
            listed = (tunnel && typeof tunnel.listTunnels === "function" && tunnel.listTunnels()) || [];
        }
        catch (e) {
            return null;
        }
        for (const row of listed) {
            if (!row || !row.active || !row.tunnelId)
                continue;
            try {
                const inst = typeof tunnel.tunnelFor === "function" ? tunnel.tunnelFor(row.tunnelId) : null;
                if (inst && inst.remote && typeof inst.remote.remoteExec === "function")
                    return { id: String(row.tunnelId), exec: inst.remote.remoteExec };
            }
            catch (e) {
                /* a state that cannot be bound is not a wire */
            }
        }
        return null;
    }
    // One ship: read what is new, hand it to the far side, and only then move the
    // offsets. A failed send leaves them exactly where they were, so the same bytes
    // go next time — the alternative (advance, then hope) loses the outage the
    // patch exists to capture.
    async function ship() {
        if (inFlight)
            return { ok: false, reason: "in flight" };
        if (!tunnel) {
            lastError = "this host has no tunnel";
            return { ok: false, reason: lastError };
        }
        const w = wire();
        if (!w) {
            if (!hasExec(tunnel)) {
                lastError = "no remote exec";
                return { ok: false, reason: lastError };
            }
            return { ok: false, reason: "no hop" };
        }
        const parts = [];
        const taken = [];
        for (const src of sources(home)) {
            const s = span(src.file);
            if (!s)
                continue;
            taken.push([src.file, s.end]);
            if (!s.text)
                continue;
            parts.push(`=== ${src.name} ${src.file} — bytes ${s.start}..${s.end} of ${s.size} ===\n${s.text}`);
        }
        // the machine at the other end of the hop, on the same timeline: it is the
        // only place that says when the supervisor reaped the session, refused a
        // start, or found the port it wanted already taken
        let farTaken = null;
        if (far !== false) {
            const f = await farSpan(w.exec);
            if (f) {
                farTaken = { end: f.end, aligned: f.aligned };
                if (f.text)
                    parts.push(`=== far ${farLog} — bytes ${f.start}..${f.end} of ${f.size} ===\n${f.text}`);
            }
        }
        if (!parts.length) {
            // nothing new: do not touch the far side at all (an empty append would make
            // the remote file's timeline lie about when the phone was quiet)
            for (const [file, end] of taken)
                offsets.set(file, end);
            if (farTaken) {
                farOffset = farTaken.end;
                farAligned = farTaken.aligned;
                farSeen = true;
            }
            return { ok: true, bytes: 0 };
        }
        const payload = `=== clutch phone log — shipped ${now().toISOString()} ===\n` +
            `device: ${device}\n` +
            `hop: ${w.id || "(the window's own)"}\n` +
            parts.join("");
        const cmd = `mkdir -p "${remoteDir}" && cat >> "${remoteDir}/${remoteFile}"`;
        inFlight = true;
        try {
            const res = await w.exec(cmd, 60000, false, payload);
            if (res && typeof res.code === "number" && res.code !== 0) {
                throw new Error(`the far side exited ${res.code}: ${res.stderr || ""}`.trim());
            }
            for (const [file, end] of taken)
                offsets.set(file, end);
            if (farTaken) {
                // only now: a far read that was never appended must be read again, and a
                // moved offset would drop exactly the lines the report needs
                farOffset = farTaken.end;
                farAligned = farTaken.aligned;
                farSeen = true;
            }
            const bytes = Buffer.byteLength(payload);
            shippedBytes += bytes;
            ships += 1;
            lastError = "";
            log(`[log-ship] ${bytes} bytes → ${remoteDir}/${remoteFile} (over ${w.id || "the window's own hop"})`);
            return { ok: true, bytes };
        }
        catch (e) {
            lastError = String((e && e.message) || e);
            log(`[log-ship] could not ship: ${lastError}`);
            return { ok: false, reason: lastError };
        }
        finally {
            inFlight = false;
        }
    }
    function tick() {
        return ship().catch((e) => ({ ok: false, reason: String((e && e.message) || e) }));
    }
    return {
        // the remote file this life writes, so a field report can name it
        remoteFile,
        ship,
        tick,
        start() {
            if (timer)
                return;
            timer = setTimer(() => {
                tick();
            }, intervalMs);
            if (timer && typeof timer.unref === "function")
                timer.unref();
        },
        stop() {
            if (!timer)
                return;
            clearTimer(timer);
            timer = null;
        },
        // what a field report needs without the log: where it lands, how much has
        // gone, and whether the last attempt failed
        state: () => ({
            remoteFile,
            remoteDir,
            ships,
            shippedBytes,
            lastError,
            running: Boolean(timer),
            // the other half of the report: where the far side's own log is, and how
            // much of it has gone. `farSeen: false` with a live hop means that file was
            // never written on that machine (nothing could be asked of it)
            farLog,
            farOffset,
            farSeen,
        }),
    };
}
module.exports = { createLogShip, sources, deviceName, REMOTE_DIR, FAR_LOG };
