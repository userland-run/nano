#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

/**
 * Tests for the Boa scripting layer (container/boa.mjs + boa.wasm).
 *
 * Exercises: ABI/version, sync eval + JSON marshalling, console routing, the
 * capability model, the synchronous fs bridge, the async run bridge (mock VM),
 * error propagation, registerFunction/defineGlobal, and runtime limits.
 *
 * Usage: node test/test_boa.mjs [path/to/boa.wasm]
 */
import { Worker } from "node:worker_threads";
import { resolve } from "node:path";
import { BoaRuntime, ScriptError } from "../host/boa.mjs";
import { normalizeCaps } from "../../../kernel/caps/caps.mjs";

const WASM = process.argv[2] || "wasm/boa.wasm";
const WASM_ABS = resolve(WASM);
const BOA_URL = new URL("../host/boa.mjs", import.meta.url).href;

/**
 * Run `body` (module code with `rt` = a fresh BoaRuntime, `out` = result bag)
 * in a worker, so a hang or a runaway heap fails the test instead of the run:
 * resolves { hung } after `timeoutMs`, { oom } if RSS grows past `maxRssGrowth`.
 */
function inWorker(body, { timeoutMs = 20_000, maxRssGrowth = 1536 * 1024 * 1024, loadOpts = "{}" } = {}) {
  const src = `
import { parentPort } from "node:worker_threads";
import { BoaRuntime, ScriptError } from ${JSON.stringify(BOA_URL)};
const out = {};
const describe = (e) => ({ name: e?.name, message: String(e?.message ?? e), isScriptError: e instanceof ScriptError });
try {
  const rt = await BoaRuntime.load(${JSON.stringify(WASM_ABS)}, ${loadOpts});
  ${body}
} catch (e) { out.threw = describe(e); }
parentPort.postMessage(out);`;
  const rss0 = process.memoryUsage.rss();
  const w = new Worker(new URL(`data:text/javascript,${encodeURIComponent(src)}`));
  return new Promise((res) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; clearInterval(mon); clearTimeout(t); w.terminate(); res(v); } };
    const t = setTimeout(() => finish({ hung: true }), timeoutMs);
    const mon = setInterval(() => { if (process.memoryUsage.rss() - rss0 > maxRssGrowth) finish({ oom: true }); }, 25);
    w.once("message", (m) => finish(m));
    w.once("error", (e) => finish({ workerError: String(e?.stack ?? e) }));
  });
}

let passed = 0;
let failed = 0;

function assert(cond, msg) {
  if (!cond) throw new Error(msg || "assertion failed");
}
function eq(a, b, msg) {
  if (JSON.stringify(a) !== JSON.stringify(b)) {
    throw new Error(`${msg || "not equal"}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
  }
}
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  OK: ${name}`);
  } catch (e) {
    failed++;
    console.error(`  FAIL: ${name} - ${e.stack || e.message}`);
  }
}

// A tiny mock "VM host": a sync in-memory fs + an async command runner.
function makeMockHost() {
  const files = new Map([
    ["/project/a.txt", "alpha\n"],
    ["/project/b.txt", "beta\ngamma\n"],
  ]);
  const dirs = new Map([["/project", ["a.txt", "b.txt"]]]);
  const runLog = [];
  return {
    runLog,
    files,
    fs: {
      readText: (p) => (files.has(p) ? files.get(p) : null),
      readFile: (p) => (files.has(p) ? new TextEncoder().encode(files.get(p)) : null),
      list: (p) =>
        dirs.has(p) ? dirs.get(p).map((name) => ({ name, type: "file", size: files.get(`${p}/${name}`)?.length ?? 0 })) : null,
      exists: (p) => files.has(p) || dirs.has(p),
      writeFile: (p, bytes) => {
        files.set(p, new TextDecoder().decode(bytes));
        const slash = p.lastIndexOf("/");
        const dir = p.slice(0, slash) || "/";
        const base = p.slice(slash + 1);
        if (!dirs.has(dir)) dirs.set(dir, []);
        if (!dirs.get(dir).includes(base)) dirs.get(dir).push(base);
      },
    },
    // async "busybox": only knows `wc -l <path>` for the test
    run: async (cmd) => {
      runLog.push(cmd);
      await new Promise((r) => setTimeout(r, 1)); // force a real async hop
      const m = /^wc -l (.+)$/.exec(cmd.trim());
      if (m) {
        const body = files.get(m[1]) ?? "";
        const lines = body.length ? body.split("\n").length - 1 : 0;
        return { exitCode: 0, stdout: `${lines} ${m[1]}\n` };
      }
      return { exitCode: 1, stdout: "" };
    },
  };
}

async function main() {
  const boa = await BoaRuntime.load(WASM);

  await test("version reports abi 1", () => {
    const v = boa.version();
    eq(v.abi, 1, "abi");
    assert(typeof v.wrapper === "string" && v.wrapper.length > 0, "wrapper version present");
    assert(/boa_engine/.test(v.engine), "engine name present");
  });

  await test("sync eval: arithmetic", async () => {
    eq(await boa.script("40 + 2"), 42, "40+2");
  });

  await test("sync eval: object marshalling", async () => {
    eq(await boa.script(`({ a: 1, b: [true, "x", null], c: { d: 2.5 } })`), {
      a: 1,
      b: [true, "x", null],
      c: { d: 2.5 },
    });
  });

  await test("language features (let/const/arrow/template/JSON)", async () => {
    eq(await boa.script("const xs=[1,2,3]; xs.map(x=>x*x).reduce((a,b)=>a+b,0)"), 14);
    eq(await boa.script("`a${1+1}b`"), "a2b");
    eq(await boa.script(`JSON.stringify({k:1})`), '{"k":1}');
  });

  await test("console.log routes to onStdout", async () => {
    const engine = boa.createEngine({ webapis: ["console"] });
    let out = "";
    engine.onStdout((t) => (out += t));
    await engine.eval(`console.log("hello", 42); console.log("world")`);
    engine.dispose();
    eq(out, "hello 42\nworld\n");
  });

  await test("console.warn/error route to onStderr", async () => {
    const engine = boa.createEngine({ webapis: ["console"] });
    let out = "";
    let err = "";
    engine.onStdout((t) => (out += t));
    engine.onStderr((t) => (err += t));
    await engine.eval(`console.log("L"); console.warn("W"); console.error("E")`);
    engine.dispose();
    eq(out, "L\n", "stdout");
    eq(err, "W\nE\n", "stderr");
  });

  await test("evalModule runs an ES module", async () => {
    const engine = boa.createEngine({ webapis: ["console"] });
    await engine.evalModule(`export const x = 21; globalThis.__m = x * 2;`, "mod");
    eq(await engine.eval(`globalThis.__m`), 42);
    engine.dispose();
  });

  await test("webapi: encoding (TextEncoder/TextDecoder) opt-in", async () => {
    const engine = boa.createEngine({ webapis: ["encoding"] });
    eq(await engine.eval(`Array.from(new TextEncoder().encode("hi"))`), [104, 105]);
    eq(await engine.eval(`new TextDecoder().decode(new Uint8Array([104, 105]))`), "hi");
    engine.dispose();
  });

  await test("eval error propagates as ScriptError", async () => {
    let threw = null;
    try {
      await boa.script(`throw new Error("boom")`);
    } catch (e) {
      threw = e;
    }
    assert(threw instanceof ScriptError, "is ScriptError");
    assert(/boom/.test(threw.message), `message contains boom: ${threw && threw.message}`);
  });

  await test("syntax error propagates", async () => {
    let threw = null;
    try {
      await boa.script(`const = ;`);
    } catch (e) {
      threw = e;
    }
    assert(threw instanceof ScriptError, "is ScriptError");
  });

  await test("capability: no fs exposed -> nano.fs undefined", async () => {
    const host = makeMockHost();
    const r = await boa.script(`typeof nano + ":" + typeof nano.fs`, { host, expose: {} });
    eq(r, "object:undefined");
  });

  await test("capability: readonly fs bridge", async () => {
    const host = makeMockHost();
    const engine = boa.createEngine({ host, expose: { fs: "readonly" } });
    eq(await engine.eval(`nano.fs.readText("/project/a.txt")`), "alpha\n");
    eq(await engine.eval(`nano.fs.exists("/project/a.txt")`), true);
    eq(await engine.eval(`nano.fs.exists("/nope")`), false);
    eq(await engine.eval(`nano.fs.list("/project").map(e => e.name).sort()`), ["a.txt", "b.txt"]);
    eq(await engine.eval(`Array.from(nano.fs.readFile("/project/a.txt"))`), Array.from(new TextEncoder().encode("alpha\n")));
    // readonly => no writeFile
    eq(await engine.eval(`typeof nano.fs.writeFile`), "undefined");
    engine.dispose();
  });

  await test("capability: readwrite fs bridge", async () => {
    const host = makeMockHost();
    const engine = boa.createEngine({ host, expose: { fs: "readwrite" } });
    await engine.eval(`nano.fs.writeFile("/project/c.txt", "delta\\n")`);
    eq(host.files.get("/project/c.txt"), "delta\n");
    // write bytes via Uint8Array
    await engine.eval(`nano.fs.writeFile("/project/d.bin", new Uint8Array([104,105]))`);
    eq(host.files.get("/project/d.bin"), "hi");
    engine.dispose();
  });

  await test("async run bridge: await nano.run", async () => {
    const host = makeMockHost();
    const engine = boa.createEngine({ host, expose: { fs: "readonly", run: true } });
    const r = await engine.eval(`(async () => { const o = await nano.run("wc -l /project/b.txt"); return o.stdout.trim(); })()`);
    eq(r, "2 /project/b.txt");
    eq(host.runLog, ["wc -l /project/b.txt"]);
    engine.dispose();
  });

  await test("async loop: drive VM over a file list", async () => {
    const host = makeMockHost();
    const engine = boa.createEngine({ host, expose: { fs: "readonly", run: true } });
    const r = await engine.eval(`
      (async () => {
        const out = [];
        for (const f of nano.fs.list("/project")) {
          const res = await nano.run("wc -l /project/" + f.name);
          out.push(res.stdout.trim());
        }
        return out.sort();
      })()
    `);
    eq(r, ["1 /project/a.txt", "2 /project/b.txt"]);
    engine.dispose();
  });

  await test("async rejection propagates", async () => {
    const engine = boa.createEngine({
      host: { run: async () => { throw new Error("vm exploded"); } },
      expose: { run: true },
    });
    let threw = null;
    try {
      await engine.eval(`(async () => { await nano.run("boom"); })()`);
    } catch (e) {
      threw = e;
    }
    engine.dispose();
    assert(threw instanceof ScriptError, "is ScriptError");
    assert(/vm exploded/.test(threw.message), `message: ${threw && threw.message}`);
  });

  await test("registerFunction (async) + defineGlobal", async () => {
    const engine = boa.createEngine({ expose: {} });
    engine.defineGlobal("VERSION", "1.4.2");
    engine.registerFunction("fetchRow", async (id) => ({ id, name: `row-${id}` }));
    const r = await engine.eval(`(async () => { const row = await fetchRow(7); return VERSION + ":" + row.name; })()`);
    eq(r, "1.4.2:row-7");
    engine.dispose();
  });

  await test("registerFunction (sync)", async () => {
    const engine = boa.createEngine({ expose: {} });
    engine.registerFunction("double", (x) => x * 2, { async: false });
    eq(await engine.eval(`double(21)`), 42);
    engine.dispose();
  });

  await test("env bag is injected and read-only", async () => {
    const r = await boa.script(`nano.env.GREETING + "/" + nano.env.N`, {
      expose: {},
      env: { GREETING: "hi", N: 5 },
    });
    eq(r, "hi/5");
  });

  await test("isolation: separate engines have separate globals", async () => {
    const e1 = boa.createEngine({ expose: {} });
    const e2 = boa.createEngine({ expose: {} });
    await e1.eval(`globalThis.secret = 123`);
    eq(await e2.eval(`typeof globalThis.secret`), "undefined");
    e1.dispose();
    e2.dispose();
  });

  await test("runtime limit: loop iteration cap halts runaway", async () => {
    const engine = boa.createEngine({ expose: {}, limits: { loopIterations: 100000 } });
    let threw = null;
    try {
      await engine.eval(`let i = 0; while (true) { i++; }`);
    } catch (e) {
      threw = e;
    }
    engine.dispose();
    assert(threw instanceof ScriptError, "runaway loop should throw");
  });

  // ---- WS-1.16: sandbox hardening ----

  await test("default limits: while(true){} returns without explicit limits", async () => {
    const r = await inWorker(`
      const engine = rt.createEngine({ expose: {} });
      const t0 = Date.now();
      try { await engine.eval("while (true) {}"); out.value = "returned"; } catch (e) { out.err = describe(e); }
      out.ms = Date.now() - t0;
      out.after = await rt.script("6 * 7"); // the runtime stays usable
    `);
    assert(!r.hung, "runaway loop hung the host");
    assert(r.err?.isScriptError && /loop/i.test(r.err.message), `ScriptError from the loop limit (${JSON.stringify(r)})`);
    eq(r.after, 42, "runtime usable afterwards");
  });

  await test("default limits: unbounded recursion (incl. through native callbacks) is a ScriptError", async () => {
    const r = await inWorker(`
      for (const src of ["function f(){ return f() + 1 } f()", "function g(){ return [0].map(g) } g()", "const o = { get x() { return o.x } }; o.x"]) {
        try { await rt.script(src); out[src] = "returned"; } catch (e) { out[src] = describe(e); }
      }
      out.after = await rt.script("1 + 1");
    `);
    assert(!r.hung, "recursion hung the host");
    for (const [k, v] of Object.entries(r)) {
      if (k === "after") continue;
      assert(v?.isScriptError, `${k}: ScriptError, not a trap (${JSON.stringify(v)})`);
    }
    eq(r.after, 2, "runtime usable afterwards");
  });

  await test("timeoutMs: a real watchdog for CPU-bound script bodies", async () => {
    const r = await inWorker(`
      const cases = {
        loop: "let x = 0; for (let i = 0; i < 1e15; i++) x += i; x",
        recursion: "function f(n) { return n ? f(n - 1) + f(n - 1) : 1 } f(60)",
      };
      for (const [k, src] of Object.entries(cases)) {
        const engine = rt.createEngine({ expose: {}, timeoutMs: 200, limits: { loopIterations: 1e15 } });
        const t0 = Date.now();
        try { await engine.eval(src); out[k] = { value: "returned" }; } catch (e) { out[k] = describe(e); }
        out[k].ms = Date.now() - t0;
        try { await engine.eval("1"); out[k].reuse = "worked"; } catch (e) { out[k].reuse = describe(e).message; }
      }
    `);
    assert(!r.hung, "timeoutMs did not stop the script");
    for (const k of ["loop", "recursion"]) {
      const c = r[k] ?? {};
      assert(c.isScriptError && /timed out/.test(c.message), `${k}: ScriptError timed out (${JSON.stringify(c)})`);
      assert(c.ms < 3000, `${k}: stopped promptly (${c.ms} ms)`);
      assert(/disposed/.test(c.reuse ?? ""), `${k}: timed-out engine is disposed (${c.reuse})`);
    }
  });

  await test("timeoutMs: an endless async loop is stopped too", async () => {
    const r = await inWorker(`
      const engine = rt.createEngine({ expose: {}, timeoutMs: 300 });
      const t0 = Date.now();
      try { await engine.eval("(async () => { for (;;) await null; })()"); out.value = "returned"; } catch (e) { out.err = describe(e); }
      out.ms = Date.now() - t0;
    `);
    assert(!r.hung, "endless await loop hung the host");
    assert(r.err?.isScriptError && /timed out/.test(r.err.message), `ScriptError timed out (${JSON.stringify(r)})`);
  });

  await test("re-entrant host callback is a JS error, not a wasm trap", async () => {
    const engine = boa.createEngine({ expose: {} });
    const other = boa.createEngine({ expose: {} });
    let inner = null;
    let nested = null;
    engine.registerFunction("reenter", () => { inner = engine.eval("1 + 1"); return 7; }, { async: false });
    engine.registerFunction("nested", () => { nested = other.eval("20 + 22"); return 8; }, { async: false });
    eq(await engine.eval("reenter()"), 7, "outer call completes");
    let threw = null;
    try { await inner; } catch (e) { threw = e; }
    assert(threw instanceof ScriptError && /re-entrant/.test(threw.message), `same-context re-entry → ScriptError (${threw})`);
    eq(await engine.eval("nested()"), 8, "outer call completes");
    eq(await nested, 42, "a host callback can drive ANOTHER engine");
    eq(await engine.eval("40 + 2"), 42, "engine still works afterwards");
    engine.dispose();
    other.dispose();
  });

  await test("throwing console sink / host fn cannot wedge the engine", async () => {
    const engine = boa.createEngine({ webapis: ["console"] });
    engine.onStdout(() => { throw new Error("sink exploded"); });
    try { await engine.eval(`console.log("x"); 1`); } catch { /* either outcome is fine */ }
    engine.onStdout(null);
    eq(await engine.eval("5 + 5"), 10, "engine usable after a throwing sink");
    engine.dispose();
  });

  await test("heap limit: a heap bomb is stopped, the host survives", async () => {
    const r = await inWorker(`
      try { await rt.script("const a = []; for (;;) a.push(new Array(1e5).fill(1.5));"); out.value = "returned"; }
      catch (e) { out.err = describe(e); }
      try { rt.createEngine({}); out.after = "usable"; } catch (e) { out.after = describe(e); }
    `, { loadOpts: "{ maxHeapBytes: 64 * 1024 * 1024 }", maxRssGrowth: 1024 * 1024 * 1024 });
    assert(!r.oom && !r.hung, `heap grew without bound (${JSON.stringify(r)})`);
    assert(r.err?.isScriptError && /heap|memory/i.test(r.err.message), `ScriptError naming the heap (${JSON.stringify(r.err)})`);
    assert(/reload|trapped/i.test(r.after?.message ?? ""), `trapped runtime refuses further use with a clear error (${JSON.stringify(r.after)})`);
  });

  await test("caps: fs goes through kernel checkCap — scopes, '..' and symlinks", async () => {
    const host = makeMockHost();
    host.files.set("/etc/secret", "top secret\n");
    // /project/link → /etc (a symlink the host resolves)
    host.fs.realpath = (p) => (p.startsWith("/project/link") ? "/etc" + p.slice("/project/link".length) : host.files.has(p) || p === "/project" ? p : null);
    const engine = boa.createEngine({ host, caps: normalizeCaps({ fs: { mode: "readonly", scopes: ["/project"] } }) });
    eq(await engine.eval(`nano.fs.readText("/project/a.txt")`), "alpha\n", "in-scope read");
    for (const p of ["/etc/secret", "/project/../etc/secret", "/project/link/secret"]) {
      let msg = null;
      try { await engine.eval(`nano.fs.readText(${JSON.stringify(p)})`); } catch (e) { msg = e.message; }
      assert(/ERR_CAP_DENIED|outside fs scopes/.test(msg ?? ""), `${p} denied (${msg})`);
    }
    eq(await engine.eval(`typeof nano.fs.writeFile`), "undefined", "readonly → no writeFile");
    engine.dispose();
    // The same scoping through the expose shorthand.
    const e2 = boa.createEngine({ host, expose: { fs: "readonly", scopes: ["/project"] } });
    let msg = null;
    try { await e2.eval(`nano.fs.readText("/etc/secret")`); } catch (e) { msg = e.message; }
    assert(/ERR_CAP_DENIED|outside fs scopes/.test(msg ?? ""), `expose.scopes enforced (${msg})`);
    e2.dispose();
  });

  await test("caps: run is checked against the RESOLVED tier and passes the script caps on", async () => {
    const host = makeMockHost();
    const seen = [];
    host.route = (argv) => (argv[0] === "photon" ? "wasm-app" : "vm");
    const run = host.run;
    host.run = (cmd, ctx) => { seen.push(ctx?.caps?.fs?.mode); return run(cmd); };
    const engine = boa.createEngine({ host, expose: { fs: "readonly", run: true } });
    eq(await engine.eval(`(async () => (await nano.run("wc -l /project/a.txt")).stdout.trim())()`), "1 /project/a.txt", "vm-tier command runs");
    eq(seen, ["readonly"], "host.run receives the script's caps");
    let msg = null;
    try { await engine.eval(`(async () => nano.run("photon in.jpg out.png"))()`); } catch (e) { msg = e.message; }
    assert(/ERR_CAP_DENIED|spawn\.wasm/.test(msg ?? ""), `foreign-tier command needs its spawn capability (${msg})`);
    engine.dispose();
  });

  await test("caps: a script can't claim more than its host process holds", async () => {
    const host = makeMockHost();
    host.caps = normalizeCaps({ fs: { mode: "readonly" }, spawn: { vm: false } });
    let threw = null;
    try { boa.createEngine({ host, expose: { fs: "readwrite" } }); } catch (e) { threw = e; }
    assert(threw && /fs\.mode|ERR_CAP_DENIED/.test(`${threw.name} ${threw.message} ${threw.capability}`), `escalation refused (${threw})`);
  });

  console.log(`\nBoa scripting: ${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
