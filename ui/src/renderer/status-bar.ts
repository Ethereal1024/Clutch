// bottom status bar — backend URL, model name, project path
//
// Reads three signals via document CustomEvents (to avoid circular imports)
// and keeps the footer strip in sync. The strip is defined in index.html
// (#statusbar) and styled in style.css (.statusbar / .sb-*).
//
// Signals:
//   clutch:status-changed  → detail = status string ("idle"|"running"|…)
//   clutch:project-info    → detail = {project, name}
//   clutch:backend-changed → detail = apiBase string | null
//
// stream-view.ts dispatches clutch:status-changed from setStatus().
// project.ts dispatches clutch:project-info from setProjectInfo().
// backend-lifecycle.ts dispatches clutch:backend-changed from switchBackendResolved().
//
// This file is a MODULE: what it uses, it imports above; what the others use,
// it exports. ui/build-renderer.js bundles the whole renderer (entry boot.ts).

import { $ } from "./dom";
import { activeSlotId, machineLabel, slotMachine } from "./slots";
import { llmProfiles } from "./settings";
import { hostSettings, hostSettingsFailure, onHostSettings } from "./settings-source";
import { state } from "./state";
import { armJournal, askFold, factsLine, foldOf, onFold, watchViewer } from "./journal-view";

const sbStatus  = $("#sb-status")  as HTMLElement;
const sbBackend = $("#sb-backend") as HTMLElement;
const sbModel   = $("#sb-model")   as HTMLElement;
const sbFacts   = $("#sb-facts")   as HTMLElement;
const sbProject = $("#sb-project") as HTMLElement;

// ---- the window's facts ----
// journal-view.ts holds them (the host's fold, pushed per accepted fact) and this
// is their one painter. There is nothing to decide here: the line is the authors'
// own words, "not heard" included, so a channel nobody spoke about cannot be
// painted as a death or a loss. `watchViewer` is the page reporting its OWN fact
// (visible / hidden / frozen / unloaded) — the one thing only this side knows.
function paintFacts() {
  const slot = activeSlotId();
  const fold = foldOf(slot);
  if (!fold) {
    sbFacts.textContent = "—";
    sbFacts.title = "no facts yet: the host has not spoken about this tab";
    // and ASK: a push only exists once a fact happens, so a page that just
    // attached (or a tab that was just opened) has to ask for the document as it
    // stands. The answer paints here like any other fold.
    askFold(slot);
    return;
  }
  sbFacts.textContent = factsLine(fold);
  sbFacts.title = "window facts (" + (fold.of || slot) + ")\nseq " + (fold.seq || 0);
}

document.addEventListener("clutch:tab-state", paintFacts);

armJournal();
watchViewer(() => activeSlotId());
onFold((slotId) => {
  if (slotId === activeSlotId()) paintFacts();
});

// ---- status ----
function paintStatus(s: string) {
  sbStatus.textContent = s || "idle";
  sbStatus.className = "sb-item sb-status " + (s || "idle");
}

document.addEventListener("clutch:status-changed", (ev: Event) => {
  paintStatus((ev as CustomEvent).detail);
});

// ---- backend ----
// What this row calls the backend. The MACHINE is asked of the host, which is the
// only one that knows it (`slotStatus().target` — slots.ts slotMachine); the base is
// only the address the window dials. On a tunnel those are two different things: the
// base is a forward on THIS machine ("http://127.0.0.1:59123"), so reading the host
// out of it named the local end of the pipe and said nothing about where the work is
// happening. So the row shows the machine when the host names one, the address
// otherwise (a session on this machine, or a host that cannot answer yet), and the
// full base is the title either way.
function addressOf(base: string | null): string {
  if (!base) return "—";
  try {
    return new URL(base).host; // "127.0.0.1:8891" or "hostname:port"
  } catch {
    return base.slice(0, 40); // not a URL: show it as it was handed over
  }
}

function paintBackend(base: string | null) {
  sbBackend.textContent = addressOf(base);
  sbBackend.title = base || "no backend";
  if (!base) return;
  slotMachine(activeSlotId()).then((m) => {
    // the window moved while the host was asked: this answer is about a backend it
    // no longer has, and the row belongs to the newer one
    if (state.apiBase !== base) return;
    if (m) sbBackend.textContent = machineLabel(m);
  }, () => {});
}

document.addEventListener("clutch:backend-changed", (ev: Event) => {
  paintBackend((ev as CustomEvent).detail);
});

// ---- model ----
// The model this window will actually run, asked of the record that decides it:
// ~/.clutch/settings.json (the loop and the LLM proxy read that file, settings-mirror's
// fold). The profile record below is this window's copy of the last save IT made, and
// it used to be the whole answer — so a save another window made, or a file edited by
// hand, left the bar naming a model nothing was running. It is still the immediate
// paint (the bar must not be blank while the host is asked), and it is replaced the
// moment the file answers. `llmProfiles` is the one reader that REPORTS a record it
// cannot parse instead of showing it as "no model configured".
function readProfileModel(): string {
  const active = localStorage.getItem("clutch_llm_active");
  if (!active) return "";
  const p = llmProfiles()[active];
  return (p && p.model) || "";
}

function readActiveModel(): string {
  const host = hostSettings();
  if (host) return host.model || "";
  return readProfileModel();
}

function paintModel() {
  const m = readActiveModel();
  sbModel.textContent = m || "—";
  const bad = hostSettingsFailure();
  sbModel.title = bad
    ? "the model could not be read from ~/.clutch/settings.json: " + bad
    : m
    ? "model: " + m
    : "no model configured";
}

// repaint when settings are saved (the settings modal fires storage events in
// the same tab via a manual dispatch, since storage events are cross-tab only)
document.addEventListener("clutch:settings-saved", paintModel);
// and when the FILE's own answer arrives or moves (settings-source is the one door
// onto it: a save in another window, a hand edit, the boot's first answer)
onHostSettings(paintModel);
window.addEventListener("storage", (ev) => {
  if (ev.key === "clutch_llm_profiles" || ev.key === "clutch_llm_active") paintModel();
});

// ---- project ----
function paintProject(path: string, name: string) {
  if (!path) {
    sbProject.textContent = "—";
    sbProject.title = "no project open";
    return;
  }
  sbProject.textContent = name || path.split(/[/\\]/).pop() || path;
  sbProject.title = path;
}

document.addEventListener("clutch:project-info", (ev: Event) => {
  const d = (ev as CustomEvent).detail || {};
  paintProject(d.project || "", d.name || "");
});

// ---- initial paint ----
// apiBase is null at module load time (session resolves asynchronously),
// so backend shows "—" until clutch:backend-changed fires.
paintStatus("idle");
paintModel();
paintProject("", "");
// …and the facts row: the host is asked for the document as it stands, because a
// push only exists once a fact happens (the answer paints through onFold)
paintFacts();
