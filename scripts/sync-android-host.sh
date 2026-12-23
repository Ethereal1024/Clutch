#!/usr/bin/env bash
# Assemble the WebView app's assets from the repo (the ONLY place repo layout
# is mapped onto the Android package):
#   android/app/src/main/assets/nodejs-project/  the Node host (NodeEngine
#       copies this to filesDir at boot; entry = index.js)
#   android/app/src/main/assets/ui/              the render layer (loaded by
#       WebViewAssetLoader at https://appassets.androidplatform.net/ui/)
# The host gets the SAME files the desktop runs: android/host/* + the pure-Node
# ui/ subset (R1-R4 kept them Electron-free). The Electron-only modules
# (main.js, preload.js, server-bootstrap.js) stay out by construction.
#
# android/host/*.js is COMPILED from android/host/src/*.ts (android/build-host.js,
# in place — libnode 18 cannot strip types), so the glob below copies output, not
# sources; src/ is a directory and `*.js` does not match it. The other inputs
# check their own digests before anything is copied.
# Run from anywhere:  scripts/sync-android-host.sh
set -euo pipefail
cd "$(dirname "$0")/.."

ASSETS=android/app/src/main/assets
NODEJS_PROJECT=$ASSETS/nodejs-project
UI_ASSETS=$ASSETS/ui

# the pure-Node subset the host resolves via useUI(): the modules it names plus
# their own ui/-relative requires (the tunnel is a handful of files over one state
# object, plus remote-shell.js for the far side's shell dialect), plus the shared
# transport defaults. components-view.js is the plugin page's backend
# (android-host.js names it); it requires components.js, right beside it, and
# components.js requires mirrors.js — which reads components.mirrors.json from
# __dirname, so the phone falls back through the same mirrors the desktop does
# (without the list it hands the far side nothing to retry through). There is no
# shipped market index on board: ui/market.snapshot.json is the artifact
# scripts/market_index.py publishes, not a runtime copy, so the phone reads the
# index once from the release host (or the one mirror prefix) like every other
# window does.
#
# update-core.js + update-service.js are the About pane's updater: the check and
# the download run HERE (the phone has no network API of its own in the WebView),
# the install does not — the page hands the path to the Kotlin shell instead. The
# desktop-only installer (ui/update-install.js) is deliberately NOT copied: it
# requires Electron-free nothing, but nothing on this side could run it either.
#
# run-session.js and the tree it requires (run.js, run-host.js, run-state.js,
# log-client.js, tool-client.js, tool-decl.js, llm-client.js) are the turn itself:
# the phone drives the loop in the app process (android/host/android-host.js's
# clutchRun, resolved through useUI("run-session.js")), so a phone shipped without
# them boots, binds the bridge, and answers EVERY session with "run failed: the
# run loop is not available in this build" — the host's own sentence for a
# module that is not there. tests/android-assets.test.js walks this list, so a
# new require inside the loop has to be added here in the same commit.
UI_NODE="claim-owner.js client-tools.js compaction.js components-view.js components.js components.mirrors.json context.js event-text.js exec-bridge.js executors.js facilities.js host-core.js journal.js llm-client.js llm-proxy.js log-client.js loop-watch.js mirrors.js net-fetch.js outage.js plugin-child.js plugin-host.js plugin-link.js plugin-server.js plugin-worker.js procstat.js prompt.js remote-shell.js run-host.js run-session.js run-state.js run.js server-bundle.js settings-mirror.js ssh-auth.js ssh-tunnel.js supervisor-client.js system-ca.js tool-client.js wire.js tool-decl.js transport_defaults.json tunnel-core.js tunnel-net.js tunnel-remote.js tunnel-bootstrap.js tunnel-lifecycle.js tunnel-connect.js tunnel-ladder.js update-core.js update-service.js"

# 1. nodejs-project = android/host + ui/ subset + production node_modules
rm -rf "$NODEJS_PROJECT"
mkdir -p "$NODEJS_PROJECT/ui"
cp android/host/*.js android/host/package.json "$NODEJS_PROJECT/"
for f in $UI_NODE; do cp "ui/$f" "$NODEJS_PROJECT/ui/"; done
# the loop's prompt templates, beside prompt.js which resolves them from its own
# directory: ui/prompts/ is the only copy of the loop's words now — agent/prompts/
# keeps the machine's own text (its error answers and the tool prose)
cp -r ui/prompts "$NODEJS_PROJECT/ui/"
# the build stamp the host reads for ITS OWN identity (artifact-provider-android
# keys the cached release index by it, so an app update cannot keep honouring the
# previous release's idea of "latest"). Not in UI_NODE: the page's copy lives in
# assets/ui, and this one is read by __dirname, not by a require().
cp ui/version.js "$NODEJS_PROJECT/ui/"
(cd "$NODEJS_PROJECT" && npm install --omit=dev --no-audit --no-fund)

# 2. assets/ui = exactly what ui/index.html pulls (styles/scripts/vendor)
#
# The renderer is ONE committed bundle (ui/renderer.js): index.html loads that,
# and its sources (ui/app.js, ui/bridge-shim.js, ui/js/**) stay in the repo for
# the build and the tests. A stale copy here would ship the phone a program
# nobody edited, so --check runs first — it needs node and NO npm packages (it
# compares the digest of the inputs, which the bundle's own banner records),
# which is exactly what this script has to rely on.
node ui/build-renderer.js --check
# ...and the same for the host half: the phone runs emitted .js (libnode 18 does
# not strip types), so a src/host/*.ts edited without a rebuild would ship the
# old module. --check is tsc-free (it compares the digest banner), which is what
# this job can rely on.
node ui/build-host.js --check
# ...and once more for the PHONE's own half: android/host/src/*.ts is compiled to
# the android/host/*.js copied below by android/build-host.js, and it is just as
# stale-able as ui/. Same tsc-free digest check, same reason.
node android/build-host.js --check
rm -rf "$UI_ASSETS"
mkdir -p "$UI_ASSETS"
cp ui/index.html ui/renderer.js ui/style.css ui/mobile.css "$UI_ASSETS/"
# the build stamp the About pane reads (ui/version.js): rewritten below by
# build-android-apk.sh with the version it hands gradle, and carried at its
# source-tree value when this script runs on its own
cp ui/version.js "$UI_ASSETS/"
# the vendored third-party libraries keep their own <script> tags — marked,
# DOMPurify, highlight, mermaid, MathJax: third-party globals, not ours to bundle
cp -r ui/vendor "$UI_ASSETS/vendor"

# 3. the N3 stamp, when this machine has one (build-android-apk.sh writes it
#    right before calling us). Optional for dev: its absence just means the
#    host falls back to the released latest index. `if`, not `&&`: under
#    set -e a failed test would kill the script.
if [ -f android/host/pylibs-index-url.txt ]; then
  cp android/host/pylibs-index-url.txt "$NODEJS_PROJECT/"
fi

echo "sync-android-host: assets ready"
du -sh "$NODEJS_PROJECT" "$UI_ASSETS"
