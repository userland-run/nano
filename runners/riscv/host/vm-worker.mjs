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

const ctx = await workerContext();
let instance = null;
let memory = null;
let pipeStates = null; // Int32Array [id, state] pairs the main thread refreshes before each slice
let out = [];
let ledger = [];

function pipeState(id) {
  if (!pipeStates) return 0;
  // Open addressing over (id, state) pairs; the main thread writes the same layout.
  const slots = pipeStates.length >> 1;
  for (let k = 0, i = (id * 2654435761) >>> 0; k < slots; k++, i++) {
    const s = i % slots;
    const key = Atomics.load(pipeStates, s * 2);
    if (key === id) return Atomics.load(pipeStates, s * 2 + 1) >>> 0;
    if (key === 0) return 0;
  }
  return 0;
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
      host_now_ms() { return Date.now(); },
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
