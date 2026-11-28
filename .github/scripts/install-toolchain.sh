#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
#
# Install exactly the toolchain rust-toolchain.toml pins (channel + components +
# targets), independent of the runner's rustup version (rustup >= 1.28 no longer
# auto-installs on first use). rust-toolchain.toml stays the single source.
set -euo pipefail
cd "$(dirname "$0")/../.."
f=rust-toolchain.toml
channel=$(sed -n 's/^channel *= *"\(.*\)"/\1/p' "$f")
list() { sed -n "s/^$1 *= *\[\(.*\)\]/\1/p" "$f" | tr -d '" ' | tr ',' '\n' | sed '/^$/d'; }
args=(--profile minimal --no-self-update)
for c in $(list components); do args+=(--component "$c"); done
for t in $(list targets); do args+=(--target "$t"); done
[ -n "$channel" ] || { echo "no channel in $f" >&2; exit 1; }
rustup toolchain install "$channel" "${args[@]}"
rustup show active-toolchain
