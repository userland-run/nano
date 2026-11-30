// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// The VM's view of a kernel VFS with mounts. The VM's syscall dispatcher talks
// to a MemFS directly (host fds, open-file descriptions, stat structs written
// into guest memory). With only the root mount that MemFS is the kernel's root
// and NanoVM uses it as is. With more mounts, this facade offers the same
// surface and routes each operation to the mount that owns the path, the way
// KernelVfs does for the other tiers: a symlink resolves within its mount (an
// absolute target is rooted at the mount), and rename / link across mounts is
// EXDEV. Host fds are the facade's own, mapped to (mount, mount-local fd),
// since every MemFS numbers its fds from the same base.

import { ERRNO } from "../../../kernel/index.mjs";

const EBADF = -ERRNO.EBADF;
const EXDEV = -ERRNO.EXDEV;

class MountedFs {
  /** @param {import("../../../kernel/index.mjs").KernelVfs} vfs */
  constructor(vfs) {
    this.vfs = vfs;
    this._fds = new Map(); // facade fd → { b, bfd }
    this._next = 100;
    const fds = this._fds;
    // The dispatcher reads open-file descriptions (offset, flags) by host fd.
    this.openFiles = {
      get: (fd) => { const e = fds.get(fd); return e ? e.b.openFiles.get(e.bfd) : undefined; },
      has: (fd) => fds.has(fd),
    };
  }

  get root() { return this.vfs.rootMem.root; }

  _m(path) { return this.vfs.resolveMount(path); }
  _join(prefix, rel) { return prefix === "/" ? rel : rel === "/" ? prefix : prefix + rel; }

  // --- path operations, routed to the owning mount (see the loop below the class) ---
  realpath(path) {
    const m = this._m(path);
    const r = m.backend.realpath(m.rel);
    return typeof r === "string" ? this._join(m.prefix, r) : r;
  }
  rename(from, to) {
    const a = this._m(from), b = this._m(to);
    return a.backend === b.backend ? a.backend.rename(a.rel, b.rel) : EXDEV;
  }
  link(from, to) {
    const a = this._m(from), b = this._m(to);
    return a.backend === b.backend ? a.backend.link(a.rel, b.rel) : EXDEV;
  }

  // --- fd operations, through the fd map ---
  open(path, flags, mode) {
    const m = this._m(path);
    const bfd = m.backend.open(m.rel, flags, mode);
    if (bfd < 0) return bfd;
    const fd = this._next++;
    this._fds.set(fd, { b: m.backend, bfd });
    return fd;
  }
  close(fd) { const e = this._fds.get(fd); if (!e) return EBADF; this._fds.delete(fd); return e.b.close(e.bfd); }
  // --- nodes ---
  /** The MemFS a node belongs to: the mount whose root its parent chain ends at. */
  ownerOf(node) {
    let top = node;
    while (top.parent && top.parent !== top) top = top.parent;
    for (const { prefix } of this.vfs.mounts()) {
      const m = this.vfs.resolveMount(prefix);
      if (m.backend.root === top) return m.backend;
    }
    return this.vfs.rootMem;
  }
  /** The MemFS that owns `path` (statfs). */
  mountOf(path) { return this._m(path).backend; }
  /** The full path of a node: its mount's prefix plus its path in that mount. */
  _pathOf(node) {
    const b = this.ownerOf(node);
    const prefix = this.vfs.mounts().find(({ prefix }) => this.vfs.resolveMount(prefix).backend === b)?.prefix ?? "/";
    return this._join(prefix, b._pathOf(node));
  }
  // A node's stat carries its own mount's device number.
  _writeStat(node, ...a) { return this.ownerOf(node)._writeStat(node, ...a); }
  _writeStatx(node, ...a) { return this.ownerOf(node)._writeStatx(node, ...a); }
  _writeCharDevStat(...a) { return this.vfs.rootMem._writeCharDevStat(...a); }
  _writeCharDevStatx(...a) { return this.vfs.rootMem._writeCharDevStatx(...a); }

  // --- whole-tree operations: the root mount (snapshots cover only it) ---
  serialize() { return this.vfs.rootMem.serialize(); }
  loadTarGz(bytes) { return this.vfs.rootMem.loadTarGz(bytes); }
  loadTar(bytes) { return this.vfs.rootMem.loadTar(bytes); }
}

for (const name of ["resolve", "lookup", "stat", "statx", "statObj", "readlink", "access", "mkdir", "unlink", "chmod", "truncate", "utimes", "utimens", "symlink", "readdirNames", "createFile", "createExecutable", "createDir", "createSymlink"])
  MountedFs.prototype[name] = function (path, ...a) {
    if (name === "resolve" && !path) return null;
    const m = this._m(path);
    return m.backend[name](m.rel, ...a);
  };
for (const name of ["pread", "pwrite", "fstat", "fstatObj", "getdents", "lseekSize", "ftruncate", "readInto", "writeFrom"])
  MountedFs.prototype[name] = function (fd, ...a) {
    const e = this._fds.get(fd);
    return e ? e.b[name](e.bfd, ...a) : EBADF;
  };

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

export { MountedFs, statfsOf, writeStatfs };
