// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// NanoVM's parallel processes (WS-4 Stage B, `NanoVM.create({ parallel: true })`,
// docs/concurrency.md): forked processes run their vm_step slices in Workers,
// on several cores. Workers execute, the main thread serves: every process's
// memory is shared, so a Worker drives it through its own instance while the
// main thread keeps its instance for the dispatcher, and handles each slice's
// outcome (FS_PENDING, exit, signals) when the slice returns. All host state
// stays on the main thread. The root process (the one run() started) always
// runs on the main thread. Mixed into NanoVM.prototype by nanovm.mjs.
//
// Consistency: a process in a Worker can only add fd references mid-slice (a
// Rust-side dup); dropping one goes through the host, which ends its slice
// first, so reading its fd table live never yields a false zero (pipe EOF,
// a released description). What can't overlap a running slice is writing
// into that process's memory: delivering a signal to it, or SIGCHLD to a
// running parent. Those wait for the in-flight slices (_quiesce).

import { spawnWorker } from "../../../kernel/platform.mjs";
import { VM } from "./vm-layout.generated.mjs";
import { STATUS_OK, STATUS_RUNNING, SC_LEDGER } from "./vm-constants.mjs";

const PIPE_SLOTS = 4096;
/**
 * A slice that stops for the host after fewer instructions than this marks its
 * process host-bound (a quarter of the run loop's 100k budget).
 */
const HOST_BOUND_INSNS = 25_000;
/** Idle Workers kept for the next fork; more are terminated. */
const POOL_MAX = 4;
/** The table's seqlock word, after the (id, state) pairs: odd while being rewritten. */
const PIPE_SEQ = PIPE_SLOTS * 2;

class ParallelMethods {
  /** Whether this VM runs forked processes in Workers. */
  _parallelOn() {
    return !!this._parallel && this._forkMode === "instances" && !this._termEnabled;
  }

  /**
   * On by default (`parallel: false` or NANO_PARALLEL=0 turns it off) where it
   * can work: shared memory that may be posted to a Worker (a cross-origin
   * isolated page, or Node) and Workers. A Worker that can't be spawned or
   * dies falls back to the main thread (_parallelFailed).
   */
  _parallelSetup(opts) {
    const env = globalThis.process?.env?.NANO_PARALLEL;
    const flag = opts.parallel ?? (env === undefined || env === "" ? true : env !== "0");
    const workers = typeof Worker === "function" || !!globalThis.process?.versions?.node;
    this._parallel = !!flag && workers && globalThis.crossOriginIsolated !== false && typeof SharedArrayBuffer === "function";
    this._noWorkers = false;
    this._workerPool = [];
    this._sliceId = 0;
    // (pipe id, state) pairs the Workers' host_pipe_state reads; refreshed
    // before each slice is dispatched.
    this._pipeStatesSab = this._parallel ? new SharedArrayBuffer(PIPE_SLOTS * 8 + 8) : null;
    this._pipeStates = this._pipeStatesSab ? new Int32Array(this._pipeStatesSab) : null;
  }

  /**
   * Rewrite the table under a seqlock: a Worker's slice may be reading it
   * right now (another process's), and retries a lookup that overlapped.
   */
  _refreshPipeStates() {
    const t = this._pipeStates;
    if (!t) return;
    Atomics.add(t, PIPE_SEQ, 1); // odd: rewriting
    t.fill(0, 0, PIPE_SEQ);
    for (const id of this._pipes ? this._pipes.keys() : []) {
      for (let k = 0, i = (id * 2654435761) >>> 0; k < PIPE_SLOTS; k++, i++) {
        const s = i % PIPE_SLOTS;
        if (t[s * 2] === 0) { t[s * 2 + 1] = this._pipeState(id) | 0; t[s * 2] = id; break; }
      }
    }
    Atomics.add(t, PIPE_SEQ, 1); // even: consistent
  }

  /**
   * Workers can't run here after all (one didn't spawn, attach or survive, e.g.
   * a bundle without vm-worker.mjs, or a CSP): processes without a Worker run
   * on the main thread from now on (those with one finish their slices). Said once.
   */
  _parallelFailed(reason) {
    if (this._noWorkers) return;
    this._noWorkers = true;
    for (const w of this._workerPool.splice(0)) w.handle.terminate();
    if (!this._warnedParallel) {
      this._warnedParallel = true;
      console.warn(`NanoVM: parallel processes unavailable (${reason}); running them on the main thread`);
    }
  }

  /** A Worker from the pool, or a new one. */
  _takeWorker() {
    const idle = this._workerPool.pop();
    if (idle) return idle;
    const handle = spawnWorker(new URL("./vm-worker.mjs", import.meta.url).href, {}, [],
      () => new Worker(new URL("./vm-worker.mjs", import.meta.url), { type: "module" }));
    const w = { handle, pending: new Map(), dead: false };
    handle.onMessage((m) => {
      const key = m.attached ? "attach" : m.id;
      const resolve = w.pending.get(key);
      if (resolve) { w.pending.delete(key); resolve(m); }
    });
    // A Worker that fails to load or dies: settle what waits on it (a slice
    // ends as a trap in its process) and stop using Workers.
    handle.onError((e) => {
      w.dead = true;
      const message = String(e?.message ?? e ?? "worker error");
      for (const [key, resolve] of w.pending) {
        resolve(key === "attach" ? { attached: false, error: message } : { id: key, out: [], ledger: [], trap: { name: "WorkerError", message } });
      }
      w.pending.clear();
      this._parallelFailed(message);
    });
    handle.unref();
    return w;
  }

  /**
   * Give process `p` a Worker with its own instance on p's memory. Resolves
   * either way: without a Worker (p.worker stays null) p runs on the main thread.
   */
  async _attachWorker(p) {
    if (p.worker || p.attaching) return p.attaching;
    if (this._noWorkers) return;
    let w;
    try { w = this._takeWorker(); } catch (e) { this._parallelFailed(String(e?.message ?? e)); return; }
    let timer;
    p.attaching = new Promise((resolve) => {
      w.pending.set("attach", resolve);
      // A Worker that never answers (a module that never loads) must not hang
      // the run. Cleared on the answer: its closure reaches p, and so p's memory.
      timer = setTimeout(() => {
        if (w.pending.delete("attach")) resolve({ attached: false, error: "the Worker didn't start within 30 s" });
      }, 30_000);
      timer.unref?.();
      w.handle.ref();
      try {
        w.handle.postMessage({ cmd: "attach", module: this._module, memory: p.memory, pipeStates: this._pipeStatesSab });
      } catch (e) { // e.g. shared memory can't be posted on this page
        w.pending.delete("attach");
        resolve({ attached: false, error: String(e?.message ?? e) });
      }
    }).then((m) => {
      clearTimeout(timer);
      w.handle.unref();
      p.attaching = null;
      if (m && m.attached === false) { w.handle.terminate(); this._parallelFailed(m.error); return; }
      p.worker = w;
      // The process ended while its Worker was starting (yes | head: yes dies of
      // SIGPIPE): hand the Worker back, or it would pin the process's memory.
      if (!this._procs.includes(p)) this._releaseWorker(p);
    });
    return p.attaching;
  }

  /** Return an exited process's Worker to the pool, once it's idle. */
  _releaseWorker(p) {
    const w = p.worker;
    p.worker = null;
    if (!w) return;
    const back = () => {
      if (w.dead || this._noWorkers || this._workerPool.length >= POOL_MAX) { w.handle.terminate(); return; }
      w.handle.postMessage({ cmd: "detach" });
      this._workerPool.push(w);
    };
    if (p.inflight) p.inflight.then(back); else back();
  }

  /** Start one vm_step slice of `p` in its Worker. */
  _dispatchSlice(p, budget) {
    if (p.inflight || !p.worker) return;
    this._refreshPipeStates();
    const id = ++this._sliceId;
    const w = p.worker;
    w.handle.ref();
    p.inflight = new Promise((resolve) => {
      w.pending.set(id, resolve);
      w.handle.postMessage({ cmd: "step", id, vmPtr: this._vmPtr, budget });
    }).then((res) => {
      w.handle.unref();
      p.inflight = null;
      p.slice = res;
      return res;
    });
  }

  /** Whether `q` can run a slice now: not parked, not waiting for the host. */
  _runnable(q) {
    if (q.parked || q.inflight || q.slice || q.bridged) return false;
    const st = this._vmStatusOf(q);
    return st === STATUS_OK || st === STATUS_RUNNING;
  }

  /**
   * Run (or finish) one slice of the current process `p` with the others
   * running in parallel: every other runnable compute-bound forked process
   * gets a slice in its Worker first. Returns the slice's trap, if any
   * ({ name, message }).
   *
   * Workers are for computing. A process whose slices keep stopping early for
   * the host (a syscall the dispatcher serves) runs on the main thread, which
   * has its own instance on the process's memory: in its Worker each request
   * costs a postMessage round trip, ~20x the request (a forwarded read 0.7 us
   * here, ~15 us there). A new child starts that way too, so a fork+exec or a
   * short-lived child never waits for a Worker to attach. Each slice re-decides:
   * one that runs out its budget moves the process (back) to its Worker.
   */
  async _parallelStep(p, budget) {
    for (const q of this._procs) {
      if (q === p || q === this._rootProc || q.hostBound) continue;
      if (!q.worker) { if (!q.attaching && this._runnable(q)) this._attachWorker(q); continue; }
      if (this._runnable(q)) this._dispatchSlice(q, budget);
    }
    if (p === this._rootProc) return this._localStep(p, budget);
    // A slice that ran in p's Worker: its outcome.
    if (p.inflight || p.slice) return this._finishWorkerSlice(p, await this._sliceOf(p), budget);
    // Host-bound, or waiting on the host (a parked request: vm_step does nothing): here.
    const st = this._vmStatusOf(p);
    const runs = st === STATUS_OK || st === STATUS_RUNNING;
    if (p.hostBound || !runs) {
      const trap = this._localStep(p, budget);
      if (runs) this._noteSlice(p, budget);
      return trap;
    }
    // Computing without a Worker yet: start attaching one and run this slice
    // here meanwhile (spawning a Worker takes milliseconds); without Workers
    // (they failed) the process stays on the main thread.
    if (!p.worker) {
      if (!p.attaching) this._attachWorker(p);
      const trap = this._localStep(p, budget);
      this._noteSlice(p, budget);
      return trap;
    }
    this._dispatchSlice(p, budget);
    return this._finishWorkerSlice(p, await this._sliceOf(p), budget);
  }

  /** The result of p's Worker slice (already back, or awaited). */
  _sliceOf(p) {
    return p.slice ?? p.inflight;
  }

  _finishWorkerSlice(p, res, budget) {
    p.slice = null;
    this._applySliceOutput(res);
    this._noteSlice(p, budget);
    return res.trap;
  }

  /**
   * After a slice of `p` ran: host-bound if it stopped for the host (not
   * running, not out of budget) having executed fewer than HOST_BOUND_INSNS
   * instructions (vm.insn_budget holds what the stop left unused; an older
   * build leaves 0, so nothing counts as host-bound there).
   */
  _noteSlice(p, budget) {
    const dv = this._procDv(p);
    const st = dv.getInt32(this._vmPtr + VM.status, true);
    const left = dv.getInt32(this._vmPtr + VM.insn_budget, true);
    p.hostBound = st !== STATUS_OK && st !== STATUS_RUNNING && budget - left < HOST_BOUND_INSNS;
  }

  /** One slice of the current process on the main thread. */
  _localStep(_p, budget) {
    try {
      this._exports.vm_step(this._vmPtr, budget);
      return null;
    } catch (e) {
      return { name: e?.constructor?.name ?? "Error", message: String(e?.message ?? e), error: e };
    }
  }

  /** A slice's console output and syscall-ledger events, in the order the guest produced them. */
  _applySliceOutput(res) {
    for (const [fd, bytes] of res.out ?? []) {
      if (this._onStdoutBytes) this._onStdoutBytes(fd, bytes);
      const text = (this._textDecoder ??= new TextDecoder()).decode(bytes);
      this._stdout += text;
      if (this._onStdout) this._onStdout(text);
    }
    if (res.ledger?.length && SC_LEDGER) for (const nr of res.ledger) SC_LEDGER(nr);
  }

  /** Wait until no forked process has a slice in flight (before writing into another process's memory). */
  async _quiesce() {
    for (;;) {
      const busy = (this._procs || []).map((q) => q.inflight).filter(Boolean);
      if (!busy.length) return;
      await Promise.all(busy);
    }
  }

  /** Terminate every Worker (NanoVM.destroy). */
  _parallelShutdown() {
    for (const q of this._procs || []) if (q.worker) { q.worker.handle.terminate(); q.worker = null; }
    for (const w of this._workerPool || []) w.handle.terminate();
    this._workerPool = [];
  }
}

export const parallelMethods = ParallelMethods.prototype;
