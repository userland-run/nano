// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// The terminal as one device shared by every guest process, and the process
// groups and sessions that address it. Mixed into NanoVM.prototype by
// nanovm.mjs.
//
// With fork: "instances" each process is its own wasm instance, and the
// Rust-side tty state (the line discipline's input ring, the VTE grid, termios
// in the Vm struct) exists once per instance. Linux has one terminal:
//   - The root process's instance (the one run() started) owns it. Keystrokes
//     go through its line discipline at once (echo, editing, ^C), its grid
//     shows everyone's output.
//   - A process in another instance that blocks reading the terminal gets the
//     ready input moved into its own ring (_ttyPull). A forked instance starts
//     with an empty ring, so input is never duplicated.
//   - termios and the window size belong to the terminal: a tcsetattr or
//     TIOCSWINSZ in any process is copied to every process (_ttyShare),
//     including fork parents suspended in serialized mode.
//   - ^C / ^\ signal the terminal's foreground process group (_ttySignalFg),
//     which TIOCSPGRP moves (job control). kill(0 / -pgid / -1) reach groups.
// Process groups and sessions are kept here, by pid: { ppid, pgid, sid }.

import { VM } from "./vm-layout.generated.mjs";
import { ERRNO } from "../../../kernel/index.mjs";
import { FD_TYPE_STDIN, FD_TYPE_PIPE, FD_TYPE_FILE, SYS_SETPGID, SYS_GETPGID, SYS_GETSID, SYS_SETSID } from "./vm-constants.mjs";

const TCSETS = 0x5402, TCSETSW = 0x5403, TCSETSF = 0x5404, TCFLSH = 0x540B;
const TIOCGPGRP = 0x540F, TIOCSPGRP = 0x5410, TIOCSWINSZ = 0x5414, FIONREAD = 0x541B, TIOCGSID = 0x5429;
const SIGWINCH = 28;
const SI_USER = 0, SI_KERNEL = 0x80;
const MOVE_CAP = 8192;

// The terminal's state in the Vm struct: window size and termios.
const TTY_FIELDS = [[VM.ws_row, 2], [VM.ws_col, 2], [VM.c_iflag, 4], [VM.c_oflag, 4], [VM.c_cflag, 4],
  [VM.c_lflag, 4], [VM.c_cc, 19], [VM.c_line, 1]];

class TtyDevice {
  // ---- processes ----

  /** A process's exports / memory (the current one's live in this._exports / _memory). */
  _expOf(p) { return p === this._cur ? this._exports : p.exports; }
  _memOf(p) { return p === this._cur ? this._memory : p.memory; }
  _pidOf(p) { return new DataView(this._memOf(p).buffer).getInt32(this._vmPtr + VM.pid, true) || 1; }

  /**
   * Every live process: a running instance ({ proc }) or a fork parent
   * suspended in serialized mode ({ proc, frame }).
   */
  _tasks() {
    const out = [];
    for (const p of this._procs || []) {
      out.push({ pid: this._pidOf(p), proc: p, frame: null });
      for (const f of (p === this._cur ? this._forkStack : p.forkStack) || []) {
        const t = f.snap.vmStruct;
        out.push({ pid: new DataView(t.buffer, t.byteOffset).getInt32(VM.pid, true) || 1, proc: p, frame: f });
      }
    }
    return out;
  }

  /**
   * Whether process group `pgid` exists in session `sid`: a live member, or a
   * child that exited and isn't reaped yet (a zombie keeps its group, so
   * ash can put a pipeline's later commands in its first one's group).
   */
  _pgExists(pgid, sid, tasks = this._tasks()) {
    const inIt = (pid) => { const e = this._pgOf(pid); return e.pgid === pgid && e.sid === sid; };
    return tasks.some((t) => inIt(t.pid)) || (this._zombies || []).some((z) => inIt(z.pid));
  }

  /** Raise `sig` on a task (code: SI_USER from `from`, or SI_KERNEL). */
  _sendTo(t, sig, from, code = SI_USER) {
    if (t.frame) { (t.frame.pendingSignals ||= []).push({ sig, from }); return; }
    const X = this._expOf(t.proc);
    if (X.vm_raise_signal_info) X.vm_raise_signal_info(this._vmPtr, sig, code, from, 0);
    else if (X.vm_raise_signal) X.vm_raise_signal(this._vmPtr, sig);
    this._wake?.(); // it may be blocked (a sleep, a read): the signal interrupts it
  }

  // ---- process groups and sessions ----

  /** A run starts with the root process (pid 1) leading its group and session, in the foreground. */
  _ttyReset() {
    this._pg = new Map([[1, { ppid: 0, pgid: 1, sid: 1 }]]);
    this._ttyFg = 1;
    this._ttySignals = [];
  }

  _pgOf(pid) {
    if (!this._pg) this._ttyReset();
    let e = this._pg.get(pid);
    if (!e) this._pg.set(pid, (e = { ppid: 1, pgid: 1, sid: 1 }));
    return e;
  }

  /** fork: the child is in its parent's group and session. */
  _pgFork(parentPid, childPid) {
    const p = this._pgOf(parentPid || 1);
    this._pg.set(childPid, { ppid: parentPid || 1, pgid: p.pgid, sid: p.sid });
  }

  /** setpgid / getpgid / getsid / setsid for process `me`. */
  _pgSyscall(nr, a, b, me) {
    const tasks = this._tasks();
    const live = (pid) => tasks.some((t) => t.pid === pid);
    if (nr === SYS_GETPGID || nr === SYS_GETSID) {
      const pid = a === 0 ? me : a;
      if (pid < 0 || (!live(pid) && !this._zombies.some((z) => z.pid === pid))) return -ERRNO.ESRCH;
      const e = this._pgOf(pid);
      return nr === SYS_GETPGID ? e.pgid : e.sid;
    }
    if (nr === SYS_SETSID) {
      // Not for a group leader, nor when another process's group has my id.
      if (tasks.some((t) => this._pgOf(t.pid).pgid === me) || (this._zombies || []).some((z) => this._pgOf(z.pid).pgid === me)) return -ERRNO.EPERM;
      const e = this._pgOf(me);
      e.pgid = me;
      e.sid = me;
      return me;
    }
    if (nr === SYS_SETPGID) {
      const pid = a === 0 ? me : a, pgid = b === 0 ? pid : b;
      if (pgid < 0) return -ERRNO.EINVAL;
      if (!live(pid)) return -ERRNO.ESRCH;
      const t = this._pgOf(pid), m = this._pgOf(me);
      if (pid !== me && t.ppid !== me) return -ERRNO.ESRCH;
      if (t.sid === pid || t.sid !== m.sid) return -ERRNO.EPERM;
      if (pgid !== pid && !this._pgExists(pgid, m.sid, tasks)) return -ERRNO.EPERM;
      t.pgid = pgid;
      return 0;
    }
    return -ERRNO.ENOSYS;
  }

  /**
   * kill(pid ≤ 0, sig) from `me`: 0 = my group, -pgid = that group, -1 =
   * every process but init (the root) and me. Returns 0 or -errno.
   */
  _killGroup(pid, sig, me) {
    const tasks = this._tasks();
    let targets;
    if (pid === -1) targets = tasks.filter((t) => t.pid !== me && t.pid !== 1);
    else {
      const pg = pid === 0 ? this._pgOf(me).pgid : -pid;
      targets = tasks.filter((t) => this._pgOf(t.pid).pgid === pg);
      // A group of only zombies exists (signals to them are no-ops).
      if (!targets.length && (this._zombies || []).some((z) => this._pgOf(z.pid).pgid === pg)) return 0;
    }
    if (!targets.length) return -ERRNO.ESRCH;
    if (sig) for (const t of targets) this._sendTo(t, sig, me);
    return 0;
  }

  // ---- the terminal ----

  /** The terminal's owner: the root process (its instance's ring, line discipline and grid). */
  _ttyOwner() { return this._rootProc || this._cur; }

  /** A per-process scratch buffer in its own linear memory. */
  _ttyScratch(p, len) {
    if (!p.ttyScratch || p.ttyScratchCap < len) {
      p.ttyScratchCap = Math.max(len, 4096);
      p.ttyScratch = this._expOf(p).malloc(p.ttyScratchCap);
    }
    return p.ttyScratch;
  }

  /** Keystrokes into the terminal: the owner's line discipline, then a waiting reader. */
  _ttyInput(bytes) {
    const o = this._ttyOwner(), X = this._expOf(o);
    const at = this._ttyScratch(o, bytes.length);
    new Uint8Array(this._memOf(o).buffer).set(bytes, at);
    X.vm_stdin_push(this._vmPtr, at, bytes.length);
    const sig = X.vm_tty_take_isig ? X.vm_tty_take_isig() : 0;
    if (sig) this._ttySignals.push(sig);
    this._ttyHandOff();
  }

  /** End of input (Ctrl-D from the host): marked in the owner's ring, handed to a waiting reader. */
  _ttyEof() {
    const X = this._expOf(this._ttyOwner());
    if (X.vm_stdin_eof) X.vm_stdin_eof(this._vmPtr);
    this._ttyHandOff();
  }

  /** Give the owner's ready input to a process (in another instance) blocked reading the terminal. */
  _ttyHandOff() {
    const readers = (this._procs || []).filter((p) => p.ttyWait && p !== this._ttyOwner());
    if (!readers.length) return;
    const fg = readers.find((p) => this._pgOf(this._pidOf(p)).pgid === this._ttyFg);
    this._ttyPull(fg || readers[0]);
  }

  /** Move the owner's ready input (and an end-of-file mark) into process `p`'s ring. */
  _ttyPull(p) {
    const o = this._ttyOwner();
    if (p === o || this._expOf(p) === this._expOf(o)) return;
    const OX = this._expOf(o), PX = this._expOf(p);
    if (!OX.vm_stdin_take || !PX.vm_stdin_deliver) return;
    const from = this._ttyScratch(o, MOVE_CAP);
    for (;;) {
      const n = OX.vm_stdin_take(from, MOVE_CAP);
      if (n === 0) return;
      if (n < 0) { PX.vm_stdin_eof?.(this._vmPtr); return; }
      const to = this._ttyScratch(p, n);
      new Uint8Array(this._memOf(p).buffer).set(new Uint8Array(this._memOf(o).buffer, from, n), to);
      PX.vm_stdin_deliver(to, n);
    }
  }

  /** Readable terminal input for process `p` (FIONREAD). */
  _ttyAvail(p) {
    const o = this._ttyOwner();
    const own = this._expOf(o).vm_stdin_avail?.() ?? 0;
    return p === o || this._expOf(p) === this._expOf(o) ? own : own + (this._expOf(p).vm_stdin_avail?.() ?? 0);
  }

  /** Discard the terminal's pending input, everywhere it was handed. */
  _ttyFlush() {
    for (const p of this._procs || []) this._expOf(p).vm_stdin_flush?.();
  }

  /** The current instance's pending terminal input, taken out before an exec resets it. */
  _ttyStash() {
    const X = this._exports;
    if (!X || !X.vm_stdin_take) return null;
    const at = this._ttyScratch(this._cur, MOVE_CAP);
    const parts = [];
    for (;;) {
      const n = X.vm_stdin_take(at, MOVE_CAP);
      if (n === 0) return { parts, eof: false };
      if (n < 0) return { parts, eof: true };
      parts.push(new Uint8Array(this._memory.buffer, at, n).slice());
    }
  }

  /** …and put back after it. */
  _ttyUnstash(keep) {
    if (!keep) return;
    const X = this._exports;
    for (const b of keep.parts) {
      const at = this._ttyScratch(this._cur, b.length);
      new Uint8Array(this._memory.buffer).set(b, at);
      X.vm_stdin_deliver(at, b.length);
    }
    if (keep.eof) X.vm_stdin_eof?.(this._vmPtr);
  }

  /** Copy process `src`'s window size + termios to every other process (and suspended fork parent). */
  _ttyShare(src) {
    const s = new Uint8Array(this._memOf(src).buffer, this._vmPtr);
    for (const t of this._tasks()) {
      if (t.proc === src && !t.frame) continue;
      const d = t.frame ? t.frame.snap.vmStruct : new Uint8Array(this._memOf(t.proc).buffer, this._vmPtr);
      for (const [off, len] of TTY_FIELDS) d.set(s.subarray(off, off + len), off);
    }
  }

  /** Apply `fn(exports, memory)` to every process (host-side tty mode switches). */
  _ttyEach(fn) {
    for (const p of this._procs || [this._cur]) fn(this._expOf(p), this._memOf(p));
  }

  /** A ^C / ^\ / SIGWINCH for the foreground process group. */
  _ttySignalFg(sig) {
    for (const t of this._tasks()) if (this._pgOf(t.pid).pgid === this._ttyFg) this._sendTo(t, sig, 0, SI_KERNEL);
  }

  /** Deliver the signals the line discipline generated since the last turn. */
  _ttyDeliverSignals() {
    if (!this._ttySignals || !this._ttySignals.length) return;
    for (const sig of this._ttySignals.splice(0)) this._ttySignalFg(sig);
  }

  /** The VTE grid is the owner's: feed it output from any process (bytes at `ptr` in `memory`). */
  _termFeed(memory, ptr, len) {
    const o = this._ttyOwner(), X = this._expOf(o), om = this._memOf(o);
    if (!X.term_feed) return;
    if (memory === om) { X.term_feed(ptr, len); return; }
    const at = this._ttyScratch(o, len);
    new Uint8Array(om.buffer).set(new Uint8Array(memory.buffer, ptr, len), at);
    X.term_feed(at, len);
  }

  /**
   * The terminal ioctls the guest forwards (the line discipline already
   * applied what is local to the caller). Returns 0 or -errno.
   */
  _ttyIoctl(dv, fe, req, arg) {
    const me = this._pidOf(this._cur);
    const argp = arg >>> 0;
    const put = (v) => {
      if (!this._guestOk(argp, 4)) return -ERRNO.EFAULT;
      dv.setInt32(this._ramPtr + argp, v, true);
      this._noteWrite(argp, 4);
      return 0;
    };
    switch (req) {
      case TCSETS: case TCSETSW: case TCSETSF:
        this._ttyShare(this._cur);
        if (req === TCSETSF) this._ttyFlush();
        return 0;
      case TIOCSWINSZ: {
        // ws_row + ws_col, against the terminal's size the host last set or saw.
        const win = new DataView(this._memory.buffer).getUint32(this._vmPtr + VM.ws_row, true);
        this._ttyShare(this._cur);
        if (win !== this._ttyWin) { this._ttyWin = win; this._ttySignalFg(SIGWINCH); }
        return 0;
      }
      case TCFLSH:
        if (arg !== 1) this._ttyFlush();
        return 0;
      case TIOCGPGRP:
        return put(this._ttyFg);
      case TIOCGSID:
        return this._pgOf(me).sid === this._pgOf(1).sid ? put(this._pgOf(1).sid) : -ERRNO.ENOTTY;
      case TIOCSPGRP: {
        if (!this._guestOk(argp, 4)) return -ERRNO.EFAULT;
        const pg = dv.getInt32(this._ramPtr + argp, true);
        if (pg < 0) return -ERRNO.EINVAL;
        if (!this._pgExists(pg, this._pgOf(me).sid)) return -ERRNO.EPERM;
        this._ttyFg = pg;
        return 0;
      }
      case FIONREAD: {
        let n = 0;
        if (fe.fd_type === FD_TYPE_STDIN) n = this._ttyAvail(this._cur);
        else if (fe.fd_type === FD_TYPE_PIPE) n = this._pipes?.get(fe.host_fd)?.avail ?? 0;
        else if (fe.fd_type === FD_TYPE_FILE) {
          const d = this._memfs.openFiles.get(fe.host_fd);
          n = d ? Math.max(0, d.node.size - d.offset) : 0;
        }
        return put(Math.min(n, 0x7fffffff));
      }
    }
    return -ERRNO.ENOTTY;
  }
}

export const ttyMethods = TtyDevice.prototype;
