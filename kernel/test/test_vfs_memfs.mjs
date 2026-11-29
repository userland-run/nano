#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

/**
 * Unit tests for the K1 VFS additions on kernel/vfs/memfs.mjs:
 * instance-scoped ino counter, link(), realpath(), chmod(), utimes(),
 * truncate()/ftruncate(), and hardlink-safe serialize/deserialize.
 *
 * Usage: node test/kernel/test_vfs_memfs.mjs
 */
import { MemFS } from "../vfs/memfs.mjs";

let passed = 0;
let failed = 0;
let current = "";

function assert(condition, msg) {
  if (!condition) {
    console.error(`  FAIL: ${current} - ${msg}`);
    failed++;
    return false;
  }
  return true;
}

function assertEqual(a, b, msg) {
  if (a !== b) {
    console.error(`  FAIL: ${current} - ${msg}: expected ${b}, got ${a}`);
    failed++;
    return false;
  }
  return true;
}

function test(name, fn) {
  current = name;
  const before = failed;
  try {
    fn();
    if (failed === before) {
      passed++;
      console.log(`  PASS: ${name}`);
    }
  } catch (e) {
    failed++;
    console.error(`  FAIL: ${name} - threw ${e.message}`);
  }
}

const text = (s) => new TextEncoder().encode(s);
const fakeMem = () => ({ buffer: new ArrayBuffer(4096) });

// ============================================================
// Instance-scoped ino counter
// ============================================================

test("ino counters are per-instance", () => {
  const a = new MemFS();
  const b = new MemFS();
  a.createFile("/a.txt", "x");
  a.createFile("/b.txt", "x");
  const bNode = b.createFile("/only.txt", "x");
  // b allocated independently: root=1, only.txt=2
  assertEqual(bNode.ino, 2, "second instance unaffected by first");
});

test("deserialize advances only its own counter", () => {
  const a = new MemFS();
  a.createFile("/f.txt", "hello");
  const snap = a.serialize();
  const other = new MemFS(); // fresh instance, counter at 2 after root
  const restored = MemFS.deserialize(snap);
  const n1 = restored.createFile("/new.txt", "y");
  const n2 = other.createFile("/new.txt", "y");
  assert(n1.ino > snap[snap.length - 1].id, "restored counter past snapshot inos");
  assertEqual(n2.ino, 2, "unrelated instance keeps its own numbering");
});

// ============================================================
// link()
// ============================================================

test("link creates a hardlink sharing data and ino", () => {
  const fs = new MemFS();
  const orig = fs.createFile("/dir/orig.txt", "content");
  fs.createDir("/other");
  assertEqual(fs.link("/dir/orig.txt", "/other/alias.txt"), 0, "link ok");
  const alias = fs.resolve("/other/alias.txt");
  assert(alias === orig, "same node");
  assertEqual(orig.nlink, 2, "nlink bumped");
  // write through one name, read through the other
  const fd = fs.open("/other/alias.txt", 1, 0);
  const mem = fakeMem();
  new Uint8Array(mem.buffer, 0, 3).set(text("XYZ"));
  fs.pwrite(fd, mem, 0, 3, 0);
  fs.close(fd);
  assertEqual(
    new TextDecoder().decode(fs.resolve("/dir/orig.txt").data.subarray(0, 3)),
    "XYZ",
    "data shared across links"
  );
});

test("link error cases", () => {
  const fs = new MemFS();
  fs.createFile("/f.txt", "x");
  fs.createDir("/d");
  assertEqual(fs.link("/missing", "/l"), -2, "ENOENT on missing source");
  assertEqual(fs.link("/d", "/l"), -1, "EPERM on directory");
  assertEqual(fs.link("/f.txt", "/f.txt"), -17, "EEXIST on existing target");
  assertEqual(fs.link("/f.txt", "/nodir/l"), -2, "ENOENT on missing target dir");
});

test("unlink decrements nlink; other alias survives", () => {
  const fs = new MemFS();
  const node = fs.createFile("/a.txt", "keep");
  fs.link("/a.txt", "/b.txt");
  assertEqual(node.nlink, 2, "two links");
  assertEqual(fs.unlink("/a.txt", 0), 0, "unlink first name");
  assertEqual(node.nlink, 1, "nlink back to 1");
  assert(fs.resolve("/b.txt") === node, "alias still resolves");
  assertEqual(
    new TextDecoder().decode(fs.resolve("/b.txt").data),
    "keep",
    "data intact"
  );
});

test("serialize/deserialize preserves hardlinks", () => {
  const fs = new MemFS();
  fs.createFile("/dir/orig.txt", "shared");
  fs.createDir("/other");
  fs.link("/dir/orig.txt", "/other/alias.txt");
  const restored = MemFS.deserialize(fs.serialize());
  const a = restored.resolve("/dir/orig.txt");
  const b = restored.resolve("/other/alias.txt");
  assert(a !== null && b !== null, "both names restored");
  assert(a === b, "restored as one node");
  assertEqual(a.nlink, 2, "nlink preserved");
  assertEqual(new TextDecoder().decode(a.data), "shared", "data restored once");
});

// ============================================================
// realpath()
// ============================================================

test("realpath resolves symlinks to canonical paths", () => {
  const fs = new MemFS();
  fs.createFile("/usr/lib/thing.js", "x");
  fs.createSymlink("/usr/bin/thing", "/usr/lib/thing.js");
  assertEqual(fs.realpath("/usr/bin/thing"), "/usr/lib/thing.js", "symlink target");
  assertEqual(fs.realpath("/usr/lib/thing.js"), "/usr/lib/thing.js", "identity");
  assertEqual(fs.realpath("/"), "/", "root");
  assertEqual(fs.realpath("/nope"), -2, "ENOENT");
});

// ============================================================
// chmod / utimes
// ============================================================

test("chmod updates permission bits, keeps type", () => {
  const fs = new MemFS();
  const node = fs.createFile("/f.sh", "x");
  assertEqual(fs.chmod("/f.sh", 0o755), 0, "chmod ok");
  assertEqual(node.mode, 0o100755, "perm changed, S_IFREG kept");
  assertEqual(fs.chmod("/missing", 0o755), -2, "ENOENT");
});

test("utimes sets mtime and stat reports it", () => {
  const fs = new MemFS();
  fs.createFile("/f.txt", "x");
  assertEqual(fs.utimes("/f.txt", 1234567890), 0, "utimes ok");
  const mem = fakeMem();
  fs.stat("/f.txt", mem, 0, 0);
  const dv = new DataView(mem.buffer, 0, 128);
  assertEqual(Number(dv.getBigInt64(88, true)), 1234567890, "st_mtime honored");
});

test("utimens: ns times, UTIME_OMIT, lutimes, creation stamp, snapshot round trip", () => {
  const fs = new MemFS();
  const t0 = Math.floor(Date.now() / 1000);
  fs.open("/f", 0x40 | 1, 0o644); // O_CREAT|O_WRONLY
  const created = fs.statObj("/f");
  assert(created.mtime >= t0 && created.mtime <= t0 + 2, `a created file is stamped with its creation time (${created.mtime})`);
  assertEqual(fs.utimens("/f", null, { sec: 1000, nsec: 123456789 }), 0, "set mtime only");
  let st = fs.statObj("/f");
  assertEqual(`${st.mtime}.${st.mtimeNsec}`, "1000.123456789", "mtime with ns");
  assertEqual(`${st.atime}.${st.atimeNsec}`, `${created.mtime}.${created.mtimeNsec}`, "an omitted atime keeps its value");
  assertEqual(fs.utimens("/f", { sec: 5, nsec: 6 }, null), 0, "set atime only");
  st = fs.statObj("/f");
  assertEqual(`${st.atime}.${st.atimeNsec}/${st.mtime}.${st.mtimeNsec}`, "5.6/1000.123456789", "atime set, mtime kept");
  const back = MemFS.deserialize(fs.serialize()).statObj("/f");
  assertEqual(`${back.atime}.${back.atimeNsec}/${back.mtime}.${back.mtimeNsec}`, "5.6/1000.123456789", "times survive serialize/deserialize");
  fs.resolve("/f").mtime = 77; // a whole-second writer (the RISC-V host's utimensat)
  assertEqual(fs.statObj("/f").mtimeNsec, 0, "assigning mtime clears the ns part");
  fs.symlink("/l", "f");
  assertEqual(fs.utimens("/l", null, { sec: 42, nsec: 1 }, false), 0, "lutimes");
  assertEqual(fs.statObj("/l", false).mtime, 42, "the link's own mtime changed");
  assertEqual(fs.statObj("/l").mtime, 77, "the target's did not");
  assertEqual(fs.utimens("/missing", null, 1), -2, "ENOENT");
});

// ============================================================
// truncate / ftruncate
// ============================================================

test("truncate shrinks and grows", () => {
  const fs = new MemFS();
  fs.createFile("/f.txt", "hello world");
  assertEqual(fs.truncate("/f.txt", 5), 0, "shrink ok");
  const node = fs.resolve("/f.txt");
  assertEqual(node.size, 5, "size shrunk");
  assertEqual(new TextDecoder().decode(node.data), "hello", "data cut");
  assertEqual(fs.truncate("/f.txt", 8), 0, "grow ok");
  assertEqual(node.size, 8, "size grown");
  assertEqual(node.data[7], 0, "zero-filled");
  assertEqual(fs.truncate("/missing", 1), -2, "ENOENT");
});

test("ftruncate works on open fds", () => {
  const fs = new MemFS();
  fs.createFile("/f.txt", "hello world");
  const fd = fs.open("/f.txt", 2, 0);
  assertEqual(fs.ftruncate(fd, 5), 0, "ftruncate ok");
  assertEqual(fs.resolve("/f.txt").size, 5, "size shrunk");
  fs.close(fd);
  assertEqual(fs.ftruncate(999, 1), -9, "EBADF");
});

// ============================================================
// loadTarGz: corrupt input rejects, never an unhandled rejection
// ============================================================

{
  current = "loadTarGz on corrupt gzip rejects (no unhandled rejection)";
  const before = failed;
  const unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  try {
    const fs = new MemFS();
    let threw = null;
    try {
      await fs.loadTarGz(new Uint8Array([0x1f, 0x8b, 8, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9]));
    } catch (e) {
      threw = e;
    }
    assert(threw !== null, "corrupt archive rejects the loadTarGz call");
    // A valid archive still loads afterwards.
    const tar = new Uint8Array(1024 + 512 * 2);
    tar.set(text("ok.txt"), 0);
    tar.set(text("0000644\0"), 100);
    tar.set(text("00000000003\0"), 124);
    tar[156] = 0x30; // regular file
    tar.set(text("hi\n"), 512);
    const gz = new Uint8Array(await new Response(new Blob([tar]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
    await fs.loadTarGz(gz);
    assertEqual(fs.resolve("/ok.txt")?.size, 3, "valid archive loads after a corrupt one");
    await new Promise((r) => setTimeout(r, 20)); // let any stray rejection surface
    assertEqual(unhandled.length, 0, "unhandled rejections");
  } catch (e) {
    failed++;
    console.error(`  FAIL: ${current} - threw ${e.message}`);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  if (failed === before) {
    passed++;
    console.log(`  PASS: ${current}`);
  }
}

// ============================================================
// Corrupt tar headers (found by test/fuzz/fuzz-smoke.mjs, WS-2f)
// ============================================================

test("loadTar rejects a negative size field instead of looping forever", () => {
  const h = new Uint8Array(1536);
  h.set(text("f.txt"), 0);
  h.set(text("-1000\0"), 124); // walks the parse offset backwards
  h[156] = 0x30;
  let err = null;
  try { new MemFS().loadTar(h); } catch (e) { err = e; }
  assertEqual(err instanceof Error && /bad size/.test(err.message), true, "throws a corrupt-tar error");
});

// ============================================================
// Linux path-walk semantics (WS-5; pinned by test_memfs_diff.mjs on Linux)
// ============================================================

test("path walk: '..' after a file, trailing slash, ENOTDIR, ELOOP", () => {
  const fs = new MemFS();
  fs.createDir("/d");
  fs.createFile("/d/f", "x");
  fs.createSymlink("/loop", "loop");
  fs.createSymlink("/d/up", "..");
  assertEqual(fs.access("/d/f/.."), -20, "x/.. needs x to be a directory (ENOTDIR)");
  assertEqual(fs.access("/d/missing/.."), -2, "x/.. needs x to exist (ENOENT)");
  assertEqual(fs.access("/d/f/"), -20, "a trailing slash on a file is ENOTDIR");
  assertEqual(fs.access("/d/f/x"), -20, "a file as a directory on the way is ENOTDIR");
  assertEqual(fs.access("/loop"), -40, "a symlink loop is ELOOP");
  assertEqual(fs.realpath("/d/up/d/f"), "/d/f", "'..' as a symlink target resolves physically");
});

test("create/remove ops judge the final entry itself", () => {
  const fs = new MemFS();
  fs.createFile("/f", "x");
  fs.createSymlink("/dangling", "/nowhere/x");
  assertEqual(fs.mkdir("/f/", 0o755), -17, "mkdir over an existing file (trailing slash) is EEXIST");
  assertEqual(fs.symlink("/g/", "t"), -2, "symlink to a missing name with a trailing slash is ENOENT");
  assertEqual(fs.open("/dangling/", 0x41, 0o644), -21, "O_CREAT with a trailing slash is EISDIR");
  assertEqual(fs.unlink("/f/", 0), -20, "unlink('file/') is ENOTDIR");
  assertEqual(fs.rename("/f", "/f2/"), -20, "renaming a file to 'name/' is ENOTDIR");
  fs.createDir("/p");
  fs.createFile("/p/c", "y");
  assertEqual(fs.rename("/p/c", "/p"), -39, "a target that is the source's ancestor is ENOTEMPTY");
});

test("access modes, O_APPEND, hardlink realpath", () => {
  const fs = new MemFS();
  fs.createFile("/f", "hello");
  const ro = fs.open("/f", 0, 0);
  assertEqual(fs.writeFrom(ro, text("x"), 0), -9, "write on an O_RDONLY fd is EBADF");
  const wo = fs.open("/f", 1, 0);
  assertEqual(fs.readInto(wo, new Uint8Array(4), 0, 4, 0), -9, "read on an O_WRONLY fd is EBADF");
  const ap = fs.open("/f", 1 | 0x400, 0);
  fs.writeFrom(ap, text("!"), 0);
  assertEqual(fs.statObj("/f").size, 6, "an O_APPEND write lands at EOF whatever the position");
  assertEqual(fs.link("/f", "/alias"), 0, "link");
  assertEqual(fs.realpath("/alias"), "/alias", "realpath names the path walked, not the first link");
});

// ============================================================
// Summary
// ============================================================

console.log(`\n=== Results: ${passed} passed, ${failed} failed ===`);
if (failed > 0) process.exit(1);
