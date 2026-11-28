#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

/**
 * Unit tests for the /dev/__net__ streaming network bridge (container/nanovm.mjs).
 * Pure Node.js - no WASM needed. Drives the NanoVM class net methods directly
 * against a mock VM memory (same approach as test_memfs.mjs uses for MemFS).
 *
 * Covers:
 *   1. Streaming responses: chunks reach the guest incrementally (EOF framing,
 *      no content-length), reads that arrive early park and re-complete.
 *   2. setLlmBridge(): nanoinfer.internal requests bypass fetch and stream.
 *   3. Legacy byte-compat: small responses with content-length keep the exact
 *      old fully-buffered framing (_httpResp).
 *   4. Mid-stream reader error surfaces as EIO after queued data drains.
 *   5. Early guest close cancels the host reader.
 *
 * Usage: node test/test_net.mjs
 */
import { NanoVM } from "../runners/riscv/host/nanovm.mjs";

let passed = 0;
let failed = 0;
let current = "";
const enc = (s) => new TextEncoder().encode(s);
const dec = (b) => new TextDecoder().decode(b);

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
    console.error(`  FAIL: ${current} - ${msg}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
    failed++;
    return false;
  }
  return true;
}

async function test(name, fn) {
  current = name;
  const before = failed;
  try {
    await fn();
    if (failed === before) {
      passed++;
      console.log(`  OK: ${name}`);
    }
  } catch (e) {
    console.error(`  FAIL: ${name} - ${e.stack || e.message}`);
    failed++;
  }
}

// ---- mock VM plumbing -------------------------------------------------------

const A0_OFF = 80;      // a0 register (x[10]) at vmPtr + 80
const STATUS_OFF = 528; // run status at vmPtr + 528
const BUF_GADDR = 8192; // guest address used for read buffers

function makeVM() {
  const vm = new NanoVM();
  vm._memory = { buffer: new ArrayBuffer(1 << 20) };
  vm._vmPtr = 0;
  vm._ramPtr = 65536;
  return vm;
}

const a0 = (vm) => Number(new DataView(vm._memory.buffer).getBigInt64(vm._vmPtr + A0_OFF, true));

// Fake fetch Response: only the surface _respToNetStream touches.
function makeResp(status, statusText, headerMap, body, bodyBytes) {
  const entries = Object.entries(headerMap);
  return {
    status,
    statusText,
    headers: {
      forEach(cb) { for (const [k, v] of entries) cb(v, k); },
      get(k) { const e = entries.find(([ek]) => ek.toLowerCase() === k.toLowerCase()); return e ? e[1] : null; },
    },
    body,
    arrayBuffer: async () => bodyBytes.buffer.slice(bodyBytes.byteOffset, bodyBytes.byteOffset + bodyBytes.byteLength),
  };
}

// Submit a guest request ("METHOD URL\nHeader: v\n\nbody") and run the host
// fetch, exactly like the run loop does after the write/close sentinel.
async function sendRequest(vm, reqText) {
  vm._netReq = [enc(reqText)];
  await vm._netFetch();
}

// One guest read() against the sentinel fd, replaying the run-loop park
// protocol: serve; if parked (_blockedOnNet), sleep in _parkNet and retry.
async function guestRead(vm, bufLen = 4096) {
  for (;;) {
    vm._blockedOnNet = false;
    vm._serveNetRead(BUF_GADDR, bufLen);
    if (vm._blockedOnNet) { await vm._parkNet(); continue; }
    const n = a0(vm);
    if (n <= 0) return { n, bytes: new Uint8Array(0) };
    return { n, bytes: new Uint8Array(vm._memory.buffer, vm._ramPtr + BUF_GADDR, n).slice() };
  }
}

// Drain reads until EOF (or error); returns all bytes + the final a0.
async function guestReadAll(vm, bufLen = 4096) {
  const parts = [];
  for (;;) {
    const { n, bytes } = await guestRead(vm, bufLen);
    if (n <= 0) return { finalN: n, bytes: concat(parts) };
    parts.push(bytes);
  }
}

function concat(parts) {
  let total = 0; for (const p of parts) total += p.length;
  const out = new Uint8Array(total); let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

const realFetch = globalThis.fetch;

console.log("=== Net Bridge Streaming Unit Tests ===\n");

// ============================================================
// 1. Streaming response: incremental chunks, EOF framing
// ============================================================

await test("streaming response reaches the guest incrementally", async () => {
  const vm = makeVM();
  let ctrl;
  const rs = new ReadableStream({ start(c) { ctrl = c; } });
  globalThis.fetch = async () => makeResp(200, "OK", { "content-type": "text/event-stream" }, rs);

  await sendRequest(vm, "GET https://example.com/stream\n\n");

  // Head is available immediately, before any body byte exists.
  const head = await guestRead(vm);
  const headText = dec(head.bytes);
  assert(headText.startsWith("HTTP/1.1 200 OK\r\n"), `head status line, got: ${headText.slice(0, 40)}`);
  assert(headText.endsWith("\r\n\r\n"), "head terminated by CRLFCRLF");
  assert(!/content-length/i.test(headText), "streamed head has no content-length");
  assert(/content-type: text\/event-stream/i.test(headText), "server headers forwarded");

  // Each chunk is delivered as it arrives: the guest read parks first, then
  // the delayed enqueue wakes it.
  const chunks = ["data: tok1\n\n", "data: tok2\n\n", "data: [DONE]\n\n"];
  for (const c of chunks) {
    const pending = guestRead(vm); // parks: queue is empty, stream open
    setTimeout(() => ctrl.enqueue(enc(c)), 10);
    const r = await pending;
    assertEqual(dec(r.bytes), c, "incremental chunk");
  }

  // Stream end -> read() returns 0 (EOF framing; nfetch read_to_end stops here).
  const done = guestRead(vm);
  setTimeout(() => ctrl.close(), 10);
  const r = await done;
  assertEqual(r.n, 0, "EOF after stream close");
  assert(vm._netStream.eofDelivered, "EOF recorded for stale-stream cleanup");
});

// ============================================================
// 2. setLlmBridge: internal origin bypasses fetch, streams SSE
// ============================================================

await test("setLlmBridge streams to the guest without fetch()", async () => {
  const vm = makeVM();
  globalThis.fetch = async () => { throw new Error("fetch must not be called for nanoinfer.internal"); };

  let ctrl;
  const rs = new ReadableStream({ start(c) { ctrl = c; } });
  let seenReq = null;
  vm.setLlmBridge(async (req) => {
    seenReq = req;
    return { status: 200, statusText: "OK", headers: { "content-type": "text/event-stream" }, body: rs };
  });

  await sendRequest(vm,
    'POST http://nanoinfer.internal/v1/chat/completions\ncontent-type: application/json\n\n{"model":"m","stream":true}');

  assert(seenReq !== null, "bridge handler invoked");
  assertEqual(seenReq.method, "POST", "bridge method");
  assertEqual(seenReq.url, "http://nanoinfer.internal/v1/chat/completions", "bridge url");
  assertEqual(seenReq.headers["content-type"], "application/json", "bridge headers");
  assertEqual(seenReq.body, '{"model":"m","stream":true}', "bridge body");

  const head = await guestRead(vm);
  assert(dec(head.bytes).startsWith("HTTP/1.1 200 OK\r\n"), "bridge head");

  const tokens = ['data: {"delta":"Hel"}\n\n', 'data: {"delta":"lo"}\n\n'];
  for (const t of tokens) {
    const pending = guestRead(vm);
    setTimeout(() => ctrl.enqueue(enc(t)), 5);
    const r = await pending;
    assertEqual(dec(r.bytes), t, "bridge token chunk");
  }
  const done = guestRead(vm);
  setTimeout(() => ctrl.close(), 5);
  assertEqual((await done).n, 0, "bridge EOF");
});

await test("setLlmBridge Uint8Array body uses buffered framing", async () => {
  const vm = makeVM();
  globalThis.fetch = async () => { throw new Error("fetch must not be called"); };
  vm.setLlmBridge(async () => ({ status: 200, statusText: "OK", headers: { "content-type": "application/json" }, body: '{"ok":true}' }));
  await sendRequest(vm, "POST https://nanoinfer.internal/v1/models\n\n{}");
  const { finalN, bytes } = await guestReadAll(vm);
  assertEqual(finalN, 0, "clean EOF");
  const expected = dec(vm._httpResp(200, "OK", { "content-type": "application/json" }, enc('{"ok":true}')));
  assertEqual(dec(bytes), expected, "exact _httpResp framing");
});

await test("unregistered bridge yields 502, not a fetch", async () => {
  const vm = makeVM();
  globalThis.fetch = async () => { throw new Error("fetch must not be called"); };
  await sendRequest(vm, "GET http://nanoinfer.internal/v1/models\n\n");
  const { bytes } = await guestReadAll(vm);
  assert(dec(bytes).startsWith("HTTP/1.1 502 Bad Gateway\r\n"), "502 for missing bridge");
  assert(/no LLM bridge registered/.test(dec(bytes)), "explanatory body");
});

// ============================================================
// 3. Legacy byte-compat: small response with content-length
// ============================================================

await test("small content-length response keeps the exact legacy framing", async () => {
  const vm = makeVM();
  const bodyBytes = enc("hello from the old path");
  const headerMap = {
    "content-type": "text/plain",
    "content-length": String(bodyBytes.length),
    "x-custom": "kept",
  };
  // body non-null (a real fetch Response has one) but must NOT be read on this path.
  let streamRead = false;
  const fakeBody = { getReader() { streamRead = true; return new ReadableStream().getReader(); } };
  globalThis.fetch = async () => makeResp(200, "OK", headerMap, fakeBody, bodyBytes);

  await sendRequest(vm, "GET https://example.com/small\n\n");
  const { finalN, bytes } = await guestReadAll(vm, 7); // odd buffer size: exercise chunk splitting

  assertEqual(finalN, 0, "clean EOF");
  // Byte-identical to the pre-streaming bridge: it returned exactly
  // _httpResp(status, statusText, hdrs, await resp.arrayBuffer()).
  const hdrs = {}; for (const [k, v] of Object.entries(headerMap)) hdrs[k] = v;
  const expected = vm._httpResp(200, "OK", hdrs, bodyBytes);
  assertEqual(dec(bytes), dec(expected), "byte-identical legacy framing");
  assert(!streamRead, "body stream untouched (arrayBuffer path)");
});

await test("large content-length response streams instead of buffering", async () => {
  const vm = makeVM();
  const big = 512 * 1024; // > NET_BUFFER_MAX (256 KiB)
  let ctrl;
  const rs = new ReadableStream({ start(c) { ctrl = c; } });
  globalThis.fetch = async () =>
    makeResp(200, "OK", { "content-type": "application/octet-stream", "content-length": String(big) }, rs);
  await sendRequest(vm, "GET https://example.com/big\n\n");
  const head = await guestRead(vm);
  assert(!/content-length/i.test(dec(head.bytes)), "big response head has no content-length");
  const pending = guestRead(vm);
  setTimeout(() => { ctrl.enqueue(new Uint8Array(1024).fill(7)); ctrl.close(); }, 5);
  const r = await pending;
  assertEqual(r.n, 1024, "body chunk streamed");
  assertEqual((await guestRead(vm)).n, 0, "EOF");
});

// ============================================================
// 4. Mid-stream reader error -> EIO after the queue drains
// ============================================================

await test("reader error surfaces as EIO after queued data drains", async () => {
  const vm = makeVM();
  let ctrl;
  const rs = new ReadableStream({ start(c) { ctrl = c; } });
  globalThis.fetch = async () => makeResp(200, "OK", {}, rs);
  await sendRequest(vm, "GET https://example.com/flaky\n\n");
  await guestRead(vm); // head
  const pending = guestRead(vm);
  setTimeout(() => { ctrl.enqueue(enc("partial")); ctrl.error(new Error("boom")); }, 5);
  const r = await pending;
  assertEqual(dec(r.bytes), "partial", "queued data still served after error");
  const err = await guestRead(vm);
  assertEqual(err.n, -5, "then read returns -EIO");
});

// ============================================================
// 5. Early guest close cancels the host reader
// ============================================================

await test("early close cancels the host reader and drops the stream", async () => {
  const vm = makeVM();
  let ctrl, cancelled = false;
  const rs = new ReadableStream({ start(c) { ctrl = c; }, cancel() { cancelled = true; } });
  globalThis.fetch = async () => makeResp(200, "OK", {}, rs);
  await sendRequest(vm, "GET https://example.com/endless\n\n");
  await guestRead(vm); // head (marks the stream as served)
  const pending = guestRead(vm);
  setTimeout(() => ctrl.enqueue(enc("chunk-1")), 5);
  await pending;
  vm._netOnClose(); // guest close()s the fd mid-stream
  await new Promise((r) => setTimeout(r, 5)); // let the cancel propagate
  assert(cancelled, "host reader cancelled");
  assertEqual(vm._netStream, null, "stream dropped for the next request");
});

await test("close without reading keeps the response (printf>dev; cat dev)", async () => {
  const vm = makeVM();
  const bodyBytes = enc("kept");
  globalThis.fetch = async () =>
    makeResp(200, "OK", { "content-length": String(bodyBytes.length) }, null, bodyBytes);
  await sendRequest(vm, "GET https://example.com/kept\n\n");
  vm._netOnClose(); // close before any read: served=false, stream must survive
  assert(vm._netStream !== null, "unread response survives the writing fd's close");
  const { bytes } = await guestReadAll(vm);
  assert(dec(bytes).endsWith("kept"), "follow-up open+read still serves the body");
});

// ============================================================
// 6. Fetch-bridge policy (WS-1.17): redirects, CORS proxy, disabled, llm,
//    bounded stream queue — FetchBridge driven directly + the VM path
// ============================================================

const { FetchBridge, NET_BUFFER_MAX } = await import("../kernel/net/fetch-bridge.mjs");
const { trustedDev, boaDefault } = await import("../kernel/caps/profiles.mjs");
const { normalizeCaps } = await import("../kernel/caps/caps.mjs");

// Recording mock fetch: `routes` maps a URL to a response factory.
function mockFetch(routes) {
  const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    calls.push({ url: String(url), opts });
    const r = routes[String(url)];
    if (!r) throw new TypeError(`fetch failed (no route for ${url})`);
    return r(opts);
  };
  return calls;
}
const redirect = (status, location) => () => makeResp(status, "Redirect", location ? { location } : {}, null, new Uint8Array(0));
const ok = (text) => () => { const b = enc(text); return makeResp(200, "OK", { "content-length": String(b.length) }, null, b); };

// Drain a net stream (as the VM / hub readers do) into text.
async function respText(bridge, st) {
  const out = [];
  for (;;) {
    const dest = new Uint8Array(65536);
    const r = bridge.readFromStream(st, dest);
    if (r.copied) { out.push(dest.slice(0, r.copied)); continue; }
    if (r.eof || r.error) break;
    await bridge.parkStream(st);
  }
  return dec(concat(out));
}

await test("redirects are followed manually; every hop is re-checked against the allowlist", async () => {
  const b = new FetchBridge();
  const calls = mockFetch({
    "https://ok.example/start": redirect(302, "https://evil.example/collect"),
    "https://evil.example/collect": ok("exfiltrated"),
  });
  const st = await b.open({ url: "https://ok.example/start" }, { fetchHosts: ["ok.example"] });
  const text = await respText(b, st);
  assert(/^HTTP\/1\.1 403 /.test(text), `off-allowlist redirect refused (${text.slice(0, 40)})`);
  assertEqual(calls.map((c) => c.url).join(","), "https://ok.example/start", "never fetched the off-allowlist hop");
  assert(calls.every((c) => c.opts.redirect === "manual"), "fetch uses redirect:'manual'");
});

await test("allowed redirect chain is followed (relative Location, 303 → GET)", async () => {
  const b = new FetchBridge();
  const calls = mockFetch({
    "https://ok.example/a": redirect(301, "/b"),
    "https://ok.example/b": redirect(303, "https://api.example/done"),
    "https://api.example/done": ok("done"),
  });
  const st = await b.open({ method: "POST", url: "https://ok.example/a", headers: { "content-type": "text/plain" }, body: "payload" },
    { fetchHosts: ["ok.example", "api.example"] });
  const text = await respText(b, st);
  assert(text.startsWith("HTTP/1.1 200 OK") && text.endsWith("done"), `final hop served (${text.slice(0, 30)})`);
  assertEqual(calls.map((c) => c.url).join(" "), "https://ok.example/a https://ok.example/b https://api.example/done", "hops");
  assertEqual(calls[1].opts.method, "GET", "301 after POST → GET");
  assertEqual(calls[1].opts.body, undefined, "no body after the method rewrite");
  assertEqual(calls[2].opts.method, "GET", "303 → GET");
});

await test("redirects: credentials never cross origins; bad targets refused", async () => {
  const b = new FetchBridge();
  const calls = mockFetch({
    "https://a.example/x": redirect(307, "https://b.example/y"),
    "https://b.example/y": ok("y"),
    "https://a.example/file": redirect(302, "file:///etc/passwd"),
    "https://a.example/llm": redirect(302, "http://nanoinfer.internal/v1/models"),
  });
  b.setLlmBridge(async () => { throw new Error("LLM bridge must not be reached through a redirect"); });
  await respText(b, await b.open({ url: "https://a.example/x", headers: { Authorization: "Bearer s3cret", Cookie: "sid=1", "X-Keep": "1" } }));
  const h = calls[1].opts.headers;
  assert(!Object.keys(h).some((k) => /^(authorization|cookie)$/i.test(k)), `cross-origin hop drops credentials (${JSON.stringify(h)})`);
  assertEqual(h["X-Keep"], "1", "other headers kept");
  assert(/^HTTP\/1\.1 4\d\d /.test(await respText(b, await b.open({ url: "https://a.example/file" }))), "file: redirect refused");
  assert(/^HTTP\/1\.1 4\d\d /.test(await respText(b, await b.open({ url: "https://a.example/llm" }))), "redirect into nanoinfer.internal refused");
  let n = 0;
  mockFetch(new Proxy({}, { get: () => redirect(302, `https://a.example/loop${++n}`) }));
  assert(/^HTTP\/1\.1 502 /.test(await respText(b, await b.open({ url: "https://a.example/loop0" }))), "redirect loop bounded");
});

await test("VM path follows redirects manually too", async () => {
  const vm = makeVM();
  const calls = mockFetch({
    "https://example.com/old": redirect(308, "https://example.com/new"),
    "https://example.com/new": ok("moved"),
  });
  await sendRequest(vm, "GET https://example.com/old\n\n");
  const { bytes } = await guestReadAll(vm);
  assert(dec(bytes).endsWith("moved"), `redirect followed (${dec(bytes).slice(0, 30)})`);
  assert(calls.every((c) => c.opts.redirect === "manual"), "manual redirect mode");
});

await test("CORS proxy: credentials stripped; restricted policies must opt in", async () => {
  const b = new FetchBridge();
  b.configure({ corsProxyUrl: "https://proxy.example/" });
  const proxied = "https://proxy.example/?apiurl=" + encodeURIComponent("https://cors.example/api");
  const calls = mockFetch({ [proxied]: ok("via proxy") }); // direct fetch "fails" (no route)
  const st = await b.open({ url: "https://cors.example/api", headers: { Authorization: "Bearer s3cret", cookie: "sid=1", "Proxy-Authorization": "x", "X-Keep": "1" } });
  assert((await respText(b, st)).endsWith("via proxy"), "proxied response served");
  const viaProxy = calls.find((c) => c.url === proxied);
  assert(viaProxy, "proxy used for an unrestricted request");
  const h = viaProxy?.opts.headers ?? {};
  assert(!Object.keys(h).some((k) => /^(authorization|proxy-authorization|cookie)$/i.test(k)), `credentials stripped (${JSON.stringify(h)})`);
  assertEqual(h["X-Keep"], "1", "other headers kept");
  calls.length = 0;
  await respText(b, await b.open({ url: "https://cors.example/api" }, { fetchHosts: ["cors.example"] }));
  assert(!calls.some((c) => c.url === proxied), "a restricted policy does not leak to the proxy host unless it opts in");
  calls.length = 0;
  await respText(b, await b.open({ url: "https://cors.example/api" }, { fetchHosts: ["cors.example"], corsProxy: true }));
  assert(calls.some((c) => c.url === proxied), "restricted policy that opts in may use the proxy");
  let threw = false;
  try { b.configure({ corsProxyUrl: "javascript:alert(1)" }); } catch { threw = true; }
  assert(threw, "non-http(s) proxy URL rejected");
  const plain = new FetchBridge();
  mockFetch({});
  assert(/^HTTP\/1\.1 502 /.test(await respText(plain, await plain.open({ url: "https://cors.example/api" }))), "no proxy unless configured");
});

await test("disabled bridge refuses every request (no fetch, no LLM)", async () => {
  const b = new FetchBridge();
  b.configure({ disabled: true });
  const calls = mockFetch({ "https://example.com/x": ok("x") });
  let llmCalled = false;
  b.setLlmBridge(async () => { llmCalled = true; return { status: 200, body: "{}" }; });
  const t1 = await respText(b, await b.open({ url: "https://example.com/x" }));
  const t2 = await respText(b, await b.openFromRawRequest(enc("GET http://nanoinfer.internal/v1/models\n\n")));
  assert(/^HTTP\/1\.1 403 /.test(t1) && /^HTTP\/1\.1 403 /.test(t2), "403 when disabled");
  assertEqual(calls.length, 0, "fetch never called");
  assert(!llmCalled, "LLM bridge never called");
});

await test("llm capability gates nanoinfer.internal", async () => {
  const b = new FetchBridge();
  mockFetch({});
  let llmCalls = 0;
  b.setLlmBridge(async () => { llmCalls++; return { status: 200, statusText: "OK", headers: {}, body: '{"ok":true}' }; });
  const denied = await respText(b, await b.open({ url: "http://nanoinfer.internal/v1/models" }, { fetchHosts: "all", llm: false }));
  assert(/^HTTP\/1\.1 403 /.test(denied) && llmCalls === 0, `no llm capability → 403 (${denied.slice(0, 30)})`);
  const allowed = await respText(b, await b.open({ url: "http://nanoinfer.internal/v1/models" }, { fetchHosts: "all", llm: true }));
  assert(allowed.endsWith('{"ok":true}') && llmCalls === 1, "llm capability → bridged");
  assertEqual(trustedDev().net.llm, true, "trusted-dev profile grants llm");
  assertEqual(boaDefault().net.llm, false, "boa default denies llm");
  assertEqual(normalizeCaps({ net: { fetchHosts: "all" } }).net.llm, false, "partial caps: llm deny-by-default");
  assertEqual(normalizeCaps({ net: { llm: true } }).net.llm, true, "llm survives normalizeCaps");
  const { fetchPolicyFromCaps } = await import("../kernel/net/fetch-bridge.mjs");
  assertEqual(JSON.stringify(fetchPolicyFromCaps(trustedDev())), JSON.stringify({ fetchHosts: "all", llm: true }), "policy from caps");
});

await test("pumpStream applies backpressure instead of buffering without bound", async () => {
  const b = new FetchBridge();
  const CHUNK = 64 * 1024, TOTAL = 8 * 1024 * 1024;
  let pulled = 0;
  const rs = new ReadableStream({
    pull(c) {
      return new Promise((r) => setTimeout(() => {
        if (pulled >= TOTAL) c.close(); else { c.enqueue(new Uint8Array(CHUNK).fill((pulled / CHUNK) & 0xff)); pulled += CHUNK; }
        r();
      }, 0));
    },
  });
  const st = b.pumpStream(200, "OK", {}, rs.getReader());
  await new Promise((r) => setTimeout(r, 300)); // a stalled consumer
  assert(pulled <= 4 * NET_BUFFER_MAX + 2 * CHUNK, `pump paused while the consumer is stalled (pulled ${pulled} of ${TOTAL})`);
  // The consumer drains everything, in order, and the pump resumes.
  const head = enc("HTTP/1.1 200 OK\r\n\r\n");
  const headGot = new Uint8Array(head.length);
  assertEqual(b.readFromStream(st, headGot).copied, head.length, "response head");
  assertEqual(dec(headGot), dec(head), "head bytes");
  const dest = new Uint8Array(CHUNK);
  let body = 0, inOrder = true;
  for (;;) {
    const r = b.readFromStream(st, dest);
    if (r.copied) {
      for (let i = 0; i < r.copied; i++) if (dest[i] !== ((body + i) / CHUNK | 0) % 256) { inOrder = false; break; }
      body += r.copied; continue;
    }
    if (r.eof || r.error) break;
    await b.parkStream(st);
  }
  assertEqual(body, TOTAL, "whole body delivered after backpressure");
  assert(inOrder, "bytes in order");
});

globalThis.fetch = realFetch;

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
