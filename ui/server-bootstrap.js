// GENERATED FILE — do not edit; edit src/host/server-bootstrap.ts and run `npm run build:host`.
// source sha256: 5d9e1c20f8f7443caf50521aae92af2780f1a1d2f1559553c51e1a4c38446e70

"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
// One supervisor per machine (agent/supervisor.py) spawns/kills per-window
// session children; the first window starts it and it self-exits when idle.
const { app } = require("electron");
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { supervisorProbe, supervisorIdentity, supervisorShutdown, } = require("./supervisor-client");
const procstat = require("./procstat");
const SUPERVISOR_PORT = parseInt(process.env.CLUTCH_SUPERVISOR_PORT || "8890", 10); // fixed machine-wide single instance
const HEALTH_TIMEOUT_MS = 20_000; // PyInstaller onefile extracts on first run
const HEALTH_POLL_MS = 250;
const RETIRE_TIMEOUT_MS = 10_000; // a SIGTERM'd supervisor stops its sessions and exits
const RETIRE_POLL_MS = 200;
// this machine's supervisor (spawned below); the pure HTTP calls live in
// supervisor-client.js so the same code also drives a tunneled remote
const localBase = `http://127.0.0.1:${SUPERVISOR_PORT}`;
let supervisorChild = null;
function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}
function spawnSupervisorCommand() {
    const idleTimeout = process.env.CLUTCH_SUPERVISOR_IDLE_TIMEOUT || "8";
    const portArgs = ["--port", String(SUPERVISOR_PORT), "--idle-timeout", idleTimeout];
    if (app.isPackaged) {
        // Windows bundles carry the .exe suffix (PyInstaller onefile)
        const exe = process.platform === "win32" ? ".exe" : "";
        const bin = path.join(process.resourcesPath, "agent-supervisor" + exe);
        if (!fs.existsSync(bin)) {
            console.error("[server-bootstrap] bundled supervisor missing:", bin);
            return null;
        }
        try {
            fs.chmodSync(bin, 0o755);
        }
        catch (e) {
            console.error("[server-bootstrap] chmod failed:", e && e.message);
        }
        // a onefile's sys.executable is not the sibling agent-server: pass it explicitly
        const agent = path.join(process.resourcesPath, "agent-server" + exe);
        return { cmd: bin, args: [...portArgs, "--agent-cmd", agent], cwd: os.homedir() };
    }
    const root = path.join(__dirname, "..");
    const isWin = process.platform === "win32";
    const venvPy = path.join(root, ".venv", isWin ? "Scripts" : "bin", isWin ? "python.exe" : "python");
    const args = ["-m", "agent.supervisor", ...portArgs];
    if (fs.existsSync(venvPy))
        return { cmd: venvPy, args, cwd: root };
    return { cmd: "uv", args: ["run", "python", ...args], cwd: root };
}
// This app's own build — what /api/health of a matching supervisor must say.
// Packaged, Electron reports the number the installer shipped (the deb/rpm/exe
// are built from ui/package.json); in the source tree it is VERSION, the same
// file the dev supervisor (python -m agent.supervisor) reads.
function ownBuild() {
    if (app.isPackaged)
        return typeof app.getVersion === "function" ? app.getVersion() : "";
    try {
        return fs.readFileSync(path.join(__dirname, "..", "VERSION"), "utf8").trim();
    }
    catch {
        return "";
    }
}
// Retire a supervisor that is not this build (supervisorIdentity explains why a
// reused one is the whole bug: every host-side call keeps running the code the
// update replaced).
//
// A pid is the direct way: SIGTERM is the supervisor's normal close — it stops
// its sessions and exits — so a predecessor is replaced immediately instead of
// waiting for an idle-exit that its sessions postpone forever. Every host from
// 0.1.57 on names both its build and its pid.
//
// A host too old to name itself cannot be asked to die: /api/shutdown only arms
// an exit for when its last session is gone, and it never is while the new app's
// windows keep claiming sessions on it. So this returns whether the port is
// actually free, and ensureSupervisor decides what to tell the user.
//
// With a pid, "it is gone" is that PROCESS's exit, asked of the kernel
// (procstat.state — the same three verdicts every other release in this tree is
// settled with) and not of the port. A port that still answers can be a
// predecessor mid-shutdown (a SIGTERM'd supervisor stops its sessions first,
// which can outlast this window) or a stranger that took the port; a port that
// went quiet proves nothing either. The start tick is read BEFORE the signal,
// because a number alone is recycled the moment the process dies.
async function retireSupervisor(seen) {
    const pid = seen.pid && seen.pid !== process.pid ? seen.pid : null;
    const started = pid ? procstat.starttime(pid) : null;
    if (pid) {
        try {
            process.kill(pid, "SIGTERM");
            console.log(`[server-bootstrap] retiring supervisor pid ${pid} (build ${seen.version || "unknown"})`);
        }
        catch (e) {
            console.error(`[server-bootstrap] could not signal supervisor pid ${pid}:`, e && e.message);
            supervisorShutdown(localBase); // polite second chance: arm its idle exit
        }
    }
    else {
        supervisorShutdown(localBase);
    }
    const deadline = Date.now() + RETIRE_TIMEOUT_MS;
    while (Date.now() < deadline) {
        const verdict = pid ? procstat.state(pid, started) : "unknown";
        if (verdict === "dead")
            return true;
        // no /proc on this host (Windows, macOS): the port is the only witness there
        // is, and it is used as the fallback rather than inventing an answer
        if (verdict === "unknown" && (await supervisorProbe(localBase)) === "down")
            return true;
        await sleep(RETIRE_POLL_MS);
    }
    return false;
}
// The one place an identity answer becomes a verdict, so "it was already there"
// and "this app has just started it" cannot answer differently about the same
// process. The sentences live here too: they are what a caller shows the user.
function answerAbout(seen) {
    const build = seen.version || "";
    const mine = ownBuild();
    if (!mine) {
        const error = `the supervisor on ${SUPERVISOR_PORT} is build ${build || "unknown"} and this app cannot ` +
            "name its own build, so it cannot tell whose supervisor it talks to";
        return { ok: true, mine: false, code: "unverifiable", build, error };
    }
    if (build === mine)
        return { ok: true, mine: true, code: "mine", build, error: "" };
    const error = `the supervisor on ${SUPERVISOR_PORT} is build ${build || "unknown (older than 0.1.57)"} and ` +
        `this app is ${mine}; it would not let go — quit every Clutch window and run ` +
        "`pkill -f agent-supervisor`, then reopen";
    return { ok: true, mine: false, code: "stale", build, error };
}
// WHOSE supervisor answers on this machine's port, asked of its own /api/health.
//
// This is the wake too: idempotent and race-safe (concurrent spawns lose the bind
// and exit), and the plugin tab injects it (ui/components-view.ts) so that a write
// aimed at this machine STARTS its supervisor rather than reporting "did not
// answer" — the supervisor exits when it is idle and the plugin tab can be open
// before any window holds a session.
//
// "It answers" is not "it is this build's" — the port is fixed and machine-wide,
// so a predecessor that would not let go is a case this app has to live with, and
// the one thing it must not do is sum the two questions up into a true/false that
// reads as "usable" (八 G2). Two questions, two fields:
//
//   ok     a supervisor ANSWERS here, so a session can be claimed on it. A session
//          child is the agent-server ON DISK — this app's build, whoever spawned
//          it — so chat runs the code this app shipped even on a predecessor.
//   mine   the HOST-SIDE code answering there is this build's: the code that
//          unpacks component bytes, rewrites the component table, flips a bit.
//          Only that may do host-side work, and "cannot tell" is not "mine".
//
// `code` names which of the measured cases it is (the log and the tests read it):
//   "mine" / "stale" / "unverifiable"  a supervisor answers; only the first is
//                                      this build's
//   "foreign"                          the port is held by something else
//   "unspawnable" / "exited" / "silent" nothing answers here, and that is why:
//                                      no supervisor to start, a start that ended
//                                      with a status, a start that never answered
async function ensureSupervisor() {
    const seen = await supervisorIdentity(localBase);
    if (seen.state === "foreign") {
        const error = `port ${SUPERVISOR_PORT} is held by a non-supervisor server (an old shared agent-server?) — ` +
            "close it; the app only runs through the supervisor";
        console.error("[server-bootstrap] " + error);
        return { ok: false, mine: false, code: "foreign", build: seen.version || "", error };
    }
    if (seen.state === "up") {
        // "Up" is not the same as "mine": the supervisor outlives the app, kept alive
        // by the very sessions this app starts, so after an upgrade the PREVIOUS build
        // is usually still answering. Reusing it looks like the upgrade did nothing —
        // the component table and every install keep running the old host code — so a
        // supervisor that answers with another build is retired first.
        const whose = answerAbout(seen);
        if (!whose.mine) {
            // "cannot tell whose" is not a reason to retire somebody's supervisor: only
            // a build that says it is not ours is replaced
            if (whose.code !== "stale") {
                console.error(`[server-bootstrap] ${whose.error} — running on it, but host-side work is refused`);
                return whose;
            }
            console.error(`[server-bootstrap] supervisor on ${SUPERVISOR_PORT} is build ${whose.build || "unknown (older than 0.1.57)"}, ` +
                `this app is ${ownBuild()} — it would keep running the code this update replaced; retiring it`);
            if (!(await retireSupervisor(seen))) {
                // Half-old is still usable for chat (the session children come from the
                // NEW on-disk agent-server), while an app that cannot start is not usable
                // at all — so this is not a failure to reach a session. It IS a refusal to
                // do host-side work on it, which is what `mine` now says, and the manual
                // step travels in `error` instead of dying in a log line.
                console.error(`[server-bootstrap] port ${SUPERVISOR_PORT} is still its: ${whose.error}`);
                return whose;
            }
        }
        else {
            return whose;
        }
    }
    const spec = spawnSupervisorCommand();
    if (!spec) {
        return {
            ok: false,
            mine: false,
            code: "unspawnable",
            build: "",
            error: `this build has no supervisor to start on this machine (${process.platform})`,
        };
    }
    console.log(`[server-bootstrap] spawning supervisor: ${spec.cmd} ${spec.args.join(" ")}`);
    let childExit = null; // {code, signal} — the child's own answer, if it gave one
    supervisorChild = spawn(spec.cmd, spec.args, {
        cwd: spec.cwd,
        detached: process.platform !== "win32",
        windowsHide: true, // no console flash behind the GUI on Windows
        stdio: ["ignore", "pipe", "pipe"],
    });
    supervisorChild.stdout.on("data", (d) => process.stdout.write(d));
    supervisorChild.stderr.on("data", (d) => process.stderr.write(d));
    supervisorChild.on("error", (e) => console.error("[server-bootstrap] supervisor spawn error:", e.message));
    supervisorChild.on("exit", (code, sig) => {
        console.log(`[server-bootstrap] supervisor exited (code=${code} signal=${sig})`);
        childExit = { code, signal: sig };
        supervisorChild = null;
    });
    const deadline = Date.now() + HEALTH_TIMEOUT_MS;
    while (Date.now() < deadline) {
        if ((await supervisorProbe(localBase)) === "up")
            return confirmAnswer();
        // The child's own exit is an answer, and it is not the same answer as "slow":
        // a missing bundle, a bad interpreter, a port already taken — each ends in a
        // status and a line of stderr, and waiting out the rest of the budget for a
        // health reply that cannot come reported it as a timeout twenty seconds later
        // and sent the reader looking for a slow machine instead of at the exit code.
        if (childExit) {
            const error = `the supervisor exited before it answered (code=${childExit.code} signal=${childExit.signal})` +
                " — this is a failed start, not a slow one";
            console.error("[server-bootstrap] " + error);
            return { ok: false, mine: false, code: "exited", build: "", error };
        }
        await sleep(HEALTH_POLL_MS);
    }
    const error = `the supervisor is running but did not answer on port ${SUPERVISOR_PORT} within ` +
        `${HEALTH_TIMEOUT_MS} ms — still starting, or bound somewhere else`;
    console.error("[server-bootstrap] " + error);
    return { ok: false, mine: false, code: "silent", build: "", error };
}
// A start that answered is asked WHOSE it is, like any other: the port answered a
// probe, and the identity is the same question this module asks of a supervisor
// that was already running. "I am the one who spawned it" is not an answer — the
// port is machine-wide, and the one process that could not take it is the one this
// app just started (which then says so by exiting).
async function confirmAnswer() {
    const who = await supervisorIdentity(localBase);
    if (who.state !== "up") {
        const error = `something answered on port ${SUPERVISOR_PORT} and does not name itself as a supervisor`;
        console.error("[server-bootstrap] " + error);
        return { ok: false, mine: false, code: "foreign", build: who.version || "", error };
    }
    const whose = answerAbout(who);
    if (!whose.mine)
        console.error(`[server-bootstrap] ${whose.error}`);
    return whose;
}
// `localBase` is what makes this machine an EXECUTOR (ui/executors.ts): the base
// a session is claimed on and the address the renderer reaches it at. Nothing
// here claims a session any more — the claim is one path for every endpoint
// (host-core.ts claimSlotBackend), and this machine is one of them; what this
// module owns is the machine-wide process: waking it, and knowing it is not
// another build.
module.exports = {
    SUPERVISOR_PORT,
    localBase,
    ensureSupervisor,
};
