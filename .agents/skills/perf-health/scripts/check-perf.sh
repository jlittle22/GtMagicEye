#!/usr/bin/env bash
# Executable wrapper for GrassTouchersUserscript's `perf-health` verification skill.
# Ensures Node 22+ is on PATH and runs `scripts/perf-probe.mjs` cleanly.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../../.." && pwd)"
PROBE_JS="$REPO_ROOT/scripts/perf-probe.mjs"

# Prefer Node 24/22 from nvm over older default system node
for node_bin in \
  "$HOME/.nvm/versions/node/v24.21.0/bin" \
  "$HOME/.nvm/versions/node/v22.13.1/bin" \
  "$HOME/.nvm/versions/node"/*/bin; do
  if [[ -x "$node_bin/node" ]]; then
    major="$("$node_bin/node" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
    if (( major >= 22 )); then
      export PATH="$node_bin:$PATH"
      break
    fi
  fi
done

if ! command -v node >/dev/null 2>&1; then
  echo "Error: node not found on PATH." >&2
  exit 1
fi

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if (( NODE_MAJOR < 22 )); then
  echo "Error: Node 22+ required for native WebSocket CDP probe (found $(node -v))." >&2
  exit 1
fi

DO_BUILD=0
PASS_ARGS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --build)
      DO_BUILD=1
      shift
      ;;
    *)
      PASS_ARGS+=("$1")
      shift
      ;;
  esac
done

if (( DO_BUILD == 1 )); then
  echo "[perf-health] Running full build..." >&2
  (cd "$REPO_ROOT" && npm run build >&2)
fi

cd "$REPO_ROOT"
exec node "$PROBE_JS" "${PASS_ARGS[@]}"
