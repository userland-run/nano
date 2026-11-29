// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

// Scatter/gather for readv/writev/preadv/pwritev, shared by the shipped host
// (nanovm.mjs) and the test harness (test/run.mjs). The guest's whole iovec
// array arrives in one FS request — the emulator already checked iovcnt
// against IOV_MAX and every buffer against guest RAM.

/**
 * @param {DataView} dv   over the wasm memory
 * @param {number} ramPtr guest RAM base in the wasm memory
 * @param {number} iovPtr guest address of the iovec array
 * @param {number} iovcnt number of iovecs
 * @param {number} off    file offset of the first byte
 * @param {(phys: number, len: number, off: number, guest: number) => number} xfer
 *   one pread/pwrite (phys = wasm address); returns bytes moved or -errno
 * @returns {number} total bytes moved, or -errno if nothing moved
 */
export function vectoredIo(dv, ramPtr, iovPtr, iovcnt, off, xfer) {
  let total = 0;
  for (let i = 0; i < iovcnt; i++) {
    const base = Number(dv.getBigUint64(ramPtr + iovPtr + i * 16, true));
    const len = Number(dv.getBigUint64(ramPtr + iovPtr + i * 16 + 8, true));
    if (len === 0) continue;
    const n = xfer(ramPtr + base, len, off + total, base);
    if (n < 0) return total > 0 ? total : n;
    total += n;
    if (n < len) break; // EOF / short write: the call ends here, like Linux
  }
  return total;
}

/** Sum of the iovec lengths (a write to /dev/null "moves" all of them). */
export function iovTotal(dv, ramPtr, iovPtr, iovcnt) {
  let total = 0;
  for (let i = 0; i < iovcnt; i++) total += Number(dv.getBigUint64(ramPtr + iovPtr + i * 16 + 8, true));
  return total;
}
