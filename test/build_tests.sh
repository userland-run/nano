#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
# Copyright (C) 2026 And The Next GmbH - https://userland.run
# Part of NanoVM; dual-licensed - see LICENSE.md.
# Build RISC-V test ELF binaries from assembly sources.
# Requires: riscv64-linux-gnu-as and riscv64-linux-gnu-ld (or riscv64-unknown-elf-*)
#
# Usage: bash test/build_tests.sh

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

# Detect cross-compiler prefix
if command -v riscv64-linux-gnu-as &>/dev/null; then
    AS=riscv64-linux-gnu-as
    LD=riscv64-linux-gnu-ld
elif command -v riscv64-unknown-elf-as &>/dev/null; then
    AS=riscv64-unknown-elf-as
    LD=riscv64-unknown-elf-ld
elif command -v riscv64-elf-as &>/dev/null; then
    AS=riscv64-elf-as
    LD=riscv64-elf-ld
else
    echo "ERROR: No RISC-V cross-assembler found."
    echo "Install one of:"
    echo "  - riscv64-linux-gnu-binutils (Debian/Ubuntu: apt install binutils-riscv64-linux-gnu)"
    echo "  - riscv64-unknown-elf-binutils (macOS: brew install riscv64-elf-binutils)"
    exit 1
fi

echo "Using assembler: $AS"
echo "Using linker:    $LD"
echo ""

# Assembly files to build
TESTS=(
    hello
    test_suite
    test_rvc
    test_memory
    test_syscalls
    test_float
    test_fp_ieee
    sigill
    test_bitmanip
)

BUILT=0
FAILED=0

for name in "${TESTS[@]}"; do
    src="$SCRIPT_DIR/${name}.S"
    obj="$SCRIPT_DIR/${name}.o"
    elf="$SCRIPT_DIR/${name}.elf"

    if [ ! -f "$src" ]; then
        echo "SKIP: $src (not found)"
        continue
    fi

    echo -n "Building ${name}.elf ... "
    march=rv64gc
    [ "$name" = test_bitmanip ] && march=rv64gc_zba_zbb_zbs_zicond
    if $AS -march=$march -mabi=lp64d "$src" -o "$obj" 2>/dev/null && \
       $LD "$obj" -o "$elf" 2>/dev/null; then
        rm -f "$obj"
        echo "OK ($(wc -c < "$elf" | tr -d ' ') bytes)"
        BUILT=$((BUILT + 1))
    else
        rm -f "$obj"
        echo "FAILED"
        FAILED=$((FAILED + 1))
    fi
done

# Freestanding C test programs (no libc; the syscall harness header).
CC="$(command -v riscv64-elf-gcc || command -v riscv64-linux-gnu-gcc || command -v riscv64-unknown-elf-gcc || true)"
for name in vserver_echo; do
    if [ -z "$CC" ]; then echo "SKIP: ${name}.elf (no riscv64 gcc)"; continue; fi
    echo -n "Building ${name}.elf ... "
    if "$CC" -march=rv64gc -mabi=lp64d -O1 -static -nostdlib -ffreestanding -fno-builtin \
         -fno-stack-protector -fno-pie -no-pie -Wl,--build-id=none -I "$SCRIPT_DIR" \
         -o "$SCRIPT_DIR/${name}.elf" "$SCRIPT_DIR/${name}.c" 2>/dev/null; then
        echo "OK ($(wc -c < "$SCRIPT_DIR/${name}.elf" | tr -d ' ') bytes)"; BUILT=$((BUILT + 1))
    else
        echo "FAILED"; FAILED=$((FAILED + 1))
    fi
done

echo ""
echo "Built: $BUILT  Failed: $FAILED"
