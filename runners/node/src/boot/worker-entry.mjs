// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

// nodert/src/boot/worker-entry.mjs — the classic-worker entrypoint (spec §8.1).
// Establishes the Syscall Bus client (async hello + sync SAB caller), loads
// the binding fixtures, and hands control to the boot orchestrator. Runs in a
// worker_threads Worker under Node (tests) or a Web Worker in the browser.

import { workerContext, isNode } from "../../../../kernel/platform.mjs";
import { BusClient } from "../../../../kernel/bus/client.mjs";
import { SyncCaller } from "../../../../kernel/bus/sab-channel.mjs";
import { boot } from "./boot.mjs";
// Node built-ins through a computed specifier: bundlers leave it alone (it
// only runs under Node), so a browser build doesn't try to resolve "node:*".
const nodeImport = (name) => import(/* webpackIgnore: true */ /* @vite-ignore */ "node:" + name);

// No top-level await: bundlers may build a worker entry as a classic script
// (Vite's default worker format is IIFE). A failed start is rethrown as an
// uncaught error, which the parent sees as the Worker's error event.
async function main() {
  const ctx = await workerContext();
  const init = ctx.workerData;

  async function loadFixtures() {
    if (init.fixtures) return init.fixtures;
    if (isNode) {
      const { readFileSync } = await nodeImport("fs");
      const dir = new URL("../../fixtures/generated/", import.meta.url);
      const read = (f) => JSON.parse(readFileSync(new URL(f, dir), "utf8"));
      return { options: read("options.json"), config: read("config.json"), constants: read("constants.json"), errno: read("errno.json") };
    }
    return {};
  }

  try {
    // Async plane: hello handshake (gates the sync SAB plane in the Kernel).
    const async = new BusClient({ pid: init.pid, token: init.token, asyncPort: init.asyncPort });
    await async.hello();

    // Sync plane: blocking calls over the SAB (Atomics.wait — legal in workers).
    const caller = new SyncCaller(init.channelSAB);
    const sync = (op, args) => caller.callSync(op, args);

    const fixtures = await loadFixtures();
    const code = await boot({ init, sync, async, fixtures });

    ctx.post({ type: "exit", code: typeof code === "number" ? code : 0 });
  } catch (e) {
    ctx.post({ type: "fatal", error: (e && e.stack) ? e.stack : String(e) });
  }
}
main().catch((e) => setTimeout(() => { throw e; }));
