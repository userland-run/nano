#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// The dependency rule (runners/README.md): a runner imports only from kernel/,
// never from another runner, and the kernel imports no runner. Cross-tier code
// goes through the router, the bus and the shared VFS; cross-tier tests live in
// integration/. This scans every relative import specifier (static, dynamic,
// re-export) in kernel/ and runners/*/ and fails on one that crosses.
//
//   node tools/check-deps.mjs

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SKIP = new Set(["node_modules", "vendor", "target", "spike", "dist", "types"]);
const EXT = /\.(mjs|js|cjs|ts|mts)$/;
// import … from "x" · export … from "x" · import("x") · import "x"
const SPEC = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(["'])(\.{1,2}\/[^"']+)\1/g;

function* files(dir) {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* files(p);
    else if (EXT.test(name)) yield p;
  }
}

/** "kernel", "runners/<name>", or null for anything else (integration/, tools/, …). */
function owner(abs) {
  const rel = relative(root, abs).split(sep);
  if (rel[0] === "kernel") return "kernel";
  if (rel[0] === "runners" && rel.length > 2) return `runners/${rel[1]}`;
  return null;
}

const bad = [];
const runners = readdirSync(join(root, "runners")).filter((n) => statSync(join(root, "runners", n)).isDirectory());
for (const top of ["kernel", ...runners.map((r) => join("runners", r))]) {
  for (const file of files(join(root, top))) {
    const from = owner(file);
    const src = readFileSync(file, "utf8");
    for (const m of src.matchAll(SPEC)) {
      // A JSDoc type (`@returns {import("…").T}`) is erased: only code counts.
      const lineStart = src.lastIndexOf("\n", m.index) + 1;
      if (/^\s*(\*|\/\/)/.test(src.slice(lineStart, m.index))) continue;
      const to = owner(resolve(dirname(file), m[2]));
      if (!to || to === from) continue;
      const ok = to === "kernel"; // a runner may import the kernel; nothing else crosses
      if (!ok) {
        const line = src.slice(0, m.index).split("\n").length;
        bad.push(`${relative(root, file)}:${line}: ${from} imports ${to} ("${m[2]}")`);
      }
    }
  }
}
// No top-level await in a shipped module. A bundler may build a worker (and so
// everything it imports) as a classic script, Vite's default IIFE, and Vite's
// default es2020 target rejects it in the main bundle too.
function topLevelAwaits(src) {
  // Blank out comments, strings and templates, then track which braces open a
  // function body: an await outside every function body is top-level.
  const code = src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/\/\/[^\n]*/g, "")
    .replace(/`(?:\\.|[^`\\])*`/g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/"(?:\\.|[^"\\\n])*"/g, '""')
    .replace(/'(?:\\.|[^'\\\n])*'/g, "''");
  const hits = [], stack = [];
  let inFn = 0;
  code.split("\n").forEach((line, i) => {
    for (let j = 0; j < line.length; j++) {
      if (line[j] === "{") {
        const before = line.slice(0, j);
        const fn = /(=>\s*$|\)\s*$|\bfunction\b[^{]*$)/.test(before) && !/\b(if|for|while|switch|catch)\s*\([^)]*\)\s*$/.test(before);
        stack.push(fn);
        if (fn) inFn++;
      } else if (line[j] === "}" && stack.pop()) inFn--;
    }
    if (inFn === 0 && /\bawait\b/.test(line)) hits.push(i + 1);
  });
  return hits;
}
const workerBad = [];
for (const top of ["kernel", ...runners.map((r) => join("runners", r))]) {
  for (const file of files(join(root, top))) {
    const rel = relative(root, file);
    if (/\/(test|tests|spike|tools|fixtures|vendor)\//.test(rel)) continue;
    for (const line of topLevelAwaits(readFileSync(file, "utf8"))) workerBad.push(`${rel}:${line}: top-level await`);
  }
}
if (bad.length || workerBad.length) {
  if (bad.length) {
    console.error(`dependency rule: ${bad.length} violation(s) (runners import only kernel/; cross-tier code goes in integration/):`);
    for (const b of bad) console.error("  " + b);
  }
  for (const b of new Set(workerBad)) console.error("  " + b);
  process.exit(1);
}
console.log("dependency rule: ok (kernel imports no runner; runners import only the kernel; no top-level await)");
