#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

/**
 * K5 tests for the sync SAB plane + the S2 microbenchmark. A worker_threads
 * Worker plays the nodert process (Atomics.wait is illegal on the main
 * thread); the Kernel runs here and must keep servicing WITHOUT blocking.
 *
 * S2 targets (spec-plan): round-trip p50 < 50µs · 1 MB chunked read < 2 ms.
 * The CI assertion is deliberately looser (p50 < 1 ms, 1 MB < 50 ms) to
 * avoid flaking on loaded machines; measured numbers are printed.
 *
 * Usage: node test/kernel/test_sab.mjs
 */
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import { Kernel } from "../index.mjs";
import { normalizeCaps } from "../caps/caps.mjs";

let passed = 0;
let failed = 0;

function check(cond, msg) {
  if (cond) {
    passed++;
    console.log(`  PASS: ${msg}`);
  } else {
    failed++;
    console.error(`  FAIL: ${msg}`);
  }
}

const kernelUrl = new URL("../", import.meta.url).href;

// The worker script: hello over the async plane, then a scripted series of
// sync calls whose results are posted back for assertion.
const workerSource = `
import { parentPort, workerData } from "node:worker_threads";
import { BusClient } from "${kernelUrl}bus/client.mjs";
import { SyncCaller } from "${kernelUrl}bus/sab-channel.mjs";

const { pid, token, port, sab } = workerData;
const client = new BusClient({ pid, token, asyncPort: port });
await client.hello();
const sync = new SyncCaller(sab);
const out = {};

// 1. basic round-trip
const { fd } = sync.callSync("fs.open", { path: "/sync.txt", flags: 0x41, mode: 0o644 });
out.wrote = sync.callSync("fs.write", { fd, data: new TextEncoder().encode("sync plane"), pos: 0 }).bytes;
const r = sync.callSync("fs.read", { fd, len: 64, pos: 0 });
out.readBack = new TextDecoder().decode(new Uint8Array(r.data));
sync.callSync("fs.close", { fd });

// 2. errors + capability denial
try { sync.callSync("fs.stat", { path: "/nope" }); out.enoent = "no-throw"; }
catch (e) { out.enoent = e.name + ":" + e.errno; }
try { sync.callSync("fs.open", { path: "/etc/secret", flags: 0x41 }); out.denied = "no-throw"; }
catch (e) { out.denied = e.name + ":" + (e.capability ?? "?"); }

// 3. large payloads through the 256 KiB window (chunked both directions)
const big = new Uint8Array(1024 * 1024);
for (let i = 0; i < big.length; i++) big[i] = i & 0xff;
const { fd: bfd } = sync.callSync("fs.open", { path: "/big.bin", flags: 0x41 });
out.bigWrote = sync.callSync("fs.write", { fd: bfd, data: big, pos: 0 }).bytes;
const br = sync.callSync("fs.read", { fd: bfd, len: big.length, pos: 0 });
const got = new Uint8Array(br.data);
out.bigOk = got.length === big.length && got.every((b, i) => b === (i & 0xff));
sync.callSync("fs.close", { fd: bfd });

// 4. S2 bench: small-call latency + 1MB chunked read
const N = 2000;
sync.callSync("fs.stat", { path: "/sync.txt" }); // warm
const lat = [];
for (let i = 0; i < N; i++) {
  const t0 = performance.now();
  sync.callSync("fs.stat", { path: "/sync.txt" });
  lat.push(performance.now() - t0);
}
lat.sort((a, b) => a - b);
out.p50us = Math.round(lat[Math.floor(N * 0.5)] * 1000);
out.p99us = Math.round(lat[Math.floor(N * 0.99)] * 1000);
const { fd: mfd } = sync.callSync("fs.open", { path: "/big.bin", flags: 0 });
const t0 = performance.now();
for (let i = 0; i < 10; i++) sync.callSync("fs.read", { fd: mfd, len: big.length, pos: 0 });
out.mbReadMs = (performance.now() - t0) / 10;
sync.callSync("fs.close", { fd: mfd });

parentPort.postMessage(out);
`;

const kernel = new Kernel();
const proc = kernel.registerProcess({
  kind: "node",
  argv: ["node", "sab-test"],
  caps: normalizeCaps({
    fs: { mode: "readwrite", scopes: ["/sync.txt", "/big.bin", "/nope"] },
  }),
});
const chan = kernel.allocChannel(proc.pid);

const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(workerSource)}`), {
  workerData: chan,
  transferList: [chan.port],
});

const out = await new Promise((resolve, reject) => {
  worker.once("message", resolve);
  worker.once("error", reject);
  setTimeout(() => reject(new Error("worker timeout")), 60_000).unref();
});
await worker.terminate();
kernel.releaseChannel(proc.pid);

check(out.wrote === 10, "sync write count");
check(out.readBack === "sync plane", "sync read round-trip");
check(out.enoent === "ENOENT:2", `ENOENT crosses the sync plane (${out.enoent})`);
check(out.denied === "ERR_CAP_DENIED:fs.scopes", `cap denial crosses the sync plane (${out.denied})`);
check(out.bigWrote === 1024 * 1024, "1 MB chunked request write");
check(out.bigOk === true, "1 MB chunked response read byte-exact");
console.log(`  S2 bench: p50=${out.p50us}µs p99=${out.p99us}µs 1MB-read=${out.mbReadMs.toFixed(2)}ms (targets: 50µs / 2ms)`);
check(out.p50us < 1000, `S2 CI bound: p50 ${out.p50us}µs < 1000µs`);
check(out.mbReadMs < 50, `S2 CI bound: 1MB read ${out.mbReadMs.toFixed(2)}ms < 50ms`);

// ============================================================
// Hardening: malformed frames, response seq, long-blocking calls
// ============================================================

const { SabChannel, SYNC_HEADER, ST } = await import("../bus/sab-channel.mjs");
const HDR = { op: 2, seq: 2, payloadLen: 3, chunkOff: 4, jsonLen: 5, blobLen: 6 }; // u16 op / u32 slots
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const unhandled = [];
process.on("unhandledRejection", (e) => unhandled.push(e));

/** Run `source` (an ES module body) in a worker; resolve its first message. */
function runWorker(source, workerData, timeoutMs = 20_000) {
  const w = new Worker(new URL(`data:text/javascript,${encodeURIComponent(source)}`), { workerData });
  return new Promise((resolve, reject) => {
    w.once("message", (m) => { w.terminate(); resolve(m); });
    w.once("error", (e) => { w.terminate(); reject(e); });
    setTimeout(() => { w.terminate(); reject(new Error("worker timeout")); }, timeoutMs).unref();
  });
}

/** Main-thread view of a channel SAB, for writing raw (possibly hostile) frames. */
function rawViews(sab) {
  return {
    i32: new Int32Array(sab, 0, SYNC_HEADER / 4),
    u16: new Uint16Array(sab, 0, SYNC_HEADER / 2),
    u32: new Uint32Array(sab, 0, SYNC_HEADER / 4),
    win: new Uint8Array(sab, SYNC_HEADER),
  };
}

/** Await (without blocking) until status satisfies `pred`; null on timeout. */
async function waitStatus(i32, pred, timeoutMs = 1000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const cur = Atomics.load(i32, 0);
    if (pred(cur)) return cur;
    const left = end - Date.now();
    if (left <= 0) return null;
    const w = Atomics.waitAsync(i32, 0, cur, left);
    // waitAsync's timeout doesn't keep Node's event loop alive; a timer does.
    let t;
    if (w.async) await Promise.race([w.value, new Promise((r) => { t = setTimeout(r, left); })]);
    clearTimeout(t);
  }
}

/** Write one raw request frame the way a (possibly hostile) client could. */
function rawRequest(v, { status = ST.REQUEST, seq = 1, payloadLen, chunkOff = 0, jsonLen, blobLen = 0, json }) {
  if (json !== undefined) {
    const b = new TextEncoder().encode(JSON.stringify(json));
    v.win.set(b, 0);
    jsonLen ??= b.length;
    payloadLen ??= (b.length + 7) & ~7;
  }
  v.u16[HDR.op] = 0x0601;
  v.u32[HDR.seq] = seq;
  v.u32[HDR.payloadLen] = payloadLen;
  v.u32[HDR.chunkOff] = chunkOff;
  v.u32[HDR.jsonLen] = jsonLen ?? 0;
  v.u32[HDR.blobLen] = blobLen;
  Atomics.store(v.i32, 0, status);
  Atomics.notify(v.i32, 0);
}

function rawResponseJson(v) {
  return JSON.parse(new TextDecoder().decode(v.win.slice(0, v.u32[HDR.jsonLen])));
}

// ---- malformed frames (WS-1.14): reject, never throw out of the pump ----
{
  const sab = new SharedArrayBuffer(SYNC_HEADER + 4096);
  const v = rawViews(sab);
  const echoHub = { dispatch: async (_p, _op, obj) => ({ echo: obj }) };
  const ch = new SabChannel(echoHub, { pid: 99 }, sab);
  const hostile = [
    ["4 GiB payloadLen", { payloadLen: 0xfffffff0, jsonLen: 2 }],
    ["chunkOff beyond payloadLen", { payloadLen: 16, chunkOff: 100_000, jsonLen: 2 }],
    ["chunk without a first chunk", { status: ST.REQUEST_CHUNK, payloadLen: 64 * 1024, chunkOff: 8192, jsonLen: 2, blobLen: 64 * 1024 - 8 }],
    ["jsonLen/blobLen past payloadLen", { payloadLen: 8, jsonLen: 0xffffffff, blobLen: 0xffffffff }],
  ];
  for (const [name, frame] of hostile) {
    rawRequest(v, frame);
    const st = await waitStatus(v.i32, (s) => s === ST.ERROR || s === ST.RESPONSE, 1000);
    check(st === ST.ERROR, `malformed frame (${name}) answered with an ERROR frame (status ${st})`);
    if (st === ST.ERROR) check(rawResponseJson(v).errno === 22, `malformed frame (${name}) → EINVAL`);
    Atomics.store(v.i32, 0, ST.IDLE);
  }
  rawRequest(v, { seq: 41, json: { ping: 1 } });
  const st = await waitStatus(v.i32, (s) => s === ST.RESPONSE || s === ST.ERROR, 1000);
  check(st === ST.RESPONSE && rawResponseJson(v).echo?.ping === 1, "pump keeps serving valid frames after malformed ones");
  check(v.u32[HDR.seq] === 41, `response echoes the request seq (${v.u32[HDR.seq]})`);
  ch.close();
}

// ---- a hub that throws a non-JSON-able result must not kill the pump ----
{
  const sab = new SharedArrayBuffer(SYNC_HEADER + 4096);
  const v = rawViews(sab);
  let n = 0;
  const hub = { dispatch: async () => (n++ === 0 ? { big: 1n } : { ok: true }) }; // BigInt: JSON.stringify throws
  const ch = new SabChannel(hub, { pid: 98 }, sab);
  rawRequest(v, { seq: 1, json: {} });
  const st1 = await waitStatus(v.i32, (s) => s === ST.RESPONSE || s === ST.ERROR, 1000);
  check(st1 === ST.ERROR, `unencodable result → ERROR frame (status ${st1})`);
  Atomics.store(v.i32, 0, ST.IDLE);
  rawRequest(v, { seq: 2, json: {} });
  const st2 = await waitStatus(v.i32, (s) => s === ST.RESPONSE || s === ST.ERROR, 1000);
  check(st2 === ST.RESPONSE && rawResponseJson(v).ok === true, "pump survives an unencodable result");
  ch.close();
}
await sleep(20);
check(unhandled.length === 0, `no unhandled rejections from the pump (${unhandled.map((e) => e?.message ?? e).join("; ")})`);

// ---- response seq is validated (WS-1.15) ----
const callerSrc = (body) => `
import { parentPort, workerData } from "node:worker_threads";
import { SyncCaller } from "${kernelUrl}bus/sab-channel.mjs";
const { sab, timeoutMs } = workerData;
const sync = new SyncCaller(sab, { timeoutMs });
const out = {};
${body}
parentPort.postMessage(out);
`;
const tryCall = `(op, args) => { try { return { ok: sync.callSync(op, args) }; } catch (e) { return { err: e.name + ":" + e.errno + ":" + e.message }; } }`;

{
  // A forged response (seq of no call in flight) must not be taken as the answer.
  const sab = new SharedArrayBuffer(SYNC_HEADER + 4096);
  const v = rawViews(sab);
  const done = runWorker(callerSrc(`const call = ${tryCall}; out.r = call("sys.clock", {});`), { sab, timeoutMs: 2000 });
  if (await waitStatus(v.i32, (s) => s === ST.REQUEST, 5000) === ST.REQUEST) {
    const bytes = new TextEncoder().encode(JSON.stringify({ forged: true }));
    v.win.set(bytes, 0);
    v.u32[HDR.seq] = v.u32[HDR.seq] + 1000; // not the caller's seq
    v.u32[HDR.payloadLen] = (bytes.length + 7) & ~7;
    v.u32[HDR.chunkOff] = 0;
    v.u32[HDR.jsonLen] = bytes.length;
    v.u32[HDR.blobLen] = 0;
    Atomics.store(v.i32, 0, ST.RESPONSE);
    Atomics.notify(v.i32, 0);
  }
  const out2 = await done;
  check(!out2.r.ok?.forged && /EIO|seq/.test(out2.r.err ?? ""), `forged-seq response rejected (${JSON.stringify(out2.r)})`);
}

{
  // A late answer to a timed-out call must not become the answer to the next call.
  const sab = new SharedArrayBuffer(SYNC_HEADER + 4096);
  const v = rawViews(sab);
  const done = runWorker(callerSrc(`
    const call = ${tryCall};
    out.first = call("sys.clock", { n: 1 });
    out.second = call("sys.clock", { n: 2 });
  `), { sab, timeoutMs: 200 });
  const respond = (seq, obj) => {
    const bytes = new TextEncoder().encode(JSON.stringify(obj));
    v.win.set(bytes, 0);
    v.u32[HDR.seq] = seq;
    v.u32[HDR.payloadLen] = (bytes.length + 7) & ~7;
    v.u32[HDR.chunkOff] = 0;
    v.u32[HDR.jsonLen] = bytes.length;
    v.u32[HDR.blobLen] = 0;
    Atomics.store(v.i32, 0, ST.RESPONSE);
    Atomics.notify(v.i32, 0);
  };
  // A slow, heartbeat-less "Kernel": answers call 1 only after the caller gave up.
  if (await waitStatus(v.i32, (s) => s === ST.REQUEST, 5000) === ST.REQUEST) {
    const seq1 = v.u32[HDR.seq];
    await sleep(300);
    respond(seq1, { answer: "first" });
    // Then serve whatever comes next (the caller's second call, once it drained call 1).
    if (await waitStatus(v.i32, (s) => s === ST.REQUEST, 2000) === ST.REQUEST) {
      const seq2 = v.u32[HDR.seq];
      if (seq2 !== seq1) respond(seq2, { answer: "second" });
    }
  }
  const o = await done;
  check(/ETIMEDOUT/.test(o.first?.err ?? ""), `first call times out (${JSON.stringify(o.first)})`);
  check(o.second?.ok?.answer === "second", `stale late answer is not taken for the next call (${JSON.stringify(o.second)})`);
}

// ---- long-blocking calls (spawnSync of a long child) are not capped (WS-1.15) ----
{
  const k = new Kernel();
  k.router.registerDelegate("vm", async (req) => {
    await sleep(1200); // a child that outlives the caller's liveness window several times over
    return { exitCode: 0, stdout: `ran ${req.argv.join(" ")}`, stderr: "" };
  });
  const p = k.registerProcess({ kind: "node", argv: ["node", "spawn-sync"] });
  const c = k.allocChannel(p.pid);
  const src = `
import { parentPort, workerData } from "node:worker_threads";
import { BusClient } from "${kernelUrl}bus/client.mjs";
import { SyncCaller } from "${kernelUrl}bus/sab-channel.mjs";
const { pid, token, port, sab } = workerData;
const client = new BusClient({ pid, token, asyncPort: port });
await client.hello();
const sync = new SyncCaller(sab, { timeoutMs: 300 });
const out = {};
try { out.r = sync.callSync("proc.spawn", { argv: ["sleep", "1"], wait: true }); } catch (e) { out.err = e.name + ":" + e.message; }
try { out.after = sync.callSync("proc.getcwd", {}); } catch (e) { out.afterErr = e.name + ":" + e.message; }
parentPort.postMessage(out);
`;
  const w = new Worker(new URL(`data:text/javascript,${encodeURIComponent(src)}`), { workerData: c, transferList: [c.port] });
  const o = await new Promise((resolve, reject) => {
    w.once("message", resolve);
    w.once("error", reject);
    setTimeout(() => reject(new Error("worker timeout")), 20_000).unref();
  });
  await w.terminate();
  k.releaseChannel(p.pid);
  const res = o.r?.result ?? o.r;
  check(!o.err && res?.exitCode === 0 && res?.stdout === "ran sleep 1",
    `proc.spawn wait outlasting the 300 ms liveness window completes (${o.err ?? JSON.stringify(res)})`);
  check(!o.afterErr && typeof o.after?.cwd === "string", `channel stays usable afterwards (${o.afterErr ?? JSON.stringify(o.after)})`);
}

{
  // ...but a Kernel that never answers is still detected.
  const sab = new SharedArrayBuffer(SYNC_HEADER + 4096);
  const t0 = Date.now();
  const o = await runWorker(callerSrc(`const call = ${tryCall}; out.r = call("sys.clock", {});`), { sab, timeoutMs: 200 });
  check(/ETIMEDOUT/.test(o.r?.err ?? "") && Date.now() - t0 < 5000, `silent Kernel → ETIMEDOUT (${JSON.stringify(o.r)})`);
}

console.log(`\n=== Results: ${passed} passed, ${failed} failed ===`);
process.exit(failed > 0 ? 1 : 0);
