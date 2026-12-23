#!/usr/bin/env bash
# Build the Clutch desktop release: bundled server binary + deb.
#
# Usage: bash scripts/release.sh [version]
#   version defaults to the VERSION file; the deb is written to
#   ui/dist/clutch-ui_<version>_amd64.deb.
#
# Env overrides: ELECTRON_MIRROR / ELECTRON_BUILDER_BINARIES_MIRROR (default
# npmmirror; set to GitHub upstreams or a local mirror), USE_SYSTEM_FPM=1.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

VERSION="${1:-$(cat VERSION)}"
echo "==> releasing Clutch ${VERSION} (deb)"

# 1. app icon (pure stdlib)
echo "==> generating icon"
"$ROOT/.venv/bin/python" scripts/make-icon.py

# 2. bundled server binary (PyInstaller onefile)
echo "==> building bundled server (PyInstaller onefile)"
bash scripts/build-server-bundle.sh "$VERSION" "$ROOT/dist/agent-server"

# 3. exec-chunk limit must not drift between agent/ and ui/
bash "$ROOT/scripts/check-transport-defaults.sh"

# 3b. ui/renderer.js (the whole renderer, one committed script) must be what the
#     sources build. This script calls electron-builder directly instead of
#     `npm run dist`, so predist — which REBUILDS it — does not run on this path.
node "$ROOT/ui/build-renderer.js" --check

# 4. the pylibs tars the installer carries (resources/pylibs): a packaged app
#    has no checkout to build one from, so a remote on another platform is
#    served this one (ui/src/host/server-bundle.ts findPyLibsTar)
echo "==> building shipped pylibs tars"
bash scripts/build-shipped-pylibs.sh "$ROOT/dist/pylibs"

# 5. deb
echo "==> building deb"
cd ui
ELECTRON_MIRROR="${ELECTRON_MIRROR:-https://npmmirror.com/mirrors/electron/}" \
ELECTRON_BUILDER_BINARIES_MIRROR="${ELECTRON_BUILDER_BINARIES_MIRROR:-https://npmmirror.com/mirrors/electron-builder-binaries/}" \
  npx electron-builder --linux deb --publish never

echo "==> done: ui/dist/clutch-ui_${VERSION}_amd64.deb"
