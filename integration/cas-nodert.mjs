#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// nodert loads packages the kernel CAS materialized into node_modules
// (hardlinks, kernel/test/test_cas.mjs): require() and an ESM import of a CJS
// package.

import { Kernel, registerBuiltinServices, materializePackages } from "../kernel/index.mjs";
import { runNode } from "../runners/node/src/host/runtime.mjs";

let passed = 0, failed = 0, current = "";
function assertEqual(a, b, m) { if (a !== b) { console.error(`  FAIL: ${current} - ${m}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); failed++; return false; } return true; }
async function test(name, fn) { current = name; const before = failed; try { await fn(); if (failed === before) { passed++; console.log(`  PASS: ${name}`); } } catch (e) { failed++; console.error(`  FAIL: ${name} - threw ${e.stack ?? e.message}`); } }
const text = (s) => new TextEncoder().encode(s);

await test("nodert require()s a CAS-materialized package (CJS)", async () => {
  const k = new Kernel();
  await registerBuiltinServices(k);
  k.vfs.mkdir("/app", 0o755);
  await materializePackages(k, "/app", {
    "leftpad": { packageJson: { name: "leftpad", version: "1.0.0", main: "index.js" }, files: { "index.js": { bytes: text(`module.exports = (s, n, c = " ") => String(s).padStart(n, c);`) }, "package.json": { bytes: text(`{"name":"leftpad","version":"1.0.0","main":"index.js"}`) } } },
  });
  k.vfs.rootMem.createFile("/app/main.js", `console.log(require("leftpad")("42", 5, "0"))`);
  const r = await runNode(k, { argv: ["node", "/app/main.js"], entryPath: "/app/main.js", cwd: "/app", env: {}, timeoutMs: 20000 });
  assertEqual(r.stdout, "00042\n", "require the CAS package");
  assertEqual(r.exitCode, 0, "exit 0");
});

await test("nodert ESM imports a CAS package (CJS interop)", async () => {
  const k = new Kernel();
  await registerBuiltinServices(k);
  k.vfs.mkdir("/app", 0o755);
  await materializePackages(k, "/app", {
    "leftpad": { packageJson: { name: "leftpad", version: "1.0.0", main: "index.js" }, files: { "index.js": { bytes: text(`module.exports = (s, n, c = " ") => String(s).padStart(n, c);`) }, "package.json": { bytes: text(`{"name":"leftpad","version":"1.0.0","main":"index.js"}`) } } },
  });
  k.vfs.rootMem.createFile("/app/m.mjs", `import leftpad from "leftpad"; console.log(leftpad("7", 3, "0"))`);
  const r = await runNode(k, { argv: ["node", "/app/m.mjs"], entryPath: "/app/m.mjs", cwd: "/app", env: {}, timeoutMs: 20000 });
  assertEqual(r.stdout, "007\n", "ESM import of a CJS package");
});

console.log(`\n=== CAS ↔ nodert: ${passed} passed, ${failed} failed ===`);
process.exit(failed > 0 ? 1 : 0);
