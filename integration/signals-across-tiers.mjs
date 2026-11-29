#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// SIGKILL across worker tiers (v1.0 WS-5): the kernel's hard kill terminates
// the worker AND settles runNode / runWasm (exit 137, signal SIGKILL). A
// terminated worker never posts "exit", so a killed process used to leave its
// run pending forever.

import { Kernel, registerBuiltinServices } from "../kernel/index.mjs";
import { runNode } from "../runners/node/src/host/runtime.mjs";
import { runWasm } from "../runners/wasm/src/wasm-runtime.mjs";

let passed = 0, failed = 0;
const check = (ok, msg) => { if (ok) { passed++; console.log(`  PASS: ${msg}`); } else { failed++; console.error(`  FAIL: ${msg}`); } };
const within = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(() => r("HUNG"), ms))]);
const running = (k, kind) => [...k.proc._procs.values()].find((p) => p.kind === kind && p.state === "running");

{
  const k = new Kernel();
  await registerBuiltinServices(k);
  const src = "setInterval(() => {}, 1000)";
  const run = runNode(k, { argv: ["node", "-e", src], source: src, cwd: "/", env: {} });
  for (let i = 0; i < 100 && !running(k, "node"); i++) await new Promise((r) => setTimeout(r, 50));
  const pid = running(k, "node")?.pid;
  k.signals.kill(pid, "SIGKILL");
  const r = await within(run, 5000);
  check(r !== "HUNG" && r.exitCode === 137 && r.signal === "SIGKILL", `SIGKILL settles runNode (${r === "HUNG" ? r : JSON.stringify({ exit: r.exitCode, signal: r.signal })})`);
  check(k.proc.get(pid)?.signal === "SIGKILL", "the kernel records the SIGKILL");
}

{
  // A wasm module that spins forever: (module (func (export "_start") (loop br 0)) (memory (export "memory") 1))
  const spin = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x04, 0x01, 0x60, 0x00, 0x00, 0x03, 0x02, 0x01, 0x00,
    0x05, 0x03, 0x01, 0x00, 0x01, 0x07, 0x13, 0x02, 0x06, 0x5f, 0x73, 0x74, 0x61, 0x72, 0x74, 0x00, 0x00, 0x06, 0x6d, 0x65, 0x6d, 0x6f,
    0x72, 0x79, 0x02, 0x00, 0x0a, 0x09, 0x01, 0x07, 0x00, 0x03, 0x40, 0x0c, 0x00, 0x0b, 0x0b]);
  const k = new Kernel();
  await registerBuiltinServices(k);
  const run = runWasm(k, { wasmBytes: spin, argv: ["spin"] });
  for (let i = 0; i < 100 && !running(k, "wasm"); i++) await new Promise((r) => setTimeout(r, 50));
  await new Promise((r) => setTimeout(r, 200));
  k.signals.kill(running(k, "wasm")?.pid, "SIGKILL");
  const r = await within(run, 5000);
  check(r !== "HUNG" && r.exitCode === 137 && r.signal === "SIGKILL", `SIGKILL settles runWasm (${r === "HUNG" ? r : JSON.stringify({ exit: r.exitCode, signal: r.signal })})`);
}

console.log(`\n=== SIGKILL across worker tiers: ${passed} passed, ${failed} failed ===`);
process.exit(failed ? 1 : 0);
