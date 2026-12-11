// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// The single-process FS_PENDING dispatcher: one guest process over one MemFS,
// no pipes, no fork. A small stand-in for runners/riscv/host/fs-dispatch.mjs
// (the shipped host's dispatcher, which serves every process, pipe, mount and
// device). test/run.mjs uses it, and the catalog's conformance runner vendors
// it verbatim, with the files it imports, at each nano release. So it imports
// only small dependency-free modules, by relative path, and takes everything
// else (the instance, the layout, the MemFS) from its caller.
//
//   const fs = createHarnessFs({ X, memory, vmPtr, memfs, layout });
//   if (status === STATUS_FS_PENDING) fs.processFsRequest();

import { vectoredIo, iovTotal } from "../../runners/riscv/host/vectored.mjs";
import { applyUtimens } from "../../runners/riscv/host/utimens.mjs";
import { statfsOf, writeStatfs } from "../../runners/riscv/host/statfs.mjs";

export const FD_TYPE_NONE = 0, FD_TYPE_STDIN = 1, FD_TYPE_STDOUT = 2, FD_TYPE_STDERR = 3,
  FD_TYPE_FILE = 4, FD_TYPE_DIR = 5, FD_TYPE_PIPE = 6;

// Syscall numbers (RISC-V Linux) the guest forwards
export const SYS_GETCWD = 17, SYS_MKDIRAT = 34, SYS_UNLINKAT = 35,
  SYS_FACCESSAT = 48, SYS_FCHMODAT = 53, SYS_OPENAT = 56, SYS_CLOSE = 57,
  SYS_GETDENTS64 = 61, SYS_LSEEK = 62, SYS_READ = 63,
  SYS_WRITE = 64, SYS_READV = 65, SYS_WRITEV = 66, SYS_PREAD64 = 67, SYS_PWRITE64 = 68, SYS_PREADV = 69, SYS_PWRITEV = 70,
  SYS_READLINKAT = 78, SYS_NEWFSTATAT = 79, SYS_FSTAT = 80,
  SYS_UTIMENSAT = 88, SYS_RENAMEAT2 = 276, SYS_STATX = 291,
  SYS_DUP3 = 24, SYS_FCNTL = 25, SYS_CHDIR = 49, SYS_MMAP = 222,
  SYS_SYMLINKAT = 36, SYS_LINKAT = 37, SYS_TRUNCATE = 45, SYS_FTRUNCATE = 46, SYS_FCHMOD = 52,
  SYS_STATFS = 43, SYS_FSTATFS = 44, SYS_FCHOWNAT = 54;

const FS_NAMES = { 17: "getcwd", 34: "mkdirat", 35: "unlinkat", 48: "faccessat", 56: "openat", 57: "close", 61: "getdents64", 62: "lseek", 63: "read", 64: "write", 67: "pread64", 68: "pwrite64", 69: "preadv", 78: "readlinkat", 79: "newfstatat", 80: "fstat", 88: "utimensat", 276: "renameat2", 291: "statx" };

/**
 * @param {object} ctx
 * @param {any} ctx.X - the instance's exports
 * @param {WebAssembly.Memory} ctx.memory
 * @param {number} ctx.vmPtr
 * @param {any} ctx.memfs - a kernel MemFS
 * @param {{ VM: any, FD_ENTRY: any, FS_REQUEST: any, CWD_SIZE: number, MAX_FDS: number }} ctx.layout - vm-layout.generated.mjs
 * @param {(count: number) => Uint8Array | null} [ctx.readStdin] - a forwarded stdin read: its bytes, or null at EOF
 * @param {(msg: string) => void} [ctx.log] - diagnostics (unhandled syscalls; paths with `trace`)
 * @param {boolean} [ctx.trace]
 */
export function createHarnessFs({ X, memory, vmPtr, memfs, layout, readStdin = () => null, log = () => {}, trace = false }) {
  const { VM, FD_ENTRY, FS_REQUEST, CWD_SIZE, MAX_FDS } = layout;
  const FD_TABLE_OFF = VM.fd_table;
  const ramPtr = X.vm_ram_ptr(vmPtr);
  const ramSize = X.vm_ram_size(vmPtr);
  const A0 = VM.x + 10 * 8;

  function fdRead(dv, gfd) {
    const o = vmPtr + FD_TABLE_OFF + gfd * FD_ENTRY.size;
    return {
      fd_type: dv.getInt32(o + FD_ENTRY.fd_type, true),
      host_fd: dv.getInt32(o + FD_ENTRY.host_fd, true),
      dev: dv.getInt32(o + FD_ENTRY.dev, true),
      flags: dv.getInt32(o + FD_ENTRY.flags, true),
    };
  }

  // dev: FdEntry.dev (FD_DEV_*); this harness answers device I/O itself, so 0.
  function fdWrite(dv, gfd, fd_type, host_fd, dev, flags) {
    const o = vmPtr + FD_TABLE_OFF + gfd * FD_ENTRY.size;
    dv.setInt32(o + FD_ENTRY.fd_type, fd_type, true);
    dv.setInt32(o + FD_ENTRY.host_fd, host_fd, true);
    dv.setInt32(o + FD_ENTRY.dev, dev, true);
    dv.setInt32(o + FD_ENTRY.dev + 4, 0, true); // reserved
    dv.setInt32(o + FD_ENTRY.flags, flags, true);
    dv.setInt32(o + FD_ENTRY.fd_flags, (flags & 0x80000) ? 1 : 0, true); // FD_CLOEXEC from O_CLOEXEC
  }

  function fdClear(dv, gfd) {
    fdWrite(dv, gfd, FD_TYPE_NONE, -1, 0, 0);
  }

  function fdAlloc(dv) {
    for (let i = 0; i < MAX_FDS; i++) { // the lowest free fd (POSIX)
      if (dv.getInt32(vmPtr + FD_TABLE_OFF + i * FD_ENTRY.size + FD_ENTRY.fd_type, true) === FD_TYPE_NONE) return i;
    }
    return -24; // EMFILE
  }

  // FILE/DIR fds share an open-file description (memfs.openFiles[host_fd]) with
  // their dups: the offset and status flags live there, not in the fd entry.
  function fdDesc(fe) {
    return (fe.fd_type === FD_TYPE_FILE || fe.fd_type === FD_TYPE_DIR) && fe.host_fd >= 0
      ? memfs.openFiles.get(fe.host_fd) || null
      : null;
  }

  // Close the host file behind (type, hostFd) once no fd in the table uses it.
  function releaseHost(dv, fdType, hostFd) {
    if (hostFd < 0 || (fdType !== FD_TYPE_FILE && fdType !== FD_TYPE_DIR)) return;
    for (let i = 0; i < MAX_FDS; i++) {
      const fe = fdRead(dv, i);
      if ((fe.fd_type === FD_TYPE_FILE || fe.fd_type === FD_TYPE_DIR) && fe.host_fd === hostFd) return;
    }
    memfs.close(hostFd);
  }

  // The cwd from the Vm struct (CWD_SIZE bytes, NUL-terminated)
  function readCwd() {
    const cwdBytes = new Uint8Array(memory.buffer, vmPtr + VM.cwd, CWD_SIZE);
    let end = 0;
    while (end < CWD_SIZE && cwdBytes[end] !== 0) end++;
    return new TextDecoder().decode(cwdBytes.subarray(0, end)) || "/";
  }

  // A relative path is taken from the dirfd's directory (the cwd for
  // AT_FDCWD). A negative errno for a bad dirfd.
  function resolvePath(path, dirfd = -100) {
    if (!path) return readCwd();
    let base = "";
    if (!path.startsWith("/")) {
      if (dirfd === -100) base = readCwd();
      else {
        if (dirfd < 0 || dirfd >= MAX_FDS) return -9;
        const fe = fdRead(new DataView(memory.buffer), dirfd);
        if (fe.fd_type !== FD_TYPE_DIR) return fe.fd_type === FD_TYPE_NONE ? -9 : -20;
        const desc = fdDesc(fe);
        if (!desc) return -9;
        base = memfs._pathOf(desc.node);
      }
    }
    return "/" + (base + "/" + path).split("/").filter((s) => s && s !== ".").join("/");
  }

  function setA0(dv, value) {
    dv.setBigInt64(vmPtr + A0, BigInt(value), true);
  }

  /** The pending request, decoded: numbers, the paths as the guest gave them, and resolved. */
  function request() {
    const reqPtr = X.vm_fs_request_ptr(vmPtr);
    const dv = new DataView(memory.buffer);
    const syscallNr = dv.getInt32(reqPtr + FS_REQUEST.syscall_nr, true);
    const gfd = dv.getInt32(reqPtr + FS_REQUEST.fd, true); // guest fd or dirfd
    const arg1 = Number(dv.getBigInt64(reqPtr + FS_REQUEST.arg1, true));
    const arg2 = Number(dv.getBigInt64(reqPtr + FS_REQUEST.arg2, true));
    const arg3 = Number(dv.getBigInt64(reqPtr + FS_REQUEST.arg3, true));
    const bufPtr = dv.getUint32(reqPtr + FS_REQUEST.buf_ptr, true); // guest buffer addr
    const bufLen = dv.getUint32(reqPtr + FS_REQUEST.buf_len, true);
    // The NUL-terminated paths (PATH_MAX buffers)
    const readPath = (ptr, cap) => {
      const b = new Uint8Array(memory.buffer, ptr, cap);
      let e = 0; while (e < cap && b[e] !== 0) e++;
      return e > 0 ? new TextDecoder().decode(b.slice(0, e)) : "";
    };
    const rawPath = readPath(X.vm_fs_path_ptr(), X.vm_fs_path_cap());
    const rawPath2 = readPath(X.vm_fs_path2_ptr(), X.vm_fs_path_cap());
    // *at() syscalls resolve relative paths against their dirfd (the fd field).
    const atCall = [SYS_OPENAT, SYS_NEWFSTATAT, SYS_READLINKAT, SYS_MKDIRAT, SYS_UNLINKAT,
      SYS_FACCESSAT, SYS_FCHMODAT, SYS_FCHOWNAT, SYS_UTIMENSAT, SYS_STATX, SYS_RENAMEAT2, SYS_LINKAT, SYS_SYMLINKAT, SYS_TRUNCATE].includes(syscallNr);
    const path = resolvePath(rawPath, atCall ? gfd : -100);
    const path2 = (syscallNr === SYS_RENAMEAT2 || syscallNr === SYS_LINKAT) && rawPath2 ? resolvePath(rawPath2, arg1) : "";
    return { syscallNr, gfd, arg1, arg2, arg3, bufPtr, bufLen, rawPath, rawPath2, path, path2, atCall };
  }

  /** Answer the pending request: a0 = the result, status = OK. Returns its syscall number. */
  function processFsRequest() {
    const dv = new DataView(memory.buffer);
    const { syscallNr, gfd, arg1, arg2, bufPtr, bufLen, rawPath, rawPath2, path, path2, atCall } = request();
    let result = 0;

    if (trace && (syscallNr === SYS_OPENAT || syscallNr === SYS_STATX)) {
      log(`  [fs] ${FS_NAMES[syscallNr] || `?${syscallNr}`} path="${path}"`);
    }

    if (atCall && typeof path === "number") {
      setA0(dv, path);
      dv.setInt32(vmPtr + VM.status, 0, true);
      return syscallNr;
    }

    switch (syscallNr) {

      case SYS_OPENAT: {
        const flags = arg1;
        const mode = arg2;
        const hostFd = memfs.open(path, flags, mode);
        if (hostFd < 0) {
          result = hostFd; // error
        } else {
          const newGfd = fdAlloc(dv);
          if (newGfd < 0) {
            memfs.close(hostFd);
            result = newGfd;
          } else {
            const entry = memfs.openFiles.get(hostFd);
            const fdType = (entry && entry.node.isDir) ? FD_TYPE_DIR : FD_TYPE_FILE;
            fdWrite(dv, newGfd, fdType, hostFd, 0, flags);
            result = newGfd;
          }
        }
        break;
      }

      case SYS_CLOSE: {
        if (gfd < 0 || gfd >= MAX_FDS) { result = -9; break; }
        const fe = fdRead(dv, gfd);
        if (fe.fd_type === FD_TYPE_NONE) { result = -9; break; }
        fdClear(dv, gfd);
        releaseHost(dv, fe.fd_type, fe.host_fd); // only if no dup still uses it
        result = 0;
        break;
      }

      case SYS_DUP3: {
        // dup3 replaced fd gfd, which held (arg1 = type, arg2 = host_fd).
        releaseHost(dv, arg1, arg2);
        result = gfd;
        break;
      }

      case SYS_FCNTL: {
        // F_SETFL on a FILE/DIR fd → update the shared description's status flags.
        const desc = gfd >= 0 && gfd < MAX_FDS ? fdDesc(fdRead(dv, gfd)) : null;
        const MASK = 0x400 | 0x800 | 0x2000 | 0x4000 | 0x40000;
        if (desc && arg1 === 4) desc.flags = (desc.flags & ~MASK) | (arg2 & MASK);
        result = 0;
        break;
      }

      case SYS_CHDIR: {
        const node = rawPath && typeof path === "string" ? memfs.resolve(path, true) : null;
        if (!node) { result = typeof path === "number" ? path : -2; break; }
        if (!node.isDir) { result = -20; break; }
        const canon = new TextEncoder().encode(memfs._pathOf(node));
        if (canon.length >= CWD_SIZE) { result = -36; break; }
        const cwd = new Uint8Array(memory.buffer, vmPtr + VM.cwd, CWD_SIZE);
        cwd.fill(0);
        cwd.set(canon);
        result = 0;
        break;
      }

      case SYS_MMAP: {
        // Populate a file-backed mapping: bufLen bytes of the file at offset
        // arg2 into guest arg1; a0 = the mapping address.
        const desc = gfd >= 0 && gfd < MAX_FDS ? fdDesc(fdRead(dv, gfd)) : null;
        if (!desc || !desc.node.isFile) { result = -19; break; }
        const n = memfs.pread(fdRead(dv, gfd).host_fd, memory, ramPtr + arg1, bufLen, arg2);
        result = n < 0 ? n : arg1;
        break;
      }

      case SYS_LSEEK: {
        if (gfd < 0 || gfd >= MAX_FDS) { result = -9; break; }
        const fe = fdRead(dv, gfd);
        if (fe.fd_type === FD_TYPE_NONE) { result = -9; break; }
        const desc = fdDesc(fe);
        if (!desc) { result = -29; break; } // ESPIPE
        const offset = arg1;
        const whence = arg2;
        let newOff;
        if (whence === 0) {        // SEEK_SET
          newOff = offset;
        } else if (whence === 1) { // SEEK_CUR
          newOff = desc.offset + offset;
        } else if (whence === 2) { // SEEK_END
          const sz = memfs.lseekSize(fe.host_fd);
          newOff = (sz < 0 ? 0 : sz) + offset;
        } else {
          result = -22; break;
        }
        if (newOff < 0) { result = -22; break; }
        desc.offset = newOff;
        result = newOff;
        break;
      }

      case SYS_READ: {
        if (gfd < 0 || gfd >= MAX_FDS) { result = -9; break; }
        const fe = fdRead(dv, gfd);
        // stdin → the caller's input, then EOF
        if (fe.fd_type === FD_TYPE_STDIN) {
          const bytes = readStdin(bufLen || arg1);
          if (bytes && bytes.length) new Uint8Array(memory.buffer).set(bytes, ramPtr + bufPtr);
          result = bytes ? bytes.length : 0;
          break;
        }
        // pipe → EOF (no pipe buffer implemented)
        if (fe.fd_type === FD_TYPE_PIPE) { result = 0; break; }
        if (fe.fd_type !== FD_TYPE_FILE && fe.fd_type !== FD_TYPE_DIR) { result = -9; break; }
        const count = bufLen || arg1;
        const desc = fdDesc(fe);
        if (!desc) { result = -9; break; }
        const n = memfs.pread(fe.host_fd, memory, ramPtr + bufPtr, count, desc.offset);
        if (n > 0) desc.offset += n;
        result = n;
        break;
      }

      case SYS_PREAD64: {
        // read at an explicit offset (arg2), the fd's offset untouched
        if (gfd < 0 || gfd >= MAX_FDS) { result = -9; break; }
        const fe = fdRead(dv, gfd);
        if (fe.fd_type !== FD_TYPE_FILE) { result = -9; break; }
        result = memfs.pread(fe.host_fd, memory, ramPtr + bufPtr, bufLen || arg1, arg2);
        break;
      }

      case SYS_PWRITE64: {
        // write at an explicit offset (arg2), the fd's offset untouched
        if (gfd < 0 || gfd >= MAX_FDS) { result = -9; break; }
        const fe = fdRead(dv, gfd);
        if (fe.fd_type !== FD_TYPE_FILE) { result = -9; break; }
        result = memfs.pwrite(fe.host_fd, memory, ramPtr + bufPtr, bufLen || arg1, arg2);
        break;
      }

      // Vectored I/O: the whole iovec array (bufPtr, arg1 = iovcnt, arg2 = offset).
      case SYS_READV:
      case SYS_PREADV:
      case SYS_WRITEV:
      case SYS_PWRITEV: {
        if (gfd < 0 || gfd >= MAX_FDS) { result = -9; break; }
        const fe = fdRead(dv, gfd);
        const write = syscallNr === SYS_WRITEV || syscallNr === SYS_PWRITEV;
        const positional = syscallNr === SYS_PREADV || syscallNr === SYS_PWRITEV;
        // pipe write: accept and discard (this harness has no pipe buffer)
        if (fe.fd_type === FD_TYPE_PIPE && write) { result = iovTotal(dv, ramPtr, bufPtr, arg1); break; }
        if (fe.fd_type !== FD_TYPE_FILE) { result = -9; break; }
        const desc = fdDesc(fe);
        if (!desc) { result = -9; break; }
        let off = positional ? arg2 : desc.offset;
        if (write && !positional && (desc.flags & 0x400)) { const sz = memfs.lseekSize(fe.host_fd); if (sz >= 0) off = sz; }
        result = vectoredIo(dv, ramPtr, bufPtr, arg1, off, write
          ? (p, len, o) => memfs.pwrite(fe.host_fd, memory, p, len, o)
          : (p, len, o) => memfs.pread(fe.host_fd, memory, p, len, o));
        if (result > 0 && !positional) desc.offset = off + result;
        break;
      }

      case SYS_WRITE: {
        if (gfd < 0 || gfd >= MAX_FDS) { result = -9; break; }
        const fe = fdRead(dv, gfd);
        // pipe write: accept and discard (no pipe buffer)
        if (fe.fd_type === FD_TYPE_PIPE) { result = bufLen || arg1; break; }
        if (fe.fd_type !== FD_TYPE_FILE) { result = -9; break; }
        const count = bufLen || arg1;
        const desc = fdDesc(fe);
        if (!desc) { result = -9; break; }
        // O_APPEND (a description flag): seek to end before writing
        let writeOff = desc.offset;
        if (desc.flags & 0x400) {
          const sz = memfs.lseekSize(fe.host_fd);
          if (sz >= 0) writeOff = sz;
        }
        const n = memfs.pwrite(fe.host_fd, memory, ramPtr + bufPtr, count, writeOff);
        if (n > 0) desc.offset = writeOff + n;
        result = n;
        break;
      }

      case SYS_GETDENTS64: {
        if (gfd < 0 || gfd >= MAX_FDS) { result = -9; break; }
        const fe = fdRead(dv, gfd);
        if (fe.fd_type !== FD_TYPE_DIR) { result = -20; break; }
        const desc = fdDesc(fe);
        if (!desc) { result = -9; break; }
        const r = memfs.getdents(fe.host_fd, memory, ramPtr + arg1, arg2, desc.offset);
        if (typeof r === "object") {
          result = r.bytes;
          desc.offset = r.nextCookie;
        } else {
          result = r; // error or 0 (EOF via empty bytes)
        }
        break;
      }

      case SYS_FSTAT: {
        if (gfd < 0 || gfd >= MAX_FDS) { result = -9; break; }
        const fe = fdRead(dv, gfd);
        const statBufPhys = ramPtr + (arg1 >>> 0);
        // stdin/stdout/stderr → character device stat
        if (fe.fd_type >= FD_TYPE_STDIN && fe.fd_type <= FD_TYPE_STDERR) {
          result = memfs._writeCharDevStat(memory, statBufPhys);
        } else if (fe.fd_type === FD_TYPE_FILE || fe.fd_type === FD_TYPE_DIR) {
          result = memfs.fstat(fe.host_fd, memory, statBufPhys);
        } else {
          result = -9;
        }
        break;
      }

      case SYS_NEWFSTATAT:
        result = memfs.stat(path, memory, ramPtr + (arg1 >>> 0), arg2);
        break;

      case SYS_READLINKAT:
        result = memfs.readlink(path, memory, ramPtr + (arg1 >>> 0), arg2);
        break;

      case SYS_MKDIRAT:
        result = memfs.mkdir(path, arg1);
        break;

      case SYS_UNLINKAT:
        result = memfs.unlink(path, arg1);
        break;

      case SYS_FACCESSAT:
        result = memfs.access(path);
        break;

      case SYS_FCHMODAT:
        result = rawPath ? memfs.chmod(path, arg1) : -2;
        break;

      case SYS_RENAMEAT2:
        result = memfs.rename(path, path2);
        break;

      // Mirrors runners/riscv/host/fs-dispatch.mjs (one MemFS here: no mounts).
      case SYS_FCHOWNAT: {
        if (!rawPath && (arg1 & 0x1000)) { result = 0; break; }
        result = rawPath && memfs.resolve(path, !(arg1 & 0x100)) ? 0 : -2;
        break;
      }

      case SYS_STATFS:
      case SYS_FSTATFS: {
        const bufG = arg1 >>> 0;
        if (bufG + 120 > ramSize) { result = -14; break; }
        let info;
        if (syscallNr === SYS_STATFS) {
          const a = rawPath ? memfs.access(path) : -2;
          if (a < 0) { result = a; break; }
          info = statfsOf(memfs);
        } else {
          const fe = fdRead(dv, gfd);
          if (fe.fd_type === FD_TYPE_FILE || fe.fd_type === FD_TYPE_DIR) info = statfsOf(memfs);
          else if (fe.fd_type === FD_TYPE_PIPE) info = { type: 0x50495045 };
          else if (fe.fd_type >= FD_TYPE_STDIN && fe.fd_type <= FD_TYPE_STDERR) info = { type: 0x1cd1 };
          else info = { type: 0x09041934 };
        }
        writeStatfs(memory, ramPtr + bufG, info);
        result = 0;
        break;
      }

      case 129: { // kill(pid ≠ self): this harness runs one process
        // Its own group (0, -pid) is itself; -1 (everyone but init and me) and other pids: none.
        const me = dv.getInt32(vmPtr + VM.pid, true) || 1;
        if (arg1 === 0 || arg1 === -me) {
          if (arg2) X.vm_raise_signal_info(vmPtr, arg2, 0, me, 0);
          result = 0;
        } else result = -3;
        break;
      }

      // Process groups (mirrors runners/riscv/host/tty-device.mjs for one process,
      // which leads its own group and session).
      case 154: case 155: case 156: case 157: {
        const me = dv.getInt32(vmPtr + VM.pid, true) || 1;
        const pid = arg1 === 0 ? me : arg1;
        if (syscallNr === 157) result = -1;              // setsid: a group leader already (EPERM)
        else if (syscallNr === 154) {                     // setpgid: a session leader can't move (EPERM)
          result = (arg2 === 0 ? pid : arg2) < 0 ? -22 : pid !== me ? -3 : -1;
        } else result = pid === me ? me : -3;             // getpgid / getsid: itself, or ESRCH
        break;
      }

      case 29: { // ioctl the guest forwards: FIONREAD on a file (no tty, no pipes here)
        if (arg1 !== 0x541B) { result = -25; break; }
        const fe = gfd >= 0 && gfd < MAX_FDS ? fdRead(dv, gfd) : null;
        const desc = fe && fdDesc(fe);
        const n = desc ? Math.max(0, desc.node.size - desc.offset) : 0;
        if ((arg2 >>> 0) + 4 > ramSize) { result = -14; break; }
        dv.setInt32(ramPtr + (arg2 >>> 0), n, true);
        result = 0;
        break;
      }

      case SYS_UTIMENSAT: {
        // Mirrors runners/riscv/host/fs-dispatch.mjs (arg1 = times, arg2 = flags).
        if (arg2 & ~0x1100) { result = -22; break; }
        let node;
        if (!rawPath) {
          const fe = gfd >= 0 && gfd < MAX_FDS ? fdRead(dv, gfd) : null;
          const desc = fe && fdDesc(fe);
          if (!desc) { result = gfd === -100 ? -2 : -9; break; }
          node = desc.node;
        } else {
          node = memfs.resolve(path, !(arg2 & 0x100));
          if (!node) { result = -2; break; }
        }
        result = applyUtimens(dv, arg1 ? ramPtr + (arg1 >>> 0) : -1, node);
        break;
      }

      case SYS_TRUNCATE:
        result = rawPath ? memfs.truncate(path, arg1) : -2;
        break;

      case SYS_FTRUNCATE: {
        const fe = gfd >= 0 && gfd < MAX_FDS ? fdRead(dv, gfd) : null;
        if (!fe || fe.fd_type === FD_TYPE_NONE) { result = -9; break; }
        const desc = fdDesc(fe);
        if (!desc || !desc.node.isFile || (desc.flags & 3) === 0) { result = -22; break; }
        result = memfs.ftruncate(fe.host_fd, arg1);
        break;
      }

      case SYS_FCHMOD: {
        const fe = gfd >= 0 && gfd < MAX_FDS ? fdRead(dv, gfd) : null;
        if (!fe || fe.fd_type === FD_TYPE_NONE) { result = -9; break; }
        const desc = fdDesc(fe);
        if (desc) desc.node.mode = (desc.node.mode & ~0o7777) | (arg1 & 0o7777);
        result = 0;
        break;
      }

      case SYS_LINKAT: {
        if (!rawPath || !rawPath2) { result = -2; break; }
        if (typeof path2 === "number") { result = path2; break; }
        let src = path;
        if (arg2 & 0x400) { const real = memfs.realpath(path); if (typeof real === "number") { result = real; break; } src = real; }
        result = memfs.link(src, path2);
        break;
      }

      case SYS_SYMLINKAT:
        result = !rawPath || !rawPath2 ? -2 : memfs.symlink(path, rawPath2);
        break;

      case SYS_STATX: // arg1 = flags, arg2 = statxbuf guest addr
        result = memfs.statx(path, memory, ramPtr + (arg2 >>> 0), arg1);
        break;

      case 260: case 95: // wait4 / waitid: this harness runs one process, so no children
        result = -10;
        break;

      default:
        log(`  [fs] unhandled syscall ${syscallNr} – returning -38 (ENOSYS)`);
        result = -38;
        break;
    }

    setA0(dv, result);
    dv.setInt32(vmPtr + VM.status, 0, true); // STATUS_OK
    return syscallNr;
  }

  return { request, processFsRequest, fdRead, fdWrite, fdClear, fdAlloc, fdDesc, resolvePath, readCwd, setA0, ramPtr, ramSize };
}
