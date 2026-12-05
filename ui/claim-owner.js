// GENERATED FILE — do not edit; edit src/host/claim-owner.ts and run `npm run build:host`.
// source sha256: c4417dc74015414d962a370e7ee61163784c725ca291bd0a3106d4ebcbe46b14

"use strict";
// Whose lock is this? — asked of the two records that can answer it, and of
// nothing else.
//
// The .clc write claim is held by a SESSION (the agent child that opened the
// project), and since the lock record carries `session` (agent/server.py
// --session-id → project_lock.OWNER_FIELDS), "who holds this file" is a LOOKUP:
// the record names a session, and this client knows, for each of its tabs, which
// session it is bound to (host-core's windowBackends: slotKey → sessionId). If
// those two names meet, the lock is the client's own work. That is the whole of
// the question this module answers.
//
// It is deliberately blind to everything else the record contains:
//
//   * pid / claim_pid / start tick — a process is not a session. One session may
//     outlive the OS process that wrote the record (a restart, a supervisor
//     respawn) and one pid may host two of them. Identity by pid is what
//     `settleClaim` needs for a DIFFERENT question — "is the window that wrote
//     this record still alive, so its orphan lock may be reclaimed?" — asked of
//     this kernel, not of the client's own bookkeeping. Keeping the two
//     questions in two functions is the point: only one of them may ever free a
//     file.
//   * claim_host / hostname — where the claim was taken says nothing about who
//     took it, and a session of mine may run on a far machine.
//   * port — the truest-looking one, and the trap. `set_context` writes the
//     session's port and this client holds `sessionPort` too, so a port
//     comparison "works" today. But a port is a TRANSPORT address: when the
//     session dies the OS hands the number to the next listener, so a stale
//     record and a fresh session can share one. Comparing ports would say "mine"
//     about a stranger's lock (and hide the very reclaim that lock needs) some
//     day without any code changing. The id is the only field that stays
//     attached to the same session for its whole life.
//
// What it may say is exactly two things:
//
//   "mine"    — the record's session is bound to one of this client's slots.
//               The lock is this client's own work: not an orphan to reclaim,
//               and not "another window" to warn about. `slot` names which tab.
//   "unknown" — no record, or a record that names no session, or one this
//               client is not bound to. NOT "somebody else's": a client cannot
//               know that. The session may be one of its own from an earlier
//               run, a sibling tab in another process, a session that has not
//               been introduced yet (the binding frame arrives AFTER the lock is
//               taken), or a genuinely foreign window. Three of those four are
//               not strangers, and the fourth is not this client's to name — so
//               it says it has not been told, and the caller paints "not heard",
//               never "another window is running" (the pill this whole reform
//               exists to remove).
//
// A pure function: no fs, no /proc, no network, no clock. The caller projects
// its own state in (`known`) and gets an answer it can test.
Object.defineProperty(exports, "__esModule", { value: true });
// known: one entry per live binding — {session, slot, winId?}. Built by the
// caller from windowBackends; this module never learns that shape, so a second
// store of "which session is mine" cannot grow here.
//
// One session per entry is the invariant of the caller's store; if two slots
// somehow name the same session the first wins, because the answer to "is it
// mine" is the same either way and the slot is only a label.
function claimOwner(record, known = []) {
    const rec = record && typeof record === "object" ? record : null;
    const session = rec && typeof rec.session === "string" && rec.session ? rec.session : "";
    if (!session)
        return { holder: "unknown", session: null, slot: null };
    const list = Array.isArray(known) ? known : [];
    for (const entry of list) {
        if (!entry || typeof entry !== "object")
            continue;
        if (entry.session !== session)
            continue;
        return { holder: "mine", session, slot: typeof entry.slot === "string" ? entry.slot : "" };
    }
    // The record's own word is echoed back with the doubt: a caller may show
    // "held by session ab12cd" (the record said so), it just may not conclude
    // anything about whose that is.
    return { holder: "unknown", session, slot: null };
}
module.exports = { claimOwner };
