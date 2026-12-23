// GENERATED FILE — do not edit; edit src/host/tunnel-bootstrap.ts and run `npm run build:host`.
// source sha256: 17910ff429ec2173501fc1ab0830fa6235c5c7383f41d386541e4607a5ab3984

"use strict";
// make the far side exist — probe, choose a strategy, install, start
//
// One exec prints every fact the decision needs; chooseStrategy turns that
// into "bundle" (same platform, and a local bundle is available) or "pylibs"
// (the far side's own code, run by the remote's python3). The version of the
// artifact we ship is the
// only install gate, so a remote already running it is left alone. Components
// go last on purpose: they are code the far side runs on its own machine, and
// the connect must not wait on the upload.
Object.defineProperty(exports, "__esModule", { value: true });
const path = require("path");
const fs = require("fs");
const { tunnelLog, REMOTE_API_PORT } = require("./tunnel-core");
const { platformTag, ensureBundle, ensurePyLibsTar, resolvePyLibsVersion, hasLocalBundle } = require("./server-bundle");
const components = require("./components");
const facilities = require("./facilities");
const remoteShell = require("./remote-shell");
function attach(ctx) {
    // (the body below keeps the module's own indentation: this move lifted it whole,
    // and re-indenting 300-800 lines would have rewritten a diff whose point is that
    // nothing in them changed)
    const state = ctx.st;
    const { remoteExec, remoteExecUntil, uploadFile } = ctx.remote;
    // ---- bootstrap ----
    // How long a stopped remote server gets to let go of 8890 before we insist
    // (SIGKILL) and, past even that, report the process that is still holding it.
    // The env override keeps the test suite from spending the grace twice per case.
    const STOP_GRACE_MS = Number(process.env.CLUTCH_TUNNEL_STOP_GRACE_MS || 5000);
    // The bytes an artifact will put on the wire — what the upload's fraction is
    // measured against. A file we cannot stat is counted as zero, which costs the
    // fraction, never the transfer.
    function fileSize(p) {
        try {
            return fs.statSync(p).size;
        }
        catch (e) {
            return 0;
        }
    }
    // ---- which python? ----
    //
    // The tunnel's commands run through ssh2's `exec`, which is a NON-LOGIN,
    // NON-INTERACTIVE shell: it sources no profile, so it inherits the bare PATH
    // sshd hands it. On a machine whose python3 lives in a conda/miniforge prefix —
    // the SeetaCloud/AutoDL GPU images are built that way, and the field's
    // region-46 host is one — `command -v python3` answers nothing there while the
    // user's own terminal answers /root/miniconda3/bin/python3 all day. The old
    // probe asked that one question, believed the empty answer, and refused the
    // connect with "without python3 … no bundle for this platform" — a statement
    // about the shell this client gets, not about the machine (the report: an x86_64
    // box with everything needed to install).
    //
    // The component layer already settled this exact question for the same reason
    // (agent/tools/modules.py `_login_shell_python`: CLUTCH_PYTHON, then PATH, then
    // a login shell). So the probe asks in the same order — the exec's PATH, then
    // the prefixes a profile would have put there, then a login shell — and REPORTS
    // THE PATH it found, because every later command (the unpack, the start, the
    // port and health checks) runs in that same bare shell and has to be handed the
    // path rather than the name `python3`, which is exactly what PATH is missing.
    //
    // A candidate is accepted only if it ANSWERS as a python 3: `python3-config`
    // matches a `python3.*` glob and `python` may be python 2, and either would be
    // found by the shell and then fail every command built from it.
    const PY_CANDIDATES = [
        '"$(command -v python3 2>/dev/null)"',
        '"$(command -v python 2>/dev/null)"',
        // the prefixes a profile (conda init, venv activate, pyenv, homebrew) puts on
        // PATH for an interactive shell, by their usual homes
        '"$HOME/miniconda3/bin/python3"',
        '"$HOME/anaconda3/bin/python3"',
        '"$HOME/miniforge3/bin/python3"',
        '"$HOME/mambaforge/bin/python3"',
        '"$HOME/.venv/bin/python3"',
        '"$HOME/venv/bin/python3"',
        '"/opt/conda/bin/python3"',
        '"/opt/venv/bin/python3"',
        '"/usr/local/bin/python3"',
        '"/usr/bin/python3"',
        // …and the same directories' versioned spellings, where the unversioned name
        // is the thing that was never created (an image that installed 3.10 only)
        '"$HOME/miniconda3/bin/python3."*',
        '"$HOME/anaconda3/bin/python3."*',
        '"/opt/conda/bin/python3."*',
        '"/usr/local/bin/python3."*',
        '"/usr/bin/python3."*',
    ];
    // One section, three answers: the version (or NONE), then the absolute path the
    // version came from. `$PY` stays set for the sections after this one, so the
    // tree probe and the network check ask the SAME interpreter — and it is left as
    // the name `python3` when nothing was found, so those sections still answer
    // NOPY/NO instead of vanishing.
    // The last ask, and the general one: the machine's own LOGIN shell. `bash -lc`
    // sources the profile, which is the only place conda init / pyenv / a venv
    // activation puts itself on PATH — the same question agent/tools/modules.py asks
    // (LOGIN_PROBE) for the same reason. Its stdout is filtered to an absolute
    // `…/python[0-9.]*` line, because a profile is free to print anything else, and
    // `timeout` bounds the wait: a profile that blocks would otherwise hang the one
    // exec the whole connect is waiting on.
    const PY_LOGIN_PROBE_CMD = `{ Q='command -v python3 || command -v python'; ` +
        `(command -v timeout >/dev/null 2>&1 && timeout 10 bash -lc "$Q") || bash -lc "$Q"; } ` +
        `2>/dev/null </dev/null | grep -E '^/.*python[0-9.]*$' | tail -n 1`;
    const PY_PROBE_CMD = `echo "__PY__"; PY=; VER=
for p in ${PY_CANDIDATES.join(" ")}; do
  case "$p" in
    /*) v=$("$p" -c 'import sys;print("%d.%d"%sys.version_info[:2])' 2>/dev/null)
        case "$v" in 3.[0-9]*) PY="$p"; VER="$v"; break;; esac;;
  esac
done
if [ -z "$PY" ]; then
  PY=$(${PY_LOGIN_PROBE_CMD})
  case "$PY" in
    /*) v=$("$PY" -c 'import sys;print("%d.%d"%sys.version_info[:2])' 2>/dev/null)
        case "$v" in 3.[0-9]*) VER="$v";; *) PY=;; esac;;
    *) PY=;;
  esac
fi
if [ -n "$PY" ]; then echo "$VER"; echo "$PY"; else echo NONE; PY=python3; fi`;
    // Does the far side's tree still vouch for itself? A file WE wrote cannot: the
    // field's broken remote held a VERSION that matched ours exactly (so every
    // reconnect skipped the install — the gate is "the marker equals our hash") over
    // a site-packages that was a MERGE of three releases, and the far side's server
    // died on `import pydantic` before it could bind. So the tree is asked the three
    // questions a marker cannot answer, all far cheaper than the transfer they
    // avoid:
    //
    //   * are both trees there at all? (`agent/` and `site-packages/` — the install
    //     swaps both, so a marker over one of them is a marker over nothing)
    //   * is any project carrying more than one dist-info? An install that unpacks
    //     ON TOP of a live tree leaves the previous generation's metadata (and the
    //     modules the new release does not ship) behind forever; two generations on
    //     one tree is what a merge is, and it is visible from the names alone. The
    //     tar ships no third-party wheel any more (pyproject.toml), so on a tree
    //     this client installed the directory is empty — the scan now guards the
    //     upgrade path off a tree an OLDER release left behind;
    //   * does the far side's own server import on the far side's python? That is
    //     `python3 -m agent.supervisor`'s first act (see remoteStartCmd), and it is
    //     the one question that separates "the bytes landed" from "they run here":
    //     a half-swapped tree fails with ImportError, and a python older than the
    //     sources fail with SyntaxError.
    //
    // One token, and neither the program nor anything it prints contains `__`: the
    // probe's sections are delimited by it. NONE = the VERSION file describes a tree
    // that is not there; NOPY = no python3 to ask with (not a verdict about the
    // tree). The import is caught by NAME rather than reflected off the exception
    // (type(exc).__name__ is the one dunder that would put the delimiter in the
    // program).
    const TREE_PROBE_CMD = `echo "__TREE__"; [ -n "$PY" ] || PY=python3; PYTHONPATH="$HOME/.clutch-server/site-packages" "$PY" -c '
import os, sys
d = os.path.join(os.environ.get("HOME", ""), ".clutch-server")
sp = os.path.join(d, "site-packages")
if not (os.path.isdir(sp) and os.path.isdir(os.path.join(d, "agent"))):
    print("NONE")
    raise SystemExit(0)
names = [x[:-10].rsplit("-", 1)[0] for x in os.listdir(sp) if x.endswith(".dist-info")]
dups = sorted(set(n for n in names if names.count(n) > 1))
if dups:
    print("DUP:" + ",".join(dups[:4]))
    raise SystemExit(0)
sys.path.insert(0, d)
try:
    import agent.server
except SyntaxError:
    print("IMPORT:SyntaxError")
except ImportError:
    print("IMPORT:ImportError")
except Exception:
    print("IMPORT:Other")
else:
    print("OK")
' 2>/dev/null || echo NOPY`;
    const PROBE_CMD = [
        'echo "__OS__"; uname -s',
        'echo "__ARCH__"; uname -m',
        'echo "__HOME__"; echo "$HOME"',
        'echo "__OSREL__"; (grep -E "^(NAME|VERSION)=" /etc/os-release 2>/dev/null || true) | head -2',
        PY_PROBE_CMD,
        'echo "__LIBC__"; (ldd --version 2>&1 | head -1 | grep -qi musl && echo musl) || ([ -f /etc/alpine-release ] && echo musl) || (ldd --version 2>&1 | head -1 | grep -qE "GLIBC|glibc|GNU libc" && echo glibc) || echo unknown',
        'echo "__PATH__"; echo "$PATH"',
        'echo "__VER__"; (cat "$HOME/.clutch-server/VERSION" 2>/dev/null) || echo NONE',
        'echo "__STRATEGY__"; (cat "$HOME/.clutch-server/STRATEGY" 2>/dev/null) || echo NONE',
        'echo "__ART__"; (test -x "$HOME/.clutch-server/agent-server" -a -x "$HOME/.clutch-server/agent-supervisor" && echo bundle || true); (test -x "$HOME/.clutch-server/venv/bin/python" && echo pip || true); (test -d "$HOME/.clutch-server/site-packages" && echo pylibs || true)',
        TREE_PROBE_CMD,
        'echo "__NET__"; ("${PY:-python3}" -c "import urllib.request;urllib.request.urlopen(\'https://pypi.org\',timeout=3);print(\'OK\')" 2>/dev/null) || echo NO',
        'echo "__TMP__"; (test -w /tmp && echo YES) || echo NO',
    ].join("; ");
    function parseProbe(out) {
        const section = (marker) => {
            const parts = out.split(marker);
            return parts.length > 1 ? parts[1].split("__")[0].trim() : "";
        };
        const arts = out.split("__ART__").pop().split("\n").map((s) => s.trim()).filter(Boolean);
        // the interpreter section is TWO lines when one was found: the version, then
        // the absolute path every later command has to be handed (PY_PROBE_CMD). A
        // line is a version only if it looks like one and a path only if it is
        // absolute: the far side filters the login shell's answer, but a profile's
        // own chatter reaches this string unfiltered, and nothing here is trusted by
        // position.
        const pyLines = section("__PY__").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
        return {
            os: section("__OS__"),
            arch: section("__ARCH__"),
            home: section("__HOME__"),
            osrel: section("__OSREL__"),
            python: pyLines.find((s) => /^\d+\.\d+$/.test(s)) || "",
            pythonPath: pyLines.find((s) => s.startsWith("/") || /^[A-Za-z]:[\\/]/.test(s)) || "",
            // which shell dialect the bootstrap must speak to this host: the POSIX
            // probe never emits `__DIALECT__`, the Windows probe says "powershell"
            dialect: section("__DIALECT__") === "powershell" ? "powershell" : "posix",
            libc: section("__LIBC__"),
            // what a NON-LOGIN shell sees, which is how a python3 that only a profile
            // knows about goes missing (reported in the refusal, so it is answerable)
            path: section("__PATH__"),
            installedVersion: section("__VER__"),
            installedStrategy: section("__STRATEGY__"),
            artifacts: arts,
            // the far side's tree vouching for itself (see TREE_PROBE_CMD): "OK",
            // "NONE", "DUP:…", "IMPORT:…", "NOPY", or "" for a probe that answered
            // nothing at all
            pylibsTree: section("__TREE__"),
            internet: section("__NET__") === "OK",
            tmpWritable: section("__TMP__") === "YES",
        };
    }
    // The interpreter every far-side command must name: the one the probe FOUND
    // (an absolute path), never the bare `python3` that PATH is missing. Only a
    // path that is absolute, free of quoting hazards and named like an interpreter
    // is used; anything else — no probe, a path with a space, an alias a shell
    // echoed — falls back to the name, which is what the old code always used and
    // is still right for the ordinary case (a system python3 on PATH).
    function pyBin(probe) {
        if (remoteShell.dialectOf(probe) === remoteShell.DIALECT_POWERSHELL)
            return remoteShell.windowsPython(probe);
        const p = String((probe && probe.pythonPath) || "");
        if (/^\/[A-Za-z0-9._/+-]+$/.test(p) && /(^|\/)python[0-9.]*$/.test(p))
            return p;
        return "python3";
    }
    // ---- a daemon started by a command that has to RETURN ----
    //
    // The exec's channel closes when every writer of its stdout has gone, and
    // `cd X && nohup … &` hands the channel to a backgrounded SUBSHELL that stays
    // alive as the daemon's parent for the daemon's whole life. The `>>log 2>&1
    // </dev/null` is on the daemon, so it frees the daemon's three fds — never the
    // subshell's. bash, which is what sshd runs for a login user, keeps that subshell;
    // dash collapses it (the exec optimisation), which is why every command run
    // through this repo's own /bin/sh returned at once and the real far side did not.
    //
    // The cost of getting this wrong is the whole release: the start's exec then
    // returned when the SERVER exited instead of when the server had answered, so the
    // client read "SERVING" 26 s late — at the supervisor's own idle exit — and its
    // health gate found nothing on 8890 ("nothing is listening on the far side's
    // 127.0.0.1:8890 (its server is not running) — reconnect"). The parentheses make
    // the release structural: the subshell, and the daemon under it, hold no part of
    // the channel, whatever shell is underneath.
    const START_LOG = "/tmp/clutch-server.log";
    function detachDaemon(cmd, log = START_LOG) {
        // APPEND to the log, never truncate it: the failure worth reading is the one
        // the previous session died of, and `>` erases exactly that — the evidence is
        // gone at the moment someone reconnects to look at it (agent/procmgr/stdio.py
        // stamps every line, so attempts sharing the file stay separable).
        return `( ${cmd} >>${log} 2>&1 </dev/null & )`;
    }
    function startCommand(strategy, home, probe) {
        if (remoteShell.dialectOf(probe) === remoteShell.DIALECT_POWERSHELL) {
            return remoteShell.startCommand(strategy, home, probe);
        }
        // remote supervisor runs on 8890 like local; session children get --base-url later
        const args = "--port " + REMOTE_API_PORT + " --idle-timeout 25";
        const nohup = "nohup setsid ";
        if (strategy === "bundle") {
            // explicit: a onefile's sys.executable cannot locate the sibling agent-server
            return detachDaemon(`${nohup}${home}/.clutch-server/agent-supervisor ${args} --agent-cmd ${home}/.clutch-server/agent-server`);
        }
        // pylibs: the remote runs its own code now (no wheel stack to import, so the
        // cold start is a bare `import agent.supervisor`), but a slow disk or a busy
        // server can still take seconds before the port answers — keep the idle
        // reaper at 25s (> the 20s start poll). NOTE: argparse takes the LAST
        // --idle-timeout, so never append a second one after ${args}.
        return `cd ${home}/.clutch-server && ${detachDaemon(`${nohup}env PYTHONPATH=site-packages ${pyBin(probe)} -m agent.supervisor ${args}`)}`;
    }
    // The start command's own answer.
    //
    // The client used to start the far supervisor and then ask about its port from
    // HERE — forty asks, each a round trip over the very wire that had just carried
    // an install — and read "no answer yet" as "it did not come up", after which it
    // went looking in the log and in `ps` for a reason. But the port is on THAT
    // machine, so "did what I started answer?" is a question only that machine can
    // answer cheaply and at the right moment. So the wait is part of the start: one
    // exec, its last line the verdict, its exit status the start's own fate (a
    // missing interpreter, a `cd` that failed, a `nohup` the shell refused). The
    // budget is spent on the far side's clock, so a slow link can no longer be
    // mistaken for a slow server — or a fast one for a link that timed out.
    //
    // The verdict is a LINE, and the client reads THAT, not the channel's close
    // (remoteExecUntil): a start command has said everything it has to say while the
    // server it started is still running, and the far side's shell — not the server —
    // decides when the channel closes (see detachDaemon).
    const START_VERDICT = "__CLUTCH_START__";
    const START_WAIT_S = 20; // a cold first import on a phone-class disk
    // What the wait loop reports, one token after START_VERDICT:
    //   SERVING      /api/health answered 200 — the port has the server behind it
    //   WEDGED       the port is bound and nothing answers there
    //   DOWN         nothing is listening
    //   UNMEASURABLE neither python3 nor curl could ask, so nobody knows — the one
    //                answer the caller must not read as a failure
    function startWaitCmd(probe) {
        if (remoteShell.dialectOf(probe) === remoteShell.DIALECT_POWERSHELL)
            return remoteShell.startWaitCmd(probe);
        const running = remoteRunningCmd(probe); // UP | DOWN | UNKNOWN
        const health = remoteHealthCmd(probe); // 200 | DOWN | UNKNOWN
        const ticks = Math.ceil((START_WAIT_S * 1000) / 500);
        return [
            "i=0",
            "seen=DOWN",
            `while [ $i -lt ${ticks} ]; do`,
            `  o=$(${running})`,
            `  if [ "$o" = UNKNOWN ]; then echo "${START_VERDICT} UNMEASURABLE"; exit 0; fi`,
            `  if [ "$o" = UP ]; then`,
            `    h=$(${health})`,
            `    if [ "$h" = 200 ]; then echo "${START_VERDICT} SERVING"; exit 0; fi`,
            `    if [ "$h" = UNKNOWN ]; then echo "${START_VERDICT} UNMEASURABLE"; exit 0; fi`,
            "    seen=WEDGED",
            "  fi",
            "  i=$((i+1))",
            "  sleep 0.5",
            "done",
            `echo "${START_VERDICT} $seen"`,
        ].join("\n");
    }
    // The verdict the start command reported, or "" when it never got that far (its
    // exit status is then the only fact there is).
    function parseStartVerdict(out) {
        const s = String(out || "");
        const at = s.lastIndexOf(START_VERDICT);
        if (at < 0)
            return "";
        const token = (s.slice(at + START_VERDICT.length).trim().split(/\s+/)[0] || "").toUpperCase();
        return ["SERVING", "WEDGED", "DOWN", "UNMEASURABLE"].indexOf(token) >= 0 ? token : "";
    }
    function remoteRunningCmd(probe) {
        if (remoteShell.dialectOf(probe) === remoteShell.DIALECT_POWERSHELL)
            return remoteShell.runningCmd(probe);
        if (probe && probe.python) {
            return `${pyBin(probe)} -c "import socket;s=socket.socket();s.settimeout(1);s.connect(('127.0.0.1',${REMOTE_API_PORT}));print('UP')" 2>/dev/null || echo DOWN`;
        }
        // no python3 to ask: try ss, and say UNKNOWN (not DOWN) when even that is
        // missing — "I could not look" and "nobody is listening" are different
        // answers, and only one of them justifies replacing the process on the port.
        return `(command -v ss >/dev/null && (ss -ltn 2>/dev/null | grep -q ':${REMOTE_API_PORT} ' && echo UP || echo DOWN)) || echo UNKNOWN`;
    }
    // The far side's OWN health check. A bound port is not a serving server: the
    // wedged survivor of an earlier session keeps the socket bound with nothing
    // behind it, and the port alone cannot tell the two apart — that is how a
    // reconnect used to skip the install, then die at the local health gate with
    // no way back (report: "only restarting the server helps").
    function remoteHealthCmd(probe) {
        if (remoteShell.dialectOf(probe) === remoteShell.DIALECT_POWERSHELL)
            return remoteShell.healthCmd(probe);
        const url = `http://127.0.0.1:${REMOTE_API_PORT}/api/health`;
        if (probe && probe.python) {
            return `${pyBin(probe)} -c "import urllib.request;print(urllib.request.urlopen('${url}',timeout=3).status)" 2>/dev/null || echo DOWN`;
        }
        return `(command -v curl >/dev/null && (curl -fsS -m 3 -o /dev/null '${url}' && echo 200 || echo DOWN)) || echo UNKNOWN`;
    }
    // What is on the far side's port: DOWN (nobody), WEDGED (bound, silent),
    // SERVING (answers), UNMEASURABLE (no python3 and no curl to ask with — a
    // remote whose answer we cannot hear must not be mistaken for a dead one).
    //
    // `timeoutMs` is the budget for EACH ask. The healer passes one because it is
    // asking over a wire that just failed and its round has a clock of its own:
    // remoteExec's default is a minute per ask, so a heal round on a dead hop used to
    // sit here for two of them (the 2-minute gap in the field log between "backend
    // unreachable" and the teardown it eventually caused).
    async function remoteServingState(probe, timeoutMs) {
        const ask = (cmd) => remoteExec(cmd, timeoutMs);
        const out = (await ask(remoteRunningCmd(probe))).stdout || "";
        if (!out.includes("UP"))
            return out.includes("UNKNOWN") ? "UNMEASURABLE" : "DOWN";
        const h = (await ask(remoteHealthCmd(probe))).stdout || "";
        if (h.includes("200"))
            return "SERVING";
        if (h.includes("UNKNOWN"))
            return "UNMEASURABLE";
        return "WEDGED";
    }
    // ---- what is RUNNING behind that port ----
    //
    // A restart stops ONLY the supervisor (SUPERVISOR_PATTERNS) and never touches
    // the session children ('[a]gent\.server'): replacing the supervisor leaves its
    // children running untouched. A live run still matters, because the supervisor
    // keeps the session record in memory — replacing it loses that record, and a
    // client that reconnects would be handed 404 for a turn that is still working.
    // The moment the restart is most tempting is the moment it costs most: a
    // supervisor that crashed or idle-exited leaves its children running, since
    // their stdio is the log and not the parent.
    //
    // Nobody above this can answer "is anything running there?" — the supervisor
    // keeps its sessions in memory and exposes no verb that lists them, and on the
    // only path that restarts it, it is DOWN or WEDGED. The children can answer,
    // each for itself: every session child serves `/api/health` with `in_flight`,
    // the same field the supervisor reads before it stops one
    // (agent/supervisor.py `session_run_state`). Which ports they are on is a
    // question for the process table and nothing else: a child is started with
    // `--port 0`, so the kernel picks the port and only the child's own sockets
    // know it. Hence /proc: find the children by argv, read their listening socket
    // inodes, match them against the kernel's socket table, ask each port.
    //
    // THREE answers, and a doubt is not a yes:
    //   runs   a child proved a run in flight (in_flight: true)
    //   doubt  a child exists and could not be asked — no listening socket yet, an
    //          answer we cannot read, a socket we cannot attribute
    //   measured: false  nothing could be asked at all (no interpreter to run this
    //          with, no procfs to look at, or an answer that never arrived)
    // A MEASURED run in flight refuses the restart: replacing the supervisor loses
    // its session record, and a client that reconnects would be handed 404 for a
    // turn that is still working. A doubt does NOT refuse any more: the restart
    // stops only the supervisor (SUPERVISOR_PATTERNS), so every session child keeps
    // running untouched. That distinction is the field's: a host that had six old
    // wedged agent-server pairs from earlier weeks refused every supervisor restart
    // forever because twelve unaskable children were counted as doubt. Asking the
    // children in PARALLEL also keeps a pile of wedged ones from eating the heal
    // round's exec budget before a real run in flight can be measured.
    const RUNS_VERDICT = "__CLUTCH_RUNS__";
    // The python that does the asking. It is python-only on purpose: the answer is a
    // field in an HTTP JSON body, and a host with no interpreter has no JSON tool —
    // a `grep` at the socket table would answer "which ports are open", which is a
    // different question, and reading its silence as "nothing is running" is exactly
    // the guess this probe exists to remove. Such a host answers `measured: false`,
    // and the caller must not act on a far side it could not ask.
    //
    // No double quotes and no `$` anywhere below: the whole source rides inside one
    // double-quoted `-c` argument (see pyBin / remoteRunningCmd for the same shape).
    const RUNS_PROBE_PY = [
        "import glob,json,os,urllib.request",
        "from concurrent.futures import ThreadPoolExecutor",
        // a session child, by ARGV TOKEN — never by substring: the supervisor's own
        // spellings must not match, and neither may this command line itself, which
        // carries these words as data.
        "def child(a):",
        "    for i,t in enumerate(a):",
        "        if t.rsplit('/',1)[-1] in ('agent-server','agent-server.exe'): return True",
        "        if t=='-m' and i+1<len(a) and a[i+1]=='agent.server': return True",
        "    return False",
        // the ports this process LISTENS on: its socket inodes, looked up in the
        // kernel's table (st 0A = LISTEN), for v4 and v6 alike
        "def ports(pid):",
        "    inos=set()",
        "    for fd in glob.glob('/proc/%d/fd/*'%pid):",
        "        try: t=os.readlink(fd)",
        "        except OSError: continue",
        "        if t.startswith('socket:[') and t.endswith(']'): inos.add(t[8:-1])",
        "    out=[]",
        "    for f in ('/proc/net/tcp','/proc/net/tcp6'):",
        "        try: rows=open(f).read().splitlines()[1:]",
        "        except OSError: continue",
        "        for r in rows:",
        "            p=r.split()",
        "            if len(p)<10 or p[3]!='0A': continue",
        "            if p[9] not in inos: continue",
        "            try: out.append(int(p[1].rsplit(':',1)[1],16))",
        "            except ValueError: pass",
        "    return out",
        // the child's own answer about itself: True/False, or None for "could not be
        // told" — which is never False (agent/supervisor.py makes the same split)
        "def live(port):",
        "    try:",
        "        with urllib.request.urlopen('http://127.0.0.1:%d/api/health'%port,timeout=2) as r:",
        "            b=json.loads(r.read().decode('utf-8','replace'))",
        "    except Exception: return None",
        "    if isinstance(b,dict) and 'in_flight' in b: return bool(b['in_flight'])",
        "    return None",
        // no procfs (a Mac, a BSD): this probe cannot look at all, and must say so
        // rather than report the zero children it found in a table that is not there
        "if not os.path.isdir('/proc/self'):",
        `    print('${RUNS_VERDICT} NOPROC')`,
        "    raise SystemExit",
        "runs=0",
        "doubt=0",
        "asks=[]",
        "me=os.getpid()",
        "for d in glob.glob('/proc/[0-9]*'):",
        "    pid=int(d.rsplit('/',1)[-1])",
        "    if pid==me: continue",
        "    try: a=open(d+'/cmdline','rb').read().decode('utf-8','replace').split('\\0')",
        "    except OSError: continue",
        "    while a and a[-1]=='': a.pop()",
        "    if not a or not child(a): continue",
        "    ps=ports(pid)",
        "    if not ps:",
        "        doubt+=1",
        "        continue",
        "    asks.extend(ps)",
        "if asks:",
        "    with ThreadPoolExecutor(max_workers=min(32,len(asks))) as ex:",
        "        answers=list(ex.map(live,asks))",
        "    for v in answers:",
        "        if v is None: doubt+=1",
        "        elif v: runs+=1",
        `print('${RUNS_VERDICT} %d %d'%(runs,doubt))`,
    ];
    function remoteRunsCmd(probe) {
        if (remoteShell.dialectOf(probe) === remoteShell.DIALECT_POWERSHELL)
            return remoteShell.runsCmd(probe);
        return `${pyBin(probe)} -c "${RUNS_PROBE_PY.join("\n")}" 2>/dev/null`;
    }
    // What the probe's own answer means. "" / unparseable is not "zero": only the
    // marker followed by two counts is a measurement, and everything else is the
    // honest `measured: false` with the reason a refusal sentence can quote.
    function parseRunsVerdict(out) {
        const s = String(out || "");
        const unmeasured = (why) => ({ measured: false, runs: 0, doubt: 0, why });
        const at = s.lastIndexOf(RUNS_VERDICT);
        if (at < 0)
            return unmeasured("the far host did not answer");
        const rest = s.slice(at + RUNS_VERDICT.length).trim().split(/\s+/);
        if (rest[0] === "NOPROC")
            return unmeasured("the far host has no /proc to look at what is running");
        const runs = Number(rest[0]);
        const doubt = Number(rest[1]);
        if (!Number.isInteger(runs) || !Number.isInteger(doubt) || runs < 0 || doubt < 0) {
            return unmeasured("the far host's answer could not be read");
        }
        return { measured: true, runs, doubt, why: "" };
    }
    async function remoteRunsInFlight(probe, timeoutMs) {
        if (!probe || !probe.python) {
            return {
                measured: false,
                runs: 0,
                doubt: 0,
                why: "there is no interpreter on the far host to ask with",
            };
        }
        const out = (await remoteExec(remoteRunsCmd(probe), timeoutMs)).stdout || "";
        return parseRunsVerdict(out);
    }
    // Wait for the port to go quiet after a stop. The verdict is the last one
    // observed: anything but UP means nothing is holding 8890 any more.
    async function waitForRemotePortFree(probe, timeoutMs) {
        const deadline = Date.now() + timeoutMs;
        for (;;) {
            let out = "";
            try {
                out = (await remoteExec(remoteRunningCmd(probe))).stdout || "";
            }
            catch (e) {
                tunnelLog("[bootstrap] port check failed: " + ((e && e.message) || e));
            }
            if (!out.includes("UP"))
                return out.includes("UNKNOWN") ? "UNKNOWN" : "DOWN";
            if (Date.now() >= deadline)
                return "UP";
            await new Promise((r) => setTimeout(r, 300));
        }
    }
    // Shared stop flow: send the signal, then PROVE the port let go. SIGTERM
    // first, then SIGKILL, then say who is still holding it. A replacement started
    // while the old process still owns 8890 dies with "cannot bind … port in use" —
    // a failure this side used to read as "the install did not come up", retry
    // forever, and never see the real cause of.
    async function stopAndProve(probe, cmd) {
        const win = remoteShell.dialectOf(probe) === remoteShell.DIALECT_POWERSHELL;
        // The wire may already be gone: ssh2's exec throws 'Not connected' the moment
        // the socket is dead, and a healer that dies HERE never reaches its "the port
        // is still held" verdict — it rejects, and the caller's teardown is skipped.
        // An unreachable wire is reported as a stop that could not be proven, with the
        // reason, which is what the caller acts on.
        try {
            await remoteExec(cmd(""));
        }
        catch (e) {
            return { ok: false, state: "UNREACHABLE", diag: "the tunnel could not run the stop: " + ((e && e.message) || e) };
        }
        let verdict = await waitForRemotePortFree(probe, STOP_GRACE_MS);
        if (verdict !== "UP")
            return { ok: true, state: verdict };
        if (!win) {
            // Windows has no SIGTERM/SIGKILL split: Stop-Process already terminates.
            tunnelLog(`[bootstrap] port ${REMOTE_API_PORT} still held after SIGTERM — SIGKILL`);
            try {
                await remoteExec(cmd("-9"));
            }
            catch (e) {
                return { ok: false, state: "UNREACHABLE", diag: "the tunnel died holding the port: " + ((e && e.message) || e) };
            }
            verdict = await waitForRemotePortFree(probe, STOP_GRACE_MS);
            if (verdict !== "UP")
                return { ok: true, state: verdict };
        }
        let diag = "";
        try {
            const d = await remoteExec(win
                ? remoteShell.processDiagCmd()
                : `ps ax 2>/dev/null | grep -E '[a]gent[.-](supervisor|server)' | head -5; ` +
                    `command -v ss >/dev/null && ss -ltnp 2>/dev/null | grep ':${REMOTE_API_PORT} ' || true`);
            diag = (d.stdout || "").trim().slice(0, 400);
        }
        catch (e) {
            /* diagnostics are best-effort */
        }
        return { ok: false, state: verdict, diag };
    }
    // Stop every spelling of the far server, session children included. Used only
    // when the server's own binary or tree is about to be replaced (reinstall): an
    // executing binary cannot be overwritten in place on some filesystems, and the
    // old children would keep serving the previous code.
    async function stopServer(probe, strategy) {
        return stopAndProve(probe, (sig) => stopServerCmd(strategy, sig, probe));
    }
    // Stop only the supervisor, leaving every session child running. A restart or
    // recovery replaces the control plane; the children own their sessions' state
    // and are the only thing that can still answer whether a run is in flight.
    async function stopSupervisor(probe, strategy) {
        return stopAndProve(probe, (sig) => stopSupervisorCmd(strategy, sig, probe));
    }
    // The bundle strategy ships binaries built for THIS host, so it is only valid
    // when the remote runs the same OS *and* CPU arch — arch alone is not enough
    // (a Windows client must not ship its .exe to a Linux remote, and vice versa).
    // hasLocalBundle() gates it a second time: a registered artifact provider
    // (Android, N3/N4) cannot produce a bundle, so even a same-platform remote
    // goes through pylibs — otherwise a linux-aarch64 phone facing a linux-aarch64
    // remote would pick "bundle" and die in the provider's hard reject.
    // Cross-platform remotes use pylibs: the far side's own code (and an empty
    // site-packages) is unpacked client-side and run by the remote's own python3.
    function chooseStrategy(probe, localTag = platformTag()) {
        const [localOs, localArch] = localTag.split("-");
        if (String(probe.os || "").toLowerCase() === localOs &&
            probe.arch === localArch &&
            hasLocalBundle()) {
            // same-platform: self-contained bundle (remote python3 has segfaulted on a NAS)
            return "bundle";
        }
        if (probe.python)
            return "pylibs";
        return null;
    }
    // The interpreter floor the sources DECLARE (pyproject.toml `requires-python`,
    // mirrored by the 3.8 CI leg). It is stated here, once, because nothing else on
    // the supply line knows it: the artifact is interpreter-agnostic by construction
    // (scripts/build-pylibs-tar.sh) and the probe only reports whether a python3
    // exists at all. Without this check a 3.6 remote gets "pylibs" — it HAS a
    // python3 — installs, passes the import probe, and dies later on a construct the
    // 3.8 floor no longer allows, inside the user's first request instead of at the
    // door. Ubuntu 20.04's system python3 (3.8) is the case this floor exists for.
    const PY_FLOOR = [3, 8];
    // "3.6" -> too old; "" or an unparseable answer -> not a verdict about age (the
    // strategy check above/below already refuses a remote with no python3 at all).
    function pythonTooOld(python) {
        const m = /^(\d+)\.(\d+)$/.exec(String(python || "").trim());
        if (!m)
            return false;
        return Number(m[1]) * 100 + Number(m[2]) < PY_FLOOR[0] * 100 + PY_FLOOR[1];
    }
    // What the tree said about itself (TREE_PROBE_CMD), read as "may I hand this
    // remote our code with no install?". Only the answers that mean "this tree
    // cannot serve" make it unsound:
    //
    //   NONE      the VERSION file describes a tree that is not there
    //   DUP:…     two releases merged on one tree (the field's shape)
    //   IMPORT:…  the far side's own code does not import on the far side's python
    //             (a half-swapped tree, or a python older than the sources)
    //
    // "NOPY" (no python3 to ask with) and an exec that came back without the section
    // are NOT verdicts about the tree, and an install forced on one of them would be
    // a guess: a pylibs install is refused outright on a remote without python3, so
    // nothing healthy is ever skipped by this default.
    function pylibsTreeSound(verdict) {
        const v = String(verdict || "").trim();
        if (!v || v === "NOPY" || v === "UNKNOWN")
            return true;
        return v === "OK";
    }
    // How the pylibs tar lands on the far side: by REPLACE, never by merge.
    //
    // The tar carries two top-level trees — `agent` (the far side's own code) and
    // `site-packages` (empty since the Python side went stdlib-only, but still a
    // tree the install swaps and the probes read) — and unpacking it OVER the live
    // ones is not an install. tarfile only adds and overwrites: every file the new
    // release does not ship (a module dropped from `agent/`, an older extension
    // module under the same name, the previous generation's `-<version>.dist-info`
    // from a release that still carried wheels) stays behind forever, and two
    // releases merged on one tree is a tree no import survives. That is the field's
    // "no backend": pydantic 2.13.5 beside pydantic_core 2.50.1 raising SystemError
    // at import, under a VERSION file that matched the release being connected to —
    // the wheels are gone, the shape a merge leaves behind is not.
    //
    // So: unpack into a staging directory ON THE SAME FILESYSTEM, check that BOTH
    // trees really arrived, and only then swap them in — `mv` inside one directory
    // is a rename, the old tree is deleted only after the new one is in place, and
    // every failure before the first `mv` leaves the live tree exactly as it was
    // (the staging directory is the only thing thrown away). The far side's server
    // is already stopped by the caller (see the note above), so nothing is reading
    // either tree while it is swapped.
    function pylibsInstallCmd(dir, probe) {
        if (remoteShell.dialectOf(probe) === remoteShell.DIALECT_POWERSHELL) {
            return remoteShell.pylibsInstallCmd(dir, probe);
        }
        const stage = `${dir}/pylibs.stage`;
        // the interpreter the probe found, not the name: the unpack runs in the same
        // bare shell that could not see a conda python3 by name (pyBin)
        const py = pyBin(probe);
        // the OLD tree is renamed aside first and removed last: a swap that dies
        // between the two renames leaves `site-packages.old` recoverable, not a hole
        const swap = (name) => `rm -rf ${dir}/${name}.old && (mv ${dir}/${name} ${dir}/${name}.old 2>/dev/null || true) && ` +
            `mv ${stage}/${name} ${dir}/${name} && rm -rf ${dir}/${name}.old`;
        const chain = [
            `rm -rf ${stage}`,
            `mkdir -p ${stage}`,
            `${py} -c "import tarfile;tarfile.open('${dir}/pylibs.tar.gz').extractall('${stage}')"`,
            // both trees before either swap: a tar that carries no `agent` (or no
            // site-packages) installs NOTHING rather than half of itself
            `test -d ${stage}/site-packages -a -d ${stage}/agent`,
            swap("site-packages"),
            swap("agent"),
            `rm -f ${dir}/pylibs.tar.gz`,
        ].join(" && ");
        // …and the staging tree is thrown away whatever happened. On success the swap
        // already removed it; on a failure it holds a half-unpacked copy of the tree
        // until the next attempt's own `rm -rf` — so the failure path clears it too,
        // and the exit status is preserved: a failed install is a nonzero exit, which
        // installServer now asks about by name.
        return `${chain} ; rc=$?; rm -rf ${stage}; test $rc -eq 0`;
    }
    // The refusal owes the user a TRUE sentence. The old one said "no bundle for
    // this platform is available", which was wrong twice over: the pylibs artifact's
    // bytes do not depend on the target label at all (scripts/build-pylibs-tar.sh
    // takes the label as an argument and ships the same tree for every one), and the
    // thing actually missing was an interpreter the probe could FIND — a fact about
    // the shell this client gets, not about the machine. The two are different
    // failures with different actions, so they are said apart: what was searched,
    // what that shell sees, and whether python is the whole story.
    const POSIX_OS = ["linux", "darwin", "freebsd", "openbsd", "netbsd", "solaris"];
    // The "platform (libc)" half of a refusal sentence: Windows has no libc, and
    // printing "win32 libc" would be a fact about nothing.
    function platformDesc(probe) {
        const os = String(probe.os || "?").trim();
        const arch = String(probe.arch || "?").trim();
        if (/^windows$/i.test(os))
            return `${os}/${arch}`;
        return `${os}/${arch}, ${probe.libc || "?"} libc`;
    }
    function noStrategyError(probe, localTag = platformTag(), forced = "") {
        const os = String(probe.os || "?").trim();
        const arch = String(probe.arch || "?").trim();
        const libc = probe.libc || "unknown";
        if (forced) {
            return (`the bootstrap was forced to "${forced}" (CLUTCH_TUNNEL_FORCE), which is not an install ` +
                `strategy. Unset it and reconnect: this target runs ${os}/${arch}` +
                (probe.python ? ` with python ${probe.python}` : "") +
                ".");
        }
        if (/^windows$/i.test(os)) {
            // Windows IS a supported remote now (the PowerShell dialect); what is
            // missing is a python the bootstrap can run it with — and the answer says
            // where the Windows probe looked, because the fix is an installer, not a
            // different client.
            const searched = [
                "python3.exe/python.exe on the tunnel's own PATH",
                "the py launcher (py -3)",
                "the usual install directories (LOCALAPPDATA/Programs/Python, Program Files, " +
                    "~/miniconda3, ~/anaconda3, ~/miniforge3, ~/mambaforge, ~/.venv, ~/venv, ProgramData conda prefixes)",
            ].join("; ");
            return (`target runs ${os}/${arch} (Windows), and the PLATFORM is not the problem: the release's ` +
                "pylibs artifact carries no platform-specific code (its bytes are the same for every target " +
                "label), so a python 3.8+ on the device is all it needs. What could not be found is a python 3 " +
                "the PowerShell bootstrap can run it with. The tunnel runs non-login, non-interactive commands, " +
                `so it sees PATH=${String(probe.path || "").trim() || "(empty)"}, and none of these answered: ${searched}. ` +
                "Install python 3 (winget install Python.Python.3.12, or https://www.python.org/downloads/windows/), " +
                "then reconnect.");
        }
        if (!POSIX_OS.includes(os.toLowerCase())) {
            return (`target runs ${os}/${arch} (${libc} libc). This client installs the server through a POSIX ` +
                "shell (tar, mkdir, mv), and no self-contained bundle is available for that platform here, " +
                "so the server cannot be installed on it. Connect to a Linux or macOS host instead.");
        }
        const searched = [
            "python3/python on the tunnel's own PATH",
            "the usual prefixes (miniconda3, anaconda3, miniforge3, mambaforge, /opt/conda, /opt/venv, " +
                "/usr/local/bin, /usr/bin — including versioned python3.x)",
            "a LOGIN shell's answer (bash -lc 'command -v python3')",
        ].join("; ");
        return (`target runs ${os}/${arch} (${libc} libc), and the PLATFORM is not the problem: the release's ` +
            "pylibs artifact carries no platform-specific code (its bytes are the same for every target " +
            "label), so a python 3.8+ on the device is all it needs. What could not be found is a python 3 " +
            "the tunnel can run it with. The tunnel runs non-login, non-interactive commands, so it sees " +
            `PATH=${String(probe.path || "").trim() || "(empty)"}, and none of these answered: ${searched}. ` +
            "A python3 that exists only for interactive shells (conda init in ~/.bashrc, a venv's " +
            "activate, pyenv shims) is invisible to that shell. Install python 3 (apt install python3, or " +
            "the distribution's python3-venv), or make the one already on the machine reachable — on PATH, " +
            "or at one of the prefixes above (a conda install at ~/miniconda3/bin/python3 is found " +
            "automatically) — then reconnect.");
    }
    async function installServer(probe, { force, progress } = {}) {
        const localTag = platformTag();
        tunnelLog(`[bootstrap] probe os=${probe.os} arch=${probe.arch} libc=${probe.libc || "?"} ` +
            `py=${probe.python || "none"}${probe.pythonPath ? " (" + probe.pythonPath + ")" : ""} ` +
            `local=${localTag}`);
        if (!probe.python) {
            // the one fact the refusal is about: a shell that sees this PATH is where a
            // conda/pyenv/venv python3 goes missing, and it cannot be seen after the
            // fact — the tunnel is torn down with the verdict
            tunnelLog("[bootstrap] no python 3 answered the probe; the non-login shell sees PATH=" +
                (String(probe.path || "").trim().slice(0, 300) || "(empty)"));
        }
        let strategy;
        if (force) {
            strategy = force;
        }
        else if (process.env.CLUTCH_TUNNEL_FORCE) {
            strategy = process.env.CLUTCH_TUNNEL_FORCE;
        }
        else {
            strategy = chooseStrategy(probe, localTag);
        }
        if (strategy !== "bundle" && strategy !== "pylibs") {
            // e.g. no python3: there is no deterministic install path, so the hop cannot
            // serve a session at all (an explicit CLUTCH_TUNNEL_FORCE=assist lands here
            // too — noStrategyError says which of the two it is)
            return {
                ok: false,
                error: noStrategyError(probe, localTag, force || process.env.CLUTCH_TUNNEL_FORCE || ""),
            };
        }
        // The declared floor, checked only where it applies: "bundle" is a
        // self-contained build that never runs the remote's python3, so an old
        // interpreter there is not a reason to refuse.
        if (strategy === "pylibs" && pythonTooOld(probe.python)) {
            return {
                ok: false,
                error: `target runs python ${probe.python}${probe.pythonPath ? " at " + probe.pythonPath : ""} ` +
                    `(${platformDesc(probe)}), and the ` +
                    `server's sources declare python ${PY_FLOOR.join(".")} or newer. ` +
                    "Install a newer python3 on the device to connect to it.",
            };
        }
        // content-hash version is the only install gate: installed iff the remote's
        // VERSION equals our binaries' hash
        const target = { os: probe.os, arch: probe.arch, libc: probe.libc || "unknown" };
        let artifact;
        let version;
        if (strategy === "bundle") {
            artifact = await ensureBundle();
            version = artifact.version;
        }
        else {
            // the gate asks WHICH artifact this release ships, not for its bytes: on the
            // phone that is the few-KB release catalogue, so a remote that already runs
            // this release is recognised without the multi-megabyte tar moving at all.
            // Fetching the tar here made every check a transfer — and on a phone link
            // that transfer IS the connect (report #5).
            try {
                version = await resolvePyLibsVersion(target);
            }
            catch (e) {
                tunnelLog("[bootstrap] pylibs resolve failed: " + e.message);
                return { ok: false, error: "cannot obtain the far side's artifact for target: " + e.message };
            }
        }
        // The gate has two halves, and the second one is the field's fix: VERSION is a
        // marker this client wrote (so it can only report the last install that got
        // as far as writing it), and the tree is the truth the marker stands for. A
        // remote whose marker matches but whose tree does not is an install, not a
        // no-op — see TREE_PROBE_CMD for what the tree is asked and why it is
        // believed over the file.
        const versionMatches = probe.installedVersion === version;
        const treeSound = strategy !== "pylibs" || pylibsTreeSound(probe.pylibsTree);
        const installed = versionMatches && treeSound;
        // WHAT the far side's marker said, not just whether it matched. The field log
        // could only say `installed=false` — and the first question that raises ("ours
        // is the version it was installed with, so whom does it name?") had no answer
        // in it, which cost a whole session of guessing. 16 hex chars are not a secret
        // and they are the difference between "nobody ever installed here" (NONE), "a
        // release this client does not ship" and "another client of the same host
        // rewrote the marker under us" (the shared `~/.clutch-server/VERSION` bug).
        tunnelLog(`[bootstrap] strategy=${strategy} version=${version.slice(0, 12)}… ` +
            `installedVersion=${String(probe.installedVersion || "").slice(0, 24)} ` +
            `installedStrategy=${probe.installedStrategy || ""} installed=${installed}` +
            (versionMatches && !treeSound
                ? `; the VERSION file matches but its tree does not (${probe.pylibsTree}) — installing over it`
                : ""));
        const home = probe.home || "~";
        const dir = `${home}/.clutch-server`;
        const win = remoteShell.dialectOf(probe) === remoteShell.DIALECT_POWERSHELL;
        state.lastStrategy = strategy;
        state.lastHome = home;
        state.lastProbe = probe; // the healer restarts with the same target's spellings
        let reinstalled = false;
        if (!installed) {
            // announced HERE, not before this call: a reconnect to a remote that
            // already runs our version is not an install, and saying "Installing
            // remote server…" for it was the reported lie on every retry
            if (progress)
                progress("install");
            if (strategy === "pylibs") {
                // the bytes, fetched only now that there really is an install to do — and
                // before the remote's old server is stopped, so a failed transfer leaves
                // it running
                if (progress)
                    progress("install:fetch");
                try {
                    artifact = (await ensurePyLibsTar(target)).path;
                }
                catch (e) {
                    tunnelLog("[bootstrap] pylibs fetch failed: " + e.message);
                    return { ok: false, error: "cannot obtain the far side's artifact for target: " + e.message };
                }
            }
            // the NAS refuses to truncate an executing binary in place: stop first
            await remoteExec(win ? remoteShell.mkdirCmd(dir) : `mkdir -p ${dir}`);
            tunnelLog("[bootstrap] stopping old server before reinstall");
            const stopped = await stopServer(probe, strategy);
            if (!stopped.ok) {
                tunnelLog("[bootstrap] the old server would not let go of the port:\n" + stopped.diag);
                return {
                    ok: false,
                    error: `the remote still holds port ${REMOTE_API_PORT} after a stop (${stopped.diag || "no owner found"}) — ` +
                        "something is running there that this client cannot replace. Free the port and reconnect.",
                };
            }
            // What the far side looks like BEFORE the bytes go out. A transfer that then
            // crawls (13 KB/s on 2026-11-21) or stops is a question about the host — a
            // full disk, a load average of 40, no memory left — and the answer has to be
            // in the log already, because a dying wire cannot be asked afterwards (the
            // failure path's own `df` never ran: the tunnel was gone by then).
            try {
                const facts = await remoteExec(win
                    ? remoteShell.factsCmd(dir)
                    : `df -h ${dir} 2>&1 | tail -2; cat /proc/loadavg 2>/dev/null; free -m 2>/dev/null | head -2`);
                tunnelLog("[bootstrap] far side before the transfer:\n" + (facts.stdout || "").trim().slice(0, 600));
            }
            catch (e) {
                /* a host that cannot answer this is still a host to install on */
            }
            if (strategy === "bundle") {
                const { server, supervisor } = artifact;
                tunnelLog(`[bootstrap] uploading bundle ${path.basename(server)} + supervisor`);
                // The transfer is 78 MB of binary over whatever link the user has, so it
                // reports its own fraction: a bar that sits at one number for a minute is
                // indistinguishable from a hung connect. The supervisor counts into the
                // same fraction, so the bar never goes backwards between the two files.
                // The rate and the time left come from the file being sent and are scaled
                // to what is left of BOTH: they are the only thing that tells a throttled
                // remote (13 KB/s, ~100 minutes) apart from a broken one.
                const sizes = [fileSize(server), fileSize(supervisor)];
                const totalBytes = sizes[0] + sizes[1];
                let base = 0;
                let lastBps = 0;
                const report = (done, info) => {
                    if (!progress)
                        return;
                    const moved = base + done;
                    const frac = totalBytes ? Math.min(1, moved / totalBytes) : 0;
                    // the first file's rate carries into the second: the bar must not lose
                    // its number in the gap between them
                    const bps = info && info.bps ? info.bps : lastBps;
                    if (bps)
                        lastBps = bps;
                    progress("install:upload", frac, {
                        bps,
                        eta: bps > 0 ? Math.max(0, Math.round((totalBytes - moved) / bps)) : 0,
                    });
                };
                if (progress)
                    progress("install:upload", 0);
                try {
                    // atomic rename over the old binary
                    await uploadFile(server, `${dir}/agent-server.new`, { onProgress: report });
                    base = sizes[0];
                    report(0, null);
                    await uploadFile(supervisor, `${dir}/agent-supervisor.new`, { onProgress: report });
                }
                catch (e) {
                    tunnelLog("[bootstrap] bundle upload failed: " + (e && e.message));
                    try {
                        const diag = await remoteExec(win ? remoteShell.uploadDiagCmd(dir) : `ls -la ${dir} 2>&1; df -h ${dir} 2>&1 | tail -3`);
                        tunnelLog("[bootstrap] upload diagnostics:\n" + (diag.stdout || "").slice(0, 800));
                    }
                    catch (e2) {
                        /* diagnostics are best-effort */
                    }
                    throw e;
                }
                if (win) {
                    // Win32-OpenSSH addresses the bundle by its .exe name; the upload went
                    // to `.new` so the executing binary is never truncated in place
                    await remoteExec(remoteShell.bundleRenameCmd(dir));
                }
                else {
                    await remoteExec(`chmod +x ${dir}/agent-server.new ${dir}/agent-supervisor.new && ` +
                        `mv -f ${dir}/agent-server.new ${dir}/agent-server && ` +
                        `mv -f ${dir}/agent-supervisor.new ${dir}/agent-supervisor`);
                }
            }
            else {
                // pylibs: the target-platform site-packages tar, fetched when this install was decided
                tunnelLog(`[bootstrap] uploading pylibs ${path.basename(artifact)}`);
                if (progress)
                    progress("install:upload", 0);
                await uploadFile(artifact, `${dir}/pylibs.tar.gz`, {
                    onProgress: (done, total, info) => {
                        if (!progress)
                            return;
                        const bps = info && info.bps ? info.bps : 0;
                        progress("install:upload", total ? Math.min(1, done / total) : 0, {
                            bps,
                            eta: bps > 0 ? Math.max(0, Math.round((total - done) / bps)) : 0,
                        });
                    },
                });
                // the unpack-and-swap is a chain of shell steps that can fail as a whole
                // (a truncated upload, a tar that carries only one of the two trees): its
                // exit status is the only thing that says whether the trees actually
                // changed, and a VERSION file written over a tree that did not land is
                // exactly the lie this release is about. The install is reported, not
                // assumed — the marker is only reached on the path that succeeded.
                const landed = await remoteExec(pylibsInstallCmd(dir, probe));
                if (landed.code !== 0) {
                    const diag = (landed.stderr || landed.stdout || "").trim().slice(0, 400);
                    tunnelLog(`[bootstrap] the pylibs install failed (exit ${landed.code}):\n` + diag);
                    return {
                        ok: false,
                        error: "the remote could not unpack the artifact (exit " +
                            landed.code +
                            (diag ? ": " + diag : "") +
                            "). Nothing was replaced — the far side's tree is the one it had.",
                    };
                }
            }
            await remoteExec(win
                ? remoteShell.writeMarkerCmd(dir, version, strategy)
                : `echo ${version} > ${dir}/VERSION && echo ${strategy} > ${dir}/STRATEGY`);
            tunnelLog("[bootstrap] installed");
            reinstalled = true;
        }
        // ensure the server runs the freshly installed code — and that it ANSWERS.
        // The port alone is not enough: a supervisor left wedged by an earlier
        // session holds the socket with nothing behind it, so a port-only check
        // skipped the restart and the connect then died at the health gate on every
        // attempt, forever, until someone restarted the remote box.
        const before = await remoteServingState(probe);
        // A port we could not MEASURE is not a server we may skip. On a remote with no
        // python3 and no `ss` (the field's GPU box: probe py=none, and the port check's
        // own answer was UNKNOWN) that is the only verdict there is, and reading it as
        // "already running" made the connect unwinnable: the supervisor reaps itself
        // 25s after its last session (`--idle-timeout 25`, agent/procmgr/supervise.py),
        // so by the next connect nothing was listening — and this gate, the ONLY place
        // that ever starts it, kept concluding "server already running (unmeasurable)"
        // and skipping the start. Seven attempts in one field log died at the health
        // gate with "backend not reachable on the remote host" over a remote whose
        // install was intact and whose port was empty. So an unmeasurable port starts
        // the server too: a start when one IS already running costs nothing (the far
        // side's bind is refused, that process exits, and the supervisor holding the
        // port keeps answering), while a start skipped when nothing is running cannot
        // be recovered anywhere else in this client.
        if (reinstalled || before === "DOWN" || before === "WEDGED" || before === "UNMEASURABLE") {
            if (before === "WEDGED") {
                tunnelLog(`[bootstrap] port ${REMOTE_API_PORT} is bound but not answering — replacing its supervisor`);
                const stopped = await stopSupervisor(probe, strategy);
                if (!stopped.ok) {
                    tunnelLog("[bootstrap] the wedged server would not let go of the port:\n" + stopped.diag);
                    return {
                        ok: false,
                        error: `the remote port ${REMOTE_API_PORT} is held by a process that does not answer and cannot be ` +
                            `stopped (${stopped.diag || "no owner found"}). Free the port and reconnect.`,
                    };
                }
            }
            tunnelLog("[bootstrap] starting server");
            if (progress)
                progress("install:start");
            // ONE exec on POSIX: the start, and the wait for its own port, run on the
            // machine that owns both. Its last line is the verdict (startWaitCmd); its
            // exit status says whether the start ran at all. The exec's own budget is
            // wider than the wait so a report is never cut off by the wire — and it is
            // read to the VERDICT, not to the channel's close, because the shell that
            // started the daemon may keep the channel for as long as the daemon lives
            // (detachDaemon says how that cost a release).
            //
            // Windows is TWO execs: the launcher returns as soon as WMI has handed the
            // process off (`Win32_Process.Create` does not wait for it), and only then
            // does the wait script ask the port. Running both in one PowerShell would
            // either return before the server was born or hold the sshd channel open on
            // a process outside its job object.
            let started;
            if (win) {
                const launch = await remoteExec(startCommand(strategy, home, probe));
                if (launch.code === 0) {
                    started = await remoteExecUntil(startWaitCmd(probe), START_VERDICT, (START_WAIT_S + 15) * 1000);
                }
                else {
                    started = { stdout: launch.stdout || "", stderr: launch.stderr || "", code: launch.code };
                }
            }
            else {
                started = await remoteExecUntil(startCommand(strategy, home, probe) + "\n" + startWaitCmd(probe), START_VERDICT, (START_WAIT_S + 15) * 1000);
            }
            const after = parseStartVerdict(started.stdout);
            tunnelLog(`[bootstrap] the start command reported ${after || "nothing"} (exit ${started.code})` +
                (started.stderr ? `: ${String(started.stderr).trim().slice(0, 200)}` : ""));
            if (after !== "SERVING" && after !== "UNMEASURABLE") {
                let diag = "";
                try {
                    const d = await remoteExec(win
                        ? remoteShell.startDiagCmd(home)
                        : `tail -n 40 /tmp/clutch-server.log 2>/dev/null; ` +
                            `ls -la ${dir}/agent-supervisor ${dir}/agent-server 2>&1; ` +
                            `ps ax 2>/dev/null | grep -E '[a]gent[.-](supervisor|server)' | head -5`);
                    diag = (d.stdout || "").slice(0, 800);
                }
                catch (e) {
                    /* best effort */
                }
                tunnelLog("[bootstrap] remote supervisor did not come up; log:\n" + diag);
                return {
                    ok: false,
                    error: "the remote Clutch supervisor failed to start on port " + REMOTE_API_PORT +
                        (after
                            ? ` (the start command reported ${after})`
                            : ` (the start command reported nothing, exit ${started.code})`) +
                        (diag ? ` (remote log: ${diag.replace(/\n/g, " | ")})` : ""),
                };
            }
        }
        else {
            tunnelLog(`[bootstrap] server already running (${before.toLowerCase()})`);
        }
        return { installed: true, strategy };
    }
    // Every spelling the far side's server can take. The bracket guards keep pkill
    // from matching its own shell (and the calling exec's), and the list must cover
    // the pip/pylibs spelling too: `python3 -m agent.supervisor` matches NONE of
    // the bundle names. Missing it was the reconnect bug — the old supervisor kept
    // 8890, the replacement died with "cannot bind 127.0.0.1:8890 — port in use",
    // and since the port still answered, every later attempt skipped the install
    // and failed at the health gate: only restarting the remote box cleared it.
    const SERVER_PATTERNS = [
        "[a]gent-supervisor", // bundle: ~/.clutch-server/agent-supervisor
        "[a]gent-server", // bundle: ~/.clutch-server/agent-server
        "[a]gent\\.supervisor", // pylibs: python3 -m agent.supervisor
        "[a]gent\\.server", // pylibs: python3 -m agent.server (its session children)
    ];
    // Only the supervisor spellings: a restart/recovery replaces the control plane
    // and must leave every session child ('[a]gent-server' / '[a]gent\.server')
    // running, because the child is the only thing that owns the session and can
    // still answer whether a run is in flight.
    const SUPERVISOR_PATTERNS = [
        "[a]gent-supervisor", // bundle: ~/.clutch-server/agent-supervisor
        "[a]gent\\.supervisor", // pylibs: python3 -m agent.supervisor
    ];
    function stopPatternsCmd(patterns, signal = "", probe) {
        if (remoteShell.dialectOf(probe) === remoteShell.DIALECT_POWERSHELL) {
            return remoteShell.stopCmd(patterns, signal);
        }
        const flag = signal ? `${signal} ` : "";
        return patterns.map((p) => `pkill ${flag}-f '${p}' 2>/dev/null`).join("; ") + "; true";
    }
    function stopServerCmd(strategy, signal = "", probe) {
        void strategy;
        return stopPatternsCmd(SERVER_PATTERNS, signal, probe);
    }
    function stopSupervisorCmd(strategy, signal = "", probe) {
        void strategy;
        return stopPatternsCmd(SUPERVISOR_PATTERNS, signal, probe);
    }
    // The far side's server is up, and components are code IT runs on ITS machine —
    // so handing them over belongs here, right after the health probe says the host
    // is the one we think it is. Deliberately not awaited: connecting must not wait
    // on a 30 MB upload. There is no second implementation on that side to cover for
    // a component that has not landed — an absent component simply takes its tools
    // with it — so a failed pass is logged and the far side keeps the surface it has.
    // A dev run ships its own checkout, which is the one artifact this side has and
    // the far side cannot.
    //
    // The same pass runs the other way too: a component the far side holds while the
    // market no longer asks it for — retired, or moved to the client — is let go
    // there (ui/components.js `retireComponents`), one DELETE per name and one log
    // line each. It is the same promise as above and not a separate cleaner: the
    // name it hands over and the name it takes back are both the market's answer.
    //
    // `onPass` receives that answer, because the log is a file and a removal is
    // something a user has to be able to SEE: the plugin tab draws the names this
    // pass let go of (ui/js/components-panel.js). No second pass and no second
    // summary — the page reads the one pass and the one log line.
    function installComponents(base, opts = {}) {
        // `exec` and `secret` exist for the facilities step below: the same SSH wire
        // and the same secret the connect authenticated with (so sudo -S can be fed
        // without putting the password anywhere a process list would show it). A
        // caller with neither still gets the bytes pass; facilities are then the
        // machine's own business, as they always were.
        const exec = typeof opts.exec === "function" ? opts.exec : null;
        const secret = typeof opts.secret === "string" ? opts.secret : "";
        // The pass's answer goes to the log and nowhere else. It is a thing that
        // happened to ONE machine at ONE moment, and it used to travel to the plugin tab
        // as `state.componentsPass` — a second, older picture of what a place holds,
        // drawn under a list that had just been read. What a place holds is its own
        // inventory (ui/src/host/components-view.ts `list`); what the pass did is an
        // event, and ~/.clutch/tunnel.log is where events live.
        Promise.resolve()
            .then(() => components.ensureComponents(base, { progress: (m) => tunnelLog("[components] " + m) }))
            .then(async (r) => {
            tunnelLog(`[components] current=${r.current.length} installed=${r.installed.length} ` +
                `skipped=${r.skipped.length} deferred=${r.deferred.length} ` +
                `retired=${r.retired.map((x) => x.name).join(",") || 0} errors=${r.errors.length}`);
            // a removal is a DELETE and leaves no row behind, so the reasons are said
            // here or nowhere: "the market moved it" must not read as "it vanished"
            for (const x of r.retired) {
                tunnelLog(`[components] let go of ${x.name}${x.version ? " " + x.version : ""} (${x.reason})`);
            }
            for (const e of r.errors) {
                tunnelLog(`[components] could not let go of ${e.name || "a component"} (${e.reason})`);
            }
            if (exec && Array.isArray(r.requirements) && r.requirements.length) {
                // facilities is a POSIX step (`command -v curl`, apt/brew); Windows 10+
                // ships curl.exe, so there is nothing for it to install there
                if (remoteShell.dialectOf(state.lastProbe) !== remoteShell.DIALECT_POWERSHELL) {
                    await facilities.ensureFacilities(exec, r.requirements, { secret, log: tunnelLog });
                }
            }
        })
            .catch((e) => {
            tunnelLog("[components] pass failed: " + ((e && e.message) || e));
        });
    }
    function captureProbe(exec) {
        return remoteShell.probeRemote(exec, { posixCmd: PROBE_CMD, parse: parseProbe });
    }
    return {
        PROBE_CMD,
        PY_PROBE_CMD,
        PY_LOGIN_PROBE_CMD,
        TREE_PROBE_CMD,
        parseProbe,
        captureProbe,
        pyBin,
        pylibsTreeSound,
        pylibsInstallCmd,
        START_VERDICT,
        detachDaemon,
        startCommand,
        startWaitCmd,
        parseStartVerdict,
        stopServerCmd,
        stopServer,
        stopSupervisorCmd,
        stopSupervisor,
        remoteRunningCmd,
        remoteServingState,
        remoteRunsCmd,
        remoteRunsInFlight,
        chooseStrategy,
        noStrategyError,
        installServer,
        installComponents,
    };
}
// The old direct-require names resolve against the primary tunnel; `attach` is
// this module's own export (see tunnel-core's compatSurface).
module.exports = require("./tunnel-core").compatSurface("bootstrap", [
    "PROBE_CMD",
    "PY_PROBE_CMD",
    "PY_LOGIN_PROBE_CMD",
    "TREE_PROBE_CMD",
    "parseProbe",
    "captureProbe",
    "pyBin",
    "pylibsTreeSound",
    "pylibsInstallCmd",
    "START_VERDICT",
    "detachDaemon",
    "startCommand",
    "startWaitCmd",
    "parseStartVerdict",
    "stopServerCmd",
    "stopServer",
    "stopSupervisorCmd",
    "stopSupervisor",
    "remoteRunningCmd",
    "remoteServingState",
    "remoteRunsCmd",
    "remoteRunsInFlight",
    "chooseStrategy",
    "noStrategyError",
    "installServer",
    "installComponents",
], { attach });
