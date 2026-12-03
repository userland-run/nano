#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
# Copyright (C) 2026 And The Next GmbH - https://userland.run
# Part of NanoVM; dual-licensed - see LICENSE.md.
#
# Build the RV64 BusyBox guest image (runners/riscv/images/busybox) from source,
# and write its GPL-2.0 corresponding-source bundle.
#
#   bash build/busybox/build.sh [out-file]       default: runners/riscv/images/busybox
#   bash build/busybox/build.sh --source <dir>   <dir>/busybox-<v>-source.tar.gz
#
# Pinned inputs:
# - the BusyBox release tarball, by sha256
# - build/busybox/busybox.config (`make defconfig` + CONFIG_STATIC=y)
# - the Alpine 3.21 image, by digest (its gcc + musl link a static,
#   non-PIE riscv64 executable)
# - SOURCE_DATE_EPOCH, which fixes the banner date
# It compiles natively for riscv64 inside the Alpine container under QEMU user
# emulation: Docker Desktop has that built in, and CI uses
# docker/setup-qemu-action. The toolchain versions it used are written to
# build/busybox/toolchain.txt.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"

VERSION=1.36.1
SHA256=b8cc24c9574d809e7279c3be349795c5d5ceb6fdf19ca709f80cde50e47de314
# Upstream first, then mirrors of the same file (the sha256 decides, not the host):
# a release must not fail because busybox.net is unreachable.
URLS=(
  "https://busybox.net/downloads/busybox-$VERSION.tar.bz2"
  "https://distfiles.alpinelinux.org/distfiles/v3.21/busybox-$VERSION.tar.bz2"
  "https://sources.buildroot.net/busybox/busybox-$VERSION.tar.bz2"
)
IMAGE="alpine@sha256:bc21487101ae47172509130ee1092cc273a831968d64b617776d1f69c81e42ab" # alpine:3.21
SOURCE_DATE_EPOCH=1684454400 # 2023-05-19, the BusyBox 1.36.1 release
export SOURCE_DATE_EPOCH

cache="${BUSYBOX_CACHE:-$here/.cache}"
tarball="$cache/busybox-$VERSION.tar.bz2"
sha256() { if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }

mkdir -p "$cache"
if [ ! -f "$tarball" ] || [ "$(sha256 "$tarball")" != "$SHA256" ]; then
  for url in "${URLS[@]}"; do
    rm -f "$tarball.part"
    if ! curl -fsSL --retry 3 --connect-timeout 30 -o "$tarball.part" "$url"; then
      echo "busybox: couldn't fetch $url" >&2; continue
    fi
    got="$(sha256 "$tarball.part")"
    if [ "$got" = "$SHA256" ]; then mv "$tarball.part" "$tarball"; break; fi
    echo "busybox: $url has sha256 $got, expected $SHA256" >&2
  done
  [ -f "$tarball" ] && [ "$(sha256 "$tarball")" = "$SHA256" ] || { echo "busybox: no source had busybox-$VERSION.tar.bz2 with sha256 $SHA256" >&2; exit 1; }
fi

if [ "${1:-}" = "--source" ]; then
  dest="${2:?usage: build.sh --source <dir>}"
  mkdir -p "$dest"
  stage="$(mktemp -d)"
  mkdir -p "$stage/busybox-$VERSION-source"
  cp "$tarball" "$here/busybox.config" "$here/build.sh" "$here/README.md" "$here/toolchain.txt" "$stage/busybox-$VERSION-source/"
  # Reproducible bytes: fixed entry order, modes, mtimes (SOURCE_DATE_EPOCH)
  # and owners, and gzip without a name or timestamp.
  d="busybox-$VERSION-source"
  entries=("$d" "$d/README.md" "$d/build.sh" "$d/busybox-$VERSION.tar.bz2" "$d/busybox.config" "$d/toolchain.txt")
  chmod 644 "$stage/$d"/*
  chmod 755 "$stage/$d" "$stage/$d/build.sh"
  for e in "${entries[@]}"; do TZ=UTC touch -t "$(TZ=UTC date -u -r "$SOURCE_DATE_EPOCH" +%Y%m%d%H%M.%S 2>/dev/null || TZ=UTC date -u -d "@$SOURCE_DATE_EPOCH" +%Y%m%d%H%M.%S)" "$stage/$e"; done
  if tar --version 2>/dev/null | grep -q GNU; then
    own=(--owner=0 --group=0 --numeric-owner)
  else
    own=(--uid 0 --gid 0 --uname root --gname root)
  fi
  (cd "$stage" && tar -cf - --format ustar --no-recursion "${own[@]}" "${entries[@]}") | gzip -n -9 > "$dest/busybox-$VERSION-source.tar.gz"
  rm -rf "$stage"
  echo "busybox: $dest/busybox-$VERSION-source.tar.gz"
  exit 0
fi

out="${1:-$root/runners/riscv/images/busybox}"
# Inputs are staged in a temp dir so the container mounts nothing from the
# checkout (it may live on a volume Docker can't share).
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/in" "$work/out"
cp "$tarball" "$here/busybox.config" "$work/in/"
docker run --rm --platform linux/riscv64 -e SOURCE_DATE_EPOCH \
  -v "$work/in:/in:ro" -v "$work/out:/out" "$IMAGE" sh -euc "
    apk add --no-cache -q build-base linux-headers
    tar -xjf /in/busybox-$VERSION.tar.bz2 -C /tmp
    cd /tmp/busybox-$VERSION
    cp /in/busybox.config .config
    make -s oldconfig </dev/null >/dev/null
    make -s -j\$(nproc) busybox
    cp busybox /out/busybox
    apk list -I 2>/dev/null | cut -d' ' -f1 | grep -E '^(build-base|gcc|binutils|musl|musl-dev|linux-headers)-[0-9]' | sort > /out/toolchain
  "
file "$work/out/busybox" | grep -q "RISC-V" || { echo "busybox: the build is not a RISC-V ELF" >&2; exit 1; }
cp "$work/out/busybox" "$out"
cp "$work/out/toolchain" "$here/toolchain.txt"
echo "busybox: $out ($(wc -c < "$out" | tr -d ' ') bytes, sha256 $(sha256 "$out"))"
file "$out"
