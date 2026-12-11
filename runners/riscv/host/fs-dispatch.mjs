// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// NanoVM's FS_PENDING request dispatcher: the host side of every syscall the
// emulator forwards (files, pipes, fork/exec/wait, sockets, the sentinel
// devices). Installed on NanoVM.prototype by nanovm.mjs, so `this` is the VM.

import { vectoredIo, iovTotal } from "./vectored.mjs";
import { applyUtimens } from "./utimens.mjs";
import { VM, FS_REQUEST } from "./vm-layout.generated.mjs";
import { ERRNO } from "../../../kernel/index.mjs";
import { FD_TYPE_NONE, FD_TYPE_STDIN, FD_TYPE_STDERR, FD_TYPE_FILE, FD_TYPE_DIR, FD_TYPE_SOCKET, FD_TYPE_PIPE, O_APPEND, SETFL_MASK, AT_FDCWD, SNAPSHOT_SENTINEL_FD, NET_SENTINEL_FD, AT_EMPTY_PATH, MAX_FDS, vmStatus, STATUS_OK, STATUS_FS_PENDING, SYS_DUP3, SYS_FCNTL, SYS_CHDIR, SYS_MMAP, SYS_CLONE, SYS_EXECVE, SYS_WAIT4, SYS_MKDIRAT, SYS_UNLINKAT, SYS_FACCESSAT, SYS_FCHMODAT, SYS_FCHOWNAT, SYS_STATFS, SYS_FSTATFS, SYS_SETPGID, SYS_GETPGID, SYS_GETSID, SYS_SETSID, SYS_IOCTL, SYS_WAITID, SYS_FCHDIR, SYS_FLOCK, SYS_FALLOCATE, SYS_MEMFD_CREATE, SYS_CLOSE_RANGE, O_CLOEXEC, SYS_MSYNC, SYS_MUNMAP, SYS_PSELECT6, SYS_SENDFILE, SYS_COPY_FILE_RANGE, SYS_INOTIFY_INIT1, SYS_INOTIFY_ADD_WATCH, SYS_INOTIFY_RM_WATCH, SYS_SYMLINKAT, SYS_LINKAT, SYS_TRUNCATE, SYS_FTRUNCATE, SYS_FCHMOD, SYS_OPENAT, SYS_CLOSE, SYS_GETDENTS64, SYS_LSEEK, SYS_READ, SYS_NANOSLEEP, SYS_KILL, SYS_RT_SIGSUSPEND, SYS_RT_SIGTIMEDWAIT, VM_PID_OFF, SYS_CLOCK_NANOSLEEP, FD_TYPE_TIMERFD, O_NONBLOCK, SYS_WRITE, SYS_PPOLL, SYS_PREAD64, SYS_PWRITE64, SYS_READV, SYS_WRITEV, SYS_PREADV, SYS_PWRITEV, SYS_READLINKAT, SYS_NEWFSTATAT, SYS_FSTAT, SYS_UTIMENSAT, SYS_RENAMEAT2, SYS_STATX, REG, CWD_SIZE } from "./vm-constants.mjs";
import { statfsOf, writeStatfs } from "./statfs.mjs";

/** Path-taking *at() syscalls: a relative path resolves against the request's dirfd (its fd field). */
const AT_CALLS = new Set([SYS_OPENAT, SYS_NEWFSTATAT, SYS_READLINKAT, SYS_MKDIRAT, SYS_UNLINKAT,
  SYS_FACCESSAT, SYS_FCHMODAT, SYS_FCHOWNAT, SYS_UTIMENSAT, SYS_STATX, SYS_RENAMEAT2, SYS_LINKAT, SYS_SYMLINKAT, SYS_TRUNCATE]);
/**
 * Every request that carries a path (execve/chdir/statfs/inotify/memfd use the
 * cwd). The emulator stages a path only for these; for the rest the path
 * buffer holds a stale one, so it isn't decoded (that was half a read()'s cost).
 */
const PATH_CALLS = new Set([...AT_CALLS, SYS_EXECVE, SYS_CHDIR, SYS_STATFS, SYS_INOTIFY_ADD_WATCH, SYS_MEMFD_CREATE]);

export const fsDispatch = {
  _processFsRequestInner() {
    const X = this._exports;
    this._blockedOnStdin = false; // set true below when a stdin read parks (idle prompt)
    this._blockedOnNet = false;   // set true below when a net read parks awaiting a stream chunk
    const reqPtr = this._vmPtr + VM.fs_request;
    // One DataView per process memory (a new one per request showed in profiles).
    const cur = this._cur, buf = this._memory.buffer;
    if (cur.dvBuf !== buf) { cur.dvBuf = buf; cur.dv = new DataView(buf); }
    const dv = cur.dv;
    const ramPtr = this._ramPtr;
    const memfs = this._memfs;

    const syscallNr = dv.getInt32(reqPtr, true);
    const gfd       = dv.getInt32(reqPtr + FS_REQUEST.fd, true);
    const arg1      = Number(dv.getBigInt64(reqPtr + FS_REQUEST.arg1, true));
    const arg2      = Number(dv.getBigInt64(reqPtr + FS_REQUEST.arg2, true));
    const arg3      = Number(dv.getBigInt64(reqPtr + FS_REQUEST.arg3, true));
    const bufPtr    = dv.getUint32(reqPtr + FS_REQUEST.buf_ptr, true);
    const bufLen    = dv.getUint32(reqPtr + FS_REQUEST.buf_len, true);

    // In-VM stdin park: a stdin read()/ppoll() blocked waiting for input.
    // Re-attempt against the tty ring; if still waiting, leave FS_PENDING so the
    // run loop re-polls (and yields to the event loop so keystrokes can arrive).
    // A blocking socket read parked waiting for data (e.g. the next chunk of
    // a streamed injected request): push queued request bytes, then retry.
    // read()'s fd entry, read once for the checks below and the READ case.
    const readFe = syscallNr === SYS_READ && gfd >= 0 && gfd < MAX_FDS ? this._fdRead(dv, gfd) : null;
    if (X.vm_io_retry && readFe && readFe.fd_type === FD_TYPE_SOCKET) {
      this._pollConnections();
      X.vm_io_retry(this._vmPtr);
      this._blockedOnSocket = vmStatus(X, this._vmPtr) === STATUS_FS_PENDING;
      return;
    }
    // A parked sleep (nanosleep/clock_nanosleep) or blocking timerfd read:
    // retry; while still pending, the run loop sleeps a moment.
    if (X.vm_io_retry && (syscallNr === SYS_NANOSLEEP || syscallNr === SYS_CLOCK_NANOSLEEP ||
        syscallNr === SYS_RT_SIGSUSPEND || syscallNr === SYS_RT_SIGTIMEDWAIT ||
        (readFe && readFe.fd_type === FD_TYPE_TIMERFD))) {
      X.vm_io_retry(this._vmPtr);
      this._blockedOnTimer = vmStatus(X, this._vmPtr) === STATUS_FS_PENDING;
      return;
    }
    // A parked ppoll / pselect6 on pipes / sockets only (fd = -1: no terminal in the set):
    // re-check every fd; while nothing is ready the process stays parked and
    // the others run (a pipe's writer is one of them).
    if (X.vm_io_retry && (syscallNr === SYS_PPOLL || syscallNr === SYS_PSELECT6) && gfd < 0) {
      X.vm_io_retry(this._vmPtr);
      if (vmStatus(X, this._vmPtr) === STATUS_FS_PENDING) this._parkCurrent();
      return;
    }
    if (X.vm_io_retry && (syscallNr === SYS_READ || syscallNr === SYS_PPOLL || syscallNr === SYS_PSELECT6)) {
      const isStdin = syscallNr === SYS_PPOLL || syscallNr === SYS_PSELECT6 ||
        (readFe !== null && readFe.fd_type === FD_TYPE_STDIN);
      if (isStdin) {
        // A process in another instance than the terminal's owner gets the
        // owner's ready input first (tty-device.mjs).
        this._ttyPull(this._cur);
        X.vm_io_retry(this._vmPtr); // completes (sets a0 + status) or leaves pending
        // Still pending → the guest is parked on an idle interactive stdin read.
        // Let the run loop sleep until input arrives instead of busy-polling.
        this._blockedOnStdin = vmStatus(X, this._vmPtr) === STATUS_FS_PENDING;
        this._cur.ttyWait = this._blockedOnStdin;
        return;
      }
    }

    const done = (value) => {
      this._setA0(dv, value);
      dv.setInt32(this._vmPtr + VM.status, STATUS_OK, true);
    };

    // The request's paths (PATH_MAX, NUL-terminated) in the wasm's path buffers,
    // for the syscalls that carry one (PATH_CALLS).
    const hasPath = PATH_CALLS.has(syscallNr);
    const rawPath = hasPath ? this._readPathAt(X.vm_fs_path_ptr(), X.vm_fs_path_cap()) : "";
    const rawPath2 = () => this._readPathAt(X.vm_fs_path2_ptr(), X.vm_fs_path_cap());
    const path = hasPath ? this._resolvePath(rawPath, AT_CALLS.has(syscallNr) ? gfd : AT_FDCWD) : null;

    if (syscallNr === SYS_EXECVE) {
      if (typeof path === "number") return done(path);
      this._doExecve(dv, path, arg1, arg2);
      return;
    }

    if (syscallNr === SYS_CLONE && this._forkMode === "instances" && !this._holdsKernelObjects(dv)) {
      // fork / vfork as a new wasm instance (WS-4 Stage A): created by the run
      // loop (instantiation is async), which then completes both sides.
      const parentPid = dv.getInt32(this._vmPtr + VM_PID_OFF, true) || 1;
      if (!this._cur.pid) this._cur.pid = parentPid;
      this._pendingFork = { childPid: this._nextPid++, parentPid, stack: arg3, vfork: (arg1 & 0x4000) !== 0 };
      return;
    }

    if (syscallNr === SYS_CLONE) {
      // Serialized fork (and vfork): snapshot the parent and run the child
      // first (clone returns 0 to the child). The parent is restored when the
      // child exits. The child's fd table is a copy of the parent's, so its
      // FILE/DIR/PIPE fds share the parent's open-file descriptions.
      // vm_fork_hold records the parent's fd table in the VM too, so a child
      // closing an inherited socket/eventfd/timerfd/epoll fd (httpd's
      // per-connection child closes the listening socket) doesn't free it.
      const held = this._exports.vm_fork_hold ? this._exports.vm_fork_hold(this._vmPtr) === 0 : false;
      const parentPid = dv.getInt32(this._vmPtr + VM_PID_OFF, true) || 1;
      const childPid = this._nextPid++;
      this._forkStack.push({ snap: this._forkSnapshot(), childPid, held });
      this._pgFork(parentPid, childPid);
      this._shmFork(parentPid, childPid);
      // The child (running now) is its own process: getpid() = childPid,
      // getppid() = the parent. The parent's identity is in the snapshot.
      if (this._exports.vm_set_pid) this._exports.vm_set_pid(this._vmPtr, childPid, parentPid);
      // A caller-supplied child stack (posix_spawn's CLONE_VM|CLONE_VFORK) is
      // installed only now, after the parent's sp went into the snapshot.
      if (arg3) dv.setBigUint64(this._vmPtr + REG(2), BigInt(arg3), true);
      return done(0);
    }

    if (syscallNr === SYS_KILL) {
      // kill(pid, sig) for a pid other than the caller's own: a zombie child
      // accepts (and ignores) it; a fork parent suspended on _forkStack gets it
      // queued, raised when it resumes; anything else doesn't exist.
      const target = arg1 | 0, sig = arg2 | 0;
      // The group forms (0 = the caller's group, -pgid, -1 = everyone): tty-device.mjs.
      if (target <= 0) return done(this._killGroup(target, sig, dv.getInt32(this._vmPtr + VM_PID_OFF, true) || 1));
      if (this._zombies.some((z) => z.pid === target)) return done(0);
      // Another running instance (fork: "instances"): raise it there; a parked
      // syscall of its is interrupted on its next turn.
      const proc = this._procs.find((p) => p !== this._cur && p.pid === target);
      if (proc) {
        const from = dv.getInt32(this._vmPtr + VM_PID_OFF, true) || 1;
        if (sig && proc.exports.vm_raise_signal_info) proc.exports.vm_raise_signal_info(this._vmPtr, sig, 0, from, 0);
        return done(0);
      }
      for (const frame of this._forkStack || []) {
        const t = frame.snap.vmStruct;
        const pid = new DataView(t.buffer, t.byteOffset).getInt32(VM_PID_OFF, true) || 1;
        if (pid === target) {
          const from = dv.getInt32(this._vmPtr + VM_PID_OFF, true) || 1;
          if (sig) (frame.pendingSignals ||= []).push({ sig, from });
          return done(0);
        }
      }
      return done(-ERRNO.ESRCH);
    }

    // Process groups and sessions (tty-device.mjs).
    if (syscallNr === SYS_SETPGID || syscallNr === SYS_GETPGID || syscallNr === SYS_GETSID || syscallNr === SYS_SETSID) {
      return done(this._pgSyscall(syscallNr, arg1 | 0, arg2 | 0, dv.getInt32(this._vmPtr + VM_PID_OFF, true) || 1));
    }
    // The terminal ioctls the guest forwards (termios / winsize to every
    // process, the foreground group, FIONREAD), tty-device.mjs.
    if (syscallNr === SYS_IOCTL) {
      return done(gfd >= 0 && gfd < MAX_FDS ? this._ttyIoctl(dv, this._fdRead(dv, gfd), arg1 >>> 0, arg2) : -ERRNO.EBADF);
    }

    // wait4(pid, status, options, rusage) / waitid(idtype, id, infop, options, rusage).
    if (syscallNr === SYS_WAIT4 || syscallNr === SYS_WAITID) {
      const waitid = syscallNr === SYS_WAITID;
      const options = arg3, nohang = (options & 1) !== 0, nowait = waitid && (options & 0x1000000) !== 0;
      const rusagePtr = bufPtr >>> 0;
      const outPtr = (arg2 >>> 0), outLen = waitid ? 128 : 4;
      const myPid = dv.getInt32(this._vmPtr + VM_PID_OFF, true) || 1;
      const myPg = this._pgOf(myPid).pgid;
      // Which children: wait4 pid > 0 that one, -1 any, 0 my group, < -1 group -pid;
      // waitid P_ALL (0), P_PID (1), P_PGID (2; id 0 = my group).
      let pick;
      if (waitid) {
        const id = arg1 | 0;
        pick = gfd === 0 ? () => true : gfd === 1 ? (pid) => pid === id : (pid) => this._pgOf(pid).pgid === (id || myPg);
      } else {
        const w = arg1 | 0;
        pick = w > 0 ? (pid) => pid === w : w === -1 ? () => true : (pid) => this._pgOf(pid).pgid === (w === 0 ? myPg : -w);
      }
      const mine = (z) => z.ppid === undefined || z.ppid === myPid || !z.ppid;
      if (outPtr && !this._guestOk(outPtr, outLen)) return done(-ERRNO.EFAULT);
      if (rusagePtr && !this._guestOk(rusagePtr, 144)) return done(-ERRNO.EFAULT);
      // Exits are what can be waited for (no process stops); waitid reports them only with WEXITED.
      const exits = !waitid || (options & 4) !== 0;
      const zi = exits ? this._zombies.findIndex((z) => mine(z) && pick(z.pid)) : -1;
      if (zi < 0) {
        // A child still running: WNOHANG says so, otherwise wait.
        const live = this._procs.some((p) => p.ppid === myPid && pick(p.pid));
        if (live || (zi < 0 && this._zombies.some((z) => mine(z) && pick(z.pid)))) {
          if (nohang) {
            if (waitid && outPtr) { new Uint8Array(this._memory.buffer, this._ramPtr + outPtr, 128).fill(0); this._noteWrite(outPtr, 128); }
            return done(0);
          }
          if (this._parkCurrent()) return;
          return; // interrupted: vm_interrupt_pending completed it
        }
        return done(-ERRNO.ECHILD);
      }
      const z = nowait ? this._zombies[zi] : this._zombies.splice(zi, 1)[0];
      if (rusagePtr) { new Uint8Array(this._memory.buffer, this._ramPtr + rusagePtr, 144).fill(0); this._noteWrite(rusagePtr, 144); }
      if (waitid) {
        // siginfo: si_signo SIGCHLD, si_code CLD_EXITED (1) / CLD_KILLED (2), si_pid, si_uid 0, si_status.
        if (outPtr) {
          const at = this._ramPtr + outPtr;
          new Uint8Array(this._memory.buffer, at, 128).fill(0);
          dv.setInt32(at, 17, true);
          dv.setInt32(at + 8, z.signal ? 2 : 1, true);
          dv.setInt32(at + 16, z.pid, true);
          dv.setInt32(at + 24, z.signal || z.exitCode, true);
          this._noteWrite(outPtr, 128);
        }
        return done(0);
      }
      if (outPtr) {
        // Linux wait status: WIFSIGNALED → the signal number in the low 7
        // bits; WIFEXITED → the exit code in bits 8..15.
        dv.setInt32(this._ramPtr + outPtr, z.signal ? z.signal & 0x7f : (z.exitCode & 0xff) << 8, true);
        this._noteWrite(outPtr, 4);
      }
      return done(z.pid);
    }

    if (syscallNr === SYS_CHDIR || syscallNr === SYS_FCHDIR) {
      let node;
      if (syscallNr === SYS_FCHDIR) {
        // fchdir(fd): the directory the fd is open on, wherever it is now.
        const desc = this._desc(this._fdRead(dv, gfd));
        if (!desc) return done(-ERRNO.EBADF);
        node = desc.node;
      } else {
        if (typeof path === "number") return done(path);
        if (!rawPath) return done(-ERRNO.ENOENT);
        node = memfs.resolve(path, true);
      }
      if (!node) return done(-ERRNO.ENOENT);
      if (!node.isDir) return done(-ERRNO.ENOTDIR);
      // Store the canonical (physical) path, like the kernel's getcwd().
      const canon = new TextEncoder().encode(memfs._pathOf(node));
      if (canon.length >= CWD_SIZE) return done(-ERRNO.ENAMETOOLONG); // Vm.cwd holds CWD_SIZE bytes, NUL included
      const cwd = new Uint8Array(this._memory.buffer, this._vmPtr + VM.cwd, CWD_SIZE);
      cwd.fill(0);
      cwd.set(canon);
      return done(0);
    }

    if (syscallNr === SYS_DUP3) {
      // dup3/dup2 replaced fd `gfd`, which held (arg1 = type, arg2 = host_fd):
      // the table already has the new entry, so release the old object now.
      this._releaseHost(arg1, arg2);
      return done(gfd);
    }

    // Snapshot sentinel: detect openat for /dev/__snapshot__
    // writeFileSync will open, write, then close. We intercept the open
    // to assign SNAPSHOT_SENTINEL_FD as its host_fd, and intercept the write to that
    // fd to trigger the snapshot.
    if (syscallNr === SYS_OPENAT && path === "/dev/__snapshot__") {
      const newGfd = this._fdAlloc(dv);
      if (newGfd >= 0) {
        this._fdWrite(dv, newGfd, FD_TYPE_FILE, SNAPSHOT_SENTINEL_FD, 0, 0);
      }
      return done(newGfd >= 0 ? newGfd : -ERRNO.ENOSPC);
    }

    // Network sentinel: openat /dev/__net__ assigns NET_SENTINEL_FD. The guest writes
    // a request ("METHOD URL\nHeader: v\n\nbody") then reads back an HTTP-like
    // response; the actual host fetch runs in the (async) run loop after close.
    if (syscallNr === SYS_OPENAT && path === "/dev/__net__") {
      if (this._netDisabled) return done(-ERRNO.EACCES);
      // A fully-consumed previous response (guest saw EOF/EIO) is stale — drop
      // it so this open can start a fresh request/response cycle.
      if (this._netStream && this._netStream.eofDelivered) this._netStream = null;
      const newGfd = this._fdAlloc(dv);
      if (newGfd >= 0) this._fdWrite(dv, newGfd, FD_TYPE_FILE, NET_SENTINEL_FD, 0, 0);
      return done(newGfd >= 0 ? newGfd : -ERRNO.ENOSPC);
    }
    // Handle sentinel fd operations (host_fd === SNAPSHOT_SENTINEL_FD)
    if (gfd >= 0 && gfd < MAX_FDS && syscallNr !== SYS_MMAP) {
      const fe = this._fdRead(dv, gfd);
      if (fe.host_fd === SNAPSHOT_SENTINEL_FD) {
        if (syscallNr === SYS_WRITE) {
          // Pretend write succeeded
          return done(bufLen || arg1);
        }
        if (syscallNr === SYS_FSTAT) {
          // Return fake regular file stat
          if (!this._guestOk(arg1 >>> 0, 128)) return done(-ERRNO.EFAULT);
          const statBufPhys = ramPtr + (arg1 >>> 0);
          new Uint8Array(this._memory.buffer, statBufPhys, 128).fill(0);
          const sdv = new DataView(this._memory.buffer, statBufPhys, 128);
          sdv.setUint32(16, 0o100644, true); // st_mode = regular file
          sdv.setUint32(20, 1, true);        // st_nlink
          sdv.setInt32(56, 4096, true);      // st_blksize
          this._noteWrite(arg1 >>> 0, 128);
          return done(0);
        }
        if (syscallNr === SYS_CLOSE) {
          // Close triggers the snapshot — writeFileSync is complete
          this._fdClear(dv, gfd);
          this._snapshotRequested = true;
          return done(0);
        }
      }
      // Network sentinel fd (host_fd === NET_SENTINEL_FD): accumulate the request on write,
      // serve the streamed response on read; close after a write triggers fetch.
      if (fe.host_fd === NET_SENTINEL_FD) {
        if (syscallNr === SYS_WRITE) {
          const count = bufLen || arg1;
          if (!this._guestOk(bufPtr, count)) return done(-ERRNO.EFAULT);
          (this._netReq = this._netReq || []).push(
            new Uint8Array(this._memory.buffer, ramPtr + bufPtr, count).slice());
          return done(count);
        }
        if (syscallNr === SYS_READ) {
          if (!this._guestOk(bufPtr, bufLen)) return done(-ERRNO.EFAULT);
          // First read after a written request (single-fd RDWR shim): fetch first,
          // then serve — the run loop awaits and calls _serveNetRead.
          if (this._netReq && this._netReq.length && !this._netStream) {
            this._asyncNet = { read: true, bufPtr, bufLen };
            return; // leave FS_PENDING; the run loop completes this read
          }
          this._serveNetRead(bufPtr, bufLen);
          return;
        }
        if (syscallNr === SYS_FSTAT) {
          if (!this._guestOk(arg1 >>> 0, 128)) return done(-ERRNO.EFAULT);
          const statBufPhys = ramPtr + (arg1 >>> 0);
          new Uint8Array(this._memory.buffer, statBufPhys, 128).fill(0);
          const sdv = new DataView(this._memory.buffer, statBufPhys, 128);
          sdv.setUint32(16, 0o100644, true); sdv.setUint32(20, 1, true); sdv.setInt32(56, 4096, true);
          this._noteWrite(arg1 >>> 0, 128);
          return done(0);
        }
        if (syscallNr === SYS_CLOSE) {
          this._fdClear(dv, gfd);
          this._netOnClose();
          // A request written then closed without reading (printf>; cat pattern):
          // fetch now so the next open+read serves it.
          if (this._netReq && this._netReq.length && !this._netStream) this._asyncNet = { read: false };
          return done(0);
        }
      }
    }

    // Any path error (bad dirfd, …) for the remaining path syscalls.
    if (AT_CALLS.has(syscallNr) && typeof path === "number") return done(path);

    let result = 0;

    switch (syscallNr) {

      case SYS_OPENAT: {
        if (!rawPath) { result = -ERRNO.ENOENT; break; }
        const flags = arg1;
        const mode = arg2;
        const hostFd = memfs.open(path, flags, mode);
        if (hostFd < 0) {
          result = hostFd;
        } else {
          const newGfd = this._fdAlloc(dv);
          if (newGfd < 0) {
            memfs.close(hostFd);
            result = newGfd;
          } else {
            const entry = memfs.openFiles.get(hostFd);
            const fdType = (entry && entry.node.isDir) ? FD_TYPE_DIR : FD_TYPE_FILE;
            this._fdWrite(dv, newGfd, fdType, hostFd, 0, flags);
            result = newGfd;
          }
        }
        break;
      }

      case SYS_SENDFILE:
      case SYS_COPY_FILE_RANGE: {
        // sendfile: gfd = out, arg1 = in, arg2 = &offset (or 0), arg3 = count.
        // copy_file_range: gfd = in, arg1 = &off_in, arg2 = out, arg3 = &off_out, bufPtr = len.
        const sf = syscallNr === SYS_SENDFILE;
        const inFe = this._fdRead(dv, sf ? arg1 : gfd), outFe = this._fdRead(dv, sf ? gfd : arg2);
        const inDesc = this._desc(inFe);
        const inPtr = (sf ? arg2 : arg1) >>> 0, outPtr = sf ? 0 : arg3 >>> 0;
        const want = sf ? arg3 : bufPtr;
        if (!inDesc || (inDesc.flags & 3) === 1) { result = -ERRNO.EBADF; break; }
        const outDesc = outFe.fd_type === FD_TYPE_FILE ? this._desc(outFe) : null;
        if (outFe.fd_type === FD_TYPE_FILE && (!outDesc || (outDesc.flags & 3) === 0)) { result = -ERRNO.EBADF; break; }
        if (!sf && (outDesc.flags & O_APPEND)) { result = -ERRNO.EBADF; break; }
        const readI64 = (p) => Number(dv.getBigInt64(ramPtr + p, true));
        const inPos = inPtr ? readI64(inPtr) : inDesc.offset;
        const outPos = outPtr ? readI64(outPtr) : outDesc ? outDesc.offset : 0;
        if (inPos < 0 || outPos < 0) { result = -ERRNO.EINVAL; break; }
        if (!sf && inDesc.node === outDesc.node && inPos < outPos + want && outPos < inPos + want) { result = -ERRNO.EINVAL; break; }
        let n = Math.max(0, Math.min(want, inDesc.node.size - inPos));
        if (outFe.fd_type === FD_TYPE_PIPE) {
          if (this._pipeBroken(outFe.host_fd)) { result = -ERRNO.EPIPE; break; }
          const room = this.constructor.PIPE_CAPACITY - (this._pipes?.get(outFe.host_fd)?.avail ?? 0);
          if (n > 0 && room <= 0) {
            if (outFe.flags & O_NONBLOCK) { result = -ERRNO.EAGAIN; break; }
            this._parkCurrent();
            return;
          }
          n = Math.min(n, Math.max(room, 0));
        }
        const bytes = new Uint8Array(n);
        if (n) memfs.readInto(inFe.host_fd, bytes, 0, n, inPos);
        if (n && sf) this._bridgeWrite(outFe, gfd, bytes);
        else if (n) {
          const w = memfs.writeFrom(outFe.host_fd, bytes, outPos);
          if (w < 0) { result = w; break; }
          n = w;
        }
        // Advance the offsets: the pointed-to ones, else the descriptions'.
        if (inPtr) { dv.setBigInt64(ramPtr + inPtr, BigInt(inPos + n), true); this._noteWrite(inPtr, 8); } else inDesc.offset = inPos + n;
        if (!sf) { if (outPtr) { dv.setBigInt64(ramPtr + outPtr, BigInt(outPos + n), true); this._noteWrite(outPtr, 8); } else outDesc.offset = outPos + n; }
        result = n;
        break;
      }

      // inotify (inotify.mjs): an instance is a pipe read end holding its events.
      case SYS_INOTIFY_INIT1:
        result = this._inotifyInit(dv, arg1);
        break;
      case SYS_INOTIFY_ADD_WATCH:
      case SYS_INOTIFY_RM_WATCH: {
        const fe = this._fdRead(dv, gfd);
        if (fe.fd_type !== FD_TYPE_PIPE || !this._inotifyIs(fe.host_fd)) { result = -ERRNO.EINVAL; break; }
        if (syscallNr === SYS_INOTIFY_RM_WATCH) { result = this._inotifyRmWatch(fe.host_fd, arg1 | 0); break; }
        if (typeof path === "number") { result = path; break; }
        result = rawPath ? this._inotifyAddWatch(fe.host_fd, path, arg1 >>> 0) : -ERRNO.ENOENT;
        break;
      }

      case SYS_CLOSE_RANGE: {
        // The host-owned fds in [gfd, arg1] (Rust closed the rest): drop each,
        // then free what only they held.
        const dropped = [];
        for (let i = Math.max(0, gfd); i <= Math.min(arg1, MAX_FDS - 1); i++) {
          const fe = this._fdRead(dv, i);
          if (fe.fd_type !== FD_TYPE_FILE && fe.fd_type !== FD_TYPE_DIR && fe.fd_type !== FD_TYPE_PIPE) continue;
          this._fdClear(dv, i);
          dropped.push(fe);
        }
        for (const fe of dropped) this._releaseHost(fe.fd_type, fe.host_fd);
        result = 0;
        break;
      }

      case SYS_FALLOCATE: {
        // arg1 = mode (0, KEEP_SIZE 1, PUNCH_HOLE|KEEP_SIZE 3), arg2 = offset, arg3 = len.
        const fe = this._fdRead(dv, gfd);
        const desc = this._desc(fe);
        if (!desc || (desc.flags & 3) === 0) { result = -ERRNO.EBADF; break; }
        const end = arg2 + arg3, size = desc.node.size;
        if (arg1 === 0) {
          result = end > size ? memfs.ftruncate(fe.host_fd, end) : 0;
        } else if (arg1 === 3) {
          // Punch a hole: the bytes read zero, the size stays.
          const n = Math.max(0, Math.min(end, size) - arg2);
          result = n > 0 ? Math.min(0, memfs.writeFrom(fe.host_fd, new Uint8Array(n), arg2)) : 0;
        } else {
          result = 0; // KEEP_SIZE: allocation only, nothing to change
        }
        break;
      }

      case SYS_FLOCK: {
        // Locks belong to the open file description (dups and forks share it).
        const fe = this._fdRead(dv, gfd);
        const desc = this._desc(fe);
        if (!desc) { result = -ERRNO.EBADF; break; }
        result = this._flock(desc.node, fe.host_fd, arg1);
        if (result === null) { if (this._parkCurrent()) return; return; } // wait for the holder
        break;
      }

      case SYS_MEMFD_CREATE: {
        // An anonymous file: created, then unlinked; it lives while fds hold it.
        if (new TextEncoder().encode(rawPath).length > 249) { result = -ERRNO.EINVAL; break; }
        const tmp = `/.memfd-${dv.getInt32(this._vmPtr + VM_PID_OFF, true) || 1}-${this._memfdSeq = (this._memfdSeq || 0) + 1}`;
        const hostFd = memfs.open(tmp, 0x2 | 0x40 | 0x80, 0o600); // O_RDWR | O_CREAT | O_EXCL
        if (hostFd < 0) { result = hostFd; break; }
        memfs.unlink(tmp, 0);
        const newGfd = this._fdAlloc(dv);
        if (newGfd < 0) { memfs.close(hostFd); result = newGfd; break; }
        this._fdWrite(dv, newGfd, FD_TYPE_FILE, hostFd, 0, 0x2 | ((arg1 & 1) ? O_CLOEXEC : 0));
        result = newGfd;
        break;
      }

      case SYS_CLOSE: {
        if (gfd < 0 || gfd >= MAX_FDS) { result = -ERRNO.EBADF; break; }
        const fe = this._fdRead(dv, gfd);
        if (fe.fd_type === FD_TYPE_NONE) { result = -ERRNO.EBADF; break; }
        // Drop this fd, then release the description / pipe only if it was the
        // last reference (dups, and fork parents' tables, keep it alive).
        this._fdClear(dv, gfd);
        this._releaseHost(fe.fd_type, fe.host_fd);
        result = 0;
        break;
      }

      case SYS_FCNTL: {
        // F_SETFL on a FILE/DIR fd: the status flags live on the shared
        // description (Rust already updated this process's fd copies).
        if (gfd < 0 || gfd >= MAX_FDS) { result = -ERRNO.EBADF; break; }
        const desc = this._desc(this._fdRead(dv, gfd));
        if (desc && arg1 === 4) desc.flags = (desc.flags & ~SETFL_MASK) | (arg2 & SETFL_MASK);
        result = 0;
        break;
      }

      case SYS_LSEEK: {
        if (gfd < 0 || gfd >= MAX_FDS) { result = -ERRNO.EBADF; break; }
        const fe = this._fdRead(dv, gfd);
        if (fe.fd_type === FD_TYPE_NONE) { result = -ERRNO.EBADF; break; }
        if (fe.fd_type === FD_TYPE_PIPE) { result = -ERRNO.ESPIPE; break; }
        const desc = this._desc(fe);
        if (!desc) { result = -ERRNO.ESPIPE; break; }
        const offset = arg1;
        const whence = arg2;
        let newOff;
        if (whence === 0) newOff = offset;                                     // SEEK_SET
        else if (whence === 1) newOff = desc.offset + offset;                  // SEEK_CUR
        else if (whence === 2) {                                               // SEEK_END
          const sz = memfs.lseekSize(fe.host_fd);
          newOff = (sz < 0 ? 0 : sz) + offset;
        } else { result = -ERRNO.EINVAL; break; }
        if (newOff < 0) { result = -ERRNO.EINVAL; break; }
        desc.offset = newOff;
        result = newOff;
        break;
      }

      case SYS_READ: {
        if (gfd < 0 || gfd >= MAX_FDS) { result = -ERRNO.EBADF; break; }
        const fe = readFe;
        const count = bufLen || arg1;
        if (!this._guestOk(bufPtr, count)) { result = -ERRNO.EFAULT; break; }
        if (fe.fd_type === FD_TYPE_STDIN) {
          const avail = this._stdinAvailable();
          if (avail > 0) {
            result = this._stdinDrain(ramPtr + bufPtr, Math.min(count, avail));
            this._noteWrite(bufPtr, result);
            break;
          }
          // No queued input. In interactive mode park the read (leave the VM
          // FS_PENDING so _runLoop re-polls) until writeStdin() supplies data;
          // otherwise preserve legacy EOF-on-empty semantics for batch runs.
          if (this._stdinInteractive && !this._stdinEof) return;
          result = 0;
          break;
        }
        if (fe.fd_type === FD_TYPE_PIPE) {
          result = this._pipeRead(fe.host_fd, ramPtr + bufPtr, count);
          // Empty: EOF once no writer is left. With a writer still open a
          // blocking read would wait — under serialized fork that writer can
          // only be this process or a suspended parent, so EOF stands in
          // (WS-4 makes pipes block); O_NONBLOCK gets the honest EAGAIN.
          if (result === 0 && count > 0 && this._pipeHasEnd(fe.host_fd, true)) {
            if (fe.flags & O_NONBLOCK) result = -ERRNO.EAGAIN;
            else if (this._forkMode === "instances") { this._parkCurrent(); return; }
          }
          if (result > 0) this._noteWrite(bufPtr, result);
          break;
        }
        if (fe.fd_type !== FD_TYPE_FILE && fe.fd_type !== FD_TYPE_DIR) { result = -ERRNO.EBADF; break; }
        const desc = this._desc(fe);
        if (!desc) { result = -ERRNO.EBADF; break; }
        if (this._isDevNull(desc.node)) { result = 0; break; } // /dev/null: always EOF
        if (this._devFill(desc.node, ramPtr + bufPtr, count)) { // /dev/zero, /dev/(u)random: never EOF
          this._noteWrite(bufPtr, count);
          result = count;
          break;
        }
        const n = memfs.pread(fe.host_fd, this._memory, ramPtr + bufPtr, count, desc.offset);
        if (n > 0) { desc.offset += n; this._noteWrite(bufPtr, n); }
        result = n;
        break;
      }

      // Vectored I/O: the emulator hands over the whole iovec array (bufPtr,
      // arg1 = iovcnt, arg2 = offset; the cursor for readv/writev), so every
      // buffer is transferred — not just the first, as before.
      case SYS_READV:
      case SYS_PREADV:
      case SYS_WRITEV:
      case SYS_PWRITEV: {
        if (gfd < 0 || gfd >= MAX_FDS) { result = -ERRNO.EBADF; break; }
        const fe = this._fdRead(dv, gfd);
        const write = syscallNr === SYS_WRITEV || syscallNr === SYS_PWRITEV;
        const positional = syscallNr === SYS_PREADV || syscallNr === SYS_PWRITEV;
        if (fe.fd_type === FD_TYPE_PIPE && write && !positional) {
          if (this._forkMode === "instances" && this._pipeFull(fe.host_fd)) {
            if (fe.flags & O_NONBLOCK) { result = -ERRNO.EAGAIN; break; }
            this._parkCurrent();
            return;
          }
          result = this._pipeBroken(fe.host_fd) ? -ERRNO.EPIPE
            : vectoredIo(dv, ramPtr, bufPtr, arg1, 0, (p, len) => this._pipeWrite(fe.host_fd, p, len));
          break;
        }
        if (fe.fd_type !== FD_TYPE_FILE) { result = -ERRNO.EBADF; break; }
        const desc = this._desc(fe);
        if (!desc) { result = -ERRNO.EBADF; break; }
        if (this._isDevNull(desc.node)) { result = write ? iovTotal(dv, ramPtr, bufPtr, arg1) : 0; break; }
        if (this._isDevRandom(desc.node) || this._isDevZero(desc.node)) {
          result = write ? iovTotal(dv, ramPtr, bufPtr, arg1)
            : vectoredIo(dv, ramPtr, bufPtr, arg1, 0, (p, len, o, guest) => { this._devFill(desc.node, p, len); this._noteWrite(guest, len); return len; });
          break;
        }
        let off = positional ? arg2 : desc.offset;
        if (write && !positional && (desc.flags & O_APPEND)) {
          const sz = memfs.lseekSize(fe.host_fd);
          if (sz >= 0) off = sz;
        }
        result = vectoredIo(dv, ramPtr, bufPtr, arg1, off, write
          ? (p, len, o) => memfs.pwrite(fe.host_fd, this._memory, p, len, o)
          : (p, len, o, guest) => { const n = memfs.pread(fe.host_fd, this._memory, p, len, o); if (n > 0) this._noteWrite(guest, n); return n; });
        if (result > 0 && !positional) desc.offset = off + result;
        break;
      }

      case SYS_PREAD64: {
        // Read at an explicit offset (arg2) without moving the fd cursor.
        if (gfd < 0 || gfd >= MAX_FDS) { result = -ERRNO.EBADF; break; }
        const fe = this._fdRead(dv, gfd);
        if (fe.fd_type !== FD_TYPE_FILE) { result = -ERRNO.EBADF; break; }
        const count = bufLen || arg1;
        if (!this._guestOk(bufPtr, count)) { result = -ERRNO.EFAULT; break; }
        if (arg2 < 0) { result = -ERRNO.EINVAL; break; }
        const pdesc = this._desc(fe);
        if (pdesc && this._isDevNull(pdesc.node)) { result = 0; break; }
        if (pdesc && this._devFill(pdesc.node, ramPtr + bufPtr, count)) { this._noteWrite(bufPtr, count); result = count; break; }
        result = memfs.pread(fe.host_fd, this._memory, ramPtr + bufPtr, count, arg2);
        if (result > 0) this._noteWrite(bufPtr, result);
        break;
      }

      // Positioned writes: write at an explicit offset WITHOUT moving the fd
      // cursor (mirror of pread64/preadv). SQLite's unix VFS uses pwrite for all
      // DB-file writes, so without these opencode's migrations fail with
      // "SQL logic error" / "Failed to execute statement". (pwritev delegates the
      // first non-empty iovec from Rust, exactly like preadv.)
      case SYS_PWRITE64: {
        if (gfd < 0 || gfd >= MAX_FDS) { result = -ERRNO.EBADF; break; }
        const fe = this._fdRead(dv, gfd);
        if (fe.fd_type !== FD_TYPE_FILE) { result = -ERRNO.EBADF; break; }
        const count = bufLen || arg1;
        if (!this._guestOk(bufPtr, count)) { result = -ERRNO.EFAULT; break; }
        result = memfs.pwrite(fe.host_fd, this._memory, ramPtr + bufPtr, count, arg2);
        break;
      }

      case SYS_WRITE: {
        if (gfd < 0 || gfd >= MAX_FDS) { result = -ERRNO.EBADF; break; }
        const fe = this._fdRead(dv, gfd);
        const count = bufLen || arg1;
        if (!this._guestOk(bufPtr, count)) { result = -ERRNO.EFAULT; break; }
        if (fe.fd_type === FD_TYPE_PIPE) {
          if (this._forkMode === "instances" && this._pipeFull(fe.host_fd)) {
            if (fe.flags & O_NONBLOCK) { result = -ERRNO.EAGAIN; break; }
            this._parkCurrent();
            return;
          }
          result = this._pipeBroken(fe.host_fd) ? -ERRNO.EPIPE : this._pipeWrite(fe.host_fd, ramPtr + bufPtr, count);
          break;
        }
        if (fe.fd_type !== FD_TYPE_FILE) { result = -ERRNO.EBADF; break; }
        const desc = this._desc(fe);
        if (!desc) { result = -ERRNO.EBADF; break; }
        if (this._isDevNull(desc.node) || this._isDevRandom(desc.node) || this._isDevZero(desc.node)) { result = count; break; } // discard
        // O_APPEND is a property of the description: every write lands at EOF.
        let writeOff = desc.offset;
        if (desc.flags & O_APPEND) {
          const sz = memfs.lseekSize(fe.host_fd);
          if (sz >= 0) writeOff = sz;
        }
        const n = memfs.pwrite(fe.host_fd, this._memory, ramPtr + bufPtr, count, writeOff);
        if (n > 0) desc.offset = writeOff + n;
        result = n;
        break;
      }

      case SYS_GETDENTS64: {
        if (gfd < 0 || gfd >= MAX_FDS) { result = -ERRNO.EBADF; break; }
        const fe = this._fdRead(dv, gfd);
        if (fe.fd_type !== FD_TYPE_DIR) { result = -ERRNO.ENOTDIR; break; }
        const desc = this._desc(fe);
        if (!desc) { result = -ERRNO.EBADF; break; }
        const bufGuestAddr = arg1;
        const bufSize = arg2;
        if (!this._guestOk(bufGuestAddr, bufSize)) { result = -ERRNO.EFAULT; break; }
        // The directory cursor is the description's offset (lseek/rewinddir reset it).
        const r = memfs.getdents(fe.host_fd, this._memory, ramPtr + bufGuestAddr, bufSize, desc.offset);
        if (typeof r === "object") {
          result = r.bytes;
          desc.offset = r.nextCookie;
          this._noteWrite(bufGuestAddr, r.bytes);
        } else {
          result = r;
        }
        break;
      }

      case SYS_FSTAT: {
        if (gfd < 0 || gfd >= MAX_FDS) { result = -ERRNO.EBADF; break; }
        const fe = this._fdRead(dv, gfd);
        if (!this._guestOk(arg1 >>> 0, 128)) { result = -ERRNO.EFAULT; break; }
        const statBufPhys = ramPtr + (arg1 >>> 0);
        if (fe.fd_type >= FD_TYPE_STDIN && fe.fd_type <= FD_TYPE_STDERR) {
          result = memfs._writeCharDevStat(this._memory, statBufPhys);
        } else if (fe.fd_type === FD_TYPE_FILE || fe.fd_type === FD_TYPE_DIR) {
          result = memfs.fstat(fe.host_fd, this._memory, statBufPhys);
        } else {
          result = -ERRNO.EBADF;
        }
        if (result === 0) this._noteWrite(arg1 >>> 0, 128);
        break;
      }

      case SYS_NEWFSTATAT:
      case SYS_STATX: {
        const isStatx = syscallNr === SYS_STATX;
        const bufG = (isStatx ? arg2 : arg1) >>> 0;
        const flags = isStatx ? arg1 : arg2;
        const size = isStatx ? 256 : 128;
        if (!this._guestOk(bufG, size)) { result = -ERRNO.EFAULT; break; }
        const bufPhys = ramPtr + bufG;
        if (!rawPath) {
          // fstatat(fd, "", AT_EMPTY_PATH) / statx(fd, "", AT_EMPTY_PATH, …) —
          // libuv's fstat — stats the fd's own node (AT_FDCWD → the cwd).
          if (!(flags & AT_EMPTY_PATH)) { result = -ERRNO.ENOENT; break; }
          let node;
          if (gfd === AT_FDCWD) node = memfs.resolve(this._readCwd());
          else if (gfd >= 0 && gfd < MAX_FDS) {
            const fe = this._fdRead(dv, gfd);
            if (fe.fd_type >= FD_TYPE_STDIN && fe.fd_type <= FD_TYPE_STDERR) {
              // std streams are character devices (matches SYS_FSTAT).
              result = isStatx ? memfs._writeCharDevStatx(this._memory, bufPhys)
                               : memfs._writeCharDevStat(this._memory, bufPhys);
              this._noteWrite(bufG, size);
              break;
            }
            const desc = this._desc(fe);
            node = desc && desc.node;
          }
          if (!node) { result = -ERRNO.EBADF; break; }
          result = isStatx ? memfs._writeStatx(node, this._memory, bufPhys)
                           : memfs._writeStat(node, this._memory, bufPhys);
        } else {
          result = isStatx ? memfs.statx(path, this._memory, bufPhys, flags)
                           : memfs.stat(path, this._memory, bufPhys, flags);
        }
        if (result === 0) this._noteWrite(bufG, size);
        break;
      }

      case SYS_READLINKAT: {
        const rBufG = arg1 >>> 0;
        const rCount = arg2;
        if (!this._guestOk(rBufG, rCount)) { result = -ERRNO.EFAULT; break; }
        result = memfs.readlink(path, this._memory, ramPtr + rBufG, rCount);
        if (result > 0) this._noteWrite(rBufG, result);
        break;
      }

      case SYS_MKDIRAT: {
        result = rawPath ? memfs.mkdir(path, arg1) : -ERRNO.ENOENT;
        break;
      }

      case SYS_UNLINKAT: {
        result = rawPath ? memfs.unlink(path, arg1) : -ERRNO.ENOENT;
        break;
      }

      case SYS_FACCESSAT: {
        result = rawPath ? memfs.access(path) : -ERRNO.ENOENT;
        break;
      }

      case SYS_FCHMODAT: {
        result = rawPath ? memfs.chmod(path, arg1) : -ERRNO.ENOENT;
        break;
      }

      case SYS_STATFS:
      case SYS_FSTATFS: {
        // statfs / fstatfs: the mount a path or file is on (each reports
        // tmpfs-like figures), pipefs / sockfs / devpts / anon_inodefs for other fds.
        const bufG = arg1 >>> 0;
        if (!this._guestOk(bufG, 120)) { result = -ERRNO.EFAULT; break; }
        let info;
        if (syscallNr === SYS_STATFS) {
          if (typeof path === "number") { result = path; break; }
          const a = rawPath ? memfs.access(path) : -ERRNO.ENOENT;
          if (a < 0) { result = a; break; }
          info = statfsOf(memfs.mountOf ? memfs.mountOf(path) : memfs);
        } else {
          const fe = this._fdRead(dv, gfd);
          if (fe.fd_type === FD_TYPE_FILE || fe.fd_type === FD_TYPE_DIR) {
            const desc = memfs.openFiles.get(fe.host_fd);
            info = statfsOf(desc && memfs.ownerOf ? memfs.ownerOf(desc.node) : memfs);
          } else if (fe.fd_type === FD_TYPE_PIPE) info = { type: 0x50495045 };
          else if (fe.fd_type === FD_TYPE_SOCKET) info = { type: 0x534f434b };
          else if (fe.fd_type >= FD_TYPE_STDIN && fe.fd_type <= FD_TYPE_STDERR) info = { type: 0x1cd1 };
          else info = { type: 0x09041934 };
        }
        writeStatfs(this._memory, ramPtr + bufG, info);
        this._noteWrite(bufG, 120);
        result = 0;
        break;
      }

      case SYS_FCHOWNAT: {
        // Ownership isn't stored (everything is root's): succeed for a path that
        // exists. arg1 = flags: AT_EMPTY_PATH (0x1000) acts on the dirfd itself,
        // AT_SYMLINK_NOFOLLOW (0x100) on a final symlink.
        if (!rawPath && (arg1 & 0x1000)) { result = 0; break; }
        if (typeof path === "number") { result = path; break; }
        result = rawPath && memfs.resolve(path, !(arg1 & 0x100)) ? 0 : -ERRNO.ENOENT;
        break;
      }

      case SYS_RENAMEAT2: {
        // fd = olddirfd, arg1 = newdirfd, arg2 = flags (RENAME_NOREPLACE = 1).
        const raw2 = rawPath2();
        const path2 = this._resolvePath(raw2, arg1);
        if (typeof path2 === "number") { result = path2; break; }
        if (!rawPath || !raw2) { result = -ERRNO.ENOENT; break; }
        if ((arg2 & 1) && memfs.resolve(path2, false)) { result = -ERRNO.EEXIST; break; }
        result = memfs.rename(path, path2);
        break;
      }

      case SYS_UTIMENSAT: {
        // arg1 = struct timespec times[2] (0 = now), arg2 = flags. An empty
        // path with a dirfd is futimens(fd).
        const AT_SYMLINK_NOFOLLOW = 0x100;
        if (arg2 & ~(AT_SYMLINK_NOFOLLOW | AT_EMPTY_PATH)) { result = -ERRNO.EINVAL; break; }
        let node;
        if (!rawPath) {
          if (gfd === AT_FDCWD) { result = -ERRNO.ENOENT; break; } // "" relative to the cwd (NULL is EFAULT in Rust)
          const fe = gfd >= 0 && gfd < MAX_FDS ? this._fdRead(dv, gfd) : null;
          const desc = fe && this._desc(fe);
          if (!desc) { result = -ERRNO.EBADF; break; }
          node = desc.node;
        } else {
          node = memfs.resolve(path, !(arg2 & AT_SYMLINK_NOFOLLOW));
          if (!node) { result = -ERRNO.ENOENT; break; }
        }
        const timesG = arg1 >>> 0;
        if (timesG && !this._guestOk(timesG, 32)) { result = -ERRNO.EFAULT; break; }
        result = applyUtimens(dv, timesG ? ramPtr + timesG : -1, node);
        break;
      }

      case SYS_TRUNCATE: {
        result = rawPath ? memfs.truncate(path, arg1) : -ERRNO.ENOENT;
        break;
      }

      case SYS_FTRUNCATE: {
        // Linux: EINVAL unless a regular file open for writing.
        const fe = gfd >= 0 && gfd < MAX_FDS ? this._fdRead(dv, gfd) : null;
        if (!fe || fe.fd_type === 0) { result = -ERRNO.EBADF; break; }
        const desc = this._desc(fe);
        if (!desc || !desc.node.isFile || (desc.flags & 3) === 0) { result = -ERRNO.EINVAL; break; }
        result = memfs.ftruncate(fe.host_fd, arg1);
        break;
      }

      case SYS_FCHMOD: {
        const fe = gfd >= 0 && gfd < MAX_FDS ? this._fdRead(dv, gfd) : null;
        if (!fe || fe.fd_type === 0) { result = -ERRNO.EBADF; break; }
        const desc = this._desc(fe);
        if (!desc) { result = 0; break; } // pipes/sockets/ttys: nothing to record
        desc.node.mode = (desc.node.mode & ~0o7777) | (arg1 & 0o7777);
        result = 0;
        break;
      }

      case SYS_LINKAT: {
        // fd = olddirfd, arg1 = newdirfd, arg2 = flags (AT_SYMLINK_FOLLOW 0x400).
        const path2 = this._resolvePath(rawPath2(), arg1);
        if (typeof path2 === "number") { result = path2; break; }
        if (!rawPath || !rawPath2()) { result = -ERRNO.ENOENT; break; }
        let src = path;
        if (arg2 & 0x400) { const real = memfs.realpath(path); if (typeof real === "number") { result = real; break; } src = real; }
        result = memfs.link(src, path2);
        break;
      }

      case SYS_SYMLINKAT: {
        // path = the link (resolved against newdirfd); path2 = the target, verbatim.
        const target = rawPath2();
        if (!target || !rawPath) { result = -ERRNO.ENOENT; break; }
        result = memfs.symlink(path, target);
        break;
      }

      case SYS_MMAP: {
        // Populate a file-backed mapping Rust already reserved + zeroed:
        // copy up to bufLen bytes of the file at offset arg2 to guest arg1.
        const fe = gfd >= 0 && gfd < MAX_FDS ? this._fdRead(dv, gfd) : null;
        const desc = fe && this._desc(fe);
        if (!desc || !desc.node.isFile) { result = -ERRNO.ENODEV; break; }
        const gaddr = arg1;
        if (!this._guestOk(gaddr, bufLen)) { result = -ERRNO.EFAULT; break; }
        const n = memfs.pread(fe.host_fd, this._memory, ramPtr + gaddr, bufLen, arg2);
        if (n < 0) { result = n; break; }
        this._noteWrite(gaddr, n);
        // Bit 62 of arg3: MAP_SHARED, whose stores go back to the file (shared-maps.mjs).
        const len3 = dv.getBigUint64(reqPtr + FS_REQUEST.arg3, true);
        if (len3 >> 62n) {
          const len = Number(BigInt.asUintN(62, len3));
          this._shmAdd(dv.getInt32(this._vmPtr + VM_PID_OFF, true) || 1, gaddr, gaddr + Math.ceil(len / 4096) * 4096, fe.host_fd, arg2);
        }
        result = gaddr;
        break;
      }

      case SYS_MSYNC:
      case SYS_MUNMAP: {
        // arg1 = start, arg2 = length (page-rounded): write the stores back;
        // munmap then forgets the range here and in Rust's table.
        const pid = dv.getInt32(this._vmPtr + VM_PID_OFF, true) || 1;
        this._shmWriteBack(pid, arg1, arg1 + arg2);
        if (syscallNr === SYS_MUNMAP) {
          this._shmDrop(pid, arg1, arg1 + arg2);
          this._exports.vm_shared_unmap?.(arg1, arg1 + arg2);
        }
        result = 0;
        break;
      }

      default: {
        console.warn(`[NanoVM] unhandled FS syscall ${syscallNr}`);
        result = -ERRNO.ENOSYS;
        break;
      }
    }

    // Write result to a0 register and reset status
    done(result);
  }
};
