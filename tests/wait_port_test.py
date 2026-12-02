"""The banner wait: it ends with the CHILD, not with the clock.

Run: .venv/bin/python -m tests.wait_port_test

agent/procmgr/supervise.py's wait_port() reads a child's stdout for the line that
carries its port. Three things can happen and they used to collapse into one
`None` after waiting out `start_timeout_s` in every case: the child never starts
(a missing library, a bad argument, an interpreter that is not there), the child
starts but says something else, the child is merely slow. The first of those is
the one that matters — a session that died at once was reported 30s later as
"slow", so the reader went looking for a slow machine instead of at an exit
status the caller was already holding.

What is pinned here is the split, in both halves:
  - wait_port returns as soon as the child exits, without waiting out its timeout
  - a banner that was already printed still wins over the exit
  - a child that is alive and silent still gets its whole timeout (that one IS
    slowness), and the process is still there for the caller to judge
  - the fact the CALLER judges by is the one these tests read: `proc.poll()`
"""

from __future__ import annotations

import re
import subprocess
import sys
import time

from agent.procmgr.supervise import wait_port
from tests.testsupport import check

BANNER = re.compile(r"banner: port (\d+)")
SLOW = 30.0  # the production default; case 1 must not spend it


def _spawn(code: str) -> subprocess.Popen:
    """One child, wired exactly like ProcessSupervisor.spawn wires it: its
    stderr folded into the stdout we read, in its own session."""
    return subprocess.Popen(
        [sys.executable, "-c", code],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        start_new_session=True,
    )


def check_banner_wins() -> None:
    """The happy path, and the one race that would be a regression: a child that
    prints its banner and exits at once must still hand its port over — the
    port is queued before the exit is noticed, or it is thrown away."""
    proc = _spawn("print('banner: port 43117', flush=True)")
    try:
        t0 = time.monotonic()
        port = wait_port(proc, BANNER, SLOW)
        elapsed = time.monotonic() - t0
        check(port == 43117, f"the banner's port comes back ({port!r})")
        check(elapsed < 5, f"a printed banner answers at once ({elapsed:.2f}s)")
    finally:
        proc.stdout.close()
        proc.wait()


def check_dead_child_answers_now() -> None:
    """THE regression: a child that dies immediately is answered immediately.

    Before, the reader thread ended with the pipe and nothing looked at `proc`,
    so this waited the full `start_timeout_s` and then said "never printed its
    port" — the wrong sentence, thirty seconds late."""
    proc = _spawn("raise SystemExit(3)")
    try:
        t0 = time.monotonic()
        port = wait_port(proc, BANNER, SLOW)
        elapsed = time.monotonic() - t0
        check(port is None, "a child that exited printed no port")
        check(elapsed < 10, f"the wait ends with the child, not with the timeout ({elapsed:.2f}s)")
        # the two facts the caller tells apart: this one EXITED, and its own
        # status says why — never infer "slow" from the clock
        check(proc.poll() is not None, "the caller's poll() says the child is gone (not slow)")
        check(proc.returncode == 3, f"and it carries the child's own status ({proc.returncode})")
    finally:
        proc.stdout.close()
        proc.wait()


def check_silent_child_gets_its_timeout() -> None:
    """A child that is alive and says nothing keeps its whole budget: that is
    slowness, and it must NOT be answered early — the supervisor's 30s exists
    for a onefile unpacking on a slow machine, and a child that is still working
    is not a failure yet."""
    proc = _spawn("import time\nprint('warming up', flush=True)\ntime.sleep(30)")
    try:
        t0 = time.monotonic()
        port = wait_port(proc, BANNER, 0.6)
        elapsed = time.monotonic() - t0
        check(port is None, "a child that never names its port answers None")
        check(elapsed >= 0.55, f"it waited its whole budget ({elapsed:.2f}s)")
        check(elapsed < 5, f"and no longer than that ({elapsed:.2f}s)")
        check(proc.poll() is None, "the caller's poll() says the child is ALIVE: late, not dead")
    finally:
        proc.kill()
        proc.stdout.close()
        proc.wait()


def main() -> int:
    check_banner_wins()
    check_dead_child_answers_now()
    check_silent_child_gets_its_timeout()
    print("\nall passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
