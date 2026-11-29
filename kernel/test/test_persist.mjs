#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// KernelVfs.persist(): a VFS subtree kept in OPFS (kernel/persist/opfs.mjs),
// against an in-memory FileSystemDirectoryHandle stand-in with OPFS's
// commit-on-close writes. The real OPFS runs in the browser e2e.

import { Kernel } from "../index.mjs";
import { encodeImage, decodeImage } from "../persist/opfs.mjs";

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  PASS: ${name}`); }
  catch (e) { failed++; console.log(`  FAIL: ${name} - ${e.stack ?? e.message}`); }
}
const eq = (a, b, what) => { if (a !== b) throw new Error(`${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };
const ok = (c, what) => { if (!c) throw new Error(what); };

/** The FileSystemDirectoryHandle surface persist() uses, in memory. */
class FakeDir {
  constructor() { this.kind = "directory"; this.entries = new Map(); this.failWrites = false; }
  async getDirectoryHandle(name, { create = false } = {}) {
    let e = this.entries.get(name);
    if (!e) { if (!create) throw Object.assign(new Error(name), { name: "NotFoundError" }); e = new FakeDir(); this.entries.set(name, e); }
    if (!(e instanceof FakeDir)) throw Object.assign(new Error(name), { name: "TypeMismatchError" });
    return e;
  }
  async getFileHandle(name, { create = false } = {}) {
    let e = this.entries.get(name);
    if (!e) { if (!create) throw Object.assign(new Error(name), { name: "NotFoundError" }); e = new FakeFile(this); this.entries.set(name, e); }
    return e;
  }
}
class FakeFile {
  constructor(dir) { this.kind = "file"; this.dir = dir; this.bytes = new Uint8Array(0); }
  async getFile() { const b = this.bytes; return { size: b.length, arrayBuffer: async () => b.slice().buffer }; }
  async createWritable() {
    const parts = [];
    return {
      write: async (d) => { parts.push(new Uint8Array(d)); },
      // Like OPFS: the data is committed on close; a failed close leaves the old file.
      close: async () => {
        if (this.dir.failWrites) throw new Error("injected write failure");
        let n = 0; for (const p of parts) n += p.length;
        const out = new Uint8Array(n); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
        this.bytes = out;
      },
    };
  }
}
const storageDir = async (root, key) => {
  let d = root; for (const p of key.split("/").filter(Boolean)) d = await d.getDirectoryHandle(p); return d;
};
const text = (k, p) => { const n = k.vfs.rootMem.resolve(p); return n ? new TextDecoder().decode(n.data.subarray(0, n.size)) : null; };

await test("a persisted subtree survives into a new kernel", async () => {
  const root = new FakeDir();
  const k1 = new Kernel();
  const p1 = await k1.vfs.persist("/home/u", { root, debounceMs: 5 });
  eq(p1.loaded, false, "nothing saved yet");
  const m = k1.vfs.rootMem;
  m.createFile("/home/u/a.txt", "alpha", 0o644);
  m.createDir("/home/u/src/lib");
  m.createFile("/home/u/src/lib/x.js", "export const x = 1;\n", 0o600);
  m.createSymlink("/home/u/link", "src/lib/x.js");
  eq(m.link("/home/u/a.txt", "/home/u/hard.txt"), 0, "hardlink");
  m.createFile("/outside.txt", "not persisted", 0o644);
  await p1.flush();
  ok(p1.generation >= 1, "an image was written");

  const k2 = new Kernel();
  const p2 = await k2.vfs.persist("/home/u", { root, debounceMs: 5 });
  eq(p2.loaded, true, "loaded");
  eq(text(k2, "/home/u/a.txt"), "alpha", "a.txt");
  eq(text(k2, "/home/u/src/lib/x.js"), "export const x = 1;\n", "nested file");
  eq(k2.vfs.rootMem.resolve("/home/u/src/lib/x.js").mode & 0o777, 0o600, "mode kept");
  eq(k2.vfs.readlinkString("/home/u/link"), "src/lib/x.js", "symlink kept");
  const a = k2.vfs.rootMem.resolve("/home/u/a.txt"), h = k2.vfs.rootMem.resolve("/home/u/hard.txt");
  ok(a === h && a.nlink === 2, "hardlink kept (one node, nlink 2)");
  eq(k2.vfs.rootMem.resolve("/outside.txt"), null, "outside the subtree isn't persisted");
  await p1.close(); await p2.close();
});

await test("changes flush on their own after the debounce", async () => {
  const root = new FakeDir();
  const k = new Kernel();
  const p = await k.vfs.persist("/data", { root, debounceMs: 5 });
  await p.flush();
  const g0 = p.generation;
  k.vfs.rootMem.createFile("/data/later.txt", "written later", 0o644);
  await new Promise((r) => setTimeout(r, 60));
  ok(p.generation > g0, `generation advanced (${g0} → ${p.generation})`);
  const k2 = new Kernel();
  await k2.vfs.persist("/data", { root });
  eq(text(k2, "/data/later.txt"), "written later", "the debounced write landed");
  await p.close();
});

await test("writes through kernel fds (what nodert and wasm use) are persisted", async () => {
  const root = new FakeDir();
  const k = new Kernel();
  const p = await k.vfs.persist("/work", { root, debounceMs: 5 });
  const fd = k.vfs.open("/work/out.bin", 0x1 | 0x40 | 0x200, 0o644);
  k.vfs.write(fd, new Uint8Array([1, 2, 3, 4]), 0);
  k.vfs.close(fd);
  k.vfs.rename("/work/out.bin", "/work/renamed.bin");
  await p.flush();
  const k2 = new Kernel();
  await k2.vfs.persist("/work", { root });
  const n = k2.vfs.rootMem.resolve("/work/renamed.bin");
  ok(n && n.size === 4 && n.data[3] === 4, "renamed file with its bytes");
  eq(k2.vfs.rootMem.resolve("/work/out.bin"), null, "old name gone");
  await p.close();
});

await test("a torn or corrupt newest image falls back to the previous one", async () => {
  const root = new FakeDir();
  const k = new Kernel();
  const p = await k.vfs.persist("/d", { root, debounceMs: 1000 });
  k.vfs.rootMem.createFile("/d/v.txt", "v1", 0o644);
  await p.flush();
  k.vfs.rootMem.createFile("/d/v.txt", "v2", 0o644);
  await p.flush();
  const dir = await storageDir(root, "nano/d");
  // Corrupt whichever slot holds the newest generation.
  const slots = ["a.img", "b.img"].map((s) => [s, decodeImage(dir.entries.get(s)?.bytes)]);
  const [newest] = slots.filter(([, img]) => img).sort((x, y) => y[1].generation - x[1].generation)[0];
  dir.entries.get(newest).bytes[40] ^= 0xff;
  const k2 = new Kernel();
  const p2 = await k2.vfs.persist("/d", { root });
  eq(p2.loaded, true, "loaded the older slot");
  eq(text(k2, "/d/v.txt"), "v1", "the previous image");
  await p.close();
});

await test("a failed write keeps the last good image; the next flush retries", async () => {
  const root = new FakeDir();
  const k = new Kernel();
  const p = await k.vfs.persist("/f", { root, debounceMs: 1000 });
  k.vfs.rootMem.createFile("/f/x", "good", 0o644);
  await p.flush();
  const dir = await storageDir(root, "nano/f");
  dir.failWrites = true;
  k.vfs.rootMem.createFile("/f/x", "lost?", 0o644);
  let threw = false;
  try { await p.flush(); } catch { threw = true; }
  ok(threw, "flush reports the failure");
  const k2 = new Kernel();
  await k2.vfs.persist("/f", { root });
  eq(text(k2, "/f/x"), "good", "the last good image");
  dir.failWrites = false;
  await p.flush(); // no new change: the failed one is still pending
  const k3 = new Kernel();
  await k3.vfs.persist("/f", { root });
  eq(text(k3, "/f/x"), "lost?", "the retry wrote the change that failed");
  await p.close();
});

await test("image format: round trip, and a bad CRC or length is refused", async () => {
  const k = new Kernel();
  k.vfs.rootMem.createFile("/img/a", "x".repeat(1000), 0o644);
  const entries = k.vfs.rootMem.serializeSubtree("/img");
  const bytes = encodeImage(entries, 7);
  const back = decodeImage(bytes);
  eq(back.generation, 7, "generation");
  eq(back.entries.length, entries.length, "entries");
  const bad = bytes.slice(); bad[bad.length - 1] ^= 1;
  eq(decodeImage(bad), null, "CRC mismatch");
  eq(decodeImage(bytes.subarray(0, bytes.length - 1)), null, "truncated");
  eq(decodeImage(new Uint8Array(10)), null, "too short");
});

await test("a snapshot-style root swap marks the subtree dirty", async () => {
  const root = new FakeDir();
  const k = new Kernel();
  const p = await k.vfs.persist("/s", { root, debounceMs: 1000 });
  await p.flush();
  const g = p.generation;
  const { MemFS } = await import("../index.mjs");
  const fresh = new MemFS();
  fresh.createFile("/s/restored.txt", "from the restored tree", 0o644);
  k.vfs.replaceRootMem(fresh);
  await p.flush();
  ok(p.generation > g, "flushed after the swap");
  const k2 = new Kernel();
  await k2.vfs.persist("/s", { root });
  eq(text(k2, "/s/restored.txt"), "from the restored tree", "the restored tree was saved");
  await p.close();
});

await test("a failed background write is reported and retried", async () => {
  const root = new FakeDir();
  const k = new Kernel();
  const errors = [];
  const p = await k.vfs.persist("/r", { root, debounceMs: 5, onError: (e) => errors.push(e.message) });
  await p.flush();
  (await storageDir(root, "nano/r")).failWrites = true;
  k.vfs.rootMem.createFile("/r/y", "eventually", 0o644);
  await new Promise((r) => setTimeout(r, 60));
  ok(errors.length >= 1 && /injected/.test(errors[0]), `onError heard it (${errors})`);
  (await storageDir(root, "nano/r")).failWrites = false;
  await new Promise((r) => setTimeout(r, 1300)); // the retry interval
  const k2 = new Kernel();
  await k2.vfs.persist("/r", { root });
  eq(text(k2, "/r/y"), "eventually", "the retry landed without a new change");
  await p.close();
});

await test("persist() without storage fails clearly", async () => {
  const k = new Kernel();
  let msg = "";
  try { await k.vfs.persist("/x"); } catch (e) { msg = `${e.name}: ${e.message}`; }
  ok(/ENOSYS.*no persistent storage/.test(msg), `got: ${msg}`);
});

console.log(`\n=== persist (OPFS subtree): ${passed} passed, ${failed} failed ===`);
process.exit(failed ? 1 : 0);
