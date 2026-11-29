// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

// nodert/src/wasm/wasi-shim.mjs — a wasi_snapshot_preview1 shim (UL-SPEC/
// wasm-tier §4.2) implementing wasip1 syscalls against the Kernel over the
// Syscall Bus sync plane. Capabilities are STRUCTURAL via preopens (§5, P1/P2):
// the module receives preopened directory fds mapped from caps.fs.scopes and
// CANNOT express a path outside them — enforcement is by construction, not a
// checked ambient root. (The Kernel additionally checks caps.fs.scopes on every
// fs.* op at dispatch, P4.)
//
// Every wasi_snapshot_preview1 import is provided (sockets/proc_raise answer
// ENOTSUP/ENOSYS), so modules built by Go (GOOS=wasip1), wasi-libc (C/C++) and
// Rust std instantiate without a LinkError.
//
// Paths: each directory fd is its own boundary — an absolute path, or a ".."
// that would climb above the fd's directory, is ENOTCAPABLE. ".." is applied
// lexically here, so the kernel never walks one; a trailing slash is passed
// on (it requires a directory, judged by the kernel's Linux path walk).
//
// Rights (preview1 capabilities) are tracked per fd: an fd opened through
// path_open gets the rights it asked for, masked by the directory fd's
// inheriting rights and by what its file type supports (RIGHTS_FILE /
// RIGHTS_DIR — so asking is never an error, the fd just gets less), and
// fd_fdstat_set_rights can only drop them. Enforced: FD_READ / FD_WRITE on
// fd_(p)read / fd_(p)write (EBADF, as POSIX answers a wrong access mode),
// FD_WRITE or FD_FILESTAT_SET_SIZE on fd_filestat_set_size, and the PATH_*
// right each path op needs on its directory fd (ENOTCAPABLE; O_CREAT needs
// PATH_CREATE_FILE, O_TRUNC PATH_FILESTAT_SET_SIZE). The other fd-level
// rights (seek, tell, readdir, filestat, advise, …) are reported but not
// enforced: those ops are harmless on an fd of the right type.

// WASI errno values (wasi_snapshot_preview1 `errno` enum).
import { ERRNO } from "../../../kernel/errno.mjs";

const WASI_ENOTSOCK = 57, WASI_EFAULT = 21;
const WASI_ESUCCESS = 0, WASI_E2BIG = 1, WASI_EACCES = 2, WASI_EAGAIN = 6, WASI_EBADF = 8, WASI_EBUSY = 10, WASI_EEXIST = 20,
  WASI_EFBIG = 22, WASI_EINVAL = 28, WASI_EIO = 29, WASI_EISDIR = 31, WASI_ELOOP = 32, WASI_EMLINK = 34,
  WASI_ENAMETOOLONG = 37, WASI_ENOENT = 44, WASI_ENOMEM = 48, WASI_ENOSPC = 51, WASI_ENOSYS = 52,
  WASI_ENOTDIR = 54, WASI_ENOTEMPTY = 55, WASI_ENOTSUP = 58, WASI_EPERM = 63, WASI_ERANGE = 68,
  WASI_EROFS = 69, WASI_ESPIPE = 70, WASI_ETIMEDOUT = 73, WASI_EXDEV = 75, WASI_ENOTCAPABLE = 76;
const WASI_FILETYPE_CHARACTER_DEVICE = 2, WASI_FILETYPE_DIRECTORY = 3, WASI_FILETYPE_REGULAR_FILE = 4,
  WASI_FILETYPE_SYMBOLIC_LINK = 7;
const WASI_PREOPENTYPE_DIR = 0;
const OFLAG_CREAT = 1, OFLAG_DIRECTORY = 2, OFLAG_EXCL = 4, OFLAG_TRUNC = 8;
// fdflags: APPEND, DSYNC, NONBLOCK, RSYNC, SYNC. Only APPEND changes behavior
// (MemFS writes are synchronous and nothing here blocks on a regular file);
// the rest are recorded so fd_fdstat_get reports what the fd was opened with.
const FDFLAG_APPEND = 1, FDFLAG_NONBLOCK = 4, FDFLAGS_ALL = 0x1f;
const LOOKUP_SYMLINK_FOLLOW = 1;
const FSTFLAG_ATIM = 1, FSTFLAG_ATIM_NOW = 2, FSTFLAG_MTIM = 4, FSTFLAG_MTIM_NOW = 8;

// wasi_snapshot_preview1 `rights` bits.
const R = (bit) => 1n << BigInt(bit);
const RIGHT = {
  FD_DATASYNC: R(0), FD_READ: R(1), FD_SEEK: R(2), FD_FDSTAT_SET_FLAGS: R(3), FD_SYNC: R(4), FD_TELL: R(5),
  FD_WRITE: R(6), FD_ADVISE: R(7), FD_ALLOCATE: R(8), PATH_CREATE_DIRECTORY: R(9), PATH_CREATE_FILE: R(10),
  PATH_LINK_SOURCE: R(11), PATH_LINK_TARGET: R(12), PATH_OPEN: R(13), FD_READDIR: R(14), PATH_READLINK: R(15),
  PATH_RENAME_SOURCE: R(16), PATH_RENAME_TARGET: R(17), PATH_FILESTAT_GET: R(18), PATH_FILESTAT_SET_SIZE: R(19),
  PATH_FILESTAT_SET_TIMES: R(20), FD_FILESTAT_GET: R(21), FD_FILESTAT_SET_SIZE: R(22), FD_FILESTAT_SET_TIMES: R(23),
  PATH_SYMLINK: R(24), PATH_REMOVE_DIRECTORY: R(25), PATH_UNLINK_FILE: R(26), POLL_FD_READWRITE: R(27),
};
const any = (...bits) => bits.reduce((a, b) => a | b, 0n);
const WASI_RIGHTS_ALL = 0xffffffffffffffffn;
// The rights each kind of fd can hold (wasi-libc's RIGHTS_*_BASE): a directory
// never gets read/write/seek/truncate rights, a regular file no path rights.
const RIGHTS_FILE = any(RIGHT.FD_DATASYNC, RIGHT.FD_READ, RIGHT.FD_SEEK, RIGHT.FD_FDSTAT_SET_FLAGS, RIGHT.FD_SYNC,
  RIGHT.FD_TELL, RIGHT.FD_WRITE, RIGHT.FD_ADVISE, RIGHT.FD_ALLOCATE, RIGHT.FD_FILESTAT_GET,
  RIGHT.FD_FILESTAT_SET_SIZE, RIGHT.FD_FILESTAT_SET_TIMES, RIGHT.POLL_FD_READWRITE);
const RIGHTS_DIR = any(RIGHT.FD_FDSTAT_SET_FLAGS, RIGHT.FD_SYNC, RIGHT.FD_ADVISE, RIGHT.PATH_CREATE_DIRECTORY,
  RIGHT.PATH_CREATE_FILE, RIGHT.PATH_LINK_SOURCE, RIGHT.PATH_LINK_TARGET, RIGHT.PATH_OPEN, RIGHT.FD_READDIR,
  RIGHT.PATH_READLINK, RIGHT.PATH_RENAME_SOURCE, RIGHT.PATH_RENAME_TARGET, RIGHT.PATH_FILESTAT_GET,
  RIGHT.PATH_FILESTAT_SET_SIZE, RIGHT.PATH_FILESTAT_SET_TIMES, RIGHT.FD_FILESTAT_GET, RIGHT.FD_FILESTAT_SET_TIMES,
  RIGHT.PATH_SYMLINK, RIGHT.PATH_REMOVE_DIRECTORY, RIGHT.PATH_UNLINK_FILE, RIGHT.POLL_FD_READWRITE);
// Rights that change something — absent everywhere under a readonly preopen.
const RIGHTS_MUTATE = any(RIGHT.FD_DATASYNC, RIGHT.FD_WRITE, RIGHT.FD_ALLOCATE, RIGHT.FD_FILESTAT_SET_SIZE,
  RIGHT.FD_FILESTAT_SET_TIMES, RIGHT.PATH_CREATE_DIRECTORY, RIGHT.PATH_CREATE_FILE, RIGHT.PATH_LINK_TARGET,
  RIGHT.PATH_RENAME_SOURCE, RIGHT.PATH_RENAME_TARGET, RIGHT.PATH_FILESTAT_SET_SIZE, RIGHT.PATH_FILESTAT_SET_TIMES,
  RIGHT.PATH_SYMLINK, RIGHT.PATH_REMOVE_DIRECTORY, RIGHT.PATH_UNLINK_FILE);
/** An i64 import argument (a signed BigInt) as the u64 it encodes. */
const u64 = (v) => BigInt.asUintN(64, BigInt(v));
const EVENTTYPE_CLOCK = 0, EVENTTYPE_FD_READ = 1, EVENTTYPE_FD_WRITE = 2;
const CLOCK_MONOTONIC = 1, SUBCLOCK_ABSTIME = 1;

// Linux open(2) flags the Kernel VFS speaks.
const L_O_WRONLY = 1, L_O_RDWR = 2, L_O_CREAT = 0x40, L_O_EXCL = 0x80, L_O_TRUNC = 0x200,
  L_O_NOFOLLOW = 0x20000;
const AT_REMOVEDIR = 0x200;

// Linux errno (KernelError.errno) → WASI errno.
// wasi_snapshot_preview1 errno by name; LINUX_TO_WASI maps every Linux errno
// of the kernel table (kernel/errno.mjs) whose name WASI shares.
const WASI_ERRNO = {
  E2BIG: 1, EACCES: 2, EADDRINUSE: 3, EADDRNOTAVAIL: 4, EAFNOSUPPORT: 5, EAGAIN: 6, EALREADY: 7, EBADF: 8,
  EBADMSG: 9, EBUSY: 10, ECANCELED: 11, ECHILD: 12, ECONNABORTED: 13, ECONNREFUSED: 14, ECONNRESET: 15,
  EDEADLK: 16, EDESTADDRREQ: 17, EDOM: 18, EDQUOT: 19, EEXIST: 20, EFAULT: 21, EFBIG: 22, EHOSTUNREACH: 23,
  EIDRM: 24, EILSEQ: 25, EINPROGRESS: 26, EINTR: 27, EINVAL: 28, EIO: 29, EISCONN: 30, EISDIR: 31, ELOOP: 32,
  EMFILE: 33, EMLINK: 34, EMSGSIZE: 35, EMULTIHOP: 36, ENAMETOOLONG: 37, ENETDOWN: 38, ENETRESET: 39,
  ENETUNREACH: 40, ENFILE: 41, ENOBUFS: 42, ENODEV: 43, ENOENT: 44, ENOEXEC: 45, ENOLCK: 46, ENOLINK: 47,
  ENOMEM: 48, ENOMSG: 49, ENOPROTOOPT: 50, ENOSPC: 51, ENOSYS: 52, ENOTCONN: 53, ENOTDIR: 54, ENOTEMPTY: 55,
  ENOTRECOVERABLE: 56, ENOTSOCK: 57, ENOTSUP: 58, ENOTTY: 59, ENXIO: 60, EOVERFLOW: 61, EOWNERDEAD: 62,
  EPERM: 63, EPIPE: 64, EPROTO: 65, EPROTONOSUPPORT: 66, EPROTOTYPE: 67, ERANGE: 68, EROFS: 69, ESPIPE: 70,
  ESRCH: 71, ESTALE: 72, ETIMEDOUT: 73, ETXTBSY: 74, EXDEV: 75,
};
const LINUX_TO_WASI = {};
for (const [name, num] of Object.entries(ERRNO)) {
  const w = WASI_ERRNO[name === "EOPNOTSUPP" ? "ENOTSUP" : name];
  if (w !== undefined && !(num in LINUX_TO_WASI)) LINUX_TO_WASI[num] = w;
}
const toWasiErrno = (err, fallback = WASI_EIO) => LINUX_TO_WASI[err?.errno] ?? fallback;

/** Thrown by the WASI shim's `proc_exit` to unwind the module; `code` is the exit status. */
class WasiExit extends Error {
  constructor(code) {
    super("wasi exit");
    /** The exit status passed to `proc_exit`. */
    this.code = code;
  }
}

/** Lexically normalize an absolute path ("." dropped, ".." clamped at "/"). */
function normAbs(p) {
  const out = [];
  for (const seg of p.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") out.pop(); else out.push(seg);
  }
  return "/" + out.join("/");
}
const parentOf = (p) => { const i = p.lastIndexOf("/"); return i <= 0 ? "/" : p.slice(0, i); };

/**
 * Build the `wasi_snapshot_preview1` import object for one module instance, with fds, preopens and
 * the clock over the kernel bus.
 * @param {{ argv: string[], env: Record<string,string>,
 *           preopens: Array<{guestPath:string, hostPath:string, readonly:boolean, rootFallback?:boolean}>,
 *           sync: (op:string,args?:object)=>object, getMemory: ()=>WebAssembly.Memory,
 *           onExit: (code:number)=>void, trace?: (msg:string)=>void }} ctx
 *
 * A preopen with `rootFallback` is the process CWD exposed as "." next to a
 * "/" preopen of the VFS root. wasi-libc (C, Rust std) maps BOTH "/" and "." to
 * the empty prefix and picks the most recently registered one ("." here), so an
 * absolute path reaches this fd with its leading "/" stripped and is
 * indistinguishable from a relative one. Resolution therefore prefers
 * cwd-relative and falls back to the root when only the root reading exists
 * (or can be created) — so `in.png`, `./in.png` and `/work/in.png` (cwd /work)
 * all reach /work/in.png, and `/etc/x` still reaches /etc/x. Go's wasip1
 * runtime joins paths with $PWD itself and always picks the "/" preopen.
 */
function createWasiShim(ctx) {
  const { argv, env, preopens, sync, getMemory, onExit } = ctx;
  const dec = new TextDecoder();
  const encoder = new TextEncoder();

  const view = () => new DataView(getMemory().buffer);
  const bytes = () => new Uint8Array(getMemory().buffer);
  // `.slice()` (not `.subarray()`): a wasip1-threads module's memory is a
  // shared WebAssembly.Memory, and the browser's TextDecoder rejects views
  // backed by a SharedArrayBuffer (Node's is lenient).
  const readStr = (ptr, len) => dec.decode(bytes().slice(ptr, ptr + len));

  // fd table: 0/1/2 stdio; 3.. preopens; higher = opened files/dirs.
  // Every entry carries its rights (`base`, `inheriting`) and `fdflags`;
  // dir/preopen entries their `hostPath`, `readonly` tree flag and `root`
  // (the host path of the preopen they descend from).
  const fds = new Map();
  const notSock = (fd) => (fds.has(fd) ? WASI_ENOTSOCK : WASI_EBADF);
  for (const [fd, type] of [[0, "stdin"], [1, "stdout"], [2, "stderr"]]) {
    fds.set(fd, { type, base: WASI_RIGHTS_ALL, inheriting: WASI_RIGHTS_ALL, fdflags: 0 });
  }
  let nextFd = 3;
  // Under a readonly preopen no fd holds a mutating right. The inheriting
  // rights stay unmasked: wasi-libc asks for (what it wants) ∩ (the dir's
  // inheriting rights), so this keeps a write-intent open visible to
  // path_open, which refuses it (EACCES) at open time like a read-only mount.
  const roMask = (readonly) => (readonly ? ~RIGHTS_MUTATE : WASI_RIGHTS_ALL);
  for (const po of preopens) {
    fds.set(nextFd++, {
      type: "preopen", guestPath: po.guestPath, hostPath: po.hostPath, readonly: po.readonly,
      rootFallback: !!po.rootFallback, root: po.rootFallback ? "/" : normAbs(po.hostPath),
      base: RIGHTS_DIR & roMask(po.readonly), inheriting: RIGHTS_DIR | RIGHTS_FILE, fdflags: 0,
    });
  }
  const allocFd = () => { while (fds.has(nextFd)) nextFd++; return nextFd++; };
  // Do the guest's absolute paths name the kernel's files? Yes when every
  // absolute preopen maps a kernel path to itself (the "/" root, fs scopes).
  // Then an absolute symlink target means the same thing on both sides and
  // the kernel's fs.scopes check (which resolves link targets) confines it;
  // otherwise (a host dir mounted as "/") the kernel would resolve it outside
  // the preopen, so path_symlink refuses targets that leave the preopen.
  const sameNamespace = preopens.every((po) => !po.guestPath.startsWith("/") || normAbs(po.guestPath) === normAbs(po.hostPath));

  function tryStat(hostPath, follow = true) {
    try { return sync(follow ? "fs.stat" : "fs.lstat", { path: hostPath }); } catch { return null; }
  }

  // Resolve a guest path against a directory fd — the structural boundary.
  // → { dir, hostPath (lexical, no trailing slash), kpath (what the kernel
  //   op gets: hostPath + "/" when the guest's path must name a directory —
  //   a trailing slash, or a final "." / ".."), dotLast ("." / ".." / null:
  //   ops on the final entry itself refuse those, as Linux does), readonly }
  //   | a WASI errno
  function resolvePath(dirFd, ptr, len) {
    const dir = fds.get(dirFd);
    if (!dir) return WASI_EBADF;
    if (dir.type !== "preopen" && dir.type !== "dir") return WASI_ENOTDIR;
    const path = readStr(ptr, len);
    if (path === "") return WASI_ENOENT;
    if (path.includes("\0")) return WASI_EINVAL;
    if (path.startsWith("/")) return WASI_ENOTCAPABLE; // absolute: outside every dir fd (W2)
    const lastSeg = path.slice(path.lastIndexOf("/") + 1);
    const dotLast = lastSeg === "." || lastSeg === ".." ? lastSeg : null;
    const trailing = lastSeg === "" || dotLast !== null;
    let hostPath;
    if (dir.rootFallback) {
      // cwd-as-"." over a "/" root preopen: '..' may climb to "/" (still under
      // the root preopen + Kernel scope checks), never above it.
      const a = normAbs(dir.hostPath + "/" + path);
      const b = normAbs("/" + path);
      hostPath = a;
      if (a !== b && !tryStat(a, false)) {
        if (tryStat(b, false)) hostPath = b;
        else if (!tryStat(parentOf(a)) && tryStat(parentOf(b))) hostPath = b;
      }
    } else {
      // Normalize and reject escapes ('..' crossing the dir fd's root — P1/W2).
      const parts = [];
      for (const seg of path.split("/")) {
        if (seg === "" || seg === ".") continue;
        if (seg === "..") { if (parts.length === 0) return WASI_ENOTCAPABLE; parts.pop(); continue; }
        parts.push(seg);
      }
      const base = dir.hostPath.replace(/\/$/, "");
      hostPath = (base + (parts.length ? "/" + parts.join("/") : "")) || "/";
    }
    const kpath = trailing && hostPath !== "/" ? hostPath + "/" : hostPath;
    return { dir, hostPath, kpath, dotLast, readonly: dir.readonly };
  }
  /** ENOTCAPABLE unless the resolved path's directory fd holds `right`. */
  const lacks = (res, right) => (res.dir.base & right) !== right;

  const gatherIovs = (iovsPtr, iovsLen) => {
    const dv = view();
    const chunks = [];
    for (let i = 0; i < iovsLen; i++) {
      const p = dv.getUint32(iovsPtr + i * 8, true);
      const l = dv.getUint32(iovsPtr + i * 8 + 4, true);
      chunks.push(bytes().slice(p, p + l));
    }
    return concat(chunks);
  };

  // Write `buf` to a file entry at `pos` (append → current EOF); returns bytes written.
  const fileWrite = (e, buf, pos) => {
    if (buf.length === 0) return 0;
    return sync("fs.write", { fd: e.kfd, data: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength), pos }).bytes;
  };

  const fdWrite = (fd, iovsPtr, iovsLen, nwrittenPtr) => {
    const e = fds.get(fd);
    if (!e) return WASI_EBADF;
    const buf = gatherIovs(iovsPtr, iovsLen);
    let n = buf.length;
    try {
      if (e.type === "stdout" || e.type === "stderr") {
        if (buf.length) sync("proc.stdio_write", { fd: e.type === "stdout" ? 1 : 2, data: buf.buffer });
      } else if (e.type === "file") {
        if (!(e.base & RIGHT.FD_WRITE)) return WASI_EBADF;
        const pos = e.append ? (tryStat(e.hostPath)?.size ?? e.pos) : e.pos;
        n = fileWrite(e, buf, pos);
        e.pos = pos + n;
      } else if (e.type === "stdin") return WASI_EBADF;
      else return WASI_EISDIR;
    } catch (err) { return toWasiErrno(err); }
    view().setUint32(nwrittenPtr, n, true);
    return WASI_ESUCCESS;
  };

  const fdPwrite = (fd, iovsPtr, iovsLen, offset, nwrittenPtr) => {
    const e = fds.get(fd);
    if (!e) return WASI_EBADF;
    if (e.type !== "file") return e.type === "dir" || e.type === "preopen" ? WASI_EISDIR : WASI_ESPIPE;
    if (!(e.base & RIGHT.FD_WRITE)) return WASI_EBADF;
    try {
      const n = fileWrite(e, gatherIovs(iovsPtr, iovsLen), Number(offset));
      view().setUint32(nwrittenPtr, n, true);
      return WASI_ESUCCESS;
    } catch (err) { return toWasiErrno(err); }
  };

  const stdinRead = (len) => {
    // A blocking stdin read can outlast the sync plane's call timeout
    // (interactive input): retry on ETIMEDOUT instead of trapping.
    for (;;) {
      try { return sync("proc.stdio_read", { fd: 0, len }); }
      catch (err) { if (err?.errno !== 110) throw err; }
    }
  };

  // Scatter-read: fill iovecs from `readChunk(len, offsetSoFar)` until short.
  const scatterRead = (iovsPtr, iovsLen, readChunk) => {
    const dv = view();
    let total = 0;
    for (let i = 0; i < iovsLen; i++) {
      const p = dv.getUint32(iovsPtr + i * 8, true);
      const l = dv.getUint32(iovsPtr + i * 8 + 4, true);
      if (l === 0) continue;
      const chunk = readChunk(l, total);
      if (!chunk || chunk.length === 0) break;
      bytes().set(chunk, p);
      total += chunk.length;
      if (chunk.length < l) break;
    }
    return total;
  };

  const fdRead = (fd, iovsPtr, iovsLen, nreadPtr) => {
    const e = fds.get(fd);
    if (!e) return WASI_EBADF;
    let total;
    try {
      if (e.type === "stdin") {
        let done = false;
        total = scatterRead(iovsPtr, iovsLen, (l, soFar) => {
          if (done) return null;
          // Don't block for more once some bytes arrived (POSIX read semantics).
          const r = stdinRead(l);
          done = true;
          if (r.eof || !r.bytes) return null;
          return new Uint8Array(r.data);
        });
      } else if (e.type === "file") {
        if (!(e.base & RIGHT.FD_READ)) return WASI_EBADF;
        total = scatterRead(iovsPtr, iovsLen, (l) => {
          const r = sync("fs.read", { fd: e.kfd, len: l, pos: e.pos });
          if (!r.bytes) return null;
          e.pos += r.bytes;
          return new Uint8Array(r.data);
        });
      } else if (e.type === "dir" || e.type === "preopen") return WASI_EISDIR;
      else return WASI_EBADF;
    } catch (err) { return toWasiErrno(err); }
    view().setUint32(nreadPtr, total, true);
    return WASI_ESUCCESS;
  };

  const fdPread = (fd, iovsPtr, iovsLen, offset, nreadPtr) => {
    const e = fds.get(fd);
    if (!e) return WASI_EBADF;
    if (e.type !== "file") return e.type === "dir" || e.type === "preopen" ? WASI_EISDIR : WASI_ESPIPE;
    if (!(e.base & RIGHT.FD_READ)) return WASI_EBADF;
    let pos = Number(offset);
    try {
      const total = scatterRead(iovsPtr, iovsLen, (l) => {
        const r = sync("fs.read", { fd: e.kfd, len: l, pos });
        if (!r.bytes) return null;
        pos += r.bytes;
        return new Uint8Array(r.data);
      });
      view().setUint32(nreadPtr, total, true);
      return WASI_ESUCCESS;
    } catch (err) { return toWasiErrno(err); }
  };

  const pathOpen = (dirFd, dirflags, pathPtr, pathLen, oflags, fsRightsBase, fsRightsInher, fdflags, openedFdPtr) => {
    const res = resolvePath(dirFd, pathPtr, pathLen);
    if (typeof res === "number") return res;
    if (ctx.trace) ctx.trace(`path_open dirFd=${dirFd} path=${res.kpath} oflags=${oflags} fdflags=${fdflags}`);
    const reqBase = u64(fsRightsBase), reqInh = u64(fsRightsInher);
    const wantWrite = (reqBase & RIGHT.FD_WRITE) !== 0n || (oflags & OFLAG_TRUNC) !== 0 || (fdflags & FDFLAG_APPEND) !== 0;
    if (res.readonly && (wantWrite || (oflags & OFLAG_CREAT))) return WASI_EACCES;
    if (lacks(res, RIGHT.PATH_OPEN)
      || ((oflags & OFLAG_CREAT) && lacks(res, RIGHT.PATH_CREATE_FILE))
      || ((oflags & OFLAG_TRUNC) && lacks(res, RIGHT.PATH_FILESTAT_SET_SIZE))) return WASI_ENOTCAPABLE;
    // O_DIRECTORY can't create or truncate anything (EINVAL, as wasmtime and
    // Linux ≥ 6.4 answer O_CREAT|O_DIRECTORY) — and must not leave a file behind.
    if ((oflags & OFLAG_DIRECTORY) && (oflags & (OFLAG_CREAT | OFLAG_TRUNC))) return WASI_EINVAL;
    const follow = (dirflags & LOOKUP_SYMLINK_FOLLOW) !== 0;
    // The fd's rights: what was asked for, within the directory's inheriting
    // rights and what the file type supports.
    const inheriting = reqInh & res.dir.inheriting;
    const fdFlags = fdflags & FDFLAGS_ALL;
    try {
      // Without LOOKUP_SYMLINK_FOLLOW a final symlink is not followed (a
      // trailing slash still forces it — the kernel's path walk does that).
      let st = null, stErr = null;
      try { st = sync(follow ? "fs.stat" : "fs.lstat", { path: res.kpath }); } catch (err) { stErr = err; }
      if (st) {
        if ((oflags & OFLAG_CREAT) && (oflags & OFLAG_EXCL)) return WASI_EEXIST;
        if (st.isSymlink) return WASI_ELOOP; // O_NOFOLLOW on a final symlink (Linux: ELOOP)
        if (st.isDir) {
          // Write access, O_CREAT or O_TRUNC on a directory is EISDIR, as on
          // Linux. Other file rights asked for are just not granted.
          if ((reqBase & RIGHT.FD_WRITE) || (oflags & (OFLAG_CREAT | OFLAG_TRUNC))) return WASI_EISDIR;
          const fd = allocFd();
          fds.set(fd, {
            type: "dir", hostPath: res.hostPath, readonly: res.readonly, root: res.dir.root,
            base: reqBase & res.dir.inheriting & RIGHTS_DIR & roMask(res.readonly), inheriting, fdflags: fdFlags,
          });
          view().setUint32(openedFdPtr, fd, true);
          return WASI_ESUCCESS;
        }
        if (oflags & OFLAG_DIRECTORY) return WASI_ENOTDIR;
      } else if (!(oflags & OFLAG_CREAT)) {
        return toWasiErrno(stErr, WASI_ENOENT); // ENOENT / ENOTDIR / ELOOP from the walk
      }
      const base = reqBase & res.dir.inheriting & RIGHTS_FILE & roMask(res.readonly);
      const canRead = (base & RIGHT.FD_READ) !== 0n;
      const writable = (base & RIGHT.FD_WRITE) !== 0n || (oflags & OFLAG_TRUNC) !== 0 || (fdflags & FDFLAG_APPEND) !== 0;
      let flags = writable ? (canRead ? L_O_RDWR : L_O_WRONLY) : 0;
      if (oflags & OFLAG_CREAT) flags |= L_O_CREAT;
      if (oflags & OFLAG_EXCL) flags |= L_O_EXCL;
      if (oflags & OFLAG_TRUNC) flags |= L_O_TRUNC;
      if (!follow) flags |= L_O_NOFOLLOW;
      // FDFLAG_APPEND is implemented here (writes go to the current EOF) so
      // fd_fdstat_set_flags can turn it off again; the kernel description
      // must not carry O_APPEND too (it would pin every write to EOF).
      const kfd = sync("fs.open", { path: res.kpath, flags, mode: 0o644 }).fd;
      const fd = allocFd();
      fds.set(fd, {
        type: "file", kfd, hostPath: res.hostPath, pos: 0, readonly: res.readonly, writable,
        append: (fdflags & FDFLAG_APPEND) !== 0, fdflags: fdFlags, base, inheriting,
      });
      view().setUint32(openedFdPtr, fd, true);
      if (ctx.trace) ctx.trace(`path_open OK guestFd=${fd} kfd=${kfd}`);
      return WASI_ESUCCESS;
    } catch (err) {
      if (ctx.trace) ctx.trace(`path_open ERR ${err?.errno} ${err?.message}`);
      return toWasiErrno(err, WASI_EINVAL);
    }
  };

  // Run a Kernel op on the final entry of a resolved path in a writable tree:
  // the directory fd must hold `right`; a final "." / ".." is `dotErrno`
  // (that entry can't be created, removed or renamed — as on Linux). `fn`
  // may return a WASI errno to refuse.
  const mutatePath = (dirFd, pathPtr, pathLen, right, dotErrno, fn) => {
    const res = resolvePath(dirFd, pathPtr, pathLen);
    if (typeof res === "number") return res;
    if (res.readonly) return WASI_EACCES;
    if (lacks(res, right)) return WASI_ENOTCAPABLE;
    if (res.dotLast && dotErrno) return typeof dotErrno === "function" ? dotErrno(res.dotLast) : dotErrno;
    try {
      const r = fn(res.kpath, res);
      return typeof r === "number" ? r : WASI_ESUCCESS;
    } catch (err) { return toWasiErrno(err); }
  };

  /** Is kernel path `p` inside directory fd `dir`'s tree (as written or symlink-resolved)? */
  function insideDir(p, dir) {
    if (dir.rootFallback) return true; // its tree is the "/" root preopen
    const roots = [normAbs(dir.hostPath)];
    try { roots.push(sync("fs.realpath", { path: dir.hostPath }).path); } catch { /* as written */ }
    return roots.some((r) => r === "/" || p === r || p.startsWith(r + "/"));
  }

  // Would a symlink at `res` with `target` resolve outside the preopen it is
  // created in? (Asked only when the guest's namespace isn't the kernel's —
  // see sameNamespace.) An absolute target would: the kernel roots it at the
  // VFS root. A relative one is walked from the link's directory (symlinks in
  // that resolved) and must not climb above the preopen root. Links inside
  // the target are taken lexically; the kernel's fs.scopes check is what
  // resolves those (and re-aimed links) when scopes are set.
  function escapesTree(res, target) {
    if (target.startsWith("/")) return true;
    const root = res.dir.root;
    const real = (p) => { try { return sync("fs.realpath", { path: p }).path; } catch { return normAbs(p); } };
    const linkDir = real(parentOf(res.hostPath)), rootReal = real(root);
    const below = (p, r) => (r === "/" ? p : p === r ? "" : p.startsWith(r + "/") ? p.slice(r.length) : null);
    const rel = below(linkDir, rootReal) ?? below(linkDir, root);
    if (rel === null) return true;
    let depth = rel.split("/").filter(Boolean).length;
    for (const seg of target.split("/")) {
      if (seg === "" || seg === ".") continue;
      if (seg !== "..") depth++;
      else if (--depth < 0) return true;
    }
    return false;
  }

  // fd_filestat_set_times / path_filestat_set_times flags → the fs.utimes
  // request fields (null = leave that time unchanged), or WASI_EINVAL for a
  // time given both explicitly and as "now".
  const timesArgs = (atim, mtim, fstFlags) => {
    if ((fstFlags & ~0xf) || ((fstFlags & FSTFLAG_ATIM) && (fstFlags & FSTFLAG_ATIM_NOW))
      || ((fstFlags & FSTFLAG_MTIM) && (fstFlags & FSTFLAG_MTIM_NOW))) return WASI_EINVAL;
    const now = BigInt(Date.now()) * 1000000n;
    const pick = (set, setNow, ns) => (fstFlags & set ? u64(ns) : fstFlags & setNow ? now : null);
    const a = pick(FSTFLAG_ATIM, FSTFLAG_ATIM_NOW, atim), m = pick(FSTFLAG_MTIM, FSTFLAG_MTIM_NOW, mtim);
    const sec = (ns) => (ns === null ? null : Number(ns / 1000000000n));
    const nsec = (ns) => (ns === null ? 0 : Number(ns % 1000000000n));
    return { atime: sec(a), atimeNsec: nsec(a), mtime: sec(m), mtimeNsec: nsec(m) };
  };

  // poll_oneoff: clock subscriptions sleep (Atomics.wait — we're in a worker);
  // fd subscriptions report ready immediately (reads then block/EOF as usual).
  let sleepCell = null;
  const pollOneoff = (inPtr, outPtr, nsubs, neventsPtr) => {
    if (nsubs === 0) return WASI_EINVAL;
    const dv = view();
    const events = [];
    let minTimeoutNs = null;
    const clocks = [];
    for (let i = 0; i < nsubs; i++) {
      const s = inPtr + i * 48;
      const userdata = dv.getBigUint64(s, true);
      const tag = dv.getUint8(s + 8);
      if (tag === EVENTTYPE_CLOCK) {
        const clockId = dv.getUint32(s + 16, true);
        let timeout = dv.getBigUint64(s + 24, true);
        const flags = dv.getUint16(s + 40, true);
        if (flags & SUBCLOCK_ABSTIME) {
          const now = clockNowNs(clockId);
          timeout = timeout > now ? timeout - now : 0n;
        }
        clocks.push({ userdata, timeout });
        if (minTimeoutNs === null || timeout < minTimeoutNs) minTimeoutNs = timeout;
      } else if (tag === EVENTTYPE_FD_READ || tag === EVENTTYPE_FD_WRITE) {
        const fd = dv.getUint32(s + 16, true);
        events.push({ userdata, type: tag, error: fds.has(fd) ? WASI_ESUCCESS : WASI_EBADF, nbytes: 1n });
      } else {
        events.push({ userdata, type: tag, error: WASI_EINVAL, nbytes: 0n });
      }
    }
    if (events.length === 0 && minTimeoutNs !== null) {
      const ms = Number(minTimeoutNs / 1000000n);
      if (ms > 0) {
        try {
          sleepCell ??= new Int32Array(new SharedArrayBuffer(4));
          Atomics.wait(sleepCell, 0, 0, ms);
        } catch { /* Atomics.wait unavailable: return without sleeping */ }
      }
      for (const c of clocks) if (c.timeout <= minTimeoutNs) events.push({ userdata: c.userdata, type: EVENTTYPE_CLOCK, error: WASI_ESUCCESS, nbytes: 0n });
    } else {
      for (const c of clocks) if (c.timeout === 0n) events.push({ userdata: c.userdata, type: EVENTTYPE_CLOCK, error: WASI_ESUCCESS, nbytes: 0n });
    }
    events.forEach((ev, i) => {
      const o = outPtr + i * 32;
      dv.setBigUint64(o, ev.userdata, true);
      dv.setUint16(o + 8, ev.error, true);
      dv.setUint8(o + 10, ev.type);
      dv.setBigUint64(o + 16, ev.nbytes, true);
      dv.setUint16(o + 24, 0, true);
    });
    dv.setUint32(neventsPtr, events.length, true);
    return WASI_ESUCCESS;
  };

  // Monotonic time is read locally (Go's runtime reads it constantly; a bus
  // round trip each time is needlessly slow); wall-clock time comes from the Kernel.
  const monoBase = typeof performance !== "undefined" ? performance.timeOrigin ?? Date.now() : Date.now();
  function clockNowNs(id) {
    if (id === CLOCK_MONOTONIC && typeof performance !== "undefined") {
      return BigInt(Math.round((monoBase + performance.now()) * 1e6));
    }
    const ms = sync("sys.clock", {}).ms;
    return BigInt(Math.round(ms * 1e6));
  }

  const isStdio = (e) => e.type === "stdin" || e.type === "stdout" || e.type === "stderr";

  const shim = {
    args_sizes_get: (argcPtr, argvBufSizePtr) => {
      const dv = view();
      dv.setUint32(argcPtr, argv.length, true);
      dv.setUint32(argvBufSizePtr, argv.reduce((n, a) => n + encoder.encode(a).length + 1, 0), true);
      return WASI_ESUCCESS;
    },
    args_get: (argvPtr, argvBufPtr) => {
      const dv = view(); const mem = bytes();
      let buf = argvBufPtr;
      for (let i = 0; i < argv.length; i++) {
        dv.setUint32(argvPtr + i * 4, buf, true);
        const b = encoder.encode(argv[i]); mem.set(b, buf); mem[buf + b.length] = 0; buf += b.length + 1;
      }
      return WASI_ESUCCESS;
    },
    environ_sizes_get: (countPtr, bufSizePtr) => {
      const dv = view();
      const entries = Object.entries(env);
      dv.setUint32(countPtr, entries.length, true);
      dv.setUint32(bufSizePtr, entries.reduce((n, [k, v]) => n + encoder.encode(`${k}=${v}`).length + 1, 0), true);
      return WASI_ESUCCESS;
    },
    environ_get: (environPtr, bufPtr) => {
      const dv = view(); const mem = bytes(); let buf = bufPtr; let i = 0;
      for (const [k, v] of Object.entries(env)) {
        dv.setUint32(environPtr + i * 4, buf, true);
        const b = encoder.encode(`${k}=${v}`); mem.set(b, buf); mem[buf + b.length] = 0; buf += b.length + 1; i++;
      }
      return WASI_ESUCCESS;
    },
    clock_time_get: (id, precision, timePtr) => {
      view().setBigUint64(timePtr, clockNowNs(id), true);
      return WASI_ESUCCESS;
    },
    clock_res_get: (id, resPtr) => { view().setBigUint64(resPtr, 1000n, true); return WASI_ESUCCESS; },
    random_get: (bufPtr, bufLen) => {
      const ptr = bufPtr >>> 0, len = bufLen >>> 0;
      if (ptr + len > getMemory().buffer.byteLength) return WASI_EFAULT;
      // sys.random answers at most 64 KiB per call: loop until the buffer is
      // full (a short fill would leave the tail non-random but report success).
      for (let off = 0; off < len;) {
        const r = sync("sys.random", { len: Math.min(len - off, 65536) });
        const chunk = new Uint8Array(r.data);
        if (!chunk.length) return WASI_EIO;
        bytes().set(chunk.subarray(0, len - off), ptr + off);
        off += chunk.length;
      }
      return WASI_ESUCCESS;
    },
    fd_write: fdWrite,
    fd_read: fdRead,
    fd_pwrite: fdPwrite,
    fd_pread: fdPread,
    fd_close: (fd) => {
      const e = fds.get(fd);
      if (!e) return WASI_EBADF;
      if (e.type === "file") { try { sync("fs.close", { fd: e.kfd }); } catch {} }
      fds.delete(fd);
      return WASI_ESUCCESS;
    },
    fd_seek: (fd, offset, whence, newOffsetPtr) => {
      const e = fds.get(fd);
      if (!e) return WASI_EBADF;
      if (e.type !== "file") return isStdio(e) ? WASI_ESPIPE : WASI_EISDIR;
      let pos;
      const off = Number(offset);
      if (whence === 0) pos = off;
      else if (whence === 1) pos = e.pos + off;
      else if (whence === 2) { const st = tryStat(e.hostPath); pos = (st?.size ?? 0) + off; }
      else return WASI_EINVAL;
      if (pos < 0) return WASI_EINVAL;
      e.pos = pos;
      view().setBigUint64(newOffsetPtr, BigInt(e.pos), true);
      return WASI_ESUCCESS;
    },
    fd_tell: (fd, ptr) => {
      const e = fds.get(fd);
      if (!e) return WASI_EBADF;
      if (e.type !== "file") return isStdio(e) ? WASI_ESPIPE : WASI_EISDIR;
      view().setBigUint64(ptr, BigInt(e.pos), true);
      return WASI_ESUCCESS;
    },
    fd_fdstat_get: (fd, statPtr) => {
      const e = fds.get(fd);
      if (!e) return WASI_EBADF;
      const dv = view();
      let ft = WASI_FILETYPE_REGULAR_FILE;
      if (isStdio(e)) ft = WASI_FILETYPE_CHARACTER_DEVICE;
      else if (e.type === "dir" || e.type === "preopen") ft = WASI_FILETYPE_DIRECTORY;
      dv.setUint8(statPtr, ft);
      const flags = e.type === "file" ? (e.fdflags & ~FDFLAG_APPEND) | (e.append ? FDFLAG_APPEND : 0) : e.fdflags;
      dv.setUint16(statPtr + 2, flags, true); // fs_flags
      dv.setBigUint64(statPtr + 8, e.base, true);
      dv.setBigUint64(statPtr + 16, e.inheriting, true);
      return WASI_ESUCCESS;
    },
    fd_fdstat_set_flags: (fd, flags) => {
      const e = fds.get(fd);
      if (!e) return WASI_EBADF;
      // Like fcntl(F_SETFL): APPEND and NONBLOCK change; the sync flags stay
      // as opened.
      const changeable = FDFLAG_APPEND | FDFLAG_NONBLOCK;
      e.fdflags = (e.fdflags & ~changeable) | (flags & changeable);
      if (e.type === "file") e.append = (flags & FDFLAG_APPEND) !== 0;
      return WASI_ESUCCESS;
    },
    // Rights can only be dropped (preview1): asking for one the fd doesn't
    // hold is ENOTCAPABLE.
    fd_fdstat_set_rights: (fd, base, inheriting) => {
      const e = fds.get(fd);
      if (!e) return WASI_EBADF;
      const b = u64(base), i = u64(inheriting);
      if ((b & ~e.base) !== 0n || (i & ~e.inheriting) !== 0n) return WASI_ENOTCAPABLE;
      e.base = b;
      e.inheriting = i;
      return WASI_ESUCCESS;
    },
    fd_prestat_get: (fd, prestatPtr) => {
      const e = fds.get(fd);
      if (!e || e.type !== "preopen") return WASI_EBADF;
      const dv = view();
      dv.setUint8(prestatPtr, WASI_PREOPENTYPE_DIR);
      dv.setUint32(prestatPtr + 4, encoder.encode(e.guestPath).length, true);
      return WASI_ESUCCESS;
    },
    fd_prestat_dir_name: (fd, pathPtr, pathLen) => {
      const e = fds.get(fd);
      if (!e || e.type !== "preopen") return WASI_EBADF;
      const name = encoder.encode(e.guestPath);
      if (pathLen < name.length) return WASI_ENAMETOOLONG; // a truncated name would be a different path
      bytes().set(name, pathPtr);
      return WASI_ESUCCESS;
    },
    path_open: pathOpen,
    path_filestat_get: (dirFd, flags, pathPtr, pathLen, statPtr) => {
      const res = resolvePath(dirFd, pathPtr, pathLen);
      if (typeof res === "number") return res;
      if (lacks(res, RIGHT.PATH_FILESTAT_GET)) return WASI_ENOTCAPABLE;
      try {
        const st = sync((flags & LOOKUP_SYMLINK_FOLLOW) ? "fs.stat" : "fs.lstat", { path: res.kpath });
        writeFilestat(view(), statPtr, st);
        return WASI_ESUCCESS;
      } catch (err) { return toWasiErrno(err, WASI_ENOENT); }
    },
    fd_filestat_get: (fd, statPtr) => {
      const e = fds.get(fd);
      if (!e) return WASI_EBADF;
      if (isStdio(e)) {
        writeFilestat(view(), statPtr, { size: 0, ino: 0, mtime: 0, isDir: false, isSymlink: false }, WASI_FILETYPE_CHARACTER_DEVICE);
        return WASI_ESUCCESS;
      }
      const st = tryStat(e.hostPath);
      if (!st) return WASI_ENOENT;
      writeFilestat(view(), statPtr, st);
      return WASI_ESUCCESS;
    },
    fd_filestat_set_size: (fd, size) => {
      const e = fds.get(fd);
      if (!e) return WASI_EBADF;
      if (e.type !== "file") return isStdio(e) ? WASI_EINVAL : WASI_EISDIR;
      if (!e.writable) return WASI_EBADF; // ftruncate needs an fd open for writing
      if (!(e.base & (RIGHT.FD_WRITE | RIGHT.FD_FILESTAT_SET_SIZE))) return WASI_ENOTCAPABLE;
      try { sync("fs.truncate", { path: e.hostPath, length: Number(size) }); return WASI_ESUCCESS; }
      catch (err) { return toWasiErrno(err); }
    },
    fd_filestat_set_times: (fd, atim, mtim, fstFlags) => {
      const e = fds.get(fd);
      if (!e) return WASI_EBADF;
      const t = timesArgs(atim, mtim, fstFlags);
      if (typeof t === "number") return t;
      if (isStdio(e)) return WASI_ESUCCESS;
      if (e.readonly) return WASI_EACCES;
      try { sync("fs.utimes", { path: e.hostPath, ...t }); return WASI_ESUCCESS; } catch (err) { return toWasiErrno(err); }
    },
    path_filestat_set_times: (dirFd, flags, pathPtr, pathLen, atim, mtim, fstFlags) => {
      const t = timesArgs(atim, mtim, fstFlags);
      if (typeof t === "number") return t;
      // Without LOOKUP_SYMLINK_FOLLOW a final symlink's own times change (lutimes).
      const nofollow = !(flags & LOOKUP_SYMLINK_FOLLOW);
      return mutatePath(dirFd, pathPtr, pathLen, RIGHT.PATH_FILESTAT_SET_TIMES, null,
        (p) => sync("fs.utimes", { path: p, ...t, nofollow }));
    },
    path_create_directory: (dirFd, pathPtr, pathLen) =>
      mutatePath(dirFd, pathPtr, pathLen, RIGHT.PATH_CREATE_DIRECTORY, WASI_EEXIST,
        (p) => sync("fs.mkdir", { path: p, mode: 0o755 })),
    path_unlink_file: (dirFd, pathPtr, pathLen) =>
      mutatePath(dirFd, pathPtr, pathLen, RIGHT.PATH_UNLINK_FILE, WASI_EISDIR,
        (p) => sync("fs.unlink", { path: p, flags: 0 })),
    path_remove_directory: (dirFd, pathPtr, pathLen) =>
      mutatePath(dirFd, pathPtr, pathLen, RIGHT.PATH_REMOVE_DIRECTORY, (dot) => (dot === "." ? WASI_EINVAL : WASI_ENOTEMPTY),
        (p) => sync("fs.unlink", { path: p, flags: AT_REMOVEDIR })),
    path_rename: (oldFd, oldPtr, oldLen, newFd, newPtr, newLen) => {
      const a = resolvePath(oldFd, oldPtr, oldLen);
      if (typeof a === "number") return a;
      const b = resolvePath(newFd, newPtr, newLen);
      if (typeof b === "number") return b;
      if (a.readonly || b.readonly) return WASI_EACCES;
      if (lacks(a, RIGHT.PATH_RENAME_SOURCE) || lacks(b, RIGHT.PATH_RENAME_TARGET)) return WASI_ENOTCAPABLE;
      if (a.dotLast || b.dotLast) return WASI_EBUSY;
      try { sync("fs.rename", { path: a.kpath, path2: b.kpath }); return WASI_ESUCCESS; }
      catch (err) { return toWasiErrno(err); }
    },
    path_link: (oldFd, oldFlags, oldPtr, oldLen, newFd, newPtr, newLen) => {
      const a = resolvePath(oldFd, oldPtr, oldLen);
      if (typeof a === "number") return a;
      const b = resolvePath(newFd, newPtr, newLen);
      if (typeof b === "number") return b;
      if (b.readonly) return WASI_EACCES;
      if (lacks(a, RIGHT.PATH_LINK_SOURCE) || lacks(b, RIGHT.PATH_LINK_TARGET)) return WASI_ENOTCAPABLE;
      if (a.dotLast) return WASI_EPERM; // a directory
      if (b.dotLast) return WASI_EEXIST;
      try {
        let src = a.kpath;
        if ((oldFlags & LOOKUP_SYMLINK_FOLLOW) && sync("fs.lstat", { path: a.kpath }).isSymlink) {
          // linkat(AT_SYMLINK_FOLLOW): link what the symlink names (ENOENT if
          // it dangles) — which must lie inside the old directory fd's tree.
          src = sync("fs.realpath", { path: a.kpath }).path;
          if (!insideDir(src, a.dir)) return WASI_ENOTCAPABLE;
        }
        sync("fs.link", { path: src, path2: b.kpath });
        return WASI_ESUCCESS;
      } catch (err) { return toWasiErrno(err); }
    },
    path_symlink: (oldPtr, oldLen, dirFd, newPtr, newLen) => {
      const target = readStr(oldPtr, oldLen);
      if (target.includes("\0")) return WASI_EINVAL;
      return mutatePath(dirFd, newPtr, newLen, RIGHT.PATH_SYMLINK, WASI_EEXIST, (p, res) => {
        if (!sameNamespace && escapesTree(res, target)) return WASI_ENOTCAPABLE;
        sync("fs.symlink", { target, path: p });
      });
    },
    path_readlink: (dirFd, pathPtr, pathLen, bufPtr, bufLen, bufusedPtr) => {
      const res = resolvePath(dirFd, pathPtr, pathLen);
      if (typeof res === "number") return res;
      if (lacks(res, RIGHT.PATH_READLINK)) return WASI_ENOTCAPABLE;
      try {
        const t = encoder.encode(sync("fs.readlink", { path: res.kpath }).target);
        const n = Math.min(t.length, bufLen);
        bytes().set(t.subarray(0, n), bufPtr);
        view().setUint32(bufusedPtr, n, true);
        return WASI_ESUCCESS;
      } catch (err) { return toWasiErrno(err); }
    },
    // fd_readdir(fd, buf, buf_len, cookie:u64, bufused) — enumerate a directory
    // fd's entries as WASI dirents. The cookie is an index into a per-fd
    // snapshot (taken in ONE typed fs.readdir call, refreshed on cookie 0);
    // d_next carries the resume cookie, so a caller re-reads with a bigger
    // buffer until bufused < buf_len. "." and ".." are emitted first, with
    // the inodes of the directory and its parent.
    fd_readdir: (fd, bufPtr, bufLen, cookie, bufusedPtr) => {
      const e = fds.get(fd);
      if (!e || (e.type !== "dir" && e.type !== "preopen")) return WASI_EBADF;
      if (!e._dirents || BigInt(cookie) === 0n) {
        e._dirents = [
          { name: ".", type: WASI_FILETYPE_DIRECTORY, ino: tryStat(e.hostPath)?.ino ?? 0 },
          { name: "..", type: WASI_FILETYPE_DIRECTORY, ino: tryStat(parentOf(normAbs(e.hostPath)))?.ino ?? 0 },
        ];
        let r = null;
        try { r = sync("fs.readdir", { path: e.hostPath, types: true }); } catch { r = null; }
        if (r && Array.isArray(r.types)) {
          r.names.forEach((nm, i) => e._dirents.push({
            name: nm,
            type: r.types[i] === "d" ? WASI_FILETYPE_DIRECTORY : r.types[i] === "l" ? WASI_FILETYPE_SYMBOLIC_LINK : WASI_FILETYPE_REGULAR_FILE,
            ino: r.inos?.[i] ?? 0,
          }));
        } else if (r) {
          // Older Kernel without typed readdir: stat each entry.
          const base = e.hostPath === "/" ? "" : e.hostPath;
          for (const nm of r.names ?? []) {
            const st = tryStat(base + "/" + nm, false);
            e._dirents.push({ name: nm, type: st?.isDir ? WASI_FILETYPE_DIRECTORY : st?.isSymlink ? WASI_FILETYPE_SYMBOLIC_LINK : WASI_FILETYPE_REGULAR_FILE, ino: st?.ino ?? 0 });
          }
        }
      }
      const dv = view(), mem = bytes();
      const DIRENT = 24; // d_next(u64) d_ino(u64) d_namlen(u32) d_type(u8)+pad
      let offset = 0;
      // The cookie is a u64: a negative i64 is a huge cookie (past the end).
      const c = BigInt.asUintN(64, BigInt(cookie));
      const first = c > BigInt(e._dirents.length) ? e._dirents.length : Number(c);
      for (let i = first; i < e._dirents.length; i++) {
        if (offset + DIRENT > bufLen) { offset = bufLen; break; }
        const ent = e._dirents[i];
        const nameBytes = encoder.encode(ent.name);
        dv.setBigUint64(bufPtr + offset, BigInt(i + 1), true);
        dv.setBigUint64(bufPtr + offset + 8, BigInt(ent.ino), true);
        dv.setUint32(bufPtr + offset + 16, nameBytes.length, true);
        dv.setUint8(bufPtr + offset + 20, ent.type);
        offset += DIRENT;
        const copyLen = Math.min(nameBytes.length, bufLen - offset);
        mem.set(nameBytes.subarray(0, copyLen), bufPtr + offset);
        offset += copyLen;
        if (copyLen < nameBytes.length) { offset = bufLen; break; }
      }
      dv.setUint32(bufusedPtr, offset, true);
      return WASI_ESUCCESS;
    },
    fd_renumber: (from, to) => {
      const e = fds.get(from);
      if (!e || !fds.has(to)) return WASI_EBADF;
      if (from === to) return WASI_ESUCCESS;
      const old = fds.get(to);
      if (old.type === "file") { try { sync("fs.close", { fd: old.kfd }); } catch {} }
      fds.set(to, e);
      fds.delete(from);
      return WASI_ESUCCESS;
    },
    poll_oneoff: pollOneoff,
    sched_yield: () => WASI_ESUCCESS,
    proc_exit: (code) => { onExit(code); throw new WasiExit(code); },
    proc_raise: () => WASI_ENOSYS,
    // wasip1 has no sockets (P3) — sock_* return ENOTSUP.
    // No fd here is ever a socket (no preopened sockets): an open fd is
    // ENOTSOCK, anything else EBADF — what wasi-libc's callers check.
    sock_accept: (fd) => notSock(fd), sock_recv: (fd) => notSock(fd), sock_send: (fd) => notSock(fd),
    sock_shutdown: (fd) => notSock(fd),
    fd_sync: (fd) => (fds.has(fd) ? WASI_ESUCCESS : WASI_EBADF),
    fd_datasync: (fd) => (fds.has(fd) ? WASI_ESUCCESS : WASI_EBADF),
    fd_advise: (fd) => (fds.has(fd) ? WASI_ESUCCESS : WASI_EBADF),
    fd_allocate: (fd, offset, len) => {
      const e = fds.get(fd);
      if (!e) return WASI_EBADF;
      if (e.type !== "file" || !e.writable) return WASI_EBADF;
      const want = Number(offset) + Number(len);
      const st = tryStat(e.hostPath);
      if (st && st.size < want) { try { sync("fs.truncate", { path: e.hostPath, length: want }); } catch (err) { return toWasiErrno(err); } }
      return WASI_ESUCCESS;
    },
  };

  // A guest pointer/length outside linear memory makes a DataView or typed
  // array access throw RangeError — which would escape the import and trap
  // the whole app. WASI's answer is EFAULT (the call fails, the app lives).
  for (const [name, fn] of Object.entries(shim)) {
    if (typeof fn !== "function" || name === "proc_exit") continue;
    shim[name] = function (...args) {
      try { return fn.apply(this, args); } catch (e) {
        if (e instanceof RangeError) return WASI_EFAULT;
        // A kernel error is an errno for the app, not a trap.
        if (typeof e?.errno === "number") return toWasiErrno(e);
        throw e;
      }
    };
  }

  return { shim, WasiExit };
}

function writeFilestat(dv, ptr, st, filetype) {
  dv.setBigUint64(ptr, 0n, true); // dev
  dv.setBigUint64(ptr + 8, BigInt(st.ino ?? 0), true); // ino
  dv.setUint8(ptr + 16, filetype ?? (st.isDir ? WASI_FILETYPE_DIRECTORY : st.isSymlink ? WASI_FILETYPE_SYMBOLIC_LINK : WASI_FILETYPE_REGULAR_FILE));
  dv.setBigUint64(ptr + 24, BigInt(st.nlink ?? 1), true); // nlink
  dv.setBigUint64(ptr + 32, BigInt(st.size ?? 0), true); // size
  // atim, mtim, ctim (ns). The kernel's stat gives seconds + sub-second ns;
  // MemFS keeps no ctime (it reads as the mtime).
  const mtim = nsTime(st.mtime, st.mtimeNsec);
  dv.setBigUint64(ptr + 40, st.atime != null ? nsTime(st.atime, st.atimeNsec) : mtim, true);
  dv.setBigUint64(ptr + 48, mtim, true);
  dv.setBigUint64(ptr + 56, mtim, true);
}

/** seconds (possibly fractional) + ns part → u64 ns since the epoch. */
function nsTime(sec, nsec) {
  if (!Number.isFinite(sec)) return 0n;
  if (!Number.isInteger(sec)) return BigInt.asUintN(64, BigInt(Math.round(sec * 1e9)));
  return BigInt.asUintN(64, BigInt(sec) * 1000000000n + BigInt(nsec ?? 0));
}

function concat(chunks) {
  if (chunks.length === 1) return chunks[0];
  let len = 0; for (const c of chunks) len += c.length;
  const out = new Uint8Array(len); let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out;
}

export { createWasiShim, WasiExit, toWasiErrno };
