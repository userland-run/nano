// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// utimensat(2) timestamp semantics, shared by the shipped host and the test
// harness: `times` NULL = now; per entry tv_nsec UTIME_NOW = now, UTIME_OMIT =
// leave unchanged, otherwise 0..999999999 (else EINVAL). Only the mtime entry
// is applied, in whole seconds (MemFS.utimens has the ns + atime form).

const UTIME_NOW = 0x3fffffff;
const UTIME_OMIT = 0x3ffffffe;

/**
 * @param {DataView} dv  view of guest RAM's backing buffer
 * @param {number} timesPhys  absolute offset of struct timespec[2], or -1 for NULL
 * @param {{ mtime?: number }} node  the MemFS node to update
 * @returns {number} 0 or a negative errno
 */
export function applyUtimens(dv, timesPhys, node) {
  const now = Math.floor(Date.now() / 1000);
  if (timesPhys < 0) { node.mtime = now; return 0; }
  const ts = [0, 1].map((i) => ({
    sec: Number(dv.getBigInt64(timesPhys + i * 16, true)),
    nsec: Number(dv.getBigInt64(timesPhys + i * 16 + 8, true)),
  }));
  for (const t of ts) {
    if (t.nsec !== UTIME_NOW && t.nsec !== UTIME_OMIT && (t.nsec < 0 || t.nsec > 999_999_999)) return -22;
  }
  const m = ts[1];
  if (m.nsec === UTIME_NOW) node.mtime = now;
  else if (m.nsec !== UTIME_OMIT) node.mtime = m.sec;
  return 0;
}
