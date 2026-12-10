#!/usr/bin/env bash
# Cut the tag a release can actually be published from.
#
# A release page IS its tag's note, and release.yml's `deb` job reads that note
# from the tag OBJECT ("Read the tag's note"). An annotated tag (`git tag -a`)
# is such an object; a lightweight one (`git tag vX.Y.Z`, which is what a hand
# types) is the commit itself, so `git cat-file -t` says `commit`, the step
# fails — and it fails AFTER `deb` has built and uploaded the .deb. `dmg`,
# `win`, `pylibs-matrix`, `pylibs-index` and `android-apk` all `needs: deb`, so
# a lightweight tag publishes NOTHING: no release page, no assets, 15 minutes of
# building per attempt. 0.2.18 lost two attempts that way (run 48533498946,
# attempt 2 included — a re-run rebuilds the same tag, so it cannot help).
#
# The note is HEAD's own commit message, which for this repo is the
# `chore(release):` commit — the same text every tag since 0.2.14 carries, so
# the release page says what changed without anyone retyping it.
#
# Usage:
#   bash scripts/release-tag.sh              # tag HEAD as v<VERSION>, verify, do not push
#   bash scripts/release-tag.sh --push       # ...and push master + the tag (this starts CI)
#   bash scripts/release-tag.sh --push 0.2.19
#
# It refuses to run when VERSION disagrees with the tag it would cut, when the
# working tree is dirty, or when the note would be empty — each of those is a
# way to publish a page that lies.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

push=0
if [ "${1:-}" = "--push" ]; then push=1; shift; fi
VERSION="${1:-$(cat VERSION)}"
TAG="v$VERSION"

die() { echo "release-tag: $*" >&2; exit 1; }

[ -z "$(git status --porcelain)" ] || die "the working tree is dirty; a tag must name a commit that is exactly what was tested"
[ "$(cat VERSION)" = "$VERSION" ] || die "VERSION is $(cat VERSION), not $VERSION — bump it and commit before tagging"
git rev-parse -q --verify "$TAG" >/dev/null && die "$TAG already exists; moving a published tag is a separate, deliberate act (git tag -f -a $TAG -F <notes>)"

note="$(mktemp)"
trap 'rm -f "$note"' EXIT
# The release commit's message, minus the trailing blank lines a `%B` keeps.
git log -1 --format=%B | sed -e :a -e '/^\n*$/{$d;N;};/\n$/ba' > "$note"
[ -s "$note" ] || die "HEAD carries no commit message; the release page would be empty"
[ -n "$(tr -d '[:space:]' < "$note")" ] || die "HEAD's message is whitespace; the release page would be empty"

git tag -a "$TAG" -F "$note"

# The tag is only worth the object behind it: read it back the way CI will.
kind="$(git cat-file -t "refs/tags/$TAG")"
[ "$kind" = tag ] || die "$TAG came out as a $kind, not a tag object — CI would publish nothing"
echo "==> $TAG is a tag object $(git rev-parse "refs/tags/$TAG") -> commit $(git rev-parse "$TAG^{commit}")"
echo "    note: $(wc -c < "$note") bytes; HEAD $(git log -1 --format='%h %s')"

if [ "$push" = 1 ]; then
  git push origin "$(git rev-parse --abbrev-ref HEAD)"
  # -f on the tag only: a tag that moved backwards onto a fix is a run that
  # fills the same release (release.yml's header, 0.2.0).
  git push origin "$TAG"
  echo "==> pushed; CI builds deb -> dmg/win/pylibs/android from this tag"
else
  echo "    not pushed. When it is: git push origin master && git push origin $TAG"
fi
