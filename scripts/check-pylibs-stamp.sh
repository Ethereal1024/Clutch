#!/usr/bin/env bash
# Refuse an APK whose agent payload would be OLDER than the app that ships it.
#
#   usage: check-pylibs-stamp.sh <pylibs-index-url> <version>
#
# The phone does not carry the agent (the Python that answers /api/project/open
# and holds the project lock): it DOWNLOADS it from the release this stamp
# names, and a remote machine keeps what an earlier phone installed there until
# it is replaced. So the stamp decides which build the far side runs, and a
# stamp older than the app pairs a NEW window with an OLD server — behaviour
# this tree no longer has, reported as if it were current. That is exactly how
# a phone was told "project is open in another window" when it opened an IDLE
# .clc: that sentence is 1db4199's, removed from agent/core/project_lock.py in
# 0.2.1 by the run-claims-never-the-open contract.
#
# Only the release-download form can be ordered: `releases/download/v<X>/...`
# against the app being built. `latest` is the right stamp for every build that
# is not itself a tagged release (the debug CI and every local build), because
# it follows the newest release; a tag build passes its own tag, and anything
# else (a LAN server, a hand-written URL) is none of this script's business.
# A debug build's versionName is a run id and cannot be ordered, so such a build
# is compared against the source tree's VERSION instead: it carries this tree's
# window code, so its behaviour is at least VERSION's. That is the case the rule
# exists for — the committed stamp used to sit at v0.1.55 while the tree was
# 0.2.x, so every locally built APK paired a new window with an old agent.
# SKIP_PYLIBS_STAMP_CHECK=1 is the deliberate way to test an old payload.
#
# Exit: 0 the stamp is not older (or cannot be compared), 2 it is older. The
# message says the consequence, because "wrong url" alone reads as a typo.
set -euo pipefail

if [ $# -ne 2 ]; then
  echo "usage: check-pylibs-stamp.sh <pylibs-index-url> <version>" >&2
  exit 2
fi
INDEX_URL=$1
VERSION=$2

# dotted numeric only (1-3 parts, an optional leading v): anything else is not a
# release number and cannot be ordered
numeric() {
  local v=${1#v}
  case $v in
    '' | *[!0-9.]* | .* | *. | *..*) return 1 ;;
  esac
  local IFS=.
  # shellcheck disable=SC2206 - deliberate: one field per component
  local parts=($v)
  [ "${#parts[@]}" -le 3 ]
}

# $1 < $2, both numeric (numeric() checked them)
older_than() {
  local IFS=.
  # shellcheck disable=SC2206
  local a=(${1#v}) b=(${2#v})
  local i x y
  for i in 0 1 2; do
    x=${a[$i]:-0}
    y=${b[$i]:-0}
    # 10#: a component like 08 is decimal, never octal
    if [ $((10#$x)) -lt $((10#$y)) ]; then return 0; fi
    if [ $((10#$x)) -gt $((10#$y)) ]; then return 1; fi
  done
  return 1
}

STAMPED=$(printf '%s\n' "$INDEX_URL" \
  | sed -n 's#^.*/releases/download/v\([0-9][0-9.]*\)/.*$#\1#p')
[ -n "$STAMPED" ] || exit 0  # latest, a LAN url, a hand-written url: nothing to order

# What the payload is compared against: the version being built when it IS a
# release number, else the source tree's own VERSION — a debug build carries this
# tree's window code, so its behaviour is at least VERSION's even though its
# versionName is a run id.
REF=$VERSION
REF_FROM="the version being built"
if ! numeric "$REF"; then
  REF=$(cat "$(cd "$(dirname "$0")/.." && pwd)/VERSION" 2>/dev/null | tr -d '[:space:]')
  REF_FROM="the tree's VERSION ($REF, this build is a $VERSION build)"
  numeric "$REF" || exit 0  # nothing comparable
fi

if older_than "$STAMPED" "$REF"; then
  if [ "${SKIP_PYLIBS_STAMP_CHECK:-}" = "1" ]; then
    echo "build-android-apk: stamp check SKIPPED (SKIP_PYLIBS_STAMP_CHECK=1)" >&2
    exit 0
  fi
  cat >&2 <<EOF
build-android-apk: the pylibs stamp is OLDER than the app being built
  stamp:   $INDEX_URL
  stamps:  v$STAMPED
  app:     $REF — from $REF_FROM
  The app runs the agent payload this stamp names, and a machine that already
  installed an older one keeps it — so this APK would give a $REF window the
  behaviour of a v$STAMPED server, including answers this tree no longer has.
  Pass this build's own release, or for anything untagged:
    https://github.com/Ethereal1024/Clutch/releases/latest/download/pylibs-index.json
EOF
  exit 2
fi
