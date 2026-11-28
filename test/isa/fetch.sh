#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
# Fetch the pinned riscv-tests sources (BSD-3-Clause, see LICENSE.riscv-tests)
# that bin/*.elf are built from, then rebuild:
#   bash test/isa/fetch.sh && RISCV_TESTS=.cache/riscv-tests bash test/isa/build.sh
set -euo pipefail
cd "$(dirname "$0")"
COMMIT=1b3f8bd665d79e5985753a558dae4e3718e2edc8
mkdir -p .cache
if [ ! -d .cache/riscv-tests/.git ]; then
  git clone -q https://github.com/riscv-software-src/riscv-tests.git .cache/riscv-tests
fi
git -C .cache/riscv-tests fetch -q --depth 1 origin "$COMMIT" 2>/dev/null || true
git -C .cache/riscv-tests checkout -q "$COMMIT"
echo "riscv-tests at $COMMIT in test/isa/.cache/riscv-tests"
