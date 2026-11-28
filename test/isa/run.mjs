#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// ISA conformance (v1.0 WS-2b): the official riscv-tests user-level suites
// (rv64ui/um/ua/uf/ud/uc + Zba/Zbb/Zbs/Zicond), built for a Linux user hart by
// build.sh, run on nano. A test passes when it exits 0; on failure its exit
// code is (failing TESTNUM << 1) | 1. Every ELF also passes on real Linux
// (qemu-user) — CI checks that, so a failure here is nano's.
//
// KNOWN_FAILURES lists the tests nano is known to fail, with the workstream
// that fixes them; an unlisted failure fails the run, and so does a listed
// test that now passes (delete its line in the fixing commit).
//
//   node test/isa/run.mjs [filter]          (NANOVM_WASM overrides the wasm)

import { spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { availableParallelism } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const runner = join(root, "test", "run.mjs");
const wasm = process.env.NANOVM_WASM || join(root, "wasm", "nano.wasm");
if (!existsSync(wasm)) {
  console.log("  SKIP: ISA conformance (wasm/nano.wasm not built)");
  process.exit(77);
}

const known = new Map();
for (const line of readFileSync(join(here, "KNOWN_FAILURES"), "utf8").split("\n")) {
  const m = line.match(/^([\w-]+)\s+(.+)$/);
  if (m && !line.startsWith("#")) known.set(m[1], m[2]);
}
const filter = process.argv[2] ?? "";
const tests = readdirSync(join(here, "bin")).filter((f) => f.endsWith(".elf") && f.includes(filter)).sort();

function run(elf) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [runner, join(here, "bin", elf)], {
      env: { ...process.env, NANOVM_WASM: wasm, NANOVM_RAM_MB: "256" },
      stdio: ["ignore", "ignore", "ignore"],
    });
    const t = setTimeout(() => p.kill("SIGKILL"), 60_000);
    p.on("exit", (code, sig) => { clearTimeout(t); resolve(sig ? -1 : code); });
  });
}

const results = new Map();
let next = 0;
await Promise.all(Array.from({ length: Math.min(availableParallelism(), 8) }, async () => {
  while (next < tests.length) {
    const elf = tests[next++];
    results.set(basename(elf, ".elf"), await run(elf));
  }
}));

const suites = new Map();
let unexpected = 0, stale = 0, knownFail = 0;
for (const [name, code] of [...results].sort()) {
  const suite = name.slice(0, name.indexOf("-"));
  const s = suites.get(suite) ?? { pass: 0, total: 0 };
  s.total++;
  if (code === 0) {
    s.pass++;
    if (known.has(name)) { stale++; console.error(`  STALE: ${name} passes now — remove it from KNOWN_FAILURES`); }
  } else if (known.has(name)) {
    knownFail++;
  } else {
    unexpected++;
    const why = code === -1 ? "timeout" : code & 1 ? `test #${code >> 1} failed` : `exit ${code}`;
    console.error(`  FAIL: ${name} (${why})`);
  }
  suites.set(suite, s);
}
for (const [suite, s] of suites) console.log(`  ${s.pass === s.total ? "PASS" : "    "} ${suite}: ${s.pass}/${s.total}`);
const passed = [...suites.values()].reduce((a, s) => a + s.pass, 0);
console.log(`\n=== ISA conformance: ${passed}/${results.size} pass, ${knownFail} known failures, ${unexpected} unexpected, ${stale} stale ===`);
process.exit(unexpected || stale ? 1 : 0);
