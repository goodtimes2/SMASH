#!/bin/bash
# Reload plugins on a local Stash instance.
#
# Stash serves plugin files from disk, but the running process re-reads
# them on a plugin reload - this is how a code change becomes visible.
#
# Usage: scripts/reload-plugins.sh [port]
#   port defaults to 9998 - the bleeding-edge test instance.
set -euo pipefail
PORT="${1:-9998}"
echo "Reloading plugins on http://localhost:${PORT} ..."
curl -sS -m 10 "http://localhost:${PORT}/graphql" \
  -H 'Content-Type: application/json' \
  -d '{"query":"mutation { reloadPlugins }"}'
echo
