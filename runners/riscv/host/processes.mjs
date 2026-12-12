// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// NanoVM's guest processes: the host side of pipe fds, processes as wasm instances
// (WS-4 Stage A, `fork: "instances"`), the shared host objects behind fds
// (open-file descriptions, pipes), and serialized fork (snapshot/restore).
// Mixed into NanoVM.prototype by nanovm.mjs, so `this` is the VM.

import { VM } from "./vm-layout.generated.mjs";
import { ERRNO } from "../../../kernel/index.mjs";
import { VM_STRUCT_SIZE, FD_TYPE_NONE, FD_TYPE_FILE, FD_TYPE_DIR, FD_TYPE_PIPE, FD_CLOEXEC, FD_TABLE_OFF, FD_ENTRY_SIZE, MAX_FDS, STATUS_OK, STATUS_RUNNING, REG, FD_TYPE_SOCKET, FD_TYPE_EPOLL, FD_TYPE_EVENTFD, FD_TYPE_TIMERFD } from "./vm-constants.mjs";

// ---- Fast fd-table scans ----
// Pipe reader/writer counts and description refcounts are computed on demand by
// scanning every live fd table (so they can't drift from what the guests hold).
// The scan reads the table as int32 words through a view cached per buffer: a
// DataView + closure + generator per call made it most of a pipe op's cost.

/** int32 words per fd entry: fd_type, host_fd, offset (2), flags, fd_flags. */
const FD_W = FD_ENTRY_SIZE >> 2;
const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
/** An int32 as an Int32Array over wasm (little-endian) memory reads it on this host. */
const le32 = LITTLE_ENDIAN ? (v) => v | 0
  : (v) => ((v & 0xff) << 24) | ((v & 0xff00) << 8) | ((v >>> 8) & 0xff00) | (v >>> 24);
const W_PIPE = le32(FD_TYPE_PIPE), W_FILE = le32(FD_TYPE_FILE), W_DIR = le32(FD_TYPE_DIR);
const W_WRONLY = le32(1);
/** vm.fd_hwm (one past the highest fd ever used; 0 = unknown), in words from the table's start. */
const HWM_W = (VM.fd_hwm - FD_TABLE_OFF) >> 2;
/** buffer → (byte offset → the fd table's words, through fd_hwm). Weak: a dead process's memory goes. */
const fdWordViews = new WeakMap();
/** NANO_FD_VERIFY=1 (Node): check every scan's bound — no used fd at or above fd_hwm. */
const VERIFY_HWM = typeof process !== "undefined" && process.env?.NANO_FD_VERIFY === "1";

function fdWords(buf, off) {
  let m = fdWordViews.get(buf);
  if (!m) fdWordViews.set(buf, (m = new Map()));
  let w = m.get(off);
  if (!w) m.set(off, (w = new Int32Array(buf, off, HWM_W + 1)));
  return w;
}

/**
 * fd entries in one table whose type is t1 or t2 and host_fd is `id` (as
 * words), with (flags & mask) === want; stops once `limit` are found. Scans
 * only below the table's fd_hwm (le32 swaps back on a big-endian host).
 */
function countRefs(w, t1, t2, id, mask, want, limit) {
  const hwm = le32(w[HWM_W]);
  const end = hwm > 0 && hwm < MAX_FDS ? hwm * FD_W : MAX_FDS * FD_W;
  if (VERIFY_HWM) {
    for (let o = end; o < MAX_FDS * FD_W; o += FD_W) {
      if (w[o] !== 0) throw new Error(`fd_hwm ${hwm} but fd ${o / FD_W} is in use (type ${le32(w[o])})`);
    }
  }
  let n = 0;
  for (let o = 0; o < end; o += FD_W) {
    const t = w[o];
    if ((t === t1 || t === t2) && w[o + 1] === id && (w[o + 4] & mask) === want && ++n >= limit) break;
  }
  return n;
}

const PAGE = 4096;
/** The stack area below the stack top (syscall.rs STACK_RESERVE, the RLIMIT_STACK reported). */
const STACK_RESERVE = 8 << 20;

/**
 * Call fn(start, end) for each maximal run of 4 KiB pages in [from, to) of
 * `bytes` (byte offsets) holding a non-zero byte; `words` views the same
 * buffer. Whole pages are tested eight words per step (4-5x faster than one).
 */
function forNonZeroRuns(bytes, words, from, to, fn) {
  if (to <= from) return;
  let run = -1; // start of a run of non-zero pages
  for (let pg = from; pg < to; pg += PAGE) {
    const end = Math.min(pg + PAGE, to);
    let nonzero = false;
    if ((pg & 3) === 0 && end - pg === PAGE) {
      for (let w = pg >> 2, we = end >> 2; w < we; w += 8) {
        if ((words[w] | words[w + 1] | words[w + 2] | words[w + 3] | words[w + 4] | words[w + 5] | words[w + 6] | words[w + 7]) !== 0) { nonzero = true; break; }
      }
    } else if ((pg & 3) === 0 && (end & 3) === 0) {
      for (let w = pg >> 2, we = end >> 2; w < we; w++) if (words[w] !== 0) { nonzero = true; break; }
    } else {
      for (let b = pg; b < end; b++) if (bytes[b] !== 0) { nonzero = true; break; }
    }
    if (nonzero) { if (run < 0) run = pg; }
    else if (run >= 0) { fn(run, pg); run = -1; }
  }
  if (run >= 0) fn(run, to);
}

/** [start, end) ranges sorted and merged where they overlap or touch; empty ones dropped. */
function mergeRanges(ranges) {
  const merged = [];
  for (const [a, b] of ranges.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0])) {
    const last = merged[merged.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else merged.push([a, b]);
  }
  return merged;
}

/** A process's turn on the main thread when others are ready too (_turnOver). */
const TURN_MS = 2;

class ProcessMethods {
  /** countRefs over every live fd table: the current process's, the other instances', suspended fork parents'. */
  _countFdRefs(t1, t2, hostId, mask, want, limit) {
    const id = le32(hostId);
    let n = countRefs(fdWords(this._memory.buffer, this._vmPtr + FD_TABLE_OFF), t1, t2, id, mask, want, limit);
    if (n >= limit) return n;
    const stacks = [this._forkStack];
    for (const p of this._procs || []) {
      if (p === this._cur) continue;
      n += countRefs(fdWords(p.memory.buffer, this._vmPtr + FD_TABLE_OFF), t1, t2, id, mask, want, limit - n);
      if (n >= limit) return n;
      stacks.push(p.forkStack);
    }
    for (const stack of stacks) {
      for (const frame of stack || []) {
        const t = frame.snap.vmStruct;
        n += countRefs(fdWords(t.buffer, t.byteOffset + FD_TABLE_OFF), t1, t2, id, mask, want, limit - n);
        if (n >= limit) return n;
      }
    }
    return n;
  }

  _pipeGet(id) {
    let p = this._pipes.get(id);
    if (!p) { p = { chunks: [], head: 0, headOff: 0, avail: 0 }; this._pipes.set(id, p); }
    return p;
  }

  /**
   * ppoll/epoll readiness input for pipe `id`: bits 0-23 bytes queued
   * (saturated), bit 24 a write end is open, bit 25 a read end is open — in
   * any live process (fork parents suspended on _forkStack included).
   */
  _pipeState(id) {
    const p = this._pipes && this._pipes.get(id);
    const avail = Math.min(p ? p.avail : 0, 0xffffff);
    return (avail | (this._pipeHasEnd(id, true) ? 1 << 24 : 0) | (this._pipeHasEnd(id, false) ? 1 << 25 : 0)) >>> 0;
  }

  // ============================================================
  // Guest processes as instances (WS-4 Stage A, `fork: "instances"`)
  // ============================================================

  /** Make `p` the process the host's state (_exports/_memory) refers to. */
  _switchTo(p) {
    if (p === this._cur) return;
    this._cur.exports = this._exports;
    this._cur.memory = this._memory;
    this._cur.forkStack = this._forkStack;
    this._cur = p;
    this._exports = p.exports;
    this._memory = p.memory;
    this._forkStack = p.forkStack || (p.forkStack = []);
  }

  /**
   * A process holding sockets, epoll, eventfd or timerfd fds forks the
   * serialized way even under fork: "instances": that state lives in Rust
   * statics, which a copy would split between parent and child (a forking
   * server sharing its listening socket). docs/concurrency.md.
   */
  _holdsKernelObjects(dv) {
    for (let i = 0; i < MAX_FDS; i++) {
      const t = dv.getInt32(this._vmPtr + FD_TABLE_OFF + i * FD_ENTRY_SIZE, true);
      if (t === FD_TYPE_SOCKET || t === FD_TYPE_EPOLL || t === FD_TYPE_EVENTFD || t === FD_TYPE_TIMERFD) return true;
    }
    return false;
  }


  /**
   * Whether the current process's turn is over, with several processes: it
   * can't run on (a request waiting for the host, a park, an exit, a vfork
   * child to wait for, a bridged program), it has had TURN_MS, or (parallel)
   * another process's Worker slice is back and waits to be handled. A process
   * whose requests complete at once keeps running, as on Linux until its time
   * slice ends or it blocks: switching after every request made a pipe reader
   * wake for every write (64 B at a time) and re-polled every parked process.
   */
  _turnOver() {
    const p = this._cur;
    if (p.vforkChild || p.bridged || !this._procs.includes(p)) return true;
    const st = this._vmStatusOf(p);
    if (st !== STATUS_OK && st !== STATUS_RUNNING) return true;
    if (performance.now() - this._turnStart >= TURN_MS) return true;
    if (this._parallelOn && this._parallelOn()) {
      for (const q of this._procs) if (q !== p && q.slice) return true;
    }
    return false;
  }

  /** A DataView of process `p`'s memory, kept until the memory grows. */
  _procDv(p) {
    const buf = p === this._cur ? this._memory.buffer : p.memory.buffer;
    if (p.dvBuf !== buf) { p.dvBuf = buf; p.dv = new DataView(buf); }
    return p.dv;
  }

  /** Process `p`'s vm status (STATUS_*), from its memory. */
  _vmStatusOf(p) {
    return this._procDv(p).getInt32(this._vmPtr + VM.status, true);
  }

  /** Round-robin: switch to the next process that isn't waiting for a vfork child. */
  _nextProc() {
    const n = this._procs.length;
    // Parallel (Stage B): prefer a process the main thread can serve right
    // now — a finished Worker slice, the root, or a parked request to retry —
    // over one whose slice is still running.
    if (this._parallelOn && this._parallelOn()) {
      for (let k = 1; k <= n; k++) {
        const p = this._procs[(this._rr + k) % n];
        if (p.vforkChild || (p.inflight && !p.slice) || (p.bridged && p.bridgedCode === undefined)) continue;
        this._rr = (this._rr + k) % n;
        this._switchTo(p);
        return;
      }
    }
    for (let k = 1; k <= n; k++) {
      const p = this._procs[(this._rr + k) % n];
      if (p.vforkChild || (p.bridged && p.bridgedCode === undefined)) continue;
      this._rr = (this._rr + k) % n;
      this._switchTo(p);
      return;
    }
  }

  /**
   * fork as a new instance: a fresh shared Memory with the parent's used bytes
   * (Rust statics minus the decoded-block cache, heap/mmap, stack, the Vm
   * struct and host buffers after RAM), the compiled module instantiated on
   * it. clone returns 0 in the child and the child's pid in the parent; a
   * vfork parent waits until the child execs or exits.
   */
  async _forkInstance({ childPid, parentPid, stack, vfork }) {
    const parent = this._cur;
    const X = this._exports;
    const v = this._vmPtr;
    const pdv = new DataView(this._memory.buffer);
    const brk = Number(pdv.getBigUint64(v + VM.brk_current, true));
    const mmapNext = Number(pdv.getBigUint64(v + VM.mmap_next_addr, true));
    const lowEnd = Math.min(Math.max(brk, mmapNext), this._ramSize);
    const sp = Number(pdv.getBigUint64(v + REG(2), true));
    const stackStart = Math.max(lowEnd, (sp - 65536) & ~0xfff);
    const memory = new WebAssembly.Memory({ initial: this._memory.buffer.byteLength / 65536, maximum: 32768, shared: true });
    const src = new Uint8Array(this._memory.buffer), dst = new Uint8Array(memory.buffer);
    const bStart = X.vm_blocks_ptr ? X.vm_blocks_ptr() : 0, bEnd = bStart + (X.vm_blocks_size ? X.vm_blocks_size() : 0);
    // Copy only the 4 KiB pages that aren't all zero: a fresh Memory is zero
    // already, and its untouched pages cost no RSS. A parent's heap/mmap
    // high-water mark is mostly pages it never wrote (a shell: ~78 MiB copied
    // in full, a few MiB of it real).
    const words = new Int32Array(this._memory.buffer);
    const copy = (from, to) => forNonZeroRuns(src, words, from, to, (a, b) => dst.set(src.subarray(a, b), a));
    // The Rust statics below guest RAM, minus what the child doesn't need
    // (vm_fork_skip: the shadow stack, the block cache — the child starts with
    // an empty cache and drops the copied page table's code marks — and the
    // terminal grid, which only its owner uses); an older build skips the block
    // cache only.
    const fresh = !!(X.vm_fork_child_blocks && X.vm_fork_skip);
    const skip = [[bStart, bEnd]];
    if (fresh) {
      const at = X.vm_fork_skip() >>> 0, t = new Uint32Array(this._memory.buffer, at, 1 + 2 * 8);
      for (let i = 0; i < t[0]; i++) skip.push([t[1 + 2 * i], t[2 + 2 * i]]);
    }
    let from = 0;
    for (const [a, b] of skip.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0])) {
      copy(from, Math.min(a, this._ramPtr));
      from = Math.max(from, b);
    }
    copy(from, this._ramPtr);
    for (const [a, b] of this._forkGuestRanges(pdv, lowEnd, stackStart)) copy(this._ramPtr + a, this._ramPtr + b);
    // After guest RAM: the Vm struct and the host's scratch.
    copy(this._ramPtr + this._ramSize, src.length);
    const instance = await WebAssembly.instantiate(this._module, {
      env: { ...this._importEnv, memory, console_write: (fd, ptr, len) => this._consoleWrite(memory, fd, ptr, len) },
    });
    // hostBound: its first slices run on the main thread (parallel.mjs) — most
    // children exec or exit after a few syscalls; one that computes moves to a Worker.
    const child = { pid: childPid, ppid: parentPid, exports: instance.exports, memory, parked: false, vforkChild: 0, hostBound: true };
    // Parent: clone() returns the child's pid (a vfork parent only once the child execs or exits).
    if (vfork) parent.vforkChild = childPid;
    else {
      this._setA0(pdv, childPid);
      pdv.setInt32(v + VM.status, STATUS_OK, true);
    }
    // Child: an empty block cache (it was not copied), its own pid, clone() = 0.
    this._procs.push(child);
    this._switchTo(child);
    const cX = this._exports, cdv = new DataView(this._memory.buffer);
    if (fresh) cX.vm_fork_child_blocks();
    else if (cX.vm_reset_blocks) cX.vm_reset_blocks();
    if (cX.vm_set_pid) cX.vm_set_pid(v, childPid, parentPid);
    // Pending terminal input stays with the terminal (tty-device.mjs), not copied;
    // timers and CPU time aren't inherited either.
    cX.vm_stdin_reset?.();
    cX.vm_fork_child?.();
    this._pgFork(parentPid, childPid);
    this._shmFork(parentPid, childPid);
    if (stack) cdv.setBigUint64(v + REG(2), BigInt(stack), true);
    this._setA0(cdv, 0);
    cdv.setInt32(v + VM.status, STATUS_OK, true);
    this._switchTo(parent);
  }

  /**
   * The guest ranges [start, end) a fork copies, merged: what the emulator
   * says the program can have written (vm_fork_ranges: image + heap, mmap
   * region, MAP_FIXED span, live stack — not the unmapped gap after the
   * break, which made every fork scan 64 MiB of zeros), or with an older
   * build everything below both frontiers and the stack from 64 KiB below sp.
   */
  /** [lowEnd, stackStart] of the current process: below both frontiers, and the stack from 64 KiB below sp. */
  _forkFrontiers() {
    const dv = new DataView(this._memory.buffer), v = this._vmPtr;
    const brk = Number(dv.getBigUint64(v + VM.brk_current, true));
    const mmapNext = Number(dv.getBigUint64(v + VM.mmap_next_addr, true));
    const lowEnd = Math.min(Math.max(brk, mmapNext), this._ramSize);
    const sp = Number(dv.getBigUint64(v + REG(2), true));
    return [lowEnd, Math.max(lowEnd, (sp - 65536) & ~0xfff)];
  }

  _forkGuestRanges(dv, lowEnd, stackStart) {
    const X = this._exports;
    let ranges;
    if (X.vm_fork_ranges) {
      const at = X.vm_fork_ranges(this._vmPtr) >>> 0;
      const n = Number(dv.getBigUint64(at, true));
      ranges = [];
      for (let i = 0; i < n; i++) {
        ranges.push([Number(dv.getBigUint64(at + 8 + 16 * i, true)), Number(dv.getBigUint64(at + 16 + 16 * i, true))]);
      }
    } else {
      ranges = [[0, lowEnd], [stackStart, this._ramSize]];
    }
    return mergeRanges(ranges);
  }

  /** A vfork child exec'd or exited: its parent's clone() returns now. */
  _vforkRelease(childPid) {
    for (const p of this._procs) {
      if (p.vforkChild !== childPid) continue;
      p.vforkChild = 0;
      const dv = new DataView(p.memory.buffer);
      dv.setBigInt64(this._vmPtr + REG(10), BigInt(childPid), true);
      dv.setInt32(this._vmPtr + VM.status, STATUS_OK, true);
    }
  }

  /** The current (non-root) process exited: reap its fds, leave a zombie, tell the parent. */
  _procExit() {
    const p = this._cur;
    const X = this._exports;
    const z = { pid: p.pid, ppid: p.ppid, exitCode: X.vm_exit_code(this._vmPtr), signal: this._termSig() };
    if (X.vm_fork_exit) X.vm_fork_exit(this._vmPtr);
    this._closeFds(new DataView(this._memory.buffer), false);
    this._zombies.push(z);
    this._vforkRelease(p.pid);
    const parent = this._procs.find((q) => q.pid === p.ppid);
    this._procs.splice(this._procs.indexOf(p), 1);
    this._switchTo(parent || this._rootProc);
    if (parent && this._exports.vm_raise_signal_info) {
      this._exports.vm_raise_signal_info(this._vmPtr, 17, z.signal ? 2 : 1, z.pid, z.signal || z.exitCode);
    }
    this._rr = Math.max(0, this._procs.indexOf(this._cur));
  }

  /**
   * The current process can't proceed (a blocking pipe op or wait4 the host
   * parked). A pending signal interrupts it (EINTR, or SA_RESTART); otherwise
   * it stays FS_PENDING and is retried on its next turn.
   */
  _parkCurrent() {
    if (this._exports.vm_interrupt_pending && this._exports.vm_interrupt_pending(this._vmPtr)) return false;
    this._parked = true;
    return true;
  }

  /**
   * Number of open fds on pipe `id`'s write end (writer) or read end, all
   * processes; counting stops at `limit` (callers that only ask "any?" pass 1).
   */
  _pipeEnds(id, writer, limit = Infinity) {
    // An inotify instance has a phantom writer: an empty queue blocks, it isn't EOF.
    if (writer && this._inotify && this._inotify.has(id)) return 1;
    return this._countFdRefs(W_PIPE, W_PIPE, id, W_WRONLY, writer ? W_WRONLY : 0, limit);
  }

  /** Some process holds pipe `id`'s write end (writer) or read end. */
  _pipeHasEnd(id, writer) {
    return this._pipeEnds(id, writer, 1) > 0;
  }

  /** The pipe holds a full buffer and still has a reader (so a writer must wait). */
  _pipeFull(id) {
    const p = this._pipes && this._pipes.get(id);
    return !!p && p.avail >= this.constructor.PIPE_CAPACITY && this._pipeHasEnd(id, false);
  }

  /** A pipe write with no read end left: EPIPE, and SIGPIPE for the writer. */
  _pipeBroken(id) {
    if (this._pipeHasEnd(id, false)) return false;
    if (this._exports.vm_raise_signal) this._exports.vm_raise_signal(this._vmPtr, 13);
    return true;
  }

  /** Append guest bytes to a pipe buffer. */
  _pipeWrite(id, srcPhys, count) {
    if (count <= 0) return 0;
    const p = this._pipeGet(id);
    p.chunks.push(new Uint8Array(this._memory.buffer, srcPhys, count).slice());
    p.avail += count;
    // A pipe feeding a bridged foreign-tier program: straight through.
    if (this._bridgeFeeds && this._bridgeFeeds.has(id)) this._drainFeed(id);
    return count;
  }

  /**
   * Drain up to `count` bytes from a pipe buffer; 0 = EOF (writer finished).
   * Consumes from a head cursor (chunk index + offset) — O(bytes copied), not a
   * rescan from the first chunk ever written — and drops drained chunks.
   */
  _pipeRead(id, dstPhys, count) {
    if (this._inotify && this._inotify.has(id)) return this._inotifyRead(id, dstPhys, count); // whole events
    const p = this._pipes.get(id);
    if (!p || p.avail <= 0 || count <= 0) return 0;
    const n = Math.min(count, p.avail);
    const dst = new Uint8Array(this._memory.buffer, dstPhys, n);
    let copied = 0;
    while (copied < n) {
      const ch = p.chunks[p.head];
      const take = Math.min(ch.length - p.headOff, n - copied);
      dst.set(ch.subarray(p.headOff, p.headOff + take), copied);
      copied += take;
      p.headOff += take;
      if (p.headOff >= ch.length) { p.chunks[p.head++] = null; p.headOff = 0; }
    }
    if (p.head >= p.chunks.length) { p.chunks = []; p.head = 0; }
    else if (p.head >= 64 && p.head * 2 >= p.chunks.length) { p.chunks = p.chunks.slice(p.head); p.head = 0; }
    p.avail -= copied;
    return copied;
  }

  // ---- Shared host objects behind guest fds (open-file descriptions, pipes) ----
  //
  // FILE/DIR fds point at a MemFS open-file description (memfs.openFiles[host_fd]:
  // node + offset + status flags); PIPE fds at a pipe buffer (this._pipes[id]).
  // dup/dup2/F_DUPFD copy the fd entry and fork copies the whole table, so every
  // copy shares the SAME description — one offset, as POSIX requires. The
  // reference count is the number of fd entries that point at it across all
  // live processes: the running one plus every fork parent suspended on
  // _forkStack. It is computed on demand (a 64-entry scan per table) rather than
  // tracked incrementally, so it can't drift; the description is released
  // exactly when the last referencing fd goes away.

  /** Number of live fd entries (all processes) referencing a host object. */
  _hostRefs(fdType, hostFd) {
    const isPipe = fdType === FD_TYPE_PIPE;
    let n = isPipe ? this._countFdRefs(W_PIPE, W_PIPE, hostFd, 0, 0, Infinity)
      : this._countFdRefs(W_FILE, W_DIR, hostFd, 0, 0, Infinity);
    // A MAP_SHARED mapping holds its description open too (shared-maps.mjs).
    if (!isPipe && this._shmRefs) n += this._shmRefs(hostFd);
    return n;
  }

  /**
   * flock(2) on `node` for the open file description `owner` (a host fd):
   * op LOCK_SH 1 / LOCK_EX 2 / LOCK_UN 8, | LOCK_NB 4. Returns 0, -EAGAIN
   * (LOCK_NB and held), or null: the caller must wait (park and retry).
   */
  _flock(node, owner, op) {
    const locks = (this._flocks ??= new Map());
    let l = locks.get(node);
    if (!l) locks.set(node, (l = { ex: -1, sh: new Set() }));
    const cmd = op & ~4;
    if (cmd === 8) {
      if (l.ex === owner) l.ex = -1;
      l.sh.delete(owner);
    } else {
      const others = l.sh.size - (l.sh.has(owner) ? 1 : 0);
      const busy = cmd === 2 ? (l.ex !== -1 && l.ex !== owner) || others > 0 : l.ex !== -1 && l.ex !== owner;
      if (busy) return (op & 4) ? -ERRNO.EAGAIN : null;
      if (cmd === 2) { l.sh.delete(owner); l.ex = owner; } else { if (l.ex === owner) l.ex = -1; l.sh.add(owner); }
    }
    if (l.ex === -1 && !l.sh.size) locks.delete(node);
    return 0;
  }

  /** The open file description `owner` closed: its flock is released. */
  _flockDrop(owner) {
    if (!this._flocks) return;
    for (const [node, l] of this._flocks) {
      if (l.ex === owner) l.ex = -1;
      l.sh.delete(owner);
      if (l.ex === -1 && !l.sh.size) this._flocks.delete(node);
    }
  }

  /** A fd referencing (fdType, hostFd) went away: free the object if it was the last. */
  _releaseHost(fdType, hostFd) {
    if (hostFd < 0) return; // sentinel fds (/dev/__snapshot__, /dev/__net__)
    if (fdType !== FD_TYPE_FILE && fdType !== FD_TYPE_DIR && fdType !== FD_TYPE_PIPE) return;
    if (this._hostRefs(fdType, hostFd) > 0) return;
    if (fdType === FD_TYPE_PIPE) {
      if (this._pipes) this._pipes.delete(hostFd);
      if (this._inotify) this._inotify.delete(hostFd);
    } else {
      this._flockDrop(hostFd); // the description's flock goes with it
      this._inotifyClosed(hostFd); // IN_CLOSE_WRITE
      this._memfs.close(hostFd);
    }
  }

  /** Clear guest fds (all, or only FD_CLOEXEC ones) in the current table and release what they held. */
  _closeFds(dv, onlyCloexec) {
    const dropped = [];
    for (let i = 0; i < MAX_FDS; i++) {
      const fe = this._fdRead(dv, i);
      if (fe.fd_type === FD_TYPE_NONE) continue;
      if (onlyCloexec && !(fe.fd_flags & FD_CLOEXEC)) continue;
      this._fdClear(dv, i);
      dropped.push(fe);
    }
    for (const fe of dropped) this._releaseHost(fe.fd_type, fe.host_fd);
  }

  /** Tell the VM the host wrote guest RAM directly (drops stale decoded code blocks). */
  _noteWrite(guestAddr, len) {
    const X = this._exports;
    if (len > 0 && X && X.vm_note_host_write) X.vm_note_host_write(guestAddr >>> 0, len >>> 0);
  }

  /** True when [guestAddr, guestAddr+len) lies inside guest RAM. */
  _guestOk(guestAddr, len) {
    return guestAddr >= 0 && len >= 0 && guestAddr + len <= this._ramSize;
  }

  /** Capture parent process state for a serialized fork (struct + used RAM). */
  _forkSnapshot() {
    const X = this._exports;
    const dv = new DataView(this._memory.buffer);
    const v = this._vmPtr;
    const brkCurrent = Number(dv.getBigUint64(v + VM.brk_current, true));
    const mmapNext = Number(dv.getBigUint64(v + VM.mmap_next_addr, true));
    const lowEnd = Math.min(Math.max(brkCurrent, mmapNext), this._ramSize);
    const sp = Number(dv.getBigUint64(v + REG(2), true));
    const stackStart = Math.max(lowEnd, (sp - 65536) & ~0xFFF);
    // Signal handler tables live in Rust statics (not the Vm struct / guest RAM),
    // so capture them separately — a forked child's execve() resets them and would
    // otherwise wipe the PARENT shell's handlers (e.g. its interactive SIGINT
    // handler, so Ctrl-C at the next prompt would kill the shell instead of the
    // input line).
    let sigState = null, sigAddr = 0;
    if (X.vm_signals_dump) {
      sigAddr = X.vm_signals_dump();
      sigState = new Uint8Array(this._memory.buffer, sigAddr, X.vm_signals_dump_len?.() ?? 2 * 64 * 8).slice();
    }
    const mmapFreeSize = X.vm_mmap_free_size?.() ?? 0;
    const mmapFree = mmapFreeSize
      ? new Uint8Array(this._memory.buffer, X.vm_mmap_free_ptr(), mmapFreeSize).slice()
      : null;
    // Page permissions live in a Rust static too, and the child's execve resets them.
    const protLen = X.vm_prot_len?.() ?? 0;
    const prot = protLen ? new Uint8Array(this._memory.buffer, X.vm_prot_ptr(), protLen).slice() : null;
    // Guest memory: the non-zero pages of what the program can have written
    // (_forkGuestRanges), not everything below both frontiers (64 MiB and more:
    // the gap after the break) and the stack.
    const ranges = this._forkGuestRanges(dv, lowEnd, stackStart);
    const bytes = new Uint8Array(this._memory.buffer), words = new Int32Array(this._memory.buffer);
    const runs = [];
    for (const [a, b] of ranges) {
      forNonZeroRuns(bytes, words, this._ramPtr + a, this._ramPtr + b, (x, y) => runs.push([x - this._ramPtr, bytes.slice(x, y)]));
    }
    // The MAP_FIXED span is a Rust static too, which the child's execve resets.
    const fixedSpan = X.vm_fixed_span_ptr ? new Uint8Array(this._memory.buffer, X.vm_fixed_span_ptr(), 16).slice() : null;
    return {
      vmStruct: new Uint8Array(this._memory.buffer, v, VM_STRUCT_SIZE).slice(),
      ranges,
      runs,
      sp,
      sigState,
      sigAddr,
      mmapFree,
      prot,
      fixedSpan,
    };
  }

  /** Restore parent process state captured by _forkSnapshot. */
  _forkRestore(snap) {
    // Decoded blocks are keyed by guest address only. The child ran in place —
    // and after an execve, a different image lives at the same addresses — so
    // the parent must not resume on the child's cached blocks.
    if (this._exports.vm_reset_blocks) this._exports.vm_reset_blocks();
    const mem = new Uint8Array(this._memory.buffer), words = new Int32Array(this._memory.buffer);
    // The child ran in place (after an execve, a fresh image grew its own heap,
    // mmap region and stack here). Everything it can have written — its own
    // ranges now, the parent's, the stack area the parent's stack grows into —
    // reads as zero again (only its non-zero pages are touched), then the
    // parent's saved pages go back: the parent's memory is as it was, and the
    // rest as fresh as before the fork.
    const childRanges = this._forkGuestRanges(new DataView(this._memory.buffer), ...this._forkFrontiers());
    const stackLo = Math.max(0, this._ramSize - STACK_RESERVE);
    const parentStack = Math.max(stackLo, (snap.sp - 65536) & ~0xfff);
    const dirty = mergeRanges([...childRanges, ...snap.ranges, [stackLo, parentStack]]);
    for (const [a, b] of dirty) forNonZeroRuns(mem, words, this._ramPtr + a, this._ramPtr + Math.min(b, this._ramSize), (x, y) => mem.fill(0, x, y));
    mem.set(snap.vmStruct, this._vmPtr);
    for (const [at, bytes] of snap.runs) mem.set(bytes, this._ramPtr + at);
    // The child's munmap/execve can change the free list independently of
    // the frontier in vmStruct. Restore it even when the parent had no entries.
    const X = this._exports;
    if (snap.mmapFree) mem.set(snap.mmapFree, X.vm_mmap_free_ptr());
    X.vm_mmap_free_set_size?.(snap.mmapFree?.length ?? 0);
    if (snap.fixedSpan) mem.set(snap.fixedSpan, X.vm_fixed_span_ptr());
    if (X.vm_prot_restored) {
      if (snap.prot) mem.set(snap.prot, X.vm_prot_ptr());
      X.vm_prot_restored(snap.prot?.length ?? 0);
    }
    // Restore the parent's signal handler tables (see _forkSnapshot) so the child's
    // execve() reset can't leave the shell with a default (fatal) SIGINT.
    if (snap.sigState && X.vm_signals_load) {
      new Uint8Array(this._memory.buffer, snap.sigAddr, snap.sigState.length).set(snap.sigState);
      X.vm_signals_load();
    }
  }
}

export const processMethods = ProcessMethods.prototype;
