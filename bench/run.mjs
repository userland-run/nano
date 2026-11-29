#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// NanoVM benchmarks: each bench/*.js runs on the host's Node.js and on the
// RISC-V Node.js inside NanoVM (test/run.mjs). Every benchmark prints
// "BENCH: … <N>ms" with its own timing. The reported slowdown is nano/native,
// a ratio that cancels out how fast the machine is, so it can be compared
// across hosts. MIPS is guest instructions / emulated wall time.
//
//   node bench/run.mjs [names…] [--json out.json] [--compare baseline.json]
//        [--tolerance 0.35] [--timeout 300] [--write-baseline]
//
// --compare fails (exit 1) when a benchmark gets slower than the baseline by
// more than --tolerance, or when one fails to run. "Slower" is measured as the
// guest's MIPS where the run counts instructions (the emulator's own speed,
// with no noise from a native time of a few ms), else as the slowdown. --write-baseline writes
// the results to bench/baseline.json. NANOVM_WASM picks the wasm (CI: the
// release runtime, wasm/nano.min.wasm, so no trace overhead).

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const benchDir = join(root, "bench");
const nodeElf = join(root, "runners/riscv/images/node");
const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : dflt; };
const valued = new Set(["--json", "--compare", "--tolerance", "--timeout"]);
const names = args.filter((a, i) => !a.startsWith("--") && !valued.has(args[i - 1]));
const timeoutMs = Number(opt("--timeout", "300")) * 1000;
const tolerance = Number(opt("--tolerance", "0.35"));

if (!existsSync(nodeElf) || readFileSync(nodeElf).subarray(0, 4).toString("latin1") !== "\x7fELF") {
  console.error("bench: runners/riscv/images/node is missing or an LFS pointer (git lfs pull --include=runners/riscv/images/node)");
  process.exit(2);
}
const all = readdirSync(benchDir).filter((f) => f.endsWith(".js")).map((f) => f.slice(0, -3)).sort();
const list = names.length ? names : all;
for (const n of list) if (!all.includes(n)) { console.error(`bench: no bench/${n}.js`); process.exit(2); }

const benchMs = (text) => { const m = text.match(/BENCH:.*?(\d+(?:\.\d+)?)ms\s*$/m); return m ? Number(m[1]) : null; };

function run(name) {
  const file = join(benchDir, `${name}.js`);
  const native = spawnSync(process.execPath, [file], { encoding: "utf8", timeout: timeoutMs, cwd: benchDir });
  const t0 = Date.now();
  const nano = spawnSync(process.execPath, [join(root, "test/run.mjs"), nodeElf, "--load", `${file}:/bench/${name}.js`, "--cmd", "node", `/bench/${name}.js`],
    { encoding: "utf8", timeout: timeoutMs, cwd: root, env: process.env });
  const wallS = (Date.now() - t0) / 1000;
  const out = `${nano.stdout}\n${nano.stderr}`;
  const insns = Number(out.match(/~(\d+) insns/)?.[1] ?? 0);
  const r = {
    name,
    native_ms: benchMs(native.stdout ?? ""),
    nano_ms: benchMs(out),
    insns,
    mips: insns && wallS ? Math.round(insns / 1e6 / wallS) : null,
  };
  r.slowdown = r.native_ms && r.nano_ms ? Math.round((r.nano_ms / Math.max(r.native_ms, 1)) * 10) / 10 : null;
  if (r.nano_ms == null) r.error = nano.error?.code === "ETIMEDOUT" ? "timeout" : `no BENCH line (exit ${nano.status})`;
  return r;
}

const pad = (s, n) => String(s).padStart(n);
console.log(`\n  ${"benchmark".padEnd(18)} ${pad("native", 9)} ${pad("nanovm", 10)} ${pad("slowdown", 9)} ${pad("MIPS", 6)}`);
const results = [];
for (const name of list) {
  const r = run(name);
  results.push(r);
  console.log(`  ${name.padEnd(18)} ${pad(r.native_ms ?? "—", 7)}ms ${pad(r.nano_ms ?? "—", 8)}ms ${pad(r.slowdown != null ? r.slowdown + "x" : r.error, 9)} ${pad(r.mips ?? "—", 6)}`);
}
const meta = { date: new Date().toISOString().slice(0, 10), host: `${process.platform}-${process.arch}`, node: process.version, wasm: process.env.NANOVM_WASM ?? "wasm/nano.wasm" };
const report = { ...meta, results };
const jsonPath = opt("--json");
if (jsonPath) writeFileSync(jsonPath, JSON.stringify(report, null, 2) + "\n");
if (args.includes("--write-baseline")) writeFileSync(join(benchDir, "baseline.json"), JSON.stringify(report, null, 2) + "\n");

let failed = results.filter((r) => r.error).map((r) => `${r.name}: ${r.error}`);
const basePath = opt("--compare");
if (basePath) {
  const base = JSON.parse(readFileSync(basePath, "utf8"));
  for (const b of base.results ?? []) {
    const r = results.find((x) => x.name === b.name);
    if (!r) continue;
    if (r.mips && b.mips) {
      const floor = b.mips / (1 + tolerance);
      const verdict = r.mips < floor ? "REGRESSION" : "ok";
      console.log(`  ${verdict.padEnd(10)} ${b.name}: ${r.mips} MIPS vs baseline ${b.mips} (floor ${floor.toFixed(0)})`);
      if (verdict !== "ok") failed.push(`${b.name}: ${r.mips} MIPS < ${floor.toFixed(0)}`);
      continue;
    }
    if (r.slowdown == null || b.slowdown == null) continue;
    const limit = b.slowdown * (1 + tolerance);
    const verdict = r.slowdown > limit ? "REGRESSION" : "ok";
    console.log(`  ${verdict.padEnd(10)} ${b.name}: ${r.slowdown}x vs baseline ${b.slowdown}x (limit ${limit.toFixed(1)}x)`);
    if (verdict !== "ok") failed.push(`${b.name}: ${r.slowdown}x > ${limit.toFixed(1)}x`);
  }
}
console.log(`\n=== bench: ${results.length} run, ${failed.length ? `${failed.length} FAILED: ${failed.join("; ")}` : "all ok"} ===`);
process.exit(failed.length ? 1 : 0);
