#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
# Copyright (C) 2026 And The Next GmbH - https://userland.run
# Part of NanoVM; dual-licensed - see LICENSE.md.
#
# Generate the npm package's TypeScript declarations (types/) from the JS
# sources and their JSDoc, plus the hand-written kernel IDL they reference.
# Runs on `npm pack` / `npm publish` (prepack). TSC=<tsc> overrides the
# pinned devDependency.
set -euo pipefail
cd "$(dirname "$0")/.."
TSC="${TSC:-node_modules/.bin/tsc}"
"$TSC" --allowJs --declaration --emitDeclarationOnly --skipLibCheck \
  --module nodenext --moduleResolution nodenext --target es2022 --outDir types \
  runners/riscv/host/nanovm.mjs kernel/index.mjs runners/node/src/index.mjs \
  runners/wasm/src/index.mjs runners/boa/host/boa.mjs
mkdir -p types/kernel
cp kernel/types.d.mts types/kernel/types.d.mts
echo "types/: $(find types -name '*.d.mts' | wc -l | tr -d ' ') declaration files"
