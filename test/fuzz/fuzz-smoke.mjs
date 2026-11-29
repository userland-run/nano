#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// JS fuzz smoke (v1.0 WS-2f): seeded, dependency-free fuzzing of the host
// parsers that take untrusted bytes — the sync-bus frame decoder, the WASI
// shim's guest-pointer arguments, the tar and tar.gz loaders, and the MemFS
// snapshot deserializer. Each target runs in its own worker; a case that
// stops making progress for HANG_MS is a hang, an exception that isn't an
// Error (or escapes where it must not) is a crash. Every case is reproducible:
//
//   node test/fuzz/fuzz-smoke.mjs                       # all targets, default seed
//   node test/fuzz/fuzz-smoke.mjs --target tar --seed 7 --case 123 --cases 1
//   FUZZ_SCALE=50 node test/fuzz/fuzz-smoke.mjs         # nightly: 50x the cases

import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { fileURLToPath } from "node:url";

const SCALE = Number(process.env.FUZZ_SCALE ?? 1);
const HANG_MS = 10_000;

/** mulberry32: a tiny seeded PRNG; case i of seed s is independent of others. */
function rng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const r = {
    next,
    int: (n) => Math.floor(next() * n),
    pick: (xs) => xs[Math.floor(next() * xs.length)],
    bytes: (n) => { const b = new Uint8Array(n); for (let i = 0; i < n; i++) b[i] = (next() * 256) | 0; return b; },
    // Values that find bugs: boundaries, sign flips, huge lengths.
    u32: () => r.pick([0, 1, 2, 7, 8, 255, 4095, 4096, 65535, 65536, 0x7fffffff, 0x80000000, 0xfffffff8, 0xffffffff, (next() * 2 ** 32) >>> 0]),
  };
  return r;
}
const caseSeed = (seed, i) => (Math.imul(seed ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(i + 1, 0xc2b2ae35)) >>> 0;

// ---------- targets: each is async (r) => void; must throw only Errors ----------

/** A small valid ustar archive (dir, file, symlink, GNU long name). */
function makeTar() {
  const enc = new TextEncoder();
  const blocks = [];
  const header = (name, type, size, link = "") => {
    const h = new Uint8Array(512);
    h.set(enc.encode(name).subarray(0, 100), 0);
    h.set(enc.encode("0000644\0"), 100);
    h.set(enc.encode(size.toString(8).padStart(11, "0") + "\0"), 124);
    h.set(enc.encode("00000000000\0"), 136);
    h[156] = type.charCodeAt(0);
    h.set(enc.encode(link), 157);
    h.set(enc.encode("ustar\0" + "00"), 257);
    h.fill(32, 148, 156);
    let sum = 0;
    for (const b of h) sum += b;
    h.set(enc.encode(sum.toString(8).padStart(6, "0") + "\0 "), 148);
    return h;
  };
  const data = (bytes) => { const n = Math.ceil(bytes.length / 512) * 512; const d = new Uint8Array(n); d.set(bytes); return d; };
  const body = enc.encode("hello tar\n");
  const longName = "d/" + "x".repeat(150);
  blocks.push(header("d/", "5", 0));
  blocks.push(header("d/f.txt", "0", body.length), data(body));
  blocks.push(header("d/l", "2", 0, "f.txt"));
  blocks.push(header("././@LongLink", "L", longName.length + 1), data(enc.encode(longName + "\0")));
  blocks.push(header("ignored", "0", body.length), data(body));
  blocks.push(new Uint8Array(1024));
  const out = new Uint8Array(blocks.reduce((a, b) => a + b.length, 0));
  let o = 0;
  for (const b of blocks) { out.set(b, o); o += b.length; }
  return out;
}

function mutateTar(r, tar) {
  const t = tar.slice();
  const enc = new TextEncoder();
  const nMut = 1 + r.int(4);
  for (let k = 0; k < nMut; k++) {
    const hdr = 512 * r.int(t.length / 512);
    switch (r.int(5)) {
      case 0: t[r.int(t.length)] = r.int(256); break;
      case 1: { // the size field: garbage, negative, huge, non-octal
        const v = r.pick(["-1000", "-1", "77777777777", "zz", "", " 12 ", "1e9", "0x20", "99999999999", String(-512 * (1 + r.int(4)))]);
        t.fill(0, hdr + 124, hdr + 136); t.set(enc.encode(v).subarray(0, 12), hdr + 124); break;
      }
      case 2: t[hdr + 156] = r.pick([..."0125LKxgS7\0"].map((c) => c.charCodeAt(0))); break;
      case 3: t.set(enc.encode(r.pick(["../../etc/x", "/abs", "a/../../b", "", "\0", ".", "./", "x/"])), hdr); break;
      case 4: return t.subarray(0, r.int(t.length)); // truncate
    }
  }
  return t;
}

const TARGETS = {
  async tar(r, ctx) {
    const { MemFS } = await ctx.memfs;
    const fs = new MemFS();
    fs.loadTar(mutateTar(r, ctx.tar ??= makeTar()));
    return "loaded";
  },

  async targz(r, ctx) {
    const { MemFS } = await ctx.memfs;
    ctx.gz ??= await gzip(ctx.tar ??= makeTar());
    const g = ctx.gz.slice();
    const mode = r.int(4);
    if (mode === 0) for (let k = 0; k < 1 + r.int(8); k++) g[r.int(g.length)] = r.int(256);
    // mode 3: a VALID gzip around a mutated tar — the tar parser behind gunzip.
    const input = mode === 1 ? g.subarray(0, r.int(g.length)) : mode === 2 ? r.bytes(r.int(600))
      : mode === 3 ? await gzip(mutateTar(r, ctx.tar)) : g;
    await new MemFS().loadTarGz(input);
    return "loaded";
  },

  async bus(r, ctx) {
    const { SabChannel, SYNC_HEADER, ST } = await ctx.sab;
    if (!ctx.channel) {
      // A hub that answers like the real one: values, big blobs (chunked
      // responses), errors.
      const hub = {
        async dispatch(_proc, op) {
          if (op % 3 === 0) throw Object.assign(new Error("nope"), { errno: 2 });
          if (op % 3 === 1) return { data: new Uint8Array(op * 97 % 20000).buffer };
          return { ok: true };
        },
      };
      ctx.sabBuf = new SharedArrayBuffer(SYNC_HEADER + 4096);
      ctx.channel = new SabChannel(hub, { pid: 1 }, ctx.sabBuf, () => true);
    }
    const i32 = new Int32Array(ctx.sabBuf, 0, SYNC_HEADER / 4);
    const u32 = new Uint32Array(ctx.sabBuf, 0, SYNC_HEADER / 4);
    const u16 = new Uint16Array(ctx.sabBuf, 0, SYNC_HEADER / 2);
    const win = new Uint8Array(ctx.sabBuf, SYNC_HEADER);
    const W = win.length;
    const align8 = (n) => (n + 7) & ~7;
    // Wait until the channel leaves `from` (an answer or a chunk ack).
    const settle = async () => {
      for (let spins = 0; ; spins++) {
        await new Promise((res) => setImmediate(res));
        const st = Atomics.load(i32, 0);
        if (st !== ST.REQUEST && st !== ST.REQUEST_CHUNK) return st;
        if (spins > 20000) throw new Error(`bus: no answer to a frame (status ${st})`);
      }
    };
    const send = (status) => { Atomics.store(i32, 0, status); Atomics.notify(i32, 0); };
    const seq = r.u32();
    Atomics.store(i32, 0, ST.IDLE);
    u16[2] = r.int(70); u16[3] = r.int(4); u32[2] = seq;
    const mode = r.int(3);
    let st;
    if (mode === 0) {
      // Garbage header fields + window: must be answered (an error frame).
      u32[3] = r.pick([r.u32(), r.int(5000)]); u32[4] = r.pick([0, r.u32(), W * r.int(3)]);
      u32[5] = r.pick([r.u32(), r.int(200)]); u32[6] = r.pick([0, r.u32(), r.int(4096)]);
      win.set(r.bytes(r.int(W)));
      send(r.pick([ST.REQUEST, ST.REQUEST_CHUNK]));
      st = await settle();
    } else {
      // A well-formed request (JSON, maybe a blob), maybe larger than the
      // window (chunked), with a chance of one corrupted chunk.
      const json = new TextEncoder().encode(JSON.stringify({ path: "/x", n: r.u32(), s: "y".repeat(r.int(mode === 2 ? 9000 : 100)) }));
      const blobLen = r.int(64);
      const payload = new Uint8Array(align8(json.length) + blobLen);
      payload.set(json); payload.set(r.bytes(blobLen), align8(json.length));
      if (mode === 1 && payload.length <= W && r.int(2)) { payload.fill(0, 0, r.int(json.length)); } // bad JSON, sound lengths
      const corruptAt = r.int(4) === 0 ? r.int(Math.ceil(payload.length / W)) : -1;
      for (let off = 0; off < payload.length || off === 0; off += W) {
        const last = off + W >= payload.length;
        u32[3] = payload.length; u32[4] = off; u32[5] = json.length; u32[6] = blobLen; u32[2] = seq;
        if (off / W === corruptAt) u32[r.pick([2, 3, 4, 5])] ^= 1 << r.int(16);
        win.set(payload.subarray(off, off + W));
        send(last ? ST.REQUEST : ST.REQUEST_CHUNK);
        st = await settle();
        if (last || st !== ST.IDLE) break;
      }
    }
    // Drive a chunked response to completion, as the client would.
    while (st === ST.RESPONSE_CHUNK) { send(ST.REQUEST); st = await settle(); }
    const label = ["idle", "", "response", "", "error"][st] ?? `status${st}`;
    if (label.startsWith("status")) throw new Error(`bus: unexpected final status ${st}`);
    return `${["garbage", "frame", "chunked"][mode]}:${label}`;
  },

  async wasi(r, ctx) {
    const { createWasiShim, WasiExit } = await ctx.wasiMod;
    if (!ctx.shim) {
      ctx.mem = new WebAssembly.Memory({ initial: 1 });
      const fail = () => { throw Object.assign(new Error("ENOENT"), { errno: 2, code: "ENOENT" }); };
      const sync = (op, a) => {
        if (op === "fs.stat" || op === "fs.lstat") return a.path === "/" ? { isDir: true, size: 0, mode: 0o40755 } : fail();
        if (op === "fs.readdir") return { entries: [{ name: "a", isDir: false }] };
        return fail();
      };
      ctx.shim = createWasiShim({ argv: ["fuzz", "x"], env: { A: "1" }, preopens: [{ guestPath: "/", hostPath: "/", readonly: false }], sync, getMemory: () => ctx.mem, onExit() {} }).shim;
      // poll_oneoff is excluded from random calls: random memory forms clock
      // subscriptions whose (legitimate) sleep looks like a hang. Its bounds
      // handling gets a deterministic check below.
      ctx.names = Object.keys(ctx.shim).filter((n) => n !== "proc_exit" && n !== "poll_oneoff");
      new Uint8Array(ctx.mem.buffer).fill(0);
      for (const [inP, outP, n] of [[0, 1024, 0xffffffff], [65530, 0, 4], [0, 65530, 2], [-8, -8, -1]]) {
        const t0 = Date.now(), ret = ctx.shim.poll_oneoff(inP, outP, n, 4096);
        if (typeof ret !== "number" || Date.now() - t0 > 1000) throw new Error(`wasi poll_oneoff(${inP}, ${outP}, ${n}) → ${ret} after ${Date.now() - t0} ms`);
      }
      ctx.WasiExit = WasiExit;
    }
    // i64 parameters per wasi_snapshot_preview1 (they arrive as BigInt).
    const I64 = { clock_time_get: [1], fd_advise: [1, 2], fd_allocate: [1, 2], fd_fdstat_set_rights: [1, 2], fd_filestat_set_size: [1],
      fd_filestat_set_times: [1, 2], fd_pread: [3], fd_pwrite: [3], fd_readdir: [3], fd_seek: [1], path_filestat_set_times: [4, 5], path_open: [5, 6] };
    const name = r.pick(ctx.names);
    const memEnd = ctx.mem.buffer.byteLength;
    const args = [];
    for (let k = 0; k < 9; k++) {
      if (I64[name]?.includes(k)) { args.push(r.pick([0n, 1n, -1n, 2n ** 63n - 1n, -(2n ** 63n), BigInt(r.u32())])); continue; }
      const v = r.pick([r.int(8), r.int(16), memEnd - r.int(16), memEnd + r.int(16), r.u32(), r.int(memEnd), 3]);
      args.push(v | 0); // wasm i32 params arrive signed
    }
    if (r.int(4) === 0) new Uint8Array(ctx.mem.buffer).set(r.bytes(256), r.int(memEnd - 256));
    if (process.env.FUZZ_VERBOSE) console.error(`wasi ${name}(${args.join(", ")})`);
    let ret;
    try { ret = ctx.shim[name](...args); } catch (e) {
      if (e instanceof ctx.WasiExit) return;
      throw new Error(`wasi ${name}(${args.join(", ")}) threw ${e?.name}: ${e?.message}`);
    }
    if (typeof ret !== "number" || !Number.isInteger(ret) || ret < 0 || ret > 76) {
      throw new Error(`wasi ${name}(${args.join(", ")}) returned ${String(ret)} (not an errno)`);
    }
    return ret === 0 ? "ok" : "errno";
  },

  async snapshot(r, ctx) {
    const { MemFS } = await ctx.memfs;
    if (!ctx.snap) {
      const fs = new MemFS();
      fs.createDir("/a"); fs.createDir("/a/b"); fs.createFile("/a/f", "data");
      fs.createSymlink("/a/l", "f"); fs.link?.("/a/f", "/a/b/h");
      ctx.snap = fs.serialize();
    }
    const snap = ctx.snap.map((e) => ({ ...e }));
    for (let k = 0; k < 1 + r.int(3); k++) {
      const e = snap[r.int(snap.length)];
      switch (r.int(6)) {
        case 0: e.parentId = r.pick([e.id, 0, -1, 999, snap[r.int(snap.length)].id]); break;
        case 1: e.mode = r.pick([0, 0o40755, 0o100644, 0o120777, -1, 2 ** 40]); break;
        case 2: e.name = r.pick(["", ".", "..", "a/b", "\0", "x".repeat(300)]); break;
        case 3: e.id = r.pick([snap[0].id, e.id + 1, -5, 1e12]); break;
        case 4: e.data = r.pick([undefined, [1, 2, 3], "str", null]); break;
        case 5: snap.splice(r.int(snap.length), 1); break;
      }
    }
    let fs;
    try { fs = MemFS.deserialize(snap); } catch (e) { if (e instanceof Error) return "rejected"; throw e; }
    // A restored tree must be walkable without hanging (no directory cycles).
    fs.serialize();
    for (const p of ["/a", "/a/b", "/a/f", "/a/l/x", "/a/b/../.."]) { try { fs.stat?.(p); } catch { /* errno is fine */ } }
    return "restored";
  },
};

async function gzip(bytes) {
  const cs = new CompressionStream("gzip");
  const w = cs.writable.getWriter();
  w.write(bytes); w.close();
  const out = []; const rd = cs.readable.getReader();
  for (;;) { const { done, value } = await rd.read(); if (done) break; out.push(value); }
  const all = new Uint8Array(out.reduce((a, b) => a + b.length, 0));
  let o = 0; for (const c of out) { all.set(c, o); o += c.length; }
  return all;
}

const DEFAULT_CASES = { tar: 3000, targz: 300, bus: 1500, wasi: 20000, snapshot: 3000 };

// ---------- worker: run one target ----------
if (!isMainThread) {
  const { target, seed, first, cases, progress } = workerData;
  const p = new Int32Array(progress);
  const root = new URL("../../", import.meta.url);
  const ctx = {
    memfs: import(new URL("kernel/vfs/memfs.mjs", root)),
    sab: import(new URL("kernel/bus/sab-channel.mjs", root)),
    wasiMod: import(new URL("runners/wasm/src/wasi-shim.mjs", root)),
  };
  let rejected = 0;
  const outcomes = {};
  for (let i = first; i < first + cases; i++) {
    Atomics.store(p, 0, i);
    try { const o = await TARGETS[target](rng(caseSeed(seed, i)), ctx); if (o) outcomes[o] = (outcomes[o] ?? 0) + 1; }
    catch (e) {
      // Errors are a parser's legitimate answer to garbage; non-Errors, and
      // targets that assert (bus/wasi/snapshot invariants), are findings.
      if (!(e instanceof Error) || /^(bus|wasi) /.test(e.message)) { parentPort.postMessage({ crash: { i, msg: String(e?.message ?? e) } }); process.exit(1); }
      rejected++;
    }
  }
  parentPort.postMessage({ done: true, rejected, outcomes });
} else {
  // ---------- main: one worker per target, watch for hangs ----------
  const argv = process.argv.slice(2);
  const opt = (k, d) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
  const only = opt("target");
  const seed = Number(opt("seed", 20261129)) >>> 0;
  const first = Number(opt("case", 0));
  let failures = 0;
  for (const target of Object.keys(TARGETS)) {
    if (only && target !== only) continue;
    const cases = Number(opt("cases", Math.round(DEFAULT_CASES[target] * SCALE)));
    const progress = new SharedArrayBuffer(4);
    const p = new Int32Array(progress);
    const t0 = Date.now();
    const w = new Worker(fileURLToPath(import.meta.url), { workerData: { target, seed, first, cases, progress } });
    const result = await new Promise((resolve) => {
      let last = -1, lastChange = Date.now();
      const watch = setInterval(() => {
        const cur = Atomics.load(p, 0);
        if (cur !== last) { last = cur; lastChange = Date.now(); }
        else if (Date.now() - lastChange > HANG_MS) { clearInterval(watch); w.terminate(); resolve({ hang: cur }); }
      }, 250);
      w.on("message", (m) => { if (m.done || m.crash) { clearInterval(watch); resolve(m); } });
      w.on("error", (e) => { clearInterval(watch); resolve({ crash: { i: Atomics.load(p, 0), msg: `uncaught ${e?.name}: ${e?.message}` } }); });
      w.on("exit", (code) => { clearInterval(watch); resolve({ crash: { i: Atomics.load(p, 0), msg: `worker exited ${code}` } }); });
    });
    const repro = (i) => `node test/fuzz/fuzz-smoke.mjs --target ${target} --seed ${seed} --case ${i} --cases 1`;
    if (result.hang !== undefined) { failures++; console.error(`  FAIL: ${target}: case ${result.hang} hung > ${HANG_MS / 1000}s — ${repro(result.hang)}`); }
    else if (result.crash) { failures++; console.error(`  FAIL: ${target}: case ${result.crash.i}: ${result.crash.msg} — ${repro(result.crash.i)}`); }
    else {
      const o = Object.entries(result.outcomes).map(([k, v]) => `${k} ${v}`).join(", ");
      console.log(`  PASS: ${target}: ${cases} cases in ${Date.now() - t0} ms (${o}${result.rejected ? `, rejected ${result.rejected}` : ""})`);
    }
    await w.terminate();
  }
  console.log(`\n=== fuzz smoke (seed ${seed}, scale ${SCALE}): ${failures ? `${failures} target(s) FAILED` : "all targets clean"} ===`);
  process.exit(failures ? 1 : 0);
}
