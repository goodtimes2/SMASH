#!/bin/bash
# Fast-forward the local dev branch to origin/dev before starting work.
#
# This working copy is NOT auto-pulled. Pushes also land on origin/dev from
# other environments (cloud sessions, T3 orchestration workspaces, other
# machines), so the local `dev` branch can sit behind for days while
# sessions keep working from the checkout as-is - a feature has already been
# built on a week-old base that way and had to be ported afterwards.
#
# Run this (or `git pull --ff-only`) before touching anything.
#
# Refuses to run with uncommitted tracked changes: they may be another
# session's work in progress. Look at them before deciding anything.
set -euo pipefail

cd "$(dirname "$0")/.."

branch="$(git rev-parse --abbrev-ref HEAD)"
if [ "$branch" != "dev" ]; then
  echo "sync-dev: on branch '$branch', expected 'dev' - switch to dev first." >&2
  exit 1
fi

if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  echo "sync-dev: the working tree has uncommitted changes; not touching anything." >&2
  echo "          Commit, stash or review them first (they may be another session's work)." >&2
  git status -sb >&2
  exit 1
fi

git fetch origin
git merge --ff-only origin/dev
git status -sb
