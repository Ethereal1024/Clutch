// A packaged install ships the pylibs tars its release built (resources/pylibs,
// scripts/build-shipped-pylibs.sh) instead of building one from a checkout it
// does not have. That gap is what made every cross-platform connect from the
// deb die with "cannot obtain the far side's artifact for target: pylibs tar
// build failed (exit=127)": in app.asar `__dirname/..` is resources/, where
// neither agent/ nor scripts/build-pylibs-tar.sh exists, so bash itself exited
// 127 before the packer ever ran.
//
// findPyLibsTar is the lookup that replaces the build. The label it picks by is
// a LABEL only (the archive is agent/ + an empty site-packages), which is why a
// probe that could not name the remote's libc is still offered the tar for its
// os/arch instead of a refusal.
// Run: node tests/packaged-pylibs-test.js
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { findPyLibsTar, fileHash } = require("../ui/server-bundle");

function checkLookup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clutch-pylibs-"));
  try {
    // the four names a real release ships, plus one that must never answer for
    // a different arch and one that is not a tar at all
    const names = [
      "agent-pylibs-linux-x86_64-glibc-aaaaaaaaaaaaaaaa.tar.gz",
      "agent-pylibs-linux-x86_64-musl-aaaaaaaaaaaaaaaa.tar.gz",
      "agent-pylibs-linux-aarch64-glibc-aaaaaaaaaaaaaaaa.tar.gz",
      "agent-pylibs-linux-aarch64-musl-aaaaaaaaaaaaaaaa.tar.gz",
      "agent-pylibs-linux-riscv64-glibc-aaaaaaaaaaaaaaaa.tar.gz",
      "README.md",
    ];
    for (const n of names) fs.writeFileSync(path.join(dir, n), n);

    assert.strictEqual(
      path.basename(findPyLibsTar(dir, { os: "Linux", arch: "aarch64", libc: "glibc" })),
      "agent-pylibs-linux-aarch64-glibc-aaaaaaaaaaaaaaaa.tar.gz",
      "the tar whose label matches the probe is the one offered"
    );

    // `os` arrives from the probe capitalised ("Linux"); the shipped names are
    // the release assets' lowercase form
    assert.ok(findPyLibsTar(dir, { os: "linux", arch: "aarch64", libc: "musl" }), "os case does not matter");
    assert.strictEqual(
      path.basename(findPyLibsTar(dir, { os: "Linux", arch: "aarch64", libc: "musl" })),
      "agent-pylibs-linux-aarch64-musl-aaaaaaaaaaaaaaaa.tar.gz",
      "an exact libc match wins over the fallback"
    );

    // probe.libc is "unknown" when the far side could not say: the bytes do not
    // depend on it, so the arch's tar is still the right one
    assert.strictEqual(
      path.basename(findPyLibsTar(dir, { os: "Linux", arch: "aarch64", libc: "unknown" })),
      "agent-pylibs-linux-aarch64-glibc-aaaaaaaaaaaaaaaa.tar.gz",
      "an unnameable libc falls back to the same os/arch"
    );

    assert.strictEqual(findPyLibsTar(dir, { os: "Linux", arch: "arm64", libc: "glibc" }), null, "no tar -> null");
    assert.strictEqual(findPyLibsTar(dir, { os: "Darwin", arch: "aarch64", libc: "glibc" }), null, "wrong os -> null");
    assert.strictEqual(
      findPyLibsTar(dir, { os: "Windows", arch: "x86_64", libc: "win32" }),
      null,
      "findPyLibsTar keeps exact label semantics — no Windows tar means null"
    );
    assert.strictEqual(
      findPyLibsTar(path.join(dir, "missing"), { os: "Linux", arch: "aarch64", libc: "glibc" }),
      null,
      "a resource dir that is not there answers null, not an exception"
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// The packaged branch itself. `isPackagedApp` keys off process.versions.electron
// (so plain node stays on the dev path) and then on electron's app.isPackaged;
// both are stubbed here and nothing else is, so what runs below is the code a
// deb/dmg/exe really runs.
async function checkPackagedDefault() {
  const res = fs.mkdtempSync(path.join(os.tmpdir(), "clutch-resources-"));
  const shippedName = "agent-pylibs-linux-aarch64-glibc-0123456789abcdef.tar.gz";
  let electronPath = null;
  try {
    electronPath = require.resolve("electron", { paths: [path.join(__dirname, "..", "ui")] });
  } catch (e) {
    // a bare checkout (the release's `verify` job installs no npm packages) has
    // no electron to stub; the lookup above is the half that runs there
    fs.rmSync(res, { recursive: true, force: true });
    console.log("note: ui/node_modules/electron is not installed — packaged branch not exercised");
    return;
  }
  const savedCache = require.cache[electronPath];
  const hadElectron = "electron" in process.versions;
  const savedResources = process.resourcesPath;
  try {
    fs.mkdirSync(path.join(res, "pylibs"));
    fs.writeFileSync(path.join(res, "pylibs", shippedName), "not a real tar; only its bytes matter here");
    process.resourcesPath = res;
    if (!hadElectron) Object.defineProperty(process.versions, "electron", { value: "44.0.0", configurable: true });
    require.cache[electronPath] = {
      id: electronPath,
      filename: electronPath,
      loaded: true,
      exports: { app: { isPackaged: true } },
    };

    const { ensurePyLibsTar, resolvePyLibsVersion, setArtifactProvider } = require("../ui/server-bundle");
    setArtifactProvider(null); // the desktop default, not the phone's provider
    const target = { os: "Linux", arch: "aarch64", libc: "glibc" };

    const tar = await ensurePyLibsTar(target);
    assert.strictEqual(tar.path, path.join(res, "pylibs", shippedName), "the shipped tar is what gets uploaded");
    assert.strictEqual(tar.version, fileHash(tar.path).slice(0, 16), "and its VERSION is the content hash");
    assert.strictEqual(await resolvePyLibsVersion(target), tar.version, "the gate's question and the bytes' agree");

    // every shipped tar is byte-identical (agent/ + empty site-packages), so a
    // Windows remote takes any shipped tar rather than dying on a missing
    // windows-* label: cross-platform connect from a Linux deb to Windows
    const win = await ensurePyLibsTar({ os: "Windows", arch: "x86_64", libc: "win32" });
    assert.strictEqual(
      win.path,
      path.join(res, "pylibs", shippedName),
      "a Windows target falls back to any shipped pylibs tar"
    );
    assert.strictEqual(win.version, tar.version, "and its VERSION is the same content hash");

    // a target this install carries nothing for must say so plainly instead of
    // reporting a build that was never possible (the exit=127 that brought
    // anyone here)
    await assert.rejects(
      () => ensurePyLibsTar({ os: "Linux", arch: "riscv64", libc: "glibc" }),
      (e) => {
        assert.ok(/ships no pylibs tar for Linux\/riscv64\/glibc/.test(e.message), "refusal names the target: " + e.message);
        assert.ok(!/exit=127/.test(e.message), "and never claims a build failed");
        return true;
      }
    );
  } finally {
    if (savedResources === undefined) delete process.resourcesPath;
    else process.resourcesPath = savedResources;
    if (!hadElectron) delete process.versions.electron;
    if (savedCache) require.cache[electronPath] = savedCache;
    else delete require.cache[electronPath];
    fs.rmSync(res, { recursive: true, force: true });
  }
}

async function main() {
  checkLookup();
  await checkPackagedDefault();
  console.log("packaged pylibs: all checks passed");
}

main().catch((e) => {
  console.error("FAIL:", e && (e.stack || e.message || e));
  process.exit(1);
});
