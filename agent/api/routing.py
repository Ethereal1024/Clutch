"""The URL surface: which path and method reaches which endpoint.

Nothing here does work; every branch is one line naming the endpoint it calls.
Kept apart from the implementations so the API's shape reads in one screen — a
new endpoint shows up here and in the endpoint list in agent/server.py's
module docstring, and nowhere else.
"""

from __future__ import annotations

from urllib.parse import parse_qs, urlparse

from ..build import version as build_version


class RoutingMixin:
    "Dispatch only: the URL table this API answers to."
    # ---- routing ----
    # Handlers raise on unexpected errors: ThreadingHTTPServer prints the full
    # traceback (handle_error) and closes the connection, exposing bugs loudly.

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path
        if path == "/api/health":
            # in_flight is what the supervisor's stale-session rule asks: a run
            # in flight is the child's own liveness evidence, so a window that
            # went silent (a phone in the background, its timers frozen) must
            # not cost an in-flight run its session.
            #
            # build names the release this SESSION came from, the way the
            # supervisor's own /api/health already does. A session on a remote
            # machine is installed from a pylibs release the phone chose, so the
            # two sides can be different builds — and a client that meets a
            # behaviour this build cannot produce must be able to say WHICH build
            # answered instead of guessing. "" when the build cannot be told.
            self._json({
                "ok": True,
                "in_flight": bool(self._state.busy),
                "build": build_version(),
            })
        elif path == "/api/events":
            params = parse_qs(parsed.query)
            # since=<byte offset>: the highest .clc offset this window has already
            # painted. Absent (or unusable) means "I have painted nothing", which
            # is the legacy replay=1; replay=0 is the legacy "the open NDJSON
            # stream already rendered it" and is kept for 0.1.18 clients.
            raw_since = (params.get("since") or [None])[0]
            try:
                since = max(0, int(raw_since)) if raw_since is not None else None
            except ValueError:
                since = None
            self._sse(
                (params.get("project") or [None])[0],
                (params.get("replay") or ["1"])[0] != "0",
                since,
            )
        elif path == "/api/history":
            self._history()
        elif path == "/api/log":
            # the byte-addressed log the host's loop drives (P2): the resident
            # window, plus the head of the open turn, plus the window's size
            self._log_get()
        elif path == "/api/declarations":
            # the data the HOST derives the tool surface from (P3-1): the
            # declaration files verbatim plus what only this machine knows
            self._decls_get()
        elif path == "/api/session":
            # the facts a host loop turn is assembled from (P1-4): mode, shell,
            # components prose, context window budget, and the project memory anchor
            self._session_get()
        elif path == "/api/workspace/tree":
            self._workspace_tree()
        elif path == "/api/workspace/checkpoints":
            self._workspace_checkpoints()
        elif path == "/api/fs/list":
            self._fs_list()
        elif path == "/api/fs/stat":
            # the address bar's one question: dir, file, or nothing yet (the
            # create offer). Absent is data here, never a 404.
            self._fs_stat()
        elif path == "/api/permission/trust":
            # what the far side HOLDS, asked rather than assumed. The page's copy
            # of the flag is what it paints before anyone answered; this is the
            # answer it paints after, and the one that decides whether an ask
            # auto-allows (RunState.trust_armed, read live by the gate).
            self._permission_trust_state()
        elif path == "/api/settings":
            self._settings_get()
        elif path == "/api/host":
            self._host_get()
        elif path == "/api/channel":
            self._channel_get()
        else:
            self._json({"error": "not found"}, status=404)

    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        if parsed.path == "/api/project/new":
            self._project_new()
        elif parsed.path == "/api/project/open":
            self._project_open()
        elif parsed.path == "/api/run/state":
            # the HOST's lease on the run slot (P2-3): claim/renew while it
            # drives a turn, release when the turn ends
            self._run_state()
        elif parsed.path == "/api/log":
            # one durable line, appended where the .clc lives: the host produced
            # the event, the execution layer stays the only writer of the file
            self._log_append()
        elif parsed.path == "/api/log/window":
            self._log_window()
        elif parsed.path == "/api/exec":
            # ONE tool call on this machine, permission judged here (P3/D3)
            self._exec()
        elif parsed.path == "/api/exec/cancel":
            # the same call's interrupt: Stop must reach a process still running
            self._exec_cancel()
        elif parsed.path == "/api/settings":
            self._settings_post()
        elif parsed.path == "/api/permission/respond":
            self._permission_respond()
        elif parsed.path == "/api/permission/trust":
            self._permission_trust()
        elif parsed.path == "/api/workspace/revert":
            self._workspace_revert()
        elif parsed.path == "/api/fs/mkdir":
            # the picker's "+ Folder": one folder, in the directory on screen
            self._fs_mkdir()
        elif parsed.path == "/api/workspace/rollback":
            self._workspace_rollback()
        elif parsed.path == "/api/channel":
            self._channel_post()
        else:
            self._json({"error": "not found"}, status=404)

    def do_DELETE(self) -> None:
        parsed = urlparse(self.path)
        if parsed.path == "/api/channel":
            self._channel_delete()
        else:
            self._json({"error": "not found"}, status=404)
