// Settings-mirror self-heal check: ~/.clutch/settings.json is derived state
// (session children + the LLM proxy read it) that only a UI save recreates.
// The app must rebuild it from the renderer's localStorage copy when it went
// MISSING, must NOT touch an existing healthy file (manual edits), and must not
// guess at a file that exists and does not parse: nothing may overwrite those
// bytes — the boot heal moves them aside (settings.json.corrupt) and rebuilds,
// every other caller reports them and writes nothing.
// Run: node tests/settings-mirror.test.js
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const Module = require("module");
const origLoad = Module._load;

// isolated home so the test never touches the real ~/.clutch
const FAKE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "clutch-settings-test-"));
const SETTINGS = path.join(FAKE_HOME, ".clutch", "settings.json");

// main.js needs electron + a redirected homedir; capture ipcMain.handle
// targets so the test can drive the real handlers
const handlers = new Map();
Module._load = function (request, ...rest) {
  if (request === "electron") {
    function BrowserWindow() {
      return { webContents: { id: 1 }, on: () => {}, loadFile: () => {} };
    }
    BrowserWindow.getAllWindows = () => [];
    return {
      app: {
        isPackaged: false,
        requestSingleInstanceLock: () => true,
        on: () => {},
        whenReady: () => Promise.resolve(),
        quit: () => {},
      },
      BrowserWindow,
      ipcMain: { handle: (name, fn) => handlers.set(name, fn), on: () => {} },
      session: { defaultSession: { clearCache: async () => {} } },
    };
  }
  if (request === "os") {
    const real = origLoad.call(this, request, ...rest);
    return { ...real, homedir: () => FAKE_HOME };
  }
  return origLoad.call(this, request, ...rest);
};

const CFG = {
  base_url: "https://api.example.com",
  model: "m1",
  api_key: "sk-test",
  reasoning_effort: "",
  api_protocol: "responses",
};

async function main() {
  delete require.cache[require.resolve("../ui/main")];
  require("../ui/main");
  await new Promise((r) => setImmediate(r)); // whenReady callback registers the handlers
  const ensure = handlers.get("settings:ensure");
  const save = handlers.get("settings:save");
  assert(ensure && save, "settings:ensure and settings:save are registered");

  let r;

  // 1. missing file -> rebuilt from the renderer's copy
  r = await ensure(null, CFG);
  assert.deepStrictEqual(r, { ok: true, healed: true, kept: "" }, "missing file heals");
  const onDisk = JSON.parse(fs.readFileSync(SETTINGS, "utf-8"));
  assert.strictEqual(onDisk.api_key, "sk-test", "healed file carries the key");
  assert.strictEqual(onDisk.base_url, "https://api.example.com", "healed file carries the upstream");
  assert.strictEqual(onDisk.api_protocol, "responses", "healed file carries the wire protocol knob");

  // 2. existing healthy file -> untouched (manual edits preserved)
  fs.writeFileSync(SETTINGS, JSON.stringify({ base_url: "https://manual.example", custom: "keep" }));
  r = await ensure(null, CFG);
  assert.deepStrictEqual(r, { ok: true, healed: false, kept: "" }, "existing file is not clobbered");
  assert.strictEqual(JSON.parse(fs.readFileSync(SETTINGS, "utf-8")).custom, "keep", "manual keys survive");

  // 3. corrupt file -> KEPT ASIDE, then rebuilt. Deriving "nothing configured"
  // from a file that exists and does not parse is what let the next save write a
  // one-key object over a hand-edited file whose ssh_secrets were the only copy
  // of a cached password — so no write may ever replace those bytes. But refusing
  // forever is a dead end on the phone, where the file sits under the app's own
  // filesDir: the boot heal holds the config the file was derived from, so it
  // moves the bytes to settings.json.corrupt (a rename: they are never destroyed)
  // and rebuilds. The answer names where they went, and the renderer says so too.
  fs.writeFileSync(SETTINGS, "{not json");
  r = await ensure(null, CFG);
  assert.deepStrictEqual(
    r,
    { ok: true, healed: true, kept: "settings.json.corrupt" },
    "a corrupt file is kept aside and rebuilt, and the answer says where: " + JSON.stringify(r)
  );
  assert.strictEqual(
    fs.readFileSync(SETTINGS + ".corrupt", "utf-8"),
    "{not json",
    "the bytes it could not read are all still there, under the kept name"
  );
  assert.strictEqual(
    JSON.parse(fs.readFileSync(SETTINGS, "utf-8")).api_key,
    "sk-test",
    "and the file is now the renderer's config, which was the whole point"
  );
  // the heal is the ONLY caller allowed to move them: a save still refuses, and
  // writes nothing over the file it cannot read
  fs.writeFileSync(SETTINGS, "{not json");
  r = await save(null, { api_key: "k1" });
  assert.strictEqual(r.ok, false, "a save over a corrupt file is refused");
  assert.match(r.error, /cannot be read/, "and says why: " + r.error);
  assert.match(r.error, /left untouched/, "and that its bytes were left alone");
  assert.strictEqual(fs.readFileSync(SETTINGS, "utf-8"), "{not json", "the corrupt bytes are still there");

  // 3b. parses, but is not a settings object (an array) -> the same treatment: the
  // bytes exist and are not this file's document, so they are not "nothing set".
  fs.writeFileSync(SETTINGS, "[1,2,3]");
  r = await ensure(null, CFG);
  assert.strictEqual(r.ok, true, "a wrong-shaped document is kept aside as well");
  assert.strictEqual(r.healed, true, "and the file is rebuilt");
  assert.strictEqual(
    r.kept,
    "settings.json.corrupt.1",
    "under a name no earlier quarantine holds: a second break must not be the end of the first copy — " + r.kept
  );
  assert.strictEqual(fs.readFileSync(SETTINGS + ".corrupt.1", "utf-8"), "[1,2,3]", "its bytes are kept");
  assert.strictEqual(
    fs.readFileSync(SETTINGS + ".corrupt", "utf-8"),
    "{not json",
    "and the copy kept before it is untouched"
  );

  // 4. blank object -> heals
  fs.writeFileSync(SETTINGS, "{}");
  r = await ensure(null, CFG);
  assert.strictEqual(r.healed, true, "blank file heals");

  // 5. save still merges (unknown keys preserved)
  fs.writeFileSync(SETTINGS, JSON.stringify({ base_url: "https://a", custom: "x" }));
  r = await save(null, { api_key: "k2" });
  assert.deepStrictEqual(r, { ok: true }, "save ok");
  const merged = JSON.parse(fs.readFileSync(SETTINGS, "utf-8"));
  assert.strictEqual(merged.api_key, "k2", "save writes the key");
  assert.strictEqual(merged.custom, "x", "save preserves unknown keys");

  // 6. the source mirror rides through the SAME save (report: "downloads and
  // uploads to the server still need a VPN"). On Android this file is the only
  // place mirrorPrefix() can read a mirror from, so what the UI's field writes has
  // to land here — merged next to whatever else the file holds, with the same
  // explicit rules as the knobs above: a value sets it, "" clears it, and a save
  // that does not mention it leaves it alone.
  fs.writeFileSync(SETTINGS, JSON.stringify({ base_url: "https://a", custom: "x", ssh_secrets: { "u@h:22": "s" } }));
  r = await save(null, { source_mirror: "  https://mirror.example/  " });
  assert.deepStrictEqual(r, { ok: true }, "a mirror-only save is a save");
  let withMirror = JSON.parse(fs.readFileSync(SETTINGS, "utf-8"));
  assert.strictEqual(withMirror.source_mirror, "https://mirror.example/", "the mirror is written trimmed");
  assert.strictEqual(withMirror.custom, "x", "and the keys the LLM knobs do not own survive it");
  assert.strictEqual(withMirror.ssh_secrets["u@h:22"], "s", "the secret cache survives it too");
  assert.strictEqual(withMirror.base_url, "https://a", "as does the endpoint beside it");

  r = await save(null, { api_key: "k3" });
  withMirror = JSON.parse(fs.readFileSync(SETTINGS, "utf-8"));
  assert.strictEqual(withMirror.source_mirror, "https://mirror.example/", "a save that does not mention the mirror keeps it (undefined keeps, like the knobs)");
  assert.strictEqual(withMirror.api_key, "k3", "while the key it does mention lands");

  r = await save(null, { source_mirror: "" });
  withMirror = JSON.parse(fs.readFileSync(SETTINGS, "utf-8"));
  assert.strictEqual(withMirror.source_mirror, "", "an empty string clears the knob back to github.com");

  // 7. settings:read — the answer the PAGE asks for instead of reading its own
  // localStorage copy (the status bar's model, the components panel's "reads are sent
  // under X", and settings.ts's own save). Three things it must get right: the fold the
  // loop actually reads, the key as a BOOLEAN (a page never needs the secret), and
  // "unreadable" reported rather than folded into "nothing configured".
  const read = handlers.get("settings:read");
  assert(read, "settings:read is registered");
  fs.writeFileSync(
    SETTINGS,
    JSON.stringify({
      base_url: "https://file.example",
      model: "file-model",
      api_key: "sk-secret",
      reasoning_effort: "high",
      api_protocol: "responses",
      source_mirror: "https://mirror.example",
      custom: "keep",
      ssh_secrets: { "u@h:22": "pw" },
    })
  );
  delete process.env.CLUTCH_SOURCE_MIRROR;
  let got = await read(null);
  assert.strictEqual(got.ok, true, "a healthy file answers");
  assert.strictEqual(got.settings.model, "file-model", "with the model the loop will run");
  assert.strictEqual(got.settings.base_url, "https://file.example", "and the endpoint it will post to");
  assert.strictEqual(got.settings.api_protocol, "responses", "and the wire knob");
  assert.strictEqual(got.settings.source_mirror, "https://mirror.example", "and the mirror the reads go through");
  assert.strictEqual(got.settings.api_key_set, true, "the key is reported as configured");
  assert.ok(!("api_key" in got.settings), "and never as the secret itself: a page that could read it would have to be trusted with it");
  assert.strictEqual(got.settings.exists, true, "an existing file says so");

  // the environment beats the file for the mirror (net-fetch's mirrorPrefix answers it
  // first): both are named, so the page can say which one is in force
  process.env.CLUTCH_SOURCE_MIRROR = "https://env.example/";
  got = await read(null);
  assert.strictEqual(got.settings.source_mirror_env, "https://env.example", "an environment mirror is reported beside the file's");
  delete process.env.CLUTCH_SOURCE_MIRROR;

  // absent is an answer ("this machine has never been configured") — different from
  // unreadable, which must not come back as a document at all
  fs.rmSync(SETTINGS);
  got = await read(null);
  assert.strictEqual(got.ok, true, "an absent file answers");
  assert.strictEqual(got.settings.exists, false, "as never configured");
  assert.strictEqual(got.settings.model, "", "with no model");
  assert.strictEqual(got.settings.api_key_set, false, "and no key");

  fs.writeFileSync(SETTINGS, "{not json");
  got = await read(null);
  assert.strictEqual(got.ok, false, "an unreadable file does not answer as an empty one");
  assert.match(got.error, /cannot be read/, "it says why: " + got.error);
  assert.strictEqual(fs.readFileSync(SETTINGS, "utf-8"), "{not json", "and reading it changed nothing");

  // 8. the write is ONE step on disk, not a truncate followed by a rewrite.
  //
  // writeFileSync opens with O_TRUNC, so between "empty" and "written" there is a
  // file that exists and does not parse — and a process killed in that window
  // (Android reclaims the app, the user swipes it away, the engine is stopped)
  // leaves exactly the file section 3 reports: every later launch says "Could not
  // rebuild ~/.clutch/settings.json" and nothing rewrites it. A temp file + rename
  // makes the tear impossible: a reader has the old document or the whole new one.
  //
  // Watched from the fs side: nothing may ever write the settings path itself, and
  // the rename must land a COMPLETE document that was already durable.
  fs.rmSync(SETTINGS);
  const seen = [];
  const realWrite = fs.writeFileSync;
  const realRename = fs.renameSync;
  const realOpen = fs.openSync;
  fs.openSync = function (file, ...rest) {
    seen.push(["open", String(file)]);
    return realOpen.call(fs, file, ...rest);
  };
  fs.writeFileSync = function (file, ...rest) {
    seen.push(["write", typeof file === "number" ? "fd" : String(file)]);
    return realWrite.call(fs, file, ...rest);
  };
  fs.renameSync = function (from, to) {
    // the whole document exists under the temp name BEFORE the name changes
    const doc = fs.readFileSync(String(from), "utf-8");
    seen.push(["rename", String(from), String(to), JSON.parse(doc)]);
    return realRename.call(fs, from, to);
  };
  try {
    r = await save(null, { api_key: "k-atomic", base_url: "https://atomic.example" });
  } finally {
    fs.openSync = realOpen;
    fs.writeFileSync = realWrite;
    fs.renameSync = realRename;
  }
  assert.deepStrictEqual(r, { ok: true }, "the save still answers ok");
  assert.ok(
    !seen.some((c) => c[0] === "write" && c[1] === SETTINGS),
    "the settings path is never opened for writing (that write is the tear)"
  );
  const moved = seen.filter((c) => c[0] === "rename");
  assert.strictEqual(moved.length, 1, "exactly one rename lands the file");
  assert.ok(
    moved[0][1].startsWith(SETTINGS + ".") && moved[0][1].endsWith(".tmp"),
    "from a temp file beside it (one filesystem, so the rename is atomic): " + moved[0][1]
  );
  assert.strictEqual(moved[0][2], SETTINGS, "onto the settings path itself");
  assert.strictEqual(moved[0][3].api_key, "k-atomic", "and the document it carries is the new one, whole");
  assert.strictEqual((fs.statSync(SETTINGS).mode & 0o777).toString(8), "600", "the file is still 0600");
  assert.deepStrictEqual(
    fs.readdirSync(path.dirname(SETTINGS)).filter((n) => n.endsWith(".tmp")),
    [],
    "and no temp file is left behind"
  );

  fs.rmSync(FAKE_HOME, { recursive: true, force: true });
  console.log("settings mirror: all passed");
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((e) => {
    console.error("FAIL:", e && (e.stack || e.message || e));
    process.exit(1);
  });
