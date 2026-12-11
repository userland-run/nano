#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
# Copyright (C) 2026 And The Next GmbH - https://userland.run
# Part of NanoVM; dual-licensed - see LICENSE.md.
# Build the freestanding RV64 microbenchmarks (bench/sys/*.c → *.elf). The ELFs
# are committed, so running them needs no cross-compiler; rebuild after a change.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
CC="$(command -v riscv64-elf-gcc || command -v riscv64-linux-gnu-gcc || command -v riscv64-unknown-elf-gcc || true)"
[ -n "$CC" ] || { echo "bench/sys: no riscv64 gcc (macOS: brew install riscv64-elf-gcc)" >&2; exit 1; }
for name in sysbench cpu; do
  "$CC" -march=rv64gc -mabi=lp64d -O2 -static -nostdlib -ffreestanding -fno-builtin \
    -fno-stack-protector -fno-pie -no-pie -Wl,--build-id=none -Wl,--no-warn-rwx-segments -I "$here/../../test" \
    -o "$here/$name.elf" "$here/$name.c"
  echo "bench/sys/$name.elf ($(wc -c < "$here/$name.elf" | tr -d ' ') bytes)"
done
