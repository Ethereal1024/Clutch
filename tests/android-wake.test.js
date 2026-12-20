// The phone's wake policy, as a checked fact (P5-2/P5-3).
//
// The engine decides, the native shell only reads: android-host.js writes two
// one-word files under HOME, TunnelService holds the CPU awake while either of
// them says yes, and MainActivity offers the generic battery-settings prompt for
// the same two reasons. This suite pins the seam between those three files — the
// file names, the exact words, who writes and who only reads — because nothing
// here can be run: no device, no Android SDK, no Kotlin compiler in this checkout.
//
// The failure this guards against is a silent one: a renamed word on one side
// leaves the service reading a file that never says yes, and a phone that goes
// flat or freezes mid-turn with no error anywhere.
//
// Section 9 pins the other half: the two things a one-word file cannot say by
// itself. WHEN it changed — a FileObserver on the engine's own writes, not a
// sample grid that can miss a short turn entirely. WHETHER the writer is still
// there — NodeEngine's node thread reports its exit, and no word decides anything
// once that thread is gone.
//
// Run: node tests/android-wake.test.js
const fs = require("fs");
const path = require("path");
const { check, summary, slicer } = require("./harness.js");

const ROOT = path.join(__dirname, "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");

const HOST = read("android/host/src/android-host.ts");
const SERVICE = read("android/app/src/main/java/io/clutch/mobile/TunnelService.kt");
const ACTIVITY = read("android/app/src/main/java/io/clutch/mobile/MainActivity.kt");
const ENGINE = read("android/app/src/main/java/io/clutch/mobile/NodeEngine.kt");
const STRINGS = read("android/app/src/main/res/values/strings.xml");
const DESKTOP = read("ui/main.js");

const word = (how, text) => {
  const m = how.exec(text);
  return m ? m[1] : null;
};

// The JS function bodies this suite needs: the harness's own slicer, so a
// function that moves inside the file keeps working.
const jsBody = (src, name) => slicer(src).fnBody(name);

// Kotlin has no slicer here, and the files are read as text: cut from the
// declaration to the end of the block that follows its signature.
function ktBody(src, decl) {
  const at = src.indexOf(decl);
  if (at < 0) return "";
  const open = src.indexOf("{", at);
  if (open < 0) return "";
  return src.slice(open, slicer(src).bodyEnd(open));
}

function main() {
  // ---- 1. one word, three files: they have to agree ----
  //
  // Asked twice, once per marker: the host's word, the service's comparison and
  // the activity's prompt are the same literal, and the literal is the expected
  // one (a rename on one side alone is exactly the silent failure this suite
  // exists for).
  {
    const pairs = [
      {
        what: "a running turn",
        name: "private fun runBusy()",
        want: "busy",
        written: word(/writeMarker\(runMarker,\s*busy\s*\?\s*"([^"]+)"\s*:\s*"[^"]+"\)/, HOST),
        prompted: word(/markerSays\(RUN_STATE_MARKER,\s*"([^"]+)"\)/, ACTIVITY),
      },
      {
        what: "a standing tunnel intent",
        name: "private fun wantsTunnel()",
        want: "wanted",
        written: word(/writeMarker\(wakeMarker,\s*state\s*&&\s*state\.armed\s*\?\s*"([^"]+)"\s*:\s*"[^"]+"\)/, HOST),
        prompted: word(/markerSays\(TUNNEL_STATE_MARKER,\s*"([^"]+)"\)/, ACTIVITY),
      },
    ];
    for (const p of pairs) {
      // ktBody, not a window: the doc comment above these functions is long and a
      // character budget would start matching text instead of code
      const read_ = word(/trim\(\)\s*==\s*"([^"]+)"/, ktBody(SERVICE, p.name));
      check(p.written === p.want, `the host writes "${p.want}" for ${p.what} (got ${p.written || "—"})`);
      check(Boolean(read_), `the service compares the ${p.what} marker to a literal word`);
      check(Boolean(p.prompted), `the activity compares the ${p.what} marker to a literal word`);
      check(
        p.written !== null && p.written === read_,
        `the service reads the word the host writes (host "${p.written || "—"}" / service "${read_ || "—"}")`
      );
      check(
        p.written !== null && p.written === p.prompted,
        `the activity prompts on the word the host writes (host "${p.written || "—"}" / activity "${p.prompted || "—"}")`
      );
    }
    // "up" is the HOP's word — ui/tunnel-ladder.js tunnelStatus().active, and this
    // service's own wakeReason reasons. The marker carries the standing INTENT,
    // which is true through a redial, so the two facts must not share a spelling:
    // that overload is how "an engine is running" got read as "a tunnel is up".
    check(
      pairs[1].written !== "up",
      'the tunnel marker does not say "up" (that word belongs to the hop, not to the intent)'
    );
  }

  // ---- 2. the file names agree too, and only the host writes them ----
  {
    check(/"run\.state"/.test(HOST), 'the host names the file "run.state"');
    check(/RUN_STATE_MARKER\s*=\s*"run\.state"/.test(SERVICE), 'the service names the same file "run.state"');
    check(/RUN_STATE_MARKER\s*=\s*"run\.state"/.test(ACTIVITY), 'the activity names the same file "run.state"');
    // a marker the native side wrote would be native guessing: it reads, period
    check(!/runMarker\s*\.\s*writeText/.test(SERVICE), "the service never writes the run marker");
    check(
      !/\b(runMarker|marker)\s*\.\s*(writeText|writeBytes|delete|createNewFile)\s*\(/.test(SERVICE),
      "and never opens or removes either one (the engine owns both files, and its boot clears them)"
    );
    check(
      !/["']run\.state["']/.test(DESKTOP),
      "the desktop shell knows nothing about a wake marker (no service to tell)"
    );
  }

  // ---- 3. the host derives it from the loop's busy edges, and clears it at boot ----
  {
    check(/onBusy:\s*\(b\) =>/.test(HOST) && /writeRunMarker\(busySlots\.size > 0\)/.test(HOST), "the android host hands the loop's busy edges to the marker writer (any busy slot keeps it awake)");
    check(!/onBusy/.test(DESKTOP), "the desktop shell passes no onBusy: there is no native service there");
    const run = jsBody(HOST, "ensureRun");
    check(/onBusy:\s*\(b\) =>/.test(run) && /busySlots/.test(run), "and it does so on the ONE instance-building path");

    const boot = jsBody(HOST, "start");
    check(Boolean(boot), "the host has a start() body");
    const staleRun = boot.indexOf('fs.unlinkSync(path.join(os.homedir(), "run.state"))');
    const staleTunnel = boot.indexOf('fs.unlinkSync(path.join(os.homedir(), "tunnel.state"))');
    const bound = boot.indexOf("createBridgeServer");
    check(staleRun > 0, "boot clears a stale run marker from a previous process life");
    check(staleTunnel > 0 && staleRun > staleTunnel, "right beside the tunnel marker it mirrors");
    check(
      bound > 0 && staleRun < bound,
      "before the bridge is created: no window can drive a turn before that point"
    );
  }

  // ---- 4. the service holds the CPU for EITHER reason, and says which ----
  {
    const reason = ktBody(SERVICE, "private fun wakeReason()");
    check(Boolean(reason), "TunnelService answers a reason, not a boolean");
    check(/wantsTunnel\(\)/.test(reason), "it asks the tunnel marker");
    check(/runBusy\(\)/.test(reason), "and the run marker");
    check(/else\s*->\s*null/.test(reason), "with null as the one 'neither' answer");

    check(
      /applyWakeState\(wakeReason\(\)\)/.test(SERVICE),
      "the watch applies that answer (the two markers are ORed, in one place)"
    );
    check(
      /private fun acquireWakeLocks\(why:\s*String\)/.test(SERVICE),
      "acquiring takes the reason with it"
    );
    check(/\[wake\] CPU held: \$why/.test(SERVICE), "so the log names WHICH reason held the CPU");
    check(
      /\[wake\] CPU released: neither a tunnel nor a running turn wants it/.test(SERVICE),
      "and the release log says which two it let go"
    );
    check(
      !/acquireWakeLocks\(\)/.test(SERVICE),
      "no call site acquires without a reason (that is how the old hardcoded line came back)"
    );
  }

  // ---- 4b. the same markers drive the non-zero audio keepalive ----
  {
    const apply = ktBody(SERVICE, "private fun applyWakeState(reason: String?)");
    check(Boolean(apply), "TunnelService has one marker-driven applyWakeState");
    check(
      /if\s*\(reason\s*!=\s*null\)\s*\{[\s\S]*?acquireWakeLocks\(reason\)[\s\S]*?audioKeepAlive\.start\(reason\)/.test(apply),
      "a wanted reason starts the audio keepalive beside the CPU lock"
    );
    check(
      /else\s*\{[\s\S]*?releaseWakeLocks\(\)[\s\S]*?audioKeepAlive\.stop\(\)/.test(apply),
      "and an idle reason stops it beside releasing the CPU lock"
    );
    const destroy = ktBody(SERVICE, "override fun onDestroy()");
    check(
      Boolean(destroy) && /audioKeepAlive\.stop\(\)/.test(destroy),
      "onDestroy stops the audio track as well"
    );
    check(
      (SERVICE.match(/audioKeepAlive\.start\(/g) || []).length === 1,
      "the keepalive has exactly one start site: no second daemon can start on its own"
    );
    check(
      /private inner class AudioKeepAlive/.test(SERVICE) &&
        /AudioAttributes\.USAGE_MEDIA/.test(SERVICE) &&
        /AudioAttributes\.CONTENT_TYPE_MUSIC/.test(SERVICE) &&
        /AudioTrack\.MODE_STREAM/.test(SERVICE) &&
        /AudioFormat\.ENCODING_PCM_16BIT/.test(SERVICE) &&
        /AudioTrack\.WRITE_BLOCKING/.test(SERVICE),
      "the keepalive is one streaming PCM media track"
    );
    const amp = /const val AUDIO_AMPLITUDE\s*=\s*([0-9.]+)/.exec(SERVICE);
    const gain = /const val AUDIO_TRACK_VOLUME\s*=\s*([0-9.]+)f/.exec(SERVICE);
    check(Boolean(amp) && Number(amp[1]) > 0, "the PCM amplitude is non-zero");
    check(Boolean(gain) && Number(gain[1]) > 0 && Number(gain[1]) <= 0.01, "the track gain is non-zero but effectively silent");
    check(
      /Math\.sin\([\s\S]{0,160}?AUDIO_AMPLITUDE/.test(SERVICE) &&
        /setVolume\(AUDIO_TRACK_VOLUME\)/.test(SERVICE) &&
        !/setVolume\(0f\)/.test(SERVICE),
      "samples and gain are both non-zero, so a zero-data/muted fake-audio detector cannot classify it as paused"
    );
    check(
      /t\.play\(\)[\s\S]{0,200}?Thread\([\s\S]{0,120}?loop\(t\)/.test(SERVICE),
      "playback and its writer thread start together"
    );
    check(
      /\[wake\] audio keepalive off/.test(SERVICE) && /\[wake\] audio keepalive unavailable/.test(SERVICE),
      "start/stop/failure are logged under the existing [wake] tag"
    );
    check(
      !/requestAudioFocus/.test(SERVICE),
      "the keepalive does not request audio focus, so it does not interrupt other playback"
    );
  }

  // ---- 5. P5-3: the battery-settings offer follows the same two facts, once ----
  {
    const offer = ktBody(ACTIVITY, "private fun offerBatteryExemption()");
    check(Boolean(offer), "MainActivity has the battery-settings offer");
    check(/batteryExemptionAsked\(\)/.test(offer), "it is still gated on 'already asked'");
    const req = ktBody(ACTIVITY, "private fun requestBatteryExemption()");
    check(
      !/isIgnoringBatteryOptimizations\s*\(/.test(offer) && !/isIgnoringBatteryOptimizations\s*\(/.test(req),
      "an AOSP Doze whitelist answer does not short-circuit the ask: builds can freeze on their own policy"
    );
    check(
      !/PowerPolicy|isXiaomi|MILLET|HyperOS|Xiaomi|Redmi|POCO|protectedFromScreenOff|noRestrict/.test(
        ACTIVITY + req + STRINGS
      ),
      "no manufacturer, brand, or vendor-private setting is hardcoded in the native shell"
    );
    check(
      /markerSays\(TUNNEL_STATE_MARKER,\s*"wanted"\)/.test(offer),
      "a standing tunnel intent is one reason"
    );
    check(
      /markerSays\(RUN_STATE_MARKER,\s*"busy"\)/.test(offer),
      "a turn being driven right now is the other"
    );
    check(
      /if\s*\(!NodeEngine\.isRunning\(\)\)\s*return/.test(offer),
      "and neither marker is believed while the engine that wrote it is gone"
    );
    check(/if\s*\(!tunnel\s*&&\s*!turn\)\s*return/.test(offer), "and neither one means no prompt at all");
    check(
      /setNegativeButton\(R\.string\.battery_later\)\s*\{\s*_,\s*_\s*->\s*markBatteryExemptionAsked\(\)\s*\}/.test(offer),
      "'later' is remembered as the answer"
    );
    check(
      /setPositiveButton\(R\.string\.battery_action\)\s*\{\s*_,\s*_\s*->\s*markBatteryExemptionAsked\(\)\s*requestBatteryExemption\(\)\s*\}/.test(
        offer
      ),
      "tapping 'go to settings' also counts as answered, so returning does not loop the dialog"
    );
    check(
      /setOnCancelListener\s*\{\s*markBatteryExemptionAsked\(\)\s*\}/.test(offer),
      "a dismiss counts as 'later' too"
    );
    check(
      !/markBatteryExemptionAsked\(\)\s*\n\s*AlertDialog/.test(offer),
      "the offer is no longer remembered before it is shown"
    );
    check(/R\.string\.battery_title_turn/.test(offer), "the turn case gets its own title");
    check(/R\.string\.battery_message_turn/.test(offer), "and its own message");
    check(
      /<string name="battery_title_turn">[^<]{4,}<\/string>/.test(STRINGS) &&
        /<string name="battery_message_turn">[^<]{20,}<\/string>/.test(STRINGS),
      "both strings exist, and are sentences rather than placeholders"
    );
    const bm = (STRINGS.match(/<string name="battery_message">([^<]+)<\/string>/) || [])[1] || "";
    const bmt = (STRINGS.match(/<string name="battery_message_turn">([^<]+)<\/string>/) || [])[1] || "";
    check(
      /系统/.test(bm) && /后台/.test(bm) && /系统/.test(bmt) && /后台/.test(bmt),
      "the generic copy points at the system's own battery/background setting, not one vendor's label"
    );
    check(
      /ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS/.test(req) &&
        /ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS/.test(req),
      "it uses the platform battery-settings intent with the settings-list fallback"
    );
    // the shared reader is one place, so a new marker cannot invent its own IO
    check(
      /private fun markerSays\(name:\s*String,\s*word:\s*String\)/.test(ACTIVITY),
      "one reader for both markers"
    );
    check(
      /file\.isFile\s*&&\s*file\.readText\(\)\.trim\(\)\s*==\s*word/.test(ACTIVITY),
      "which compares the exact word, never 'the file exists'"
    );
  }

  // ---- 5b. one generic path, no OEM gate, and removed mechanisms stay gone ----
  {
    const policyFile = path.join(ROOT, "android/app/src/main/java/io/clutch/mobile/PowerPolicy.kt");
    check(!fs.existsSync(policyFile), "PowerPolicy is gone: no vendor-setting reader beside the other native files");
    const native = [
      ACTIVITY,
      SERVICE,
      ENGINE,
      read("android/app/src/main/AndroidManifest.xml"),
      STRINGS,
    ].join("\n");
    check(
      !/MILLET_NO_RESTRICT_APP|Build\.MANUFACTURER|Build\.BRAND|isXiaomi|protectedFromScreenOff|noRestrict/.test(
        native
      ),
      "no vendor-private settings key or manufacturer/brand branch in the native shell"
    );
    check(
      !/HyperOS|Xiaomi|Redmi|POCO|_xiaomi|省电策略设为/.test(native),
      "no OEM-branded battery copy or comment in the shipped native files"
    );

    // The mechanisms the device run proved either ineffective or only acceptance
    // scaffolding are gone, so they cannot quietly return: no Wi-Fi lock (only the
    // CPU lock showed any effect on the marker-driven path), no runtime diag file,
    // no temporary log-ship patch in the host or the asset list.
    check(
      !/WifiLock|WifiManager/.test(SERVICE) &&
        !/ACCESS_WIFI_STATE/.test(read("android/app/src/main/AndroidManifest.xml")),
      "no WifiLock (and no ACCESS_WIFI_STATE permission) beside the one CPU lock"
    );
    check(
      !fs.existsSync(path.join(ROOT, "android/app/src/main/java/io/clutch/mobile/RuntimeDiag.kt")) &&
        !fs.existsSync(path.join(ROOT, "android/app/src/main/java/io/clutch/mobile/Diag.kt")) &&
        !/RuntimeDiag|\bDiag\./.test(SERVICE) &&
        !/RuntimeDiag|\bDiag\./.test(ACTIVITY),
      "the acceptance-only diag files are gone and neither service nor activity writes diag.log"
    );
    check(
      !/logShip|log-ship/.test(HOST) &&
        !/log-ship\.js/.test(read("scripts/sync-android-host.sh")) &&
        !fs.existsSync(path.join(ROOT, "ui/src/host/log-ship.ts")) &&
        !fs.existsSync(path.join(ROOT, "tests/log-ship.test.js")),
      "the temporary log-ship patch is removed from the phone host and its asset list"
    );
    check(/\[battery\] asking/.test(ACTIVITY) && /\[battery\] settings opened/.test(ACTIVITY), "MainActivity logs the battery ask and which settings intent opened");
  }

  // ---- 6. the desktop host is untouched by all of this ----
  {
    check(!/["']tunnel\.state["']/.test(DESKTOP), "the desktop shell writes no wake marker either");
    check(
      /onBusy/.test(fs.readFileSync(path.join(ROOT, "ui/run-session.js"), "utf8")),
      "the port exists in the loop that both shells share"
    );
  }

  // ---- 7. the writer itself, driven: one word, written only when it changes ----
  //
  // The host's own marker plumbing, pulled out of the source and run against a
  // fake HOME. A marker is watched by a foreground service (a FileObserver sees
  // each write, and a reconcile re-reads it once a minute), so "write only on a
  // change" is what keeps every real edge from waking the service for a word that
  // did not move; and a write that throws must never take the engine down with it.
  {
    const { bodyEnd, sigBodyOpen } = slicer(HOST);
    const fnText = (name) => {
      const at = HOST.indexOf("function " + name + "(");
      if (at < 0) throw new Error("missing function: " + name);
      return HOST.slice(at, bodyEnd(sigBodyOpen(at)));
    };

    const files = new Map();
    const writes = [];
    const logs = [];
    let failWrites = false;
    const fakeFs = {
      readFileSync(p) {
        if (!files.has(p)) {
          const e = new Error(`ENOENT: no such file, open '${p}'`);
          e.code = "ENOENT";
          throw e;
        }
        return files.get(p);
      },
      writeFileSync(p, v) {
        if (failWrites) throw new Error("EACCES: permission denied");
        writes.push([p, String(v)]);
        files.set(p, String(v));
      },
    };
    const writeMarker = new Function(
      "fs",
      "log",
      `${fnText("writeMarker")}\nreturn writeMarker;`
    )(fakeFs, (m) => logs.push(m));

    check(writes.length === 0, "reading the source writes nothing by itself");
    writeMarker("/home/x/run.state", "busy");
    check(writes.length === 1 && files.get("/home/x/run.state") === "busy", "a missing marker is written");
    writeMarker("/home/x/run.state", "busy");
    writeMarker("/home/x/run.state", "busy");
    check(writes.length === 1, `the same word is not rewritten (one write per change: got ${writes.length} writes)`);
    writeMarker("/home/x/run.state", "idle");
    check(writes.length === 2 && files.get("/home/x/run.state") === "idle", "a changed word is written");
    failWrites = true;
    let threw = null;
    try {
      writeMarker("/home/x/run.state", "busy");
    } catch (e) {
      threw = e;
    }
    check(threw === null, "a write that fails does not throw into the caller");
    check(
      logs.length === 1 && /could not write \/home\/x\/run\.state/.test(logs[0]),
      `and it is logged with the file it could not write (got ${logs.join(" | ") || "—"})`
    );
  }

  // ---- 8. the busy edge becomes the word, and back ----
  {
    const { bodyEnd, sigBodyOpen } = slicer(HOST);
    const at = HOST.indexOf("function writeRunMarker(");
    check(at > 0, "the host has one run-marker writer");
    // the marker's own path constant, so the test drives the REAL destination
    const cut = HOST.lastIndexOf("const runMarker", at);
    check(cut > 0, "and the file it writes is a named constant above it");
    const chunk = HOST.slice(cut, bodyEnd(sigBodyOpen(at)));
    const seen = [];
    const writeRunMarker = new Function(
      "os",
      "path",
      "writeMarker",
      `${chunk}\nreturn writeRunMarker;`
    )(require("os"), require("path"), (file, want) => seen.push([file, want]));
    writeRunMarker(true);
    writeRunMarker(false);
    check(
      seen.length === 2 && seen[0][1] === "busy" && seen[1][1] === "idle",
      `true is "busy" and false is "idle" (got ${seen.map((s) => s[1]).join(",") || "—"})`
    );
    check(
      seen[0][0] === seen[1][0] && seen[0][0] === path.join(require("os").homedir(), "run.state"),
      `both edges write the same file under HOME (got ${seen[0][0]})`
    );
  }

  // ---- 9. WHEN and WHETHER: the edge from the kernel, the exit from the engine ----
  //
  // The two questions a one-word file cannot answer, and the two proxies this
  // batch deleted:
  //
  //   WHEN — a file is state, so a reader that wants the EDGE had to sample it.
  //   The service sampled every 2s: a turn shorter than the grid held nothing at
  //   all, and every real edge gained or lost its lock up to 2s late. The engine's
  //   write is an event the kernel delivers, so the watch is a FileObserver on the
  //   two names in filesDir — the same directory and the same names the engine
  //   writes.
  //
  //   WHETHER — a word is true only while the process that wrote it is running, and
  //   a marker has no liveness of its own: a turn killed mid-step left "busy"
  //   forever. The node thread is the only party that can say it is gone, and while
  //   it is not running no word decides anything. (Node runs IN the app process, so
  //   "the engine died" is not "the process died": only that thread's own exit
  //   fires, and only it can.)
  {
    check(
      !/MARKER_POLL_MS/.test(SERVICE),
      "the service has no 2s sample grid any more (a turn shorter than it held nothing at all)"
    );
    check(
      /FileObserver\s*\(\s*filesDir\.absolutePath\s*,\s*FileObserver\.CLOSE_WRITE\s*or\s*FileObserver\.MOVED_TO\s*or\s*FileObserver\.DELETE\s*\)/.test(
        SERVICE
      ),
      "the watch is a FileObserver on the engine's own directory: the write, a rename, and the word going away"
    );
    check(
      /path\s*!=\s*STATE_MARKER\s*&&\s*path\s*!=\s*RUN_STATE_MARKER/.test(
        ktBody(SERVICE, "private fun markerWatcher()")
      ),
      "and only the two names the engine writes reach the classifier"
    );
    const watcher = ktBody(SERVICE, "private fun markerWatcher()");
    check(
      /handler\.removeCallbacks\(onMarkerWrite\)/.test(watcher) && /handler\.post\(onMarkerWrite\)/.test(watcher),
      "the event is handed to the main looper, where the lock state lives"
    );
    check(
      /catch\s*\(e:\s*Exception\)\s*\{[\s\S]{0,240}?\[wake\] cannot watch the markers/.test(SERVICE),
      "a platform that refuses the watch logs it and degrades to the reconcile instead of throwing"
    );
    check(
      /markerWatch\?\.startWatching\(\)/.test(SERVICE) && /markerWatch\?\.stopWatching\(\)/.test(SERVICE),
      "the watch starts with the service and stops with it (an observer outliving its service is a leak)"
    );
    check(
      /RECONCILE_MS\s*=\s*60_000L/.test(SERVICE) && /postDelayed\(this,\s*RECONCILE_MS\)/.test(SERVICE),
      "one slow look a minute stays, as the exit for a channel that never answered"
    );
    const reason = ktBody(SERVICE, "private fun wakeReason()");
    check(
      /if\s*\(!engineAlive\)\s*return\s+null/.test(reason),
      "no word decides anything while the engine is not running (a leftover is not a promise)"
    );
    const start = ktBody(SERVICE, "override fun onStartCommand(");
    check(
      /engineAlive\s*=\s*NodeEngine\.isRunning\(\)/.test(start),
      "and 'running' is asked of NodeEngine, not inferred from 'we called start'"
    );
    check(
      /NodeEngine\.onExit\s*=\s*\{\s*code\s*->/.test(start),
      "the exit comes from the thread that runs node"
    );
    check(
      /engineAlive\s*=\s*false/.test(start) && /applyWakeState\(null\)/.test(start),
      "on exit the locks are released at once, without waiting for a timer"
    );
    check(
      /NodeEngine\.onExit\s*=\s*null/.test(SERVICE),
      "and a listener aimed at a destroyed service is cleared"
    );

    // NodeEngine answers two DIFFERENT questions, and this is the pair the 0.2.6
    // crash came from — they were one flag there, so the answer to "may this
    // process start an engine" was read as "is the engine alive", and a second
    // caller booted a second node inside the same process.
    //
    //   started — one start per process, never cleared: libnode initialises V8 and
    //             its platform once per process, and the start WIPES
    //             filesDir/nodejs-project, so a second call is not a retry: it is
    //             a second engine and a payload torn out from under the first.
    //   running — alive NOW, set by the caller that starts it and cleared by the
    //             node thread in a `finally` when the native call RETURNS, which
    //             is why native-lib.cpp must JOIN its pthread: the detach it used
    //             to do answered 0 the instant the thread was born, so `running`
    //             went false microseconds into a healthy engine's life.
    check(
      /private var running = false/.test(ENGINE) && /fun isRunning\(\): Boolean = running/.test(ENGINE),
      "NodeEngine answers 'is node on its thread now'"
    );
    check(
      /var onExit: \(\(Int\) -> Unit\)\? = null/.test(ENGINE),
      "and hands out the exit edge, with the code a bugreport needs"
    );
    const thread = ktBody(ENGINE, "fun ensureStarted(ctx: Context)");
    check(
      /if\s*\(started\)\s*return/.test(thread),
      "a second caller gets no second engine (the process has exactly one start to give)"
    );
    check(
      !/if\s*\(running\)\s*return/.test(thread),
      "and liveness is NOT what gates the start (an engine that exits cannot be started again in this process)"
    );
    check(
      thread.indexOf("started = true") > 0 && thread.indexOf("started = true") < thread.indexOf("copyProject(ctx)"),
      "the one start is claimed BEFORE the payload is wiped, so two callers cannot both wipe it"
    );
    check(
      thread.indexOf("running = true") > 0 && thread.indexOf("running = true") < thread.indexOf("Thread({"),
      "and a start in flight already counts as running (nothing may act on 'not yet')"
    );
    check(
      /finally\s*\{[\s\S]{0,160}?running = false[\s\S]{0,160}?onExit\?\.invoke\(code\)/.test(thread),
      "and the exit is fired from the node thread's finally: every way out, a throw included"
    );

    // the native half: the answer the Kotlin flag depends on
    const NATIVE = read("android/app/src/main/cpp/native-lib.cpp");
    const JNI = NATIVE.slice(NATIVE.indexOf("Java_io_clutch_mobile_NodeEngine_startNodeWithArguments"));
    check(
      /pthread_join\(tid,\s*nullptr\)/.test(JNI) && !/pthread_detach/.test(JNI),
      "the JNI call lasts as long as the engine: it joins node's pthread instead of detaching it"
    );
    check(
      /na->code = node::Start\(/.test(NATIVE) && /return static_cast<jint>\(code\)/.test(JNI),
      "and answers with node's own exit code, not 0 the moment its thread was created"
    );
  }

  summary("android-wake: two markers under HOME, one reader each way");
}

main();
