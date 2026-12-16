#!/usr/bin/env bash
# Populate ./langgraph-agent with the desktop agent, which is private.
#
# The agent lives in the private repo MKSubrahmanya12345/wireup-admin under
# desktop-agent/. It is git-ignored here. CI and release builds check it out
# with a read-only deploy key (secret AGENT_DEPLOY_KEY); locally this script
# copies it from a sibling ../wireup-admin checkout, or clones it with gh.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEST="$ROOT/langgraph-agent"
SIBLING="$ROOT/../wireup-admin/desktop-agent"

sync_from() {
  local src="$1"
  mkdir -p "$DEST"
  # Keep local-only files (.env, data/, caches) that are not part of the source.
  rsync -a --delete \
    --exclude '.env' --exclude 'data/' --exclude '__pycache__/' --exclude '.venv/' --exclude 'PRIVATE.md' \
    "$src/" "$DEST/"
  echo "langgraph-agent updated from $src"
}

if [[ -d "$SIBLING/lgraph_agent" ]]; then
  git -C "$SIBLING/.." pull --ff-only --quiet 2>/dev/null || echo "note: could not pull ../wireup-admin; using it as is"
  sync_from "$SIBLING"
  exit 0
fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
if command -v gh >/dev/null 2>&1; then
  gh repo clone MKSubrahmanya12345/wireup-admin "$TMP/wireup-admin" -- --depth 1 --filter=blob:none --sparse --quiet
else
  git clone --depth 1 --filter=blob:none --sparse --quiet git@github.com:MKSubrahmanya12345/wireup-admin.git "$TMP/wireup-admin"
fi
git -C "$TMP/wireup-admin" sparse-checkout set desktop-agent
sync_from "$TMP/wireup-admin/desktop-agent"
