#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// MemFS.loadTar: ustar, GNU and pax archives — permission bits, mtimes,
// hardlinks, symlinks, long names, skipped device/FIFO entries, normalized
// paths. Archives come from a small writer here (exact headers) and, where a
// `tar` binary exists, from the real tool (GNU tar on Linux, bsdtar on macOS).

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, symlinkSync, linkSync, chmodSync, utimesSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemFS } from "../index.mjs";

let passed = 0, failed = 0;
function test(name, fn) {
  try { const r = fn(); if (r === "skip") { console.log(`  SKIP: ${name}`); return; } passed++; console.log(`  PASS: ${name}`); }
  catch (e) { failed++; console.log(`  FAIL: ${name} - ${e.message}`); }
}
const eq = (a, b, what) => { if (a !== b) throw new Error(`${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };
const enc = new TextEncoder();

/** One 512-byte ustar header (+ data blocks). */
function entry({ name, type = "0", mode = 0o644, mtime = 0, data = new Uint8Array(0), link = "", sizeOverride }) {
  const h = new Uint8Array(512);
  const put = (off, len, str) => h.set(enc.encode(str).subarray(0, len), off);
  const oct = (off, len, v) => put(off, len, v.toString(8).padStart(len - 1, "0") + "\0");
  put(0, 100, name);
  oct(100, 8, mode); oct(108, 8, 0); oct(116, 8, 0);
  oct(124, 12, sizeOverride ?? data.length);
  oct(136, 12, mtime);
  h[156] = type.charCodeAt(0);
  put(157, 100, link);
  put(257, 6, "ustar\0"); put(263, 2, "00");
  for (let i = 148; i < 156; i++) h[i] = 32;
  let sum = 0; for (const b of h) sum += b;
  put(148, 8, sum.toString(8).padStart(6, "0") + "\0 ");
  const blocks = new Uint8Array(512 + Math.ceil(data.length / 512) * 512);
  blocks.set(h); blocks.set(data, 512);
  return blocks;
}
function pax(records) {
  const body = Object.entries(records).map(([k, v]) => {
    const rest = ` ${k}=${v}\n`;
    let len = rest.length + 1;
    while (String(len).length + rest.length !== len) len = String(len).length + rest.length;
    return len + rest;
  }).join("");
  return entry({ name: "PaxHeader", type: "x", data: enc.encode(body) });
}
const archive = (...parts) => { const all = [...parts, new Uint8Array(1024)]; const n = all.reduce((a, p) => a + p.length, 0); const out = new Uint8Array(n); let o = 0; for (const p of all) { out.set(p, o); o += p.length; } return out; };
const text = (fs, p) => { const n = fs.resolve(p); return n ? new TextDecoder().decode(n.data.subarray(0, n.size)) : null; };

test("permission bits and mtimes are kept (files and directories)", () => {
  const fs = new MemFS();
  fs.loadTar(archive(
    entry({ name: "proj/", type: "5", mode: 0o700, mtime: 1700000000 }),
    entry({ name: "proj/secret.txt", mode: 0o640, mtime: 1700000123, data: enc.encode("s") }),
    entry({ name: "proj/run.sh", mode: 0o750, data: enc.encode("#!/bin/sh\n") }),
  ));
  eq(fs.resolve("/proj").mode, 0o040700, "dir mode");
  eq(fs.resolve("/proj").mtime, 1700000000, "dir mtime");
  eq(fs.resolve("/proj/secret.txt").mode, 0o100640, "file mode (was forced to 0644/0755)");
  eq(fs.resolve("/proj/secret.txt").mtime, 1700000123, "file mtime");
  eq(fs.resolve("/proj/run.sh").mode, 0o100750, "exec bits kept as given");
});

test("a hardlink entry shares the earlier file's inode", () => {
  const fs = new MemFS();
  fs.loadTar(archive(
    entry({ name: "a/orig", data: enc.encode("shared") }),
    entry({ name: "b/alias", type: "1", link: "a/orig" }),
  ));
  const a = fs.resolve("/a/orig"), b = fs.resolve("/b/alias");
  eq(a === b, true, "same node");
  eq(a.nlink, 2, "nlink");
  eq(text(fs, "/b/alias"), "shared", "content");
});

test("pax headers: long path, linkpath, fractional mtime", () => {
  const fs = new MemFS();
  const long = "deep/" + "x".repeat(140) + "/file.txt";
  fs.loadTar(archive(
    pax({ path: long, mtime: "1700000000.25" }),
    entry({ name: "truncated-name", data: enc.encode("long") }),
    pax({ linkpath: long }),
    entry({ name: "ln", type: "2", link: "short" }),
  ));
  eq(text(fs, "/" + long), "long", "long path");
  eq(fs.resolve("/" + long).mtimeNsec, 250_000_000, "sub-second mtime");
  eq(fs.resolve("/ln", false).target, long, "pax linkpath");
});

test("device and FIFO entries are skipped; '..' can't climb out", () => {
  const fs = new MemFS();
  fs.loadTar(archive(
    entry({ name: "dev/null", type: "3" }),
    entry({ name: "dev/fifo", type: "6" }),
    entry({ name: "../../etc/escaped", data: enc.encode("x") }),
  ));
  eq(fs.resolve("/dev/null"), null, "no char device placeholder");
  eq(fs.resolve("/dev/fifo"), null, "no FIFO placeholder");
  eq(text(fs, "/etc/escaped"), "x", "clamped at the root");
  eq(fs.resolve("/.."), fs.root, "no directory named '..'");
});

test("a real tar (pax format) round-trips", () => {
  if (spawnSync("tar", ["--version"]).status !== 0) return "skip";
  const dir = mkdtempSync(join(tmpdir(), "nano-tar-"));
  try {
    const src = join(dir, "src");
    mkdirSync(join(src, "sub"), { recursive: true });
    const longDir = join(src, "l".repeat(120));
    mkdirSync(longDir);
    writeFileSync(join(src, "sub", "f.txt"), "hello");
    chmodSync(join(src, "sub", "f.txt"), 0o604);
    utimesSync(join(src, "sub", "f.txt"), 1600000000, 1600000000);
    linkSync(join(src, "sub", "f.txt"), join(src, "hard.txt"));
    symlinkSync("sub/f.txt", join(src, "sym"));
    writeFileSync(join(longDir, "deep.txt"), "deep");
    const tarPath = join(dir, "a.tar");
    const r = spawnSync("tar", ["--format=pax", "-cf", tarPath, "-C", src, "."]);
    if (r.status !== 0) throw new Error(`tar failed: ${r.stderr}`);
    const fs = new MemFS();
    fs.loadTar(readFileSync(tarPath));
    eq(text(fs, "/sub/f.txt"), "hello", "file");
    eq(fs.resolve("/sub/f.txt").mode & 0o7777, 0o604, "mode");
    eq(fs.resolve("/sub/f.txt").mtime, 1600000000, "mtime");
    eq(fs.resolve("/hard.txt") === fs.resolve("/sub/f.txt"), true, "hardlink");
    eq(fs.resolve("/sym", false).target, "sub/f.txt", "symlink");
    eq(text(fs, "/" + "l".repeat(120) + "/deep.txt"), "deep", "long path");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a non-octal size is still refused (no endless loop)", () => {
  const bad = entry({ name: "f", data: enc.encode("x") });
  bad.set(enc.encode("-0000000001\0"), 124);
  let msg = "";
  try { new MemFS().loadTar(archive(bad)); } catch (e) { msg = e.message; }
  eq(/corrupt tar/.test(msg), true, `error: ${msg}`);
});

console.log(`\n=== tar (MemFS.loadTar): ${passed} passed, ${failed} failed ===`);
process.exit(failed ? 1 : 0);
