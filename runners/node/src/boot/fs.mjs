// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

// nodert/src/boot/fs.mjs — a bus-backed `fs` module (M0). Covers the sync +
// promise + simple callback surface the M0 corpus and module resolution use.
// Upstream lib/fs.js runs verbatim in M1 (needs the full fs binding + streams).
// All I/O flows through the sync Syscall Bus plane. Divergence: DIV-FS-M0.

const O_RDONLY = 0, O_WRONLY = 1, O_RDWR = 2, O_CREAT = 0x40, O_TRUNC = 0x200, O_APPEND = 0x400, O_EXCL = 0x80;

// Node-shaped errors: `code`, negative `errno`, `syscall`, `path` and the
// "ENOENT: no such file or directory, open '/x'" message libraries match on.
const ERRNO = { EPERM: 1, ENOENT: 2, EIO: 5, EBADF: 9, EAGAIN: 11, EACCES: 13, EEXIST: 17, EXDEV: 18, ENOTDIR: 20,
  EISDIR: 21, EINVAL: 22, EMFILE: 24, ENOSPC: 28, EROFS: 30, ENAMETOOLONG: 36, ENOSYS: 38, ENOTEMPTY: 39, ELOOP: 40 };
const DESC = { EPERM: "operation not permitted", ENOENT: "no such file or directory", EIO: "i/o error",
  EBADF: "bad file descriptor", EAGAIN: "resource temporarily unavailable", EACCES: "permission denied",
  EEXIST: "file already exists", EXDEV: "cross-device link not permitted", ENOTDIR: "not a directory",
  EISDIR: "illegal operation on a directory", EINVAL: "invalid argument", EMFILE: "too many open files",
  ENOSPC: "no space left on device", EROFS: "read-only file system", ENAMETOOLONG: "name too long",
  ENOSYS: "function not implemented", ENOTEMPTY: "directory not empty", ELOOP: "too many symbolic links encountered" };
const SYSCALL = { "fs.open": "open", "fs.read": "read", "fs.write": "write", "fs.close": "close", "fs.stat": "stat",
  "fs.lstat": "lstat", "fs.readdir": "scandir", "fs.mkdir": "mkdir", "fs.unlink": "unlink", "fs.rename": "rename",
  "fs.symlink": "symlink", "fs.readlink": "readlink", "fs.realpath": "realpath", "fs.link": "link",
  "fs.truncate": "open", "fs.chmod": "chmod", "fs.utimes": "utime", "fs.copyfile": "copyfile", "fs.access": "access" };
function nodeError(code, syscall, path, dest) {
  const e = new Error(`${code}: ${DESC[code] ?? "unknown error"}, ${syscall}${path !== undefined ? ` '${path}'` : ""}${dest !== undefined ? ` -> '${dest}'` : ""}`);
  e.code = code;
  e.errno = -(ERRNO[code] ?? 0);
  e.syscall = syscall;
  if (path !== undefined) e.path = path;
  if (dest !== undefined) e.dest = dest;
  return e;
}

/** Resolve `p` against `cwd` and fold "." / ".." (POSIX, like path.resolve). */
function resolvePath(cwd, p) {
  const parts = [];
  for (const seg of (p.startsWith("/") ? p : cwd + "/" + p).split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") parts.pop(); else parts.push(seg);
  }
  return "/" + parts.join("/");
}

function makeFsModule({ sync: rawSync, busAsync, Buffer, EventEmitter, cwd = () => "/", requireStream = null }) {
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  // Every bus call made here resolves relative paths against the process cwd
  // (the bus speaks absolute paths) and throws Node-shaped errors that name
  // the path as the caller wrote it.
  const sync = (op, args = {}) => {
    const call = { ...args };
    if (typeof call.path === "string") call.path = resolvePath(cwd(), call.path);
    if (typeof call.path2 === "string") call.path2 = resolvePath(cwd(), call.path2);
    try { return rawSync(op, call); } catch (e) {
      if (!e || typeof e.code !== "string" || !ERRNO[e.code]) throw e;
      const syscall = op === "fs.unlink" && args.flags & 0x200 ? "rmdir" : (SYSCALL[op] ?? op);
      const twoPath = op === "fs.rename" || op === "fs.link" || op === "fs.copyfile";
      throw nodeError(e.code, syscall, args.path ?? args.target, twoPath || op === "fs.symlink" ? (op === "fs.symlink" ? args.path : args.path2) : undefined);
    }
  };

  // fs.watch over the Kernel watch events (async plane). Returns an FSWatcher
  // (EventEmitter) emitting ('rename'|'change', filename). Coalescing happens
  // in the Kernel WatchRegistry (spec §6.1).
  const Emitter = EventEmitter;
  function watch(path, options, listener) {
    if (typeof options === "function") { listener = options; options = {}; }
    const w = new (Emitter || Object)();
    if (!Emitter) { w._l = []; w.on = (ev, fn) => (w._l.push([ev, fn]), w); w.emit = (ev, ...a) => w._l.forEach(([e, fn]) => e === ev && fn(...a)); w.close = () => {}; }
    if (listener) w.on("change", listener);
    let watchId = null, unsub = null, closed = false;
    if (busAsync) {
      globalThis.__nodert_ref?.(); // an FSWatcher keeps the loop alive (§10.4)
      busAsync.call("fs.watch", { path: String(path) }).then((r) => { watchId = r.watchId; }).catch((e) => w.emit("error", e));
      unsub = busAsync.onEvent((msg) => {
        if (msg.ev === "watch") {
          if (watchId != null && msg.watchId !== watchId) return;
          w.emit("change", msg.kind, msg.filename);
        }
      });
    }
    w.close = () => { if (closed) return; closed = true; globalThis.__nodert_unref?.(); unsub?.(); if (watchId != null && busAsync) busAsync.call("fs.unwatch", { watchId }).catch(() => {}); };
    return w;
  }
  function watchFile(path, options, listener) {
    // Poll-based watchFile over stat (M2 lean). Returns a no-op stopper via unwatchFile.
    const cb = typeof options === "function" ? options : listener;
    let prev = null;
    const timer = globalThis.setInterval(() => {
      let cur; try { cur = statSync(path); } catch { cur = { mtimeMs: 0, size: 0 }; }
      if (prev && (prev.mtimeMs !== cur.mtimeMs || prev.size !== cur.size)) cb?.(cur, prev);
      prev = cur;
    }, (typeof options === "object" ? options.interval : 0) || 100);
    if (timer.unref) timer.unref();
    watchFile._timers = watchFile._timers || new Map();
    watchFile._timers.set(String(path), timer);
  }
  function unwatchFile(path) { const t = watchFile._timers?.get(String(path)); if (t) globalThis.clearInterval(t); }

  const flagToInt = (flag) => {
    if (typeof flag === "number") return flag;
    switch (flag) {
      case "r": return O_RDONLY;
      case "r+": return O_RDWR;
      case "w": return O_WRONLY | O_CREAT | O_TRUNC;
      case "wx": return O_WRONLY | O_CREAT | O_TRUNC | O_EXCL;
      case "w+": return O_RDWR | O_CREAT | O_TRUNC;
      case "a": return O_WRONLY | O_CREAT | O_APPEND;
      case "a+": return O_RDWR | O_CREAT | O_APPEND;
      default: return O_RDONLY;
    }
  };

  const makeStats = (o) => ({
    dev: 1, ino: o.ino, mode: o.mode, nlink: o.nlink, uid: 0, gid: 0, rdev: 0,
    size: o.size, blksize: 4096, blocks: Math.ceil(o.size / 512),
    atimeMs: o.mtime * 1000, mtimeMs: o.mtime * 1000, ctimeMs: o.mtime * 1000, birthtimeMs: o.mtime * 1000,
    atime: new Date(o.mtime * 1000), mtime: new Date(o.mtime * 1000), ctime: new Date(o.mtime * 1000), birthtime: new Date(o.mtime * 1000),
    isFile: () => o.isFile, isDirectory: () => o.isDir, isSymbolicLink: () => o.isSymlink,
    isBlockDevice: () => false, isCharacterDevice: () => false, isFIFO: () => false, isSocket: () => false,
  });

  const readFileSync = (path, options) => {
    const encoding = typeof options === "string" ? options : options?.encoding;
    const fd = sync("fs.open", { path: String(path), flags: O_RDONLY }).fd;
    try {
      const st = sync("fs.stat", { path: String(path) });
      if (st.isDir) throw nodeError("EISDIR", "read");
      const out = new Uint8Array(st.size);
      let pos = 0;
      while (pos < st.size) {
        const r = sync("fs.read", { fd, len: st.size - pos, pos });
        if (r.bytes === 0) break;
        out.set(new Uint8Array(r.data), pos);
        pos += r.bytes;
      }
      const buf = Buffer.from(out.buffer);
      return encoding ? buf.toString(encoding) : buf;
    } finally { sync("fs.close", { fd }); }
  };

  const writeFileSync = (path, data, options) => {
    const flags = flagToInt((typeof options === "object" ? options?.flag : undefined) ?? "w");
    const encoding = typeof options === "string" ? options : options?.encoding;
    const bytes = typeof data === "string" ? (encoding && encoding !== "utf8" && encoding !== "utf-8" ? Buffer.from(data, encoding) : enc.encode(data))
      : (data instanceof Uint8Array ? data : new Uint8Array(data));
    const fd = sync("fs.open", { path: String(path), flags, mode: typeof options === "object" && options?.mode ? options.mode : 0o644 }).fd;
    try {
      // Bus writes are positional: O_APPEND starts at the current end of file.
      let pos = flags & O_APPEND ? sync("fs.stat", { path: String(path) }).size : 0;
      const start = pos;
      while (pos - start < bytes.length) { const r = sync("fs.write", { fd, data: bytes.subarray(pos - start), pos }); pos += r.bytes; if (r.bytes === 0) break; }
    } finally { sync("fs.close", { fd }); }
  };

  const appendFileSync = (path, data, options) =>
    writeFileSync(path, data, { flag: "a", ...(typeof options === "object" ? options : typeof options === "string" ? { encoding: options } : {}) });

  const existsSync = (path) => { try { sync("fs.access", { path: String(path) }); return true; } catch { return false; } };
  const statSync = (path) => makeStats(sync("fs.stat", { path: String(path) }));
  const lstatSync = (path) => makeStats(sync("fs.lstat", { path: String(path) }));
  const mkdirSync = (path, options) => {
    const recursive = options?.recursive;
    const p = String(path);
    if (recursive) {
      // Returns the first directory actually created (undefined if none), like Node.
      const parts = p.split("/").filter(Boolean);
      let cur = p.startsWith("/") ? "" : ".", first;
      for (const part of parts) {
        cur += "/" + part;
        try { sync("fs.mkdir", { path: cur, mode: options?.mode ?? 0o777 }); first ??= p.startsWith("/") ? cur : cur.slice(2); }
        catch (e) { if (e.code !== "EEXIST") throw e; }
      }
      return first;
    }
    sync("fs.mkdir", { path: p, mode: options?.mode ?? 0o777 });
  };
  const rmdirSync = (path) => sync("fs.unlink", { path: String(path), flags: 0x200 });
  const unlinkSync = (path) => sync("fs.unlink", { path: String(path) });
  const rmSync = (path, options) => { try { const st = statSync(path); if (st.isDirectory()) { for (const e of readdirSync(path)) rmSync(String(path) + "/" + e, options); rmdirSync(path); } else unlinkSync(path); } catch (e) { if (!options?.force) throw e; } };
  const renameSync = (a, b) => sync("fs.rename", { path: String(a), path2: String(b) });
  const readdirSync = (path, options) => {
    const names = sync("fs.readdir", { path: String(path) }).names;
    if (options?.withFileTypes) {
      return names.map((n) => {
        let st = null;
        try { st = sync("fs.lstat", { path: String(path) + "/" + n }); } catch {}
        return { name: n, parentPath: String(path), path: String(path),
          isFile: () => !!st?.isFile, isDirectory: () => !!st?.isDir, isSymbolicLink: () => !!st?.isSymlink,
          isBlockDevice: () => false, isCharacterDevice: () => false, isFIFO: () => false, isSocket: () => false };
      });
    }
    return names;
  };
  const realpathSync = (path) => sync("fs.realpath", { path: String(path) }).path;
  const readlinkSync = (path) => sync("fs.readlink", { path: String(path) }).target;
  const symlinkSync = (target, path) => sync("fs.symlink", { target: String(target), path: String(path) });
  const linkSync = (a, b) => sync("fs.link", { path: String(a), path2: String(b) });
  const chmodSync = (path, mode) => sync("fs.chmod", { path: String(path), mode });
  const copyFileSync = (src, dest) => writeFileSync(dest, readFileSync(src));
  const truncateSync = (path, len = 0) => sync("fs.truncate", { path: String(path), length: len });
  const toSec = (t) => (t instanceof Date ? t.getTime() / 1000 : Number(t));
  const utimesSync = (path, atime, mtime) => sync("fs.utimes", { path: String(path), atime: toSec(atime), mtime: toSec(mtime) });
  const accessSync = (path, mode) => { sync("fs.access", { path: String(path), mode }); };
  const mkdtempSync = (prefix) => {
    const abc = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    for (let tries = 0; tries < 100; tries++) {
      let suffix = "";
      for (let i = 0; i < 6; i++) suffix += abc[(Math.random() * abc.length) | 0];
      try { sync("fs.mkdir", { path: String(prefix) + suffix, mode: 0o700 }); return String(prefix) + suffix; }
      catch (e) { if (e.code !== "EEXIST") throw e; }
    }
    throw nodeError("EEXIST", "mkdtemp", String(prefix) + "XXXXXX");
  };

  // --- fd-based sync ops (open/read/write/close/fstat/ftruncate/fsync) ---
  // Real tools (tsc, esbuild) write output through an fd, not writeFileSync.
  // Backed by the Kernel fs.* fd ops; the shim tracks the current offset per fd
  // (the bus ops take an explicit position) and the path for fstat.
  const openFds = new Map(); // fd -> { path, flags, pos } | net device
  let netDevSeq = 0x40000000;
  const openSync = (path, flags = "r", mode = 0o666) => {
    const p = String(path);
    // /dev/__net__ — the host-brokered outbound HTTP device (Tier 1). Write the
    // "METHOD url\nHeaders\n\nbody" wire form, then read the framed HTTP/1.1
    // response until EOF; routed to the Kernel fetch bridge (incl.
    // nanoinfer.internal → the LLM bridge). Lets the nano-net-proxy run
    // unchanged on nodert. NOT a VFS file — synthetic fd, no fs.open.
    if (p === "/dev/__net__") {
      const fd = ++netDevSeq;
      openFds.set(fd, { device: "net", reqChunks: [], streamId: null, eof: false });
      return fd;
    }
    const fl = typeof flags === "number" ? flags : flagToInt(flags);
    const fd = sync("fs.open", { path: p, flags: fl, mode }).fd;
    let pos = 0;
    if (fl & O_APPEND) { try { pos = sync("fs.stat", { path: p }).size ?? 0; } catch { pos = 0; } }
    openFds.set(fd, { path: p, flags: fl, pos });
    return fd;
  };
  const closeSync = (fd) => {
    const e = openFds.get(fd);
    if (e && e.device === "net") { if (e.streamId != null && !e.eof) { try { sync("net.fetch_abort", { streamId: e.streamId }); } catch {} } openFds.delete(fd); return; }
    sync("fs.close", { fd }); openFds.delete(fd);
  };
  const writeSync = (fd, data, a, b, c) => {
    const e = openFds.get(fd);
    if (e && e.device === "net") {
      const u8 = typeof data === "string" ? enc.encode(data) : (data instanceof Uint8Array ? data : new Uint8Array(data.buffer ?? data));
      e.reqChunks.push(u8.slice()); // copy — the caller may reuse the buffer
      return u8.length;
    }
    let bytes, position;
    if (typeof data === "string") {
      // writeSync(fd, string[, position[, encoding]])
      bytes = enc.encode(data);
      position = typeof a === "number" ? a : null;
    } else {
      // writeSync(fd, buffer[, offset[, length[, position]]])
      const u8 = data instanceof Uint8Array ? data : new Uint8Array(data.buffer ?? data);
      const offset = typeof a === "number" ? a : 0;
      const length = typeof b === "number" ? b : u8.length - offset;
      bytes = u8.subarray(offset, offset + length);
      position = typeof c === "number" ? c : null;
    }
    const pos = position != null ? position : (e ? e.pos : 0);
    let written = 0;
    while (written < bytes.length) { const r = sync("fs.write", { fd, data: bytes.subarray(written), pos: pos + written }); if (!r.bytes) break; written += r.bytes; }
    if (position == null && e) e.pos += written;
    return written;
  };
  const readSync = (fd, buffer, offset = 0, length, position = null) => {
    const e = openFds.get(fd);
    const u8 = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer.buffer ?? buffer);
    const len = typeof length === "number" ? length : u8.length - offset;
    if (e && e.device === "net") {
      if (e.eof) return 0;
      if (e.streamId == null) {
        // First read: hand the accumulated request to the fetch bridge (blocks
        // on the sync plane until the response head is ready, like the VM).
        let total = 0; for (const c of e.reqChunks) total += c.length;
        const req = new Uint8Array(total); let o = 0; for (const c of e.reqChunks) { req.set(c, o); o += c.length; }
        e.streamId = sync("net.fetch_open_raw", { data: req.buffer.slice(req.byteOffset, req.byteOffset + req.byteLength) }).streamId;
      }
      const r = sync("net.fetch_read", { streamId: e.streamId, len });
      if (r.eof || !r.bytes) { e.eof = true; return 0; }
      u8.set(new Uint8Array(r.data), offset);
      return r.bytes;
    }
    const pos = position != null ? position : (e ? e.pos : 0);
    const r = sync("fs.read", { fd, len, pos });
    if (r.bytes) u8.set(new Uint8Array(r.data), offset);
    if (position == null && e) e.pos += r.bytes;
    return r.bytes;
  };
  const fstatSync = (fd) => { const e = openFds.get(fd); return makeStats(sync("fs.stat", { path: e ? e.path : "/" })); };
  const ftruncateSync = (fd, len = 0) => { const e = openFds.get(fd); if (e) sync("fs.truncate", { path: e.path, length: len }); };
  const fsyncSync = () => {};
  const fdatasyncSync = () => {};

  // Callback forms delegate to the sync ops on nextTick (M0 — real async I/O
  // over the async plane is M1). Faithful enough for module resolution + tests.
  const cb = (fn) => (...args) => {
    const callback = args.pop();
    queueMicrotask(() => { try { const v = fn(...args); callback(null, v); } catch (e) { callback(e); } });
  };

  // ---- streams, FileHandle, Dir, cp (v1.0 WS-5: DIV-FS-STREAMS) ----
  // Built on upstream `stream` (running verbatim) over the sync fd ops above.
  const stream = () => {
    if (!requireStream) throw nodeError("ERR_NODERT_UNSUPPORTED", "stream");
    return requireStream();
  };
  const toBuf = (chunk, encoding) => (typeof chunk === "string" ? Buffer.from(chunk, encoding || "utf8") : Buffer.from(chunk.buffer ?? chunk, chunk.byteOffset ?? 0, chunk.byteLength ?? chunk.length));

  let ReadStreamClass = null, WriteStreamClass = null;
  function streamClasses() {
    if (ReadStreamClass) return;
    const { Readable, Writable } = stream();
    ReadStreamClass = class ReadStream extends Readable {
      constructor(path, options) {
        const o = typeof options === "string" ? { encoding: options } : { ...(options || {}) };
        super({ highWaterMark: o.highWaterMark ?? 64 * 1024, encoding: o.encoding, emitClose: o.emitClose !== false, autoDestroy: true });
        this.path = path == null ? undefined : String(path);
        this.fd = o.fd ?? null;
        this.flags = o.flags ?? "r";
        this.mode = o.mode ?? 0o666;
        this.start = o.start;
        this.end = o.end ?? Infinity;
        this.pos = o.start;
        this.bytesRead = 0;
        this.autoClose = o.autoClose !== false;
        if (this.start !== undefined && this.start > this.end) throw nodeError("ERR_OUT_OF_RANGE", "createReadStream");
      }
      get pending() { return this.fd === null; }
      _construct(cb) {
        if (this.fd !== null) { queueMicrotask(() => { this.emit("open", this.fd); this.emit("ready"); }); return cb(); }
        try { this.fd = openSync(this.path, this.flags, this.mode); } catch (e) { return cb(e); }
        this.emit("open", this.fd);
        this.emit("ready");
        cb();
      }
      _read(n) {
        const remaining = this.end - (this.pos ?? this.bytesRead) + 1;
        const want = Math.max(0, Math.min(n, remaining));
        if (want === 0) { this.push(null); return; }
        const buf = Buffer.allocUnsafe(want);
        let got;
        try { got = readSync(this.fd, buf, 0, want, this.pos ?? null); } catch (e) { this.destroy(e); return; }
        if (got === 0) { this.push(null); return; }
        if (this.pos !== undefined) this.pos += got;
        this.bytesRead += got;
        this.push(got < want ? buf.subarray(0, got) : buf);
      }
      _destroy(err, cb) {
        if (this.fd !== null && this.autoClose) { try { closeSync(this.fd); } catch {} this.fd = null; }
        cb(err);
      }
      close(cb) { if (cb) this.once("close", cb); this.destroy(); }
    };
    WriteStreamClass = class WriteStream extends Writable {
      constructor(path, options) {
        const o = typeof options === "string" ? { encoding: options } : { ...(options || {}) };
        super({ highWaterMark: o.highWaterMark ?? 16 * 1024, decodeStrings: true, defaultEncoding: o.encoding || "utf8", emitClose: o.emitClose !== false, autoDestroy: true });
        this.path = path == null ? undefined : String(path);
        this.fd = o.fd ?? null;
        this.flags = o.flags ?? "w";
        this.mode = o.mode ?? 0o666;
        this.start = o.start;
        this.pos = o.start;
        this.bytesWritten = 0;
        this.autoClose = o.autoClose !== false;
      }
      get pending() { return this.fd === null; }
      _construct(cb) {
        if (this.fd !== null) { queueMicrotask(() => { this.emit("open", this.fd); this.emit("ready"); }); return cb(); }
        try { this.fd = openSync(this.path, this.flags, this.mode); } catch (e) { return cb(e); }
        this.emit("open", this.fd);
        this.emit("ready");
        cb();
      }
      _write(chunk, encoding, cb) {
        try {
          const b = toBuf(chunk, encoding);
          const n = writeSync(this.fd, b, 0, b.length, this.pos ?? null);
          if (this.pos !== undefined) this.pos += n;
          this.bytesWritten += n;
          cb();
        } catch (e) { cb(e); }
      }
      _destroy(err, cb) {
        if (this.fd !== null && this.autoClose) { try { closeSync(this.fd); } catch {} this.fd = null; }
        cb(err);
      }
      close(cb) {
        if (cb) { if (this.closed) { queueMicrotask(cb); return; } this.once("close", cb); }
        if (!this.writableEnded) this.end();
        else this.destroy();
      }
    };
  }
  const createReadStream = (path, options) => { streamClasses(); return new ReadStreamClass(path, options); };
  const createWriteStream = (path, options) => { streamClasses(); return new WriteStreamClass(path, options); };

  /** fs.promises.open → FileHandle */
  class FileHandle {
    constructor(fd) { this.fd = fd; }
    async read(buffer, offset, length, position) {
      if (buffer && !(buffer instanceof Uint8Array) && typeof buffer === "object") ({ buffer, offset, length, position } = buffer);
      buffer = buffer ?? Buffer.alloc(16384);
      offset = offset ?? 0;
      length = length ?? buffer.byteLength - offset;
      const bytesRead = readSync(this.fd, buffer, offset, length, position ?? null);
      return { bytesRead, buffer };
    }
    async write(data, offsetOrPos, lengthOrEnc, position) {
      if (typeof data === "string") {
        const b = Buffer.from(data, typeof lengthOrEnc === "string" ? lengthOrEnc : "utf8");
        const bytesWritten = writeSync(this.fd, b, 0, b.length, typeof offsetOrPos === "number" ? offsetOrPos : null);
        return { bytesWritten, buffer: data };
      }
      const off = offsetOrPos ?? 0;
      const len = typeof lengthOrEnc === "number" ? lengthOrEnc : data.byteLength - off;
      const bytesWritten = writeSync(this.fd, data, off, len, position ?? null);
      return { bytesWritten, buffer: data };
    }
    async readFile(options) {
      const enc = typeof options === "string" ? options : options?.encoding;
      const chunks = [];
      for (;;) { const b = Buffer.allocUnsafe(65536); const n = readSync(this.fd, b, 0, b.length, null); if (!n) break; chunks.push(b.subarray(0, n)); }
      const all = Buffer.concat(chunks);
      return enc ? all.toString(enc) : all;
    }
    async writeFile(data, options) {
      const b = toBuf(data, typeof options === "string" ? options : options?.encoding);
      let o = 0; while (o < b.length) o += writeSync(this.fd, b, o, b.length - o, null);
    }
    async appendFile(data, options) { return this.writeFile(data, options); }
    async stat() { return fstatSync(this.fd); }
    async truncate(len = 0) { return ftruncateSync(this.fd, len); }
    async sync() {}
    async datasync() {}
    async chmod() {}
    async close() { if (this.fd !== -1) { closeSync(this.fd); this.fd = -1; } }
    createReadStream(options) { return createReadStream(null, { ...(options || {}), fd: this.fd }); }
    createWriteStream(options) { return createWriteStream(null, { ...(options || {}), fd: this.fd }); }
    async [Symbol.asyncDispose]() { return this.close(); }
  }

  /** fs.opendir → Dir (sync + async reads, async iteration) */
  class Dir {
    constructor(path, entries) { this.path = path; this._entries = entries; this._closed = false; }
    readSync() { if (this._closed) throw nodeError("ERR_DIR_CLOSED", "read"); return this._entries.shift() ?? null; }
    read(cb) { const p = Promise.resolve().then(() => this.readSync()); if (cb) p.then((d) => cb(null, d), cb); else return p; }
    closeSync() { if (this._closed) throw nodeError("ERR_DIR_CLOSED", "close"); this._closed = true; }
    close(cb) { const p = Promise.resolve().then(() => this.closeSync()); if (cb) p.then(() => cb(null), cb); else return p; }
    async *[Symbol.asyncIterator]() { try { let d; while ((d = this.readSync())) yield d; } finally { if (!this._closed) this.closeSync(); } }
    *[Symbol.iterator]() { let d; while ((d = this.readSync())) yield d; }
  }
  const opendirSync = (path) => new Dir(String(path), readdirSync(path, { withFileTypes: true }));

  /** fs.cpSync(src, dest, { recursive, force, errorOnExist }) */
  const cpSync = (src, dest, options = {}) => {
    const st = lstatSync(src);
    if (st.isDirectory()) {
      if (!options.recursive) throw nodeError("ERR_FS_EISDIR", "cp", String(src));
      try { mkdirSync(dest, { recursive: true }); } catch (e) { if (e.code !== "EEXIST") throw e; }
      for (const name of readdirSync(src)) cpSync(`${src}/${name}`, `${dest}/${name}`, options);
      return;
    }
    if (st.isSymbolicLink()) { symlinkSync(readlinkSync(src), dest); return; }
    if (existsSync(dest)) {
      if (options.errorOnExist && options.force === false) throw nodeError("ERR_FS_CP_EEXIST", "cp", String(dest));
      if (options.force === false) return;
    }
    copyFileSync(src, dest);
  };

  const promises = {
    open: async (p, flags = "r", mode = 0o666) => new FileHandle(openSync(p, flags, mode)),
    opendir: async (p) => opendirSync(p),
    cp: async (s, d, o) => cpSync(s, d, o),
    readFile: async (p, o) => readFileSync(p, o),
    writeFile: async (p, d, o) => writeFileSync(p, d, o),
    appendFile: async (p, d, o) => appendFileSync(p, d, o),
    mkdir: async (p, o) => mkdirSync(p, o),
    rmdir: async (p) => rmdirSync(p),
    rm: async (p, o) => rmSync(p, o),
    unlink: async (p) => unlinkSync(p),
    rename: async (a, b) => renameSync(a, b),
    readdir: async (p, o) => readdirSync(p, o),
    stat: async (p) => statSync(p),
    lstat: async (p) => lstatSync(p),
    realpath: async (p) => realpathSync(p),
    readlink: async (p) => readlinkSync(p),
    symlink: async (t, p) => symlinkSync(t, p),
    link: async (a, b) => linkSync(a, b),
    chmod: async (p, m) => chmodSync(p, m),
    copyFile: async (s, d) => copyFileSync(s, d),
    access: async (p, mode) => accessSync(p, mode),
    truncate: async (p, len) => truncateSync(p, len),
    utimes: async (p, a, m) => utimesSync(p, a, m),
    mkdtemp: async (prefix) => mkdtempSync(prefix),
  };

  return {
    readFileSync, writeFileSync, appendFileSync, existsSync, statSync, lstatSync,
    mkdirSync, rmdirSync, rmSync, unlinkSync, renameSync, readdirSync, realpathSync,
    readlinkSync, symlinkSync, linkSync, chmodSync, copyFileSync,
    truncateSync, utimesSync, accessSync, mkdtempSync,
    truncate: cb(truncateSync), utimes: cb(utimesSync), mkdtemp: cb(mkdtempSync),
    openSync, closeSync, writeSync, readSync, fstatSync, ftruncateSync, fsyncSync, fdatasyncSync,
    open: cb(openSync), close: cb(closeSync), read: cb(readSync), write: cb(writeSync),
    fstat: cb(fstatSync), ftruncate: cb(ftruncateSync), fsync: cb(fsyncSync),
    readFile: cb(readFileSync), writeFile: cb(writeFileSync), appendFile: cb(appendFileSync),
    exists: (p, callback) => queueMicrotask(() => callback(existsSync(p))),
    stat: cb(statSync), lstat: cb(lstatSync), mkdir: cb(mkdirSync), rmdir: cb(rmdirSync),
    rm: cb(rmSync), unlink: cb(unlinkSync), rename: cb(renameSync), readdir: cb(readdirSync),
    realpath: cb(realpathSync), readlink: cb(readlinkSync), symlink: cb(symlinkSync),
    link: cb(linkSync), chmod: cb(chmodSync), copyFile: cb(copyFileSync),
    access: (p, mode, callback) => { const c = callback ?? mode; queueMicrotask(() => { try { sync("fs.access", { path: String(p) }); c(null); } catch (e) { c(e); } }); },
    watch, watchFile, unwatchFile,
    createReadStream, createWriteStream,
    get ReadStream() { streamClasses(); return ReadStreamClass; },
    get WriteStream() { streamClasses(); return WriteStreamClass; },
    opendirSync, opendir: (p, o, c) => { const callback = typeof o === "function" ? o : c; queueMicrotask(() => { try { callback(null, opendirSync(p)); } catch (e) { callback(e); } }); },
    Dir,
    cpSync, cp: (s, d, o, c) => { const callback = typeof o === "function" ? o : c; const opts = typeof o === "object" ? o : {}; queueMicrotask(() => { try { cpSync(s, d, opts); callback(null); } catch (e) { callback(e); } }); },
    promises,
    constants: { F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1, O_RDONLY, O_WRONLY, O_RDWR, O_CREAT, O_TRUNC, O_APPEND, O_EXCL },
  };
}

export { makeFsModule };
