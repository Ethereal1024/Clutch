// N3 artifact provider, hermetic: a local HTTP server plays the CI release
// host (index + prebuilt tar); the provider must download to the SAME cache
// the desktop uses, sha256-verify, cache-hit without re-downloading, reject a
// tampered artifact without leaving it behind, and return a `version` that is
// byte-identical to what the desktop's fileHash().slice(0,16) would produce —
// that value IS the remote's VERSION gate, so the gate runs unmodified.
// Run: node tests/android-provider-test.js
const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");

// N2 in test form: HOME -> sandbox before anything reads homedir()
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "clutch-android-prov-"));
const realHomedir = os.homedir.bind(os);
os.homedir = () => HOME;

const { createAndroidArtifactProvider } = require("../android/host/artifact-provider-android");
const { fileHash } = require("../ui/server-bundle"); // the desktop gate, for parity

const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const CACHE = path.join(HOME, ".clutch", "bundles");

// This APP's build, pinned before the first provider exists: every cache entry
// the provider writes is keyed by it, and section 8b changes it to prove an app
// update stops honouring the previous release's catalogue. On a real phone the
// value comes from the stamped ui/version.js beside the host.
process.env.CLUTCH_APP_VERSION = "0.2.3";

function serveArtifacts(tars) {
  // tars: Map<filename, Buffer>; the index is generated from it. Serialized
  // per request so the test can tamper with entries between calls.
  const index = {};
  for (const [file, buf] of tars) {
    // CI naming: agent-pylibs-<os>-<arch>-<libc>-<hash>.tar.gz
    const m = file.match(/^agent-pylibs-(.+)-([0-9a-f]{16})\.tar\.gz$/);
    if (!m) throw new Error("bad fixture name: " + file);
    index[m[1]] = { file, sha256: sha256(buf), version: m[2] };
  }
  const fetches = [];
  const server = http.createServer((req, res) => {
    fetches.push(req.url);
    if (req.url === "/pylibs-index.json") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify(index));
    }
    const name = decodeURIComponent(req.url.replace(/^\//, ""));
    const buf = tars.get(name);
    if (!buf) {
      res.writeHead(404);
      return res.end("no such artifact");
    }
    res.writeHead(200, { "Content-Type": "application/gzip" });
    res.end(buf);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const base = `http://127.0.0.1:${server.address().port}`;
      resolve({
        url: base + "/pylibs-index.json",
        index,
        fetches,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

// A stand-in accelerator: everything lives under /m/<the absolute url it asked
// for>, routed by basename (a real one maps the URL; this one only has to record
// what was asked for). Nothing outside /m/ is served, so a read that skipped the
// mirror would show up as a 404 here rather than as a success.
function serveMirror(indexJson, tars) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url);
    const name = decodeURIComponent(req.url.split("?")[0]);
    if (!name.startsWith("/m/")) {
      res.writeHead(404);
      return res.end("not here");
    }
    const base = name.split("/").pop();
    if (base === "pylibs-index.json") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify(indexJson));
    }
    const buf = tars.get(base);
    if (!buf) {
      res.writeHead(404);
      return res.end("no such artifact");
    }
    res.writeHead(200, { "Content-Type": "application/gzip" });
    res.end(buf);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        base: `http://127.0.0.1:${server.address().port}/m`,
        seen,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

async function main() {
  // 0. the unstamped dev fallback must name THIS repo. A placeholder host 404s,
  // and the provider then reports "that release carries no pylibs-matrix assets
  // (the tag predates the job)" -- the user goes looking for a release that
  // exists. Asserted as a literal on purpose: moving the project must be a
  // deliberate edit here, not a silent 404 on every assets-only APK.
  const PROVIDER_SRC = fs.readFileSync(
    path.join(__dirname, "..", "android", "host", "artifact-provider-android.js"),
    "utf8"
  );
  const fallback = PROVIDER_SRC.match(/return "([^"]+\/pylibs-index\.json)";/);
  assert(fallback, "the provider has a dev fallback index URL");
  assert.strictEqual(
    fallback[1],
    "https://github.com/Ethereal1024/Clutch/releases/latest/download/pylibs-index.json",
    "the dev fallback points at this repo releases/latest"
  );

  // a deterministic 4-byte gzip-ish payload is enough: the provider must not care
  const good = Buffer.from([0x1f, 0x8b, 0x07, 0x99]);
  const goodHash16 = sha256(good).slice(0, 16);
  const bad = Buffer.from([0xde, 0xad, 0xbe, 0xef]);
  const badHash16 = sha256(bad).slice(0, 16);
  const srv = await serveArtifacts(
    new Map([
      [`agent-pylibs-linux-x86_64-glibc-${goodHash16}.tar.gz`, good],
      [`agent-pylibs-linux-aarch64-musl-${badHash16}.tar.gz`, bad],
    ])
  );
  const tarFetches = () => srv.fetches.filter((u) => u.endsWith(".tar.gz")).length;

  const provider = createAndroidArtifactProvider({ indexUrl: srv.url });

  // 1. N4 belt: Android never hosts a backend, whatever it is asked
  await assert.rejects(
    () => provider.ensureBundle({ os: "linux", arch: "x86_64" }),
    /no backend bundle on Android/,
    "ensureBundle hard-rejects"
  );

  // 2. a probe result the CI matrix never published: reject, do not guess —
  // and say so to the gate as well as to the upload
  await assert.rejects(
    () => provider.ensurePyLibsTar({ os: "sunos", arch: "riscv64", libc: "glibc" }),
    /no prebuilt pylibs artifact for sunos-riscv64-glibc:/,
    "missing index key rejects"
  );
  await assert.rejects(
    () => provider.resolvePyLibsVersion({ os: "sunos", arch: "riscv64", libc: "glibc" }),
    /no prebuilt pylibs artifact for sunos-riscv64-glibc:/,
    "missing index key rejects for the gate's question too"
  );

  // 3. report #5: the install gate asks WHICH artifact this release ships, and
  // the few-KB catalogue answers it — no tar bytes move. Resolving the version
  // by fetching the tar is what turned every "Checking remote server…" into a
  // multi-megabyte transfer: on a link that cannot carry it the connect died at
  // the check, install never reached, and the phone could not connect at all.
  assert.strictEqual(tarFetches(), 0, "nothing has been downloaded yet");
  assert.strictEqual(
    await provider.resolvePyLibsVersion({ os: "Linux", arch: "x86_64", libc: "glibc" }),
    goodHash16,
    "the gate value is the index entry's version (uname -s 'Linux' maps onto the lowercase key)"
  );
  assert.strictEqual(tarFetches(), 0, "resolving the version downloaded no tar");

  // 4. the manifest LIES about the bad artifact (CI drift simulation): the
  // provider must catch it via its own sha256, not trust the index. The lie is
  // kept self-consistent — sha256 and version agree on a hash the served bytes
  // do not have — because an entry that contradicted itself would be refused
  // before any download (next check).
  srv.index["linux-aarch64-musl"] = {
    file: `agent-pylibs-linux-aarch64-musl-${badHash16}.tar.gz`,
    sha256: sha256(good), // the lie: this file holds `bad`, not `good`
    version: goodHash16,
  };
  await assert.rejects(
    () => provider.ensurePyLibsTar({ os: "linux", arch: "aarch64", libc: "musl" }),
    /failed sha256/,
    "tampered manifest is caught by the recomputed hash"
  );
  assert.deepStrictEqual(
    fs.readdirSync(CACHE).filter((f) => !f.startsWith("pylibs-index-")),
    [],
    "a rejected download leaves nothing behind (a cached INDEX is not an artifact)"
  );

  // 4a. an index entry that disagrees with ITSELF is not a catalogue entry: the
  // gate would compare against a version no bytes can ever satisfy, i.e. an
  // install on every reconnect. It is refused before any download, and the
  // gate's question is refused with the same verdict — a version string is not
  // worth guessing from half an entry.
  srv.index["linux-aarch64-musl"] = {
    file: `agent-pylibs-linux-aarch64-musl-${badHash16}.tar.gz`,
    sha256: sha256(bad),
    version: goodHash16, // ≠ sha256.slice(0,16)
  };
  const downloadsBeforeDrift = tarFetches();
  await assert.rejects(
    () => provider.ensurePyLibsTar({ os: "linux", arch: "aarch64", libc: "musl" }),
    /disagrees with itself/,
    "an index entry that contradicts its own sha256 is refused"
  );
  await assert.rejects(
    () => provider.resolvePyLibsVersion({ os: "linux", arch: "aarch64", libc: "musl" }),
    /disagrees with itself/,
    "…and the gate is never handed that version"
  );
  assert.strictEqual(tarFetches(), downloadsBeforeDrift, "…without downloading anything");

  // 5. the good probe: download, verify, land in the desktop's cache
  const { path: p, version } = await provider.ensurePyLibsTar({
    os: "linux",
    arch: "x86_64",
    libc: "glibc",
  });
  assert.strictEqual(
    path.dirname(p),
    CACHE,
    "lands in ~/.clutch/bundles — the SAME cache the desktop uses"
  );
  assert.strictEqual(
    path.basename(p),
    `agent-pylibs-linux-x86_64-glibc-${goodHash16}.tar.gz`,
    "kept the CI artifact name"
  );
  assert(fs.readFileSync(p).equals(good), "on-disk bytes are byte-identical to the artifact");
  assert(
    !fs.readdirSync(CACHE).some((f) => f.startsWith(".pylibs-")),
    "no temp file left after the atomic rename"
  );

  // 6. gate parity: our recomputed version == the desktop fileHash prefix, so
  // the remote VERSION gate runs unmodified on an Android-supplied tar
  assert.strictEqual(version, goodHash16, "version is the content-hash prefix");
  assert.strictEqual(
    version,
    fileHash(p).slice(0, 16),
    "identical to ui/server-bundle.js fileHash().slice(0,16)"
  );

  // 7. cache hit: a second identical probe must not re-download
  const before = tarFetches(); // the tampered probe above also fetched once, then rejected
  const again = await provider.ensurePyLibsTar({
    os: "linux",
    arch: "x86_64",
    libc: "glibc",
  });
  assert.strictEqual(again.path, p, "cache hit returns the same path");
  assert.strictEqual(again.version, goodHash16, "cache hit still recomputes the gate value");
  assert.strictEqual(tarFetches(), before, "cache hit did NOT re-download the tar");

  // 8. the release host does not answer (the phone is on a LAN with no
  // internet, or the CDN is blocked). The cached index names the same artifact
  // and the cache holds it byte-for-byte, so a reconnect to a remote that
  // already runs this tar must still gate exactly instead of failing with
  // "cannot obtain wheels for target" — which is what made a reconnect look
  // like it could never complete.
  assert(
    fs.readdirSync(CACHE).some((f) => f.startsWith("pylibs-index-")),
    "the release index is cached beside the tars"
  );
  const offline = createAndroidArtifactProvider({
    indexUrl: srv.url,
    fetchIndex: () => Promise.reject(new Error("getaddrinfo ENOTFOUND github.com")),
  });
  const offlineHit = await offline.ensurePyLibsTar({
    os: "linux",
    arch: "x86_64",
    libc: "glibc",
  });
  assert.strictEqual(offlineHit.version, goodHash16, "offline: the gate value is unchanged");
  assert.strictEqual(offlineHit.path, p, "offline: the cached tar is the artifact");

  // the version question is answered by the catalogue cached for this release,
  // so an offline gate still recognises a remote that already runs our artifact
  // — that recognition is what keeps the tar transfer out of a reconnect
  assert.strictEqual(
    await offline.resolvePyLibsVersion({ os: "linux", arch: "x86_64", libc: "glibc" }),
    goodHash16,
    "offline: the cached catalogue answers the gate"
  );

  // ...but only for an artifact that is really here: a target whose tar was
  // never downloaded still reports the network failure rather than guessing
  await assert.rejects(
    () => offline.ensurePyLibsTar({ os: "linux", arch: "aarch64", libc: "musl" }),
    /ENOTFOUND/,
    "offline + no cached tar for this target: the fetch error still surfaces"
  );

  // ...and a cache written for ANOTHER release (a different index URL, i.e. a
  // newer APK's tag) is never reused: it could name an older tar and silently
  // pin the remote to code this app no longer speaks
  await assert.rejects(
    () =>
      createAndroidArtifactProvider({
        indexUrl: srv.url + "?tag=v9.9.9",
        fetchIndex: () => Promise.reject(new Error("offline")),
      }).ensurePyLibsTar({ os: "linux", arch: "x86_64", libc: "glibc" }),
    /offline/,
    "a cached index for another release URL is not reused"
  );

  // ...nor one cached by a DIFFERENT BUILD OF THIS APP. An untagged build is
  // stamped "latest", which moves: a phone updated 0.2.0 -> 0.2.3 while the
  // release host was unreachable kept honouring the catalogue the OLD app had
  // cached, the remote already ran that payload, the gate (`installedVERSION ===
  // version`) called it installed — and a new window talked to an old agent,
  // which answered an idle .clc with "project is open in another window", a
  // sentence 0.2.1 removed. Keying the cache by the app's own build makes an
  // update start from a fresh catalogue instead of inheriting that idea.
  const appBefore = process.env.CLUTCH_APP_VERSION;
  process.env.CLUTCH_APP_VERSION = "0.2.4";
  await assert.rejects(
    () =>
      createAndroidArtifactProvider({
        indexUrl: srv.url,
        fetchIndex: () => Promise.reject(new Error("offline")),
      }).ensurePyLibsTar({ os: "linux", arch: "x86_64", libc: "glibc" }),
    /offline/,
    "a cached index written by the PREVIOUS app build is not honoured by this one"
  );
  process.env.CLUTCH_APP_VERSION = appBefore;
  assert.strictEqual(
    await createAndroidArtifactProvider({
      indexUrl: srv.url,
      fetchIndex: () => Promise.reject(new Error("offline")),
    }).resolvePyLibsVersion({ os: "linux", arch: "x86_64", libc: "glibc" }),
    goodHash16,
    "…while the build that wrote it still does (the cache is per app build, not global)"
  );

  // 9. a stalled transfer is capped: without a socket timeout a hung fetch
  // leaves the connect on "Installing remote server…" indefinitely (the
  // reported "reconnecting just installs the server again and again").
  assert(
    /req\.setTimeout\(timeoutMs/.test(PROVIDER_SRC),
    "a stalled artifact fetch is bounded by a socket timeout"
  );

  // 10. one mirror setting moves every read this device makes, and the ORIGIN is
  // never contacted. The origin here is the local release host from above, so a
  // mirror that failed to apply is visible as a hit on it (a network timeout on
  // github.com would only say "this machine is offline"). The mirror is a second
  // server that answers under /m/ alone.
  const mirrorTar = Buffer.from([0x1f, 0x8b, 0x07, 0x42]);
  const mirrorHash16 = sha256(mirrorTar).slice(0, 16);
  const mirrorFile = `agent-pylibs-linux-riscv64-glibc-${mirrorHash16}.tar.gz`;
  // a second artifact, for the run that has to prove the SETTINGS FILE is a door
  // too (10b): a cached tar would prove nothing, so this one is fresh
  const fileTar = Buffer.from([0x1f, 0x8b, 0x07, 0x43]);
  const fileHash16 = sha256(fileTar).slice(0, 16);
  const fileArtifact = `agent-pylibs-linux-riscv64-musl-${fileHash16}.tar.gz`;
  const mirror = await serveMirror(
    {
      "linux-riscv64-glibc": { file: mirrorFile, sha256: sha256(mirrorTar), version: mirrorHash16 },
      "linux-riscv64-musl": { file: fileArtifact, sha256: sha256(fileTar), version: fileHash16 },
    },
    new Map([
      [mirrorFile, mirrorTar],
      [fileArtifact, fileTar],
    ])
  );
  const originBefore = srv.fetches.length;
  process.env.CLUTCH_SOURCE_MIRROR = mirror.base;
  try {
    const viaMirror = createAndroidArtifactProvider({ indexUrl: srv.url });
    const reached = await viaMirror.ensurePyLibsTar({
      os: "linux",
      arch: "riscv64",
      libc: "glibc",
    });
    assert.strictEqual(reached.version, mirrorHash16, "the mirrored release supplies the gate value");
    assert(fs.readFileSync(reached.path).equals(mirrorTar), "…and its bytes, sha256-verified as always");
    assert.strictEqual(
      srv.fetches.length,
      originBefore,
      "the origin was never contacted: every read this device made went through the mirror"
    );
    assert(
      mirror.seen.length >= 2 && mirror.seen.every((u) => u.startsWith("/m/")),
      "both the catalogue and the tar were read under the prefix"
    );
    assert(
      mirror.seen.some((u) => u.startsWith(`/m/${srv.url}`)) ||
        mirror.seen.some((u) => u.startsWith("/m/http://127.0.0.1:")),
      "the prefix carries the source's own absolute URL, path preserved (so siblings still resolve)"
    );

    // 10b. on a PHONE the mirror comes from the SETTINGS FILE, never the
    // environment: HOME is the app's own filesDir (N2 sets it before Node boots),
    // so a GUI launch inherits no CLUTCH_SOURCE_MIRROR and there is no shell to
    // export one in — which is what the report describes ("downloads and uploads
    // still need a VPN: the domestic mirror never took effect"). The same server,
    // the same assertion: with the env unset, a source_mirror in
    // ~/.clutch/settings.json must move every read this device makes. This is the
    // path the plugin page's mirror field writes (ui/src/renderer/components-panel.ts ->
    // clutchSettings.save -> settings-mirror.js).
    delete process.env.CLUTCH_SOURCE_MIRROR;
    const settingsPath = path.join(HOME, ".clutch", "settings.json");
    fs.writeFileSync(
      settingsPath,
      // a trailing slash on purpose: "<mirror>" and "<mirror>/" are one mirror
      JSON.stringify({ base_url: "https://api.example", source_mirror: mirror.base + "/" })
    );
    const originBeforeFile = srv.fetches.length;
    const viaFile = createAndroidArtifactProvider({ indexUrl: srv.url });
    const byFile = await viaFile.ensurePyLibsTar({
      os: "linux",
      arch: "riscv64",
      libc: "musl",
    });
    assert.strictEqual(byFile.version, fileHash16, "a mirror in the settings file supplies the gate value");
    assert(fs.readFileSync(byFile.path).equals(fileTar), "…and its bytes, sha256-verified as always");
    assert.strictEqual(
      srv.fetches.length,
      originBeforeFile,
      "with no environment variable set at all, the origin was still never contacted"
    );
    // and an empty value is the OFF switch, the same one the field saves when it
    // is cleared: the next read goes back to the source's own URL
    fs.writeFileSync(settingsPath, JSON.stringify({ source_mirror: "" }));
    const { mirrorPrefix: mirrorNow } = require("../ui/net-fetch");
    assert.strictEqual(mirrorNow(), "", "an empty source_mirror is no mirror, not a broken prefix");

    // 10a. the mirror moves the READ, not the identity. The catalogue is cached
    // for, and stamped with, the URL the APK was built from — the tag is what has
    // to keep matching the copy on disk, so a mirror present today and gone
    // tomorrow must neither orphan the cache nor let another release's honour it.
    delete process.env.CLUTCH_SOURCE_MIRROR;
    const offlineOriginal = createAndroidArtifactProvider({
      indexUrl: srv.url,
      fetchIndex: () => Promise.reject(new Error("offline")),
    });
    assert.strictEqual(
      await offlineOriginal.resolvePyLibsVersion({ os: "linux", arch: "riscv64", libc: "glibc" }),
      mirrorHash16,
      "with the mirror off, the catalogue the mirrored run cached for the ORIGINAL url still answers"
    );
  } finally {
    delete process.env.CLUTCH_SOURCE_MIRROR;
    await mirror.close();
  }

  // 11. the ladder BEHIND that setting (ui/mirrors.js). One device setting is a
  // decision the user has to make on the very network where they cannot look up
  // an accelerator to type into it, and the tar is 30 MB over mobile data: a
  // release host that never answers must cost one read, not the connect. Only a
  // NETWORK-class failure moves on — a 404 or wrong bytes are the release's
  // ANSWER, and a mirror serving the same path would say the same thing.
  const ladderTar = Buffer.from([0x1f, 0x8b, 0x07, 0x45]);
  const ladderHash16 = sha256(ladderTar).slice(0, 16);
  const ladderFile = `agent-pylibs-linux-armv7l-musl-${ladderHash16}.tar.gz`;
  const ladder = await serveMirror(
    { "linux-armv7l-musl": { file: ladderFile, sha256: sha256(ladderTar), version: ladderHash16 } },
    new Map([[ladderFile, ladderTar]])
  );
  // nothing listens on the discard port: a release host refused at once
  const DEAD_INDEX = "http://127.0.0.1:9/pylibs-index.json";
  const ladderTarget = { os: "linux", arch: "armv7l", libc: "musl" };
  const laddered = createAndroidArtifactProvider({ indexUrl: DEAD_INDEX, mirrorList: [ladder.base] });
  assert.strictEqual(
    await laddered.resolvePyLibsVersion(ladderTarget),
    ladderHash16,
    "the catalogue comes through the ladder when the release host cannot be reached"
  );
  const byLadder = await laddered.ensurePyLibsTar(ladderTarget);
  assert(fs.readFileSync(byLadder.path).equals(ladderTar), "…and so does the tar, sha256-verified as always");
  assert(ladder.seen.some((u) => u.endsWith("pylibs-index.json")), "the index was asked of the mirror");
  assert.strictEqual(
    ladder.seen.filter((u) => u.endsWith(".tar.gz")).length,
    1,
    "the tar was fetched exactly once, through the mirror"
  );

  // a 404 is an answer about the release, not about the path
  const seenBefore = ladder.seen.length;
  await assert.rejects(
    () =>
      createAndroidArtifactProvider({
        indexUrl: srv.url + "?tag=v0.0.1",
        mirrorList: [ladder.base],
      }).resolvePyLibsVersion(ladderTarget),
    /404/,
    "a 404 stays the release's verdict"
  );
  assert.strictEqual(ladder.seen.length, seenBefore, "…and the ladder is not spent on it");

  // a prefix that serves other bytes is refused by the catalogue's own sha256,
  // and the mismatch ends the ladder: it is a fact about the bytes, not the path
  const wrong = Buffer.from([0x1f, 0x8b, 0x07, 0x46]);
  const wrongHash16 = sha256(wrong).slice(0, 16);
  const wrongFile = `agent-pylibs-linux-armv7l-glibc-${wrongHash16}.tar.gz`;
  const liar = await serveMirror(
    { "linux-armv7l-glibc": { file: wrongFile, sha256: wrongHash16, version: wrongHash16 } },
    new Map([[wrongFile, ladderTar]]) // the entry's hash names bytes these are not
  );
  await assert.rejects(
    () =>
      createAndroidArtifactProvider({ indexUrl: DEAD_INDEX, mirrorList: [liar.base] }).ensurePyLibsTar({
        os: "linux",
        arch: "armv7l",
        libc: "glibc",
      }),
    /failed sha256/,
    "a mirror's bytes are weighed against the catalogue's sha256"
  );
  assert.strictEqual(
    liar.seen.filter((u) => u.endsWith(".tar.gz")).length,
    1,
    "and a mismatch does not send the ladder round again"
  );
  await liar.close();
  await ladder.close();

  await srv.close();
  fs.rmSync(HOME, { recursive: true, force: true });
  os.homedir = realHomedir;
  console.log("android-provider: all checks passed");
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error("FAIL:", e && (e.stack || e.message || e));
    process.exit(1);
  });
