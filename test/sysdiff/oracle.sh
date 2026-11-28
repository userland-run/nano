#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
# Regenerate the golden transcripts: run every bin/*.elf on real Linux via
# qemu-user (Docker image nano-sysdiff, see Dockerfile) → expected/*.out.
#   bash test/sysdiff/oracle.sh          (uses qemu-riscv64 directly when present)
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p expected
HERE="$(pwd)"
if command -v qemu-riscv64 >/dev/null 2>&1; then
  # Run from /tmp (the programs use /tmp paths); pass the ELF by absolute path.
  RUN() { (cd /tmp && qemu-riscv64 "$HERE/$1"); }
else
  docker image inspect nano-sysdiff >/dev/null 2>&1 || docker build -q -t nano-sysdiff .
  RUN() { docker run --rm -v "$PWD/bin:/bin-sd:ro" -w /tmp nano-sysdiff qemu-riscv64 "/bin-sd/$(basename "$1")"; }
fi
fail=0
for elf in bin/*.elf; do
  name=$(basename "$elf" .elf)
  # Every program exits 0 on Linux; anything else (or no output) means the
  # oracle itself broke — never write that into a golden silently.
  if RUN "$elf" > "expected/$name.out" 2>"expected/$name.err" && [ -s "expected/$name.out" ]; then
    rm -f "expected/$name.err"
    echo "expected/$name.out: $(wc -l < "expected/$name.out" | tr -d ' ') lines"
  else
    echo "ORACLE FAILED for $elf:" >&2; cat "expected/$name.err" >&2; rm -f "expected/$name.err"; fail=1
  fi
done
exit $fail
