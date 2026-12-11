// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// NanoVM's execve: a new image in place, or a guest process handed to another tier
// (wasm-app, …) through its delegate, with its stdio bridged; console output.
// Mixed into NanoVM.prototype by nanovm.mjs, so `this` is the VM.

import { checkElf } from "./elf-check.mjs";
import { VM } from "./vm-layout.generated.mjs";
import { ERRNO } from "../../../kernel/index.mjs";
import { FD_TYPE_STDIN, FD_TYPE_STDOUT, FD_TYPE_STDERR, FD_TYPE_FILE, FD_TYPE_PIPE, O_APPEND, AT_FDCWD, FD_TABLE_OFF, STATUS_OK, STATUS_FAULT, VM_PID_OFF, CWD_SIZE, MAX_FDS, FD_ENTRY_SIZE } from "./vm-constants.mjs";

class ExecBridgeMethods {
  /** The signal that ended the guest (0 = a normal exit); older wasm lacks the export. */
  _termSig() {
    return this._exports.vm_term_sig ? this._exports.vm_term_sig(this._vmPtr) | 0 : 0;
  }

  /** End the current guest process with `code` (as exit_group would). */
  _exitGuest(code) {
    const dv = new DataView(this._memory.buffer);
    dv.setInt32(this._vmPtr + VM.exit_code, code | 0, true); // exit_code
    dv.setInt32(this._vmPtr + VM.term_sig, 0, true); // term_sig: a normal exit
    dv.setInt32(this._vmPtr + VM.status, STATUS_FAULT, true); // → the run loop's exit path
  }

  /** Hard-kill the foreign-tier child a bridged exec is waiting on (Ctrl-C / cancel). */
  _killBridged() {
    const pid = this._bridgedPid;
    if (!pid || !this._kernel) return;
    this._bridgedKilled = true;
    try { this._kernel.signals.kill(pid, "SIGKILL"); } catch { /* already exited */ }
  }

  /**
   * Run `job.delegate` as the exec'd image of a guest process: spawn it async
   * (Kernel pipes), feed its stdin from guest fd 0, stream its stdout/stderr
   * into guest fds 1/2 while the VM stays parked, and resolve its exit status.
   * `fds` are the guest's fd-table entries for 0/1/2.
   * @returns {Promise<number>} exit status (128+n for a signal)
   */
  async _runBridgedExec(job, fds) {
    const k = this._kernel;
    const enc = new TextEncoder();
    const decoders = [null, new TextDecoder(), new TextDecoder()];
    const emit = (fd, bytes) => this._bridgeWrite(fds[fd], fd, bytes, decoders[fd]);
    let spawned;
    try {
      spawned = await job.delegate({
        parent: this._process,
        argv: job.argv,
        env: job.env,
        cwd: job.cwd,
        caps: this._process ? this._process.caps : undefined,
        wait: false,
        fromExecve: true,
        ...(this.execTimeoutMs ? { timeoutMs: this.execTimeoutMs } : {}),
      });
    } catch (e) {
      emit(2, enc.encode(`${job.argv[0]}: ${e && e.message ? e.message : e}\n`));
      return 126;
    }
    // A delegate that only implements the synchronous (wait) form answered
    // with a finished result instead of pipes.
    if (!spawned || typeof spawned.pid !== "number") {
      if (spawned && typeof spawned.exitCode === "number") {
        for (const [fd, out] of [[1, spawned.stdoutBytes ?? spawned.stdout], [2, spawned.stderrBytes ?? spawned.stderr]]) {
          if (out && out.length) emit(fd, typeof out === "string" ? enc.encode(out) : out);
        }
        return spawned.exitCode;
      }
      return 126;
    }

    const pin = k.pipes.get(spawned.stdin);
    const pout = k.pipes.get(spawned.stdout);
    const perr = k.pipes.get(spawned.stderr);
    this._bridgedPid = spawned.pid;
    this._bridgedKilled = false;
    try {
      if (pin) this._feedBridgedStdin(fds[0], pin);
      const exited = k.proc.waitpid(spawned.pid).catch(() => null);
      let finished = false;
      const pump = async (pipe, fd) => {
        if (!pipe) return;
        while (!finished) {
          const r = pipe.read(1 << 16);
          if (r === "eof") return;
          if (r) emit(fd, r);
          else await Promise.race([pipe.waitReadable(), exited]);
        }
        // The child is gone: flush whatever it wrote before exiting.
        for (;;) { const r = pipe.read(1 << 16); if (!r || r === "eof") return; emit(fd, r); }
      };
      const pumps = Promise.all([pump(pout, 1), pump(perr, 2)]);
      const info = await exited;
      finished = true;
      await pumps;
      for (const fd of [1, 2]) { const tail = decoders[fd].decode(); if (tail) this._consoleText(tail); }
      if (this._bridgedKilled) return 130;
      if (!info) return 1;
      if (typeof info.exitCode === "number") return info.exitCode;
      return info.signal === "SIGKILL" ? 137 : 143;
    } finally {
      if (this._bridgeFeeds) for (const [id, feed] of this._bridgeFeeds) if (feed.pin === pin) this._bridgeFeeds.delete(id);
      this._bridgedPid = 0;
      if (this._bridgedStdin) { try { this._bridgedStdin.closeWrite(); } catch {} this._bridgedStdin = null; }
    }
  }

  /** Feed a bridged child's stdin pipe from the guest's fd 0, then EOF it. */
  _feedBridgedStdin(fe, pin) {
    const write = (b) => { if (b && b.length) pin.write(b); };
    if (fe.fd_type === FD_TYPE_PIPE) {
      // A guest pipe streams into the program: what's buffered now, then every
      // later write to it (_pipeWrite → _drainFeed), and EOF once no process
      // holds a write end (_checkBridgeFeeds). With serialized fork the writer
      // has already finished, so that's all of it at once.
      (this._bridgeFeeds ??= new Map()).set(fe.host_fd, { pin });
      this._drainFeed(fe.host_fd);
      this._checkBridgeFeeds();
      return;
    } else if (fe.fd_type === FD_TYPE_FILE) {
      // `< file`: the rest of the file from the shared description's offset.
      const desc = this._desc(fe);
      if (desc && !this._isDevNull(desc.node)) {
        const size = this._memfs.lseekSize(fe.host_fd);
        if (size > desc.offset) {
          const buf = new Uint8Array(size - desc.offset);
          const n = this._memfs.readInto(fe.host_fd, buf, 0, buf.length, desc.offset);
          if (n > 0) { write(buf.subarray(0, n)); desc.offset += n; }
        }
      }
    } else if (fe.fd_type === FD_TYPE_STDIN) {
      // The host's stdin: queued (legacy) input first; an interactive session
      // then keeps forwarding keystrokes (writeStdin) until closeStdin / exit.
      while (this._stdinQueue.length) {
        const ch = this._stdinQueue.shift();
        write(this._stdinHead ? ch.subarray(this._stdinHead) : ch);
        this._stdinHead = 0;
      }
      if (this._stdinInteractive && !this._stdinEof) { this._bridgedStdin = pin; return; }
    }
    pin.closeWrite();
  }

  /** Move a fed pipe's buffered bytes into its bridged program's stdin (consuming them, like a read). */
  _drainFeed(id) {
    const feed = this._bridgeFeeds && this._bridgeFeeds.get(id);
    const p = feed && this._pipes && this._pipes.get(id);
    if (!p) return;
    for (let i = p.head; i < p.chunks.length; i++) {
      const ch = p.chunks[i];
      if (ch && ch.length) feed.pin.write(i === p.head ? ch.subarray(p.headOff) : ch);
    }
    p.chunks = []; p.head = 0; p.headOff = 0; p.avail = 0;
  }

  /** EOF a fed pipe's bridged stdin once no process holds a write end any more. */
  _checkBridgeFeeds() {
    if (!this._bridgeFeeds || !this._bridgeFeeds.size) return;
    for (const [id, feed] of this._bridgeFeeds) {
      if (this._pipeHasEnd(id, true)) continue;
      this._drainFeed(id);
      try { feed.pin.closeWrite(); } catch {}
      this._bridgeFeeds.delete(id);
    }
  }

  /** Deliver bridged child output to guest fd `fd` (entry `fe`). */
  _bridgeWrite(fe, fd, bytes, decoder) {
    if (!fe || !bytes || !bytes.length) return;
    if (fe.fd_type === FD_TYPE_STDOUT || fe.fd_type === FD_TYPE_STDERR) {
      this._consoleBytes(fe.fd_type === FD_TYPE_STDERR ? 2 : 1, bytes, decoder);
    } else if (fe.fd_type === FD_TYPE_PIPE) {
      if (!this._pipes) this._pipes = new Map();
      const p = this._pipeGet(fe.host_fd);
      p.chunks.push(bytes.slice());
      p.avail += bytes.length;
      this._wake(); // a guest reader of this pipe may be blocked
    } else if (fe.fd_type === FD_TYPE_FILE) {
      const desc = this._desc(fe);
      if (!desc || this._isDevNull(desc.node)) return;
      let off = desc.offset;
      if (desc.flags & O_APPEND) { const sz = this._memfs.lseekSize(fe.host_fd); if (sz >= 0) off = sz; }
      const n = this._memfs.writeFrom(fe.host_fd, bytes, off);
      if (n > 0) desc.offset = off + n;
    }
    // Closed / other fd kinds: the output is discarded (as with a real EBADF write).
  }

  /** Console output from the host side — mirrors the console_write import. */
  _consoleBytes(fd, bytes, decoder) {
    // A tty's OPOST|ONLCR: the guest kernel would turn "\n" into "\r\n".
    if (this._ttyEnabled) {
      let extra = 0;
      for (let i = 0; i < bytes.length; i++) if (bytes[i] === 10 && (i === 0 || bytes[i - 1] !== 13)) extra++;
      if (extra) {
        const out = new Uint8Array(bytes.length + extra);
        for (let i = 0, j = 0; i < bytes.length; i++) {
          if (bytes[i] === 10 && (i === 0 || bytes[i - 1] !== 13)) out[j++] = 13;
          out[j++] = bytes[i];
        }
        bytes = out;
      }
    }
    // The terminal owner's grid (tty-device.mjs).
    const owner = this._ttyOwner(), OX = owner && this._expOf(owner);
    if (this._termEnabled && OX && OX.term_feed && OX.malloc) {
      const at = this._ttyScratch(owner, bytes.length);
      new Uint8Array(this._memOf(owner).buffer).set(bytes, at);
      OX.term_feed(at, bytes.length);
    }
    if (this._onStdoutBytes) this._onStdoutBytes(fd, bytes);
    this._consoleText(decoder ? decoder.decode(bytes, { stream: true }) : new TextDecoder().decode(bytes));
  }

  _consoleText(text) {
    if (!text) return;
    this._stdout += text;
    if (this._onStdout) this._onStdout(text);
  }

  /**
   * execve: replace the current process image, preserving inherited fds and cwd.
   * Two cases are supported: the target resolves to /bin/busybox (an applet
   * symlink or busybox itself) → run the bundled busybox image, dispatched by
   * argv[0]; OR it's any other executable ELF in the VFS (e.g. a catalog-installed
   * /usr/bin/<tool>) → load THAT image. argv/envp are read from the OLD image
   * before the reset overwrites RAM. Resumes at the new ELF entry; on failure
   * writes a negative errno to a0 (execve "returns" only on error).
   */
  _doExecve(dv, execPath, argvPtr, envpPtr) {
    const X = this._exports;
    const fail = (errno) => { this._setA0(dv, errno); dv.setInt32(this._vmPtr + VM.status, STATUS_OK, true); };
    const argv = this._readGuestStrArray(argvPtr);
    const envp = this._readGuestStrArray(envpPtr);
    if (typeof argv === "number") return fail(argv);
    if (typeof envp === "number") return fail(envp);
    // Hand the exec to another tier's delegate: the request stays FS_PENDING
    // and the run loop completes it (see the routing seam below).
    const execForeign = (delegate, av) => {
      this._pendingExec = {
        delegate,
        argv: av,
        env: Object.fromEntries(envp.map((e) => {
          const i = e.indexOf("=");
          return i > 0 ? [e.slice(0, i), e.slice(i + 1)] : [e, ""];
        })),
        cwd: this._readCwd(),
      };
    };

    // Kernel routing seam (spec §14.2): consult the spawn routing table
    // BEFORE the VM-side resolution. A program pinned to a non-vm tier with a
    // registered delegate (e.g. a wasm-app such as photon/rg) is exec'd THERE:
    // the request stays FS_PENDING, and _runLoop awaits _runBridgedExec(),
    // which spawns the delegate with this process's argv/env/cwd, bridges its
    // stdin/stdout/stderr to this process's fds 0/1/2 (tty, pipe, or file —
    // so `| wc -l`, `> out` and `2>&1` work), and then exits this process with
    // the delegate's exit status — exactly what the image replacement would
    // have done. Unrouted programs fall through to the emulator below.
    {
      const av = argv.length ? argv : [execPath];
      const delegate = this._routeForeign(av);
      if (delegate) return execForeign(delegate, av);
    }

    // Resolve the target in the guest VFS (following symlinks).
    let target = this._memfs.resolve(execPath, true);
    if (!target || !target.isFile) return fail(-ERRNO.ENOENT);
    if (!(target.mode & 0o111)) return fail(-ERRNO.EACCES); // present but not executable

    // `#!` scripts (Linux binfmt_script): the first line (≤ 255 bytes) names
    // the interpreter and at most one argument; the interpreter runs with
    // [interp, arg?, script, argv[1..]]. Interpreters may be scripts too, up
    // to 4 levels (then ELOOP).
    for (let depth = 0; target.data && target.data[0] === 0x23 && target.data[1] === 0x21; depth++) {
      if (depth >= 4) return fail(-ERRNO.ELOOP);
      const head = target.data.subarray(2, Math.min(target.data.length, 256));
      let nl = head.indexOf(0x0a);
      if (nl < 0) nl = head.length;
      const line = new TextDecoder().decode(head.subarray(0, nl)).replace(/^[ \t]+|[ \t\r]+$/g, "");
      const sp = line.search(/[ \t]/);
      const interp = sp < 0 ? line : line.slice(0, sp);
      const optArg = sp < 0 ? "" : line.slice(sp).replace(/^[ \t]+/, "");
      if (!interp) return fail(-ERRNO.ENOEXEC); // "#!" with no interpreter
      const scriptArg = execPath;
      const interpPath = this._resolvePath(interp, AT_FDCWD);
      if (typeof interpPath === "number") return fail(interpPath);
      const it = this._memfs.resolve(interpPath, true);
      if (!it || !it.isFile) return fail(-ERRNO.ENOENT);
      if (!(it.mode & 0o111)) return fail(-ERRNO.EACCES);
      argv.splice(0, argv.length ? 1 : 0, interp, ...(optArg ? [optArg] : []), scriptArg);
      execPath = interpPath;
      target = it;
      // The interpreter may be pinned to another tier (e.g. a wasm-app).
      const routed = this._routeForeign(argv);
      if (routed) return execForeign(routed, argv);
    }

    // Applet symlinks (and busybox itself) run the bundled busybox image, which
    // dispatches on argv[0]. Anything else runs its own ELF bytes from the VFS.
    const busyboxNode = this._memfs.resolve("/bin/busybox", true);
    const elfBytes = (busyboxNode && target === busyboxNode && this._busyboxElf)
      ? this._busyboxElf
      : (target.data && target.data.length ? target.data : null);
    // Everything elf.rs would reject is rejected HERE, while the old image is
    // still intact and execve can return an error to it (point of no return
    // is _resetVM below).
    const bad = elfBytes ? checkElf(elfBytes, this._ramSize) : -ERRNO.ENOEXEC;
    if (bad) return fail(bad);
    // A dynamic executable's interpreter must exist and be loadable too.
    const interp = this._interpFor(elfBytes);
    if (typeof interp === "number") return fail(interp);

    // Preserve inherited fds + cwd + tty/termios across the image replacement.
    // Like a real execve, the controlling tty's state (isatty + winsize + the
    // termios flags, incl. OPOST/ONLCR) belongs to the terminal, not the process
    // image, so it must survive the reset — otherwise the new program writes with
    // no output post-processing and every '\n' line-feeds without a carriage
    // return (the classic "staircase"). The block from tty_enabled up to cwd holds
    // tty_enabled, ws_row, ws_col, c_iflag/oflag/cflag/lflag, c_cc[19], c_line.
    const v = this._vmPtr;
    const fdTable = new Uint8Array(this._memory.buffer, v + FD_TABLE_OFF, MAX_FDS * FD_ENTRY_SIZE).slice();
    const cwd = new Uint8Array(this._memory.buffer, v + VM.cwd, CWD_SIZE).slice();
    // The tty / termios block runs from tty_enabled up to cwd.
    const ttyState = new Uint8Array(this._memory.buffer, v + VM.tty_enabled, VM.cwd - VM.tty_enabled).slice();
    const pids = new DataView(this._memory.buffer, v + VM_PID_OFF, 8);
    const pid = pids.getInt32(0, true), ppid = pids.getInt32(4, true);

    // The terminal's pending input survives exec (it isn't the process's).
    const ttyKeep = this._ttyStash();
    this._shmExit(); // the old image's MAP_SHARED stores reach the files
    this._resetVM();
    this._ttyUnstash(ttyKeep);
    // The process (pid, parent) survives its image being replaced.
    if (pid > 0 && X.vm_set_pid) X.vm_set_pid(v, pid, ppid);
    // A vfork child that execs releases its parent (fork: "instances").
    if (pid > 0 && this._procs.length > 1) this._vforkRelease(pid);

    new Uint8Array(this._memory.buffer).set(fdTable, v + FD_TABLE_OFF);
    this._fdHwmRecompute(new DataView(this._memory.buffer));
    new Uint8Array(this._memory.buffer).set(cwd, v + VM.cwd);
    new Uint8Array(this._memory.buffer).set(ttyState, v + VM.tty_enabled);
    // Close-on-exec: fds marked FD_CLOEXEC (O_CLOEXEC opens, F_DUPFD_CLOEXEC,
    // F_SETFD, pipe2/dup3 with O_CLOEXEC) don't survive into the new image.
    this._closeFds(new DataView(this._memory.buffer), true);

    // Load the new image and set up argv/envp.
    const loadRc = this._loadImage(elfBytes, interp);
    const dv2 = new DataView(this._memory.buffer);
    if (loadRc !== 0) {
      // Past the point of no return there is no image to return to: like
      // Linux, the process dies (SIGSEGV), it doesn't resume garbage.
      dv2.setInt32(v + VM.exit_code, 128 + 11, true);  // exit_code
      dv2.setInt32(v + VM.term_sig, 11, true);       // term_sig = SIGSEGV
      dv2.setInt32(v + VM.status, STATUS_FAULT, true);
      return;
    }
    this._setupArgv(argv.length ? argv : [execPath], envp);

    // Resume at the new entry; vm_load_elf set pc/sp, _setupArgv set the argv stack.
    dv2.setInt32(v + VM.status, STATUS_OK, true);
  }

  // ---- Network bridge (Tier 1): host-brokered fetch via /dev/__net__ ----
}

export const execBridgeMethods = ExecBridgeMethods.prototype;
