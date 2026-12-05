#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
# Build the snapshot-test guests: test/snapshot/*.c → *.elf (freestanding,
# test/sysdiff/src/sys.h; any riscv64 gcc, as test/sysdiff/build.sh).
set -euo pipefail
cd "$(dirname "$0")"
CC="${CC:-$(command -v riscv64-elf-gcc || command -v riscv64-linux-gnu-gcc || command -v riscv64-unknown-elf-gcc)}"
[ -n "$CC" ] || { echo "no riscv64 gcc found" >&2; exit 1; }
for src in *.c; do
  name=$(basename "$src" .c)
  "$CC" -march=rv64gc -mabi=lp64d -O1 -static -nostdlib -ffreestanding -fno-builtin \
        -fno-stack-protector -fno-pie -no-pie -Wall -Wno-unused-function -I../sysdiff/src \
        -Wl,--build-id=none -o "$name.elf" "$src"
  echo "built test/snapshot/$name.elf ($(wc -c < "$name.elf" | tr -d ' ') bytes)"
done
