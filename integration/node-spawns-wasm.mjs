// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// node → wasm across tiers: a nodert parent spawns a wasm app found on PATH
// through proc.spawn (the router picks the wasm tier), and spawnSync's `input`
// reaches the wasm child's stdin.

import { Kernel, registerBuiltinServices } from "../kernel/index.mjs";
import { runNode } from "../runners/node/src/host/runtime.mjs";
import { registerNodertDelegate } from "../runners/node/src/host/delegate.mjs";
import { registerWasmDelegate } from "../runners/wasm/src/wasm-delegate.mjs";
import { helloModule, stdinEchoModule } from "../runners/wasm/test/wasm-fixtures.mjs";

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  PASS: ${name}`); }
  catch (e) { failed++; console.log(`  FAIL: ${name} - ${e.message}`); }
}
const eq = (a, b, what) => { if (a !== b) throw new Error(`${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };

const k = new Kernel();
await registerBuiltinServices(k);
for (const d of ["/usr", "/usr/local", "/usr/local/bin"]) k.vfs.mkdir(d, 0o755);
k.vfs.rootMem.createFile("/usr/local/bin/greet.wasm", helloModule("greetings from PATH\n"));
k.vfs.rootMem.createFile("/usr/local/bin/echo-stdin.wasm", stdinEchoModule());
registerWasmDelegate(k);
registerNodertDelegate(k);

const node = (src) => runNode(k, { argv: ["node", "-e", src], source: src, cwd: "/", env: {}, timeoutMs: 30000 });

await test("node spawnSync runs a wasm app on PATH", async () => {
  const r = await node(`const r=require("child_process").spawnSync("greet.wasm",[],{encoding:"utf8"}); process.stdout.write("node saw: "+r.stdout)`);
  eq(r.stdout, "node saw: greetings from PATH\n", "stdout");
});

await test("spawnSync input reaches the wasm child's stdin", async () => {
  const r = await node(`const r=require("child_process").spawnSync("echo-stdin.wasm",[],{input:"fed through stdin"}); process.stdout.write(String(r.stdout))`);
  eq(r.stdout, "WASI:fed through stdin", "echoed stdin (the fixture prefixes WASI:)");
});

console.log(`\n=== node → wasm cross-tier: ${passed} passed, ${failed} failed ===`);
process.exit(failed ? 1 : 0);
