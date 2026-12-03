"""Discriminated-union event protocol.

Events are the single source of truth: session log, GUI rendering and context
derivation all come from the event stream. Borrows the LLMEvent idea from opencode
and the kind/id/timestamp discriminated-union pattern from OpenHands.
"""

from __future__ import annotations

import json
import time
import uuid
from dataclasses import asdict, dataclass, field
from typing import Any


def _new_id() -> str:
    return uuid.uuid4().hex[:12]


def _now() -> float:
    return time.time()


def _line_bytes(event: Event) -> int:
    """UTF-8 byte length of the event's JSONL line as append_jsonl writes it
    (``event_to_json(event) + "\\n"``) — the unit the durable byte offsets are
    accumulated in, matching the .clc layout on disk."""
    return len((event_to_json(event) + "\n").encode("utf-8"))


@dataclass
class Event:
    type: str
    timestamp: float = field(default_factory=_now)
    id: str = field(default_factory=_new_id)


@dataclass
class UserMessageEvent(Event):
    type: str = "user_message"
    content: str = ""
    # The loop's own note to the model — an empty reply, a truncated one — is
    # written as a user turn because that is the seat the model reads it from,
    # but it is not something the USER typed: it must not become a task row, a
    # rollback anchor or a turn's opening message. `note` names the fact
    # ("empty_response", "max_tokens") so every reader knows what it has without
    # recognising the prose; "" is a task the user wrote.
    note: str = ""


@dataclass
class StepStartEvent(Event):
    type: str = "step_start"


@dataclass
class TextDeltaEvent(Event):
    type: str = "text_delta"
    content: str = ""


@dataclass
class ReasoningDeltaEvent(Event):
    """Streamed thinking tokens (DeepSeek reasoning_content). Displayed as a
    distinct 'thinking' block so the user sees the model working."""

    type: str = "reasoning_delta"
    content: str = ""


@dataclass
class AssistantMessageEvent(Event):
    type: str = "assistant_message"
    content: str = ""
    tool_calls: list[dict[str, Any]] = field(default_factory=list)  # [{id,name,arguments}]
    reasoning: str = ""  # thinking content, must be passed back to DeepSeek


@dataclass
class ToolCallEvent(Event):
    type: str = "tool_call"
    name: str = ""
    arguments: str = ""  # raw JSON string
    tool_call_id: str = ""
    # The tool's presentation declaration (catalog.DEFAULTS filled in): the host
    # renders tools it did not design, so how a call LOOKS is the component's
    # own statement, carried here rather than looked up by the UI, which knows
    # no tool name. Durable, because a replayed session must render the same way.
    ui: dict[str, Any] = field(default_factory=dict)
    # The argument this call named a FILE in, when the tool's declaration puts it
    # under a policy that judges a path (registry.WATCHED_ACCESS); "" otherwise.
    # Carried durably for the same reason as `ui`: the host derives its
    # post-compaction context from events alone (core.context._recent_working_files),
    # and WHICH argument holds the path is the tool's own declaration, never a
    # tool name hardcoded in that reader.
    path_arg: str = ""


@dataclass
class ToolCallDeltaEvent(Event):
    """Streamed tool-call argument chunks (live display only, never persisted).

    Mirrors text_delta: the model's tool-call arguments arrive as a stream of
    deltas while it generates them; the final ToolCallEvent carries the complete
    arguments. The UI renders these live so the user watches e.g. a write_file
    content being produced instead of waiting for the finished result."""

    type: str = "tool_call_delta"
    tool_call_id: str = ""
    name: str = ""  # set on the first (start) delta only
    delta: str = ""
    ui: dict[str, Any] = field(default_factory=dict)  # the call's presentation block


@dataclass
class ToolResultEvent(Event):
    type: str = "tool_result"
    tool_call_id: str = ""
    content: str = ""  # model-visible content
    is_error: bool = False
    diff: str = ""  # unified diff (UI display only, not model-visible)


@dataclass
class StateUpdateEvent(Event):
    """State machine: idle / running / waiting / finished / error."""

    type: str = "state_update"
    key: str = "execution_status"
    value: str | bool = ""
    # Set on the status frame of a connect: whether the project this stream
    # watches was OPENED as a viewer in this session (a file this window may
    # never write). None means "no answer to report" (the frame is about another
    # window's project, or there is no project at all), so the window leaves its
    # badge alone. A reconnect used to carry no answer to this at all, which left
    # a window that once fell back to read-only wearing that badge forever.
    read_only: bool | None = None
    # Whether ANOTHER session is running this project right now — the other
    # reason a view is read-only, and a temporary one: it ends with the other
    # session's run, and this very window may then send again. Same None rule as
    # read_only. Reported on the status frame of a connect and, as a
    # key="running_elsewhere" frame, on every change while the stream is open.
    running_elsewhere: bool | None = None
    # WHO claims it, in the holder's own words (project_lock.owner_summary), set
    # whenever running_elsewhere is true: the holding process, the machine that
    # process runs on, and the start tick that names it.
    #
    # It travels to the page because this host is not always the machine that can
    # answer for the claim. A session a far host started for a client behind a
    # tunnel records the CLIENT's window (claim_host/claim_pid/claim_start) and
    # can never see that process — so a claim whose window is gone stays held, and
    # the project stays read-only for every window in the world, until the one
    # machine that can prove it gone says so (lock_reconcile.reclaim/witnessed).
    # That machine is the client, and the page is where its kernel's answer is
    # available (ui/src/host/host-core.ts settleClaim). None = the holder left no
    # record (an older build): doubt, and nobody may reclaim on it.
    claim_owner: dict[str, Any] | None = None


@dataclass
class FinalEvent(Event):
    type: str = "final"
    status: str = ""  # completed / aborted / error
    summary: str = ""


@dataclass
class PermissionRequestEvent(Event):
    type: str = "permission_request"
    request_id: str = ""
    tool: str = ""
    args_repr: str = ""
    reason: str = ""


@dataclass
class CompactionEvent(Event):
    """Rolling summary produced when the conversation nears the context limit.
    Everything before it is summarized into ``summary`` and omitted from the
    derived context (derive_messages injects the summary as the head).

    The context window is ``[cpr_start, file_end)``: cpr_start is persisted in
    the .clc HEADER (the start of the newest compaction line), so the window
    boundary is a header read, not a scan. The event line itself carries only
    the summary — no boundary fields."""

    type: str = "compaction"
    summary: str = ""


@dataclass
class CompactionDeltaEvent(Event):
    """Live progress of an in-flight compaction summary (transient, not durable):
    how many characters of the new summary have streamed in so far, and a final
    done=True when the compaction aborts/fails so the UI never hangs on the
    live progress block."""

    type: str = "compaction_delta"
    chars: int = 0
    done: bool = False
    note: str = ""  # status override (e.g. "connection lost — retrying"); live display only


@dataclass
class LlmRetryEvent(Event):
    """Transient notice that an LLM stream attempt failed (network drop / read
    timeout while consuming the SSE body) and the client is reconnecting with
    backoff. Purely for live UI display — never persisted, never replayed; the
    next streamed delta is the signal that the retry landed.

    ``discard`` is set when the attempt had ALREADY streamed part of its answer
    before it died: not one byte of that is durable state, so the consumer has to
    drop it (the loop clears its accumulators, the UI removes the live blocks) or
    the retried answer would duplicate it on screen."""

    type: str = "llm_retry"
    attempt: int = 0  # the retry about to run (1-based)
    max_retries: int = 0  # total attempts configured on the client
    discard: bool = False  # the dead attempt already streamed output: drop it
    message: str = ""  # human text ("Request timed out. — retrying (1/3)")


EVENT_TYPES: dict[str, type] = {
    cls.type: cls
    for cls in [
        UserMessageEvent,
        StepStartEvent,
        TextDeltaEvent,
        ReasoningDeltaEvent,
        AssistantMessageEvent,
        ToolCallEvent,
        ToolCallDeltaEvent,
        ToolResultEvent,
        StateUpdateEvent,
        FinalEvent,
        PermissionRequestEvent,
        CompactionEvent,
        CompactionDeltaEvent,
        LlmRetryEvent,
    ]
}


def event_to_json(event: Event) -> str:
    return json.dumps(asdict(event), ensure_ascii=False)


def event_from_dict(data: dict[str, str]) -> Event:
    cls = EVENT_TYPES.get(data["type"])
    if cls is None:
        raise ValueError(f"unknown event type: {data.get('type')}")
    fields = {k: v for k, v in data.items() if k in cls.__dataclass_fields__}
    return cls(**fields)


# Only final/durable events persist to .clc; streaming deltas never touch disk
DURABLE_TYPES = {"user_message", "assistant_message", "tool_call", "tool_result", "final", "compaction"}


def event_text(ev: Event, limit: int | None = None) -> str:
    """One durable event as the text a READER of the log sees.

    The one projection both readers of a stored session share: the compaction
    transcript (core/compaction.py, whose summarizer reads the window as text)
    and the project-log reader the model drives (`grep_memory` / `read_memory`,
    tools/recall.py). A line of the .clc is rendered as ITSELF here — the tool
    calls an assistant turn made are their own `tool_call` records, so they are
    not repeated inside the assistant_message that precedes them.

    ``limit`` caps one event's BODY (a tool result of a thousand lines, a whole
    file read) and says so where the cut happened; the marker is part of the
    text, never a silent trim. Empty events render "" and the caller decides
    whether an empty line is worth showing.
    """
    if isinstance(ev, UserMessageEvent):
        return f"[User]: {_clip(ev.content, limit)}"
    if isinstance(ev, AssistantMessageEvent):
        parts = []
        if ev.content:
            parts.append(f"[Assistant]: {_clip(ev.content, limit)}")
        if ev.reasoning:
            parts.append(f"[Assistant reasoning]: {_clip(ev.reasoning, limit)}")
        return "\n".join(parts)
    if isinstance(ev, ToolCallEvent):
        return f"[Assistant tool call]: {_clip(f'{ev.name}({ev.arguments})', limit)}"
    if isinstance(ev, ToolResultEvent):
        return f"[Tool result]: {_clip(ev.content, limit)}"
    if isinstance(ev, CompactionEvent):
        return f"[Compaction summary]: {_clip(ev.summary, limit)}"
    if isinstance(ev, FinalEvent):
        return f"[Final]: {_clip(ev.summary or ev.status, limit)}"
    return ""


def _clip(text: str, limit: int | None) -> str:
    """``text``, cut at ``limit`` characters with a marker when it was cut."""
    if limit is None or len(text) <= limit:
        return text
    return text[:limit] + "\n[truncated]"
