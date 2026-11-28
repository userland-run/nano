#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Test-coverage report + ratchet (v1.0 WS-2e). Two measurements:
//   - syscalls: which implemented syscalls the suite actually EXECUTES, from
//     the NANO_SYSCALL_LEDGER written by a `trace` build (see nanovm.mjs);
//   - JS: line/branch/function coverage of kernel/ + runners/ from c8's
//     json-summary.
// Prints a markdown report (CI appends it to $GITHUB_STEP_SUMMARY) and fails
// if anything dropped below test/coverage-baseline.json. `--update` raises the
// baseline to the current numbers (floors only ever go up).
//
//   node tools/coverage-report.mjs --syscalls ledger.txt --c8 coverage/coverage-summary.json [--update]

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, resolve, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSyscalls } from "./lib/syscalls.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const arg = (name) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const baselinePath = arg("baseline") ?? resolve(repoRoot, "test/coverage-baseline.json");
const update = process.argv.includes("--update");
// Tolerance for JS percentages (instrumentation noise across Node versions).
const SLACK = 0.5;

const out = [];
const failures = [];
const current = {};

// ---- syscalls ----
const ledgerPath = arg("syscalls");
if (ledgerPath) {
  const { names, implemented } = parseSyscalls();
  const hit = new Set(
    existsSync(ledgerPath) ? readFileSync(ledgerPath, "utf8").split(/\s+/).filter(Boolean).map(Number) : [],
  );
  const impl = new Set(implemented);
  const executed = implemented.filter((n) => hit.has(n));
  const never = implemented.filter((n) => !hit.has(n));
  const enosys = [...hit].filter((n) => !impl.has(n)).sort((a, b) => a - b);
  current.syscalls_executed = executed.length;
  const pct = ((100 * executed.length) / implemented.length).toFixed(1);
  out.push(`### Syscalls executed by the suite: ${executed.length}/${implemented.length} (${pct}%)`, "");
  out.push(`Never executed: ${never.map((n) => `\`${names.get(n)}\``).join(", ") || "none"}`, "");
  if (enosys.length) out.push(`Called but not implemented (ENOSYS): ${enosys.join(", ")}`, "");
}

// ---- JS coverage ----
const c8Path = arg("c8");
if (c8Path) {
  const sum = JSON.parse(readFileSync(c8Path, "utf8"));
  const t = sum.total;
  current.js = { lines: t.lines.pct, branches: t.branches.pct, functions: t.functions.pct };
  out.push(`### JS coverage (kernel + runners): lines ${t.lines.pct}% · branches ${t.branches.pct}% · functions ${t.functions.pct}%`, "");
  const areas = new Map();
  const files = [];
  for (const [file, v] of Object.entries(sum)) {
    if (file === "total") continue;
    const rel = relative(repoRoot, file);
    const parts = rel.split("/");
    const area = parts[0] === "kernel" ? parts.slice(0, 2).join("/") : parts.slice(0, 3).join("/");
    const a = areas.get(area) ?? { c: 0, n: 0 };
    a.c += v.lines.covered;
    a.n += v.lines.total;
    areas.set(area, a);
    files.push({ rel, uncovered: v.lines.total - v.lines.covered, lines: v.lines.pct, fns: v.functions.pct });
  }
  out.push("| area | lines |", "|---|---|");
  for (const [area, a] of [...areas].sort((x, y) => x[1].c / x[1].n - y[1].c / y[1].n)) {
    out.push(`| ${area} | ${((100 * a.c) / Math.max(1, a.n)).toFixed(1)}% (${a.c}/${a.n}) |`);
  }
  out.push("", "Most uncovered lines:", "");
  for (const f of files.sort((a, b) => b.uncovered - a.uncovered).slice(0, 8)) {
    out.push(`- \`${f.rel}\`: ${f.uncovered} lines uncovered (${f.lines}% lines, ${f.fns}% functions)`);
  }
  out.push("");
}

// ---- ratchet ----
const base = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, "utf8")) : {};
if (current.syscalls_executed !== undefined && base.syscalls_executed !== undefined &&
    current.syscalls_executed < base.syscalls_executed) {
  failures.push(`syscalls executed fell to ${current.syscalls_executed} (baseline ${base.syscalls_executed})`);
}
for (const k of ["lines", "branches", "functions"]) {
  if (current.js && base.js?.[k] !== undefined && current.js[k] < base.js[k] - SLACK) {
    failures.push(`JS ${k} coverage fell to ${current.js[k]}% (baseline ${base.js[k]}%, slack ${SLACK})`);
  }
}

if (update) {
  const next = { ...base, comment: "Coverage floors (tools/coverage-report.mjs --update raises them; they never go down)." };
  if (current.syscalls_executed !== undefined) next.syscalls_executed = Math.max(current.syscalls_executed, base.syscalls_executed ?? 0);
  if (current.js) {
    next.js = {};
    for (const k of ["lines", "branches", "functions"]) next.js[k] = Math.max(current.js[k], base.js?.[k] ?? 0);
  }
  writeFileSync(baselinePath, JSON.stringify(next, null, 2) + "\n");
  out.push(`Baseline updated: ${relative(repoRoot, baselinePath)}`);
}

out.push(failures.length ? `**Coverage ratchet FAILED:**\n${failures.map((f) => `- ${f}`).join("\n")}` : "Coverage ratchet: OK (no floor dropped).");
console.log(out.join("\n"));
process.exit(failures.length && !update ? 1 : 0);
