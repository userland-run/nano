#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
# Copyright (C) 2026 And The Next GmbH - https://userland.run
# Part of NanoVM; dual-licensed - see LICENSE.md.
#
# Run every applet of a BusyBox binary through NanoVM (test/run.mjs) with no
# arguments and stdin closed, and classify what the emulator did:
#   CRASH    the wasm trapped, or the guest died by a signal (exit 128+signum)
#   TIMEOUT  still running after ${APPLET_TIMEOUT:-5}s
#   OK       exited normally (0 = ran, 1/2 = usage/error, as on Linux)
# Applets that hit an unimplemented syscall are listed separately (ENOSYS).
# Interactive, daemon and hardware applets are skipped.
#
#   bash test/test_all_applets.sh [busybox-elf]     exit 1 on any CRASH/TIMEOUT
set -uo pipefail
cd "$(dirname "$0")/.."
BB="${1:-runners/riscv/images/busybox}"
LIMIT="${APPLET_TIMEOUT:-5}"

SKIP=" ash sh hush vi ed hexedit less more login su sulogin cttyhack vlock conspy getty microcom rx script scriptreplay chat
 acpid crond crontab dhcprelay dnsd ftpd httpd inetd ntpd syslogd telnetd tftpd udhcpd udpsvd tcpsvd klogd
 fbset fbsplash fgconsole loadfont loadkmap setfont setkeycodes setlogcons showkey switch_root
 i2cdetect i2cdump i2cget i2cset i2ctransfer blockdev blkdiscard blkid fdisk losetup mkswap swapon swapoff
 insmod modinfo modprobe rmmod depmod lsmod halt poweroff reboot init linuxrc run-init
 nc telnet ping ping6 traceroute traceroute6 wget ftpget ftpput arping udhcpc udhcpc6 nslookup
 dnsdomainname lpq lpr sendmail popmaildir
 watch top yes cat tee "

list="$(node test/run.mjs "$BB" --cmd busybox --list 2>&1 | sed -n '/--- execution start ---/,/--- execution end ---/p' | grep -v '^---')"
[ -n "$list" ] || { echo "test_all_applets: $BB lists no applets" >&2; exit 2; }

ok=0; crash=""; hang=""; nosys=""; skipped=0; total=0
for a in $list; do
  total=$((total + 1))
  case "$SKIP" in *" $a "*) skipped=$((skipped + 1)); continue ;; esac
  out="$(timeout "$LIMIT" node test/run.mjs "$BB" --cmd "$a" </dev/null 2>&1)"
  rc=$?
  code="$(printf '%s\n' "$out" | sed -n 's/^Exit code \([0-9-]*\).*/\1/p' | tail -1)"
  if [ "$rc" -eq 124 ]; then
    hang="$hang $a"
  elif printf '%s' "$out" | grep -qE "RuntimeError|memory access out of bounds|unreachable executed" ||
       { [ "${code:-0}" -gt 128 ] && [ "${code:-0}" -lt 160 ]; }; then
    crash="$crash $a(${code:-trap})"
  else
    ok=$((ok + 1))
  fi
  printf '%s' "$out" | grep -q "unhandled syscall" && nosys="$nosys $a"
done

echo "=== BusyBox applets ($BB): $total listed, $skipped skipped, $ok ok, $(echo $crash | wc -w | tr -d ' ') crashed, $(echo $hang | wc -w | tr -d ' ') timed out ==="
[ -n "$crash" ] && echo "  CRASH:$crash"
[ -n "$hang" ] && echo "  TIMEOUT:$hang"
[ -n "$nosys" ] && echo "  (ENOSYS hit by:$nosys)"
[ -z "$crash$hang" ]
