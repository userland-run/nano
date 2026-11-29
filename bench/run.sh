#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
# Copyright (C) 2026 And The Next GmbH - https://userland.run
# Part of NanoVM; dual-licensed - see LICENSE.md.
#
# NanoVM benchmarks: host Node.js vs the RISC-V Node.js in NanoVM. A wrapper
# for bench/run.mjs (which has the options: --json, --compare, ...).
#   bash bench/run.sh            all benchmarks
#   bash bench/run.sh fib regex  some of them
set -euo pipefail
exec node "$(dirname "$0")/run.mjs" "$@"
