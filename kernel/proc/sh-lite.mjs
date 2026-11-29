// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// kernel/proc/sh-lite.mjs — the shell-word helpers the "vm" spawn delegates
// share: statement splitting (; && || newline), word tokenizing with quotes,
// $VAR expansion and a few builtins. The lean headless shell
// (runners/node/src/host/shell-delegate.mjs) and the BusyBox cross-tier shell
// (runners/riscv/host/vm-delegate.mjs) both use them; it lives in the kernel
// because runners don't import each other.

const BUILTINS = new Set(["echo", "true", "false", "cd", "pwd", "export", ":", "exit"]);

function runBuiltin(cmd, argv, ctx, env) {
  switch (cmd) {
    case "echo": {
      let args = argv.slice(1), nl = true;
      if (args[0] === "-n") { nl = false; args = args.slice(1); }
      return { stdout: args.join(" ") + (nl ? "\n" : ""), stderr: "", code: 0 };
    }
    case "true": case ":": return { stdout: "", stderr: "", code: 0 };
    case "false": return { stdout: "", stderr: "", code: 1 };
    case "pwd": return { stdout: ctx.cwd + "\n", stderr: "", code: 0 };
    case "cd": ctx.cwd = argv[1] ? join(ctx.cwd, argv[1]) : "/"; return { stdout: "", stderr: "", code: 0 };
    case "export": for (const a of argv.slice(1)) { const eq = a.indexOf("="); if (eq > 0) ctx.env[a.slice(0, eq)] = a.slice(eq + 1); } return { stdout: "", stderr: "", code: 0 };
    case "exit": return { stdout: "", stderr: "", code: parseInt(argv[1] ?? "0", 10) || 0 };
    default: return { stdout: "", stderr: "", code: 0 };
  }
}

// --- lean parsing ---
function splitStatements(script) {
  // Split on ; && || and newlines, keeping the operator that PRECEDED each part.
  const out = []; let buf = "", op = ";";
  for (let i = 0; i < script.length; i++) {
    const c = script[i], c2 = script[i + 1];
    if (c === "&" && c2 === "&") { push(); op = "&&"; i++; }
    else if (c === "|" && c2 === "|") { push(); op = "||"; i++; }
    else if (c === ";" || c === "\n") { push(); op = ";"; }
    else buf += c;
  }
  push();
  function push() { if (buf.trim()) out.push({ op, cmd: buf.trim() }); buf = ""; }
  return out;
}
function tokenize(s) {
  const out = []; let cur = "", q = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === q) q = null; else cur += c; continue; }
    if (c === '"' || c === "'") { q = c; continue; }
    if (c === "\\") { cur += s[++i] ?? ""; continue; }
    if (/\s/.test(c)) { if (cur) { out.push(cur); cur = ""; } continue; }
    cur += c;
  }
  if (cur) out.push(cur);
  return out;
}
function expand(s, env) {
  return s.replace(/\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g, (_, a, b) => env[a ?? b] ?? "");
}
function shQuote(s) { return /[\s"']/.test(s) ? `'${s.replace(/'/g, "'\\''")}'` : s; }
function basename(p) { return String(p).slice(String(p).lastIndexOf("/") + 1); }
function join(a, b) { if (b.startsWith("/")) return b; return (a.endsWith("/") ? a : a + "/") + b; }

export { splitStatements, tokenize, expand, shQuote, basename, join, BUILTINS, runBuiltin };
