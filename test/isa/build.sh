#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
# Build the official riscv-tests user-level ISA suites for a Linux user hart:
#   RISCV_TESTS=<riscv-tests checkout> bash test/isa/build.sh
# → bin/<suite>-<test>.elf. Linked -N (RWX text) so fence_i's self-modifying
# code runs on real Linux too. No relaxation: the tests use gp as TESTNUM, so
# `la` must never be relaxed into gp-relative addressing.
set -euo pipefail
cd "$(dirname "$0")"
: "${RISCV_TESTS:?set RISCV_TESTS to a riscv-tests checkout}"
CC="${CC:-$(command -v riscv64-elf-gcc || command -v riscv64-linux-gnu-gcc || command -v riscv64-unknown-elf-gcc)}"
SUITES="${SUITES:-rv64ui rv64um rv64ua rv64uf rv64ud rv64uc rv64uzba rv64uzbb rv64uzbs rv64uzicond}"
mkdir -p bin
n=0; fails=0
for suite in $SUITES; do
  dir="$RISCV_TESTS/isa/$suite"
  tests=$(sed -n "/^${suite}_sc_tests *=/,/^\s*$/p" "$dir/Makefrag" | sed '1s/.*=//' | tr -d '\\\\' | tr -s ' \t\n' ' ')
  for t in $tests; do
    if "$CC" -march=rv64gc_zba_zbb_zbs_zicond -mabi=lp64d -static -nostdlib -nostartfiles -N -mno-relax -Wl,--no-relax \
         -Wl,--build-id=none -I env -I "$RISCV_TESTS/isa/macros/scalar" \
         -o "bin/$suite-$t.elf" "$dir/$t.S" 2>/tmp/isa-build.err; then
      n=$((n + 1))
    else
      fails=$((fails + 1)); echo "build failed: $suite/$t"; head -3 /tmp/isa-build.err
    fi
  done
done
echo "built $n ISA test ELFs ($fails failed to build)"
