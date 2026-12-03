// A settings save must reach the NEXT turn of an EXISTING tab.
//
// The loop instance is cached per slot and built from the settings file, so a
// model switch used to leave every open tab on the model it was built with
// (the reported "I changed the model and the session kept the old one"). The
// fix is a fingerprint (llmSettingsRev) compared before an instance is reused,
// with one exception: never replace an instance that is mid-drive.
//
// Run: node tests/model-switch-test.js
const fs = require("fs");
const os = require("os");
const path = require("path");
const { check, summary, slicer } = require("./harness.js");

const ROOT = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const home = fs.mkdtempSync(path.join(os.tmpdir(), "clutch-model-switch-"));
const settingsPath = path.join(home, ".clutch", "settings.json");
const saved = {
  HOME: process.env.HOME,
  UPSTREAM: process.env.CLUTCH_LLM_UPSTREAM,
  KEY: process.env.CLUTCH_API_KEY,
};

function writeSettings({ model, protocol = "", effort = "", key = "test-key" }) {
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(
    settingsPath,
    JSON.stringify({
      model,
      api_protocol: protocol,
      reasoning_effort: effort,
      base_url: "http://127.0.0.1:1",
      api_key: key,
    })
  );
}

function restore() {
  process.env.HOME = saved.HOME;
  if (saved.UPSTREAM === undefined) delete process.env.CLUTCH_LLM_UPSTREAM;
  else process.env.CLUTCH_LLM_UPSTREAM = saved.UPSTREAM;
  if (saved.KEY === undefined) delete process.env.CLUTCH_API_KEY;
  else process.env.CLUTCH_API_KEY = saved.KEY;
  try {
    fs.rmSync(home, { recursive: true, force: true });
  } catch (e) {
    /* best effort */
  }
}

async function main() {
  process.env.HOME = home;
  process.env.CLUTCH_LLM_UPSTREAM = "http://127.0.0.1:1";
  process.env.CLUTCH_API_KEY = "test-key";

  const { llmSettingsRev } = require("../ui/run-session.js");

  // ---- 1. the fingerprint follows every fact the loop is built with ---------
  writeSettings({ model: "model-a", protocol: "", effort: "" });
  const a = llmSettingsRev();

  writeSettings({ model: "model-b", protocol: "", effort: "" });
  const b = llmSettingsRev();
  check(a !== b, "a model change changes the fingerprint (the next turn rebuilds)");

  writeSettings({ model: "model-b", protocol: "responses", effort: "" });
  const c = llmSettingsRev();
  check(b !== c, "a protocol change does too");

  writeSettings({ model: "model-b", protocol: "responses", effort: "high" });
  const d = llmSettingsRev();
  check(c !== d, "and a reasoning-effort change");

  process.env.CLUTCH_API_KEY = "another-key";
  const e = llmSettingsRev();
  check(d !== e, "and a key change (the key is fingerprinted, never logged)");

  // A round trip back to the same settings is the same fingerprint (no rebuild
  // for a save that changed nothing the loop uses).
  process.env.CLUTCH_API_KEY = "test-key";
  writeSettings({ model: "model-b", protocol: "responses", effort: "high" });
  check(llmSettingsRev() === d, "an unchanged save is the same fingerprint");

  // ---- 2. the shells compare it before reusing an instance -------------------
  const main = read("ui/src/host/main.ts");
  check(/const \{ createSessionRun, llmSettingsRev \} = require\("\.\/run-session"\);/.test(main),
    "the desktop shell imports the fingerprint");
  check(/const rev = typeof llmSettingsRev === "function" \? llmSettingsRev\(\) : "";/.test(main),
    "it computes it at the one instance-building path");
  check(/inst\.rev === rev/.test(main), "an instance from other settings is not reused");
  check(/inst\.driving/.test(main) && /inst\.driving = true;/.test(main),
    "but one that is mid-drive is never replaced (two loops on one turn)");
  check(/rev, driving: false/.test(main), "the built instance remembers what it was built from");

  const android = read("android/host/src/android-host.ts");
  check(/mod\.llmSettingsRev/.test(android) && /inst\.rev === rev/.test(android),
    "the phone's host compares the same fingerprint");
  check(/inst\.driving = true;/.test(android), "and keeps the same mid-drive exception");

  // ---- 3. the save announces itself to the status bar ------------------------
  check(/document\.dispatchEvent\(new CustomEvent\("clutch:settings-saved"\)\)/.test(read("ui/src/renderer/settings.ts")),
    "a successful settings save announces itself (the status bar's model repaints)");
  check(/addEventListener\("clutch:settings-saved", paintModel\)/.test(read("ui/src/renderer/status-bar.ts")),
    "and the status bar listens for it");

  const { fnBody } = slicer(read("ui/src/renderer/settings.ts"));
  const push = fnBody("pushSettings");
  check(push.indexOf("window.clutchSettings.save") < push.indexOf('apiFetch("/api/settings"'),
    "the mirror file is written BEFORE the live session is told: a save works with no session");
  // ...and before this window's OWN copy, because the copy is a memory of the save and
  // the file is the save: a copy written first outlives a refusal, which is the "it says
  // saved and the next run still uses the old model" report in its other direction
  check(push.indexOf("window.clutchSettings.save") < push.indexOf('localStorage.setItem("clutch_llm"'),
    "and before this window's copy of it, so a refusal leaves no copy claiming it landed");
  check(/noteHostSettings\(now\)/.test(push),
    "a save the host confirmed moves the page's own answer with the file it wrote");
  const bar = read("ui/src/renderer/status-bar.ts");
  check(/onHostSettings\(paintModel\)/.test(bar),
    "the status bar repaints when the FILE's answer arrives or moves");
  check(/hostSettings\(\)/.test(bar),
    "and reads the model from that answer, not from the localStorage copy it paints meanwhile");
  check(/hostSettingsFailure\(\)/.test(bar),
    "a settings file that cannot be read is what its title says, not 'no model configured'");
  check(/catch \(e\) \{\s*console\.warn\("\[settings\] the session did not take the update/.test(push),
    "a session that cannot answer is not a failed save");

  // ---- 4. the loop's retry notes stop looking like the user's tasks ---------
  // The line says what it is: ui/src/host/run.ts writes `note` on the
  // user_message (agent/events.py declares it), and the page paints by that
  // name. The two sentences are matched only for a line written before the
  // field existed — never as the classifier this build relies on.
  const render = read("ui/src/renderer/render-events.ts");
  const notes = read("ui/src/renderer/loop-notes.ts");
  const run = read("ui/src/host/run.ts");
  check(/const note = loopNoteKind\(ev, said\);/.test(render),
    "the task row asks what kind of user_message this is before painting it");
  check(/event internal-note/.test(render),
    "and a note is a quiet retry row, not a task with a rollback gesture");
  check(/NOTE_PROSE\[note\]/.test(render),
    "whose words come from the page's own table (render-events.ts does not print the note's raw text)");
  check(/note: "empty_response"/.test(run) && /note: "max_tokens"/.test(run),
    "the loop NAMES both notes it writes, so the row needs no guess");
  check(/note: str = ""/.test(read("agent/events.py")),
    "and the field survives the round trip: agent/events.py declares it (an undeclared field is dropped)");
  check(/if \(ev && ev\.note\) return String\(ev\.note\);/.test(notes),
    "the reader answers by the field, first and always");
  check(/Your previous reply contained no visible text/.test(notes) &&
        /ERROR: The previous response hit the max_tokens limit/.test(notes),
    "the old sentences survive only as the older-log path (a .clc this build did not write)");

  restore();
  summary("model-switch-test.js");
}

main().catch((e) => {
  restore();
  console.error("FAIL:", e && (e.stack || e.message || e));
  process.exit(1);
});
