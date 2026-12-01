#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
# riscv-arch-test, pinned, into test/archtest/.cache (build.sh's input).
set -euo pipefail
cd "$(dirname "$0")"
TAG=3.10.0
mkdir -p .cache
if [ ! -d .cache/riscv-arch-test/.git ]; then
  git clone -q --depth 1 --branch "$TAG" https://github.com/riscv-non-isa/riscv-arch-test.git .cache/riscv-arch-test
fi
echo "riscv-arch-test $TAG in test/archtest/.cache/riscv-arch-test"
