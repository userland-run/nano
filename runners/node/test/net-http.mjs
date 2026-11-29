#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

// M1 net + http tests: nodert net loopback (§11.1) and http server/client over
// it, plus ServeBridge reachability (the http server's port is registered in
// the Kernel port table so the SW bridge can inject requests — §11.4).

import { Kernel, registerBuiltinServices } from "../../../kernel/index.mjs";
import { runNode } from "../src/host/runtime.mjs";

let passed = 0, failed = 0;

async function run(name, src, expect, expectExit = 0) {
  const kernel = new Kernel();
  await registerBuiltinServices(kernel);
  const t0 = Date.now();
  const r = await runNode(kernel, { argv: ["node", "-e", src], source: src, cwd: "/", env: {}, timeoutMs: 20000 });
  const ok = typeof expect === "function" ? expect(r.stdout) : r.stdout === expect;
  if (ok && r.exitCode === expectExit) { passed++; console.log(`  PASS: ${name}`); }
  else {
    failed++;
    console.error(`  FAIL: ${name}`);
    console.error(`    exit ${r.exitCode} (want ${expectExit}) stdout ${JSON.stringify(r.stdout)}`);
    if (r.stderr) console.error(`    stderr ${r.stderr.split("\n").slice(0, 3).join(" | ")}`);
    console.error(`    took ${Date.now() - t0} ms`);
  }
}

// Stage timestamps go to stderr (printed only on failure): this test flaked
// once on CI (Node 24) with the echo arriving after the 15 s timeout.
await run("net: loopback echo",
  `const net=require("net"); const t0=Date.now(); const st=(m)=>process.stderr.write(m+"@"+(Date.now()-t0)+"ms ");
   const s=net.createServer(sock=>{st("accept");sock.setEncoding("utf8");sock.on("data",d=>{st("srv-data");sock.write("echo:"+d);});});
   s.listen(3000,()=>{st("listening");const c=net.connect(3000,()=>{st("connected");c.write("ping");});c.setEncoding("utf8");c.on("data",d=>{st("cli-data");console.log(d);process.exit(0);});});
   setTimeout(()=>{st("timeout");process.exit(1);},15000);`,
  "echo:ping\n");

await run("net: multiple writes",
  `const net=require("net");
   const s=net.createServer(sock=>{let n=0;sock.setEncoding("utf8");sock.on("data",()=>{sock.write("r"+(++n));});});
   s.listen(3001,()=>{const c=net.connect(3001,()=>{c.write("a");});let got=[];c.setEncoding("utf8");c.on("data",d=>{got.push(d);if(got.length<3)c.write("b");else{console.log(got.join(","));process.exit(0);}});});
   setTimeout(()=>process.exit(1),15000);`,
  "r1,r2,r3\n");

await run("http: server + client GET",
  `const http=require("http");
   const s=http.createServer((req,res)=>{res.writeHead(200,{"Content-Type":"text/plain"});res.end("Hello "+req.method+" "+req.url);});
   s.listen(8080,()=>{http.get({port:8080,path:"/x"},(res)=>{let b="";res.setEncoding("utf8");res.on("data",d=>b+=d);res.on("end",()=>{console.log(res.statusCode+":"+res.headers["content-type"]+":"+b);process.exit(0);});});});
   setTimeout(()=>process.exit(1),15000);`,
  "200:text/plain:Hello GET /x\n");

await run("http: POST with body",
  `const http=require("http");
   const s=http.createServer((req,res)=>{let b="";req.setEncoding("utf8");req.on("data",d=>b+=d);req.on("end",()=>{res.writeHead(201);res.end("got:"+b);});});
   s.listen(8081,()=>{const req=http.request({port:8081,path:"/",method:"POST"},(res)=>{let b="";res.setEncoding("utf8");res.on("data",d=>b+=d);res.on("end",()=>{console.log(res.statusCode+":"+b);process.exit(0);});});req.end("payload");});
   setTimeout(()=>process.exit(1),15000);`,
  "201:got:payload\n");

// ServeBridge reachability: the http server's port is in the Kernel port table,
// so an external injector (the Service-Worker bridge, §11.4) can reach it.
await (async () => {
  const kernel = new Kernel();
  await registerBuiltinServices(kernel);
  const src = `const http=require("http"); http.createServer((req,res)=>{res.writeHead(200);res.end("served:"+req.url);}).listen(9090,()=>{console.log("listening"); setTimeout(()=>process.exit(0),3000);});`;
  // Run in the background; wait for the listening line then inject via the port table.
  const done = runNode(kernel, { argv: ["node", "-e", src], source: src, cwd: "/", env: {}, timeoutMs: 20000 });
  // Poll the port table for the registered listener (generous: slow CI runners).
  let listener = null;
  for (let i = 0; i < 750 && !listener; i++) { listener = kernel.ports.lookup(9090); await new Promise((r) => setTimeout(r, 20)); }
  const name = "http: reachable via port table (ServeBridge)";
  if (listener && listener.kind === "node") { passed++; console.log(`  PASS: ${name}`); }
  else { failed++; console.error(`  FAIL: ${name} — listener not registered (${JSON.stringify(listener)})`); }
  await done;
})();

// An idle listening server must not spin the event loop: the loop used to
// re-post itself on every turn while only handles were alive — a full core
// per idle server, and late Atomics.waitAsync wake-ups (a socket's data
// arriving seconds late under CI load).
await (async () => {
  const kernel = new Kernel();
  await registerBuiltinServices(kernel);
  const src = `require("http").createServer(() => {}).listen(9091, () => console.log("listening")); setTimeout(() => process.exit(0), 2500);`;
  const done = runNode(kernel, { argv: ["node", "-e", src], source: src, cwd: "/", env: {}, timeoutMs: 20000 });
  let listener = null;
  for (let i = 0; i < 750 && !listener; i++) { listener = kernel.ports.lookup(9091); await new Promise((r) => setTimeout(r, 20)); }
  const t0 = process.cpuUsage();
  const w0 = performance.now();
  await new Promise((r) => setTimeout(r, 1000));
  const used = process.cpuUsage(t0);
  const pct = ((used.user + used.system) / 1000 / (performance.now() - w0)) * 100;
  const name = "idle listening server doesn't busy-spin (process CPU < 30%)";
  if (listener && pct < 30) { passed++; console.log(`  PASS: ${name} [${pct.toFixed(1)}%]`); }
  else { failed++; console.error(`  FAIL: ${name} — ${pct.toFixed(1)}% CPU over 1 s idle${listener ? "" : " (never listened)"}`); }
  await done;
})();

console.log(`\n=== nodert net+http: ${passed} passed, ${failed} failed ===`);
process.exit(failed > 0 ? 1 : 0);
