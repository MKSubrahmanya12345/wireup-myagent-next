#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TARGET_DIR="${HOME}/.local/bin"
LINK_PATH="${TARGET_DIR}/wireup"
SCRIPT_PATH="${ROOT}/scripts/wireup"

chmod +x "$SCRIPT_PATH"
mkdir -p "$TARGET_DIR"
ln -sfn "$SCRIPT_PATH" "$LINK_PATH"

echo "Installed CLI: $LINK_PATH -> $SCRIPT_PATH"
