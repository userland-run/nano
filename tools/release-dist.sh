#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
# Copyright (C) 2026 And The Next GmbH - https://userland.run
# Part of NanoVM; dual-licensed - see LICENSE.md.
#
# Assemble a release's assets into dist/ from an already-built tree, the same
# way locally and in .github/workflows/release.yml:
#   nano.min.wasm, nano.trace.wasm, nano.busybox.wasm, boa.wasm  runtimes
#   nano-syscalls.json                                           syscall manifest
#   vm-layout.mjs                                                Vm struct offsets (ABI)
#   userland-run-nano-<v>.tgz                                    the npm package
#   nano.cdx.json, boa.cdx.json, npm.cdx.json                    CycloneDX SBOMs
#   busybox-<v>-source.tar.gz                                    BusyBox (GPL-2.0) source
#   SHA256SUMS                                                   over all of the above
#
# Needs: make build-min build-trace build-busybox build-boa, `npm ci`, and
# cargo-cyclonedx on PATH. Usage: bash tools/release-dist.sh [outdir]
set -euo pipefail
cd "$(dirname "$0")/.."
OUT="${1:-dist}"
VERSION="$(node -p 'require("./package.json").version')"
mkdir -p "$OUT"

for f in nano.min.wasm nano.trace.wasm nano.busybox.wasm boa.wasm; do
  [ -s "wasm/$f" ] || { echo "release-dist: wasm/$f missing (build it first)" >&2; exit 1; }
  cp "wasm/$f" "$OUT/$f"
done
node tools/gen-syscalls-json.mjs > "$OUT/nano-syscalls.json"
# The Vm struct layout (ABI) for tools that drive nano.wasm directly.
cp runners/riscv/host/vm-layout.generated.mjs "$OUT/vm-layout.mjs"

# The npm package ships the slim release runtime as wasm/nano.wasm and the
# manifest generated above; types are generated from the JSDoc. A local
# wasm/nano.wasm (the suite's trace build) is put back afterwards.
if [ -f wasm/nano.wasm ]; then
  keep="$(mktemp)"; cp wasm/nano.wasm "$keep"
  trap 'cp "$keep" wasm/nano.wasm; rm -f "$keep"' EXIT
fi
cp wasm/nano.min.wasm wasm/nano.wasm
cp "$OUT/nano-syscalls.json" wasm/nano-syscalls.json
bash tools/gen-types.sh
npm pack --ignore-scripts --pack-destination "$OUT" >/dev/null
[ -s "$OUT/userland-run-nano-$VERSION.tgz" ] || { echo "release-dist: npm pack produced no tarball" >&2; exit 1; }

# SBOMs: the emulator crate, the Boa crate (each for the wasm target they ship
# for), and the npm package (no runtime dependencies; dev tooling omitted).
cargo cyclonedx --format json --target wasm32-unknown-unknown --override-filename nano.cdx >/dev/null
mv nano.cdx.json "$OUT/nano.cdx.json"
(cd runners/boa/crate && cargo cyclonedx --format json --target wasm32-unknown-unknown --override-filename boa.cdx >/dev/null)
mv runners/boa/crate/boa.cdx.json "$OUT/boa.cdx.json"
npm sbom --sbom-format cyclonedx --omit dev > "$OUT/npm.cdx.json"

# GPL-2.0 corresponding source of the BusyBox guest that nano.busybox.wasm
# embeds: the pinned upstream tarball + config + build script (build/busybox/).
bash build/busybox/build.sh --source "$OUT" >/dev/null

# Checksums over every asset (the release attests SHA256SUMS and each asset).
(cd "$OUT" && rm -f SHA256SUMS && sha256sum -- * > SHA256SUMS.tmp && mv SHA256SUMS.tmp SHA256SUMS)
echo "release-dist: $OUT/ for v$VERSION"
(cd "$OUT" && cat SHA256SUMS)
