#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
# Build the freestanding syscall-differential corpus: src/*.c → bin/*.elf.
# Any riscv64 gcc works (no libc is linked): riscv64-elf-gcc (macOS/Homebrew)
# or riscv64-linux-gnu-gcc (Debian; the nano-sysdiff image has it).
set -euo pipefail
cd "$(dirname "$0")"
CC="${CC:-$(command -v riscv64-elf-gcc || command -v riscv64-linux-gnu-gcc || command -v riscv64-unknown-elf-gcc)}"
[ -n "$CC" ] || { echo "no riscv64 gcc found" >&2; exit 1; }
mkdir -p bin
for src in src/*.c; do
  name=$(basename "$src" .c)
  "$CC" -march=rv64gc -mabi=lp64d -O1 -static -nostdlib -ffreestanding -fno-builtin \
        -fno-stack-protector -fno-pie -no-pie -Wall -Wno-unused-function -Isrc \
        -Wl,--build-id=none -o "bin/$name.elf" "$src"
  echo "built bin/$name.elf ($(wc -c < "bin/$name.elf" | tr -d ' ') bytes)"
done
