"""Window-based lazy .clc loading.

The model context is the WINDOW ``[cpr_start, file_end)``: everything from the
newest compaction line's start to the file end, and ONLY that. ``cpr_start`` is
a byte offset relative to the event region, persisted as a fixed-width line in
the .clc header, so opening materializes the window with one range read — no
tail scan, no index, O(1). Everything before cpr_start (already-summarized
history) stays on disk and is NEVER loaded into the log; the UI pages it on
demand via /api/history with a pure disk read that does not touch the resident
log, so history browsing is fully decoupled from the model context.

The whole design is BYTE-addressed — no index table, no event-sequence
numbering. Every read is a byte range (local fd seek / remote exec tail) —
O(1) positioned, never a full file scan — which is what makes the remote path
cheap: opening a big .clc over SSH transfers only the header plus the window.
"""

from __future__ import annotations

import bisect
import json
import os
import threading
from typing import Callable

from ..events import (
    DURABLE_TYPES,
    CompactionEvent,
    Event,
    _line_bytes,
    event_from_dict,
    event_to_json,
)
from ..tools.workspace import LocalWorkspace, Workspace
from .persist import append_jsonl

_SEPARATOR = "---"  # the .clc header separator (project/format.py: SEPARATOR)
# The marker the project-memory store used to write above its lines. Nothing
# writes it any more (the log IS the memory), but a .clc written by an older
# build still carries it, and a memory line that parsed as JSON would otherwise
# be read as an event. The reader shows those lines as notes (tools/recall.py).
_SECTION = "[memories]"


def parse_durable(text: str) -> list[Event]:
    """Parse raw .clc text back into durable events. Robust to the file's
    formatting quirks (BOMs, empty lines), like the range reader's parse."""
    events: list[Event] = []
    for line in text.splitlines():
        line = line.strip().lstrip("\ufeff")
        if not line or line.startswith(_SEPARATOR) or line.startswith(_SECTION):
            continue
        try:
            data = json.loads(line)
        except ValueError:  # a corrupt/mangled line is not an event
            continue
        # [memories] lines are valid JSON but not events; skip them
        if not isinstance(data, dict) or "type" not in data:
            continue
        ev = event_from_dict(data)
        if ev.type in DURABLE_TYPES:
            events.append(ev)
    return events


def _parse_with_offsets(raw: bytes, base_rel: int) -> list[tuple[int, Event]]:
    """Parse a byte range into (relative_offset, event) pairs; a range cut
    mid-line yields a mangled first/last line, which is dropped (JSON fails).
    Splitting on raw bytes keeps offsets exact across multibyte characters.
    """
    if not raw.endswith(b"\n"):
        raw = raw.rsplit(b"\n", 1)[0]  # drop a trailing line cut by the range end
    out: list[tuple[int, Event]] = []
    pos = 0
    for seg in raw.split(b"\n"):
        off = base_rel + pos
        pos += len(seg) + 1  # BYTES, exact
        if not seg or seg.startswith(_SEPARATOR.encode()) or seg.startswith(_SECTION.encode()):
            continue
        line = seg.decode("utf-8", "replace")
        stripped = line.strip()
        if not stripped:
            continue
        try:
            data = json.loads(line)
        except ValueError:  # mangled first line (range start mid-line) or a corrupt line
            continue
        if not isinstance(data, dict) or "type" not in data:
            continue
        ev = event_from_dict(data)
        if ev.type in DURABLE_TYPES:
            out.append((off, ev))
    return out


def _make_size(path, workspace: Workspace | None) -> Callable[[], int]:
    """The .clc's CURRENT byte size on the backend the reads go to.

    The reader is opened with a size, and that size is the file's whole truth at
    that moment. A log that FOLLOWS a file another session is appending to has to
    ask again (``LazyEventLog.catch_up``), and the answer must come from the same
    machine the reads do — a remote workspace's size is one cheap metadata call on
    the far host, never a guess from this one."""
    if workspace is not None and not isinstance(workspace, LocalWorkspace):
        return lambda: workspace.size(str(path))
    return lambda: os.path.getsize(path)


def _make_reader(path, workspace: Workspace | None) -> tuple[Callable[[int, int], bytes], int]:
    """Range reader for a .clc over local or remote (exec-bridge) storage;
    returns (read(lo, hi) -> bytes, total_bytes). Remote reads are byte-range
    execs, so opening a big .clc over SSH transfers only header + window.
    """
    if workspace is not None and not isinstance(workspace, LocalWorkspace):
        total = workspace.size(str(path))

        def read(lo: int, hi: int) -> bytes:
            return workspace.read_range(str(path), lo, hi)

        return read, total
    total = os.path.getsize(path)

    def read(lo: int, hi: int) -> bytes:
        # one open per range read: the project file must NOT stay locked for the
        # process lifetime (Windows refuses to rename/delete an open file, so a
        # held handle breaks moving/closing a project and the temp-dir cleanup
        # of tests). Reads happen at open (header + window) and per history page
        # — both rare, and a fresh handle can never observe a stale size.
        with open(path, "rb") as f:
            f.seek(lo)
            return f.read(hi - lo)

    return read, total


class LazyEventLog:
    """The event log over a byte-addressed .clc.

    Resident events are the window ``[cpr_start, event region end)``; older
    history stays on disk, paged by the UI. Compaction appends a summary line
    and slides cpr_start to it, collapsing the window to the new summary.
    """

    def __init__(
        self,
        path: str,
        read: Callable[[int, int], bytes],
        total: int,
        base: int,
        writer: Callable[[str, str], None] | None = None,
        cpr_start: int = 0,
        cpr_line_off: int = 0,
        write_at: Callable[[int, bytes], None] | None = None,
        size: Callable[[], int] | None = None,
    ) -> None:
        self._path = path
        self._read = read
        self._base = base  # event region start (absolute): the first durable line
        self._writer = writer
        self._write_at = write_at  # in-place header write (None = read-only / in-memory)
        self._size = size  # current byte size on disk (None = no file behind this log)
        self._cpr_line_off = cpr_line_off  # absolute offset of the header's cpr_start line
        self._file_bytes = total  # grows as events append
        self._events: list[Event] = []
        self._offsets: list[int] = []  # parallel: relative byte offsets (unique)
        self._cpr_start = 0  # window start (relative): the newest compaction line start
        # One writer's memory + disk update is one step: catch_up() must never
        # see a half-updated size (it would read the bytes it just accounted for
        # as somebody else's, or refuse the file it is itself writing).
        self._io_lock = threading.Lock()
        self._materialize_open(cpr_start)

    # ------------------------------------------------------------------ core

    @property
    def path(self) -> str:
        return self._path

    def _materialize_open(self, stored_cpr_start: int) -> None:
        """Open-time materialization: ONLY the window [cpr_start, end) is resident;
        earlier history stays on disk (opening a compacted file is one range read)."""
        # clamp a stale/out-of-range cpr_start to 0 (never lose a compaction summary)
        region_len = self._file_bytes - self._base
        self._cpr_start = stored_cpr_start if 0 <= stored_cpr_start <= region_len else 0
        # legacy file (no header cpr_start): derive the boundary from the newest
        # compaction line, else every open would re-summarize the whole history
        if not self._cpr_line_off and region_len > 0:
            from ..project import _last_compaction_rel  # project imports lazy at module load

            # whole starts at the region, so its offsets are already cpr_start-relative
            whole = self._read(self._base, self._file_bytes)
            self._cpr_start = _last_compaction_rel(whole, 0)
        window = self._read(self._base + self._cpr_start, self._file_bytes)
        for off, ev in _parse_with_offsets(window, self._cpr_start):
            self._events.append(ev)
            self._offsets.append(off)

    @classmethod
    def in_memory(cls) -> LazyEventLog:
        """An in-memory log: no file, no persistence. Serves as the scratch
        log for tests and as the Agent's default when no project is open."""
        return cls("", lambda lo, hi: b"", 0, 0)

    def append(self, event: Event) -> Event:
        if event.type in DURABLE_TYPES:
            with self._io_lock:
                off = self._file_bytes - self._base
                self._events.append(event)
                self._offsets.append(off)
                # Stamp the record's own offset on it, so the LIVE SSE frame carries
                # the same {offset, event} shape a replay does (agent/api/events.py).
                # Without it a window that painted these events as they streamed
                # cannot tell which of them a later replay has already shown it: the
                # replay restarts at the window start, so the whole transcript would
                # be painted a second time. A transient delta is never appended here,
                # so it keeps its bare frame (and is never replayed).
                event.log_offset = off  # type: ignore[attr-defined]
                self._file_bytes += _line_bytes(event)
                if self._path:
                    append_jsonl(self._path, event_to_json(event), self._writer)
        return event

    # ------------------------------------------------------------- catch-up

    def catch_up(self) -> list[tuple[int, Event]]:
        """Take in everything another writer appended since this log was opened.

        The resident log is a SNAPSHOT: at open it holds the window as the file
        was, and a line this log did not append itself — another window's run, a
        foreign compaction — is on disk but not here. That is invisible while the
        log is only READ, and it stops being invisible twice:

          * a session that takes the write claim must not carry on from a stale
            context: its next step would reason about a conversation with a hole
            in it, and its next append would land after lines it never saw;
          * a window FOLLOWING another session's run paints rows as they land,
            and the only place those rows exist is the file.

        So the claim (RunState.claim_run) and the follower (server.py's claim
        watch loop) both call this. Returns the pairs added, each stamped with
        the same ``log_offset`` a live append stamps on its own, so the caller can
        publish them exactly like its own appends and the renderer's watermark
        skips what it has painted already.

        A file that SHRANK is no longer this log's file (replaced, truncated by
        an editor, another conversation written at the same path). Its offsets
        cannot be continued from, so the log re-reads the file that is there now
        (_rematerialize) — and the callers that hand offsets out notice the
        shorter log themselves: api/events.py's `since`-past-the-end check
        answers the renderer with `resync`, which is what "start the pane over"
        means everywhere else.
        """
        with self._io_lock:
            if self._size is None:
                return []  # an in-memory log has no other writer
            try:
                size = self._size()
            except OSError:
                return []  # the file is gone: nothing to read, and a reload decides
            if size < self._file_bytes:
                self._rematerialize(size)
                return []
            new = self._read_new(size)
            self._refresh_cpr_start(size)
            # a foreign compaction slid the window in place: the records it slid
            # past leave the resident log (they stay on disk, paged by
            # /api/history, exactly as at open)
            if self._cpr_start:
                keep = bisect.bisect_left(self._offsets, self._cpr_start)
                if keep:
                    del self._events[:keep]
                    del self._offsets[:keep]
            return new

    def _read_new(self, size: int) -> list[tuple[int, Event]]:
        """Read and materialize the bytes appended since the last read — whole
        lines only. A writer mid-append leaves a partial line, and advancing to
        it would make the next catch_up parse a fragment as a record. Caller
        holds _io_lock."""
        if size <= self._file_bytes:
            return []
        start = self._file_bytes
        raw = self._read(start, size)
        cut = raw.rfind(b"\n")
        if cut < 0:
            return []  # nothing but a partial line so far
        raw = raw[: cut + 1]
        new = _parse_with_offsets(raw, start - self._base)
        for off, ev in new:
            ev.log_offset = off  # type: ignore[attr-defined]
            self._events.append(ev)
            self._offsets.append(off)
        self._file_bytes = start + len(raw)
        return new

    def _refresh_cpr_start(self, size: int) -> None:
        """Re-read the header's fixed-width cpr_start line.

        Compaction slides the model window by rewriting that one line IN PLACE
        (set_cpr_start), so the file's growth says nothing about it: a follower
        that only watched appends would keep the boundary of its own open time
        for good, and a claimant would reason over a window the other session had
        already collapsed. Caller holds _io_lock."""
        if not self._cpr_line_off:
            return  # a legacy header has no line to slide (derived at open)
        from ..project import _CPR_START_LINE_W, _parse_cpr_start, _read_line_at

        line = _read_line_at(self._read, self._cpr_line_off, size, _CPR_START_LINE_W)
        self._cpr_start = _parse_cpr_start(line)

    def _rematerialize(self, size: int) -> None:
        """Rebuild from the file that is at this path now (see catch_up): header,
        event region start, window boundary, and every resident record. What a
        reload would do, done in place so the callers keep their handle on one
        object. Caller holds _io_lock."""
        from ..project import (
            _CPR_START_LINE_W,
            _event_region_start,
            _find_cpr_line,
            _parse_cpr_start,
            _read_line_at,
        )

        head = self._read(0, min(size, 1 << 16))
        self._base = _event_region_start(head)
        cpr_line_off = _find_cpr_line(head)
        self._cpr_line_off = cpr_line_off or 0
        self._file_bytes = size
        self._events = []
        self._offsets = []
        stored = (
            _parse_cpr_start(_read_line_at(self._read, cpr_line_off, size, _CPR_START_LINE_W))
            if cpr_line_off is not None
            else 0
        )
        self._materialize_open(stored)

    def events(self) -> list[Event]:
        """All materialized durable events, in file order (the window)."""
        return list(self._events)

    def _pairs(self) -> list[tuple[int, Event]]:
        """(relative_byte_offset, event) in file order.

        The two lists are appended together on every materialize, so a length
        mismatch is a broken invariant rather than a caller error: it is said
        here, once, instead of by every reader. ``zip(..., strict=True)`` said
        the same thing and raised the same ValueError — it is just 3.10+, and
        this side runs on the declared floor of 3.8.
        """
        if len(self._offsets) != len(self._events):
            raise ValueError(
                f"{len(self._offsets)} offsets but {len(self._events)} events: "
                "the materialized log's two halves fell out of lockstep"
            )
        return list(zip(self._offsets, self._events))

    def items(self) -> list[tuple[int, Event]]:
        """Materialized (relative_byte_offset, event) pairs, in file order."""
        return self._pairs()

    # ------------------------------------------------------------- the window

    def cpr_start(self) -> int:
        """Window start (relative byte offset): the newest compaction line's
        start, or 0 for a compaction-free file."""
        return self._cpr_start

    def window_bytes(self) -> int:
        """Bytes of the model window [cpr_start, event region end)."""
        return (self._file_bytes - self._base) - self._cpr_start

    def last_compaction(self) -> CompactionEvent | None:
        """The most recent materialized CompactionEvent (or None)."""
        return next((e for e in reversed(self._events) if isinstance(e, CompactionEvent)), None)

    def set_cpr_start(self, off: int) -> None:
        """Slide the window start to a new boundary; persist it in the header's
        fixed-width line (in-place write keeps every other offset stable)."""
        if not 0 <= off <= (self._file_bytes - self._base):
            return  # defensive: never record a boundary outside the event region
        if self._path and self._write_at is not None and self._cpr_line_off:
            # no cpr_start line (0/None): never write there; boundary stays in memory
            self._write_at(self._cpr_line_off, f"cpr_start={off:010d}".encode("ascii"))
        self._cpr_start = off

    def event_start(self) -> int:
        """Absolute file offset where the event region starts — the byte just
        past the header's separator line.

        A whole-file reader (tools/recall.py) starts here: the header is the
        host's bookkeeping (name, model, ``cpr_start``), not the log, and it is
        one fixed-width line the reader would otherwise have to re-parse."""
        return self._base

    def file_bytes(self) -> int:
        """Total size of the file on disk — the whole log, not just the window.

        The window is what the MODEL may see; a reader that walks the log the
        user actually keeps (tools/recall.py) needs the byte total to bound its
        own ranges, and it must be the same number the reader trusts."""
        return self._file_bytes

    def read_raw(self, lo: int, hi: int) -> bytes:
        """Pure disk read of [lo, hi) of the WHOLE file — header included.

        The window is not involved: nothing here materializes events, touches
        ``cpr_start`` or touches the resident log, so a scan of a 30 MB log costs
        the bytes it reads and nothing else. ``lo``/``hi`` are absolute file
        offsets, and the read goes through the same reader the open used (a
        local fd seek, or one byte-range exec on a remote host)."""
        lo = max(0, lo)
        hi = min(hi, self._file_bytes)
        return self._read(lo, hi) if lo < hi else b""

    # ------------------------------------------------- history paging (decoupled)

    def read_page(self, lo: int, hi: int) -> list[tuple[int, Event]]:
        """Pure disk read of [lo, hi): parse durable events without touching the
        resident log (the UI's scroll-up history channel)."""
        lo = max(0, lo)
        hi = min(hi, self._file_bytes - self._base)
        if lo >= hi:
            return []
        return _parse_with_offsets(self._read(self._base + lo, self._base + hi), lo)

    # How far back a page may be widened to open on a turn boundary. A turn bigger
    # than this is left split: one page must never become the whole history.
    ALIGN_REACH = 4 * 1024 * 1024

    def aligned_start(self, lo: int, reach: int = ALIGN_REACH) -> int:
        """The offset a history page should START at so that its first record opens
        a turn: ``lo`` walked back to the nearest preceding ``user_message``.

        A page is a byte window (/api/history), and any byte window splits turns:
        the window the UI asks for is ~2 finished turns, while the median finished
        turn in a real project is ~278 KB (ui-fix.clc), so a cut lands in the middle
        of a turn about every time. What a split turn costs is not bytes, it is the
        renderer: the pane has to fold a region it never saw the head of, and when a
        later page finally brings that turn's task row the fold has to be reconciled
        (ui/js/auto-fold.js foldSegmentRows). Starting a page on a task row makes
        "a page of history" and "whole turns" the same unit.

        Returns ``lo`` unchanged when the window already opens on a task row, and
        when no task row is within ``reach`` bytes (a turn larger than the budget),
        so the bound holds.
        """
        lo = min(max(0, lo), self._file_bytes - self._base)
        # A window that already STARTS on a task row is aligned — and it usually
        # does: `lo` is the oldest rendered record's offset (ui/js/stream-events.js),
        # so every page after the first begins exactly on a record. Walking back from
        # there would hand the reader the turn BEFORE the one they asked for, on every
        # page, and the pages would grow turn by turn instead of holding their budget.
        head = _parse_with_offsets(
            self._read(self._base + lo, self._base + min(lo + 4096, self._file_bytes - self._base)),
            lo,
        )
        if head and head[0][0] == lo and head[0][1].type == "user_message":
            return lo
        floor = max(0, lo - reach)
        end = lo
        step = 64 * 1024
        while end > floor:
            start = max(floor, end - step)
            window = self._read(self._base + start, self._base + end)
            for off, ev in reversed(_parse_with_offsets(window, start)):
                if ev.type == "user_message":
                    return off
            end = start
            step *= 2
        return lo

    # ------------------------------------------------------- the open turn head

    def turn_start(self) -> int:
        """The offset that OPENS the turn still in progress: the first durable
        record after the newest ``final`` at or before the window start, or 0
        when the open turn is the file's first.

        Compaction happens DURING a turn, and it slides ``cpr_start`` past the
        line that opened that turn — its ``user_message``, the one thing that
        states what is being asked. The model window is therefore not enough for
        a reader that RESUMES the turn (the host's loop re-reads the log every
        step and answers the task from that head; agent/loop.py held the task in
        a variable instead, which the loop's no-state rule forbids). /api/log
        hands the window PLUS this head, and the fold answers ``task`` from it.

        The walk goes back only to that boundary — never to the whole history —
        and it reads in doubling byte chunks, so the common case (the turn
        started after the newest compaction) costs nothing at all: the answer is
        already resident.
        """
        items = self._pairs()
        for i in range(len(items) - 1, -1, -1):
            if items[i][1].type == "final":
                # the turn opens right after that final — or there is no open
                # turn at all, in which case the final's own offset is the end
                return items[i + 1][0] if i + 1 < len(items) else items[i][0]
        # nothing resident: the head is behind the window start
        end = self._cpr_start
        after = None  # first record after the chunk already walked, if any
        step = 64 * 1024
        while end > 0:
            start = max(0, end - step)
            chunk = self.read_page(start, end)  # a mid-line cut is dropped by the parser
            for i in range(len(chunk) - 1, -1, -1):
                if chunk[i][1].type == "final":
                    if i + 1 < len(chunk):
                        return chunk[i + 1][0]
                    return after if after is not None else chunk[i][0]
            if chunk:
                after = chunk[0][0]
            end = start
            step *= 2
        # no final anywhere before the window: this turn opens the file
        return after if after is not None else 0

