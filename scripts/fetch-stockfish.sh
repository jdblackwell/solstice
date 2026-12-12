#!/usr/bin/env bash
# Vendors the single-threaded "lite" Stockfish.js (about 1.7 MB, no special headers needed) into vendor/stockfish/.
# Stockfish is GPL-3.0; the licence text is copied alongside. Requires npm once, not at runtime.
set -euo pipefail
cd "$(dirname "$0")/.."
VERSION="${1:-19.0.0}"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
(cd "$tmp" && npm pack "stockfish@$VERSION" --silent >/dev/null && tar xzf stockfish-*.tgz)
mkdir -p vendor/stockfish
cp "$tmp/package/bin/stockfish-19-lite-single.js" "$tmp/package/bin/stockfish-19-lite-single.wasm" "$tmp/package/Copying.txt" vendor/stockfish/
ls -la vendor/stockfish
