#!/bin/bash
# Cut a main release from dev.
#
#   scripts/cut-release.sh [new-version]
#
# What it does:
#   1. merges dev into main (both must be clean and pushed)
#   2. stamps a version in plugins/smash/smash.yml - date-based by default:
#      YY.MM.DD (e.g. 26.12.19), and a second release the same day gets .2,
#      .3, ... (Stash orders updates by the package date, so the version
#      string only names the release; the suffix keeps every tag unique)
#   3. pushes main - CI tags v<version>, creates the GitHub release with
#      generated notes (the summary of every dev change since the last
#      release) and republishes the Pages channels; main is then merged
#      back into dev so both branches - and both channels - carry the same
#      version stamp
#   4. instances that install from a channel pick the release up via
#      Settings -> Plugins -> "Check for updates" (see the note at the end)
#
# Needs git push access to github.com/goodtimes2/SMASH.
set -euo pipefail
cd "$(dirname "$0")/.."

if [ -n "$(git status --porcelain)" ]; then
  echo "Working tree is not clean - commit or stash first." >&2
  exit 1
fi

git fetch --tags origin

if ! git rev-parse --verify -q origin/dev >/dev/null; then
  echo "origin/dev does not exist yet - push the dev branch first." >&2
  exit 1
fi

git checkout dev
git pull --ff-only
git checkout main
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

git merge --no-edit dev

sed -i "s/^version: .*/version: $new/" plugins/smash/smash.yml

last_tag=$(git describe --tags --abbrev=0)
summary=$(git log --oneline --no-decorate "$last_tag"..HEAD)
echo
echo "Summary of dev changes since $last_tag:"
printf '%s\n' "$summary"
echo

git add plugins/smash/smash.yml
git commit -m "v$new" -m "$summary"
git push origin main

# Sync the release back onto dev: the stamped version and the release
# commit land there too, so the dev channel keeps building with the same
# version base (and the release tag is reachable from dev).
git checkout dev
git merge --no-edit main
git push origin dev

# Instances that install SMASH from a channel pick the release up via
# Settings -> Plugins -> "Check for updates". The 9999 instance currently
# follows the dev channel - switch its source URL to the main channel when
# you want it on stable.

echo
echo "Pushed. CI will tag v$new, publish the release with generated notes,"
echo "and republish the main + dev channels on GitHub Pages."
