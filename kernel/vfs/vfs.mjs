// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

// kernel/vfs/vfs.mjs — the Kernel VFS (spec §6): mount table with
// longest-prefix resolution, per-process fd tables, and watch fan-out.
// Guests see one tree; mounts are a Kernel-internal concept.
//
// K2 scope: single backend kind "mem" (MemFS). The kernel fd tables are an
// identity-style wrapper over backend fds so the VM's direct-MemFS path
// stays untouched; bus clients (K4+) go through KernelVfs exclusively.
// opfs/cas backends land in K8.

import { MemFS } from "./memfs.mjs";
import { WatchRegistry } from "./watch.mjs";
import { ERRNO, KernelError } from "../errno.mjs";
import { persistSubtree } from "../persist/opfs.mjs";

/** Symlink hops canonicalize() follows before giving up with ELOOP. */
const MAX_SYMLINK_HOPS = 40;
/** fd-table owner for host-side (trusted embedder) callers that pass no pid. */
const HOST_OWNER = 0;

/**
 * The kernel VFS every tier shares: a mount table over MemFS backends, kernel fds per owner, and
 * the path canonicalization capability checks use.
 */
class KernelVfs {
  /**
   * @param {import("../types.d.mts").KernelOptions["mounts"]} [mounts]
   */
  constructor(mounts) {
    /** @type {Array<{ prefix: string, backend: MemFS, kind: string }>} sorted longest-prefix-first */
    this._mounts = [];
    /** Change watchers on VFS paths (inotify-style; `watch.watch(path, cb)`). */
    this.watch = new WatchRegistry();
    // Per-process fd tables: owner pid (HOST_OWNER for host callers) → kernel
    // fd → entry. A process only reaches fds in its own table, so another
    // process's fd number is EBADF to it (spec §7.3). Numbers stay globally
    // unique, which keeps them unambiguous in logs.
    /** @type {Map<number, Map<number, { mount: { prefix: string, backend: MemFS }, backendFd: number }>>} */
    this._fdTables = new Map();
    this._nextFd = 1000;

    // Default: one in-memory root. Named mounts (opfs/cas) are K8.
    this._lastDev = 1;
    this._addMount("/", new MemFS(), "mem");
    if (mounts) {
      for (const [prefix, spec] of Object.entries(mounts)) {
        if (prefix === "/") continue; // the root mem mount is implicit
        if (spec.backend !== "mem") {
          // Persistence is a subtree of the shared root, not a mount: every tier sees it.
          throw new KernelError(ERRNO.ENOSYS, undefined, `backend ${spec.backend}: only "mem" mounts exist; for a persistent directory use await kernel.vfs.persist(path)`);
        }
        this._addMount(prefix, new MemFS(), spec.backend);
      }
    }
    this._makeMountpoints();
  }

  /**
   * Each mount's directory in the mount above it, as on Linux, so it shows in
   * a listing of its parent (and ".." at a mount's root has a path to walk).
   */
  _makeMountpoints() {
    for (const m of [...this._mounts].reverse()) { // shortest prefix first
      if (m.prefix === "/") continue;
      const parent = this._mounts.find((o) => o !== m && (o.prefix === "/" || m.prefix.startsWith(o.prefix + "/")));
      const rel = parent.prefix === "/" ? m.prefix : m.prefix.slice(parent.prefix.length);
      if (!parent.backend.resolve(rel)) parent.backend.createDir(rel);
    }
  }

  _addMount(prefix, backend, kind) {
    backend.dev = prefix === "/" ? 1 : ++this._lastDev;
    backend.onMutate = (path, eventKind, detail) => this._mutated(prefix === "/" ? path : prefix + path, eventKind, detail);
    this._mounts.push({ prefix, backend, kind });
    // Longest prefix first so resolveMount finds the most specific mount.
    this._mounts.sort((a, b) => b.prefix.length - a.prefix.length);
  }

  _mutated(path, kind, detail) {
    this.watch.emit(path, kind);
    if (this._taps) for (const t of this._taps) t(path, kind, detail);
  }

  /**
   * Call `fn(path, kind, detail)` after every change anywhere in the VFS
   * (unlike `watch`, which reports one directory level), synchronously.
   * `detail` says what happened (MemFS._notify). Returns an untap function.
   * @internal
   */
  tap(fn) {
    (this._taps ??= new Set()).add(fn);
    return () => this._taps.delete(fn);
  }

  /**
   * Keep the directory `path` and everything under it in persistent storage:
   * the Origin Private File System by default, or `opts.root` (any
   * FileSystemDirectoryHandle). The saved copy, if any, is loaded into the VFS
   * now, and changes are written back after `opts.debounceMs` (250) of quiet.
   * It stays an ordinary part of the tree, so every tier sees it.
   * docs/persistence.md.
   * @param {string} path
   * @param {{ root?: any, key?: string, debounceMs?: number }} [opts]
   *   `key` names the storage directory (default "nano" + path)
   * @returns {Promise<{ path: string, key: string, loaded: boolean, generation: number,
   *   flush(): Promise<void>, close(): Promise<void> }>}
   */
  persist(path, opts = {}) {
    return persistSubtree(this, KernelVfs.normalize(path), opts);
  }

  /** The root mem backend — the VM's direct MemFS (frozen contract). */
  get rootMem() {
    return this._mounts.find((m) => m.prefix === "/").backend;
  }

  /**
   * Swap the root mem backend (snapshot restore path): rewires the watch
   * hook and invalidates kernel fds that pointed into the old backend.
   * @param {MemFS} memfs
   */
  replaceRootMem(memfs) {
    const mount = this._mounts.find((m) => m.prefix === "/");
    const old = mount.backend;
    mount.backend = memfs;
    memfs.dev = 1;
    memfs.onMutate = (path, kind, detail) => this._mutated(path, kind, detail);
    this._makeMountpoints();
    if (old) old.onMutate = null;
    this._mutated("/", "rename"); // a new tree: everything may have changed
    for (const table of this._fdTables.values()) {
      for (const [fd, e] of table) {
        if (e.mount.prefix === "/") table.delete(fd);
      }
    }
  }

  /**
   * Lexically normalize an absolute path: collapse "//", drop ".", and apply
   * ".." (never above "/"). Mount matching must see the normalized form — a raw
   * "/mnt/../etc/x" would otherwise prefix-match the /mnt mount and be resolved
   * INSIDE it (rel "/../etc/x" → that backend's /etc/x), escaping the tree the
   * caller asked for.
   */
  static normalize(path) {
    const out = [];
    for (const seg of String(path).split("/")) {
      if (!seg || seg === ".") continue;
      if (seg === "..") out.pop();
      else out.push(seg);
    }
    return "/" + out.join("/");
  }

  /**
   * The mount that owns `path` and the path relative to it.
   * @returns {{ prefix: string, backend: MemFS, kind: string, rel: string }}
   */
  resolveMount(path) {
    const raw = String(path);
    const abs = raw.startsWith("/") ? raw : "/" + raw;
    const norm = KernelVfs.normalize(raw);
    // The MOUNT is chosen from the normalized path (so "/mnt/../etc/x" can't
    // land inside /mnt). Within it the backend gets the caller's path as is:
    // it resolves "..", symlinks and a trailing slash the way Linux path walk
    // does (MemFS.lookup) — and canonicalize() walks the same raw path, so a
    // scope check and the op it guards always agree. A path that reaches a
    // mount only lexically (through "..") is resolved from its normalized form.
    // Match on whole path segments only ("/mnt" owns "/mnt" and "/mnt/…", not "/mntx").
    // Likewise a raw path that literally passes through a deeper mount and
    // leaves it again through ".." ("/mnt/d/../../tmp/x" with /mnt mounted):
    // this backend can't walk the other mount's part, so it gets the normalized form.
    const lit = (p) => p === "/" || abs === p || abs.startsWith(p + "/");
    for (const m of this._mounts) {
      if (m.prefix !== "/" && norm !== m.prefix && !norm.startsWith(m.prefix + "/")) continue;
      const viaDeeper = this._mounts.some((o) => o.prefix.length > m.prefix.length && lit(o.prefix));
      const from = lit(m.prefix) && !viaDeeper ? abs : norm;
      const rel = (m.prefix === "/" ? from : from.slice(m.prefix.length)) || "/";
      return { ...m, rel };
    }
    return { ...this._mounts[this._mounts.length - 1], rel: norm };
  }

  /** The mount table: `{ prefix, kind }` per mount. */
  mounts() {
    return this._mounts.map((m) => ({ prefix: m.prefix, kind: m.kind }));
  }

  /**
   * The kernel path an op on `path` actually touches, for capability scope
   * checks (P4). The path is normalized lexically exactly as resolveMount()
   * does, then every symlink is resolved the way the owning backend resolves
   * it: absolute targets are rooted at the backend, relative ones resolve
   * against the link's directory. The existing prefix is resolved physically.
   * A missing tail is appended lexically, since an op can at most create that
   * leaf.
   * @param {string} path
   * @param {boolean} [followLast] false = the op acts on the final entry itself
   *   (lstat/readlink/unlink/rename/link/symlink/mkdir), so a symlink there is
   *   not followed and only its parent directory is resolved.
   * @returns {string | null} null = not safely resolvable (a hardlinked
   *   relative symlink on the way); scope checks treat it as outside.
   * @throws {KernelError} ELOOP past MAX_SYMLINK_HOPS
   */
  canonicalize(path, followLast = true) {
    const m = this.resolveMount(path);
    return kernelPath(m, physicalPath(m.backend, m.rel, followLast, { hops: MAX_SYMLINK_HOPS }));
  }

  /**
   * The kernel path a symlink at `linkPath` with `target` would resolve to,
   * used to scope-check fs.symlink targets. A relative target resolves against
   * the link's directory and an absolute one against the link's mount root,
   * as the backend does when the link is later followed.
   * @returns {string | null} as canonicalize()
   */
  canonicalizeLinkTarget(linkPath, target) {
    const m = this.resolveMount(linkPath);
    const budget = { hops: MAX_SYMLINK_HOPS };
    const link = physicalPath(m.backend, m.rel, false, budget);
    if (link === null) return null;
    const t = String(target);
    const abs = t.startsWith("/") ? t : parentPath(link) + "/" + t;
    return kernelPath(m, physicalPath(m.backend, abs, true, budget));
  }

  // --- fd-based surface (bus clients) ---

  // `owner` is the calling process's pid (the bus hub passes it). Host-side
  // callers omit it and use their own HOST_OWNER table.

  /**
   * Open `path` with Linux `flags` and create `mode` on behalf of `owner` (a pid; the host by
   * default). Returns a kernel fd; throws a KernelError.
   * @returns {number} kernel fd, or throws KernelError
   */
  open(path, flags, mode, owner = HOST_OWNER) {
    const m = this.resolveMount(path);
    const backendFd = m.backend.open(m.rel, flags, mode);
    if (backendFd < 0) throw KernelError.fromNegative(backendFd, path);
    const fd = this._nextFd++;
    let table = this._fdTables.get(owner);
    if (!table) this._fdTables.set(owner, (table = new Map()));
    table.set(fd, { mount: m, backendFd });
    return fd;
  }

  /** Close a kernel fd `owner` holds. */
  close(fd, owner = HOST_OWNER) {
    const e = this._takeFd(fd, owner);
    const r = e.mount.backend.close(e.backendFd);
    if (r < 0) throw KernelError.fromNegative(r);
  }

  /** Read into dest at destOff; returns bytes read (0 = EOF). */
  read(fd, dest, destOff, len, pos, owner = HOST_OWNER) {
    const e = this._getFd(fd, owner);
    const r = e.mount.backend.readInto(e.backendFd, dest, destOff, len, pos);
    if (r < 0) throw KernelError.fromNegative(r);
    return r;
  }

  /** Write src at pos; returns bytes written. */
  write(fd, src, pos, owner = HOST_OWNER) {
    const e = this._getFd(fd, owner);
    const r = e.mount.backend.writeFrom(e.backendFd, src, pos);
    if (r < 0) throw KernelError.fromNegative(r);
    return r;
  }

  /** Close every fd a process still holds (exit / channel teardown). */
  closeAllFor(owner) {
    const table = this._fdTables.get(owner);
    if (!table) return;
    this._fdTables.delete(owner);
    for (const e of table.values()) e.mount.backend.close(e.backendFd);
  }

  _getFd(fd, owner = HOST_OWNER) {
    const e = this._fdTables.get(owner)?.get(fd);
    if (!e) throw new KernelError(ERRNO.EBADF);
    return e;
  }

  _takeFd(fd, owner = HOST_OWNER) {
    const e = this._getFd(fd, owner);
    const table = this._fdTables.get(owner);
    table.delete(fd);
    if (table.size === 0) this._fdTables.delete(owner);
    return e;
  }

  // --- path-based surface (bus clients); throws KernelError on failure ---

  /**
   * A stat object for `path` (following a final symlink unless `followSymlinks` is false); throws a
   * KernelError.
   */
  stat(path, followSymlinks = true) {
    const m = this.resolveMount(path);
    const r = m.backend.statObj(m.rel, followSymlinks);
    if (typeof r === "number") throw KernelError.fromNegative(r, path);
    return r;
  }

  /** stat of a kernel fd (the open file, even after its path is unlinked). */
  fstat(fd, owner = HOST_OWNER) {
    const e = this._getFd(fd, owner);
    if (typeof e.mount.backend.fstatObj !== "function") throw new KernelError(ERRNO.ENOSYS);
    const r = e.mount.backend.fstatObj(e.backendFd);
    if (typeof r === "number") throw KernelError.fromNegative(r);
    return r;
  }

  /**
   * Copy the regular file `from` to `to`, creating or truncating it, with
   * `from`'s permission bits. flags & 1 (COPYFILE_EXCL): fail with EEXIST if
   * `to` exists. Works across mounts.
   */
  copyFile(from, to, flags = 0) {
    const st = this.stat(from, true);
    if (st.isDir) throw new KernelError(ERRNO.EISDIR, undefined, from);
    const src = this.open(from, 0 /* O_RDONLY */, 0);
    try {
      const data = new Uint8Array(st.size);
      let off = 0;
      while (off < data.length) {
        const n = this.read(src, data, off, data.length - off, off);
        if (n <= 0) break;
        off += n;
      }
      const dst = this.open(to, 0x1 | 0x40 | 0x200 | ((flags & 1) ? 0x80 : 0), st.mode & 0o7777);
      try { if (off) this.write(dst, data.subarray(0, off), 0); } finally { this.close(dst); }
    } finally {
      this.close(src);
    }
  }

  /** The entry names of the directory `path` (no "." or ".."). */
  readdir(path) {
    const m = this.resolveMount(path);
    const r = m.backend.readdirNames(m.rel);
    if (typeof r === "number") throw KernelError.fromNegative(r, path);
    return r;
  }

  /**
   * Directory entries with their types in ONE call (no per-entry stat round
   * trip): [{ name, type: "d"|"f"|"l", ino }]. Used by the WASI fd_readdir.
   */
  readdirEntries(path) {
    const m = this.resolveMount(path);
    const node = m.backend.resolve(m.rel, true);
    if (!node) throw new KernelError(ERRNO.ENOENT, undefined, path);
    if (!node.isDir) throw new KernelError(ERRNO.ENOTDIR, undefined, path);
    const out = [];
    for (const [name, c] of node.children) {
      // A symlink to a directory reports as a symlink (d_type DT_LNK), like Linux.
      out.push({ name, type: c.isDir ? "d" : c.isSymlink ? "l" : "f", ino: c.ino });
    }
    return out;
  }

  /** The canonical path of `path`, with every symlink resolved. */
  realpath(path) {
    const m = this.resolveMount(path);
    const r = m.backend.realpath(m.rel);
    if (typeof r === "number") throw KernelError.fromNegative(r, path);
    return m.prefix === "/" ? r : m.prefix + (r === "/" ? "" : r);
  }

  /** The target of the symlink at `path`. */
  readlinkString(path) {
    const m = this.resolveMount(path);
    const L = typeof m.backend.lookup === "function" ? m.backend.lookup(m.rel, false) : { node: m.backend.resolve(m.rel, false) };
    if (typeof L === "number") throw KernelError.fromNegative(L, path);
    if (!L.node) throw new KernelError(ERRNO.ENOENT, undefined, path);
    if (!L.node.isSymlink) throw new KernelError(ERRNO.EINVAL, undefined, path);
    return L.node.target;
  }

  /** mkdir(2) of `path` with `mode`; throws a KernelError. */
  mkdir(path, mode) { this._num(path, (b, rel) => b.mkdir(rel, mode)); }
  /** unlink(2), or rmdir(2) with AT_REMOVEDIR (0x200) in `flags`. */
  unlink(path, flags = 0) { this._num(path, (b, rel) => b.unlink(rel, flags)); }
  /** link(2): a new name `newPath` for `oldPath`, within one mount (else EXDEV). */
  link(oldPath, newPath) {
    // Cross-mount hardlinks are EXDEV, as on Linux.
    const a = this.resolveMount(oldPath);
    const b = this.resolveMount(newPath);
    if (a.prefix !== b.prefix) throw new KernelError(ERRNO.EXDEV);
    this._num(oldPath, (backend) => backend.link(a.rel, b.rel));
  }
  /** rename(2), within one mount (else EXDEV). */
  rename(oldPath, newPath) {
    const a = this.resolveMount(oldPath);
    const b = this.resolveMount(newPath);
    if (a.prefix !== b.prefix) throw new KernelError(ERRNO.EXDEV);
    this._num(oldPath, (backend) => backend.rename(a.rel, b.rel));
  }
  /** symlink(2): create `path` pointing to `target`. */
  symlink(target, path) {
    // POSIX semantics (EEXIST, ENOENT/ENOTDIR parent) where the backend has
    // them; createSymlink would clobber and invent parent directories.
    this._num(path, (b, rel) => (typeof b.symlink === "function" ? b.symlink(rel, target) : (b.createSymlink(rel, target), 0)));
  }
  /** chmod(2): set the permission bits of `path`. */
  chmod(path, mode) { this._num(path, (b, rel) => b.chmod(rel, mode)); }
  /** Set the mtime of `path` (seconds since the epoch). */
  utimes(path, mtimeSec) { this._num(path, (b, rel) => b.utimes(rel, mtimeSec)); }
  /**
   * utimensat(2) semantics: `atime` / `mtime` are null (leave unchanged),
   * seconds, or { sec, nsec }; `follow` false acts on a final symlink itself.
   */
  utimens(path, atime, mtime, follow = true) {
    this._num(path, (b, rel) => (typeof b.utimens === "function" ? b.utimens(rel, atime, mtime, follow)
      : mtime == null ? 0 : b.utimes(rel, typeof mtime === "number" ? mtime : mtime.sec)));
  }
  /** truncate(2): set the length of the file at `path`. */
  truncate(path, length) { this._num(path, (b, rel) => b.truncate(rel, length)); }

  _num(path, fn) {
    const m = this.resolveMount(path);
    const r = fn(m.backend, m.rel);
    if (typeof r === "number" && r < 0) throw KernelError.fromNegative(r, path);
  }
}

/**
 * Walk backend-relative `rel` through `backend` the way MemFS.resolve() does:
 * symlinks are substituted, ".." is taken physically from the resolved node
 * and clamped at the backend root. Returns the backend path reached. Once a
 * component is missing, the rest is appended lexically. Returns null when the
 * resolution is ambiguous (see below); callers treat that as out of scope.
 * @param {{ resolve(path: string, follow: boolean): any }} backend
 * @param {{ hops: number }} budget shared symlink-hop budget (loop guard)
 * @returns {string | null}
 */
function physicalPath(backend, rel, followLast, budget) {
  const parts = String(rel).split("/").filter(Boolean);
  let cur = "/"; // canonical: contains no symlink components
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    if (seg === ".") continue;
    if (seg === "..") {
      cur = parentPath(cur);
      continue;
    }
    const next = cur === "/" ? "/" + seg : cur + "/" + seg;
    const node = backend.resolve(next, false);
    if (!node) return KernelVfs.normalize(next + "/" + parts.slice(i + 1).join("/"));
    if (node.isSymlink && (followLast || i < parts.length - 1)) {
      if (--budget.hops < 0) throw new KernelError(ERRNO.ELOOP, undefined, String(rel));
      let target = node.target;
      if (!target.startsWith("/")) {
        // MemFS resolves a relative target against the link node's OWN parent.
        // A hardlinked link reached through another directory would resolve
        // somewhere other than `cur`, so fail closed rather than guess.
        if (node.parent && node.parent !== backend.resolve(cur, false)) return null;
        target = cur + "/" + target;
      }
      cur = physicalPath(backend, target, true, budget);
      if (cur === null) return null;
      continue;
    }
    cur = next;
  }
  return cur;
}

function parentPath(p) {
  const i = p.lastIndexOf("/");
  return i <= 0 ? "/" : p.slice(0, i);
}

/** Map a backend path back into the kernel tree under mount `m` (null stays null). */
function kernelPath(m, rel) {
  if (rel === null) return null;
  return m.prefix === "/" ? rel : m.prefix + (rel === "/" ? "" : rel);
}

export { KernelVfs };
