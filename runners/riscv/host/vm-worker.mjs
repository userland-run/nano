// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// A Worker that runs one guest process's vm_step slices (WS-4 Stage B,
// `parallel: true`, docs/concurrency.md). Workers execute, the main thread
// serves: the process's instance memory is shared, so this Worker has its own
// instance on it, while the main thread keeps every host structure and
// handles each slice's outcome (FS_PENDING requests, exits, signals) when the
// slice returns.
//
// Messages in:  { cmd: "attach", module, memory, pipeStates }
//               { cmd: "step", id, vmPtr, budget }
// Messages out: { attached: true } | { id, out: [[fd, bytes]...], ledger: [nr...], trap }

import { workerContext } from "../../../kernel/platform.mjs";

/** performance.timeOrigin, read once (its getter is slow; host_now_ms runs twice per slice). */
const TIME_ORIGIN = performance.timeOrigin;

// No top-level await: bundlers may build a worker entry as a classic script
// (Vite's default worker format is IIFE). A failed start is rethrown as an
// uncaught error, which the parent sees as the Worker's error event.
async function main() {
  const ctx = await workerContext();
  let instance = null;
  let memory = null;
  let pipeStates = null; // Int32Array [id, state] pairs the main thread refreshes before each slice
  let out = [];
  let ledger = [];

  // A pipe the table doesn't list yet (nothing written to it before the last
  // refresh): both ends open, nothing buffered. Not ready, so a poll parks and
  // the main thread decides on the live state. Reporting 0 would mean "no writer
  // left", which is EOF.
  const UNLISTED = ((1 << 24) | (1 << 25)) >>> 0;

  function lookup(id) {
    // Open addressing over (id, state) pairs; the main thread writes the same layout.
    const slots = (pipeStates.length - 2) >> 1;
    for (let k = 0, i = (id * 2654435761) >>> 0; k < slots; k++, i++) {
      const s = i % slots;
      const key = pipeStates[s * 2];
      if (key === id) return pipeStates[s * 2 + 1] >>> 0;
      if (key === 0) return UNLISTED;
    }
    return UNLISTED;
  }

  function pipeState(id) {
    if (!pipeStates) return UNLISTED;
    // Seqlock: retry a lookup that overlapped a rewrite (the seq word follows the pairs).
    const seqAt = pipeStates.length - 2;
    for (;;) {
      const before = Atomics.load(pipeStates, seqAt);
      if (before & 1) continue;
      const v = lookup(id);
      if (Atomics.load(pipeStates, seqAt) === before) return v;
    }
  }

  function imports() {
    return {
      env: {
        memory,
        abort_js() { throw new Error("VM abort"); },
        // The syscall ledger (trace builds) is replayed by the main thread.
        debug_log(v) { if (((v >>> 24) & 0xff) === 0x0A) ledger.push(v & 0xffff); },
        emscripten_random() { return Math.random(); },
        host_random_fill(ptr, len) {
          // getRandomValues refuses a view of shared memory: fill a copy.
          for (let off = 0; off < len; off += 65536) {
            const n = Math.min(65536, len - off);
            const tmp = new Uint8Array(n);
            crypto.getRandomValues(tmp);
            new Uint8Array(memory.buffer, (ptr >>> 0) + off, n).set(tmp);
          }
        },
        host_pipe_state(id) { return pipeState(id); },
        host_now_ms() { return TIME_ORIGIN + performance.now(); },
        emscripten_date_now() { return Date.now(); },
        // The guest may reuse its buffer before the main thread looks: copy now,
        // and the bytes travel with the slice's result, in order.
        console_write(fd, ptr, len) { out.push([fd, new Uint8Array(memory.buffer, ptr, len).slice()]); },
      },
    };
  }

  ctx.onMessage(async (m) => {
    if (m.cmd === "attach") {
      memory = m.memory;
      pipeStates = m.pipeStates ? new Int32Array(m.pipeStates) : null;
      // The module's data segments are passive and initialized once, so a
      // second instance on a live memory leaves it untouched.
      instance = await WebAssembly.instantiate(m.module, imports()); // a Module in → an Instance out
      ctx.post({ attached: true });
      return;
    }
    // Back in the pool: let go of the exited process's instance and memory, so
    // they can be collected (an idle Worker would otherwise pin a whole Memory).
    if (m.cmd === "detach") {
      instance = null;
      memory = null;
      pipeStates = null;
      return;
    }
    if (m.cmd === "step") {
      out = [];
      ledger = [];
      let trap = null;
      try {
        instance.exports.vm_step(m.vmPtr, m.budget);
      } catch (e) {
        trap = { name: e?.constructor?.name ?? "Error", message: String(e?.message ?? e) };
      }
      ctx.post({ id: m.id, out, ledger, trap });
    }
  });
}
main().catch((e) => setTimeout(() => { throw e; }));
