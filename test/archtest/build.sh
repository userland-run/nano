#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
# Build riscv-arch-test's RV64 suites nano implements (IMAFDC, Zba/Zbb/Zbs,
# Zicond, Zifencei) for a Linux user hart: env/ supplies the model hooks.
# Not built: Zbc (clmul*) and Zcb (c.lbu, c.mul, c.zext.*, …), which nano
# doesn't claim, and c.ebreak, whose test needs a machine-mode trap handler.
# Run fetch.sh first, or set ARCH_TEST.
set -euo pipefail
cd "$(dirname "$0")"
ARCH_TEST="${ARCH_TEST:-.cache/riscv-arch-test}"
CC="${CC:-$(command -v riscv64-elf-gcc || command -v riscv64-linux-gnu-gcc || command -v riscv64-unknown-elf-gcc)}"
SUITES="${SUITES:-I M A F D C B Zifencei Zicond}"
rm -rf bin && mkdir -p bin
n=0; fails=0
for suite in $SUITES; do
  for src in "$ARCH_TEST"/riscv-test-suite/rv64i_m/$suite/src/*.S; do
    t=$(basename "$src" .S)
    case "$suite/$t" in B/clmul*|C/clbu-*|C/clh-*|C/clhu-*|C/cmul-*|C/cnot-*|C/csb-*|C/csext.*|C/csh-*|C/czext.*|C/cebreak-*) continue ;; esac
    # fence.i's test rewrites its own code: its text must be writable (-N).
    extra=""; [ "$suite" = Zifencei ] && extra="-N -Wl,--no-warn-rwx-segments"
    if "$CC" -march=rv64imafdc_zicsr_zifencei_zba_zbb_zbs_zicond -mabi=lp64d -static -mcmodel=medany $extra \
         -nostdlib -nostartfiles -Wl,--build-id=none -T env/link.ld -I env -I "$ARCH_TEST/riscv-test-suite/env" \
         -DXLEN=64 -DFLEN=64 -DTEST_CASE_1=True -o "bin/$suite-$t.elf" "$src" 2>/tmp/archtest-build.err; then
      n=$((n + 1))
    else
      fails=$((fails + 1)); echo "build failed: $suite/$t"; head -3 /tmp/archtest-build.err
    fi
  done
done
"${CC%gcc}strip" bin/*.elf
echo "built $n arch-test ELFs ($fails failed to build)"
[ "$fails" = 0 ]
