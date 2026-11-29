#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
# Fetch the pinned prebuilt WebAssembly/wasi-testsuite (Apache-2.0) wasm32-wasip1
# tests into runners/wasm/test/.cache/wasi-testsuite (sparse: ~100 MB).
set -euo pipefail
cd "$(dirname "$0")"
COMMIT=de056c60895ff589996da758c91200cda41feebe   # prod/testsuite-base
D=.cache/wasi-testsuite
if [ ! -d "$D/.git" ]; then
  git clone -q --filter=blob:none --no-checkout https://github.com/WebAssembly/wasi-testsuite.git "$D"
  git -C "$D" sparse-checkout set --no-cone 'tests/*/testsuite/wasm32-wasip1/*' LICENSE
fi
git -C "$D" fetch -q --depth 1 origin "$COMMIT"
git -C "$D" checkout -q "$COMMIT"
echo "wasi-testsuite at $COMMIT in runners/wasm/test/$D"
