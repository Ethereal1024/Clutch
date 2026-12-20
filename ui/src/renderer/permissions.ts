// the permission prompt and the trust countdown
//
// A guarded tool call is answered here on purpose, including the arming
// countdown that stops a stray keypress from granting trust.
//
// This file is a MODULE: what it uses, it imports above; what the others use,
// it exports. ui/build-renderer.js bundles the whole renderer (entry boot.ts,
// whose imports are the old page order) into ui/renderer.js, because Electron
// loads the page over file://, where Chromium refuses module scripts.

import { apiFetch, resolveApiBase } from "./app";
import { els } from "./els";
import { $ } from "./dom";
import { closeModal, openModal } from "./settings";
import { state } from "./state";
import { setStatus } from "./stream-view";
import { extractCommand, otherArgs } from "./tool-render";

// ---- permission confirm ----
export const permModal = $("#perm-modal");
export let pendingPerm = null;
// asks this window has already answered: an ask is re-announced while it waits
// and re-delivered on every (re)connect (agent/core/permission.py REANNOUNCE_S,
// agent/api/events.py) — a copy arriving after the verdict must not re-open a
// prompt the user already answered, and one already on screen is rendered in
// place, never as a second dialog (or a restarted trust countdown)
export const answeredPerm = new Set();
// ...and the marks are per RUN, not per page. A request_id belongs to the run
// whose gate minted it (agent/core/permission.py), and a run's ids are dead the
// moment it ends. Hosts that predate this fix numbered asks from 1 in EVERY run, so
// a page-lifetime mark swallowed the next run's first prompt: the frame returned
// early, no dialog ever appeared, and the run stayed blocked on an answer nobody
// could give until Stop. The stream calls this at every run boundary
// (stream-events.ts), so a copy of a LIVE ask is still deduped while an id
// the run that just ended used can never mute a new one.
export function forgetAnsweredPerm() {
  if (answeredPerm.size) answeredPerm.clear();
}
export function openPerm(ev) {
  if (answeredPerm.has(ev.request_id)) return;
  if (pendingPerm && pendingPerm.request_id === ev.request_id) return;
  pendingPerm = ev;
  // the reason as the gate wrote it. agent/core/permission.py writes a sentence
  // ("denied by permission rules", "sandbox escape requires user approval") and
  // never appends the args — those are painted in their own box below, from
  // args_repr, in full. A truncated args tail an older backend still sends is
  // shown as it arrived: the page echoes what the user is being asked, it does
  // not silently edit the gate's answer.
  const reason = ev.reason || "";
  $("#perm-tool").textContent = `Tool: ${ev.tool} — ${reason}`;
  const argsEl = $("#perm-args");
  let txt = ev.args_repr || "";
  let isJson = false;
  // the payload is unwrapped generically: a command-shaped one shows as the
  // command the user is being asked about, anything else as formatted JSON
  const cmd = extractCommand(txt);
  if (cmd !== null) {
    // the arguments the call set beside its command (a deadline) are part of
    // what the user is being asked about: unwrapping must not hide them
    const rest = otherArgs(txt);
    txt = "$ " + cmd + (rest ? "\n" + rest : "");
  } else { try { txt = JSON.stringify(JSON.parse(txt), null, 2); isJson = true; } catch (e) {} }
  argsEl.textContent = "";
  if (typeof hljs !== "undefined" && isJson) {
    const code = document.createElement("code");
    code.className = "language-json";
    code.textContent = txt;
    argsEl.appendChild(code);
    try { hljs.highlightElement(code); } catch (e) {}
  } else {
    argsEl.textContent = txt;
  }
  openModal(permModal);
  setStatus("waiting");
  if (trustArmed()) startTrustCountdown(); // armed: the prompt answers itself in 10s
}
export function closePerm() {
  // respond immediately (the agent is blocked); only the visual close animates
  stopTrustCountdown(); // any close (allow/deny/stale final) kills the clock
  closeModal(permModal);
  pendingPerm = null;
}
export async function respondPerm(allow) {
  if (!pendingPerm) return;
  const ev = pendingPerm;
  closePerm();
  // the verdict is given HERE, not when the POST lands: a re-announced copy of
  // the ask racing it must never re-open a prompt the user just answered. A
  // transport failure takes the mark back below and puts the prompt back up.
  answeredPerm.add(ev.request_id);
  setStatus("running");
  try {
    await apiFetch("/api/permission/respond", {
      method: "POST",
      body: { request_id: ev.request_id, allow },
    });
  } catch (e) {
    // core/permission.py blocks the agent on this verdict and has NO timeout, so a
    // reply the backend never heard hangs the run for good with the prompt already
    // gone.
    //
    // Three cases:
    //
    // 1. e.status is set  → the backend DID receive the request and rejected it
    //    ("request not found or already resolved", "no pending permission request",
    //    etc.). The gate is gone; retrying or re-showing the prompt achieves nothing.
    //    Surface a brief warning so the user knows the turn is stuck, and stop.
    //
    // 2. e.code === "no_backend" → apiFetch refused before even sending because
    //    apiBase is null (tunnel dropped while the user was answering). The gate is
    //    still waiting on the server. Wait for the base to come back, then retry the
    //    POST once — silently, without re-showing the prompt the user already answered.
    //
    // 3. Any other network error (Failed to fetch, AbortError, DOMException) →
    //    same as (2): the backend is unreachable. Wait for the base and retry once.
    //    If the retry also fails, fall back to re-showing the prompt so the user can
    //    try again once connectivity is restored.
    console.error("[permission] verdict not delivered", e);
    if (e && e.status) {
      // Gate is gone on the server side — do not loop.
      setStatus("idle");
      console.warn("[permission] gate expired or already resolved; turn may be stuck");
      return;
    }
    // Network / no-base error: wait for the backend URL, then retry once silently.
    try {
      const base = await resolveApiBase();
      if (!base) throw new Error("no base after wait");
      await apiFetch("/api/permission/respond", {
        method: "POST",
        body: { request_id: ev.request_id, allow },
        base,
      });
      // Retry succeeded — verdict delivered, stay in running state.
    } catch (e2) {
      // Retry also failed. If the server now says the gate is gone, stop silently.
      // Otherwise put the prompt back so the user can answer once the connection
      // is stable — but clear the answered mark first so openPerm lets it through.
      if (e2 && (e2 as any).status) {
        setStatus("idle");
        console.warn("[permission] gate expired on retry; turn may be stuck");
        return;
      }
      answeredPerm.delete(ev.request_id);
      openPerm(ev);
    }
  }
}
$("#perm-allow").addEventListener("click", () => respondPerm(true));
$("#perm-deny").addEventListener("click", () => respondPerm(false));

// Enter answers Allow. The agent is BLOCKED on this verdict and this prompt is
// the only way to answer it, so the key a user presses by reflex must be the
// permissive one — and nothing else may answer for them: this modal takes no
// backdrop dismiss (a click outside the box used to mean DENY), so a stray
// press can only ever allow, never reject a permission request.
export function permKey(e) {
  if (e.key !== "Enter" || e.isComposing || !pendingPerm) return false;
  if (e.ctrlKey || e.metaKey || e.altKey) return false; // those are the task box's shortcuts
  e.preventDefault(); // a focused Deny button must not take the key too
  respondPerm(true);
  return true;
}
document.addEventListener("keydown", permKey);

// ---- trust mode: permission prompts auto-allow after a short countdown ----
// The COUNTDOWN THAT DECIDES lives on the far side, in the gate that owns the
// ask (agent/core/permission.py TRUST_COUNTDOWN_S, armed here by
// POST /api/permission/trust): a page in the background is FROZEN — Android
// stops the WebView and every timer in it — so a countdown kept only here
// paused with the page and left the run blocked on a prompt whose answer was
// already armed. What lives here is the label on the button (a WALL-CLOCK
// deadline, so a page that comes back paints the truth instead of the seconds
// it was frozen for) and the arming of that far-side clock. Expiry takes the
// same respondPerm(true) path as clicking Allow, so a visible page still
// answers its own prompt first; the far side's expiry is the backstop for a
// page that is not running, and a copy of the ask arriving after either verdict
// is swallowed by the answered marks above.
export const TRUST_COUNTDOWN_S = 10; // keep in step with agent/core/permission.py
export let trustTimer = null;
export let trustDeadline = 0; // wall-clock ms at which an armed prompt allows

export function trustArmed() {
  return localStorage.getItem("clutch_trust_all") === "1";
}

// Paint the toggle from ONE value, and nothing else. This is split out of
// setTrustArmed because two different people can change the flag: the user of this
// page (which is also a claim to push), and the session itself — another window on
// the same session moved it, or the push never landed. Only the user has anything
// to push; the session's answer is merely painted (see adoptTrustFromHost).
function paintTrustState(on: boolean) {
  localStorage.setItem("clutch_trust_all", on ? "1" : "0");
  els.trust.classList.toggle("trust-on", on);
  els.trust.title = on
    ? `trust mode ON — prompts auto-allow after ${TRUST_COUNTDOWN_S}s unless denied. Click to disable.`
    : `trust mode OFF — every prompt waits. Click to auto-allow after ${TRUST_COUNTDOWN_S}s.`;
  paintTrustBtn();
}

// What the SESSION holds, asked of it. This is the value that decides — the gate
// counts down on RunState.trust_armed, not on this page — so it is also the value
// the button must paint. `null` means nobody answered: no session, an older agent
// with no GET for it, a road that failed. No answer is not a value; the copy stays
// exactly what it was.
async function trustOnHost(base: string): Promise<boolean | null> {
  try {
    // bounded well below apiFetch's 30s: this is a correction to a paint, not a
    // step anyone is waiting on, and a silent session must not hold it open
    const answer = await apiFetch("/api/permission/trust", { base, timeout: 5000 });
    return answer && typeof answer.armed === "boolean" ? answer.armed : null;
  } catch (e) {
    return null;
  }
}

// Paint what the session holds, when the session answered and the copy disagrees.
// The button describes the session this window is ON, so that is the one asked;
// the other tabs' sessions are armed by the same push.
export async function adoptTrustFromHost(base: string = state.apiBase) {
  if (!base) return;
  const armed = await trustOnHost(base);
  if (armed === null || armed === trustArmed()) return;
  paintTrustState(armed);
  // the flag a prompt is counting down on just moved under it: follow it here too
  if (!armed) stopTrustCountdown();
  else if (pendingPerm) startTrustCountdown();
}

// Mirror the armed flag to the backend, which is what actually counts down.
// Best effort by design: a push that cannot land (no backend yet, a session
// being replaced) costs nothing, because the page's own clock still answers a
// visible prompt and the next (re)connect pushes again (sse-stream.ts).
export async function pushTrustArmed() {
  // Every claimed session counts down its own prompts, so an arm applies to all
  // of them — a background tab's ask must not auto-allow because only the
  // visible tab was told. (The active base is included even before it is on a
  // tab: the welcome screen claims the default slot.)
  const bases = new Set<string>();
  if (state.apiBase) bases.add(state.apiBase);
  for (const t of state.tabs) if (t.base) bases.add(t.base);
  if (!bases.size) return; // no session to arm: the connect below pushes it
  await Promise.all(
    [...bases].map((base) =>
      apiFetch("/api/permission/trust", { method: "POST", body: { armed: trustArmed() }, base }).catch(
        (e) => console.warn("[trust] could not mirror the armed flag to the backend", e)
      )
    )
  );
  // The push is a claim about the far side, and the far side is what decides: ask
  // what landed and paint THAT. A push that did not take (the session was replaced
  // under this window, another window pushed after us) used to leave the button
  // showing a mode nothing was in — 🛡 Trusted over prompts that were all waiting,
  // or the reverse, which is the one with teeth.
  await adoptTrustFromHost();
}

export function paintTrustBtn() {
  els.trust.textContent = trustArmed() ? "🛡 Trusted" : "🛡 Trust";
}

export function setTrustArmed(on) {
  paintTrustState(on);
  pushTrustArmed(); // arm the far-side clock too: it is the one that keeps ticking
  if (!on) stopTrustCountdown();
  else if (pendingPerm) startTrustCountdown(); // arming mid-prompt starts the clock now
}

// one countdown tick: paint what is left of the WALL-CLOCK deadline and either
// schedule the next or answer. Reading the clock each time (instead of counting
// ticks down) is what makes a thawed page honest: a timer that came due while
// the page was frozen fires late with a deadline already behind it, so the
// prompt it belongs to closes at once instead of reliving its last seconds.
export function trustTick() {
  trustTimer = null;
  if (!pendingPerm) return; // prompt closed under a pending tick
  const left = Math.ceil((trustDeadline - Date.now()) / 1000);
  if (left <= 0) {
    respondPerm(true); // same path as clicking Allow (which also closes + resets)
    return;
  }
  $("#perm-allow").textContent = `Allow (${left}s)`;
  trustTimer = setTimeout(trustTick, 1000);
}

// a page that comes back owns a prompt nothing was counting down while it was
// away: re-tick now rather than wait for the overdue timer, so a prompt whose
// deadline already passed (the far side has long since answered it) closes on
// the spot. The platform's own resume signals, exactly as the SSE stream
// listens for them (sse-stream.ts).
export function trustResumeTick() {
  if (typeof document !== "undefined" && document.hidden) return; // still away
  if (!pendingPerm || !trustArmed()) return;
  if (trustTimer) {
    clearTimeout(trustTimer);
    trustTimer = null;
  }
  trustTick();
}

export function startTrustCountdown() {
  stopTrustCountdown();
  if (!trustArmed() || !pendingPerm) return;
  trustDeadline = Date.now() + TRUST_COUNTDOWN_S * 1000;
  trustTick();
}

export function stopTrustCountdown() {
  if (trustTimer) {
    clearTimeout(trustTimer);
    trustTimer = null;
  }
  trustDeadline = 0;
  $("#perm-allow").textContent = "Allow";
}

// every way the platform announces that this page stops and starts running
// again: a hidden tab, the WebView frozen outright, a bfcache-style suspend
document.addEventListener("visibilitychange", trustResumeTick);
window.addEventListener("pageshow", trustResumeTick);
window.addEventListener("focus", trustResumeTick);

els.trust.addEventListener("click", () => setTrustArmed(!trustArmed()));
setTrustArmed(trustArmed()); // paint the stored state on startup

