#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// riscv-arch-test on nano: every ELF in bin/ (build.sh) runs as a Linux user
// program and prints its signature; it must equal the reference signature
// from Linux (expected/<test>.sig, written by oracle.sh with qemu-riscv64).
// Tests nano fails today are listed in KNOWN_FAILURES (a listed test that
// passes fails the run too, so the list only shrinks).
//
//   node test/archtest/run.mjs [filter]      (NANOVM_WASM overrides the wasm)

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const wasmPath = process.env.NANOVM_WASM || join(root, "wasm", "nano.wasm");
if (!existsSync(wasmPath) || !existsSync(join(here, "bin"))) {
  console.log("  SKIP: riscv-arch-test (needs wasm/nano.wasm and test/archtest/bin)");
  process.exit(77);
}
const { NanoVM } = await import("../../runners/riscv/host/nanovm.mjs");

const known = new Map();
if (existsSync(join(here, "KNOWN_FAILURES"))) {
  for (const line of readFileSync(join(here, "KNOWN_FAILURES"), "utf8").split("\n")) {
    const m = line.match(/^([\w.-]+)\s+(.+)$/);
    if (m && !line.startsWith("#")) known.set(m[1], m[2]);
  }
}
const filter = process.argv[2] ?? "";
const tests = readdirSync(join(here, "bin")).filter((f) => f.endsWith(".elf") && f.includes(filter)).map((f) => basename(f, ".elf")).sort();

const vm = await NanoVM.create({ ramMB: 256, wasm: readFileSync(wasmPath) });
const suites = new Map();
let unexpected = 0, stale = 0, knownFail = 0;
for (const name of tests) {
  const want = readFileSync(join(here, "expected", `${name}.sig`), "utf8");
  // run() executes /bin/busybox with the argv; the test ignores its argv.
  vm.addFile("/bin/busybox", new Uint8Array(readFileSync(join(here, "bin", `${name}.elf`))), 0o755);
  let got, code;
  try {
    const r = await vm.run("t", { maxSteps: 2_000_000_000 });
    got = r.stdout;
    code = r.exitCode;
  } catch (e) {
    got = "";
    code = String(e.message ?? e);
  }
  const ok = code === 0 && got === want;
  const suite = name.slice(0, name.indexOf("-"));
  const s = suites.get(suite) ?? { pass: 0, total: 0 };
  s.total++;
  if (ok) {
    s.pass++;
    if (known.has(name)) { stale++; console.error(`  STALE: ${name} passes now — remove it from KNOWN_FAILURES`); }
  } else if (known.has(name)) {
    knownFail++;
  } else {
    unexpected++;
    const w = want.split("\n"), g = got.split("\n");
    const at = w.findIndex((line, i) => line !== g[i]);
    console.error(`  FAIL: ${name} (exit ${code}; signature word ${at}: nano ${g[at] ?? "<none>"}, linux ${w[at] ?? "<none>"})`);
  }
  suites.set(suite, s);
}
for (const [suite, s] of suites) console.log(`  ${s.pass === s.total ? "PASS" : "    "} ${suite}: ${s.pass}/${s.total}`);
const passed = [...suites.values()].reduce((a, s) => a + s.pass, 0);
console.log(`\n=== riscv-arch-test: ${passed}/${tests.length} signatures match Linux, ${knownFail} known failures, ${unexpected} unexpected, ${stale} stale ===`);
process.exit(unexpected || stale ? 1 : 0);
