#!/usr/bin/env bash
# Build the pylibs tars a DESKTOP installer carries into resources/pylibs.
#
# Usage: build-shipped-pylibs.sh <outdir>      (writes <outdir>/agent-pylibs-*.tar.gz)
#
# Why this exists: the desktop's default artifact provider builds the tar from
# THIS CHECKOUT (agent/ + scripts/build-pylibs-tar.sh), and a packaged app has
# no checkout — `__dirname` is inside app.asar, so REPO is resources/ and holds
# neither — so bash exited 127 and every remote whose platform is not the local
# machine's failed with "cannot obtain the far side's artifact for target:
# pylibs tar build failed (exit=127)" (bundle is same-platform only, so a
# linux-x86_64 deb meeting an aarch64 board always lands in that branch). The
# installers now ship the tars, and ui/src/host/server-bundle.ts findPyLibsTar
# picks the one whose label matches the remote's probe.
#
# One archive serves every linux cell: the bytes are agent/ + an EMPTY
# site-packages (pyproject.toml declares no dependencies), so arch and libc are
# a LABEL — which asset a remote is offered — and nothing about the content.
# The same bytes are packed once per label because the NAME is what differs, and
# the hash in it must equal the content's: the tar's sha256 IS the remote's
# VERSION gate (same invariant the CI pylibs-index job asserts).
set -euo pipefail

OUTDIR="${1:?outdir}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
rm -rf "$OUTDIR"
mkdir -p "$OUTDIR"

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  else
    shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

FIRST=""
for arch in x86_64 aarch64; do
  for libc in glibc musl; do
    tmp="$OUTDIR/.agent-pylibs-linux-$arch-$libc.tar.gz"
    # >/dev/null: the packer's own echo repeats the same line four times
    bash "$ROOT/scripts/build-pylibs-tar.sh" "$tmp" Linux "$arch" "$libc" >/dev/null
    sha="$(sha256 "$tmp")"
    name="agent-pylibs-linux-$arch-$libc-${sha:0:16}.tar.gz"
    mv "$tmp" "$OUTDIR/$name"
    # the label is a label: anything else means the tar grew a target dependency
    if [ -z "$FIRST" ]; then FIRST="$sha"; fi
    if [ "$sha" != "$FIRST" ]; then
      echo "FATAL: $name hashes $sha, the first label hashed $FIRST — the tar is supposed to be label-independent" >&2
      exit 1
    fi
    echo "shipped pylibs tar: $name"
  done
done
