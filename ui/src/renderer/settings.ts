// the settings modal, the LLM profile store, and the shared overlay kit
//
// The custom select widget the whole UI uses, the LLM settings form and the
// profiles kept in localStorage (the UI's own source of truth for the model), and
// the overlay kit every modal is built from — dismissal, close animation, notice,
// confirm.
//
// This file is a MODULE: what it uses, it imports above; what the others use,
// it exports. ui/build-renderer.js bundles the whole renderer (entry boot.ts,
// whose imports are the old page order) into ui/renderer.js, because Electron
// loads the page over file://, where Chromium refuses module scripts.

import { apiFetch } from "./app";
import { els } from "./els";
import { $ } from "./dom";
import { phoneShell } from "./env";
import { noteHostSettings, type HostSettings } from "./settings-source";
import { state } from "./state";
import { addEvent } from "./stream-events";
import { reducedMotion } from "./stream-text";
import { autoScroll, nearBottom } from "./stream-view";

// ---- task input auto-grow (grows as you type, shrinks back after sending) ----
export const TASK_BASE_H = els.task.offsetHeight; // default 3-row height
export function autoGrowTask() {
  const was = els.task.style.height;
  if (!els.task.value.trim()) {
    els.task.style.height = TASK_BASE_H + "px";
  } else {
    els.task.style.height = "auto";
    els.task.style.height = Math.min(els.task.scrollHeight, Math.round(window.innerHeight * 0.3)) + "px";
  }
  // the input resize clamps scrollTop; the listener ignores it, so re-pin while
  // typing to stay on the tail
  if (was !== els.task.style.height) {
    state.suppressLatchUntil = performance.now() + 120;
    if (state.followTail && !nearBottom()) autoScroll();
  }
}
els.task.addEventListener("input", autoGrowTask);

// ---- API settings modal ----
// endpoint persisted on the backend + client proxy; profiles pick the backend
//
// An option is { value, text } plus an optional MARK (opt.mark): a symbol (the
// SSH list's ✓, the profile list's ✓) drawn in a column of its own at the end of
// the row — and of the button — instead of being glued into the label. The
// difference is what happens to a name too long for the row: the LABEL is what
// gives way (…), so a marker can never wrap onto a second line, and can never
// drag the popup into a horizontal scrollbar. Both happened when the ✓ was the
// last characters of the text: unbreakable user@host:port labels overflowed to
// the right, and the space before the ✓ was the only break opportunity there
// was, so the tick dropped to the next line (device report).
export function customSelect(root) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "cselect-btn";
  if (root.getAttribute("title")) btn.title = root.getAttribute("title");
  const valueEl = document.createElement("span");
  valueEl.className = "cselect-value";
  const markEl = document.createElement("span"); // the selected option's mark, if it has one
  markEl.className = "cselect-mark";
  const arrow = document.createElement("span");
  arrow.className = "cselect-arrow";
  btn.appendChild(valueEl);
  btn.appendChild(markEl);
  btn.appendChild(arrow);
  const pop = document.createElement("div");
  pop.className = "cselect-pop";
  root.classList.add("cselect");
  root.appendChild(btn);
  // The list is NOT a child of the picker. On the settings modal's Model page the
  // picker sits in a `.modal-pane` that scrolls inside a `.modal-box` with
  // `overflow: hidden`, so a list drawn as a descendant was CUT OFF at the pane's
  // edge: the popup survived as a sliver with a scrollbar of its own, and that slit
  // was the only place a profile could be read or chosen (device report). Attached
  // to <body> and positioned `fixed`, it is outside every clipping ancestor at once;
  // its height comes from the free viewport space, it opens UPWARD when the button
  // sits low, and it is clamped inside the viewport sideways.
  document.body.appendChild(pop);
  // a picker that is a modal's own FIELD is set in the display face (style.css
  // `.cselect-pop-field`); on <body> it can no longer inherit that from the box it
  // was opened in, so the fact travels with it as a class
  if (root.parentNode && root.parentNode.classList &&
      root.parentNode.classList.contains("modal-box")) pop.classList.add("cselect-pop-field");

  // geometry: the gap the list hangs by, the distance it keeps from the viewport's
  // edges, and the height past which a list of options reads as a page
  const GAP = 4, EDGE = 8, MAX_H = 240, MIN_H = 72, MIN_W = 120, MAX_W = 460;

  const opts = []; // {value, text, mark}
  let selected = null;
  const listeners = [];

  const isOpen = () => root.classList.contains("open");
  // A button that is not on the screen has nothing to hang a list from. Opening one
  // there would leave a list marked open but drawn off the viewport, waiting for the
  // next press to be read as an "outside" click; `follow` takes a list away on the
  // same test, so what MAY open and what may STAY open are one condition.
  const onScreen = (r) => r.bottom > 0 && r.top < window.innerHeight;

  // Where the list goes, measured from the BUTTON it belongs to — never from the box
  // it was opened in (that box is what used to clip it).
  function place() {
    const r = btn.getBoundingClientRect();
    const vw = window.innerWidth, vh = window.innerHeight;
    const room = Math.max(MIN_W, vw - 2 * EDGE);
    // as wide as its widest option (`width: max-content` in the sheet), as narrow as
    // the button, and never wider than the viewport has room for
    pop.style.maxWidth = Math.min(MAX_W, room) + "px";
    pop.style.minWidth = Math.min(r.width, room) + "px";
    pop.style.maxHeight = "none"; // measure the list whole before capping it
    const want = Math.min(pop.scrollHeight || 0, MAX_H);
    const below = vh - r.bottom - GAP - EDGE; // the free band under the button...
    const above = r.top - GAP - EDGE; // ...and over it
    const up = want > below && above > below; // no room under it: open UPWARD
    pop.style.maxHeight = Math.max(MIN_H, Math.min(MAX_H, up ? above : below)) + "px";
    // sideways: flush with the button, pulled back inside the viewport if the button
    // (or the list, grown to its widest option) would hang over its edge
    const w = pop.offsetWidth || r.width;
    pop.style.left = Math.min(Math.max(EDGE, r.left), Math.max(EDGE, vw - EDGE - w)) + "px";
    if (up) {
      pop.style.top = "auto"; // said out loud: the sheet's own `top: 0` would otherwise
      pop.style.bottom = vh - r.top + GAP + "px"; // stretch the list from the viewport's top edge
    } else {
      pop.style.top = r.bottom + GAP + "px";
      pop.style.bottom = "auto";
    }
  }

  function open() {
    if (isOpen() || root.classList.contains("disabled")) return;
    if (!onScreen(btn.getBoundingClientRect())) return; // nothing to hang it from
    root.classList.add("open");
    pop.classList.add("open");
    pop.style.visibility = "hidden"; // placed first, then shown: no frame in the wrong spot
    place();
    pop.style.visibility = "";
  }

  function close() {
    root.classList.remove("open");
    pop.classList.remove("open");
  }

  function render() {
    const o = opts.find((x) => x.value === selected);
    valueEl.textContent = o ? o.text : "";
    markEl.textContent = (o && o.mark) || "";
    pop.innerHTML = "";
    for (const opt of opts) {
      const row = document.createElement("div");
      row.className = "cselect-opt" + (opt.value === selected ? " active" : "");
      const label = document.createElement("span");
      label.className = "cselect-opt-label";
      label.textContent = opt.text;
      row.appendChild(label);
      if (opt.mark) {
        const mark = document.createElement("span");
        mark.className = "cselect-mark";
        mark.textContent = opt.mark;
        row.appendChild(mark); // outside the label: it cannot wrap with it
      }
      row.addEventListener("click", () => {
        const changed = opt.value !== selected;
        selected = opt.value;
        render();
        close();
        if (changed) for (const fn of listeners) fn();
      });
      pop.appendChild(row);
    }
    if (isOpen()) place(); // the list's height is its content's: re-measure it where it is
  }

  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    // an empty picker is DISABLED, and a disabled control does not open: the
    // button is a real <button>, so only the class marks it (report #3)
    if (isOpen()) close();
    else open();
  });
  document.addEventListener("click", (e) => {
    // the list lives on <body> now: a press on one of its rows is a press INSIDE
    // the picker, however far from `root` that node is
    if (!root.contains(e.target as Node) && !pop.contains(e.target as Node)) close();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") close();
  });
  // The list hangs from the button's rect, so it travels with it: a scroll anywhere
  // beneath it (the settings pane is one) moves it, a resize re-measures it, and a
  // button scrolled out of sight takes it away instead of leaving a list floating
  // over nothing. A scroll INSIDE the list is its own scrollbar moving, not the page
  // moving under it — re-placing then would cap the height again mid-drag.
  function follow(e) {
    if (!isOpen()) return;
    if (e && e.target && pop.contains(e.target)) return;
    const r = btn.getBoundingClientRect();
    if (onScreen(r)) place();
    else close();
  }
  window.addEventListener("resize", follow);
  document.addEventListener("scroll", follow, true);

  return {
    set innerHTML(_v) { opts.length = 0; selected = null; render(); }, // only ever cleared
    appendChild(opt) { opts.push({ value: opt.value, text: opt.textContent, mark: opt.mark || "" }); render(); },
    get value() { return selected || ""; },
    set value(v) { selected = v; render(); },
    get disabled() { return root.classList.contains("disabled"); },
    set disabled(b) { root.classList.toggle("disabled", !!b); },
    addEventListener(_ev, fn) { listeners.push(fn); },
    focus() { btn.focus(); },
  };
}

export const modal = $("#settings-modal");
export const keyInput = $("#api-key-input");
export const modelInput = $("#model-input");
export const reasoningEffortInput = customSelect($("#reasoning-effort-input"));
// reasoning-effort options
for (const [v, t] of [["", "default"], ["low", "low"], ["medium", "medium"], ["max", "max"]]) {
  const o = document.createElement("option");
  o.value = v;
  o.textContent = t;
  reasoningEffortInput.appendChild(o);
}
reasoningEffortInput.value = "";
// wire protocol: empty = the endpoint's default (chat completions); providers
// serving the Responses API on the same base URL need the explicit choice
export const apiProtocolInput = customSelect($("#api-protocol-input"));
for (const [v, t] of [["", "chat completions (default)"], ["responses", "responses API"]]) {
  const o = document.createElement("option");
  o.value = v;
  o.textContent = t;
  apiProtocolInput.appendChild(o);
}
apiProtocolInput.value = "";
// "chat" in the settings file IS the default choice, so show it as such
export function setApiProtocol(v) {
  apiProtocolInput.value = v === "chat" ? "" : v || "";
}
export const llmUrlInput = $("#llm-url-input");
export const profileSelect = customSelect($("#llm-profile-select"));

const PROFILES_KEY = "clutch_llm_profiles";

// The saved profiles, keyed by name. Nothing stored yet is an empty map; a record
// that will not parse is reported (corruptRecord) and its bytes kept aside,
// because every caller of this either DRAWS the list or WRITES it back — both of
// which would otherwise act on profiles the user never wrote.
export function llmProfiles(): Record<string, any> {
  const raw = localStorage.getItem(PROFILES_KEY);
  if (raw === null) return {};
  let map;
  try {
    map = JSON.parse(raw);
    if (!map || typeof map !== "object" || Array.isArray(map)) throw new Error("it is not a map of profiles");
  } catch (e) {
    corruptRecord("saved LLM profiles", PROFILES_KEY, e);
    return {};
  }
  return map;
}

export function saveLlmProfiles(profiles) {
  localStorage.setItem(PROFILES_KEY, JSON.stringify(profiles));
}

export function renderLlmProfiles(activeName) {
  const profiles = llmProfiles();
  profileSelect.innerHTML = "";
  const names = Object.keys(profiles).sort();
  for (const name of names) {
    const opt = document.createElement("option");
    opt.value = name;
    opt.textContent = name;
    if (name === activeName) opt.mark = "✓"; // the tick is a marker, not part of the name
    profileSelect.appendChild(opt);
  }
  // empty list = no profiles: disable the picker
  profileSelect.disabled = names.length === 0;
  profileSelect.value = names.includes(activeName) ? activeName : (names[0] || "");
  // Delete/Edit act on the selected profile: grey them out when none is selected
  $("#llm-profile-del").disabled = !profileSelect.value;
  $("#llm-profile-edit").disabled = !profileSelect.value;
}

// apply a saved profile: fill the form and push it to the backend immediately
export async function applyLlmProfile(name) {
  const p = llmProfiles()[name];
  if (!p) return;
  keyInput.value = p.api_key || "";
  llmUrlInput.value = p.base_url || "";
  modelInput.value = p.model || "";
  reasoningEffortInput.value = p.reasoning_effort || "";
  setApiProtocol(p.api_protocol);
  localStorage.setItem("clutch_llm_active", name);
  renderLlmProfiles(name);
  await pushSettings();
}

profileSelect.addEventListener("change", async () => {
  const name = profileSelect.value;
  if (name) await applyLlmProfile(name);
  else renderLlmProfiles("");
});

export const profileNameInput = $("#llm-profile-name");

export function saveProfileAs(name, oldName) {
  const profiles = llmProfiles();
  if (oldName && oldName !== name) delete profiles[oldName]; // rename: drop the old key
  profiles[name] = {
    base_url: llmUrlInput.value.trim(),
    model: modelInput.value.trim(),
    api_key: keyInput.value.trim(),
    reasoning_effort: reasoningEffortInput.value.trim(),
    api_protocol: apiProtocolInput.value.trim(),
  };
  saveLlmProfiles(profiles);
  localStorage.setItem("clutch_llm_active", name);
  renderLlmProfiles(name);
}

// ---- LLM profile editor (mirrors the SSH connection modal) ----
// pick to apply, ＋ New (blank), Edit, Delete; url/key/model fields live here
export const llmProfileModal = $("#llm-profile-modal");
export const llmProfileTitle = $("#llm-profile-title");
export const llmProfileError = $("#llm-profile-error");
export let editingProfile = null; // the profile being edited, or null for a new one

export function showLlmProfileError(msg) {
  llmProfileError.textContent = msg;
  llmProfileError.classList.remove("hidden");
  profileNameInput.classList.add("profile-name-error");
}
export function clearLlmProfileError() {
  llmProfileError.classList.add("hidden");
  llmProfileError.textContent = "";
  profileNameInput.classList.remove("profile-name-error");
}

export function openLlmProfileEditor(name = null) {
  // ＋ New (no name) opens a BLANK form; Edit prefills the selected profile
  const p = name ? llmProfiles()[name] : null;
  editingProfile = name && p ? name : null;
  llmProfileTitle.textContent = editingProfile ? "Edit profile: " + editingProfile : "New LLM profile";
  profileNameInput.value = editingProfile || "";
  llmUrlInput.value = (p && p.base_url) || "";
  keyInput.value = (p && p.api_key) || "";
  modelInput.value = (p && p.model) || "";
  reasoningEffortInput.value = (p && p.reasoning_effort) || "";
  setApiProtocol(p && p.api_protocol);
  clearLlmProfileError();
  openModal(llmProfileModal);
  profileNameInput.focus();
}
export function closeLlmProfileEditor() {
  editingProfile = null;
  closeModal(llmProfileModal);
}

$("#llm-profile-new").addEventListener("click", () => openLlmProfileEditor());
$("#llm-profile-edit").addEventListener("click", () => openLlmProfileEditor(profileSelect.value));
$("#llm-profile-cancel").addEventListener("click", closeLlmProfileEditor);
dismissOnOverlayPress(llmProfileModal, closeLlmProfileEditor);

$("#llm-profile-save").addEventListener("click", async () => {
  const name = profileNameInput.value.trim();
  if (!name) {
    clearLlmProfileError();
    showLlmProfileError("Give this profile a name.");
    profileNameInput.focus();
    return;
  }
  // a name conflicts only when it belongs to a DIFFERENT profile
  const taken = llmProfiles()[name];
  if (taken && name !== editingProfile) {
    showLlmProfileError("A profile named \"" + name + "\" already exists — pick a different name.");
    profileNameInput.focus();
    return;
  }
  const oldName = editingProfile;
  editingProfile = null;
  saveProfileAs(name, oldName);
  closeModal(llmProfileModal);
  await pushSettings(); // apply the new/edited profile to the backend
});

profileNameInput.addEventListener("input", clearLlmProfileError);

profileNameInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    $("#llm-profile-save").click();
  }
});

$("#llm-profile-del").addEventListener("click", async () => {
  const name = profileSelect.value;
  if (!name) return; // nothing selected: nothing to delete
  const yes = await askConfirm({
    title: "Delete LLM profile",
    text: 'Delete profile "' + name + '"?',
    ok: "Delete",
  });
  if (!yes) return;
  const profiles = llmProfiles();
  delete profiles[name];
  saveLlmProfiles(profiles);
  if (localStorage.getItem("clutch_llm_active") === name) localStorage.removeItem("clutch_llm_active");
  renderLlmProfiles("");
});

export async function openSettings() {
  openModal(modal);
  // url/key/model fields live in the profile editor; nothing to prefill here
  renderLlmProfiles(localStorage.getItem("clutch_llm_active") || "");
  paintAbout(); // no read, no wait: the pane's three facts are already on this page
  // always open on the model tab: About is a place a user goes, not the place
  // they land
  showSettingsTab("llm");
}
export function closeSettings() {
  closeModal(modal);
}

// ---- the About pane: what this build IS ----
// A version page is only worth having if the number is the build's own, so it is
// read from the stamp (ui/version.js) and never spelled out here. Three facts, and
// the other two are the ones that make the first mean something: the same renderer
// runs inside Electron and inside the phone's system WebView, so the number alone
// does not say what was on screen.
export function aboutVersion() {
  const v = String(window.CLUTCH_VERSION == null ? "" : window.CLUTCH_VERSION).trim();
  // no stamp: a checkout served plainly, or a page from before this file existed.
  // Saying so beats an empty row that looks like a broken read.
  return v || "dev build";
}

// The system, the shell and the engine, for the About row. The OS version and the
// Chromium version are UA facts and only the UA carries them (a WebView is handed
// no other report of its own engine). Which SHELL this is, though, is a fact about
// this page and it is asked structurally — the phone's shell registered itself
// (env.ts `phoneShell`), Electron names itself in the UA because its version is
// what the row is for.
export function aboutPlatform() {
  const ua = String((navigator && navigator.userAgent) || "");
  const grab = (re) => {
    const m = ua.match(re);
    return m ? m[1] : "";
  };
  const electron = grab(/Electron\/([\d.]+)/);
  const android = grab(/Android\s+([\d.]+)/);
  const chrome = grab(/(?:Chrome|Chromium)\/(\d+)/);
  const system = android ? "Android " + android
    : /Windows/.test(ua) ? "Windows"
    : /Mac OS X|Macintosh/.test(ua) ? "macOS"
    : /Linux|X11/.test(ua) ? "Linux"
    : "unknown system";
  const shell = phoneShell ? "Android WebView" : electron ? "Electron " + electron : "browser";
  return [system, shell, chrome ? "Chromium " + chrome : ""].filter(Boolean).join(" · ");
}

// The session this window holds (ui/src/renderer/app.ts API_BASE): local, or a tunnel to the
// machine on the far side. It is the one row that says whether a version report is
// about this device or about the host it was talking to.
export function aboutBackend() {
  return state.apiBase || "not connected";
}

export function paintAbout() {
  const set = (id, text) => {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  };
  set("about-version", aboutVersion());
  set("about-platform", aboutPlatform());
  set("about-backend", aboutBackend());
}

// ---- the settings modal's panes ----
// A tab strip over one modal box: "Model" (the LLM profile form) and "About" (the
// three facts above). Purely visual — this only moves a class, and the About pane
// is painted on its own tab's click below.
//
// There were three. "Plugins" is not one any more: what a session's machine holds
// is a fact ABOUT the tab that is open, and a dialog covers the strip that names
// the tab it would be reporting on. It is a group of the right dock now
// (ui/src/renderer/components-panel.ts, ui/src/renderer/dock.ts).
//
// The strip is a real `role="tablist"` in index.html, and `aria-selected` is the
// half of it a class cannot say: `.active` paints the tab, `aria-selected` is how
// the pane that is showing is announced. No tab is removed from the tab order and
// there are no arrow keys — with three of them, Tab reaches the next, which is what
// a reader expects anyway. `mirrors` is the mirror list `components-panel.ts` used
// to draw inside the dock's plugin page: it is a fact about this machine, not about
// the session that page is about, so it is a setting and lives here.
export const SETTINGS_TABS = ["llm", "mirrors", "about"];

// ---- the box follows its pane ----
// The panes are different lengths and the box is only as tall as the one that
// is showing, so a tab click resizes the whole modal. With nothing between the two
// heights that lands in ONE frame, and a box jumping from 300px to 720px reads as
// a second box arriving rather than as the one you were standing in refilling —
// the file picker smooths the same jump for the same reason (`#fs-body`'s
// max-height transition, which is where the length comes from too: --size, in
// milliseconds, the same token the region fold walks up to).
//
// What a CSS transition cannot do here is what this has to follow. The height
// belongs to no element of its own — it is whichever pane is showing plus the
// box's own chrome — and no rule can name it while both panes are in the same
// flow. A transition aimed at a height measured at the switch would travel to the
// wrong number and then jump; this one is aimed, once per frame, at whatever the
// box wants on that frame.
export const SETTINGS_HEIGHT_MS = 420; // --size
export let settingsHeightAnim = null; // { box, raf, from, t0 } while the box is travelling

// the box's own height, with nothing holding it: the inline height is cleared for
// the length of one forced layout — no paint happens inside a single task, so the
// box is never DRAWN at its natural height unless that is where it belongs — and
// the number read back is the pane's own
export function settingsBoxWants(box) {
  box.style.height = "";
  return box.getBoundingClientRect().height;
}

export function settingsHeightStop() {
  if (!settingsHeightAnim) return;
  const anim = settingsHeightAnim;
  settingsHeightAnim = null;
  cancelAnimationFrame(anim.raf);
  anim.box.style.height = "";
}

// ease-out: leaves in one direction and arrives without a stop — the shape the
// sheet's `ease` gives `#fs-body`
export function settingsHeightEase(p) {
  return 1 - Math.pow(1 - p, 3);
}

export function settingsHeightStep(anim, now) {
  if (settingsHeightAnim !== anim) return; // a later switch took the box over
  const first = !anim.t0;
  if (first) anim.t0 = now;
  const want = settingsBoxWants(anim.box);
  const p = Math.min(1, (now - anim.t0) / SETTINGS_HEIGHT_MS);
  // the travel is over, or there is nothing left to hold: the height goes back to
  // the sheet, so every later resize — a list filling in, a window drag — moves
  // the box in one frame again, as it always did. `first` is the same-tab click
  // (or two panes that happen to be one height): nothing moved, so nothing is held
  if (!want || p >= 1 || (first && Math.abs(want - anim.from) < 1)) {
    settingsHeightAnim = null;
    anim.box.style.height = "";
    return;
  }
  anim.box.style.height = anim.from + (want - anim.from) * settingsHeightEase(p) + "px";
  anim.raf = requestAnimationFrame((t) => settingsHeightStep(anim, t));
}

export function showSettingsTab(name) {
  const tab = SETTINGS_TABS.includes(name) ? name : "llm";
  const swap = () => {
    for (const t of SETTINGS_TABS) {
      const btn = $("#settings-tab-" + t);
      const on = t === tab;
      btn.classList.toggle("active", on);
      btn.setAttribute("aria-selected", String(on));
      $("#settings-pane-" + t).classList.toggle("hidden", !on);
    }
  };
  const box = $("#settings-modal .modal-box");
  const measurable = box && typeof box.getBoundingClientRect === "function";
  // the height it has RIGHT NOW: read before the previous travel is stopped, so a
  // second click continues from wherever that one had reached instead of snapping
  // back to a pane's own height first
  const from = measurable ? box.getBoundingClientRect().height : 0;
  settingsHeightStop();
  // nothing to watch: no height to read (the modal is still `display: none`, which
  // is where openSettings calls this from, and what a DOM with no layout reports),
  // or a reader who asked for less motion — the sheet's `prefers-reduced-motion`
  // block stops transitions and animations, and this is neither
  if (!from || reducedMotion()) {
    swap();
    return;
  }
  box.style.height = from + "px"; // hold it while the panes change under it
  swap();
  const anim = { box, from, raf: 0, t0: 0 };
  settingsHeightAnim = anim;
  // the first step is the NEXT frame on purpose: the pane that has just been
  // shown has not been laid out yet in this task, and the height to travel to is
  // the one it has after layout, not the one the box holds mid-swap
  anim.raf = requestAnimationFrame((t) => settingsHeightStep(anim, t));
}
for (const t of SETTINGS_TABS) {
  $("#settings-tab-" + t).addEventListener("click", () => showSettingsTab(t));
}
// The About pane is painted on the tap that shows it, not inside the switch above:
// the switch is the modal's own mechanics (one class, one height), while these three
// facts are cheap and one of them — the backend address — moves when a session
// comes or goes under a modal that is already open.
$("#settings-tab-about").addEventListener("click", paintAbout);
// push the profile-editor form values to the backend
export async function pushSettings() {
  const key = keyInput.value.trim();
  const llmUrl = llmUrlInput.value.trim();
  const model = modelInput.value.trim();
  const payload: Record<string, any> = {
    base_url: llmUrl,
    model,
    // always sent: empty values clear the knobs on the backend
    reasoning_effort: reasoningEffortInput.value.trim(),
    api_protocol: apiProtocolInput.value.trim(),
  };
  if (key) payload.api_key = key;
  try {
    // The FILE first — and it is the only step that can say NO, so it is the only
    // one whose answer may be reported as "saved". The loop reads the mirror file
    // (settings-mirror), not the session, and not this window's copy: a window with
    // no session yet (the welcome screen, a tab whose session died) must still be
    // able to change the model for its next run, and a save that wrote the copy
    // before the file is exactly the "it says saved and the next run still uses the
    // old model" report — the host's refusal came after the copy had already
    // announced success.
    if (window.clutchSettings && window.clutchSettings.save) {
      const reply = await window.clutchSettings.save({
        api_key: key,
        model,
        base_url: llmUrl,
        reasoning_effort: payload.reasoning_effort,
        api_protocol: payload.api_protocol,
      });
      // The host answers {ok:false, error} when the file was NOT written (an
      // unreadable settings.json it will not overwrite, no permission, a full
      // disk). Nothing below this point may claim otherwise.
      if (!reply || reply.ok === false) {
        throw new Error(
          "~/.clutch/settings.json was not written: " + ((reply && reply.error) || "the host refused it")
        );
      }
      // the file answered, so the page's own answer is that file: the bar and the
      // panel repaint from here instead of from the copy written below
      const now: Partial<HostSettings> = {
        base_url: llmUrl,
        model,
        reasoning_effort: payload.reasoning_effort,
        api_protocol: payload.api_protocol,
      };
      if (key) now.api_key_set = true;
      noteHostSettings(now);
    } else {
      // no door at all: the value is remembered by this window and by nothing else,
      // and the next run reads the file. Said out loud rather than reported as a save.
      console.warn("[settings] no host door: this save is remembered by this window only");
    }
    // the replica, now that there is a written fact to replicate
    if (key) localStorage.setItem("clutch_api_key", key);
    localStorage.setItem("clutch_llm", JSON.stringify({ model, base_url: llmUrl }));
    // ...then tell the LIVE session (its tool surface/prompt section), best
    // effort: a session that cannot answer is not a failed save, because the
    // next run is built from the file that was just written.
    try {
      await apiFetch("/api/settings", { method: "POST", body: payload });
    } catch (e) {
      console.warn("[settings] the session did not take the update; the next run will:", e);
    }
    // the status bar paints the active model from the file's answer; that answer
    // (and anything else that reads it) may also have moved for a listener that is
    // not in this call, so the save announces itself too
    document.dispatchEvent(new CustomEvent("clutch:settings-saved"));
    return true;
  } catch (e) {
    addEvent({ type: "final", status: "error", summary: "save settings failed: " + e.message });
    return false;
  }
}
// #settings-btn is the Help menu's command (titlebar.ts): the element keeps its
// id, the command owns the action.
$("#settings-close").addEventListener("click", closeSettings);
dismissOnOverlayPress(modal, closeSettings);

// close only when the press STARTS on the overlay (a drag released outside
// must not close it)
export function dismissOnOverlayPress(overlayEl, onClose) {
  overlayEl.addEventListener("mousedown", (e) => {
    if (e.target === overlayEl) onClose();
  });
}

// --move in ui/style.css, in milliseconds. `.modal.closing` runs for exactly this
// long, and the constant has to move with it: a shorter timer lands .hidden
// mid-slide, a longer one paints a frame of a modal that is already gone.
export const MODAL_CLOSE_MS = 200;

/* A modal has three states, and they live HERE because this is where the middle one
   is paid for: `open`, `closing` (MODAL_CLOSE_MS of slide), `closed`. The classes are
   what the sheet draws; the record is `_modalPhase`, written by the two functions
   below and read by modalOpen.

   It used to be neither: the phase WAS the class list, so "is this modal open" was
   answered by `hidden` and `closing` together, and every reader had to know that a
   modal which is closing still has no `hidden` on it yet. That is how the file
   picker stayed "open" for the 200 ms of its own dismissal — long enough for the
   reconnect that came through to re-list a directory behind a picker the user had
   just closed (backend-lifecycle.ts refreshBrowsedMachine). The 200 ms is the
   animation's business; no reader outside this block should be able to see it. */

// Which phase this overlay is in. Never painted: derived from markup is "closed",
// because every modal in this page starts hidden, and a modal only ever becomes
// open through openModal below.
export function modalPhase(overlayEl) {
  return (overlayEl && overlayEl._modalPhase) || "closed";
}

export function modalOpen(overlayEl) {
  return modalPhase(overlayEl) === "open";
}

// Every opener says this instead of `classList.remove("hidden", "closing")`: the
// record and the paint move together, and a modal reopened during its own close
// takes itself back from the timer below (phase !== "closing", so it does nothing).
export function openModal(overlayEl) {
  if (!overlayEl) return;
  overlayEl._modalPhase = "open";
  overlayEl.classList.remove("hidden", "closing");
}

// animated close: fade the overlay, then land display:none when done
export function closeModal(overlayEl, onDone = null) {
  if (!overlayEl || !modalOpen(overlayEl)) return; // closed, or already on its way
  const finish = () => {
    // reopened before the animation finished: this stale timer must not hide it
    if (overlayEl._modalPhase !== "closing") return;
    overlayEl._modalPhase = "closed";
    overlayEl.classList.remove("closing");
    overlayEl.classList.add("hidden");
    if (onDone) onDone();
  };
  overlayEl._modalPhase = "closing";
  overlayEl.classList.add("closing");
  if (reducedMotion()) finish();
  else setTimeout(finish, MODAL_CLOSE_MS);
}

// ---- in-page feedback: notice + confirm -------------------------------
// The phone's WebView has no WebChromeClient, so the renderer's own dialogs are
// dead there: alert() is a no-op and confirm() returns false without drawing
// anything. A failure reported only through alert() therefore reads as "my tap
// did nothing" (device report: opening another project from the phone's picker),
// and a question asked through confirm() is always answered "no" (the read-only
// offer, deleting an LLM profile). Both have a real surface here.

// one self-dismissing line at the bottom of the viewport; never intercepts a
// tap, never covers a dialog (z-index below .modal)
export let noticeTimer = null;
export function notice(message, kind = "error") {
  const el = document.getElementById("notice");
  if (!el) return;
  el.textContent = message;
  el.classList.remove("hidden");
  el.classList.toggle("error", kind === "error");
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => el.classList.add("hidden"), kind === "error" ? 8000 : 4000);
}

// ---- a stored record that will not parse ------------------------------------
//
// localStorage is the UI's own source of truth for the saved hosts, the LLM
// profiles and the tab working set. A record that is MISSING is an empty value
// and says nothing; a record that EXISTS but does not parse is a fact about
// stored bytes, and answering "nothing here" for it is how the next save wrote a
// one-entry record over the only copy the user had. This is that answer instead:
// one report per record per page life (the readers run on every repaint), and the
// bytes kept aside — as `<key>.corrupt` — so the save that follows cannot be the
// end of them.
const corruptReported = new Set<string>();
export function corruptRecord(what, key, why) {
  let raw = null;
  try {
    raw = localStorage.getItem(key);
  } catch (e) {
    /* no storage at all: there is nothing stored to be corrupt */
  }
  if (raw) {
    try {
      localStorage.setItem(key + ".corrupt", raw);
    } catch (e) {
      /* storage full or off: the report below still stands */
    }
  }
  if (corruptReported.has(key)) return;
  corruptReported.add(key);
  const detail = (why && why.message) || String(why || "it is not the JSON this build writes");
  notice(`The ${what} could not be read (${detail}). Its bytes were kept as "${key}.corrupt", not thrown away.`);
}

export const confirmModal = $("#confirm-modal");
export let confirmResolve = null;
// promise-based: `if (await askConfirm({...})) ...` replaces `if (!confirm(...))`
export function askConfirm({ title, text, ok = "OK", cancel = "Cancel" }) {
  $("#confirm-title").textContent = title;
  $("#confirm-text").textContent = text;
  $("#confirm-ok").textContent = ok;
  $("#confirm-cancel").textContent = cancel;
  openModal(confirmModal);
  $("#confirm-ok").focus();
  return new Promise((resolve) => {
    confirmResolve = resolve;
  });
}
export function closeConfirm(answer) {
  if (!confirmResolve) return;
  const resolve = confirmResolve;
  confirmResolve = null; // settle before the close animation: a re-press cannot double-answer
  closeModal(confirmModal);
  resolve(answer);
}
$("#confirm-ok").addEventListener("click", () => closeConfirm(true));
$("#confirm-cancel").addEventListener("click", () => closeConfirm(false));
dismissOnOverlayPress(confirmModal, () => closeConfirm(false));
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || !modalOpen(confirmModal)) return;
  closeConfirm(false);
});

