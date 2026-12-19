#!/bin/bash
# Cut a release: stamp dev, then open a pull request into main.
#
#   scripts/cut-release.sh [new-version]
#
# What it does:
#   1. stamps a version in plugins/smash/smash.yml on dev - date-based by
#      default: YY.MM.DD (e.g. 26.12.19), with .2, .3, ... for a second
#      release on the same day. The stamp rides on dev, so both branches
#      carry it as soon as the PR merges (no sync step).
#   2. pushes dev and opens (or points you at) the dev -> main pull request
#   3. merging the PR is the release: CI tags v<version>, creates the
#      GitHub release with generated notes (the summary of every dev change
#      since the last release) and rebuilds the Pages channels.
#
# Needs git push access to github.com/goodtimes2/SMASH. With the gh CLI
# installed it opens the PR itself; otherwise it prints the compare link.
set -euo pipefail
cd "$(dirname "$0")/.."

if [ -n "$(git status --porcelain)" ]; then
  echo "Working tree is not clean - commit or stash first." >&2
  exit 1
fi

git fetch --tags origin

git checkout dev
git pull --ff-only

current=$(grep -m1 '^version:' plugins/smash/smash.yml | sed 's/^version:[[:space:]]*//' | tr -d '\r')
new="${1:-}"
if [ -z "$new" ]; then
  # Date-based release: YY.MM.DD, plus .N for the Nth release that day.
  base=$(date +%y.%m.%d)
  same_day=$(git tag -l "v$base" "v$base.*" | wc -l | tr -d ' ')
  if [ "$same_day" -eq 0 ]; then
    new="$base"
  else
    new="$base.$((same_day + 1))"
  fi
fi
echo "Releasing $current -> $new"

last_tag=$(git describe --tags --abbrev=0)
summary=$(git log --oneline --no-decorate "$last_tag"..HEAD)

# Notes: a release-notes.md at the repo root (ignored by git - an AI session
# or a human writes the TL;DR feature list there before cutting) becomes the
# version commit's message, which the release workflow then uses as the
# GitHub release notes. Without it the commit subjects are listed instead.
if [ -f release-notes.md ]; then
  notes=$(cat release-notes.md)
  echo "Using release-notes.md for the release notes"
else
  notes="$summary"
fi
echo
echo "Release notes:"
printf '%s\n' "$notes"
echo

if [ "$current" = "$new" ]; then
  echo "dev already carries version $new - nothing to stamp"
else
  sed -i "s/^version: .*/version: $new/" plugins/smash/smash.yml
  git add plugins/smash/smash.yml
  git commit -m "v$new" -m "$notes"
fi
git push origin dev

if command -v gh >/dev/null 2>&1; then
  gh pr create --base main --head dev --title "Release $new" --body "$notes"
else
  echo
  echo "Open the pull request: https://github.com/goodtimes2/SMASH/compare/main...dev?expand=1"
fi

echo
echo "Merging the PR publishes the release: CI tags v$new, creates the GitHub"
echo "release with generated notes, and rebuilds the Pages channels."
