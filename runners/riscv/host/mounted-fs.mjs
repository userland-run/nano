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
import { statfsOf, writeStatfs } from "./statfs.mjs";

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

export { MountedFs, statfsOf, writeStatfs };
