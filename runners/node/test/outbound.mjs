#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// nodert outbound networking: http(s).request / get to an outside host go
// through the kernel fetch bridge (the host's fetch, stubbed here, so no
// network is used); loopback stays on the kernel net loopback (net-http.mjs).
// tls / dns / dgram fail honestly where nodert can't do the real thing.

import { Kernel, registerBuiltinServices } from "../../../kernel/index.mjs";
import { runNode } from "../src/host/runtime.mjs";

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  PASS: ${name}`); }
  catch (e) { failed++; console.log(`  FAIL: ${name} - ${e.message}`); }
}
const eq = (a, b, what) => { if (a !== b) throw new Error(`${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };

// The host's fetch, which the kernel FetchBridge calls for the worker.
const seen = [];
globalThis.fetch = async (url, init = {}) => {
  const body = init.body == null ? new Uint8Array(0) : new Uint8Array(await new Response(init.body).arrayBuffer());
  seen.push({ url: String(url), method: init.method ?? "GET", headers: Object.fromEntries(new Headers(init.headers ?? {})), body });
  if (String(url).includes("/echo-bytes")) {
    return new Response(`len=${body.length} first=${body[0]} last=${body[body.length - 1]}`, { status: 201, headers: { "x-echo": "1" } });
  }
  return new Response("hello from the host", { status: 200, statusText: "OK", headers: { "content-type": "text/plain", "x-a": "b" } });
};

const k = new Kernel();
await registerBuiltinServices(k);
const node = async (src) => {
  const r = await runNode(k, { argv: ["node", "-e", src], source: src, cwd: "/", env: {}, timeoutMs: 30000 });
  if (r.exitCode !== 0) throw new Error(`exit ${r.exitCode}: ${r.stderr.split("\n").slice(0, 3).join(" / ")}`);
  return r.stdout.trim();
};

await test("https.get to an outside host goes through the fetch bridge", async () => {
  const out = await node(`require("https").get("https://example.test/path?q=1", { headers: { "x-req": "7" } }, (res) => {
    let b = ""; res.setEncoding("utf8"); res.on("data", (c) => b += c);
    res.on("end", () => console.log(JSON.stringify([res.statusCode, res.headers["x-a"], b])));
  }).on("error", (e) => console.log("ERR " + e.code + " " + e.message));`);
  eq(out, JSON.stringify([200, "b", "hello from the host"]), "response");
  const req = seen.at(-1);
  eq(req.url, "https://example.test/path?q=1", "url");
  eq(req.headers["x-req"], "7", "request header");
});

await test("http.request POST: binary body, explicit port", async () => {
  const out = await node(`const r = require("http").request({ hostname: "api.test", port: 8080, path: "/echo-bytes", method: "POST" }, (res) => {
    let b = ""; res.on("data", (c) => b += c); res.on("end", () => console.log(res.statusCode + " " + res.headers["x-echo"] + " " + b));
  });
  r.write(Buffer.from([0, 1, 2])); r.end(Buffer.from([250, 255]));`);
  eq(out, "201 1 len=5 first=0 last=255", "echo");
  eq(seen.at(-1).url, "http://api.test:8080/echo-bytes", "url with port");
  eq(seen.at(-1).method, "POST", "method");
});

await test("res.pipe works on a bridged response", async () => {
  const out = await node(`const { Writable } = require("stream"); let b = "";
    require("https").get("https://example.test/", (res) => res.pipe(new Writable({ write(c, e, cb) { b += c; cb(); }, final(cb) { console.log(b); cb(); } })));`);
  eq(out, "hello from the host", "piped body");
});

await test("tls.connect to an outside host fails honestly", async () => {
  const out = await node(`require("tls").connect(443, "example.test").on("error", (e) => console.log(e.code));`);
  eq(out, "ERR_NODE_HOST_UNSUPPORTED", "code");
});

await test("dns: localhost and IP literals resolve; other names are ENOTFOUND", async () => {
  const out = await node(`const dns = require("dns"); const o = [];
    dns.lookup("localhost", (e, a) => { o.push(a);
      dns.lookup("10.1.2.3", (e2, a2, f) => { o.push(a2 + "/" + f);
        dns.lookup("example.test", (e3) => { o.push(e3 && e3.code);
          dns.promises.resolve4("example.test").catch((e4) => { o.push(e4.code); console.log(o.join(" ")); }); }); }); });`);
  eq(out, "127.0.0.1 10.1.2.3/4 ENOTFOUND ENOTFOUND", "results");
});

await test("dgram: a send reports that UDP isn't available", async () => {
  const out = await node(`const s = require("dgram").createSocket("udp4");
    s.send(Buffer.from("x"), 53, "10.0.0.1", (e) => { console.log(e && e.code); s.close(); });`);
  eq(out, "ERR_NODE_HOST_UNSUPPORTED", "code");
});

console.log(`\n=== nodert outbound (fetch bridge, tls/dns/dgram): ${passed} passed, ${failed} failed ===`);
process.exit(failed ? 1 : 0);
