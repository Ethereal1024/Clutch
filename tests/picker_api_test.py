"""The project picker's answers: what a name may be, "+ Folder", and Create.

Run: .venv/bin/python -m tests.picker_api_test

New Project is a create in a directory the user picked (POST /api/project/new):
the .clc's parent is the session's working directory, so the location is chosen
once, at creation. The picker therefore only needs to make folders, and this
suite pins the three things that can go wrong there:

  1. `valid_name` (agent/browsing.py) is the ONE name policy the picker's
     create row and mkdir share, so what the UI accepts is exactly what the host
     accepts: no separator, no control character, no "." or "..".
  2. POST /api/fs/mkdir makes one folder in the directory on screen, and
     "already exists" is answered as data (200 + error, like every other picker
     failure) rather than as an exception.
  3. POST /api/project/new refuses a path that is already a file: a create opens
     a new conversation, and the file it would have written over is an existing
     one (the reason the picker's Create row can be hit with a typed name that
     is already there — no stat stands between that button and the write).
"""

from __future__ import annotations

import json
import sys
import tempfile
import threading
from pathlib import Path
from urllib.parse import quote

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from agent.base import Broadcaster, RunState
from agent.browsing import valid_name
from agent.config import Config
from agent.core.project_lock import ProjectLock
from agent.project import is_project_path
from agent.server import build
from tests.testsupport import check, http_get, http_post


def _serve() -> tuple[str, object]:
    cfg = Config(host="127.0.0.1", port=0)
    state = RunState()
    srv = build(cfg, Broadcaster(), state)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return f"http://127.0.0.1:{cfg.port}", srv


def _post(base: str, url: str, body: dict | None = None) -> tuple[int, dict]:
    st, out = http_post(base + url, body)
    try:
        return st, json.loads(out)
    except ValueError:
        return st, {"raw": out}


def _get(base: str, url: str) -> tuple[int, dict]:
    st, out = http_get(base + url)
    try:
        return st, json.loads(out)
    except ValueError:
        return st, {"raw": out}


def name_policy() -> None:
    check(valid_name("notes") is None, "an ordinary name is a name")
    check(valid_name("notes 2.txt") is None, "spaces and dots are fine in a name")
    for bad, why in (
        ("", "empty"),
        ("   ", "blank"),
        (".", "dot"),
        ("..", "dot dot"),
        ("a/b", "separator"),
        ("a\\b", "backslash"),
        ("a\nb", "newline"),
        ("a\0b", "nul"),
    ):
        check(valid_name(bad) is not None, f"{why} is refused as a name")


def project_path_rule() -> None:
    """What a project IS — the same table tests/host-workspace.test.js asserts for
    the JS host, because both hosts answer the picker's payloads.

    This is the rule the page used to spell for itself, twice and inconsistently
    (fs-browser.ts case-sensitively, project.ts with `/i`), so the row the picker
    offered to open and the open that refused it could be two opinions about one
    path. Now it is `is_project_path`, and /api/fs/list, /api/fs/stat and
    /api/project/open all measure a path against this one function.
    """
    for name, want in (
        ("demo.clc", True),
        ("my.project.clc", True),
        ("Design.CLC", False),
        ("demo.clc.bak", False),
        (".clc", False),  # pathlib's suffix: a name's own leading dot is not an extension
        ("clc", False),
        ("notes.txt", False),
    ):
        check(is_project_path(name) is want, f"project path: {name!r} → {want}")
    check(is_project_path("/home/u/p/demo.clc") is True, "a whole path is measured by its last segment")
    check(is_project_path("/home/u/p.clc/demo") is False, "a .clc in the directory part does not make the entry one")


def mkdir_route(base: str) -> None:
    tmp = Path(tempfile.mkdtemp())
    st, got = _post(base, "/api/fs/mkdir", {"dir": str(tmp), "name": "notes"})
    check(st == 200, f"a new folder is 200 (got {st}: {got})")
    check(got["error"] is None, f"and reports no error: {got}")
    check(got["path"] == str(tmp / "notes"), f"answering the folder it made: {got['path']}")
    check((tmp / "notes").is_dir(), "the folder is on disk")

    st, got = _post(base, "/api/fs/mkdir", {"dir": str(tmp), "name": "notes"})
    check(st == 200, f"a name already taken is still 200 (got {st})")
    check("already exists" in (got["error"] or ""), f"answered as data: {got}")

    st, got = _post(base, "/api/fs/mkdir", {"dir": str(tmp), "name": "a/b"})
    check(st == 400, f"a name with a separator is 400 (got {st})")
    check("separator" in got.get("error", ""), f"and says why: {got}")

    st, got = _post(base, "/api/fs/mkdir", {"dir": str(tmp / "nope"), "name": "x"})
    check(st == 200, f"a directory that is not there is 200 (got {st})")
    check("no such directory" in (got["error"] or ""), f"with its own sentence: {got}")


def stat_route(base: str) -> None:
    """GET /api/fs/stat — the address bar's one question.

    The bar routes a typed path three ways (navigate / open / offer a create), so
    it asks the host what is there before it does any of them. An ABSENT path is
    the third answer, not a failure: while this route was missing from this host,
    typing a new .clc and pressing Enter answered 404 {"error": "not found"},
    which the picker showed as "Could not check path: not found" — and the create
    offer never appeared, so no new file could be made from the bar at all.
    """
    tmp = Path(tempfile.mkdtemp())
    (tmp / "here.clc").write_text("x", encoding="utf-8")

    st, got = _get(base, "/api/fs/stat?path=" + quote(str(tmp)))
    check(st == 200, f"a directory is 200 (got {st}: {got})")
    check(got.get("type") == "dir", f"and says it is one: {got}")

    st, got = _get(base, "/api/fs/stat?path=" + quote(str(tmp / "here.clc")))
    check(st == 200 and got.get("type") == "file", f"an existing file is a file: {got}")
    check(got.get("project") is True, f"and a .clc file is a PROJECT, in the host's own words: {got}")

    # `project` is the host's verdict and it rides along, because the page must not
    # spell the rule itself: it used to test the suffix in two places (one of them
    # case-insensitively), so a row the picker offered to open and the open that
    # refused it were two different opinions about the same path.
    (tmp / "here.txt").write_text("x", encoding="utf-8")
    (tmp / "folder.clc").mkdir()
    for path, kind, why in (
        (tmp / "here.txt", "file", "a file that is not a project at all"),
        (tmp / "folder.clc", "dir", "a DIRECTORY named like one: the suffix is not the whole answer"),
        (tmp, "dir", "the directory itself"),
    ):
        st, got = _get(base, "/api/fs/stat?path=" + quote(str(path)))
        check(
            st == 200 and got.get("type") == kind and got.get("project") is False,
            f"{why} is not a project ({got})",
        )

    st, got = _get(base, "/api/fs/list?path=" + quote(str(tmp)))
    entries = {e["name"]: e for e in got.get("entries") or []}
    check(
        entries.get("here.clc", {}).get("project") is True
        and entries.get("folder.clc", {}).get("project") is False
        and entries.get("here.txt", {}).get("project") is False,
        f"and a listing says the same thing about every row it draws ({entries})",
    )

    fresh = tmp / "not-yet.clc"
    st, got = _get(base, "/api/fs/stat?path=" + quote(str(fresh)))
    check(st == 200, f"an absent path is 200, never 404: the create offer ({got})")
    check(
        got.get("type") == "none" and got.get("error") is None,
        f"and absent is data in `type`, not an error: {got}",
    )
    check(
        got.get("path") == str(fresh),
        f"naming the path a create would produce (the offer splits it): {got}",
    )

    # a relative name means "under home", the same root the listing starts from —
    # so the answer a typed name gets and the directory it lands in cannot disagree
    st, got = _get(base, "/api/fs/stat?path=clutch-not-here-yet.clc")
    check(
        got.get("type") == "none" and got.get("path") == str(Path.home() / "clutch-not-here-yet.clc"),
        f"a relative name resolves under home: {got}",
    )

    # the create the offer leads to still works in that directory, and the answer
    # the bar was given names exactly the file the create writes
    st, got = _post(base, "/api/project/new", {"dir": str(tmp), "name": "not-yet.clc"})
    check(st == 200 and got.get("project") == str(fresh), f"the offered path is created: {got}")
    check(fresh.is_file(), "and the file is on disk where the offer said it would be")


def create_route(base: str) -> None:
    tmp = Path(tempfile.mkdtemp())
    kept = tmp / "kept.clc"
    original = "# clutch project v1\nname: kept\n---\n"
    with open(kept, "w", encoding="utf-8", newline="\n") as f:
        f.write(original)

    st, got = _post(base, "/api/project/new", {"dir": str(tmp), "name": "kept"})
    check(st == 409, f"an existing .clc is a 409 (got {st}: {got})")
    check(got.get("code") == "project_exists", f"the refusal carries the code: {got}")
    check(
        got.get("error") == "kept.clc already exists — open it instead",
        f"and says what to do instead: {got}",
    )
    check(
        kept.read_text(encoding="utf-8") == original,
        "the refused create left the .clc byte-for-byte alone",
    )

    # the name that is CHECKED is the name that is WRITTEN (with_suffix): a typed
    # "kept.txt" would have landed on kept.clc
    st, got = _post(base, "/api/project/new", {"dir": str(tmp), "name": "kept.txt"})
    check(
        st == 409 and got.get("code") == "project_exists",
        f"a name that only differs in extension is the same .clc: {got}",
    )
    check(kept.read_text(encoding="utf-8") == original, "and nothing was truncated for it either")

    # a refused create hands its lock back: the next attempt over the same path
    # is still "already exists", not "open in another window"
    st, got = _post(base, "/api/project/new", {"dir": str(tmp), "name": "kept"})
    check(got.get("code") == "project_exists", f"the refusal released the write lock: {got}")

    # the guard refuses a file, not a name: a free one still creates
    st, got = _post(base, "/api/project/new", {"dir": str(tmp), "name": "fresh"})
    check(st == 200, f"a free name still creates (got {st}: {got})")
    check(got.get("project") == str(tmp / "fresh.clc"), f"answering the path it created: {got}")
    fresh = tmp / "fresh.clc"
    check(fresh.is_file(), "the file is on disk")
    created = fresh.read_bytes()

    # asking again for the file that was just created: still the existence
    # answer, and still nothing written. A create never leaves a claim behind —
    # the lock belongs to a RUN, so the project it made is idle and free for any
    # window to pick up.
    st, got = _post(base, "/api/project/new", {"dir": str(tmp), "name": "fresh"})
    check(st == 409 and got.get("code") == "project_exists", f"the file it just made is still refused: {got}")
    check(fresh.read_bytes() == created, "and the open project was not truncated")
    check(not ProjectLock.inspect(str(fresh))["held"], "the refusal left no claim on the file")


def main() -> None:
    name_policy()
    project_path_rule()
    base, srv = _serve()
    try:
        mkdir_route(base)
        stat_route(base)
        create_route(base)
    finally:
        srv.shutdown()
        srv.server_close()
    print("picker_api_test: all checks passed")


if __name__ == "__main__":
    main()
