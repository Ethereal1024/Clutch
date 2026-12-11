"""Supervisor end-to-end check: spawns real agent.server session children and
exercises lifecycle + the cross-process lock semantics the architecture relies on.

Run: uv run python -m tests.supervisor_test

The lock test is the important one: two SESSION CHILDREN (separate processes,
each with its own _held cache) take the same .clc's kernel lock on this
machine's tmp dir —
the second open must get 409 via the kernel, exactly like the remote-supervisor
case. This is what the shared-process architecture could never provide.
"""

from __future__ import annotations

import json
import os
import re
import sys
import tempfile
import threading
import time
from io import StringIO
from pathlib import Path

from agent.procmgr.stdio import log
from agent.supervisor import Supervisor, _SafeStdStream, build_server
from tests.testsupport import check, http_get, http_post

ROOT = Path(__file__).resolve().parents[1]


def wait_until(pred, timeout_s: float = 10.0, what: str = "condition") -> bool:
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        if pred():
            return True
        time.sleep(0.05)
    check(False, f"timed out waiting for {what}")
    return False


def shutdown_post(base: str) -> tuple[int, str]:
    """POST /api/shutdown, tolerating a reply torn by self-teardown.

    Arming the exit flag can beat the HTTP response on the wire: the
    supervisor may already be gone when the answer would arrive, so the
    reply is best-effort — the exit event is the real verdict.
    """
    try:
        return http_post(f"{base}/api/shutdown")
    except OSError:
        return 0, ""


def start_supervisor(**kwargs) -> tuple[Supervisor, int, threading.Thread]:
    sup = Supervisor(
        agent_cmd=[sys.executable, "-m", "agent.server"],
        cwd=str(ROOT),
        reap_interval_s=0.2,
        **kwargs,
    )
    srv = build_server(0, sup)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    threading.Thread(target=sup.reap_loop, daemon=True).start()
    return sup, srv.server_address[1], t


def main() -> int:
    # ---- 1. lifecycle ----
    sup, port, _ = start_supervisor(stale_s=60, idle_timeout_s=60)
    base = f"http://127.0.0.1:{port}"

    st, body = http_get(f"{base}/api/health")
    check(st == 200 and '"ok"' in body, "supervisor health ok")
    # the answer names the build and the pid that owns this port: that is what lets
    # an upgraded app RETIRE a predecessor holding the fixed port instead of reusing
    # it forever, which is how an upgrade used to leave the old host code running
    # (agent/build.py, ui/server-bootstrap.js ensureSupervisor)
    health = json.loads(body)
    check(
        health.get("version") == (ROOT / "VERSION").read_text(encoding="utf-8").strip(),
        "health names the build this supervisor was cut from",
    )
    check(health.get("pid") == os.getpid(), "health names the pid that owns the port")

    st, body = http_post(f"{base}/api/session/start")
    check(st == 200, "session start accepted")
    d1 = json.loads(body)
    sid1, port1 = d1["session_id"], d1["port"]
    check(len(sid1) > 0 and isinstance(port1, int), "session returns id + port")
    # an unclaimed knob must add no flag at all: an empty value would be
    # rejected by the child argparse choices and kill the spawn
    args1 = sup.sessions[sid1].proc.args
    check(
        "--reasoning-effort" not in args1 and "--api-protocol" not in args1,
        "unclaimed LLM knobs add no CLI flag",
    )

    # the session child is a full agent server
    st, _ = http_get(f"http://127.0.0.1:{port1}/api/health")
    check(st == 200, "session child is healthy")

    st, body = http_post(f"{base}/api/session/start")
    d2 = json.loads(body)
    sid2, port2 = d2["session_id"], d2["port"]
    check(sid1 != sid2 and port1 != port2, "two sessions get distinct ports")

    # ---- 2. REAL cross-process lock: two session children, same .clc ----
    with tempfile.TemporaryDirectory() as sdir:
        proj_dir = Path(sdir) / "work"
        proj_dir.mkdir()
        s1 = f"http://127.0.0.1:{port1}"
        s2 = f"http://127.0.0.1:{port2}"

        st, body = http_post(f"{s1}/api/project/new", {"dir": str(proj_dir), "name": "demo"})
        check(st == 200, "child 1 creates project")
        clc = Path(json.loads(body)["project"])
        check(clc.exists(), ".clc file exists")

        st, _ = http_post(f"{s1}/api/project/open", {"path": str(clc)})
        check(st == 200, "child 1 opens project (an idle open takes no lock)")

        st, _ = http_post(f"{s2}/api/project/open", {"path": str(clc)})
        check(st == 200, "child 2 opens the same idle .clc: only a RUN is exclusive")

        # the claim is the run: child 1 starting a turn locks the file against
        # every other window, and child 2's ask is the 409 that says so
        st, _ = http_post(f"{s1}/api/run/state", {"busy": True, "project": str(clc)})
        check(st == 200, "child 1 starts a run (the kernel write claim)")
        st, body = http_post(f"{s2}/api/run/state", {"busy": True, "project": str(clc)})
        check(st == 409, "child 2 cannot start a run on the same project")
        owner = json.loads(body)
        check(owner.get("code") == "run_active", "409 says run_active")
        check(int((owner.get("owner") or {}).get("pid") or 0) > 0, "and names the process that runs it")

        # different projects never conflict
        st, body = http_post(f"{s2}/api/project/new", {"dir": str(proj_dir), "name": "other"})
        clc2 = Path(json.loads(body)["project"])
        st, _ = http_post(f"{s2}/api/project/open", {"path": str(clc2)})
        check(st == 200, "child 2 opens a different project freely")

        # child 1 ending its turn hands the claim back at once -> child 2 runs
        st, _ = http_post(f"{s1}/api/run/state", {"busy": False, "project": str(clc)})
        check(st == 200, "child 1 ends its turn")
        st, _ = http_post(f"{s2}/api/project/open", {"path": str(clc)})
        check(st == 200, "child 2 switches back to the .clc nobody runs now")
        st, _ = http_post(f"{s2}/api/run/state", {"busy": True, "project": str(clc)})
        check(st == 200, "child 2 runs the .clc it was shut out of (no TTL, no reclaim)")

        st, _ = http_post(f"{base}/api/session/stop", {"session_id": sid1})
        check(st == 200, "session 1 stopped with nothing in flight")

        # heartbeat unknown session -> 404
        st, _ = http_post(f"{base}/api/session/heartbeat", {"session_id": "nope"})
        check(st == 404, "heartbeat for unknown session rejected")

        st, _ = http_post(f"{base}/api/session/stop", {"session_id": sid2})
        check(st == 200, "session 2 stopped")

    sup.shutdown_all()

    # ---- 3. stale-session reaping (crashed window: heartbeat stops) ----
    sup2, port2b, _ = start_supervisor(stale_s=0.6, idle_timeout_s=60)
    base2 = f"http://127.0.0.1:{port2b}"
    st, body = http_post(f"{base2}/api/session/start")
    sid3 = json.loads(body)["session_id"]
    check(sid3 in sup2.sessions, "session registered")
    # no heartbeats: the reaper must kill it
    ok = wait_until(lambda: sid3 not in sup2.sessions, 10.0, "stale session reaped")
    check(ok, "stale session reaped without heartbeat")
    sup2.shutdown_all()

    # ---- 4. heartbeat keeps a session alive ----
    sup3, port3, _ = start_supervisor(stale_s=0.6, idle_timeout_s=60)
    base3 = f"http://127.0.0.1:{port3}"
    st, body = http_post(f"{base3}/api/session/start")
    sid4 = json.loads(body)["session_id"]
    for _ in range(8):
        st, _ = http_post(f"{base3}/api/session/heartbeat", {"session_id": sid4})
        check(st == 200, "heartbeat accepted")
        time.sleep(0.25)
    check(sid4 in sup3.sessions, "heartbeated session survives past stale window")
    sup3.shutdown_all()

    # ---- 5. idle self-exit (last window closed) ----
    sup4, port4, _ = start_supervisor(stale_s=60, idle_timeout_s=0.8)
    base4 = f"http://127.0.0.1:{port4}"
    st, body = http_post(f"{base4}/api/session/start")
    sid5 = json.loads(body)["session_id"]
    st, _ = http_post(f"{base4}/api/session/stop", {"session_id": sid5})
    ok = wait_until(lambda: sup4.exit_event.is_set(), 10.0, "supervisor idle-exit")
    check(ok, "supervisor self-exits after last session stops")
    sup4.shutdown_all()

    # ---- 5b. use counts, and only use ----
    #
    # The field's phone: a supervisor the client had just started answered
    # /api/health every half second for twenty seconds, and then — 26 s after it
    # was started and 15 s before its session was claimed — it was gone, and the
    # health gate could only say "nothing is listening on the far side's
    # 127.0.0.1:8890". The reaper's question had been "does a child exist", so the
    # client's own bootstrap was spent as idleness against it, and the idle budget
    # became a deadline the connect had to beat. Anything a client actually DOES
    # now touches the clock (supervise.touch), so the budget only runs while
    # nobody is speaking.
    #
    # …and the exception is the liveness probe itself: "are you alive?" may not be
    # the thing that keeps the answer yes, or one monitor's poll would hold an
    # unused server up for as long as it polls (tests/server-bootstrap.test.js
    # waits for the idle exit by polling exactly that, and it is right to).
    sup4b, port4b, _ = start_supervisor(stale_s=60, idle_timeout_s=0.6)
    base4b = f"http://127.0.0.1:{port4b}"
    asked = 0
    asking_until = time.time() + 2.0
    while time.time() < asking_until:
        st, _ = http_get(f"{base4b}/api/components")
        check(st == 200, "a client's request for the host code is answered")
        asked += 1
        time.sleep(0.2)  # well inside the 0.6 s budget the reaper reads
    check(asked >= 8, f"{asked} real requests over 2 s, each inside the 0.6 s budget")
    check(
        not sup4b.exit_event.is_set(),
        "a supervisor with no children that is being USED never reaps itself (the field's 26 s)",
    )
    ok = wait_until(lambda: sup4b.exit_event.is_set(), 10.0, "idle-exit once nobody asks")
    check(ok, "…and it still exits once the requests stop: the reaper counts use, it does not stop reaping")
    sup4b.shutdown_all()

    sup4c, port4c, _ = start_supervisor(stale_s=60, idle_timeout_s=0.6)
    base4c = f"http://127.0.0.1:{port4c}"
    probing_until = time.time() + 1.6
    probes = 0
    while time.time() < probing_until:
        st, _ = http_get(f"{base4c}/api/health")
        check(st == 200, "the liveness probe is answered")
        probes += 1
        time.sleep(0.2)
    check(probes >= 6, f"{probes} probes over 1.6 s")
    check(
        sup4c.exit_event.is_set(),
        "but a liveness probe alone does not keep an unused supervisor alive: asking is not using",
    )
    sup4c.shutdown_all()

    # ---- 6. no parent watchdog: a session child ignores CLUTCH_SUPERVISOR_PID ----
    import subprocess as _sp

    wd_env = dict(os.environ)
    wd_env["CLUTCH_SUPERVISOR_PID"] = "999999"  # would have killed the old watchdog
    wd = _sp.Popen(
        [sys.executable, "-m", "agent.server", "--port", "0"],
        cwd=str(ROOT),
        env=wd_env,
        stdout=_sp.DEVNULL,
        stderr=_sp.DEVNULL,
    )
    time.sleep(7)  # the old watchdog fired at ~5s; surviving past this proves it is gone
    check(wd.poll() is None, "session child survives a bogus CLUTCH_SUPERVISOR_PID (no watchdog)")
    wd.terminate()
    wd.wait(timeout=10)

    # ---- 7. a session is spawned with nothing but its port ----
    # The claimed base_url/model/knobs used to be forwarded so that a remote child
    # could dial the client's LLM proxy. The model call now happens in the CLAIMING
    # CLIENT's own process (ui/llm-client), so a session has no endpoint or model
    # of its own to be told. The fields are still ACCEPTED — an older client keeps
    # sending them — and simply ignored.
    sup5, port5, _ = start_supervisor(stale_s=60, idle_timeout_s=60)
    base5 = f"http://127.0.0.1:{port5}"
    st, body = http_post(
        f"{base5}/api/session/start",
        {
            "base_url": "http://127.0.0.1:8892/v1",
            "model": "deepseek-v4-flash",
            "reasoning_effort": "max",
            "api_protocol": "responses",
        },
    )
    check(st == 200, "session start accepts a stray endpoint and model")
    d5 = json.loads(body)
    argv5 = [str(a) for a in sup5.sessions[d5["session_id"]].proc.args]
    check(
        "--base-url" not in argv5 and "--model" not in argv5,
        "no --base-url/--model reaches the session child: the endpoint is the client's",
    )
    check(
        "--reasoning-effort" not in argv5 and "--api-protocol" not in argv5,
        "no LLM knob reaches the session child either (a claim cannot move them)",
    )
    # ...and its own NAME: the two facts the child cannot discover for itself.
    # Its port is assigned by the OS (so it cannot be passed in a URL) and its
    # name is minted by the supervisor before the command line (so a lock record
    # it writes can say WHICH session holds the file, not just which process).
    check(
        argv5[-4:]
        == ["--port", "0", "--session-id", str(d5["session_id"])],
        "the session child is spawned with nothing but its port and its own name",
    )
    sup5.shutdown_all()

    # ---- 8. agent command resolution: dev vs PyInstaller (sys.frozen) ----
    import unittest.mock as _m

    from agent.supervisor import _agent_cmd_default

    with _m.patch.object(sys, "frozen", True, create=True):
        cmd_frozen = _agent_cmd_default()
    check(
        len(cmd_frozen) == 1 and cmd_frozen[0].endswith("agent-server.exe" if os.name == "nt" else "agent-server"),
        "frozen build spawns the sibling agent-server binary",
    )
    with _m.patch.object(sys, "frozen", False, create=True):
        cmd_dev = _agent_cmd_default()
    check(
        "-m" in cmd_dev and "agent.server" in cmd_dev,
        "dev build spawns python -m agent.server",
    )

    # ---- 9. dead-parent resilience (orphaned supervisor: stdout is a dead stream) ----
    # prints on the dead stream must not kill the handler / reaper
    import os as _os

    # the line itself must say WHEN it was written: one log file outlives many
    # sessions (the remote supervisor appends to /tmp/clutch-server.log), so a
    # line with no clock cannot be placed against the client's own timeline —
    # which is the only reason the file is kept at all
    _buf = StringIO()
    _stamp_out, sys.stdout = sys.stdout, _buf
    try:
        log("a line the file keeps")
    finally:
        sys.stdout = _stamp_out
    _line = _buf.getvalue().rstrip("\n")
    check(
        re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z a line the file keeps", _line)
        is not None,
        f"a log line carries its wall clock in UTC ISO ({_line!r})",
    )

    # a pipe whose read end is already closed: writing raises (BrokenPipeError
    # on POSIX, OSError [Errno 22] on Windows). Portable where the old
    # `fdopen(socket.fileno())` was not — a Windows socket handle is not a CRT
    # fd, so fdopen there fails with [WinError 6] before the test even starts.
    _r, _w = _os.pipe()
    _os.close(_r)  # peer gone
    dead_out = _os.fdopen(_w, "w")  # text stream over the dead pipe
    _orig_out, _orig_err = sys.stdout, sys.stderr
    try:
        sys.stdout = _SafeStdStream(dead_out)
        sys.stderr = _SafeStdStream(dead_out)
        sup6, port6, _ = start_supervisor(stale_s=60, idle_timeout_s=60)
        st, body = http_post(f"http://127.0.0.1:{port6}/api/session/start")
        check(st == 200, "session/start still responds when stdout is a dead socket")
        sid6 = json.loads(body)["session_id"]
        st, _ = http_post(f"http://127.0.0.1:{port6}/api/session/stop", {"session_id": sid6})
        check(st == 200, "session/stop still responds")
        sup6.shutdown_all()
    finally:
        sys.stdout, sys.stderr = _orig_out, _orig_err
        try:
            dead_out.close()  # flush may hit the dead socket
        except (OSError, ValueError, TypeError):
            pass

    # ---- 10. /api/shutdown (normal app close: exit when empty, never in-use) ----
    sup7, port7, _ = start_supervisor(stale_s=60, idle_timeout_s=30)
    base7 = f"http://127.0.0.1:{port7}"
    st, body = shutdown_post(base7)
    check(st in (200, 0), "shutdown accepted (reply may be torn by self-teardown)")
    time.sleep(2)
    check(sup7.exit_event.is_set(), "shutdown with no sessions exits promptly (no idle grace)")
    sup7.shutdown_all()

    sup8, port8, _ = start_supervisor(stale_s=60, idle_timeout_s=30)
    base8 = f"http://127.0.0.1:{port8}"
    st, body = http_post(f"{base8}/api/session/start")
    sid8 = json.loads(body)["session_id"]
    st, _ = http_post(f"{base8}/api/shutdown")
    check(st == 200, "shutdown accepted while a session is live")
    time.sleep(2)
    check(not sup8.exit_event.is_set(), "shutdown does NOT kill an in-use supervisor")
    # a shutdown POST with sessions live is IGNORED (never armed): otherwise one
    # instance's exit would kill the supervisor the moment ANOTHER window's
    # re-claim transiently hit n==0
    st, _ = http_post(f"{base8}/api/session/stop", {"session_id": sid8})
    check(st == 200, "session stopped")
    time.sleep(3)
    check(not sup8.exit_event.is_set(), "ignored in-use shutdown leaves no sticky flag")
    # the real last-window path: shutdown POST at n==0 arms and exits promptly
    st, _ = shutdown_post(base8)
    check(st in (200, 0), "shutdown accepted at n==0 (reply may be torn by self-teardown)")
    ok = wait_until(lambda: sup8.exit_event.is_set(), 6.0, "exit after last session (shutdown flag)")
    check(ok, "shutdown supervisor exits as soon as its sessions are gone")
    sup8.shutdown_all()

    # ---- 11. stop when the graceful signal is UNDELIVERABLE (W2) ----
    # A packaged supervisor is spawned by Electron with windowsHide: it has NO
    # console, so CTRL_BREAK_EVENT cannot be delivered and os.kill raises
    # OSError (WinError 6) instead. That must not escape _kill: /api/session/stop
    # has already unregistered the session by then, so an exception answers
    # nothing AND leaks the child (an orphan keeps the port). _kill_hard must
    # still reap it.
    import agent.procmgr.kill as _pkill

    class _NoConsole:
        """A live Popen whose graceful stop is unavailable (rest delegates)."""

        def __init__(self, proc) -> None:
            self._p = proc
            self.pid = proc.pid

        def poll(self):
            return self._p.poll()

        def wait(self, timeout=None):
            return self._p.wait(timeout)

        def kill(self):
            return self._p.kill()

        def send_signal(self, sig):
            if os.name == "nt":
                raise OSError(6, "The handle is invalid")  # WinError 6: no console
            return self._p.send_signal(sig)

    grace = _sp.Popen(
        [sys.executable, "-c", "import time; time.sleep(60)"],
        stdout=_sp.DEVNULL,
        stderr=_sp.DEVNULL,
        creationflags=getattr(_sp, "CREATE_NEW_PROCESS_GROUP", 0),
        start_new_session=(os.name != "nt"),  # POSIX: own group, so killpg hits only it
    )
    with _m.patch.object(_pkill, "KILL_GRACE_S", 0.5):
        t0 = time.time()
        Supervisor._kill(_NoConsole(grace))  # the old code raised here
        took = time.time() - t0
    check(grace.poll() is not None, "an undeliverable graceful signal still reaps the child")
    check(took < 5.0, "kill returns promptly (no unbounded wait on a dead signal)")
    grace.kill()

    # ---- 12. the WHOLE tree goes down, not just the direct child (W2) ----
    # A session child runs commands through a shell; stopping only the direct
    # child leaves that shell — and whatever it started — behind as an orphan
    # holding the port. The grandchild's heartbeat is the witness: it must stop
    # beating the moment the session child is stopped.
    with tempfile.TemporaryDirectory() as tdir:
        hb = Path(tdir) / "beat.txt"
        hb_py = Path(tdir) / "beat.py"
        with open(hb_py, "w", encoding="utf-8", newline="\n") as f:
            f.write("import os, sys, time\n"
                "p = sys.argv[1]\n"
                "for _ in range(300):  # never outlives the test, even if leaked\n"
                "    open(p, 'w').write(str(os.getpid()))\n"
                "    time.sleep(0.1)\n")
        parent_py = Path(tdir) / "parent.py"
        with open(parent_py, "w", encoding="utf-8", newline="\n") as f:
            f.write("import subprocess, sys, time\n"
                "subprocess.Popen([sys.executable, sys.argv[1], sys.argv[2]])\n"
                "time.sleep(60)\n")
        tree = _sp.Popen(
            [sys.executable, str(parent_py), str(hb_py), str(hb)],
            stdout=_sp.DEVNULL,
            stderr=_sp.DEVNULL,
            creationflags=getattr(_sp, "CREATE_NEW_PROCESS_GROUP", 0),
            start_new_session=(os.name != "nt"),
        )
        check(wait_until(hb.exists, 10.0, "grandchild heartbeat"), "the shell's child is running")
        check(tree.poll() is None, "the session child is running")
        Supervisor._kill(tree)
        check(tree.poll() is not None, "direct session child reaped")
        time.sleep(0.8)  # let the last in-flight heartbeat land
        first = hb.stat().st_mtime_ns
        time.sleep(1.2)
        check(hb.stat().st_mtime_ns == first, "the shell's child went down with the tree (no orphan)")
        # safety net: if a failure above leaked the witness, stop it directly
        try:
            leaked = int(hb.read_text().strip() or "0")
            beat = hb.stat().st_mtime_ns
            time.sleep(0.4)
            if leaked and hb.stat().st_mtime_ns != beat:
                if os.name == "nt":
                    _sp.run(["taskkill", "/F", "/PID", str(leaked)], capture_output=True)
                else:
                    os.kill(leaked, 9)
        except (OSError, ValueError):
            pass

    # ---- 13. a supervisor that DIES must not orphan the session (Windows Job) ----
    # The reaper only runs while the supervisor lives; a supervisor killed
    # without walking its children (crash, TerminateProcess, Electron's tree
    # going down first) used to leave the session child alive forever — an
    # invisible zombie still holding its .clc write lock, so reopening the
    # project landed read-only with no visible other window. The kill-on-close
    # Job hands that to the kernel: the OS closes a dying process's handles,
    # and the Job's last handle closing terminates every member. The witness
    # here is a grandchild holding a real LISTENING port (the stand-in for the
    # .clc lock): launcher + grandchild must BOTH die when the Job handle does.
    if os.name == "nt":
        import ctypes
        import socket as _socket

        with tempfile.TemporaryDirectory() as tdir:
            grandchild_py = Path(tdir) / "server.py"
            with open(grandchild_py, "w", encoding="utf-8", newline="\n") as f:
                f.write("import socket, sys, time\n"
                    "s = socket.socket()\n"
                    "s.bind(('127.0.0.1', 0))\n"
                    "s.listen(1)\n"
                    "print(f'[clutch-server] http://127.0.0.1:{s.getsockname()[1]}', flush=True)\n"
                    "time.sleep(60)\n")
            launcher_py = Path(tdir) / "launcher.py"
            with open(launcher_py, "w", encoding="utf-8", newline="\n") as f:
                f.write("import subprocess, sys, time\n"
                    "from pathlib import Path\n"
                    "# the supervisor appends its own CLI (e.g. '--port 0') AFTER the\n"
                    "# command; forward it untouched, like the real agent launcher does\n"
                    "sib = Path(sys.argv[0]).resolve().parent / 'server.py'\n"
                    "subprocess.Popen([sys.executable, str(sib), *sys.argv[1:]])  # stdout inherited\n"
                    "time.sleep(60)\n")
            sup9 = Supervisor(
                agent_cmd=[sys.executable, str(launcher_py)],
                cwd=str(ROOT),
                stale_s=60,
                idle_timeout_s=60,
            )
            sess9 = sup9.start_session()
            check(sess9 is not None, "job: session started")
            check(sess9.job is not None, "session child assigned to a kill-on-close Job")
            check(sess9.port and sess9.port > 0, "job: grandchild banner parsed through the launcher")

            # Job membership must already cover the GRANDCHILD (the venv/onefile
            # launcher spawns its real interpreter as a child; a Job missing it
            # is exactly the leak this guards against)
            class _PidList(ctypes.Structure):
                # JOBOBJECT_BASIC_PROCESS_ID_LIST with headroom for 64 pids.
                # (Class 1 / accounting is NOT portable for this: its struct
                # must match the build's exact size — 40 classic, 48 on newer
                # Win11 — anything else fails with ERROR_BAD_LENGTH.)
                _fields_ = [
                    ("NumberOfAssignedProcesses", ctypes.c_uint32),
                    ("NumberOfProcessIdsInList", ctypes.c_uint32),
                    ("ProcessIdList", ctypes.c_size_t * 64),
                ]

            pids = _PidList()
            k32 = ctypes.windll.kernel32
            k32.QueryInformationJobObject.argtypes = [
                ctypes.c_void_p,
                ctypes.c_int,
                ctypes.POINTER(_PidList),
                ctypes.c_uint32,
                ctypes.POINTER(ctypes.c_uint32),
            ]
            rl = ctypes.c_uint32(0)
            ok = k32.QueryInformationJobObject(
                sess9.job, 3, ctypes.byref(pids), ctypes.sizeof(pids), ctypes.byref(rl)
            )  # 3 = JobObjectBasicProcessIdList
            listed = {pids.ProcessIdList[i] for i in range(pids.NumberOfProcessIdsInList)}
            check(
                bool(ok) and len(listed) >= 2 and sess9.proc.pid in listed,
                "the launcher's child is inside the Job",
            )

            def _port_open() -> bool:
                s = _socket.socket()
                s.settimeout(0.5)
                try:
                    s.connect(("127.0.0.1", sess9.port))
                    return True
                except OSError:
                    return False
                finally:
                    s.close()

            check(_port_open(), "the grandchild's port is serving before the supervisor dies")
            # simulate the supervisor DYING with no cleanup: the OS closes every
            # handle it owns — the Job's (last) handle among them
            k32.CloseHandle(ctypes.c_void_p(sess9.job))
            sess9.job = None  # a double close could hit a recycled handle
            check(
                wait_until(lambda: sess9.proc.poll() is not None, 10.0, "launcher death"),
                "the launcher died with the Job",
            )
            check(
                wait_until(lambda: not _port_open(), 10.0, "grandchild port close"),
                "the grandchild went down with the Job (no orphan holding resources)",
            )

    # ---- 14. no Job, no session (fail-fast, never a silent orphan) ----
    # The old policy quietly RAN sessions whose kill guarantee was missing —
    # an orphan-in-waiting indistinguishable from a healthy one until the day
    # the .clc stuck read-only. The contract is now absolute: a session is
    # either guaranteed killable (Job) or is never started. job_assign is
    # stubbed to None to force the refusal path; the child below prints no
    # banner, which also proves start_session returns BEFORE _wait_port.
    if os.name == "nt":
        import agent.procmgr.kill as _svmod

        with tempfile.TemporaryDirectory() as tdir:
            hb = Path(tdir) / "hb"
            child_src = (
                "import time\n"
                f"end = time.time() + 120\n"
                "while time.time() < end:\n"
                f"    open({str(hb)!r}, 'a').write('x')\n"
                "    time.sleep(0.2)\n"
            )
            sup14 = Supervisor(
                agent_cmd=[sys.executable, "-c", child_src],
                cwd=str(ROOT),
                stale_s=60,
                idle_timeout_s=60,
            )
            orig_assign = _svmod.job_assign
            _svmod.job_assign = lambda pid: None  # simulate an unavailable Job
            try:
                sess14 = sup14.start_session()
            finally:
                _svmod.job_assign = orig_assign
            check(sess14 is None, "a session with no kill guarantee is REFUSED, not run")
            check(not sup14.sessions, "the refused session registered nothing")
            time.sleep(1.0)  # let the refusal's explicit kill land
            beat1 = hb.stat().st_mtime_ns if hb.exists() else 0
            time.sleep(0.8)
            beat2 = hb.stat().st_mtime_ns if hb.exists() else 0
            check(beat1 == beat2, "the refused session's child was killed (no orphan-in-waiting)")

    # ---- 15. a run in flight outvotes a silent window (phone in the background) ----
    # The heartbeat contract is with the WINDOW, and a window goes silent
    # without dying: an Android app in the background is frozen, its timers
    # included, so no beat can be sent while the run it started is still going.
    # The reaper used to kill exactly that run mid-flight (the phone saw
    # running flip to idle, the .clc tail had no final). Silence is now a
    # QUESTION — the reaper asks the child (GET /api/health -> in_flight), and
    # a run in flight is the child's own liveness evidence. Real child, real
    # lease: the claim is the one fact only a live host can keep saying.
    sup15, port15, _ = start_supervisor(stale_s=0.6, idle_timeout_s=60)
    base15 = f"http://127.0.0.1:{port15}"
    st, body = http_post(f"{base15}/api/session/start")
    check(st == 200, "session for the in-flight case started")
    d15 = json.loads(body)
    sid15, sport15 = d15["session_id"], d15["port"]
    s15 = f"http://127.0.0.1:{sport15}"

    with tempfile.TemporaryDirectory() as tdir15:
        st, body = http_post(f"{s15}/api/project/new", {"dir": tdir15, "name": "inflight"})
        check(st == 200, "the in-flight session owns a project")
        clc15 = json.loads(body)["project"]
        # beat while setting up (a window does exactly this)...
        st, _ = http_post(f"{base15}/api/session/heartbeat", {"session_id": sid15})
        check(st == 200, "heartbeat accepted before the run")
        # ...then go silent for good: the frozen-phone case
        st, body = http_post(f"{s15}/api/run/state", {"busy": True, "project": clc15})
        check(st == 200 and json.loads(body).get("busy") is True, "the run's host claims the slot")
        st, body = http_get(f"{s15}/api/health")
        check(
            st == 200 and json.loads(body).get("in_flight") is True,
            "the child reports its run in flight (GET /api/health -> in_flight)",
        )

        # three stale windows with no beat at all: the child's answer is the
        # only thing between this session and a reap
        time.sleep(3.0)
        check(sid15 in sup15.sessions, "a silent window's session survives because a run is in flight")
        check(
            sid15 in sup15.sessions and sup15.sessions[sid15].proc.poll() is None,
            "the run's child is the same live process (never reaped, never restarted)",
        )
        st, body = http_get(f"{s15}/api/health")
        check(
            st == 200 and json.loads(body).get("in_flight") is True,
            "the run is still in flight (the reap deferred, it did not disappear)",
        )

    # the rule DEFERS, it does not disable: the very same supervisor still
    # reaps an idle session whose window went silent
    st, body = http_post(f"{base15}/api/session/stop", {"session_id": sid15})
    check(
        st == 200 and json.loads(body).get("status") == "detached",
        "the in-flight session is RELEASED, not ended (POST /api/session/stop -> detached)",
    )
    st, body = http_post(f"{base15}/api/session/start")
    sid15b = json.loads(body)["session_id"]
    ok = wait_until(lambda: sid15b not in sup15.sessions, 10.0, "idle session reaped")
    check(ok, "an idle session with the same silent window is still reaped")
    sup15.shutdown_all()

    # ---- 16. a release names what became of the child: stopped / detached / unknown ----
    # A window leaving its session is not the user's Stop — it happens on a
    # re-claim, a tunnel end, a window close — and none of those asked to end
    # the work. So the verdict is the CHILD's own state: "stopped" only where
    # the child PROVED itself idle (the eager cleanup a release is for),
    # "detached" where a run may be live (left running for the reaper — a
    # SIGTERM here writes "the host released this session while the run was in
    # flight" into work nobody abandoned), "unknown" where there never was a
    # session to release. On the wire the answer keeps the old shape and gains
    # the middle value: {"status": "ok" | "detached" | "unknown"}.
    sup16, port16, _ = start_supervisor(stale_s=60, idle_timeout_s=60)
    base16 = f"http://127.0.0.1:{port16}"
    try:
        # an idle child answers the release with eager cleanup
        st, body = http_post(f"{base16}/api/session/start")
        sid16a = json.loads(body)["session_id"]
        st, body = http_post(f"{base16}/api/session/stop", {"session_id": sid16a})
        check(
            st == 200 and json.loads(body).get("status") == "ok",
            "an idle child is stopped as eager cleanup (POST /api/session/stop -> ok)",
        )
        check(sid16a not in sup16.sessions, "the stopped child is gone: no record left behind")

        # a run in flight is never what a release ends
        st, body = http_post(f"{base16}/api/session/start")
        d16 = json.loads(body)
        sid16b, s16 = d16["session_id"], f"http://127.0.0.1:{d16['port']}"
        with tempfile.TemporaryDirectory() as tdir16:
            st, body = http_post(f"{s16}/api/project/new", {"dir": tdir16, "name": "detached"})
            check(st == 200, "the detached case owns a project")
            clc16 = json.loads(body)["project"]
            st, body = http_post(f"{s16}/api/run/state", {"busy": True, "project": clc16})
            check(st == 200 and json.loads(body).get("busy") is True, "the run's host claims the slot")
            st, body = http_get(f"{s16}/api/health")
            check(
                st == 200 and json.loads(body).get("in_flight") is True,
                "the child reports its run in flight (GET /api/health -> in_flight)",
            )
            st, body = http_post(f"{base16}/api/session/stop", {"session_id": sid16b})
            check(
                st == 200 and json.loads(body).get("status") == "detached",
                "a run in flight OUTLIVES the release (POST /api/session/stop -> detached)",
            )
            check(
                sid16b in sup16.sessions and sup16.sessions[sid16b].proc.poll() is None,
                "the detached child is left RUNNING for the reaper — never SIGTERMed mid-run",
            )

        # a name that is no session is an answer, not a crash
        st, body = http_post(f"{base16}/api/session/stop", {"session_id": "nope"})
        check(
            st == 404 and json.loads(body).get("status") == "unknown",
            "releasing a session that is not there answers 'unknown' (POST /api/session/stop -> 404)",
        )
    finally:
        sup16.shutdown_all()

    # ---- 16b. a RELEASED session's run does not hold its child forever ----
    # The verdict above leaves a live run running, and that is the point. What it
    # must not leave behind is a child nobody owns, holding the project's kernel
    # lock for the rest of the host's life with no window able to see or stop it:
    # "a run is in flight" is evidence for a session whose window can still come
    # back for it, and a RELEASED claim has no such window. So the release marks
    # the record and the plain heartbeat window applies from then on — the same
    # 300s a backgrounded phone gets (see STALE_S), not a try limit on the client's
    # reconnect ladder: that is why only a release sets it, and why the control
    # case below must still hold an unreleased run past three stale windows.
    sup16b, port16b, _ = start_supervisor(stale_s=1.0, idle_timeout_s=60)
    base16b = f"http://127.0.0.1:{port16b}"

    def live_run_session(tdir, name) -> str:
        """A session on sup16b whose host claimed the slot: the shape a release
        leaves behind."""
        st, body = http_post(f"{base16b}/api/session/start")
        d = json.loads(body)
        sid, child = d["session_id"], f"http://127.0.0.1:{d['port']}"
        st, body = http_post(f"{child}/api/project/new", {"dir": tdir, "name": name})
        clc = json.loads(body)["project"]
        st, body = http_post(f"{child}/api/run/state", {"busy": True, "project": clc})
        check(st == 200 and json.loads(body).get("busy") is True, f"a run is in flight for {name}")
        return sid

    try:
        with tempfile.TemporaryDirectory() as released_dir:
            sid16b = live_run_session(released_dir, "released")
            check(
                sup16b.sessions[sid16b].detached is False,
                "a session its window still holds is not marked released",
            )
            st, body = http_post(f"{base16b}/api/session/stop", {"session_id": sid16b})
            check(
                st == 200 and json.loads(body).get("status") == "detached",
                "releasing it with a run in flight still says detached",
            )
            check(
                sup16b.sessions[sid16b].detached is True,
                "and the record is MARKED: no window owns this child any more",
            )
            check(
                wait_until(lambda: sid16b not in sup16b.sessions, 15.0, "released session reaped"),
                "a released session is reaped after its stale window even with a run in flight",
            )

        with tempfile.TemporaryDirectory() as held_dir:
            sid16c = live_run_session(held_dir, "held")
            time.sleep(3.0)  # three stale windows, with nobody beating
            check(
                sid16c in sup16b.sessions and sup16b.sessions[sid16c].detached is False,
                "an UNRELEASED session with a run in flight is still never reaped: the in-flight exemption is intact",
            )
            check(
                sup16b.sessions[sid16c].proc.poll() is None,
                "and that child is still alive: the release mark is the only thing that bounds it",
            )
    finally:
        sup16b.shutdown_all()

    # ---- 17. the beat is pure liveness: it answers, and it moves nothing ----
    # The beat's contract now that the LLM loop has left the agent: it says
    # whether the session is still alive and says nothing else. Two things are
    # pinned here. The answer is exactly {"status": "ok"}, because a window
    # parses it and any extra field is a promise no code keeps. And the beat has
    # no power over the session's endpoint: a base_url or model riding on it is
    # ignored, so a client whose proxy moved cannot re-point a child that no
    # longer assembles a request at all — the endpoint belongs to the config the
    # session was born with, not to whoever beats last.
    sup17, port17, _ = start_supervisor(stale_s=60, idle_timeout_s=60)
    base17 = f"http://127.0.0.1:{port17}"
    try:
        st, body = http_post(
            f"{base17}/api/session/start",
            {"base_url": "http://127.0.0.1:9/v1", "model": "born-model"},
        )
        d17 = json.loads(body)
        check(
            st == 200 and bool(d17.get("session_id")),
            "a session starts even when its caller names an endpoint (the endpoint is the client's)",
        )
        sid17, child17 = d17["session_id"], f"http://127.0.0.1:{d17['port']}"
        st, body = http_get(f"{child17}/api/settings")
        born17 = json.loads(body)
        check(
            st == 200
            and born17.get("base_url") != "http://127.0.0.1:9/v1"
            and born17.get("model") != "born-model",
            "the child did not take the endpoint or model its caller named",
        )

        for beat17 in (
            {"session_id": sid17, "base_url": "http://127.0.0.1:8/v1", "model": "live-model"},
            {"session_id": sid17, "base_url": "  "},
            {"session_id": sid17, "base_url": "ftp://nope/v1"},
            {"session_id": sid17, "model": "live-model"},
            {"session_id": sid17},
        ):
            st, body = http_post(f"{base17}/api/session/heartbeat", beat17)
            check(
                st == 200 and json.loads(body) == {"status": "ok"},
                "a beat answers exactly {'status': 'ok'} and carries nothing else: "
                f"{sorted(beat17)}",
            )
        st, body = http_get(f"{child17}/api/settings")
        check(
            json.loads(body) == born17,
            "no beat moved the session's endpoint or model: the settings the child was "
            "born with are intact",
        )
        st, body = http_post(f"{base17}/api/session/heartbeat", {"session_id": "no-such-session"})
        check(
            st == 404 and json.loads(body) == {"status": "unknown"},
            "an unknown session is still answered 'unknown', with a 404",
        )
    finally:
        sup17.shutdown_all()

    # ---- 18. the lock names its WINDOW, and a proven orphan can be reclaimed ----
    # The accident this replaces: a session outlived the window that claimed it
    # and kept the .clc locked with no window able to open it. Nothing here is a
    # timer: the record says which OS process claimed the session, and the
    # kernel says whether that process still exists.
    import subprocess as sp

    from agent.core import procstat
    from agent.core import project_lock as pl

    locktmp = tempfile.mkdtemp(prefix="clutch-lockdir-")
    old_lockdir = os.environ.get("CLUTCH_LOCK_DIR")
    os.environ["CLUTCH_LOCK_DIR"] = locktmp  # every child inherits it
    claimant = sp.Popen(
        [sys.executable, "-m", "tests.lock_reconcile_test", "--claimant"],
        cwd=str(ROOT),
        stdout=sp.PIPE,
        stderr=sp.DEVNULL,
        text=True,
    )
    claim_start = None
    sup18, port18, _ = start_supervisor(stale_s=60, idle_timeout_s=60)
    base18 = f"http://127.0.0.1:{port18}"
    try:
        check(claimant.stdout.readline().strip() == "claimant", "the claiming window is up")
        claim_start = procstat.identity(claimant.pid)["starttime"]

        st, body = http_post(f"{base18}/api/session/start", {"claim_pid": claimant.pid})
        check(st == 200, "a session claims the window that asked for it")
        sid18, port_child18 = json.loads(body)["session_id"], json.loads(body)["port"]
        args18 = sup18.sessions[sid18].proc.args
        check(
            "--claim-pid" in args18 and args18[args18.index("--claim-pid") + 1] == str(claimant.pid),
            "the child is told WHICH window claimed it",
        )
        check(
            args18[args18.index("--claim-start") + 1] == claim_start,
            "and that window's start tick, so a recycled pid cannot pass for it",
        )
        check(
            "--session-id" in args18 and args18[args18.index("--session-id") + 1] == sid18,
            "the child is told its OWN name, and it is the id the client was handed back",
        )
        child18 = f"http://127.0.0.1:{port_child18}"
        with tempfile.TemporaryDirectory() as wdir18:
            st, body = http_post(f"{child18}/api/project/new", {"dir": wdir18, "name": "claimed"})
            check(st == 200, "the session creates a project")
            clc18 = json.loads(body)["project"]
            # the claim is the RUN: opening (and creating) leaves the file free,
            # so the record the reaper reads is written when the turn starts
            st, _ = http_post(f"{child18}/api/run/state", {"busy": True, "project": clc18})
            check(st == 200, "the session starts a run on it")
            record = pl.ProjectLock.owner(clc18)
            check(record is not None, "the .clc carries the holder's record")
            check(record.get("claim_pid") == claimant.pid, "the record names the claiming window")
            check(record.get("claim_start") == claim_start, "and pins it to a start tick")
            check(record.get("port") == port_child18, "the record names the port a run can be asked about")
            check(
                record.get("session") == sid18,
                "and the SESSION that holds it, so a client can look the id up instead of arguing about a pid",
            )

            # A silent window is not a dead one. A frozen/throttled window sends
            # no beat, but its process is still there, and the reaper must ask
            # the kernel rather than the clock before it kills a live run.
            rec18 = sup18.sessions[sid18]
            check(rec18.claim_pid == claimant.pid and rec18.claim_start == claim_start,
                  "the supervisor remembers which window claimed the child")
            check(
                sup18._stale(rec18, time.time() + 10_000) is False,
                "a silent session whose claiming window is ALIVE is not reaped",
            )
            check(
                rec18.last_beat > time.time() - 5,
                "the kernel's answer refreshes the beat (normal contract resumes)",
            )

            st, body = http_get(f"{base18}/api/locks")
            locks = json.loads(body)["locks"]
            mine = [lk for lk in locks if lk.get("project") == str(Path(clc18).resolve())]
            check(len(mine) == 1, "the host reports the lock")
            check(mine[0]["state"] == "live", "a lock whose window is alive is 'live'")
            check(mine[0]["claim_state"] == "live", "and the window is what makes it so")

            st, body = http_post(f"{base18}/api/locks/reclaim", {"project": clc18})
            check(st == 200 and json.loads(body)["revoked"] is False, "a live window's lock is never reclaimed")

            claimant.kill()
            claimant.wait(timeout=10)
            ok = wait_until(
                lambda: any(
                    lk["state"] == "orphan"
                    for lk in json.loads(http_get(f"{base18}/api/locks")[1])["locks"]
                    if lk.get("project") == str(Path(clc18).resolve())
                ),
                10.0,
                "the lock becomes an orphan",
            )
            check(ok, "the window is gone: the lock is a PROVEN orphan")
            check(
                rec18.claim_pid is not None and procstat.state(rec18.claim_pid, rec18.claim_start) != "live",
                "the same identity now reads dead to the kernel",
            )
            check(
                sup18._stale(rec18, time.time() + 10_000) is False,
                "a run in flight is still the child's own evidence: doubt never ends work",
            )

            st, body = http_post(f"{base18}/api/locks/reclaim", {"project": clc18})
            verdict = json.loads(body)
            check(st == 200 and verdict["revoked"] is True, f"the user's reclaim frees it ({verdict.get('why')})")
            ok = wait_until(lambda: pl.ProjectLock.acquire(clc18) is not None, 15.0, "the project opens again")
            check(ok, "the kernel freed the lock with the session")
            pl.ProjectLock.release_all()

            # a session that exited is not a session any more: the beat says so
            # at once (the OS's answer, not a stale in-memory record)
            ok = wait_until(
                lambda: http_post(f"{base18}/api/session/heartbeat", {"session_id": sid18})[0] == 404,
                10.0,
                "the dead session's beat is refused",
            )
            check(ok, "a beat for a session that exited answers 404 (no phantom session)")

            # ---- a claim that names ANOTHER machine: recorded, never checked ----
            # The far side cannot read the client's process table, so it must not
            # even try: the same pid here is a stranger. The claim rides into the
            # lock records untouched, and only the named machine's witness (its
            # own kernel's answer) can free the lock — which is what a client
            # behind a tunnel sends when its window is gone.
            st, body = http_post(
                f"{base18}/api/session/start",
                {"claim_pid": os.getpid(), "claim_start": "1234567", "claim_host": "elsewhere"},
            )
            check(st == 200, "a session can be claimed by a window on another machine")
            d = json.loads(body)
            rec = sup18.sessions[d["session_id"]]
            args = rec.proc.args
            check(args[args.index("--claim-host") + 1] == "elsewhere", "the child is told WHICH machine claims it")
            check(
                args[args.index("--claim-start") + 1] == "1234567",
                "and the start tick the CLIENT reported (a local read would be this host's answer)",
            )
            check(
                rec.claim_pid is None and rec.claim_start is None,
                "the reaper holds no local pid for a claim it can never see",
            )
            remote_child = f"http://127.0.0.1:{d['port']}"
            with tempfile.TemporaryDirectory() as rdir:
                st, body = http_post(f"{remote_child}/api/project/new", {"dir": rdir, "name": "tunnelled"})
                check(st == 200, "the session opens a project")
                rclc = json.loads(body)["project"]
                st, _ = http_post(f"{remote_child}/api/run/state", {"busy": True, "project": rclc})
                check(st == 200, "the tunnelled session starts a run (it claims the .clc)")
                rrecord = pl.ProjectLock.owner(rclc) or {}
                check(
                    rrecord.get("claim_host") == "elsewhere",
                    "the lock names the machine that can check the claim",
                )
                check(rrecord.get("claim_pid") == os.getpid(), "and the window process, as its machine reported it")
                check(rrecord.get("claim_start") == "1234567", "and that window's start tick")

                rlocks = json.loads(http_get(f"{base18}/api/locks")[1])["locks"]
                rmine = [lk for lk in rlocks if lk.get("project") == str(Path(rclc).resolve())]
                check(
                    len(rmine) == 1 and rmine[0]["state"] == "remote_claim",
                    f"this host reports the claim as another machine's to check ({rmine})",
                )
                st, body = http_post(f"{base18}/api/locks/reclaim", {"project": rclc})
                check(json.loads(body)["revoked"] is False, "and never revokes it on its own")
                st, body = http_post(
                    f"{base18}/api/locks/reclaim",
                    {"project": rclc, "witness": {"host": "somewhere-else", "pid": os.getpid()}},
                )
                check(
                    json.loads(body)["revoked"] is False,
                    "a witness naming another machine is not applied to this lock",
                )
                st, body = http_post(
                    f"{base18}/api/locks/reclaim",
                    {"project": rclc, "witness": {"host": "elsewhere", "pid": os.getpid(), "start": "1234567"}},
                )
                rverdict = json.loads(body)
                check(
                    rverdict["revoked"] is True,
                    f"the claiming machine's own witness frees it ({rverdict.get('why')})",
                )
                check(
                    wait_until(lambda: not pl.ProjectLock.inspect(rclc)["held"], 15.0, "the remote claim freeing"),
                    "the project is openable again",
                )
    finally:
        sup18.shutdown_all()
        if claimant.poll() is None:
            claimant.kill()
            claimant.wait(timeout=10)
        if old_lockdir is None:
            os.environ.pop("CLUTCH_LOCK_DIR", None)
        else:
            os.environ["CLUTCH_LOCK_DIR"] = old_lockdir
        import shutil as _shutil

        _shutil.rmtree(locktmp, ignore_errors=True)

    print("\nSUPERVISOR TESTS PASSED")
    return 0


if __name__ == "__main__":
    sys.exit(main())
