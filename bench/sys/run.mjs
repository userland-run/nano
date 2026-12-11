#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// Runs the freestanding RV64 microbenchmarks (bench/sys/*.elf, built by
// bench/sys/build.sh) on the SHIPPED host — NanoVM from
// runners/riscv/host/nanovm.mjs, with its fork, pipes and scheduling — not the
// single-process test/run.mjs harness. So it measures what a user's program
// pays per syscall and per fork, and the interpreter on small kernels.
//
//   node bench/sys/run.mjs [sysbench] [cpu] [--repeat N] [--fork instances|serialized]
//        [--parallel 0|1] [--ram MB] [--json out.json] [--compare baseline.json]
//        [--tolerance 0.35] [--write-baseline]
//
// Every result is a time (ns/op or ms), lower is better; with --repeat the
// best of N runs (each on a fresh VM) is kept. --compare fails (exit 1) when a
// result is slower than the baseline by more than --tolerance. NANOVM_WASM
// picks the wasm (default: wasm/nano.min.wasm, the release runtime).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : dflt; };
const valued = new Set(["--repeat", "--fork", "--parallel", "--ram", "--json", "--compare", "--tolerance"]);
const names = args.filter((a, i) => !a.startsWith("--") && !valued.has(args[i - 1]));
const list = names.length ? names : ["sysbench", "cpu"];
const repeat = Number(opt("--repeat", "1"));
const tolerance = Number(opt("--tolerance", "0.35"));
const fork = opt("--fork", undefined);
const parallelOpt = opt("--parallel", undefined);
const ramMB = Number(opt("--ram", "512"));

const wasmPath = process.env.NANOVM_WASM || [join(root, "wasm/nano.min.wasm"), join(root, "wasm/nano.wasm")].find(existsSync);
const busyboxPath = join(root, "runners/riscv/images/busybox");
if (!wasmPath || !existsSync(wasmPath)) { console.error("bench/sys: no wasm (make build-min)"); process.exit(2); }
const isElf = (p) => existsSync(p) && readFileSync(p).subarray(0, 4).toString("latin1") === "\x7fELF";
if (!isElf(busyboxPath)) { console.error("bench/sys: runners/riscv/images/busybox is missing or an LFS pointer"); process.exit(2); }
for (const n of list) if (!isElf(join(here, `${n}.elf`))) { console.error(`bench/sys: no ${n}.elf (bash bench/sys/build.sh)`); process.exit(2); }

const { NanoVM } = await import(join(root, "runners/riscv/host/nanovm.mjs"));
const wasm = readFileSync(wasmPath);
const busybox = readFileSync(busyboxPath);

/** One run of `name` on a fresh VM: { metric: value } plus the wall time. */
async function runOnce(name) {
  const vm = await NanoVM.create({
    ramMB, wasm,
    ...(fork ? { fork } : {}),
    ...(parallelOpt !== undefined ? { parallel: parallelOpt !== "0" } : {}),
  });
  vm.addFile("/bin/busybox", busybox, 0o755);
  vm.addFile(`/bin/${name}`, readFileSync(join(here, `${name}.elf`)), 0o755);
  vm.addFile("/tmp/bench.sh", `exec /bin/${name}\n`);
  const t0 = performance.now();
  const r = await vm.run("sh /tmp/bench.sh", { maxSteps: 1e12 });
  const wallMs = performance.now() - t0;
  if (r.exitCode !== 0) throw new Error(`${name} exited ${r.exitCode}:\n${r.stdout}`);
  const out = {};
  for (const line of r.stdout.split("\n")) {
    const m = line.match(/^(\S+) (\d+) (ns\/op|ms) /);
    if (m) out[m[1]] = { value: Number(m[2]), unit: m[3] };
  }
  return { out, wallMs };
}

const results = {};
for (const name of list) {
  for (let i = 0; i < repeat; i++) {
    const { out, wallMs } = await runOnce(name);
    for (const [k, v] of Object.entries(out)) {
      if (!results[k] || v.value < results[k].value) results[k] = v;
    }
    console.error(`  ${name} run ${i + 1}/${repeat}: ${(wallMs / 1000).toFixed(1)} s`);
  }
}

const base = opt("--compare") && existsSync(opt("--compare")) ? JSON.parse(readFileSync(opt("--compare"), "utf8")) : null;
let failed = 0;
console.log(`\n${"benchmark".padEnd(26)} ${"result".padStart(12)}${base ? `  ${"baseline".padStart(12)}  change` : ""}`);
for (const [k, v] of Object.entries(results)) {
  let line = `${k.padEnd(26)} ${`${v.value} ${v.unit}`.padStart(12)}`;
  const b = base?.results?.[k];
  if (b) {
    const change = v.value / b.value - 1;
    const bad = change > tolerance;
    if (bad) failed++;
    line += `  ${`${b.value} ${b.unit}`.padStart(12)}  ${(change >= 0 ? "+" : "") + (change * 100).toFixed(1)}%${bad ? "  SLOWER" : ""}`;
  }
  console.log(line);
}

const record = {
  date: new Date().toISOString().slice(0, 10),
  host: `${process.platform}-${process.arch}`,
  node: process.version,
  wasm: wasmPath.replace(root + "/", ""),
  options: { fork: fork ?? "default", parallel: parallelOpt ?? "default", ramMB, repeat },
  results,
};
if (opt("--json")) writeFileSync(opt("--json"), JSON.stringify(record, null, 2) + "\n");
if (args.includes("--write-baseline")) writeFileSync(join(here, "baseline.json"), JSON.stringify(record, null, 2) + "\n");
if (failed) { console.error(`bench/sys: ${failed} result(s) slower than the baseline by more than ${tolerance * 100}%`); process.exit(1); }
// NanoVM keeps host handles (timers, Workers) alive after a run; the benchmark is done.
process.exit(0);
