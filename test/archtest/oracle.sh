#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
# The reference signatures: every arch-test ELF on Linux (qemu-riscv64, the
# runner's kernel; or the nano-sysdiff Docker image) → expected/<test>.sig.
# CI reruns this and fails if a committed signature changes.
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p expected
if command -v qemu-riscv64 >/dev/null 2>&1; then
  RUN() { timeout 60 qemu-riscv64 "$1"; }
else
  docker image inspect nano-sysdiff >/dev/null 2>&1 || docker build -q -t nano-sysdiff ../sysdiff
  RUN() { docker run --rm -v "$PWD/bin:/bin-at:ro" nano-sysdiff timeout 60 qemu-riscv64 "/bin-at/$(basename "$1")"; }
fi
fail=0
for elf in bin/*.elf; do
  name=$(basename "$elf" .elf)
  # Every test exits 0 with a signature; anything else means the reference broke.
  if RUN "$elf" > "expected/$name.sig" && [ -s "expected/$name.sig" ]; then :; else
    echo "FAIL on Linux: $name"; fail=1
  fi
done
echo "$(ls expected/*.sig | wc -l | tr -d ' ') reference signatures"
exit $fail
