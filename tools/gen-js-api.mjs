#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// Generate docs/js-api.md, the JS host API reference, from the package's
// TypeScript declarations (types/, generated from the JSDoc by
// tools/gen-types.sh). Every entry point in package.json `exports`, each of its
// exports, and each exported class's public members (no leading `_`), with a
// signature and the first paragraph of the JSDoc. Members without JSDoc are
// marked and counted: docs/stability.md calls public only what's exported AND
// documented.
//
//   npm run types && node tools/gen-js-api.mjs           write docs/js-api.md
//   node tools/gen-js-api.mjs --check                    fail if it's stale
//   node tools/gen-js-api.mjs --check --max-undocumented N
//                                                        …or more than N undocumented

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = resolve(root, "docs/js-api.md");
const args = process.argv.slice(2);
const check = args.includes("--check");
const maxIdx = args.indexOf("--max-undocumented");
const maxUndocumented = maxIdx >= 0 ? Number(args[maxIdx + 1]) : Infinity;

const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
const entries = Object.entries(pkg.exports)
  .filter(([, v]) => v && typeof v === "object" && v.types)
  .map(([sub, v]) => ({ spec: sub === "." ? pkg.name : `${pkg.name}/${sub.slice(2)}`, file: resolve(root, v.types) }));
for (const e of entries) {
  if (!existsSync(e.file)) { console.error(`gen-js-api: ${e.file} missing — run \`npm run types\` first`); process.exit(2); }
}

const program = ts.createProgram(entries.map((e) => e.file), {
  module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
  target: ts.ScriptTarget.ES2022, noEmit: true, skipLibCheck: true,
});
const checker = program.getTypeChecker();
const FMT = ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseFullyQualifiedType;

/** The JSDoc's first paragraph on one line, cut to its first sentence when long. */
function summary(sym) {
  let text = ts.displayPartsToString(sym.getDocumentationComment(checker)).trim();
  // `@typedef {import("./types.d.mts").X} X` re-exports: the doc is on the target.
  if (!text && sym.flags & ts.SymbolFlags.TypeAlias) {
    const t = checker.getDeclaredTypeOfSymbol(sym);
    const target = [t.aliasSymbol, t.symbol].find((x) => x && x !== sym);
    if (target) text = ts.displayPartsToString(target.getDocumentationComment(checker)).trim();
  }
  const para = text.split(/\n\s*\n/)[0].replace(/\s+/g, " ").trim();
  if (para.length <= 200) return para;
  const m = /(?<!\b(?:e\.g|i\.e|vs|etc))[.!?](?=\s+[A-Z(`"]|$)/.exec(para.slice(30));
  return m ? para.slice(0, 30 + m.index + 1) : para.slice(0, 200).replace(/\s+\S*$/, "") + " …";
}
const short = (s, n = 70) => (s.length <= n ? s : null);
const typeStr = (t) => checker.typeToString(t, undefined, FMT).replace(/import\("[^"]+"\)\./g, "");

function signature(name, sig) {
  const params = sig.getParameters().map((p) => {
    const decl = p.valueDeclaration;
    const opt = decl && (decl.questionToken || decl.initializer) ? "?" : "";
    const rest = decl && decl.dotDotDotToken ? "..." : "";
    const t = short(typeStr(checker.getTypeOfSymbolAtLocation(p, decl)), 40);
    return `${rest}${p.name}${opt}${t ? `: ${t}` : ""}`;
  });
  const ret = short(typeStr(sig.getReturnType()), 60);
  return `${name}(${params.join(", ")})${ret ? `: ${ret}` : ""}`;
}

/** Tagged `@internal`: exported for the runners, no compatibility promise. */
const isInternal = (sym) => sym.getJsDocTags(checker).some((t) => t.name === "internal");
const INTERNAL = " — *(internal: no compatibility promise)*";
/** Declared only in TypeScript's own lib (an Error's name/message/stack/cause). */
const fromLib = (sym) => (sym.declarations ?? []).length > 0 &&
  sym.declarations.every((d) => program.isSourceFileDefaultLibrary(d.getSourceFile()));

/** One line for a symbol: `signature` — summary. Counts undocumented ones. */
let undocumented = 0;
const undocumentedNames = [];
function line(sym, owner, isStatic) {
  const decl = sym.valueDeclaration ?? sym.declarations?.[0];
  const prefix = isStatic ? "static " : "";
  let head;
  const type = decl ? checker.getTypeOfSymbolAtLocation(sym, decl) : checker.getDeclaredTypeOfSymbol(sym);
  const sigs = type.getCallSignatures();
  if (sym.flags & (ts.SymbolFlags.Method | ts.SymbolFlags.Function) && sigs.length) {
    head = sigs.map((s) => prefix + signature(sym.name, s)).join("` / `");
  } else if (sym.flags & ts.SymbolFlags.GetAccessor) {
    head = `${prefix}get ${sym.name}: ${short(typeStr(type), 60) ?? "…"}`;
  } else {
    const t = short(typeStr(type), 60);
    head = `${prefix}${sym.name}${t ? `: ${t}` : ""}`;
  }
  const doc = summary(sym);
  if (isInternal(sym)) return `- \`${head.replace(/`/g, "'")}\`${doc ? ` — ${doc}` : ""}${INTERNAL}`;
  if (!doc) { undocumented++; undocumentedNames.push(`${owner}${sym.name}`); }
  return `- \`${head.replace(/`/g, "'")}\`${doc ? ` — ${doc}` : " — *(undocumented)*"}`;
}

const out = [];
const rendered = new Map(); // class symbol → the entry point that listed it
out.push("# JS host API", "");
out.push("<!-- Generated by tools/gen-js-api.mjs from the package's TypeScript declarations (the JSDoc). Don't edit: run `npm run types && node tools/gen-js-api.mjs`. -->", "");
out.push("The package's entry points and what each exports. Signatures and summaries come from the");
out.push("JSDoc, through the generated declarations in `types/`; the declarations have the full");
out.push("parameter docs. Members starting with `_` are private and aren't listed.");
out.push("[stability.md](stability.md) says what counts as public and how it's versioned. Entries");
out.push("marked *undocumented* are exported but not yet documented, so they carry no promise.", "");

for (const { spec, file } of entries) {
  const mod = checker.getSymbolAtLocation(program.getSourceFile(file));
  const exps = mod ? checker.getExportsOfModule(mod) : [];
  out.push(`## \`${spec}\``, "");
  const groups = { classes: [], namespaces: [], functions: [], values: [], types: [] };
  for (const e of exps) {
    const s = e.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(e) : e;
    const item = { name: e.name, sym: s };
    if (s.flags & ts.SymbolFlags.Class) groups.classes.push(item);
    else if (s.flags & ts.SymbolFlags.ValueModule) groups.namespaces.push(item); // export * as name
    else if (s.flags & ts.SymbolFlags.Function) groups.functions.push(item);
    else if (s.flags & (ts.SymbolFlags.Variable | ts.SymbolFlags.Property)) groups.values.push(item);
    else groups.types.push(item);
  }
  for (const g of Object.values(groups)) g.sort((a, b) => a.name.localeCompare(b.name));
  if (!exps.length) out.push("(no exports)", "");

  for (const { name, sym } of groups.classes) {
    out.push(`### class \`${name}\``, "");
    const seen = rendered.get(sym);
    if (seen) { out.push(`The same class as \`${seen}\`'s, above.`, ""); continue; }
    rendered.set(sym, spec);
    const doc = summary(sym);
    if (isInternal(sym)) { out.push((doc ? doc + " " : "") + "*(Internal: exported for the runners, no compatibility promise.)*", ""); continue; }
    if (doc) out.push(doc, "");
    else { undocumented++; undocumentedNames.push(`${spec}:${name}`); out.push("*(undocumented)*", ""); }
    const pub = (m) => !m.name.startsWith("_") && !fromLib(m);
    const statics = checker.getPropertiesOfType(checker.getTypeOfSymbol(sym)).filter((m) => pub(m) && m.name !== "prototype");
    const members = checker.getPropertiesOfType(checker.getDeclaredTypeOfSymbol(sym)).filter(pub);
    for (const m of statics) out.push(line(m, `${name}.`, true));
    for (const m of members) out.push(line(m, `${name}#`, false));
    out.push("");
  }
  for (const { name, sym } of groups.namespaces) {
    out.push(`### namespace \`${name}\``, "");
    const members = checker.getExportsOfModule(sym).sort((a, b) => a.name.localeCompare(b.name));
    for (const m of members) out.push(line(m.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(m) : m, `${name}.`, false));
    out.push("");
  }
  if (groups.functions.length) {
    out.push("### Functions", "");
    for (const { sym } of groups.functions) out.push(line(sym, `${spec}:`, false));
    out.push("");
  }
  if (groups.values.length) {
    out.push("### Values", "");
    for (const { sym } of groups.values) out.push(line(sym, `${spec}:`, false));
    out.push("");
  }
  if (groups.types.length) {
    out.push("### Types", "");
    for (const { name, sym } of groups.types) {
      const doc = summary(sym);
      if (isInternal(sym)) { out.push(`- \`${name}\`${doc ? ` — ${doc}` : ""}${INTERNAL}`); continue; }
      if (!doc) { undocumented++; undocumentedNames.push(`${spec}:${name}`); }
      out.push(`- \`${name}\`${doc ? ` — ${doc}` : " — *(undocumented)*"}`);
    }
    out.push("");
  }
}
out.push(`---`, "", `${undocumented} exported names or members are undocumented.`, "");
const text = out.join("\n");

if (check) {
  const cur = existsSync(OUT) ? readFileSync(OUT, "utf8") : "";
  if (cur !== text) {
    console.error("docs/js-api.md is stale: run `npm run types && node tools/gen-js-api.mjs`");
    process.exit(1);
  }
  if (undocumented > maxUndocumented) {
    console.error(`js-api: ${undocumented} undocumented exports/members, more than the allowed ${maxUndocumented}. Document the new ones:`);
    process.exit(1);
  }
  console.log(`docs/js-api.md is current (${undocumented} undocumented${Number.isFinite(maxUndocumented) ? `, max ${maxUndocumented}` : ""})`);
} else {
  writeFileSync(OUT, text);
  console.log(`wrote docs/js-api.md (${entries.length} entry points, ${undocumented} undocumented)`);
  if (args.includes("--list-undocumented")) for (const n of undocumentedNames) console.log("  " + n);
}
