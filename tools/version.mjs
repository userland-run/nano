#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// One version, many files. Cargo.toml is the source; this keeps the rest in
// step and drives the release notes from CHANGELOG.md.
//
//   node tools/version.mjs check [--tag vX.Y.Z]   every version source agrees
//                                                 (and matches the tag, which
//                                                 must have a CHANGELOG section)
//   node tools/version.mjs set X.Y.Z [--date D]   stamp X.Y.Z everywhere and
//                                                 move [Unreleased] to [X.Y.Z]
//   node tools/version.mjs notes X.Y.Z            print that CHANGELOG section

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (f) => readFileSync(join(root, f), "utf8");
const write = (f, s) => writeFileSync(join(root, f), s);
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** Every file that records the package version, with a reader and a writer. */
const SOURCES = [
  {
    file: "Cargo.toml",
    get: (s) => s.match(/^\[package\][^[]*?^version = "([^"]+)"/ms)?.[1],
    set: (s, v) => s.replace(/^(\[package\][^[]*?^version = ")[^"]+(")/ms, `$1${v}$2`),
  },
  {
    file: "Cargo.lock",
    get: (s) => s.match(/^name = "nanovm"\nversion = "([^"]+)"/m)?.[1],
    set: (s, v) => s.replace(/^(name = "nanovm"\nversion = ")[^"]+(")/m, `$1${v}$2`),
  },
  {
    file: "package.json",
    get: (s) => JSON.parse(s).version,
    set: (s, v) => s.replace(/^(  "version": ")[^"]+(")/m, `$1${v}$2`),
  },
  {
    // Generated (tools/gen-syscalls-json.mjs) but tracked: its nano_version
    // must match, or the manifest check fails the release.
    file: "wasm/nano-syscalls.json",
    get: (s) => JSON.parse(s).nano_version,
    set: (s, v) => s.replace(/("nano_version":\s*")[^"]+(")/, `$1${v}$2`),
  },
  {
    file: "package-lock.json",
    get: (s) => { const j = JSON.parse(s); return j.version === j.packages?.[""]?.version ? j.version : `${j.version} / ${j.packages?.[""]?.version}`; },
    set: (s, v) => { const j = JSON.parse(s); j.version = v; j.packages[""].version = v; return JSON.stringify(j, null, 2) + "\n"; },
  },
];

function versions() {
  return SOURCES.map((src) => ({ file: src.file, version: src.get(read(src.file)) ?? "(none)" }));
}

/** The body of `## [version]` in CHANGELOG.md, or null. */
function notes(version) {
  const lines = read("CHANGELOG.md").split("\n");
  const esc = version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const start = lines.findIndex((l) => new RegExp(`^## \\[${esc}\\](\\s|$)`).test(l));
  if (start < 0) return null;
  let end = lines.findIndex((l, i) => i > start && (/^## \[/.test(l) || /^\[[^\]]+\]: /.test(l)));
  if (end < 0) end = lines.length;
  return lines.slice(start + 1, end).join("\n").trim();
}

const [cmd, arg, ...rest] = process.argv.slice(2);
const flag = (name) => { const all = [arg, ...rest]; const i = all.indexOf(name); return i >= 0 ? all[i + 1] : undefined; };

if (cmd === "check") {
  const vs = versions();
  const want = vs[0].version;
  let bad = vs.filter((v) => v.version !== want);
  for (const v of vs) console.log(`  ${v.version === want ? "ok  " : "DIFF"} ${v.file}: ${v.version}`);
  const tag = flag("--tag");
  if (tag !== undefined) {
    if (tag !== `v${want}`) { console.error(`  FAIL: tag ${tag} != v${want} (Cargo.toml)`); bad = bad.concat({}); }
    const body = notes(want);
    if (!body) { console.error(`  FAIL: CHANGELOG.md has no "## [${want}]" section`); bad = bad.concat({}); }
  }
  if (!SEMVER.test(want)) { console.error(`  FAIL: ${want} is not semver`); bad = bad.concat({}); }
  if (bad.length) process.exit(1);
  console.log(`version ${want}: consistent${tag ? `, tag ${tag} matches, CHANGELOG section present` : ""}`);
} else if (cmd === "set") {
  if (!arg || !SEMVER.test(arg)) { console.error("usage: version.mjs set X.Y.Z [--date YYYY-MM-DD]"); process.exit(2); }
  for (const src of SOURCES) write(src.file, src.set(read(src.file), arg));
  // CHANGELOG: [Unreleased] becomes [X.Y.Z] - date; a fresh [Unreleased] on top.
  const date = flag("--date") ?? new Date().toISOString().slice(0, 10);
  let log = read("CHANGELOG.md");
  if (notes(arg) === null) {
    if (!/^## \[Unreleased\]$/m.test(log)) { console.error("CHANGELOG.md has no ## [Unreleased] section"); process.exit(1); }
    log = log.replace(/^## \[Unreleased\]$/m, `## [Unreleased]\n\n## [${arg}] - ${date}`);
    const prev = log.match(/^\[Unreleased\]: .*\/compare\/(v[^.]+\.[^.]+\.[^.]+?)\.\.\.HEAD$/m)?.[1];
    if (prev) {
      log = log.replace(/^\[Unreleased\]: (.*\/compare\/)v[^\n]*\.\.\.HEAD$/m, `[Unreleased]: $1v${arg}...HEAD\n[${arg}]: $1${prev}...v${arg}`);
    }
    write("CHANGELOG.md", log);
  }
  console.log(`set ${arg}: ${SOURCES.map((s) => s.file).join(", ")}, CHANGELOG.md`);
} else if (cmd === "notes") {
  const body = arg && notes(arg);
  if (!body) { console.error(`CHANGELOG.md has no "## [${arg}]" section`); process.exit(1); }
  console.log(body);
} else {
  console.error("usage: version.mjs check [--tag vX.Y.Z] | set X.Y.Z [--date D] | notes X.Y.Z");
  process.exit(2);
}
