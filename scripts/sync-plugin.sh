#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PLUGIN_DIR="${CODEMODE_PLUGIN_DIR:-$HOME/.gemini/config/plugins/codemode}"
ITEMS=(scripts rules skills hooks.json mcp_config.json plugin.json CHANGELOG.md README.md)

if [[ "${1:-}" == "--check" ]]; then
  drift=0
  for item in "${ITEMS[@]}"; do
    src="$REPO_DIR/$item"
    dst="$PLUGIN_DIR/$item"
    if [[ ! -e "$dst" ]]; then
      echo "MISSING: $dst" >&2
      drift=1
      continue
    fi
    if ! diff -rq "$src" "$dst" >/dev/null 2>&1; then
      echo "DRIFT: $item" >&2
      diff -rq "$src" "$dst" >&2 || true
      drift=1
    fi
  done
  if [[ "$drift" -ne 0 ]]; then
    echo "Plugin out of sync. Run: $0" >&2
    exit 1
  fi
  echo "OK: $PLUGIN_DIR matches $REPO_DIR"
  exit 0
fi

mkdir -p "$PLUGIN_DIR"
for item in "${ITEMS[@]}"; do
  if [[ -d "$REPO_DIR/$item" ]]; then
    rsync -a --delete "$REPO_DIR/$item/" "$PLUGIN_DIR/$item/"
  else
    rsync -a "$REPO_DIR/$item" "$PLUGIN_DIR/$item"
  fi
done
echo "Synced $REPO_DIR -> $PLUGIN_DIR"
