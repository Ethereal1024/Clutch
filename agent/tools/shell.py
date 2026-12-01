"""Shell tool: run_command inside the workspace.

Poka-yoke (make it hard for the model to misuse):
- chat-mode read-only gate: a static classifier proves a command cannot touch
  the workspace; anything not provably read-only is rejected up front
- syntax pre-check: py_compile Python files before running
- blocked list: commands that hang in a non-TTY pipe (bare python, vim, less, ...)
- timeout: kill long-running commands
- Stop: a set cancel event kills the whole command tree within ~0.2s — the
  user never waits out a long build after pressing Stop
- truncation: cap output to protect context
- explicit empty-output message: no ambiguity about whether the command ran
"""

from __future__ import annotations

import re
import shlex
import threading
from pathlib import Path

from ..config import Config
from ..prompts import render
from .envelope import Envelope
from .localshell import split_command
from .transport import TransportError, failure_envelope
from .workspace import Workspace

# ---- chat-mode read-only classification ----
# static analysis can only prove read-only: whitelist (default deny)
_READ_ONLY_CMDS = frozenset(
    {
        "ls", "cat", "grep", "find", "pwd", "cd", "whoami", "id", "uname", "date",
        "echo", "printf", "which", "type", "true", "false", "test", "[",
        "df", "du", "free", "uptime", "ps", "lsusb", "lspci", "lscpu", "dmesg",
        "nvidia-smi", "ip", "ss", "netstat", "ping", "hostname", "who", "w",
        "sort", "uniq", "head", "tail", "wc", "diff", "stat", "file",
        "basename", "dirname", "realpath", "readlink", "seq", "cut", "tr",
        "getent", "history", "git", "sed", "curl",
        # cmd.exe / Windows names (harmless where they don't exist: the command
        # then fails with not-found instead of writing anything)
        "dir", "tree", "where", "findstr", "ver", "systeminfo", "ipconfig",
        "tasklist", "fc",
    }
)

# Common write/state-changing commands: only for a sharper error message
_WRITE_CMDS = frozenset(
    {
        "rm", "mv", "cp", "touch", "mkdir", "rmdir", "ln", "chmod", "chown",
        "chgrp", "tee", "dd", "mkfs", "mount", "umount", "truncate", "install",
        "unlink", "scp", "rsync", "wget", "make", "cmake", "ninja", "npm",
        "npx", "yarn", "pnpm", "pip", "pip2", "pip3", "pipx", "apt", "apt-get",
        "yum", "dnf", "brew", "gcc", "g++", "clang", "clang++", "go", "cargo",
        "rustc", "javac", "tar", "zip", "unzip", "gzip", "gunzip", "xz",
        "bzip2", "patch", "kill", "pkill", "killall", "systemctl", "service",
        "docker", "podman", "git", "sed", "curl", "find",
        # cmd.exe / Windows names
        "del", "erase", "rd", "copy", "xcopy", "robocopy", "move", "ren",
        "rename", "md", "taskkill", "setx", "reg", "netsh", "sc",
    }
)

# git subcommands that never touch the index/worktree/refs
_GIT_READ = frozenset(
    {
        "status", "log", "diff", "show", "rev-parse", "ls-files", "describe",
        "blame", "grep", "cat-file", "ls-tree", "count-objects", "help", "version",
    }
)

# git subcommands that mutate the repo; ambiguous ones (branch/tag/stash/config)
# are conservatively treated as write
_GIT_WRITE = frozenset(
    {
        "add", "commit", "push", "pull", "fetch", "merge", "rebase", "reset",
        "checkout", "switch", "restore", "clean", "init", "clone", "mv", "rm",
        "stash", "tag", "branch", "config", "remote", "submodule", "apply",
        "cherry-pick", "revert", "gc", "prune", "pack", "update-index",
        "update-ref", "symbolic-ref", "write-tree", "commit-tree", "notes",
        "am", "format-patch", "filter-branch", "reflog", "worktree", "archive",
    }
)

# separator tokens: split the command into segments, each judged on its own
_SEPARATORS = frozenset({";", "&&", "||", "|", "|&", "&"})

# cmd.exe has no shlex: its separators are split out of the raw tokens after
# the Windows-style tokenize (over-splitting inside a quoted "a&&b" only ever
# produces segments that classify unknown -> chat mode denies -> safe)
_CMD_SEPARATOR_RE = re.compile(r"&&|\|\||[|&;]")


def _tokenize(command: str, posix: bool = True) -> list[str] | None:
    """Split a command into shell tokens (quotes honored, separators split out),
    in the flavor of the shell that will run it (``workspace.exec_shell()``,
    passed in by the caller). Returns None when the command cannot be tokenized
    (unbalanced quotes)."""
    if not posix:
        toks = split_command(command, posix=False)
        if toks is None:
            return None
        out: list[str] = []
        for t in toks:
            out.extend(p for p in _CMD_SEPARATOR_RE.split(t) if p)
        return out
    try:
        lex = shlex.shlex(command, posix=True, punctuation_chars="|;&")
        lex.whitespace_split = True
        return list(lex)
    except ValueError:
        return None


def _segment(seg: list[str]) -> str:
    """First command token of a segment, skipping VAR=value prefix assignments."""
    for tok in seg:
        if "=" in tok and not tok.startswith("-"):
            continue
        return tok
    return ""


def _classify_segment(seg: list[str]) -> str:
    """Classify one command segment (no separators inside) as read/write/unknown."""
    if not seg:
        return "read"
    # ">" = output redirect (quoted too, conservatively); "<" alone is read-only input
    for tok in seg:
        if ">" in tok:
            return "write"
    name = _segment(seg)
    if not name:
        return "read"  # pure VAR=val assignment: no side effects
    if "/" in name:
        return "unknown"  # path-invoked binary (./script.sh, /bin/...): unprovable
    rest = seg[1:]

    if name == "git":
        subs = [t for t in rest if not t.startswith("-")]
        if any(s in _GIT_WRITE for s in subs):
            return "write"
        if any(s in _GIT_READ for s in subs):
            return "read"
        return "read"  # bare `git` / `git -C dir` → default status, read-only
    if name == "sed":
        if any(t == "-i" or t.startswith("--in-place") for t in rest):
            return "write"
        return "read"
    if name == "curl":
        # -o/--output write a file; combined short flags (-so) contain "o"
        if any(t.startswith("--output") or t.startswith("--remote-name") for t in rest):
            return "write"
        if any(t.startswith("-") and not t.startswith("--") and "o" in t for t in rest):
            return "write"
        return "read"
    if name == "find":
        if any(t in ("-delete", "-exec", "-execdir", "-ok") or t.startswith(("-fprint", "-fls")) for t in rest):
            return "write"
        return "read"

    if name in _READ_ONLY_CMDS:
        return "read"
    if name in _WRITE_CMDS:
        return "write"
    return "unknown"


def classify_command(command: str, posix: bool = True) -> tuple[str, str]:
    """Static read-only check for chat mode.

    Returns (verdict, detail) where verdict is "read", "write" or "unknown".
    "read" means the command is provably free of workspace side effects;
    anything else must be rejected in chat mode (default deny).
    """
    if not command.strip():
        return "read", "empty command"
    if "\n" in command:
        # newline-separated commands run sequentially: every line must be read-only
        for line in command.splitlines():
            verdict, detail = classify_command(line, posix)
            if verdict != "read":
                return verdict, f"{detail} (line: {line.strip()!r})"
        return "read", "multi-line command"
    if "$(" in command or "`" in command:
        return "unknown", "command substitution ($(...) or backticks) cannot be statically analyzed"
    tokens = _tokenize(command, posix)
    if tokens is None:
        return "unknown", "command cannot be parsed (unbalanced quotes?)"
    # command-separator segments: each one must be read-only
    seg: list[str] = []
    for tok in tokens:
        if tok in _SEPARATORS:
            verdict = _classify_segment(seg)
            if verdict != "read":
                detail = f"segment {_segment(seg) or '?'!r} is a {verdict} operation"
                return verdict, detail
            seg = []
        else:
            seg.append(tok)
    verdict = _classify_segment(seg)
    if verdict == "read":
        return "read", "read-only command"
    name = _segment(seg)
    if verdict == "write":
        return "write", f"'{name}' is a write operation"
    return "unknown", f"'{name}' cannot be proven read-only"


# The ceiling on a `trigger` call's own deadline, in seconds.
#
# `run_command` is bounded by config.command_timeout (30 s by default) because it
# is the loop's look-around tool: a command that outlives that budget is a
# command the model should have started differently. `trigger` exists for the
# opposite case — a build, a training run, a test suite whose length IS the
# point — so the deadline has to be the command's own, not the loop's; it is the
# call's `timeout` argument, required, and this constant is only the ceiling
# that argument may not pass.
#
# A ceiling rather than "unbounded", for three reasons that are all mechanical:
# the transport computes a deadline (workspace.run), the remote one sends it in
# milliseconds (int(timeout * 1000), so inf would raise), and a session must
# never be wedged forever by a command that never ends. Stop is the way out of
# a real hang, and this is the backstop.
#
# Ten minutes, not hours: ONE wait — `sleep`'s, a ticker's interval, this one —
# is capped at the same number (600 s), so "how long may the loop sit still for
# one call" has a single answer wherever the model asks it. Work that really
# takes longer is started detached (nohup … &, its output in a file) and polled,
# which keeps the loop free to be asked something else meanwhile; a single
# blocked call for an hour is the loop being dead for an hour, whatever the
# command is doing. An ask above the ceiling is REFUSED, never clamped: a
# deadline that differs from the one the model asked for is the whole bug this
# constant guards against.
TRIGGER_TIMEOUT_S = 600.0


def run_command(workspace: Workspace, config: Config, command: str, cancel: threading.Event | None = None) -> Envelope:
    """The loop's command tool: config.command_timeout is its budget."""
    return _run(workspace, config, command, config.command_timeout, cancel=cancel)


def run_trigger(
    workspace: Workspace,
    config: Config,
    command: str,
    timeout: float | None = None,
    cancel: threading.Event | None = None,
) -> Envelope:
    """`run_command` with the caller's own deadline for a command whose length is the point.

    Every guard is shared — the interactive-command block, chat mode's
    read-only classifier, the escape/protected-path check, the python syntax
    pre-check, Stop — because a trigger is a command this layer runs, judged by
    this layer's policy exactly like any other. What is its own is the clock, and
    the clock is the CALL's: `timeout` is required (the declaration marks it so,
    and this signature refuses a call without it), because only the model knows
    whether the thing it is starting is a minute of tests or ten minutes of
    build.

    This call does not answer until the command has, so the loop makes no model
    call while it runs — the wait is suspended time, not spent turns. What ends
    that suspension is either the command or the deadline: at the deadline the
    transport kills the command and the model is woken with a trigger timeout,
    in trigger's own words (errors/trigger_timeout.md), so it can ask for more
    time instead of reading the wait as a failure of the command.
    """
    seconds, refusal = _trigger_seconds(timeout)
    if refusal is not None:
        return refusal
    return _run(
        workspace,
        config,
        command,
        seconds,
        cancel=cancel,
        timeout_template="errors/trigger_timeout.md",
    )


def _trigger_seconds(timeout: object) -> tuple[float, Envelope | None]:
    """The deadline a trigger call asked for, or the answer that says why not.

    There is no default and nothing is rounded: the argument IS the wait, so a
    call that does not say it is refused by name rather than answered with a
    guessed clock, and an ask above the ceiling is refused too — silencing an
    hour-long ask down to ten minutes would be the same lie in a friendlier
    shape. The ceiling is spelled out where the model reads the refusal, because
    that is the number it has to change.
    """
    # both spellings: the model asks in seconds, and the promise it reads back
    # should be the number it has to change
    ceiling = f"{TRIGGER_TIMEOUT_S:g} s (ten minutes)"
    detail: str
    if timeout is None:
        detail = "the call did not give one"
    elif isinstance(timeout, bool) or not isinstance(timeout, (int, float)):
        detail = f"it is a number of seconds, and this is {timeout!r}"
    elif timeout != timeout:  # NaN: every comparison below is false for it
        detail = "NaN is not a length of time"
    elif timeout <= 0:
        detail = f"it must be greater than 0, and this is {timeout:g} s"
    elif timeout > TRIGGER_TIMEOUT_S:
        detail = f"this asks for {timeout:g} s, above the ceiling"
    else:
        return float(timeout), None
    return 0.0, Envelope(render("errors/trigger_timeout_argument.md", detail=detail, ceiling=ceiling), error=True)


def _run(
    workspace: Workspace,
    config: Config,
    command: str,
    timeout: float,
    *,
    cancel: threading.Event | None = None,
    timeout_template: str = "errors/command_timeout.md",
) -> Envelope:
    """One command, run under every guard this layer has, with `timeout` as its
    deadline (run_command's config value, trigger's own argument) and
    `timeout_template` as the words its expiry is reported in."""
    # the flavor of the shell that will PARSE this text: local host's decision
    # for local workspaces, always POSIX for a remote (SSH) workspace
    posix = workspace.exec_shell().posix
    reason = _blocked_reason(config, command, posix)
    if reason:
        return Envelope(f"ERROR: {reason}", error=True)

    # chat mode: only provably read-only commands may run (default deny)
    if config.mode == "chat":
        verdict, detail = classify_command(command, posix)
        if verdict != "read":
            return Envelope(
                render("errors/read_only_command.md", verdict=verdict, detail=detail, command=command[:300]),
                error=True,
            )

    if not command.strip():
        return Envelope(render("errors/empty_command.md"), error=True)

    # Path escape guard: reject tokens resolving outside the workspace.
    # split_command (not raw shlex): on a cmd-flavored host the POSIX lexer
    # would eat the backslashes out of C:\ paths and mis-judge every verdict.
    args = split_command(command, posix)
    if args is None:
        return Envelope("ERROR: command cannot be parsed (unbalanced quotes?)", error=True)
    for tok in args:
        try:
            # shell_path: the token is shell text, not a plain path — on a
            # Git-Bash host /tmp and /dev/null mean %TEMP% and the NUL device
            p = workspace.resolve(workspace.shell_path(tok))
        except ValueError:
            return Envelope(render("errors/path_escape.md", token=repr(tok)), error=True)
        # protected files (the .clc project file) are off-limits to commands too
        if workspace.is_protected(p):
            return Envelope(render("errors/protected_command.md", token=repr(tok)), error=True)

    if args and args[0] in ("python", "python3"):
        file_arg = next((a for a in args[1:] if not a.startswith("-") and a.endswith(".py")), None)
        if file_arg:
            try:
                p: Path = workspace.resolve(file_arg)
            except ValueError as e:
                return Envelope(f"ERROR: {e}", error=True)
            err = _syntax_check(workspace, str(p))
            if err:
                return Envelope(f"ERROR: {err}", error=True)

    try:
        r = workspace.run(command, timeout, cancel=cancel)
    except TransportError as e:
        # one mapping, shared with the statement layer (transport.failure_envelope)
        return failure_envelope(e, timeout_seconds=timeout, template=timeout_template)
    except Exception as e:  # noqa: BLE001 -- tool boundary: report to model
        return Envelope(render("errors/execution_failed.md", error=e), error=True)

    parts = []
    if r.stdout:
        parts.append(f"stdout:\n{config.truncate(r.stdout)}")
    if r.stderr:
        parts.append(f"stderr:\n{config.truncate(r.stderr)}")

    if r.code != 0:
        body = "\n".join(parts) if parts else "(no output)"
        return Envelope(render("errors/command_failed.md", code=r.code, body=body), error=True)
    if not parts:
        return Envelope("OK: command succeeded, no output.")
    return Envelope("OK: command succeeded\n" + "\n".join(parts))


def _blocked_reason(config: Config, command: str, posix: bool = True) -> str | None:
    stripped = command.strip()
    parts = stripped.split(maxsplit=1)
    first = parts[0] if parts else ""

    # bare python/python3 (no file, -m module, or -c code arg) would drop into a REPL and hang
    if first in ("python", "python3"):
        rest = split_command(parts[1], posix) if len(parts) > 1 else None
        rest = rest or []  # unparseable -> conservative: looks interactive
        # safe non-interactive forms: `python3 file.py`, `python3 -m module`, `python3 -c code`
        has_file = any(a.endswith(".py") for a in rest if not a.startswith("-"))
        if not (has_file or "-m" in rest or "-c" in rest):
            return render("errors/interactive_hint.md")
        return None

    for prefix in config.blocked_prefixes:
        if stripped.startswith(prefix + " "):
            return render("errors/interactive_hint.md")
    return None


def _syntax_check(workspace: Workspace, path: str) -> str | None:
    try:
        text = workspace.read(path)
    except FileNotFoundError:
        return f"syntax check failed: file not found: {path}"
    # compile() in-process: no subprocess, works under PyInstaller too
    try:
        compile(text, path, "exec")
    except SyntaxError as e:
        return f"syntax check failed: {e.msg} (line {e.lineno})"
    return None
