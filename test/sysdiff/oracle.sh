#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
# Regenerate the golden transcripts: run every bin/*.elf on real Linux via
# qemu-user (Docker image nano-sysdiff, see Dockerfile) → expected/*.out.
#   bash test/sysdiff/oracle.sh          (uses qemu-riscv64 directly when present)
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p expected
if command -v qemu-riscv64 >/dev/null 2>&1; then
  RUN() { (cd /tmp && qemu-riscv64 "$1"); }
else
  docker image inspect nano-sysdiff >/dev/null 2>&1 || docker build -q -t nano-sysdiff .
  RUN() { docker run --rm -v "$PWD/bin:/bin-sd:ro" -w /tmp nano-sysdiff qemu-riscv64 "/bin-sd/$(basename "$1")"; }
fi
for elf in bin/*.elf; do
  name=$(basename "$elf" .elf)
  RUN "$elf" > "expected/$name.out" 2>/dev/null || true
  echo "expected/$name.out: $(wc -l < "expected/$name.out" | tr -d ' ') lines"
done
