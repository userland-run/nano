// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// The syscalls the RISC-V emulator implements, read from the code itself:
// every `SYS_*` constant that has an arm in syscall.rs's `match nr { … }`
// dispatcher (the `_ =>` fallback is ENOSYS). One parser for every tool that
// needs "what does nano support" — the coverage report and the manifest.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const SYSCALL_RS = resolve(repoRoot, "runners/riscv/src/syscall.rs");

/**
 * @param {string} [src] syscall.rs text (default: read the repo's)
 * @returns {{ names: Map<number, string>, implemented: number[] }}
 *   names: every SYS_* constant (nr → lower-case name without the prefix)
 *   implemented: sorted numbers with a dispatcher arm
 */
export function parseSyscalls(src = readFileSync(SYSCALL_RS, "utf8")) {
  const names = new Map();
  for (const [, name, nr] of src.matchAll(/const SYS_([A-Z0-9_]+): u64 = (\d+);/g)) {
    names.set(Number(nr), name.toLowerCase());
  }
  const byName = new Map([...names].map(([nr, n]) => [n, nr]));
  const start = src.indexOf("match nr {");
  if (start < 0) throw new Error("syscall.rs: dispatcher `match nr {` not found");
  // The dispatcher body: from its `{` to the matching `}`.
  let depth = 0, end = -1;
  for (let i = src.indexOf("{", start); i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) { end = i; break; }
  }
  const body = src.slice(start, end);
  const implemented = new Set();
  // Arm heads: `SYS_A | SYS_B =>` at the start of a line inside the body.
  for (const [, head] of body.matchAll(/^\s*((?:SYS_[A-Z0-9_]+\s*\|\s*)*SYS_[A-Z0-9_]+)\s*=>/gm)) {
    for (const [, n] of head.matchAll(/SYS_([A-Z0-9_]+)/g)) {
      const nr = byName.get(n.toLowerCase());
      if (nr !== undefined) implemented.add(nr);
    }
  }
  return { names, implemented: [...implemented].sort((a, b) => a - b) };
}
