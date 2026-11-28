#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Syscall differential (v1.0 WS-2c): run every test/sysdiff/bin/*.elf on nano
// (the shipped host: BusyBox sh exec()s it) and diff its transcript against
// expected/*.out — the same program on real Linux via qemu-user (oracle.sh).
//
// A differing line passes only when runners/riscv/DIVERGENCES.md records that
// exact nano value for `program:label` (with a rationale). Anything else —
// a different value, a missing or extra line — fails. So does a STALE entry
// (nano now matches Linux): delete it in the commit that fixes the behavior.
//
//   node test/sysdiff/run.mjs [program…]      (NANOVM_WASM overrides the wasm)
//   node test/sysdiff/run.mjs --emit          print unannotated diffs as registry rows

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const wasmPath = process.env.NANOVM_WASM || join(root, "wasm", "nano.wasm");
const busyboxPath = join(root, "runners", "riscv", "images", "busybox");
const divPath = join(root, "runners", "riscv", "DIVERGENCES.md");

for (const [what, p] of [["wasm/nano.wasm", wasmPath], ["runners/riscv/images/busybox", busyboxPath]]) {
  if (!existsSync(p) || readFileSync(p).subarray(0, 4).toString("latin1") === "vers") {
    console.log(`  SKIP: syscall differential (missing ${what})`);
    process.exit(77);
  }
}

/** Known divergences: Map<"program:label", { nano, id }> from the registry table. */
function loadDivergences() {
  const map = new Map();
  if (!existsSync(divPath)) return map;
  for (const line of readFileSync(divPath, "utf8").split("\n")) {
    // | SD-… | program | label | nano value | linux value | rationale |
    const m = line.match(/^\|\s*(SD-[\w-]+)\s*\|\s*([\w-]+)\s*\|\s*`([^`]+)`\s*\|\s*`([^`]*)`\s*\|/);
    if (m) map.set(`${m[2]}:${m[3]}`, { id: m[1], nano: m[4] });
  }
  return map;
}

function parse(text) {
  const out = new Map();
  for (const line of text.split("\n")) {
    const i = line.indexOf(": ");
    if (i > 0) out.set(line.slice(0, i), line.slice(i + 2));
  }
  return out;
}

const { NanoVM } = await import("../../runners/riscv/host/nanovm.mjs");
const wasm = readFileSync(wasmPath);
const busybox = readFileSync(busyboxPath);
const divergences = loadDivergences();
const emit = process.argv.includes("--emit");
const only = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const emitted = [];
const used = new Set();
const programs = readdirSync(join(here, "bin"))
  .filter((f) => f.endsWith(".elf"))
  .map((f) => basename(f, ".elf"))
  .filter((p) => !only.length || only.includes(p))
  .sort();

let failures = 0, known = 0, matched = 0;
for (const prog of programs) {
  const expected = parse(readFileSync(join(here, "expected", `${prog}.out`), "utf8"));
  const vm = await NanoVM.create({ ramMB: 256, wasm });
  vm.addFile("/bin/busybox", busybox, 0o755);
  vm.addFile(`/bin/sd_${prog}`, readFileSync(join(here, "bin", `${prog}.elf`)), 0o755);
  vm.addFile("/tmp/__sd.sh", `cd /tmp && exec /bin/sd_${prog}\n`);
  const r = await vm.run("sh /tmp/__sd.sh", { maxSteps: 2_000_000_000 });
  const got = parse(r.stdout);
  const problems = [];
  for (const [label, want] of expected) {
    const have = got.get(label);
    const key = `${prog}:${label}`;
    const d = divergences.get(key);
    if (d) used.add(key);
    if (have === want) {
      matched++;
      if (d) problems.push(`${label}: matches Linux now — remove stale ${d.id} from DIVERGENCES.md`);
      continue;
    }
    // `*` = any differing value (for outputs that vary run to run on nano).
    if (d && (d.nano === "*" || d.nano === (have ?? "<missing>"))) { known++; continue; }
    problems.push(`${label}: nano ${have === undefined ? "<missing>" : JSON.stringify(have)}, linux ${JSON.stringify(want)}`);
    emitted.push({ prog, label, nano: have ?? "<missing>", linux: want });
  }
  for (const label of got.keys()) if (!expected.has(label)) problems.push(`${label}: only on nano (${JSON.stringify(got.get(label))})`);
  if (problems.length) {
    failures += problems.length;
    console.error(`  FAIL: ${prog} — ${problems.length} unannotated difference(s) (exit ${r.exitCode})`);
    for (const p of problems) console.error(`    ${p}`);
  } else {
    console.log(`  PASS: ${prog} (${expected.size} checks${r.exitCode ? `, exit ${r.exitCode}` : ""})`);
  }
}
for (const [key, d] of divergences) {
  const prog = key.slice(0, key.indexOf(":"));
  if (!used.has(key) && (!only.length || only.includes(prog))) {
    failures++;
    console.error(`  FAIL: ${d.id} (${key}) names a check that no longer exists — remove it`);
  }
}
if (emit) for (const e of emitted) console.log(`| SD-?? | ${e.prog} | \`${e.label}\` | \`${e.nano}\` | \`${e.linux}\` | |`);
console.log(`\n=== syscall differential vs Linux: ${matched} match, ${known} known divergences, ${failures} unannotated ===`);
process.exit(failures ? 1 : 0);
