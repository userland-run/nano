#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// Generate the RISC-V runner's WASM import/export tables in docs/host-api.md
// from the Rust sources (v1.0 WS-6/WS-7: docs from code): every
// `#[no_mangle] pub … extern "C" fn` in runners/riscv/src/*.rs with its `///`
// doc comment, and every host import declared in host.rs. The tables live
// between `<!-- GENERATED:… -->` markers; the prose around them is hand-written.
//
//   node tools/gen-host-api.mjs           rewrite docs/host-api.md
//   node tools/gen-host-api.mjs --check   fail if it is stale (CI)

import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const srcDir = join(root, "runners/riscv/src");
const docPath = join(root, "docs/host-api.md");

/** Doc comment lines (///) immediately above line `i`, skipping attributes. */
function docAbove(lines, i) {
  const out = [];
  for (let j = i - 1; j >= 0; j--) {
    const t = lines[j].trim();
    if (t.startsWith("#[")) continue;
    if (!t.startsWith("///")) break;
    out.unshift(t.replace(/^\/\/\/\s?/, ""));
  }
  return out.join(" ").replace(/\s+/g, " ").trim();
}

function exportsOf(file) {
  const text = readFileSync(join(srcDir, file), "utf8");
  const lines = text.split("\n");
  const found = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^\s*pub (?:unsafe )?extern "C" fn ([a-z_0-9]+)\s*\(([^)]*)\)\s*(?:->\s*([^{]+?))?\s*\{/);
    if (!m) continue;
    // Only exported if #[no_mangle] is among the attributes above.
    let exported = false;
    for (let j = i - 1; j >= 0 && lines[j].trim().startsWith("#[") || (j >= 0 && lines[j].trim().startsWith("///")); j--) {
      if (lines[j].includes("#[no_mangle]")) exported = true;
      if (j === 0) break;
    }
    if (!exported) continue;
    const cfg = lines.slice(Math.max(0, i - 4), i).find((l) => /#\[cfg\(feature/.test(l));
    found.push({
      name: m[1],
      sig: `(${m[2].replace(/\s+/g, " ").trim()})${m[3] ? " -> " + m[3].trim() : ""}`,
      doc: docAbove(lines, i),
      feature: cfg ? cfg.match(/feature = "([^"]+)"/)?.[1] : null,
      file,
    });
  }
  return found;
}

function importsOf() {
  const text = readFileSync(join(srcDir, "host.rs"), "utf8");
  const lines = text.split("\n");
  const found = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^\s*pub fn ([a-z_0-9]+)\s*\(([^)]*)\)\s*(?:->\s*([^;]+))?;/);
    if (m) found.push({ name: m[1], sig: `(${m[2].trim()})${m[3] ? " -> " + m[3].trim() : ""}`, doc: docAbove(lines, i) });
  }
  return found;
}

const GROUPS = [
  ["Core (`vm_*`)", (n) => n.startsWith("vm_")],
  ["Terminal (`term_*`)", (n) => n.startsWith("term_")],
  ["Diagnostics (`debug_*`)", (n) => n.startsWith("debug_")],
  ["Allocator", (n) => n === "malloc" || n === "free"],
];

function render() {
  const files = readdirSync(srcDir).filter((f) => f.endsWith(".rs")).sort();
  const exps = files.flatMap(exportsOf).sort((a, b) => a.name.localeCompare(b.name));
  const imps = importsOf();
  const esc = (s) => s.replace(/\|/g, "\\|");
  let imports = "| Import | Signature | Purpose |\n|---|---|---|\n";
  imports += "| `memory` | `WebAssembly.Memory` | The shared linear memory (`shared: true`) |\n";
  for (const im of imps) imports += `| \`${im.name}\` | \`${esc(im.sig)}\` | ${esc(im.doc || "—")} |\n`;
  let exports = `${exps.length} exports, from \`runners/riscv/src/*.rs\`.\n`;
  for (const [title, pred] of GROUPS) {
    const g = exps.filter((e) => pred(e.name));
    if (!g.length) continue;
    exports += `\n### ${title}\n\n| Export | Signature | Purpose |\n|---|---|---|\n`;
    for (const e of g) exports += `| \`${e.name}\` | \`${esc(e.sig)}\` | ${esc(e.doc || "—")}${e.feature ? ` *(feature \`${e.feature}\`)*` : ""} |\n`;
  }
  const other = exps.filter((e) => !GROUPS.some(([, p]) => p(e.name)));
  if (other.length) throw new Error(`exports outside the documented namespaces: ${other.map((e) => e.name).join(", ")}`);
  return { imports, exports };
}

function splice(doc, tag, body) {
  const re = new RegExp(`(<!-- GENERATED:${tag} -->\\n)[\\s\\S]*?(<!-- /GENERATED:${tag} -->)`);
  if (!re.test(doc)) throw new Error(`docs/host-api.md lacks the GENERATED:${tag} markers`);
  return doc.replace(re, `$1${body}$2`);
}

const { imports, exports } = render();
const before = readFileSync(docPath, "utf8");
const after = splice(splice(before, "imports", imports), "exports", exports);
if (process.argv.includes("--check")) {
  if (after !== before) {
    console.error("  FAIL: docs/host-api.md is stale: run `node tools/gen-host-api.mjs`");
    process.exit(1);
  }
  console.log("host API doc OK: imports + exports match the Rust sources");
} else {
  writeFileSync(docPath, after);
  console.log("docs/host-api.md: import/export tables regenerated");
}
