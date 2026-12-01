// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// statfs(2) for a MemFS: the figures, and the riscv64 `struct statfs`. No
// imports, so a single-process harness (test/lib/harness-fs.mjs, and the
// catalog's vendored copy of it) can use it without the kernel.

const TMPFS_MAGIC = 0x01021994;
const NOMINAL_BLOCKS = 2 ** 31 / 4096; // a mount reports 2 GiB, or what it holds if more
const NOMINAL_FILES = 1 << 20;

/**
 * statfs(2) figures for one MemFS: tmpfs-like, 4 KiB blocks, with "used" the
 * blocks its files hold and the inodes it has. The size is nominal: a MemFS
 * grows until the host runs out of memory.
 */
function statfsOf(fs) {
  let used = 0, inodes = 0;
  const seen = new Set();
  const walk = (n) => {
    if (seen.has(n)) return;
    seen.add(n);
    inodes++;
    if (n.children) for (const c of n.children.values()) walk(c);
    else used += Math.ceil((n.size || 0) / 4096);
  };
  walk(fs.root);
  const blocks = Math.max(NOMINAL_BLOCKS, used);
  const files = Math.max(NOMINAL_FILES, inodes);
  return { type: TMPFS_MAGIC, blocks, bfree: blocks - used, files, ffree: files - inodes, fsid: fs.dev };
}

/** Write a `struct statfs` (riscv64, 120 bytes) at `phys` in `memory`. */
function writeStatfs(memory, phys, f) {
  new Uint8Array(memory.buffer, phys, 120).fill(0);
  const dv = new DataView(memory.buffer, phys, 120);
  const u = (off, v) => dv.setBigUint64(off, BigInt(v), true);
  u(0, f.type); u(8, 4096); u(16, f.blocks ?? 0); u(24, f.bfree ?? 0); u(32, f.bfree ?? 0);
  u(40, f.files ?? 0); u(48, f.ffree ?? 0);
  dv.setInt32(56, f.fsid ?? 0, true);
  u(64, 255); u(72, 4096); u(80, 0x20 /* ST_VALID */);
}

export { statfsOf, writeStatfs };
