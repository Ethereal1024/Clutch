"""Windows local-shell adaptation: ONE shell decision, every consumer agrees.

localshell decides which shell local run_command text executes under (the
host's POSIX sh / a detected Git Bash / cmd.exe). These tests PIN that decision
(reset_cache) and verify every consumer follows it:

  - split_command                    tokenizer flavor (backslash + quoting rules)
  - LocalTransport.run               spawn shape (argv vs shell=True, utf-8 decode)
  - shell.run_command/_blocked_reason  unparseable-command guard + REPL lexer
  - shell.run_trigger                the same guards, on the clock the call gives
  - PermissionEvaluator.escaped_paths  flavor comes from the WORKSPACE, which is
                                     the host's own shell decision
  - supervisor._SafeStdStream        the no-fcntl (Windows) stdio degradation

Run: uv run python3 -m tests.local_shell_test
"""

from __future__ import annotations

import io
import subprocess
import tempfile
import threading
import time
from dataclasses import replace

from agent.config import Config
from agent.core.permission import PermissionEvaluator
from agent.supervisor import _SafeStdStream
from agent.tools import shell as shell_mod
from agent.tools.localshell import LocalShell, local_shell, reset_cache, split_command
from agent.tools.transport import LocalTransport
from agent.tools.workspace import LocalWorkspace
from tests.testsupport import check

# pinned decisions (argv here is never spawned except in the recorder test,
# which intercepts subprocess.Popen)
POSIX = LocalShell(argv=None, posix=True, name="posix-sh")
BASH = LocalShell(argv=(r"C:\Program Files\Git\bin\bash.exe", "-c"), posix=True, name="bash")
CMD = LocalShell(argv=None, posix=False, name="cmd")


def test_split_command() -> None:
    # ---- 1. explicit flavors: the two tokenizers ----
    check(split_command("echo 'a b'", posix=True) == ["echo", "a b"], "posix: single quotes group")
    check(
        split_command(r"echo C:\Users", posix=True) == ["echo", "C:Users"],
        "posix: unquoted backslash is an escape (shlex eats it)",
    )
    check(
        split_command(r'type "C:\Program Files\x.txt"', posix=False)
        == ["type", r"C:\Program Files\x.txt"],
        "cmd: quoted backslash path survives intact",
    )
    check(
        split_command(r"type C:\Users\x.txt", posix=False) == ["type", r"C:\Users\x.txt"],
        "cmd: backslashes literal, never an escape",
    )
    check(
        split_command(r'echo \"hello\"', posix=False) == ["echo", '"hello"'],
        "cmd: 2n rule - \" is a literal quote",
    )
    check(split_command('a "" b', posix=False) == ["a", "", "b"], "cmd: bare double quotes yield an empty argument")
    check(split_command('echo "oops', posix=False) is None, "cmd: unbalanced quote -> None")
    check(split_command('echo "oops', posix=True) is None, "posix: unbalanced quote -> None")
    check(
        split_command(r'type "C:\path\"', posix=False) is None,
        "cmd: trailing backslash escapes the closing quote -> unbalanced -> None",
    )

    # ---- 2. no explicit flavor: follows the pinned decision ----
    reset_cache(POSIX)
    check(split_command(r"echo C:\Users") == ["echo", "C:Users"], "default flavor follows a pinned posix decision")
    reset_cache(CMD)
    check(split_command(r"echo C:\Users") == ["echo", r"C:\Users"], "default flavor follows a pinned cmd decision")


def test_classify_cmd() -> None:
    # ---- 3. chat-mode classifier speaks cmd when told to ----
    check(shell_mod.classify_command("dir", posix=False)[0] == "read", "cmd: dir is read-only")
    check(shell_mod.classify_command("type a.txt", posix=False)[0] == "read", "cmd: type is read-only")
    check(shell_mod.classify_command("del x.txt", posix=False)[0] == "write", "cmd: del is a write")
    check(
        shell_mod.classify_command("dir>a.txt", posix=False)[0] == "write",
        "cmd: redirect marker inside a token -> write",
    )
    check(
        shell_mod.classify_command("echo hi && type a.txt", posix=False)[0] == "read",
        "cmd: && chain of read-only segments",
    )
    check(
        shell_mod.classify_command("del x && type a.txt", posix=False)[0] == "write",
        "cmd: one write segment poisons the chain",
    )
    check(
        shell_mod.classify_command(r'del "x&&y"', posix=False)[0] == "write",
        "cmd: quoted && over-splits, verdict stays conservative",
    )


def test_run_command_guard() -> None:
    # ---- 4. run_command guard + the python REPL lexer ----
    reset_cache(CMD)
    with tempfile.TemporaryDirectory() as tmp:
        ws = LocalWorkspace(tmp)
        r = shell_mod.run_command(ws, Config(), 'echo "unbalanced')
        check(
            bool(r.error) and "cannot be parsed" in r.content,
            "cmd: unparseable command is rejected before any execution",
        )
    cfg = Config()
    check(
        shell_mod._blocked_reason(cfg, 'python -c "print(1)"', posix=False) is None,
        "cmd: python -c is non-interactive",
    )
    check(shell_mod._blocked_reason(cfg, "python", posix=False) is not None, "cmd: bare python is still blocked")
    check(
        shell_mod._blocked_reason(cfg, "python -m json.tool", posix=True) is None,
        "posix: python -m is non-interactive",
    )


def test_trigger_deadline() -> None:
    # ---- 4b. trigger: every guard, and a clock the CALL sets ----
    #
    # The one difference between run_command and trigger is the deadline: the
    # session's command_timeout is a budget for a command that should be short,
    # and trigger exists for the command whose LENGTH is the point (a build, a
    # clone, a suite). So the same line has to fail under the first and pass
    # under the second, with nothing else changed. What trigger must not do is
    # pick its own clock: `timeout` is the wait, and a call without one (or with
    # one that is not a usable length of time) is refused by name — never
    # answered with a guess, and never clamped to the ceiling.
    reset_cache(POSIX)
    with tempfile.TemporaryDirectory() as tmp:
        ws = LocalWorkspace(tmp)
        cfg = replace(Config(), command_timeout=0.5)
        slow = "sleep 1; echo done"
        r = shell_mod.run_command(ws, cfg, slow)
        check(bool(r.error) and "timed out" in r.content, "run_command: the session's budget is the deadline")

        missing = shell_mod.run_trigger(ws, cfg, slow)
        check(
            bool(missing.error) and "trigger needs a timeout" in missing.content,
            "trigger: a call with no timeout is refused, and the answer names the argument",
        )
        for bad, why in (
            (0, "zero"),
            (-5, "a negative"),
            (float("nan"), "NaN"),
            (shell_mod.TRIGGER_TIMEOUT_S + 1, "an ask above the ceiling"),
            ("600", "a string, at the boundary where a number belongs"),
        ):
            refusal = shell_mod.run_trigger(ws, cfg, slow, bad)
            check(
                bool(refusal.error) and "trigger needs a timeout" in refusal.content,
                f"trigger: {why} is refused, not replaced with a deadline of our choosing",
            )

        t = shell_mod.run_trigger(ws, cfg, slow, 10)
        check(not t.error and "done" in t.content, "trigger: the same command outlives command_timeout")
        check(
            shell_mod.TRIGGER_TIMEOUT_S == 600,
            "and trigger's ceiling is ten minutes — one wait, one number, the same as sleep's",
        )

        # the deadline the call gave is the one that wakes the loop: the command
        # is killed there, and the answer is a TRIGGER timeout — not the
        # command's own verdict, and not the session's budget in other words
        killed = shell_mod.run_trigger(ws, cfg, "sleep 30; echo late", 1)
        check(
            bool(killed.error) and "trigger timed out" in killed.content,
            "trigger: the call's own timeout ends the wait",
        )
        check("1s" in killed.content, "and the wake-up says which deadline it was")
        check(
            "command timed out" not in killed.content,
            "in trigger's words, not the command budget's",
        )


def test_transport_spawn() -> None:
    # ---- 5. spawn shape follows the pinned shell (recorder, nothing exec'd) ----
    calls: list[dict] = []

    class _FakeProc:
        # pipe-like readers: _drain() reads until b""; wait() never times out.
        # The payload mixes utf-8 CJK with an invalid byte so the assertions
        # pin the decode contract (utf-8, errors=replace) where it now lives:
        # run()'s manual .decode(), not Popen kwargs.
        def __init__(self) -> None:
            self.stdout = io.BytesIO("孵化".encode("utf-8") + b"\xff-ok")
            self.stderr = io.BytesIO(b"")

        def wait(self, timeout: float | None = None) -> int:
            return 0

    def fake_popen(args, **kw):
        calls.append({"args": args, **kw})
        return _FakeProc()

    # LocalTransport spawns via Popen (not run): Stop must be able to kill the
    # process tree, and run() has no handle to kill
    orig = subprocess.Popen
    subprocess.Popen = fake_popen
    try:
        reset_cache(BASH)
        with tempfile.TemporaryDirectory() as tmp:
            r = LocalTransport(tmp).run("echo hi", 5)
        check(
            calls[-1]["args"] == [BASH.argv[0], "-c", "echo hi"],
            "bash: spawned as an argv list through bash -c",
        )
        check(calls[-1]["shell"] is False, "bash: shell=False")
        check(r.code == 0 and r.stdout == "孵化\ufffd-ok", "bash: bytes decoded utf-8, errors replaced")

        reset_cache(CMD)
        with tempfile.TemporaryDirectory() as tmp:
            r = LocalTransport(tmp).run("echo hi", 5)
        check(isinstance(calls[-1]["args"], str) and calls[-1]["args"] == "echo hi", "cmd: spawned as a bare string")
        check(calls[-1]["shell"] is True, "cmd: shell=True")
        check(r.stdout == "孵化\ufffd-ok", "cmd: bytes decoded utf-8, errors replaced")
    finally:
        subprocess.Popen = orig

    # ---- 6. a REAL posix spawn end-to-end (incl. non-ascii decode) ----
    reset_cache(POSIX)
    with tempfile.TemporaryDirectory() as tmp:
        r = LocalTransport(tmp).run("echo clutch-shell-ok", 10)
        check(r.code == 0 and "clutch-shell-ok" in r.stdout, "posix spawn really executes")
        u = LocalTransport(tmp).run("printf '中文'", 10)
        check("中文" in u.stdout, "utf-8 forced decode round-trips non-ascii output")


def test_workspace_exec_shell() -> None:
    # ---- 7. the workspace is the flavor source ----
    reset_cache(CMD)
    with tempfile.TemporaryDirectory() as tmp:
        lws = LocalWorkspace(tmp)
        check(lws.exec_shell() is local_shell(), "local workspace exec_shell IS the pinned decision")


def test_permission_flavor() -> None:
    # ---- 8. escaped_paths tokenizes in the WORKSPACE's flavor ----
    pe = PermissionEvaluator()
    reset_cache(CMD)
    with tempfile.TemporaryDirectory() as tmp:
        lws = LocalWorkspace(tmp)
        # the guarded argument comes from the DECLARED access ("command" =
        # the shell text), never from a tool name: permission.GUARDED_ARG
        esc = pe.escaped_paths('{"command": "type \'/etc/hostname\'"}', lws, access="command")
        check(
            esc == frozenset(),
            "cmd flavor: a single-quoted token is not a sh quote (kept literal, reads relative)",
        )
        esc3 = pe.escaped_paths('{"command": "cat \\"unbalanced"}', lws, access="command")
        check(esc3 == frozenset(), "unparseable command -> conservative empty escape set")
    # a POSIX host: the same quoting parses as sh and flags the escape
    reset_cache(POSIX)
    with tempfile.TemporaryDirectory() as tmp:
        pws = LocalWorkspace(tmp)
        esc2 = pe.escaped_paths('{"command": "grep \'a b\' /etc/hosts"}', pws, access="command")
    check(
        len(esc2) == 1 and any("hosts" in str(p) for p in esc2),
        "a posix workspace tokenizes POSIX",
    )


def test_safe_std_stream() -> None:
    # ---- 10. supervisor stdio degradation (Windows has no fcntl) ----
    s = _SafeStdStream(None)  # pythonw: no console streams at all
    check(s.write("abc") == 3 and s._queue is None, "pythonw (inner=None): write no-ops with len")
    s.flush()

    class _Boom:
        def write(self, data):
            raise AttributeError("no console under pythonw")

        def flush(self):
            raise OSError("dead")

    sb = _SafeStdStream(_Boom())
    check(sb.write("x") == 1, "sync write swallows AttributeError")
    sb.flush()

    class _Recorder:
        def __init__(self):
            self.items: list[str] = []
            self.lock = threading.Lock()

        def write(self, data):
            with self.lock:
                self.items.append(data)
            return len(data)

        def flush(self):
            pass

    rec = _Recorder()
    sa = _SafeStdStream(rec, async_when_no_fcntl=True)
    check(sa._queue is not None, "forced async: writer queue active")
    check(sa.write("hello") == 5, "async write returns len immediately")
    deadline = time.time() + 3
    while time.time() < deadline:
        with rec.lock:
            if rec.items:
                break
        time.sleep(0.02)
    with rec.lock:
        check(bool(rec.items) and rec.items[0] == "hello", "async write lands via the drain thread")

    # queue full: the WRITER must never block (a dead parent's full pipe on
    # Windows would otherwise hang the printing thread forever)
    class _Gated:
        def __init__(self):
            self.gate = threading.Event()
            self.items: list[str] = []

        def write(self, data):
            self.gate.wait(5)
            self.items.append(data)
            return len(data)

        def flush(self):
            pass

    g = _Gated()
    sg = _SafeStdStream(g, async_when_no_fcntl=True)
    t0 = time.time()
    for i in range(_SafeStdStream._QUEUE_MAX + 50):
        sg.write(f"line-{i}")
    check(time.time() - t0 < 2.0, "writes never block even when the queue is full")
    g.gate.set()
    deadline, last = time.time() + 3, -1
    while time.time() < deadline:
        if len(g.items) != last:
            last = len(g.items)
        else:
            break
        time.sleep(0.05)
    check(
        0 < len(g.items) < _SafeStdStream._QUEUE_MAX + 50,
        "overflow drops lines instead of blocking or crashing",
    )


def main() -> int:
    try:
        test_split_command()
        test_classify_cmd()
        test_run_command_guard()
        test_trigger_deadline()
        test_transport_spawn()
        test_workspace_exec_shell()
        test_permission_flavor()
        test_safe_std_stream()
    finally:
        reset_cache(None)  # never leak a pinned flavor into other test modules
    print("local_shell_test: all green")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
