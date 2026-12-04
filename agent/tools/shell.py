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
#
# A "read" verdict is a claim about ONE invocation, proved from the grammar of
# the program that invocation runs — its own arguments — never from its name.
# Two tables are the whole authority:
#
#   * `_READ_ONLY_CMDS` — programs whose interface has no way to say "write".
#     For these the name IS the proof: there is no argument to inspect and no
#     argument that turns them into a write.
#   * `_PROOFS` (below `_tokenize`) — programs that DO have a write mode:
#     `sed -i`, `sort -o`, `uniq in out`, `curl -o`, `git commit`,
#     `ip link set`, `hostname NAME`, ... Each entry reads the arguments the way
#     the program reads them and answers for the invocation in front of it.
#
# A program in neither table is `unknown`, and chat mode refuses it and says so.
# Guessing from the name alone is what let `sed 'e id'`, `sort -o out`,
# `uniq a b`, `tree -o out`, `curl -O` and `git -c alias.x='!rm -rf /' x` pass
# as read-only.
_READ_ONLY_CMDS = frozenset(
    {
        "ls", "cat", "grep", "pwd", "cd", "whoami", "id", "uname",
        "echo", "printf", "which", "type", "true", "false", "test", "[",
        "df", "du", "free", "uptime", "ps", "lsusb", "lspci", "lscpu",
        "netstat", "ping", "who", "w", "head", "tail", "wc", "diff", "stat",
        "basename", "dirname", "realpath", "readlink", "seq", "cut", "tr",
        "getent",
        # cmd.exe / Windows names (harmless where they don't exist: the command
        # then fails with not-found instead of writing anything)
        "dir", "where", "findstr", "ver", "systeminfo", "tasklist", "fc",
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


def _is_assignment(tok: str) -> bool:
    """A `VAR=value` word: the shell removes it before running anything."""
    return "=" in tok and not tok.startswith("-")


def _is_flag(tok: str) -> bool:
    """An option, not an operand: a leading "-" that is not just "-" or "--"."""
    return tok.startswith("-") and tok not in ("-", "--")


def _cluster(tok: str) -> str:
    """The letters of a short-option cluster (`-rn` -> "rn"); empty for a long
    option or an operand."""
    return "" if tok.startswith("--") or not _is_flag(tok) else tok[1:]


def _writes_by_flag(rest: list[str], longs: tuple[str, ...], letters: str) -> bool:
    """True if an argument asks for a write: a long option (`--output`, also
    spelled `--output=FILE`) or a short-option cluster holding one of `letters`
    (`-so` is curl's `-s -o`, a write)."""
    for tok in rest:
        if tok in longs or any(tok.startswith(name + "=") for name in longs):
            return True
        if any(letter in _cluster(tok) for letter in letters):
            return True
    return False


def _operands(rest: list[str], value_flags: frozenset[str]) -> list[str]:
    """The operands of an invocation, skipping options and the value a
    value-taking option consumes (`date -d "2 days ago" +%F` has one operand)."""
    out: list[str] = []
    i = 0
    while i < len(rest):
        tok = rest[i]
        if tok in value_flags:
            i += 2
            continue
        if _is_flag(tok):
            i += 1
            continue
        out.append(tok)
        i += 1
    return out


# ---- git -------------------------------------------------------------------
#
# The subcommand is the program: `status` reads and `commit` writes. The
# options below can name a program of their own (`-c alias.x='!rm -rf /' x`,
# `--exec-path`, `--ext-diff`, `--output=FILE`), so a read subcommand carrying
# one is not a read.
_GIT_UNPROVABLE = frozenset({"-c", "--config-env", "--exec-path", "--ext-diff", "-O", "--open-files-in-pager"})
_GIT_UNPROVABLE_PREFIX = ("--output",)
_GIT_VALUE_OPTS = frozenset(
    {"-C", "-c", "-O", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env", "--exec-path"}
)


def _git_subcommand(rest: list[str]) -> str | None:
    """The first word that is not an option, skipping the global options that
    take a value (`git -C dir status`, `git -c k=v status`)."""
    i = 0
    while i < len(rest):
        tok = rest[i]
        if tok == "--":
            i += 1
            continue
        if not _is_flag(tok):
            return tok
        i += 2 if tok in _GIT_VALUE_OPTS else 1
    return None


def _prove_git(rest: list[str]) -> tuple[str, str]:
    sub = _git_subcommand(rest)
    if sub in _GIT_WRITE:
        return "write", f"git '{sub}' is a write operation"
    if sub is None:
        return "read", "git with no subcommand prints status"
    if sub not in _GIT_READ:
        # an alias, or a subcommand this table does not know: an alias can run
        # any program at all, and "a subcommand I have not heard of" is not a read
        return "unknown", f"git '{sub}' is not a subcommand this check knows"
    for tok in rest:
        if tok in _GIT_UNPROVABLE or any(tok.startswith(name) for name in _GIT_UNPROVABLE_PREFIX):
            return "unknown", f"git {sub} {tok} lets the invocation name a program to run"
    return "read", f"git '{sub}' reads"


# ---- sed -------------------------------------------------------------------
#
# sed is a language, not a flag set: `sed '1,5p'` reads, `sed 'e id'` runs a
# program, `sed 's/a/b/w out'` writes a file, and `sed '/w/p'` is a READ whose
# regex happens to hold a `w`. So the script is walked the way sed walks it:
# addresses first, then the command letter, and a write command anywhere in it
# is a write.
def _sed_scan(script: str, i: int, delim: str) -> int:
    """Index just past the first unescaped `delim` at or after `i` — the closing
    delimiter of a sed regex or replacement — or -1 when it never closes."""
    while i < len(script):
        ch = script[i]
        if ch == "\\":
            i += 2
            continue
        if ch == delim:
            return i + 1
        if ch == "\n":
            return -1
        i += 1
    return -1


def _sed_address(script: str, i: int) -> int:
    """Index just past one address (`/re/`, `\\%re%`, a line number, `$`,
    `+N`, `~N`, `first~step`) at `i`, or -1 when there is none there."""
    n = len(script)
    if i >= n:
        return -1
    ch = script[i]
    if ch == "/":
        return _sed_scan(script, i + 1, "/")
    if ch == "\\":
        return _sed_scan(script, i + 2, script[i + 1]) if i + 1 < n else -1
    if ch == "$":
        return i + 1
    if ch.isdigit():
        while i < n and script[i].isdigit():
            i += 1
        if i < n and script[i] in "~+-":
            i += 1
            while i < n and script[i].isdigit():
                i += 1
        return i
    return -1


def _sed_script_writes(script: str) -> tuple[str, str] | None:
    """The refusal for a sed script that writes a file or runs a program, or
    None when it only reads. A script this walk cannot follow is refused too: a
    proof is not a guess."""
    i, n = 0, len(script)
    depth = 0
    while i < n:
        ch = script[i]
        if ch in " \t;":
            i += 1
            continue
        if ch == "\n":
            i += 1
            continue
        if ch == "#":
            while i < n and script[i] != "\n":
                i += 1
            continue
        # addresses (up to two) and their `!` negation, before the command letter
        while i < n:
            while i < n and script[i] in " \t":
                i += 1
            if i < n and script[i] == "!":
                i += 1
                continue
            end = _sed_address(script, i)
            if end < 0:
                break
            i = end
            if i < n and script[i] == ",":
                i += 1
                continue
            break
        while i < n and script[i] in " \t":
            i += 1
        if i >= n:
            break
        cmd = script[i]
        i += 1
        if cmd in "wW":
            return "write", f"sed '{cmd}' writes a file"
        if cmd == "e":
            return "write", "sed 'e' runs a command"
        if cmd == "{":
            depth += 1
            continue
        if cmd == "}":
            depth -= 1
            if depth < 0:
                return "unknown", "sed script has an unmatched '}'"
            continue
        if cmd in "sy":                          # delimited arguments, then flags
            if i >= n:
                return "unknown", f"sed '{cmd}' with no delimiter"
            delim = script[i]
            i = _sed_scan(script, i + 1, delim)  # the regex (y: the source set)
            if i < 0:
                return "unknown", f"sed '{cmd}' is not closed by its delimiter"
            i = _sed_scan(script, i, delim)      # the replacement
            if i < 0:
                return "unknown", f"sed '{cmd}' is not closed by its delimiter"
            if cmd == "s":
                while i < n and script[i] not in ";\n}":
                    if script[i] in "wWe":
                        return "write", f"sed 's///{script[i]}' writes a file or runs a command"
                    i += 1
            continue
        if cmd in "aic":                         # text argument: to the line's end
            while i < n:
                if script[i] == "\\" and i + 1 < n and script[i + 1] == "\n":
                    i += 2
                    continue
                if script[i] == "\n":
                    break
                i += 1
            continue
        if cmd in "rRbtTlqQv:":                  # argument: to `;` / the line's end
            while i < n and script[i] not in ";\n}":
                i += 1
            continue
        if cmd in "=dDgGhHnNpPxzZF":
            continue
        return "unknown", f"sed command '{cmd}' is not one this check knows"
    if depth:
        return "unknown", "sed script has an unmatched '{'"
    return None


def _prove_sed(rest: list[str]) -> tuple[str, str]:
    scripts: list[str] = []
    operands: list[str] = []
    i = 0
    while i < len(rest):
        tok = rest[i]
        i += 1
        if tok.startswith("--"):
            if tok.startswith("--in-place"):
                return "write", "sed '--in-place' writes in place"
            if tok in ("--expression", "--file") or tok.startswith(("--expression=", "--file=")):
                if "=" in tok:
                    arg = tok.split("=", 1)[1]
                elif i < len(rest):
                    arg = rest[i]
                    i += 1
                else:
                    return "unknown", f"sed '{tok}' without an argument"
                if tok.startswith("--file"):
                    return "unknown", "sed reads its script from a file this check cannot see"
                scripts.append(arg)
            continue
        if _is_flag(tok):
            for pos, ch in enumerate(tok[1:]):
                if ch == "i":
                    return "write", "sed '-i' writes in place"
                if ch == "f":
                    return "unknown", "sed reads its script from a file this check cannot see"
                if ch == "e":                    # the rest of the cluster, or the next word
                    attached = tok[2 + pos:]
                    if attached:
                        scripts.append(attached)
                        break
                    if i < len(rest):
                        scripts.append(rest[i])
                        i += 1
                        break
                    return "unknown", "sed '-e' without a script"
            continue
        operands.append(tok)
    if not scripts:
        # no -e: the first operand IS the script (`sed 's/a/b/' file`)
        if not operands:
            return "unknown", "sed with no script"
        scripts = [operands[0]]
    for script in scripts:
        refusal = _sed_script_writes(script)
        if refusal is not None:
            return refusal
    return "read", "sed reads and prints"


# ---- the other programs with two modes --------------------------------------
def _prove_find(rest: list[str]) -> tuple[str, str]:
    for tok in rest:
        if tok in ("-delete", "-exec", "-execdir", "-ok", "-okdir") or tok.startswith(("-fprint", "-fls")):
            return "write", f"find '{tok}' writes or runs a command"
    return "read", "find reads the tree"


def _prove_sort(rest: list[str]) -> tuple[str, str]:
    if _writes_by_flag(rest, ("--output", "--compress-program", "--temporary-directory"), "oT"):
        return "write", "sort writes a file (-o, or temporaries under -T)"
    return "read", "sort reads and prints"


def _prove_uniq(rest: list[str]) -> tuple[str, str]:
    # `uniq [INPUT [OUTPUT]]`: a second operand is a file it writes. An option
    # value (`-f 2`) is counted as an operand too, which only errs toward refusal.
    if len([tok for tok in rest if not _is_flag(tok)]) >= 2:
        return "write", "uniq writes its second operand"
    return "read", "uniq reads and prints"


def _prove_tree(rest: list[str]) -> tuple[str, str]:
    if _writes_by_flag(rest, ("--output",), "o"):
        return "write", "tree '-o' writes a file"
    return "read", "tree reads the tree"


def _prove_curl(rest: list[str]) -> tuple[str, str]:
    if _writes_by_flag(
        rest,
        (
            "--output", "--remote-name", "--upload-file", "--dump-header",
            "--cookie-jar", "--trace", "--trace-ascii", "--trace-config",
            "--libcurl", "--etag-save", "--hsts", "--alt-svc", "--output-dir",
            "--stderr",
        ),
        "oOTDc",
    ):
        return "write", "curl writes a local file (-o/-O/-D/-c/--trace)"
    # a request with a body or a chosen method can change the far side, which is
    # not something this check can prove anything about
    if _writes_by_flag(rest, ("--data", "--json", "--form", "--request", "--upload-file"), "dFX"):
        return "unknown", "curl would send a request that can change the far side"
    return "read", "curl only fetches"


def _prove_date(rest: list[str]) -> tuple[str, str]:
    value_flags = frozenset({"-d", "--date", "-f", "--file", "-r", "--reference"})
    if _writes_by_flag(rest, ("--set",), "s"):
        return "write", "date '-s' sets the clock"
    if any(not tok.startswith("+") for tok in _operands(rest, value_flags)):
        # POSIX: a bare operand (`date MMDDhhmm`) sets the clock; `+FORMAT` is
        # the output format and only prints
        return "write", "a bare date operand sets the clock"
    return "read", "date prints the time"


def _prove_hostname(rest: list[str]) -> tuple[str, str]:
    if _writes_by_flag(rest, ("--file", "--boot", "--set"), "bF"):
        return "write", "hostname would set the name"
    if [tok for tok in rest if not _is_flag(tok)]:
        return "write", "hostname with a name sets it"
    return "read", "hostname prints the name"


def _prove_dmesg(rest: list[str]) -> tuple[str, str]:
    if _writes_by_flag(
        rest,
        ("--read-clear", "--clear", "--console-level", "--console-off", "--console-on"),
        "cCnDE",
    ):
        return "write", "dmesg would clear the buffer or change the console"
    return "read", "dmesg reads the kernel ring buffer"


_IP_VALUE_OPTS = frozenset({"-f", "--family", "-n", "--netns"})
_IP_READ_VERBS = frozenset({"show", "list", "ls", "get"})
_IP_WRITE_VERBS = frozenset(
    {
        "set", "add", "del", "delete", "flush", "change", "replace", "append",
        "prepend", "attach", "detach", "restore", "exec", "update", "monitor",
    }
)


def _prove_ip(rest: list[str]) -> tuple[str, str]:
    # `-b FILE` runs the commands in a file: the file is the program
    if any(tok in ("-b", "--batch", "-force") or tok.startswith("--batch=") for tok in rest):
        return "unknown", "ip '-b' runs the commands in a file this check cannot see"
    i = 0
    while i < len(rest) and _is_flag(rest[i]):
        i += 2 if rest[i] in _IP_VALUE_OPTS else 1
    words = [tok for tok in rest[i:] if not _is_flag(tok)]
    verb = words[1] if len(words) > 1 else None
    if verb is None or verb in _IP_READ_VERBS:
        return "read", "ip prints the state"
    if verb in _IP_WRITE_VERBS:
        return "write", f"ip '{verb}' changes the network state"
    return "unknown", f"ip '{verb}' is not a verb this check knows"


def _prove_ss(rest: list[str]) -> tuple[str, str]:
    if _writes_by_flag(rest, ("--kill", "--diag"), "KD"):
        return "write", "ss '-K' kills sockets and '-D' writes a file"
    return "read", "ss lists sockets"


_NVIDIA_WRITE = frozenset(
    {
        "-r", "--gpu-reset", "-rgc", "-lmc", "--lock-memory-clocks",
        "-lgc", "--lock-gpu-clocks", "--reset-gpu-clocks",
        "--reset-memory-clocks", "-pl", "--power-limit", "-pm",
        "--persistence-mode", "-e", "--ecc-config", "-ac",
        "--applications-clocks", "-rac", "--reset-applications-clocks",
        "-c", "--compute-mode", "-mig", "--mig", "--gpu-recovery",
    }
)


def _prove_nvidia_smi(rest: list[str]) -> tuple[str, str]:
    for tok in rest:
        if tok in _NVIDIA_WRITE or tok.startswith(("--set-", "--clear-", "--reset-", "--apply-")):
            return "write", f"nvidia-smi '{tok}' changes the GPU"
    return "read", "nvidia-smi prints the GPU state"


def _prove_file(rest: list[str]) -> tuple[str, str]:
    if _writes_by_flag(rest, ("--compile",), "C"):
        return "write", "file '-C' compiles a magic file"
    return "read", "file prints what a file is"


_PROOFS = {
    "git": _prove_git,
    "sed": _prove_sed,
    "find": _prove_find,
    "sort": _prove_sort,
    "uniq": _prove_uniq,
    "tree": _prove_tree,
    "curl": _prove_curl,
    "date": _prove_date,
    "hostname": _prove_hostname,
    "dmesg": _prove_dmesg,
    "ip": _prove_ip,
    "ss": _prove_ss,
    "nvidia-smi": _prove_nvidia_smi,
    "file": _prove_file,
}


def _classify_segment(seg: list[str]) -> tuple[str, str]:
    """Classify one command segment (no separators inside): (verdict, why)."""
    if not seg:
        return "read", "empty segment"
    # ">" = output redirect (quoted too, conservatively); "<" alone is read-only input
    for tok in seg:
        if ">" in tok:
            return "write", "it writes through a redirect (>)"
    prefix = 0
    while prefix < len(seg) and _is_assignment(seg[prefix]):
        prefix += 1
    if prefix == len(seg):
        return "read", "a variable assignment runs no program"
    if prefix:
        # `LD_PRELOAD=/x.so ls` runs `ls` only to the eye: a variable in front of
        # a program is a knob no argument grammar can see, so it is refused
        return "unknown", f"a variable in front of {seg[prefix]!r} hides what would run"
    name = seg[0]
    if "/" in name or "\\" in name:
        # path-invoked binary (./script.sh, /bin/..., .\x.exe): unprovable
        return "unknown", f"{name!r} is run by path, not by a name this check knows"
    proof = _PROOFS.get(name)
    if proof is not None:
        return proof(seg[1:])
    if name in _READ_ONLY_CMDS:
        return "read", f"'{name}' has no mode that writes"
    if name in _WRITE_CMDS:
        return "write", f"'{name}' is a write operation"
    return "unknown", f"'{name}' cannot be proven read-only"


def classify_command(command: str, posix: bool = True) -> tuple[str, str]:
    """Static read-only check for chat mode.

    Returns (verdict, detail) where verdict is "read", "write" or "unknown".
    "read" means THIS invocation is proved free of workspace side effects — by
    the grammar of the program it runs (see the two tables above), never by its
    name alone; the detail is the sentence that says why. Anything but "read"
    must be rejected in chat mode (default deny).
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
    index = 0
    for tok in tokens:
        if tok in _SEPARATORS:
            index += 1
            verdict, detail = _classify_segment(seg)
            if verdict != "read":
                return verdict, f"{detail} (segment {index})"
            seg = []
        else:
            seg.append(tok)
    verdict, detail = _classify_segment(seg)
    if verdict == "read":
        return "read", "read-only command"
    return verdict, detail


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
