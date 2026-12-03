// what kind of window this is — the two facts a module body reads at LOAD time
//
// The agent mode is asked for by render-events.ts on its last line (paint the
// stored mode on startup) and by nothing else at load; the platform is asked for
// by conn-store.ts while it wires the connection picker. Both are reads in a
// module's own body, so both need an owner that is initialized first whatever the
// graph does: a LEAF, like dom.ts, els.ts and state.ts (see els.ts for why the
// cycles make "who loads first" a thing no module may rely on).
//
// It is not state.ts: these are not bindings more than one module WRITES. The
// mode has exactly one writer (setMode, here, beside the value it owns) and the
// platform has none.
//
// This file is a MODULE: what it uses, it imports above; what the others use,
// it exports. ui/build-renderer.js bundles the whole renderer (entry boot.ts,
// whose imports are the old page order) into ui/renderer.js, because Electron
// loads the page over file://, where Chromium refuses module scripts.

import { els } from "./els";

// agent mode for the next run: "work" (full tools) | "chat" (read-only); sticky per session
export let agentMode = localStorage.getItem("clutch_mode") || "work";

// Android shell (user report #2): the phone has no local backend of its own —
// the agent runs behind the SSH tunnel, so every "Local" affordance is dead
// weight there. The shell SAYS so: MainActivity registers its `clutchShell`
// interface (UpdateInstaller, android/app/src/main/java/io/clutch/mobile) on the
// WebView before the page is loaded, and that object — installApk and all — is
// the one thing on this page only the phone's shell puts there. Electron's
// preload installs window.clutchApi and registers no shell; a plain browser has
// neither. `updateShell()` (update-panel.ts) is the same test, which is why the
// object lives here rather than the answer: one object, one name for it.
//
// The user agent is NOT asked. A UA is a string this page does not own — Chromium
// on a phone says "Android" while having no phone shell under it, and a WebView
// whose UA the OEM rewrote says nothing at all — so "which shell am I in" was
// being answered by a fact about neither.
export const phoneShell = (() => {
  const s = (globalThis as any).clutchShell;
  return s && typeof s.installApk === "function" ? s : null;
})();

export const IS_ANDROID = !!phoneShell;

export function setMode(mode) {
  agentMode = mode === "chat" ? "chat" : "work";
  localStorage.setItem("clutch_mode", agentMode);
  els.mode.textContent = agentMode;
  els.mode.classList.toggle("chat-mode", agentMode === "chat");
  els.mode.title = agentMode === "chat"
    ? "chat: read-only analysis · click for work mode (full access). Applies to the next run."
    : "work: full access · click for chat mode (read-only analysis). Applies to the next run.";
}
