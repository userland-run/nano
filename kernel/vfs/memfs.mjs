// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

import { ERRNO } from "../errno.mjs";

/**
 * In-memory POSIX-like filesystem for NanoVM.
 * Provides FSNode (inode) and MemFS (filesystem operations) classes.
 * Browser-compatible (uses DecompressionStream for gzip).
 */

// Fallback ino counter for FSNodes constructed without an owning MemFS.
// Each MemFS instance keeps its own counter (`fs._nextIno`) so that
// deserializing a snapshot cannot clash with other live instances.
let _nextIno = 1;

/**
 * One inode of a MemFS: a directory, a regular file or a symlink. Several directory entries share
 * one node when it has hardlinks.
 */
class FSNode {
  constructor(name, parent, mode, owner) {
    /** The name of the entry this node was created under. */
    this.name = name;
    /** The containing directory node (the root is its own parent). */
    this.parent = parent;
    /** `st_mode`: the file type bits (S_IFDIR, S_IFREG, S_IFLNK) and the permission bits. */
    this.mode = mode;        // full mode including type bits (S_IFDIR, S_IFREG, etc.)
    this._buf = null;        // file backing store; capacity may exceed `size`
    /** A directory's entries: name → FSNode (null for other types). */
    this.children = null;    // Map<string, FSNode> for directories
    /** A symlink's target path (null for other types). */
    this.target = null;      // string for symlinks
    /** The inode number, unique within its MemFS. */
    this.ino = owner ? owner._nextIno++ : _nextIno++;
    /** The hard-link count. */
    this.nlink = 1;
    /** The file length in bytes. */
    this.size = 0;           // logical file length
    /** Modification time, in seconds since the epoch (null: reads as now). */
    this.mtime = null;       // seconds since epoch; null = report "now" in stat
    /** The sub-second part of `mtime`, in nanoseconds. */
    this.mtimeNsec = 0;      // sub-second part of mtime (0..999999999)
    /** Access time, in seconds since the epoch (null: reads as `mtime`). */
    this.atime = null;       // seconds since epoch; null = not tracked, reads as mtime
    /** The sub-second part of `atime`, in nanoseconds. */
    this.atimeNsec = 0;      // sub-second part of atime
  }

  /**
   * mtime in seconds — the field every stat writer reads. Assigning it (the
   * whole-second writers: the RISC-V host's utimensat, legacy callers) clears
   * the sub-second part, so `mtime` + `mtimeNsec` never mix two timestamps.
   */
  get mtime() { return this._mtime; }
  set mtime(v) { this._mtime = v; this.mtimeNsec = 0; }

  /**
   * File contents as a Uint8Array of exactly `size` bytes (a view onto the
   * backing store, which grows geometrically so appends are amortized O(1)
   * instead of an exact-size realloc + full copy per write). Readers keep using
   * `node.data` / `data.length` unchanged. Assigning replaces the backing store
   * and sets `size` to its length. Bytes in [size, capacity) are always zero.
   */
  get data() {
    const b = this._buf;
    return b && b.length !== this.size ? b.subarray(0, this.size) : b;
  }

  set data(v) {
    this._buf = v;
    if (v) this.size = v.length;
  }

  /** Whether this is a directory. */
  get isDir()     { return (this.mode & 0o170000) === 0o040000; }
  /** Whether this is a regular file. */
  get isFile()    { return (this.mode & 0o170000) === 0o100000; }
  /** Whether this is a symlink. */
  get isSymlink() { return (this.mode & 0o170000) === 0o120000; }
}

// Open flags (RISC-V Linux / generic)
const O_RDONLY    = 0;
const O_WRONLY    = 1;
const O_RDWR      = 2;
const O_CREAT     = 0x40;
const O_EXCL      = 0x80;
const O_TRUNC     = 0x200;
const O_APPEND    = 0x400;
const O_DIRECTORY = 0x10000;
const O_NOFOLLOW  = 0x20000;

// Errors: MemFS returns negative Linux errnos (the kernel/errno.mjs table).
const EPERM     = -ERRNO.EPERM;
const ENOENT    = -ERRNO.ENOENT;
const EBADF     = -ERRNO.EBADF;
const EEXIST    = -ERRNO.EEXIST;
const ENOTDIR   = -ERRNO.ENOTDIR;
const EBUSY     = -ERRNO.EBUSY;
const ELOOP     = -ERRNO.ELOOP;
const EISDIR    = -ERRNO.EISDIR;
const EINVAL    = -ERRNO.EINVAL;
const EMFILE    = -ERRNO.EMFILE;
const ENOSPC    = -ERRNO.ENOSPC;
const EFBIG     = -ERRNO.EFBIG;
const ENOTEMPTY = -ERRNO.ENOTEMPTY;
/** Symlinks followed while resolving one path before ELOOP (Linux: 40). */
const MAX_SYMLINKS = 40;

// Largest file MemFS will grow (a JS typed array must fit it, and a guest
// pwrite at a huge offset must fail cleanly instead of throwing RangeError).
const MAX_FILE_SIZE = 2 ** 31;

/** Set node's mtime to the current time (millisecond resolution). */
function stampNow(node) {
  const ms = Date.now();
  node.mtime = Math.floor(ms / 1000);
  node.mtimeNsec = (ms % 1000) * 1e6;
}

/** A time given as seconds (possibly fractional) or { sec, nsec } → { sec, nsec }. */
function timeParts(t, nsec = 0) {
  if (typeof t === "object") return { sec: t.sec, nsec: t.nsec ?? 0 };
  if (Number.isInteger(t)) return { sec: t, nsec };
  const sec = Math.floor(t);
  return { sec, nsec: Math.min(999_999_999, Math.round((t - sec) * 1e9)) };
}

/** node's times as { sec, nsec }: an unset mtime reads as now, an unset atime as the mtime. */
function nodeTimes(node) {
  const mtime = node.mtime != null ? timeParts(node.mtime, node.mtimeNsec) : { sec: Math.floor(Date.now() / 1000), nsec: 0 };
  const atime = node.atime != null ? timeParts(node.atime, node.atimeNsec) : mtime;
  return { mtime, atime };
}

/** Grow node's backing store to hold `end` bytes (geometric, zero-filled). */
function ensureCapacity(node, end) {
  const buf = node._buf;
  if (buf && end <= buf.length) return;
  const cap = Math.min(MAX_FILE_SIZE, Math.max(end, buf ? buf.length * 2 : 0, 64));
  const nb = new Uint8Array(cap);
  if (buf) nb.set(buf.subarray(0, node.size));
  node._buf = nb; // size unchanged: the new tail is zero
}

/**
 * The in-memory POSIX filesystem behind the VFS root: inodes with hardlinks, symlinks, and
 * open-file descriptions that dup'd and forked fds share. Path methods return 0 or a negative
 * errno, like the syscalls they serve.
 */
class MemFS {
  constructor() {
    this._nextIno = 1;
    /**
     * The device number stat reports (st_dev). Inode numbers are per MemFS, so
     * KernelVfs gives each mount its own device, as Linux does: (st_dev, st_ino)
     * then names one file across mounts.
     */
    this.dev = 1;
    /** The root directory node. */
    this.root = new FSNode("", null, 0o040755, this);
    this.root.children = new Map();
    this.root.parent = this.root;
    // hostFd -> open-file description { node, flags, offset, dirEntries? }.
    // The VM's guest fds point at these: dup'd / forked fds share ONE entry, so
    // they share the file offset and status flags (POSIX semantics). The VM
    // host closes an entry only once no guest fd references it any more.
    /**
     * Open-file descriptions by host fd: `{ node, flags, offset }`. Guest fds that were dup'd or
     * forked share one entry, so they share the offset and status flags.
     */
    this.openFiles = new Map();
    /** The next host fd `open()` hands out. */
    this.nextHostFd = 100;
    // Nullable mutation hook installed by KernelVfs: (path, kind) with kind
    // "rename" (create/delete/move) or "change" (content/metadata) — the
    // fs.watch event vocabulary. MemFS itself stays dependency-free.
    /** Called with the path after each change to the tree (watchers, persistence), or null. */
    this.onMutate = null;
  }

  /**
   * Report a change: `kind` as fs.watch has it ("rename" / "change"), and
   * `detail`, what happened (create, mkdir, delete, rmdir, move-from, move-to,
   * move-from-dir, move-to-dir, modify, attrib), for inotify-style consumers.
   */
  _notify(path, kind, detail) {
    if (this.onMutate) this.onMutate(path, kind, detail);
  }

  /** Canonical path of a live node (hardlinks report their primary name). */
  _pathOf(node) {
    if (node === this.root) return "/";
    const parent = this._parentPath(node);
    return parent === "/" ? "/" + node.name : parent + "/" + node.name;
  }

  // --- Path resolution ---

  /** The node at `path` (following a final symlink unless `followSymlinks` is false), or null. */
  resolve(path, followSymlinks = true) {
    if (!path || path === "") return null;
    const L = this.lookup(path, followSymlinks);
    return typeof L === "number" ? null : L.node;
  }

  /**
   * Resolve `path` the way Linux path walk does (v1.0 WS-5): component by
   * component, "." and ".." against the directory actually reached (so
   * "x/.." needs x to exist as a directory), symlinks followed for every
   * component but the last (that one only when `follow`, or when a trailing
   * slash forces it), at most MAX_SYMLINKS of them (then ELOOP).
   * A trailing slash requires a directory.
   * @returns {{ node: FSNode|null, dir: FSNode, name: string, trailing: boolean }}
   *   — node null = the final component doesn't exist (dir/name say where it
   *   would be created: for a dangling symlink, at its target) — or a
   *   negative errno (ENOENT for a missing directory on the way, ENOTDIR,
   *   ELOOP).
   */
  lookup(path, follow = true, lastLiteral = false) {
    const s = String(path);
    const trailing = s.length > 1 && s.endsWith("/");
    // lastLiteral: create/remove ops (mkdir, symlink, link's new name,
    // rename, unlink, rmdir, O_CREAT) judge the final entry itself — a
    // trailing slash doesn't follow it; the op applies its own rule.
    const r = this._walk(this.root, s, follow || (trailing && !lastLiteral), { hops: MAX_SYMLINKS });
    if (typeof r === "number") return r;
    if (trailing && !lastLiteral && r.node && !r.node.isDir) return ENOTDIR;
    r.trailing = trailing;
    return r;
  }

  _walk(start, path, followLast, budget) {
    const parts = String(path).split("/").filter(Boolean);
    let dir = String(path).startsWith("/") ? this.root : start;
    if (!parts.length) return { node: dir, dir: dir.parent || dir, name: "" };
    for (let i = 0; i < parts.length; i++) {
      const seg = parts[i];
      const last = i === parts.length - 1;
      if (!dir.isDir) return ENOTDIR;
      if (seg === "." || seg === "..") {
        if (seg === "..") dir = dir.parent || dir;
        if (last) return { node: dir, dir: dir.parent || dir, name: seg };
        continue;
      }
      let node = dir.children.get(seg);
      if (!node) return last ? { node: null, dir, name: seg } : ENOENT;
      if (node.isSymlink && (!last || followLast)) {
        if (--budget.hops < 0) return ELOOP;
        if (!node.target) return ENOENT;
        const r = this._walk(dir, node.target, true, budget);
        if (typeof r === "number") return r;
        // A dangling link: the last component creates its target; a link
        // on the way is ENOENT. A followed final link reports where its
        // target lives (realpath, and creating through a dangling link).
        if (!r.node) return last ? r : ENOENT;
        if (last) return r;
        node = r.node;
      }
      if (last) return { node, dir, name: seg };
      dir = node;
    }
    return ENOENT; // unreachable
  }

  /**
   * Resolve the directory that will hold `path`'s final component — the parent
   * is resolved like any other path, so ".", "..", and symlinked directories
   * work. Returns { dir, name } (name "" for "/"), or a negative errno.
   */
  _parentOf(path) {
    const L = this.lookup(path, false);
    if (typeof L === "number") return L;
    if (!L.name) return { dir: this.root, name: "" };
    return { dir: L.dir, name: L.name };
  }

  /** Canonical path of entry `name` inside directory `dir`. */
  _childPath(dir, name) {
    const p = this._pathOf(dir);
    return p === "/" ? "/" + name : p + "/" + name;
  }

  _parentPath(node) {
    const parts = [];
    let n = node.parent;
    while (n && n !== this.root) {
      parts.unshift(n.name);
      n = n.parent;
    }
    return "/" + parts.join("/");
  }

  // --- File operations ---

  /**
   * Copy-on-write for content-addressed objects (kernel/persist/cas-store.mjs):
   * a node marked `cow` is shared by hard links (node_modules materialized
   * from the CAS). Modifying it through a link first gives that path a
   * private copy, so the shared object and every other link stay intact;
   * modifying it inside the CAS root itself is EROFS. Returns the node to
   * modify, or a negative errno.
   */
  _writable(L) {
    const node = L.node;
    if (!node || !node.cow) return node;
    // The store's root (CasStore sets casRootPath; a restored snapshot keeps
    // the default) holds the objects themselves: those never change.
    const root = this.casRootPath ?? "/.cas";
    const where = this._pathOf(L.dir);
    if (where === root || where.startsWith(root + "/")) return -ERRNO.EROFS;
    const copy = new FSNode(L.name, L.dir, node.mode, this);
    copy.data = node.data ? new Uint8Array(node.data) : new Uint8Array(0);
    copy.size = node.size;
    if (node.mtime != null) copy.mtime = node.mtime;
    if (node.mtimeNsec) copy.mtimeNsec = node.mtimeNsec;
    if (node.atime != null) { copy.atime = node.atime; copy.atimeNsec = node.atimeNsec; }
    L.dir.children.set(L.name, copy);
    node.nlink = Math.max(1, node.nlink - 1);
    return copy;
  }

  /**
   * open(2): an open-file description for `path` with Linux `flags` and create `mode`. Returns the
   * host fd, or a negative errno.
   */
  open(path, flags, mode) {
    // O_CREAT|O_EXCL never follows a final symlink (it's EEXIST); O_NOFOLLOW
    // makes a final symlink ELOOP.
    const excl = (flags & O_CREAT) && (flags & O_EXCL);
    // O_CREAT with a trailing slash is EISDIR once the directories on the way
    // resolve — decided before any final symlink is followed.
    const str = String(path);
    if ((flags & O_CREAT) && str.length > 1 && str.endsWith("/")) {
      const P = this.lookup(path, false, true);
      return typeof P === "number" ? P : EISDIR;
    }
    const L = this.lookup(path, !excl && !(flags & O_NOFOLLOW), !!(flags & O_CREAT));
    if (typeof L === "number") return L;
    let node = L.node;
    if (node && excl) return EEXIST;
    if (node && node.isSymlink) return ELOOP; // O_NOFOLLOW on a symlink

    if (!node) {
      if (!(flags & O_CREAT)) return ENOENT;
      if (L.name === "." || L.name === "..") return EISDIR;
      const dir = L.dir;
      node = new FSNode(L.name, dir, 0o100000 | ((mode & 0o7777) || 0o644), this);
      node.data = new Uint8Array(0);
      node.size = 0;
      stampNow(node); // a created file's mtime is its creation time
      dir.children.set(L.name, node);
      this._notify(this._pathOf(node), "rename", "create");
    }

    if ((flags & O_DIRECTORY) && !node.isDir) return ENOTDIR;

    // Writing (or truncating) a shared CAS object through a link: a private copy.
    if (node.cow && ((flags & 3) !== 0 || (flags & O_TRUNC))) {
      const w = this._writable({ node, dir: L.dir, name: L.name });
      if (typeof w === "number") return w;
      node = w;
    }

    // Write access, O_CREAT or O_TRUNC on a directory is EISDIR (Linux).
    if (node.isDir && ((flags & 3) !== 0 || (flags & (O_CREAT | O_TRUNC)))) return EISDIR;

    if (node.isDir) {
      const hostFd = this.nextHostFd++;
      const entries = [".", "..", ...node.children.keys()];
      this.openFiles.set(hostFd, { node, flags, offset: 0, dirEntries: entries });
      return hostFd;
    }

    // O_TRUNC truncates even with O_RDONLY (unspecified by POSIX; Linux does).
    if ((flags & O_TRUNC) && node.isFile) {
      node.data = new Uint8Array(0);
      node.size = 0;
      stampNow(node);
      this._notify(this._pathOf(node), "change", "modify");
    }

    const hostFd = this.nextHostFd++;
    this.openFiles.set(hostFd, { node, flags, offset: 0 });
    return hostFd;
  }

  /** Release an open-file description. Returns 0, or EBADF. */
  close(hostFd) {
    if (!this.openFiles.has(hostFd)) return EBADF;
    this.openFiles.delete(hostFd);
    return 0;
  }

  /**
   * Read up to `count` bytes at `offset` of an open file into guest memory at `bufPhys`. Returns
   * the byte count, or a negative errno.
   */
  pread(hostFd, wasmMem, bufPhys, count, offset) {
    const e = this.openFiles.get(hostFd);
    if (!e) return EBADF;
    if (!e.node.isFile) return EISDIR;
    if ((e.flags & 3) === O_WRONLY) return EBADF;
    const data = e.node.data || new Uint8Array(0);
    if (offset >= data.length) return 0; // EOF
    const avail = Math.min(count, data.length - offset);
    new Uint8Array(wasmMem.buffer, bufPhys, avail).set(
      data.subarray(offset, offset + avail)
    );
    return avail;
  }

  /**
   * Write `count` bytes from guest memory at `bufPhys` to an open file at `offset`, growing it.
   * Returns the byte count, or a negative errno.
   */
  pwrite(hostFd, wasmMem, bufPhys, count, offset) {
    const e = this.openFiles.get(hostFd);
    if (!e) return EBADF;
    if ((e.flags & 3) === O_RDONLY) return EBADF; // not open for writing (checked first, as on Linux)
    if (!e.node.isFile) return EISDIR;
    if (!(offset >= 0) || !(count >= 0)) return EINVAL;
    const end = offset + count;
    if (end > MAX_FILE_SIZE) return EFBIG;
    const src = new Uint8Array(wasmMem.buffer, bufPhys, count);
    ensureCapacity(e.node, end);
    e.node._buf.set(src, offset);
    e.node.size = Math.max(e.node.size, end);
    stampNow(e.node);
    this._notify(this._pathOf(e.node), "change", "modify");
    return count;
  }

  // --- Stat ---

  _writeStat(node, wasmMem, bufPhys) {
    new Uint8Array(wasmMem.buffer, bufPhys, 128).fill(0);
    const dv = new DataView(wasmMem.buffer, bufPhys, 128);
    const now = node.mtime != null ? node.mtime : Math.floor(Date.now() / 1000);
    const blocks = Math.ceil(node.size / 512);

    dv.setBigUint64(0, BigInt(this.dev), true);          // st_dev
    dv.setBigUint64(8, BigInt(node.ino), true);           // st_ino
    dv.setUint32(16, node.mode, true);                    // st_mode
    dv.setUint32(20, node.nlink, true);                   // st_nlink
    dv.setUint32(24, 0, true);                            // st_uid
    dv.setUint32(28, 0, true);                            // st_gid
    dv.setBigUint64(32, 0n, true);                        // st_rdev
    dv.setBigUint64(40, 0n, true);                        // __pad1
    dv.setBigInt64(48, BigInt(node.size), true);           // st_size
    dv.setInt32(56, 4096, true);                          // st_blksize
    dv.setBigInt64(64, BigInt(blocks), true);              // st_blocks
    dv.setBigInt64(72, BigInt(now), true);                 // st_atime
    dv.setBigInt64(88, BigInt(now), true);                 // st_mtime
    dv.setBigInt64(104, BigInt(now), true);                // st_ctime
    return 0;
  }

  _writeCharDevStat(wasmMem, bufPhys) {
    new Uint8Array(wasmMem.buffer, bufPhys, 128).fill(0);
    const dv = new DataView(wasmMem.buffer, bufPhys, 128);
    const now = Math.floor(Date.now() / 1000);
    dv.setBigUint64(0, 5n, true);                         // st_dev
    dv.setBigUint64(8, 1n, true);                         // st_ino
    dv.setUint32(16, 0o020666, true);                     // st_mode (S_IFCHR | 0666)
    dv.setUint32(20, 1, true);                            // st_nlink
    dv.setInt32(56, 1024, true);                          // st_blksize
    dv.setBigInt64(72, BigInt(now), true);                 // st_atime
    dv.setBigInt64(88, BigInt(now), true);                 // st_mtime
    dv.setBigInt64(104, BigInt(now), true);                // st_ctime
    return 0;
  }

  _writeCharDevStatx(wasmMem, bufPhys) {
    new Uint8Array(wasmMem.buffer, bufPhys, 256).fill(0);
    const dv = new DataView(wasmMem.buffer, bufPhys, 256);
    const now = Math.floor(Date.now() / 1000);
    dv.setUint32(0, 0x0fff, true);                       // stx_mask (STATX_ALL)
    dv.setUint32(4, 1024, true);                          // stx_blksize
    dv.setUint32(16, 1, true);                            // stx_nlink
    dv.setUint16(28, 0o020666, true);                     // stx_mode (S_IFCHR | 0666)
    dv.setBigUint64(32, 1n, true);                        // stx_ino
    for (const o of [64, 80, 96, 112]) dv.setBigInt64(o, BigInt(now), true); // a/b/c/mtime
    dv.setUint32(136, 5, true);                           // stx_dev_major
    return 0;
  }

  _writeStatx(node, wasmMem, bufPhys) {
    new Uint8Array(wasmMem.buffer, bufPhys, 256).fill(0);
    const dv = new DataView(wasmMem.buffer, bufPhys, 256);
    const now = node.mtime != null ? node.mtime : Math.floor(Date.now() / 1000);
    const blocks = Math.ceil(node.size / 512);

    const STATX_ALL = 0x0fff;
    dv.setUint32(0, STATX_ALL, true);                    // stx_mask
    dv.setUint32(4, 4096, true);                          // stx_blksize
    dv.setUint32(16, node.nlink, true);                   // stx_nlink
    dv.setUint32(20, 0, true);                            // stx_uid
    dv.setUint32(24, 0, true);                            // stx_gid
    dv.setUint16(28, node.mode, true);                    // stx_mode
    dv.setBigUint64(32, BigInt(node.ino), true);          // stx_ino
    dv.setBigUint64(40, BigInt(node.size), true);         // stx_size
    dv.setBigUint64(48, BigInt(blocks), true);            // stx_blocks
    dv.setBigInt64(64, BigInt(now), true);                 // stx_atime
    dv.setBigInt64(80, BigInt(now), true);                 // stx_btime
    dv.setBigInt64(96, BigInt(now), true);                 // stx_ctime
    dv.setBigInt64(112, BigInt(now), true);                // stx_mtime
    dv.setUint32(136, 0, true);                           // stx_dev_major
    dv.setUint32(140, this.dev, true);                           // stx_dev_minor
    return 0;
  }

  /**
   * fstat(2) of an open file, as a Linux `struct stat` (VM syscall backend: copies into guest
   * memory at `bufPhys`.)
   */
  fstat(hostFd, wasmMem, bufPhys) {
    const e = this.openFiles.get(hostFd);
    if (!e) return EBADF;
    return this._writeStat(e.node, wasmMem, bufPhys);
  }

  /**
   * stat(2)/lstat(2) of `path`, as a Linux `struct stat` (VM syscall backend: copies into guest
   * memory at `bufPhys`.)
   */
  stat(path, wasmMem, bufPhys, flags) {
    const L = this.lookup(path, !(flags & 0x100)); // AT_SYMLINK_NOFOLLOW
    if (typeof L === "number") return L;
    if (!L.node) return ENOENT;
    return this._writeStat(L.node, wasmMem, bufPhys);
  }

  /** statx(2) of `path` (VM syscall backend: copies into guest memory at `bufPhys`.) */
  statx(path, wasmMem, bufPhys, flags) {
    const L = this.lookup(path, !(flags & 0x100));
    if (typeof L === "number") return L;
    if (!L.node) return ENOENT;
    return this._writeStatx(L.node, wasmMem, bufPhys);
  }

  // --- Directory entries ---

  /**
   * getdents64(2): the directory entries of an open directory from `cookie` on, as many as fit in
   * `bufSize` (VM syscall backend: copies into guest memory at `bufPhys`.)
   */
  getdents(hostFd, wasmMem, bufPhys, bufSize, cookie) {
    const e = this.openFiles.get(hostFd);
    if (!e || !e.node.isDir) return ENOTDIR;
    const entries = e.dirEntries || [];
    let off = 0;
    let idx = cookie;
    const enc = new TextEncoder();

    while (idx < entries.length && off < bufSize) {
      const name = entries[idx];
      let ino, dtype;
      if (name === ".") {
        ino = e.node.ino;
        dtype = 4;
      } else if (name === "..") {
        ino = (e.node.parent || e.node).ino;
        dtype = 4;
      } else {
        const child = e.node.children.get(name);
        if (!child) { idx++; continue; }
        ino = child.ino;
        dtype = child.isDir ? 4 : child.isSymlink ? 10 : 8;
      }

      const nameBytes = enc.encode(name);
      const reclen = (19 + nameBytes.length + 1 + 7) & ~7;
      if (off + reclen > bufSize) break;

      const dv = new DataView(wasmMem.buffer, bufPhys + off, reclen);
      dv.setBigUint64(0, BigInt(ino), true);
      dv.setBigInt64(8, BigInt(idx + 1), true);
      dv.setUint16(16, reclen, true);
      dv.setUint8(18, dtype);

      const nameTarget = new Uint8Array(wasmMem.buffer, bufPhys + off + 19, nameBytes.length + 1);
      nameTarget.set(nameBytes);
      nameTarget[nameBytes.length] = 0;

      off += reclen;
      idx++;
    }

    return { bytes: off, nextCookie: idx };
  }

  // --- Symlinks ---

  /**
   * readlink(2): the target of the symlink at `path`, up to `count` bytes (VM syscall backend:
   * copies into guest memory at `bufPhys`.)
   */
  readlink(path, wasmMem, bufPhys, count) {
    const L = this.lookup(path, false);
    if (typeof L === "number") return L;
    const node = L.node;
    if (!node) return ENOENT;
    if (!node.isSymlink) return EINVAL;
    const tb = new TextEncoder().encode(node.target);
    const len = Math.min(tb.length, count);
    new Uint8Array(wasmMem.buffer, bufPhys, len).set(tb.subarray(0, len));
    return len;
  }

  // --- Access / mkdir / unlink / rename ---

  /** Whether `path` exists (after following symlinks): 0, or a negative errno. */
  access(path) {
    const L = this.lookup(path, true);
    if (typeof L === "number") return L;
    return L.node ? 0 : ENOENT;
  }

  /** mkdir(2): create the directory `path` with `mode`. */
  mkdir(path, mode) {
    const L = this.lookup(path, false, true);
    if (typeof L === "number") return L;
    if (L.node || !L.name || L.name === "." || L.name === "..") return EEXIST;
    const dir = L.dir;
    const newDir = new FSNode(L.name, dir, 0o040000 | ((mode & 0o7777) || 0o755), this);
    newDir.children = new Map();
    newDir.nlink = 2;
    stampNow(newDir);
    dir.children.set(L.name, newDir);
    this._notify(this._pathOf(newDir), "rename", "mkdir");
    return 0;
  }

  /** unlink(2), or rmdir(2) when `flags` has AT_REMOVEDIR (0x200). */
  unlink(path, flags) {
    const L = this.lookup(path, false, true);
    if (typeof L === "number") return L;
    const { node, dir, name } = L;
    if (L.trailing && !(flags & 0x200)) {
      // unlink("x/"): ENOENT / EISDIR / ENOTDIR by what x itself is.
      return !node ? ENOENT : node.isDir ? EISDIR : ENOTDIR;
    }
    if (flags & 0x200) {
      // rmdir: "." is EINVAL, ".." / the root are busy or non-empty.
      if (name === ".") return EINVAL;
      if (name === "..") return ENOTEMPTY;
      if (!node) return ENOENT;
      if (!node.isDir) return ENOTDIR;
      if (node === this.root) return EBUSY;
      if (node.children.size > 0) return ENOTEMPTY;
    } else {
      if (!node) return ENOENT;
      if (node.isDir) return EISDIR;
      if (node.nlink > 0) node.nlink--;
    }
    const canon = this._childPath(dir, name);
    dir.children.delete(name);
    this._notify(canon, "rename", flags & 0x200 ? "rmdir" : "delete");
    return 0;
  }

  /** rename(2): move `oldpath` to `newpath`, replacing a compatible destination. */
  rename(oldpath, newpath) {
    // Linux order: both parent directories resolve first, then the source
    // must exist; a trailing slash on either side then requires a directory.
    const src = this.lookup(oldpath, false, true);
    if (typeof src === "number") return src;
    const dst = this.lookup(newpath, false, true);
    if (typeof dst === "number") return dst;
    const node = src.node;
    if (!node) return ENOENT;
    if (!src.name || src.name === "." || src.name === "..") return EBUSY;
    if (!dst.name || dst.name === "." || dst.name === "..") return EBUSY;
    if ((src.trailing || dst.trailing) && !node.isDir) return ENOTDIR;

    if (node.isDir) {
      for (let d = dst.dir; ; d = d.parent) {
        if (d === node) return EINVAL;
        if (!d.parent || d.parent === d) break;
      }
    }

    const existing = dst.dir.children.get(dst.name);
    if (existing === node) return 0; // same entry (or a hardlink alias): no-op
    // A target that is an ancestor of the source is ENOTEMPTY (Linux checks
    // this before the file-type rules).
    if (existing && existing.isDir) {
      for (let d = src.dir; ; d = d.parent) {
        if (d === existing) return ENOTEMPTY;
        if (!d.parent || d.parent === d) break;
      }
    }
    if (existing) {
      if (node.isDir) {
        if (!existing.isDir) return ENOTDIR;
        if (existing.children.size > 0) return ENOTEMPTY;
      } else if (existing.isDir) {
        return EISDIR;
      } else if (existing.nlink > 0) {
        existing.nlink--;
      }
    }

    const oldCanon = this._childPath(src.dir, src.name);
    const newCanon = this._childPath(dst.dir, dst.name);
    src.dir.children.delete(src.name);
    node.name = dst.name;
    node.parent = dst.dir;
    dst.dir.children.set(dst.name, node);
    this._notify(oldCanon, "rename", node.isDir ? "move-from-dir" : "move-from");
    this._notify(newCanon, "rename", node.isDir ? "move-to-dir" : "move-to");
    return 0;
  }

  /** The size of the file behind an open host fd (for SEEK_END), or EBADF. */
  lseekSize(hostFd) {
    const e = this.openFiles.get(hostFd);
    if (!e) return EBADF;
    return e.node.size;
  }

  // --- Object-returning variants for Syscall Bus clients (spec §5) ---
  // The wasmMem-writing methods above are the frozen VM contract; bus
  // clients (nodert) marshal through plain objects/Uint8Arrays instead.

  /**
   * Plain stat object, or negative errno. `mtime` / `atime` are seconds,
   * `mtimeNsec` / `atimeNsec` their sub-second parts; an atime never set
   * reads as the mtime.
   */
  statObj(path, followSymlinks = true) {
    const L = this.lookup(path, followSymlinks);
    if (typeof L === "number") return L;
    const node = L.node;
    if (!node) return ENOENT;
    return this._statOf(node);
  }

  /** stat of an open file: its node, even after the path was unlinked or renamed. */
  fstatObj(hostFd) {
    const e = this.openFiles.get(hostFd);
    return e ? this._statOf(e.node) : EBADF;
  }

  _statOf(node) {
    const t = nodeTimes(node);
    return {
      ino: node.ino,
      mode: node.mode,
      nlink: node.nlink,
      size: node.size,
      mtime: node.mtime != null ? node.mtime : t.mtime.sec,
      mtimeNsec: t.mtime.nsec,
      atime: t.atime.sec,
      atimeNsec: t.atime.nsec,
      isDir: node.isDir,
      isFile: node.isFile,
      isSymlink: node.isSymlink,
    };
  }

  /** Read up to len bytes at file position pos into dest[destOff..]. */
  readInto(hostFd, dest, destOff, len, pos) {
    const e = this.openFiles.get(hostFd);
    if (!e) return EBADF;
    if (!e.node.isFile) return EISDIR;
    if ((e.flags & 3) === O_WRONLY) return EBADF;
    const data = e.node.data || new Uint8Array(0);
    if (pos >= data.length) return 0; // EOF
    const avail = Math.min(len, data.length - pos);
    dest.set(data.subarray(pos, pos + avail), destOff);
    return avail;
  }

  /** Write src bytes at file position pos; grows the file as needed. */
  writeFrom(hostFd, src, pos) {
    const e = this.openFiles.get(hostFd);
    if (!e) return EBADF;
    if ((e.flags & 3) === O_RDONLY) return EBADF; // not open for writing (checked first, as on Linux)
    if (!e.node.isFile) return EISDIR;
    // O_APPEND: every write lands at end of file, whatever the position
    // (Linux applies it to pwrite too).
    if (e.flags & O_APPEND) pos = e.node.size;
    if (!(pos >= 0)) return EINVAL;
    const end = pos + src.length;
    if (end > MAX_FILE_SIZE) return EFBIG;
    ensureCapacity(e.node, end);
    e.node._buf.set(src, pos);
    e.node.size = Math.max(e.node.size, end);
    stampNow(e.node);
    this._notify(this._pathOf(e.node), "change", "modify");
    return src.length;
  }

  /** Directory entry names (no "."/".."), or negative errno. */
  readdirNames(path) {
    const L = this.lookup(path, true);
    if (typeof L === "number") return L;
    if (!L.node) return ENOENT;
    if (!L.node.isDir) return ENOTDIR;
    return [...L.node.children.keys()];
  }

  // --- Hardlinks / metadata ops (Kernel extraction, spec §6.1) ---

  /** link(2): a new directory entry `newPath` for the node at `oldPath`. */
  link(oldPath, newPath) {
    // Linux order: the old path must resolve, then the new one's directory,
    // then the new name must be free — and only then is a directory EPERM.
    const src = this.lookup(oldPath, false);
    if (typeof src === "number") return src;
    const node = src.node;
    if (!node) return ENOENT;
    const dst = this.lookup(newPath, false, true);
    if (typeof dst === "number") return dst;
    if (dst.node || !dst.name || dst.name === "." || dst.name === "..") return EEXIST;
    if (dst.trailing) return ENOENT;
    if (node.isDir) return EPERM; // hardlinks to directories are not allowed
    dst.dir.children.set(dst.name, node);
    node.nlink++;
    this._notify(this._childPath(dst.dir, dst.name), "rename", "create");
    return 0;
  }

  /**
   * symlink(2): create `path` → `target`. The parent must exist and be a
   * directory; an existing name (even a dangling link) is EEXIST. Returns 0 or
   * a negative errno. (createSymlink is the image-seeding helper: it creates
   * parents and replaces entries.)
   */
  symlink(path, target) {
    const L = this.lookup(path, false, true);
    if (typeof L === "number") return L;
    if (L.node || !L.name || L.name === "." || L.name === "..") return EEXIST;
    if (L.trailing) return ENOENT;
    const dir = L.dir;
    const node = new FSNode(L.name, dir, 0o120777, this);
    node.target = target;
    node.size = new TextEncoder().encode(target).length;
    stampNow(node);
    dir.children.set(L.name, node);
    this._notify(this._childPath(dir, L.name), "rename", "create");
    return 0;
  }

  /** Canonical path of `path` after following symlinks, or ENOENT. */
  realpath(path) {
    const L = this.lookup(path, true);
    if (typeof L === "number") return L;
    if (!L.node) return ENOENT;
    // The path the walk took: a hardlinked file is known by the name it was
    // reached through (its node only remembers its first one).
    if (L.node.isDir || !L.name || L.name === "." || L.name === "..") return this._pathOf(L.node);
    return this._childPath(L.dir, L.name);
  }

  /** chmod(2): set the permission bits of `path`. */
  chmod(path, mode) {
    let L = this.lookup(path, true);
    if (typeof L === "number") return L;
    { const w = this._writable(L); if (typeof w === "number") return w; if (w) L = { ...L, node: w }; }
    if (!L.node) return ENOENT;
    L.node.mode = (L.node.mode & ~0o7777) | (mode & 0o7777);
    this._notify(path, "change", "attrib");
    return 0;
  }

  /** Set mtime (seconds since epoch); an atime never set keeps reading as it. */
  utimes(path, mtimeSec) {
    let L = this.lookup(path, true);
    if (typeof L === "number") return L;
    { const w = this._writable(L); if (typeof w === "number") return w; if (w) L = { ...L, node: w }; }
    if (!L.node) return ENOENT;
    L.node.mtime = mtimeSec;
    this._notify(path, "change", "attrib");
    return 0;
  }

  /**
   * utimensat(2): set the access and/or modification time of `path` — of a
   * final symlink itself when !follow. Each time is null (UTIME_OMIT: left
   * as is), seconds (a number), or { sec, nsec }. An atime that was never set
   * reads as the mtime, so changing only the mtime first pins the atime at
   * its current value. Returns 0 or a negative errno.
   */
  utimens(path, atime, mtime, follow = true) {
    let L = this.lookup(path, follow);
    if (typeof L === "number") return L;
    { const w = this._writable(L); if (typeof w === "number") return w; if (w) L = { ...L, node: w }; }
    const node = L.node;
    if (!node) return ENOENT;
    if (atime == null && mtime == null) return 0;
    if (atime == null && node.atime == null) {
      const cur = nodeTimes(node).atime;
      node.atime = cur.sec;
      node.atimeNsec = cur.nsec;
    }
    if (atime != null) {
      const t = timeParts(atime);
      node.atime = t.sec;
      node.atimeNsec = t.nsec;
    }
    if (typeof mtime === "number") node.mtime = mtime; // as utimes() stores it
    else if (mtime != null) {
      node.mtime = mtime.sec;
      node.mtimeNsec = mtime.nsec ?? 0;
    }
    this._notify(path, "change", "attrib");
    return 0;
  }

  _truncateNode(node, length) {
    if (!node.isFile) return EISDIR;
    if (!(length >= 0)) return EINVAL;
    if (length > MAX_FILE_SIZE) return EFBIG;
    if (length < node.size) {
      // Shrink in place, re-zeroing the cut tail (keeps the zero-past-size
      // invariant the geometric backing store relies on).
      if (node._buf) node._buf.fill(0, length, node.size);
    } else if (length > node.size) {
      ensureCapacity(node, length);
    }
    node.size = length;
    stampNow(node);
    this._notify(this._pathOf(node), "change", "modify");
    return 0;
  }

  /** truncate(2): set the length of the file at `path`, zero-filling growth. */
  truncate(path, length) {
    let L = this.lookup(path, true);
    if (typeof L === "number") return L;
    { const w = this._writable(L); if (typeof w === "number") return w; if (w) L = { ...L, node: w }; }
    if (!L.node) return ENOENT;
    return this._truncateNode(L.node, length);
  }

  /** ftruncate(2): set the length of an open file, zero-filling growth. */
  ftruncate(hostFd, length) {
    const e = this.openFiles.get(hostFd);
    if (!e) return EBADF;
    return this._truncateNode(e.node, length);
  }

  // --- Snapshot serialization ---

  /**
   * The whole tree as plain entries (paths, modes, contents, times), for snapshots.
   * `MemFS.deserialize` reads it back.
   */
  serialize() {
    return this._serializeFrom(this.root);
  }

  /**
   * `serialize()` of the directory at `path` and everything under it (that
   * directory as the root entry), or null when `path` isn't a directory.
   * `graftSubtree` reads it back.
   */
  serializeSubtree(path) {
    const node = this.resolve(path, true);
    return node && node.isDir ? this._serializeFrom(node) : null;
  }

  /**
   * Replace the directory at `path` (created if missing, with its parents) by
   * a subtree from `serializeSubtree()`: its entries, modes and times. The
   * grafted inodes get fresh numbers in this MemFS. Returns 0, or ENOTDIR when
   * `path` exists and isn't a directory.
   */
  graftSubtree(path, entries) {
    let target = this.resolve(path, true);
    if (!target) { this.createDir(path); target = this.resolve(path, true); }
    if (!target.isDir) return ENOTDIR;
    const sub = MemFS.deserialize(entries);
    const seen = new Set();
    const renumber = (node) => {
      if (seen.has(node)) return;
      seen.add(node);
      node.ino = this._nextIno++;
      if (node.children) for (const c of node.children.values()) renumber(c);
    };
    for (const c of sub.root.children.values()) {
      renumber(c);
      if (c.parent === sub.root) c.parent = target;
    }
    target.children = sub.root.children;
    target.mode = sub.root.mode;
    target.nlink = sub.root.nlink;
    target.mtime = sub.root.mtime;
    target.mtimeNsec = sub.root.mtimeNsec;
    target.atime = sub.root.atime;
    target.atimeNsec = sub.root.atimeNsec;
    this._notify(this._pathOf(target), "rename", "create");
    return 0;
  }

  _serializeFrom(top) {
    const nodes = [];
    const seen = new Set();
    // One entry per directory entry, keyed by the directory-map name — a
    // hardlinked node emits an entry per alias (same id, possibly different
    // name/parent); only the first carries the data payload.
    const walk = (node, name, parentIno) => {
      const first = !seen.has(node.ino);
      seen.add(node.ino);
      const entry = {
        id: node.ino,
        parentId: parentIno,
        name,
        mode: node.mode,
        nlink: node.nlink,
        size: node.size,
      };
      if (node.mtime != null) entry.mtime = node.mtime;
      if (node.mtimeNsec) entry.mtimeNsec = node.mtimeNsec;
      if (node.atime != null) {
        entry.atime = node.atime;
        if (node.atimeNsec) entry.atimeNsec = node.atimeNsec;
      }
      if (first && node.data) entry.data = node.data.slice();
      if (node.cow) entry.cow = true;
      if (node.target !== null) entry.target = node.target;
      nodes.push(entry);
      if (first && node.children) {
        for (const [childName, child] of node.children) {
          walk(child, childName, node.ino);
        }
      }
    };
    walk(top, top === this.root ? this.root.name : "", 0);
    return nodes;
  }

  /** A MemFS rebuilt from `serialize()` output. */
  static deserialize(data) {
    const fs = new MemFS();
    // Pass 1: create all nodes by ino. A hardlinked node appears once per
    // directory entry with the same id — the first entry wins, later ones
    // only add extra parent links in pass 2.
    const byId = new Map();
    let maxIno = 0;
    for (const entry of data) {
      if (byId.has(entry.id)) continue;
      const node = new FSNode(entry.name, null, entry.mode, fs);
      node.ino = entry.id;
      node.nlink = entry.nlink;
      node.size = entry.size;
      if (entry.mtime !== undefined) node.mtime = entry.mtime;
      if (entry.mtimeNsec) node.mtimeNsec = entry.mtimeNsec; // after mtime: assigning it clears this
      if (entry.atime !== undefined) {
        node.atime = entry.atime;
        node.atimeNsec = entry.atimeNsec ?? 0;
      }
      if (entry.data) node.data = new Uint8Array(entry.data);
      if (entry.target !== undefined) node.target = entry.target;
      if (entry.cow) node.cow = true;
      if (node.isDir) node.children = new Map();
      byId.set(entry.id, node);
      if (entry.id > maxIno) maxIno = entry.id;
    }
    // Pass 2: wire parent/child relationships. Use entry.name as the
    // directory key — a hardlink alias may carry a different basename
    // than node.name.
    for (const entry of data) {
      const node = byId.get(entry.id);
      const parent = entry.parentId ? byId.get(entry.parentId) : node;
      if (!node.parent || node.parent === node) node.parent = parent;
      if (parent && parent !== node && parent.children) {
        parent.children.set(entry.name, node);
      }
    }
    // Set root (first entry is always root)
    fs.root = byId.get(data[0].id);
    fs.root.parent = fs.root;
    // Advance this instance's ino counter past all serialized nodes
    fs._nextIno = maxIno + 1;
    return fs;
  }

  // --- Tar.gz extraction ---

  /** Extract a gzip-compressed (or plain) tar archive into the tree. */
  async loadTarGz(compressedBuffer) {
    const ds = new DecompressionStream("gzip");
    const writer = ds.writable.getWriter();
    const reader = ds.readable.getReader();

    const chunks = [];
    const readAll = (async () => {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }
    })();

    // On a corrupt archive the write side rejects too: chain + observe it (a
    // floating write()/close() promise is an unhandled rejection, which kills
    // a Node host); the read side's error is what the caller sees.
    const writing = writer.write(compressedBuffer).then(() => writer.close());
    writing.catch(() => {});
    await readAll;
    await writing;

    const totalLen = chunks.reduce((a, c) => a + c.length, 0);
    const tar = new Uint8Array(totalLen);
    let pos = 0;
    for (const chunk of chunks) {
      tar.set(chunk, pos);
      pos += chunk.length;
    }

    this._parseTar(tar);
  }

  /**
   * Extract a tar archive (ustar, GNU, pax) into the tree: regular files, directories,
   * symlinks and hardlinks, with their permission bits and mtimes; pax and GNU long names.
   * Device and FIFO entries are skipped. Entry paths are normalized under the root.
   */
  loadTar(tarBuffer) {
    this._parseTar(tarBuffer instanceof Uint8Array ? tarBuffer : new Uint8Array(tarBuffer));
  }

  _parseTar(tar) {
    let offset = 0;
    const decoder = new TextDecoder();
    const field = (h, a, b) => decoder.decode(h.subarray(a, b)).replace(/\0.*/s, "");
    // A numeric field: octal text, or GNU base-256 (high bit set) for big values.
    const number = (h, a, b, what) => {
      if (h[a] & 0x80) {
        let v = 0;
        for (let k = a + 1; k < b; k++) v = v * 256 + h[k];
        return v;
      }
      const t = field(h, a, b).trim();
      // A size that isn't plain octal (negative, garbage) is a corrupt header —
      // and a negative one would walk `offset` backwards into an endless loop.
      if (!/^[0-7]*$/.test(t)) throw new Error(`corrupt tar: bad ${what} field ${JSON.stringify(t)} at offset ${offset}`);
      return t ? parseInt(t, 8) : 0;
    };
    // pax records: "<len> <key>=<value>\n".
    const paxRecords = (bytes) => {
      const out = {};
      const text = decoder.decode(bytes);
      let k = 0;
      while (k < text.length) {
        const sp = text.indexOf(" ", k);
        const len = parseInt(text.slice(k, sp), 10);
        if (!(len > 0) || sp < 0) break;
        const rec = text.slice(sp + 1, k + len - 1);
        const eq = rec.indexOf("=");
        if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
        k += len;
      }
      return out;
    };
    // The archive's paths, made absolute and lexically normal ("." dropped,
    // ".." clamped at the root), so an entry can't land outside the tree or
    // create a directory literally named "..".
    const normalize = (name) => {
      const parts = [];
      for (const seg of name.split("/")) {
        if (!seg || seg === ".") continue;
        if (seg === "..") parts.pop(); else parts.push(seg);
      }
      return "/" + parts.join("/");
    };
    let globalPax = {};
    let pax = {};
    let gnuLongName = "";
    let gnuLongLink = "";

    while (offset + 512 <= tar.length) {
      const header = tar.subarray(offset, offset + 512);
      if (header.every(b => b === 0)) break;

      const typeFlag = String.fromCharCode(header[156]);
      let size = number(header, 124, 136, "size");
      offset += 512;
      const body = () => tar.subarray(offset, offset + size);
      const skip = () => { offset += Math.ceil(size / 512) * 512; };

      // Metadata entries for the next entry (or all of them, for 'g').
      if (typeFlag === "L") { gnuLongName = decoder.decode(body()).replace(/\0.*/s, ""); skip(); continue; }
      if (typeFlag === "K") { gnuLongLink = decoder.decode(body()).replace(/\0.*/s, ""); skip(); continue; }
      if (typeFlag === "x") { pax = paxRecords(body()); skip(); continue; }
      if (typeFlag === "g") { globalPax = { ...globalPax, ...paxRecords(body()) }; skip(); continue; }

      const meta = { ...globalPax, ...pax };
      const prefix = field(header, 345, 500);
      const nameRaw = field(header, 0, 100);
      const name = meta.path ?? (gnuLongName || (prefix ? prefix + "/" + nameRaw : nameRaw));
      const linkName = meta.linkpath ?? (gnuLongLink || field(header, 157, 257));
      if (meta.size !== undefined && /^\d+$/.test(meta.size)) size = parseInt(meta.size, 10);
      pax = {};
      gnuLongName = "";
      gnuLongLink = "";

      const path = normalize(name);
      const perm = number(header, 100, 108, "mode") & 0o7777;
      let mtime = number(header, 136, 148, "mtime");
      let mtimeNsec = 0;
      if (meta.mtime !== undefined && /^\d+(\.\d+)?$/.test(meta.mtime)) {
        const [secs, frac = ""] = meta.mtime.split(".");
        mtime = parseInt(secs, 10);
        mtimeNsec = parseInt((frac + "000000000").slice(0, 9), 10);
      }
      const stamp = (node) => { if (node) { node.mtime = mtime; node.mtimeNsec = mtimeNsec; } };

      if (path === "/") { skip(); continue; }

      switch (typeFlag) {
        case "5": {
          this.createDir(path);
          const node = this.resolve(path, false);
          if (node && node.isDir) { node.mode = 0o040000 | perm; stamp(node); }
          break;
        }
        case "2":
          this.createSymlink(path, linkName);
          stamp(this.resolve(path, false));
          break;
        case "1": {
          // A hard link to an earlier entry: one inode, two names.
          const target = normalize(linkName);
          const slash = path.lastIndexOf("/");
          if (slash > 0) this.createDir(path.slice(0, slash));
          if (this.resolve(path, false)) this.unlink(path, 0);
          this.link(target, path);
          break;
        }
        case "3": case "4": case "6":
          // Character / block devices and FIFOs: MemFS has no such nodes.
          break;
        case "0": case "\0": case "7":
        default: {
          const node = this.createFile(path, body(), perm);
          stamp(node);
          break;
        }
      }

      skip();
    }
  }


  // --- Seed helpers ---

  /**
   * Create (or replace) a regular file at `path` with `content` (a string or bytes) and `mode`,
   * creating missing parent directories.
   */
  createFile(path, content, mode) {
    const parts = path.split("/").filter(Boolean);
    const name = parts.pop();
    let dir = this.root;
    for (const p of parts) {
      if (!dir.children.has(p)) {
        const d = new FSNode(p, dir, 0o040755, this);
        d.children = new Map();
        d.nlink = 2;
        dir.children.set(p, d);
        dir = d;
      } else {
        dir = dir.children.get(p);
      }
    }
    const enc = new TextEncoder();
    const data = typeof content === "string" ? enc.encode(content) : content;
    // Honor an explicit permission mode when given (e.g. the catalog installer
    // passes 0o755 for executables); default to a regular 0o644 file otherwise.
    const perm = typeof mode === "number" ? mode & 0o7777 : 0o644;
    const node = new FSNode(name, dir, 0o100000 | perm, this);
    node.data = new Uint8Array(data);
    node.size = data.length;
    dir.children.set(name, node);
    this._notify(path, "rename", "create");
    return node;
  }

  /** Create a file with mode 0o755. */
  createExecutable(path, content) {
    const node = this.createFile(path, content || "");
    node.mode = 0o100755;
    return node;
  }

  /** Create the directory `path` and any missing parents (like `mkdir -p`). */
  createDir(path) {
    const parts = path.split("/").filter(Boolean);
    let dir = this.root;
    for (const p of parts) {
      if (!dir.children.has(p)) {
        const d = new FSNode(p, dir, 0o040755, this);
        d.children = new Map();
        d.nlink = 2;
        dir.children.set(p, d);
        dir = d;
      } else {
        dir = dir.children.get(p);
      }
    }
    return dir;
  }

  /** Create a symlink at `path` pointing to `target`, creating missing parent directories. */
  createSymlink(path, target) {
    const parts = path.split("/").filter(Boolean);
    const name = parts.pop();
    let dir = this.root;
    for (const p of parts) {
      if (!dir.children.has(p)) {
        const d = new FSNode(p, dir, 0o040755, this);
        d.children = new Map();
        d.nlink = 2;
        dir.children.set(p, d);
        dir = d;
      } else {
        dir = dir.children.get(p);
      }
    }
    const node = new FSNode(name, dir, 0o120777, this);
    node.target = target;
    node.size = target.length;
    dir.children.set(name, node);
    this._notify(path, "rename", "create");
    return node;
  }
}

export { MemFS, FSNode };
