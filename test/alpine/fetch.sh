#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
# Fetch the pinned Alpine Linux riscv64 minirootfs (dynamically linked musl
# userland) for test/test_alpine.mjs into test/alpine/.cache/.
set -euo pipefail
cd "$(dirname "$0")"
VER=3.21.10
FILE="alpine-minirootfs-$VER-riscv64.tar.gz"
SHA=80e59e010a7a3e14aa753319c44215ac57e94dc5c562f1b5aa921cc72047923a
mkdir -p .cache
if [ ! -f ".cache/$FILE" ]; then
  curl -sfL -o ".cache/$FILE.part" "https://dl-cdn.alpinelinux.org/alpine/v${VER%.*}/releases/riscv64/$FILE"
  mv ".cache/$FILE.part" ".cache/$FILE"
fi
if command -v sha256sum >/dev/null; then sum=$(sha256sum ".cache/$FILE" | cut -d' ' -f1); else sum=$(shasum -a 256 ".cache/$FILE" | cut -d' ' -f1); fi
[ "$sum" = "$SHA" ] || { echo "checksum mismatch for $FILE: $sum" >&2; rm -f ".cache/$FILE"; exit 1; }
echo "alpine minirootfs $VER (riscv64) in test/alpine/.cache/$FILE"
