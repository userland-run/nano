#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Generate nano-syscalls.json — the authoritative set of syscalls nano
// implements — from the CODE: every SYS_* constant with an arm in syscall.rs's
// dispatcher (tools/lib/syscalls.mjs). Version from Cargo.toml.
//
//   node tools/gen-syscalls-json.mjs > wasm/nano-syscalls.json
//   node tools/gen-syscalls-json.mjs --check   (CI) fail unless docs/syscalls.md
//                                              and wasm/nano-syscalls.json agree
//
// The conformance gate (catalog/tools/gate.mjs) consumes this file: a
// submission passes only if every syscall it invokes appears in `supported`.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSyscalls } from "./lib/syscalls.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const version = readFileSync(resolve(repoRoot, "Cargo.toml"), "utf8").match(/^\s*version\s*=\s*"([^"]+)"/m)?.[1];
if (!version) throw new Error("no version in Cargo.toml");

const { names, implemented } = parseSyscalls();
const manifest = {
  nano_version: version,
  source: "runners/riscv/src/syscall.rs",
  supported: implemented,
  names: Object.fromEntries(implemented.map((n) => [n, names.get(n)])),
};
const json = JSON.stringify(manifest, null, 2) + "\n";

if (!process.argv.includes("--check")) {
  process.stdout.write(json);
  process.exit(0);
}

const problems = [];
const docRows = new Map();
for (const line of readFileSync(resolve(repoRoot, "docs/syscalls.md"), "utf8").split("\n")) {
  const m = line.match(/^\s*\|\s*(\d+)\s*\|\s*([A-Za-z0-9_]+)\s*\|/);
  if (m) docRows.set(Number(m[1]), m[2]);
}
const impl = new Set(implemented);
for (const n of implemented) if (!docRows.has(n)) problems.push(`docs/syscalls.md lacks ${n} (${names.get(n)}), which syscall.rs implements`);
for (const [n, name] of docRows) if (!impl.has(n)) problems.push(`docs/syscalls.md lists ${n} (${name}), which syscall.rs does not implement`);
const committed = readFileSync(resolve(repoRoot, "wasm/nano-syscalls.json"), "utf8");
if (committed !== json) problems.push("wasm/nano-syscalls.json is stale: run `node tools/gen-syscalls-json.mjs > wasm/nano-syscalls.json`");
if (problems.length) {
  for (const p of problems) console.error(`  FAIL: ${p}`);
  process.exit(1);
}
console.log(`syscall manifest OK: ${implemented.length} syscalls, v${version}, docs + manifest in sync`);
