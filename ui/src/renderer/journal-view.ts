// The page's facts, PAINTED — never concluded.
//
// Every window fact has an author on the host (ui/src/host/journal.ts): the page
// itself says whether it is watching, the tunnel says whether its hop is up, the
// local forward says whether its route is listening, the loop says whether a turn
// is open, the session says which session it is bound to, the lock's acquirer
// says whether it holds the .clc claim. Each one is pushed here as a FOLD — the
// newest entry per channel — on ONE channel (`journal:fold`), and this module is
// the whole of the page's opinion about it.
//
// What this module deliberately does NOT have:
//
//   * a detector. There is no timer here, no watchdog, no silence threshold, no
//     second EventSource: the page cannot observe any of these facts, so it does
//     not try. The old tree had six observers that each turned a symptom into a
//     verdict ("the stream went quiet" -> "connection lost", "this fetch failed"
//     -> "the session is gone"), and two of them eventually disagreed — which is
//     the field report this reform starts from.
//   * a vocabulary. Every word painted below comes from the host's entry: the act
//     its author performed, the cause that author named, the session id the
//     session handed over. A channel nobody has spoken about is "not heard",
//     which is what the fold says (`null` + `unheard`) — NOT "gone", NOT "lost".
//     Uncertainty is not a conclusion.
//   * a copy of the document. The fold is the host's; this module holds the last
//     one it was TOLD and asks for the current one when it attaches. A page-side
//     fold folded from page-side events would be the second narrator again, only
//     in the UI.
//
// The page's own authoring is here too, in the one place it belongs: `viewer`.
// Whether a page is being looked at is something only the page knows — the screen
// going dark on a phone, a frozen tab, a window being unloaded — and those are
// acts with names (`shown`, `hidden`, `frozen`, `resumed`, `unloaded`,
// `restored`). The host used to infer them from a quiet stream, which is how
// "the user put the phone down" became "connection lost".

// The six channels, in the order the strip reads them: what the page is doing,
// what the hop is doing, whether the local forward is listening (one line per
// listener: the hop's supervisor forward and each slot's session forward), what
// the loop is doing, which session this is, who holds the lock. A fixed order is
// the renderer's business (it is how a strip is laid out); the WORDS still come
// from the entries.
const ORDER = ["viewer", "hop", "route", "turn", "binding", "claim"];

// The two listeners `route` holds at once — the same pair the host's journal
// folds (journal.ts ROUTE_TARGETS), restated here because the renderer does not
// require the host module.
const ROUTE_TARGETS = ["supervisor", "session"];

// The fold projection the strip paints. `said` is the author's own sentence,
// composed only of what the entry carries; `unheard` is `said` without an entry.
// `label` names the line: pipeline channels use their own name, a route uses the
// listener it is about (`route:supervisor`, `route:session`).
function saidOf(channel, entry, label?) {
  const name = label || channel;
  if (!entry) return { channel: name, heard: false, said: "not heard", title: name + ": not heard" };
  const parts = [String(entry.value)];
  if (entry.cause) parts.push("(" + entry.cause + ")");
  const ident = entry.ident || {};
  // the turn's ending is the LOG's word, quoted — it is the only identity that
  // changes the sentence (a closed turn says which final closed it)
  if (channel === "turn" && entry.value === "closed" && ident.status) parts.push("final: " + ident.status);
  const said = parts.join(" ");
  const detail = [];
  if (ident.session) detail.push("session " + ident.session);
  if (ident.where) detail.push("on " + ident.where);
  if (ident.url) detail.push("at " + ident.url);
  if (ident.via) detail.push("via " + ident.via);
  if (ident.project) detail.push("project " + ident.project);
  if (ident.detail) detail.push(String(ident.detail));
  if (ident.slot) detail.push("slot " + ident.slot);
  return {
    channel: name,
    heard: true,
    said,
    title: name + ": " + said + (detail.length ? "\n" + detail.join("\n") : ""),
  };
}

function factsOf(fold) {
  const out = [];
  for (const channel of ORDER) {
    if (channel === "route") {
      for (const target of ROUTE_TARGETS) {
        const entry = fold && fold.route ? fold.route[target] : null;
        out.push(saidOf("route:" + target, entry, "route:" + target));
      }
      continue;
    }
    out.push(saidOf(channel, fold ? fold[channel] : null));
  }
  return out;
}

// one line for the strip: "hop: up · turn: stepped (step) · …", with the
// unheard channels stated as unheard
function factsLine(fold) {
  return factsOf(fold)
    .map((f) => f.channel + ": " + f.said)
    .join(" · ");
}

// ---- the host's push, and the question a fresh page asks ----
//
// One subscription for the whole page: the host pushes `{slotId, fold, seq}` per
// accepted fact, and there is no second stream to disagree with it (the old page
// opened its own EventSource per background tab).
const folds = new Map(); // slotId -> the last document the host sent
const watchers = new Set<any>(); // (slotId, fold) => void

function api() {
  const root = typeof window !== "undefined" ? window : globalThis;
  return root && root.clutchApi ? root.clutchApi : null;
}

function publish(slotId, fold) {
  folds.set(slotId, fold);
  for (const fn of Array.from(watchers)) {
    try {
      fn(slotId, fold);
    } catch (e) {
      /* a bad listener must not kill the push */
    }
  }
}

let armed = false;

// Called once, by the module that owns the strip. Idempotent: a second call is a
// second arming of the same subscription, which is the kind of duplicate nobody
// needs.
function armJournal() {
  if (armed) return;
  armed = true;
  const a = api();
  if (!a) return; // a page with no host: nothing is heard, and nothing is claimed
  if (typeof a.onJournalFold === "function") {
    a.onJournalFold((push) => {
      if (!push || typeof push.slotId !== "string" || !push.fold) return;
      publish(push.slotId, push.fold);
    });
  }
}

// What the page knows about one slot right now: the document it was last TOLD,
// or null. A page that has just attached asks (`askFold`) instead of assuming.
function foldOf(slotId) {
  return folds.get(slotId) || null;
}

function askFold(slotId) {
  const a = api();
  if (!a || typeof a.foldOf !== "function") return Promise.resolve(null);
  return Promise.resolve(a.foldOf(slotId)).then(
    (fold) => {
      // a push that arrived while the question was in flight is NEWER than the
      // answer (the question was asked first): the answer only fills a gap
      if (fold && !folds.has(slotId)) publish(slotId, fold);
      return foldOf(slotId);
    },
    () => foldOf(slotId)
  );
}

function onFold(fn) {
  if (typeof fn !== "function") return () => {};
  watchers.add(fn);
  return () => watchers.delete(fn);
}

// ---- the page's own fact (`viewer`) ----
//
// Reported, not inferred: the page says what it just did, with the name the
// host's vocabulary has for it, and the host's journal does the rest (a value or
// cause outside that vocabulary is REFUSED there, so a typo cannot widen the
// words a fact may use).
function reportViewer(slotId, value, cause) {
  const a = api();
  if (!a || typeof a.reportViewer !== "function") return;
  try {
    const r = a.reportViewer(String(slotId || ""), value, cause);
    // the bridge answers with a promise (a rejected report is a sentence the host
    // refused); Electron's preload sends fire-and-forget. Neither may throw into
    // the page's event loop: a lost report is a lost sentence, not a broken page.
    if (r && typeof r.catch === "function") r.catch(() => {});
  } catch (e) {
    /* same: a report that could not be made is not the page's failure */
  }
}

// Wire the platform's own signals to the fact they are. `slotOf` names the slot
// the report is about (the strip's active tab), so this module needs no opinion
// about tabs.
function watchViewer(slotOf) {
  const send = (value, cause) => {
    const slot = typeof slotOf === "function" ? slotOf() : "";
    reportViewer(slot, value, cause);
  };
  // the page is being looked at, or it is not — the ONE thing only this side knows
  if (typeof document !== "undefined" && document.addEventListener) {
    document.addEventListener("visibilitychange", () => {
      send(document.hidden ? "away" : "watching", document.hidden ? "hidden" : "shown");
    });
    // a page that is going away says so before it stops being able to
    window.addEventListener("pagehide", () => send("away", "unloaded"));
    window.addEventListener("pageshow", () => send("watching", "restored"));
  }
  // the freeze/resume pair (Page Lifecycle API): a frozen page is not watching,
  // and saying so is the difference between "the user came back" and "the
  // session died while nobody was looking"
  if (typeof document !== "undefined" && document.addEventListener) {
    document.addEventListener("freeze", () => send("away", "frozen"));
    document.addEventListener("resume", () => send("watching", "resumed"));
  }
  // and the first report: this page is up and being looked at right now
  send(document && document.hidden ? "away" : "watching", document && document.hidden ? "hidden" : "shown");
}

export { ORDER, factsOf, factsLine, saidOf, armJournal, foldOf, askFold, onFold, reportViewer, watchViewer };
