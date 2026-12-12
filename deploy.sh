#!/usr/bin/env bash
# Synchronized multi-agent & direct Cloud Run deployer for GrassTouchersUserscript (GT Magic Eye).
# Run `./deploy.sh --help` (or `./deploy --help`) for full usage.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export GTME_REPO_ROOT="$SCRIPT_DIR"
exec python3 "$SCRIPT_DIR/.agents/scripts/deploy-sync.py" "$@"
