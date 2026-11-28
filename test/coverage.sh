#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
# Run the whole suite with coverage on (v1.0 WS-2e):
#   - JS: c8 over kernel/ + runners/ (every node process the suite starts);
#   - emulator: the syscall ledger (needs the `trace` build: make build-minimal).
# Then report and enforce the floors in test/coverage-baseline.json.
#
#   bash test/coverage.sh [run_tests.sh args…]        # report + ratchet
#   COVERAGE_UPDATE=1 bash test/coverage.sh           # also raise the floors
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${COVERAGE_DIR:-$ROOT/coverage}"
C8="${C8:-npx --yes c8@10.1.3}"
rm -rf "$OUT" && mkdir -p "$OUT"
export NANO_SYSCALL_LEDGER="$OUT/syscalls.txt"
: > "$NANO_SYSCALL_LEDGER"
cd "$ROOT"
# shellcheck disable=SC2086
$C8 --temp-directory "$OUT/tmp" --report-dir "$OUT" \
    --reporter=json-summary --reporter=lcov --reporter=text-summary \
    --all --src kernel --src runners \
    --include 'kernel/**/*.mjs' --include 'runners/**/src/**/*.mjs' --include 'runners/**/host/**/*.mjs' \
    --exclude '**/test/**' --exclude '**/vendor/**' --exclude '**/spike/**' \
    bash test/run_tests.sh "$@"
suite_rc=$?
node tools/coverage-report.mjs --syscalls "$NANO_SYSCALL_LEDGER" --c8 "$OUT/coverage-summary.json" \
    ${COVERAGE_UPDATE:+--update} | tee "$OUT/report.md"
report_rc=${PIPESTATUS[0]}
rm -rf "$OUT/tmp"
[ "$suite_rc" -ne 0 ] && exit "$suite_rc"
exit "$report_rc"
