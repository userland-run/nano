#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// MemFS-vs-real-fs differential (v1.0 WS-2d). Random sequences of POSIX file
// operations run against the kernel's fs.* bus ops (KernelVfs over MemFS —
// what nodert and wasm apps see) and against the host filesystem in a temp
// directory (Node fs). Every op's outcome (value or errno name) and, at the
// end of each case, the whole tree (types, sizes, contents, link targets) must
// agree.
//
// The reference is Linux. Linux-vs-MemFS gaps that are known live in
// memfs-diff.known as "<op>|<memfs outcome>|<linux outcome>" keys; on macOS a
// small table maps Darwin's errnos to Linux's first. An unregistered
// divergence fails (printing the op sequence that led to it), and so does a
// registered key that never occurs.
//
//   node kernel/test/test_memfs_diff.mjs [--cases N] [--seed S] [--case I] [--triage]

import * as nfs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Kernel } from "../index.mjs";
import { OP } from "../bus/opcodes.mjs";
import { ERRNO_NAMES } from "../errno.mjs";

const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const SEED = Number(opt("seed", 1129)) >>> 0;
const CASES = Number(opt("cases", 400));
const FIRST = Number(opt("case", 0));
const OPS_PER_CASE = 30;
const TRIAGE = argv.includes("--triage");

function rng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { int: (n) => Math.floor(next() * n), pick: (xs) => xs[Math.floor(next() * xs.length)] };
}

// Linux open(2) flags (what the bus speaks) → this platform's values (Node fs).
const L = { O_RDONLY: 0, O_WRONLY: 1, O_RDWR: 2, O_CREAT: 0x40, O_EXCL: 0x80, O_TRUNC: 0x200, O_APPEND: 0x400, O_DIRECTORY: 0x10000, O_NOFOLLOW: 0x20000 };
const C = nfs.constants;
const toHostFlags = (f) => {
  let h = f & 3;
  for (const k of ["O_CREAT", "O_EXCL", "O_TRUNC", "O_APPEND", "O_DIRECTORY", "O_NOFOLLOW"]) if (f & L[k]) h |= C[k];
  return h;
};
// Darwin → Linux errno names for the same condition.
const DARWIN = { "unlink:EPERM": "EISDIR" };

// ---------- the two worlds ----------

function memWorld() {
  const k = new Kernel();
  const proc = k.registerProcess({ kind: "host", argv: ["diff"] });
  const call = (op, args) => k.hub.dispatch(proc, OP[op], args);
  const fds = [];
  const F = (i) => (fds[i] >= 0 ? fds[i] : 1_000_000);
  const wrap = (fn) => { try { return { ok: fn() }; } catch (e) { return { err: e?.errno ? ERRNO_NAMES[e.errno] ?? `E${e.errno}` : `THROW ${e?.message}` }; } };
  const stat = (p, follow) => { const s = call(follow ? "fs.stat" : "fs.lstat", { path: p }); return s; };
  return {
    name: "memfs",
    open: (p, f) => wrap(() => { fds.push(call("fs.open", { path: p, flags: f, mode: 0o644 }).fd); return fds.length - 1; }),
    close: (i) => wrap(() => { call("fs.close", { fd: F(i) }); fds[i] = -1; return 0; }),
    read: (i, len, pos) => wrap(() => Buffer.from(call("fs.read", { fd: F(i), len, pos }).data).toString("hex")),
    write: (i, data, pos) => wrap(() => call("fs.write", { fd: F(i), data: data.buffer.slice(data.byteOffset, data.byteOffset + data.length), pos }).bytes),
    stat: (p, follow) => wrap(() => norm(stat(p, follow))),
    readdir: (p) => wrap(() => call("fs.readdir", { path: p }).names.slice().sort().join(",")),
    mkdir: (p) => wrap(() => (call("fs.mkdir", { path: p, mode: 0o755 }), 0)),
    unlink: (p) => wrap(() => (call("fs.unlink", { path: p }), 0)),
    rmdir: (p) => wrap(() => (call("fs.unlink", { path: p, flags: 0x200 }), 0)),
    rename: (a, b) => wrap(() => (call("fs.rename", { path: a, path2: b }), 0)),
    link: (a, b) => wrap(() => (call("fs.link", { path: a, path2: b }), 0)),
    symlink: (t, p) => wrap(() => (call("fs.symlink", { target: t, path: p }), 0)),
    readlink: (p) => wrap(() => call("fs.readlink", { path: p }).target),
    truncate: (p, n) => wrap(() => (call("fs.truncate", { path: p, length: n }), 0)),
    access: (p) => wrap(() => (call("fs.access", { path: p }), 0)),
    realpath: (p) => wrap(() => call("fs.realpath", { path: p }).path),
    tree: () => walk((p) => stat(p, false), (p) => call("fs.readdir", { path: p }).names,
      (p) => { const fd = call("fs.open", { path: p, flags: 0 }).fd; try { return Buffer.from(call("fs.read", { fd, len: 1 << 20, pos: 0 }).data).toString("hex"); } finally { call("fs.close", { fd }); } },
      (p) => call("fs.readlink", { path: p }).target),
    dispose() {},
  };
}

function hostWorld(dir) {
  const root = nfs.realpathSync(dir);
  const at = (p) => root + p;
  const fds = [];
  const F = (i) => (fds[i] >= 0 ? fds[i] : 1_000_000);
  const wrap = (op, fn) => {
    try { return { ok: fn() }; } catch (e) {
      const code = e?.code ?? `THROW ${e?.message}`;
      return { err: process.platform === "darwin" ? DARWIN[`${op}:${code}`] ?? code : code };
    }
  };
  const st = (p, follow) => { const s = follow ? nfs.statSync(at(p)) : nfs.lstatSync(at(p)); return { isDir: s.isDirectory(), isFile: s.isFile(), isSymlink: s.isSymbolicLink(), size: s.size, nlink: s.nlink, mode: s.mode }; };
  return {
    name: "host",
    open: (p, f) => wrap("open", () => { fds.push(nfs.openSync(at(p), toHostFlags(f), 0o644)); return fds.length - 1; }),
    close: (i) => wrap("close", () => { nfs.closeSync(F(i)); fds[i] = -1; return 0; }),
    read: (i, len, pos) => wrap("read", () => { const b = Buffer.alloc(len); const n = nfs.readSync(F(i), b, 0, len, pos); return b.subarray(0, n).toString("hex"); }),
    write: (i, data, pos) => wrap("write", () => nfs.writeSync(F(i), data, 0, data.length, pos)),
    stat: (p, follow) => wrap("stat", () => norm(st(p, follow))),
    readdir: (p) => wrap("readdir", () => nfs.readdirSync(at(p)).sort().join(",")),
    mkdir: (p) => wrap("mkdir", () => (nfs.mkdirSync(at(p), 0o755), 0)),
    unlink: (p) => wrap("unlink", () => (nfs.unlinkSync(at(p)), 0)),
    rmdir: (p) => wrap("rmdir", () => (nfs.rmdirSync(at(p)), 0)),
    rename: (a, b) => wrap("rename", () => (nfs.renameSync(at(a), at(b)), 0)),
    link: (a, b) => wrap("link", () => (nfs.linkSync(at(a), at(b)), 0)),
    symlink: (t, p) => wrap("symlink", () => (nfs.symlinkSync(t, at(p)), 0)),
    readlink: (p) => wrap("readlink", () => nfs.readlinkSync(at(p))),
    truncate: (p, n) => wrap("truncate", () => (nfs.truncateSync(at(p), n), 0)),
    access: (p) => wrap("access", () => (nfs.accessSync(at(p)), 0)),
    realpath: (p) => wrap("realpath", () => { const r = nfs.realpathSync.native(at(p)); return r === root ? "/" : r.slice(root.length); }),
    tree: () => walk((p) => st(p, false), (p) => nfs.readdirSync(at(p)), (p) => nfs.readFileSync(at(p)).toString("hex"), (p) => nfs.readlinkSync(at(p))),
    dispose() { for (const fd of fds) if (fd >= 0) try { nfs.closeSync(fd); } catch {} },
  };
}

/** Comparable stat: type, and for files size + nlink + permission bits. */
function norm(s) {
  const type = s.isDir ? "dir" : s.isSymlink ? "link" : s.isFile ? "file" : "other";
  return type === "file" ? `file size=${s.size} nlink=${s.nlink} mode=${(s.mode & 0o777).toString(8)}` : type;
}

function walk(lstat, readdir, read, readlink) {
  const out = [];
  const go = (p) => {
    const s = lstat(p === "" ? "/" : p);
    const t = s.isDir ? "dir" : s.isSymlink ? "link" : "file";
    if (t === "file") out.push(`${p} file ${read(p)}`);
    else if (t === "link") out.push(`${p} -> ${readlink(p)}`);
    else { out.push(`${p || "/"} dir`); for (const n of readdir(p || "/").slice().sort()) go(`${p}/${n}`); }
  };
  go("");
  return out.join("\n");
}

// ---------- random op sequences ----------

const PATHS = ["/a", "/b", "/c", "/d", "/d/a", "/d/e", "/d/e/f", "/l", "/d/l", "/a/x", "/nope/x", "/d/", "/a/", "/d/e/.."];
// Relative targets only, and ".." only from inside /d: the host side has no
// chroot, so an absolute or root-escaping target would point outside the
// test directory (and could create files there).
const LINK_TARGETS = ["a", "d", "d/e", "nope", "l", "e/f", "f"];
const FLAGS = [L.O_RDONLY, L.O_WRONLY, L.O_RDWR, L.O_CREAT | L.O_WRONLY, L.O_CREAT | L.O_RDWR, L.O_CREAT | L.O_EXCL | L.O_WRONLY,
  L.O_TRUNC | L.O_WRONLY, L.O_APPEND | L.O_WRONLY, L.O_CREAT | L.O_APPEND | L.O_RDWR, L.O_DIRECTORY, L.O_NOFOLLOW, L.O_CREAT | L.O_TRUNC | L.O_RDWR];
const flagName = (f) => (["RDONLY", "WRONLY", "RDWR"][f & 3] + Object.entries(L).filter(([k, v]) => v > 2 && f & v).map(([k]) => "|" + k.slice(2)).join(""));

function genOp(r, nFds) {
  const p = () => r.pick(PATHS);
  const fd = () => r.int(Math.max(1, nFds + 1));
  switch (r.pick(["open", "open", "open", "close", "read", "write", "write", "stat", "lstat", "readdir", "mkdir", "mkdir", "unlink", "rmdir", "rename", "link", "symlink", "readlink", "truncate", "access", "realpath"])) {
    case "open": { const f = r.pick(FLAGS); return { op: "open", args: [p(), f], show: (a) => `open(${a[0]}, ${flagName(a[1])})` }; }
    case "close": return { op: "close", args: [fd()] };
    // No zero-length reads: Node's readSync answers those without a syscall.
    case "read": return { op: "read", args: [fd(), r.pick([1, 5, 64]), r.pick([0, 0, 2, 100])] };
    case "write": { const d = Buffer.from(r.pick(["x", "hello", "0123456789"])); return { op: "write", args: [fd(), d, r.pick([0, 0, 3, 20])], show: (a) => `write(fd${a[0]}, "${a[1]}", ${a[2]})` }; }
    case "stat": return { op: "stat", args: [p(), true], show: (a) => `stat(${a[0]})` };
    case "lstat": return { op: "stat", args: [p(), false], show: (a) => `lstat(${a[0]})` };
    case "truncate": return { op: "truncate", args: [p(), r.pick([0, 3, 50])] };
    case "symlink": { const at = p(); return { op: "symlink", args: [at.startsWith("/d/") && r.int(3) === 0 ? "../a" : r.pick(LINK_TARGETS), at] }; }
    case "rename": case "link": { const o = r.pick(["rename", "link"]); return { op: o, args: [p(), p()] }; }
    default: { const o = r.pick(["readdir", "mkdir", "unlink", "rmdir", "readlink", "access", "realpath"]); return { op: o, args: [p()] }; }
  }
}
const showOp = (o) => (o.show ? o.show(o.args) : `${o.op}(${o.args.map((a, i) => (i === 0 && ["close", "read"].includes(o.op) ? `fd${a}` : JSON.stringify(a))).join(", ")})`);
const outcome = (r) => ("err" in r ? r.err : "ok");
const showRes = (r) => ("err" in r ? r.err : JSON.stringify(r.ok));

// ---------- known divergences ----------
const here = fileURLToPath(new URL(".", import.meta.url));
const known = new Map();
for (const line of nfs.readFileSync(join(here, "memfs-diff.known"), "utf8").split("\n")) {
  const m = line.match(/^(\S+\|\S+\|\S+)\s+(.+)$/);
  if (m && !line.startsWith("#")) known.set(m[1], { why: m[2], hits: 0 });
}

const base = nfs.mkdtempSync(join(tmpdir(), "memfs-diff-"));
const unexpected = new Map(); // key → first repro
let cases = 0, ops = 0, knownHits = 0, treeDiffs = 0;
const prevUmask = process.umask(0o022);
try {
  for (let c = FIRST; c < FIRST + CASES; c++) {
    cases++;
    const r = rng(Math.imul(SEED ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(c + 1, 0xc2b2ae35));
    const dir = join(base, `c${c}`);
    nfs.mkdirSync(dir);
    const A = memWorld(), B = hostWorld(dir);
    const log = [];
    let diverged = false, nFds = 0;
    for (let i = 0; i < OPS_PER_CASE && !diverged; i++) {
      const o = genOp(r, nFds);
      const ra = A[o.op](...o.args), rb = B[o.op](...o.args);
      if (o.op === "open" && "ok" in ra && "ok" in rb) nFds++;
      ops++;
      log.push(`${showOp(o)} → memfs ${showRes(ra)} / host ${showRes(rb)}`);
      const same = outcome(ra) === outcome(rb) && ("err" in ra || JSON.stringify(ra.ok) === JSON.stringify(rb.ok));
      if (same) continue;
      // Stop the case at the first divergence: the two states may differ now.
      diverged = true;
      // The key names the op, the shape of its path arguments (trailing
      // slash, "..") and both outcomes, so one entry is one root cause.
      const shape = o.args.filter((a) => typeof a === "string" && a.startsWith("/"))
        .map((a) => (a.length > 1 && a.endsWith("/") ? "slash" : a.includes("/..") ? "dotdot" : "path")).join(",");
      const both = outcome(ra) === "ok" && outcome(rb) === "ok";
      const key = `${o.op}(${shape})|${both ? "value" : outcome(ra)}|${both ? "value" : outcome(rb)}`;
      if (known.has(key)) { known.get(key).hits++; knownHits++; }
      else if (!unexpected.has(key)) unexpected.set(key, { c, log: log.slice() });
    }
    if (!diverged) {
      let ta, tb;
      try { ta = A.tree(); } catch (e) { ta = `walk failed: ${e.message}`; }
      try { tb = B.tree(); } catch (e) { tb = `walk failed: ${e.message}`; }
      if (ta !== tb) {
        treeDiffs++;
        const key = "tree|differs|differs";
        if (known.has(key)) { known.get(key).hits++; knownHits++; }
        else if (!unexpected.has(key)) unexpected.set(key, { c, log: [...log, "--- memfs tree ---", ta, "--- host tree ---", tb] });
      }
    }
    A.dispose(); B.dispose();
  }
} finally {
  process.umask(prevUmask);
  nfs.rmSync(base, { recursive: true, force: true });
}

// Linux is the reference (CI). Elsewhere the run is informational, except
// that MemFS must never throw a non-errno exception.
const strict = process.platform === "linux";
if (!strict) {
  for (const k of [...unexpected.keys()]) if (!/\|THROW /.test(k)) unexpected.delete(k);
  console.log(`  (${process.platform}: informational; strict divergence checking runs on Linux)`);
}
let failed = unexpected.size;
for (const [key, { c, log }] of unexpected) {
  console.error(`  FAIL: unregistered divergence ${key} — case ${c} (node kernel/test/test_memfs_diff.mjs --seed ${SEED} --case ${c} --cases 1):`);
  for (const l of log.slice(process.env.FULL_LOG ? 0 : -12)) console.error(`      ${l}`);
}
const fullRun = strict && FIRST === 0 && CASES >= 400 && SEED === 1129;
for (const [key, k] of known) {
  if (fullRun && k.hits === 0) { failed++; console.error(`  STALE: ${key} never occurred — remove it from memfs-diff.known`); }
}
console.log(`\n=== MemFS vs ${process.platform} fs: ${cases} cases, ${ops} ops, ${knownHits} known divergences hit, ${unexpected.size} unregistered ===`);
process.exit(failed && !TRIAGE ? 1 : 0);
