#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
# Every shipped entry point must bundle for the browser: no static import a
# browser build can't resolve (node:* built-ins go through computed
# specifiers), workers created as `new Worker(new URL(…, import.meta.url))`.
#   ESBUILD=<path to esbuild> bash tools/check-browser-bundle.sh
set -euo pipefail
cd "$(dirname "$0")/.."
ESBUILD="${ESBUILD:-esbuild}"
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
rc=0
# The npm package entry points (package.json "exports").
for entry in kernel/index.mjs runners/riscv/host/nanovm.mjs runners/node/src/index.mjs runners/wasm/src/index.mjs runners/boa/host/boa.mjs; do
  if "$ESBUILD" "$entry" --bundle --platform=browser --format=esm --outfile="$out/bundle.js" --log-level=error; then
    echo "ok: $entry"
  else
    echo "FAIL: $entry does not bundle for the browser" >&2; rc=1
  fi
done
exit $rc
