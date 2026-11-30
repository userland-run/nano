#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Browser end-to-end tests (v1.0 WS-2f): the shipped modules, unbundled, in a
// real browser (Chromium via Playwright) behind COOP/COEP — the environment
// nano actually targets. Each test runs inside the page (page.evaluate).
//
//   PLAYWRIGHT=<path to playwright/index.mjs> node test/browser/e2e.mjs [chromium|firefox|webkit]
//   (PW_CHANNEL=chrome uses an installed Chrome instead of Playwright's Chromium)
//
// With RESULTS_NDJSON set, each test appends a ledger line named
// "browser: <test>" (tools/harness-ledger-to-results.mjs); CI publishes each
// engine as its own status-hub suite (browser-<engine>).
//
// Needs wasm/nano.wasm, wasm/boa.wasm, runners/riscv/images/busybox,
// test/vserver_echo.elf and apps/core/rg.wasm; SKIPs (77) without Playwright.

import { appendFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { serve } from "./server.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const engine = process.argv[2] ?? "chromium";
if (!["chromium", "firefox", "webkit"].includes(engine)) { console.error(`unknown browser engine ${engine}`); process.exit(2); }
const record = (name, status) => {
  if (process.env.RESULTS_NDJSON) appendFileSync(process.env.RESULTS_NDJSON, JSON.stringify({ name: `browser: ${name}`, status }) + "\n");
};
let pw;
try {
  const spec = process.env.PLAYWRIGHT;
  pw = await import(spec ? (spec.startsWith("/") ? pathToFileURL(spec).href : spec) : "playwright");
} catch {
  console.log("  SKIP: browser e2e (Playwright not installed; set PLAYWRIGHT=<path to playwright/index.mjs>)");
  process.exit(77);
}
for (const f of ["wasm/nano.wasm", "wasm/boa.wasm", "runners/riscv/images/busybox", "test/vserver_echo.elf", "apps/core/rg.wasm"]) {
  if (!existsSync(join(root, f))) { console.log(`  SKIP: browser e2e (missing ${f})`); process.exit(77); }
}

const isolated = await serve(root);
const plain = await serve(root, { isolated: false });
const launchOpts = process.env.PW_CHANNEL && engine === "chromium" ? { channel: process.env.PW_CHANNEL } : {};
const browser = await pw[engine].launch(launchOpts);
let passed = 0, failed = 0;

async function test(name, page, fn, arg) {
  try {
    const r = await page.evaluate(fn, arg);
    if (r === true) { passed++; record(name, "passed"); console.log(`  PASS: ${name}`); }
    else { failed++; record(name, "failed"); console.error(`  FAIL: ${name} — ${typeof r === "string" ? r : JSON.stringify(r)}`); }
  } catch (e) {
    failed++;
    record(name, "failed");
    console.error(`  FAIL: ${name} — ${String(e?.message ?? e).split("\n")[0]}`);
  }
}

try {
  const page = await browser.newPage();
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(String(e)));
  await page.goto(`${isolated.url}/test/browser/index.html`);

  await test("page is cross-origin isolated (SharedArrayBuffer available)", page,
    () => self.crossOriginIsolated === true && typeof SharedArrayBuffer === "function" || `crossOriginIsolated=${self.crossOriginIsolated}`);

  // One VM shared by the emulator tests (boot once, like an app would).
  await test("NanoVM boots from bytes and runs BusyBox", page, async () => {
    const { NanoVM } = await import("/runners/riscv/host/nanovm.mjs");
    const [wasm, bb] = await Promise.all(["/wasm/nano.wasm", "/runners/riscv/images/busybox"].map((u) => fetch(u).then((r) => r.arrayBuffer())));
    const vm = await NanoVM.create({ ramMB: 256, wasm: new Uint8Array(wasm) });
    vm.addFile("/bin/busybox", new Uint8Array(bb), 0o755);
    self.__vm = vm;
    const r = await vm.run("echo hello-browser", { maxSteps: 400_000_000 });
    return r.exitCode === 0 && r.stdout.includes("hello-browser") || JSON.stringify(r);
  });

  await test("fork/exec pipelines and files in the guest", page, async () => {
    const vm = self.__vm;
    vm.addFile("/tmp/p.sh", "echo abc | tr a-c x-z\nls /bin | head -3 > /tmp/o\nwc -l < /tmp/o\n");
    const r = await vm.run("sh /tmp/p.sh", { maxSteps: 1_000_000_000 });
    return r.exitCode === 0 && /xyz\n\s*3\n/.test(r.stdout) || JSON.stringify(r.stdout);
  });

  // WS-4 Stage A in a browser: every fork is a new instance on its own shared
  // WebAssembly.Memory, so the page holds several at once.
  await test("concurrent processes (fork: instances): yes | head -1, a job + wait", page, async () => {
    const { NanoVM } = await import("/runners/riscv/host/nanovm.mjs");
    const [wasm, bb] = await Promise.all(["/wasm/nano.wasm", "/runners/riscv/images/busybox"].map((u) => fetch(u).then((r) => r.arrayBuffer())));
    const vm = await NanoVM.create({ ramMB: 256, wasm: new Uint8Array(wasm), fork: "instances" });
    vm.addFile("/bin/busybox", new Uint8Array(bb), 0o755);
    vm.addFile("/tmp/i.sh", "yes | busybox head -1\nbusybox sleep 0.2 & echo started; wait; echo done\nbusybox seq 1 2000 | busybox grep 7 | busybox wc -l\n");
    const r = await vm.run("busybox sh /tmp/i.sh", { maxSteps: 4_000_000_000 });
    return r.exitCode === 0 && /^y\nstarted\ndone\n\s*542\n$/.test(r.stdout) || JSON.stringify(r.stdout);
  });

  // Stage B: forked processes in Workers (new Worker(new URL("./vm-worker.mjs", …))).
  await test("parallel processes (Workers): concurrent pipelines, yes | head", page, async () => {
    const { NanoVM } = await import("/runners/riscv/host/nanovm.mjs");
    const [wasm, bb] = await Promise.all(["/wasm/nano.wasm", "/runners/riscv/images/busybox"].map((u) => fetch(u).then((r) => r.arrayBuffer())));
    const vm = await NanoVM.create({ ramMB: 256, wasm: new Uint8Array(wasm), parallel: true });
    vm.addFile("/bin/busybox", new Uint8Array(bb), 0o755);
    vm.addFile("/tmp/w.sh", "(busybox seq 1 2000 | busybox wc -l > /tmp/a) & (busybox seq 1 3000 | busybox wc -l > /tmp/b) & wait\nbusybox cat /tmp/a /tmp/b\nyes | busybox head -1\n");
    const r = await vm.run("busybox sh /tmp/w.sh", { maxSteps: 4_000_000_000 });
    vm.destroy();
    return r.exitCode === 0 && /^\s*2000\n\s*3000\ny\n$/.test(r.stdout) || JSON.stringify(r.stdout);
  });

  await test("guest crash reports a signal, the VM stays usable", page, async () => {
    const vm = self.__vm;
    vm.addFile("/tmp/c.sh", "kill -SEGV $$\n");
    const r1 = await vm.run("sh /tmp/c.sh", { maxSteps: 400_000_000 });
    const r2 = await vm.run("echo still-alive", { maxSteps: 400_000_000 });
    return r1.exitCode === 139 && r2.stdout.includes("still-alive") || JSON.stringify([r1.exitCode, r2.stdout]);
  });

  await test("virtual server: a 64 KiB request round-trips", page, async () => {
    const vm = self.__vm;
    vm.addFile("/bin/vserver_echo", new Uint8Array(await fetch("/test/vserver_echo.elf").then((r) => r.arrayBuffer())), 0o755);
    vm.addFile("/tmp/v.sh", "exec /bin/vserver_echo\n");
    const run = vm.run("sh /tmp/v.sh", { maxSteps: 4_000_000_000 });
    const post = `POST /u HTTP/1.0\r\nContent-Length: 65536\r\n\r\n${"x".repeat(65536)}`;
    let resp = null;
    for (let i = 0; i < 200 && !resp; i++) {
      try { resp = await vm.virtualServer.injectConnection(8090, post); }
      catch (e) { if (!/no server on port/.test(e.message)) throw e; await new Promise((r) => setTimeout(r, 50)); }
    }
    vm.cancelRun();
    await run;
    const text = new TextDecoder().decode(resp);
    return text.endsWith(String(post.length)) || text.slice(0, 120);
  });

  await test("wasm tier: a wasip1 app (rg --files) runs in a worker", page, async () => {
    const { Kernel } = await import("/kernel/index.mjs");
    const { runWasm } = await import("/runners/wasm/src/wasm-runtime.mjs");
    const k = new Kernel();
    k.vfs.mkdir("/proj", 0o755);
    k.vfs.rootMem.createFile("/proj/a.txt", "a");
    k.vfs.rootMem.createFile("/proj/b.md", "b");
    const bytes = new Uint8Array(await fetch("/apps/core/rg.wasm").then((r) => r.arrayBuffer()));
    const r = await runWasm(k, { wasmBytes: bytes, argv: ["rg", "--files"], cwd: "/proj", timeoutMs: 60_000 });
    const files = r.stdout.trim().split("\n").map((p) => p.split("/").pop()).sort().join(",");
    return r.exitCode === 0 && files === "a.txt,b.md" || JSON.stringify([r.exitCode, r.stdout, r.stderr]);
  });

  await test("Boa: a sandboxed script runs and sees only what it was given", page, async () => {
    const { NanoVM } = await import("/runners/riscv/host/nanovm.mjs");
    const [wasm, boa] = await Promise.all(["/wasm/nano.wasm", "/wasm/boa.wasm"].map((u) => fetch(u).then((r) => r.arrayBuffer())));
    const { Kernel } = await import("/kernel/index.mjs");
    const { registerBoaScripting } = await import("/runners/boa/host/boa.mjs");
    const kernel = new Kernel();
    registerBoaScripting(kernel);
    const vm = await NanoVM.create({ ramMB: 256, wasm: new Uint8Array(wasm), boaWasm: new Uint8Array(boa), kernel });
    vm.addFile("/data/x.txt", "from-memfs\n");
    const v = await vm.script(`nano.fs.readText("/data/x.txt").trim() + ":" + (1 + 2)`, { expose: { fs: "readonly" } });
    let denied = false;
    try { await vm.script(`nano.run("echo x")`, { expose: { fs: "readonly" } }); } catch { denied = true; }
    return v === "from-memfs:3" && denied || JSON.stringify([v, denied]);
  });

  if (pageErrors.length) { failed++; record("no uncaught page errors", "failed"); console.error(`  FAIL: uncaught page errors — ${pageErrors.slice(0, 3).join(" | ")}`); }
  await page.close();

  // KernelVfs.persist() on the real OPFS: a file the guest writes survives
  // into a fresh kernel (a reload, as far as the VFS can tell). OPFS needs a
  // real profile: WebKit refuses it in an ephemeral context (what newPage()
  // gives), as Safari does in Private Browsing.
  const profileDir = mkdtempSync(join(tmpdir(), "nano-e2e-profile-"));
  const profile = await pw[engine].launchPersistentContext(profileDir, launchOpts);
  try {
    const pp = await profile.newPage();
    await pp.goto(`${isolated.url}/test/browser/index.html`);
    await test("persist: a guest-written file survives in OPFS", pp, async () => {
      const { NanoVM } = await import("/runners/riscv/host/nanovm.mjs");
      const { Kernel } = await import("/kernel/index.mjs");
      const root = await navigator.storage.getDirectory();
      const key = "nano-e2e-" + Math.random().toString(36).slice(2);
      try {
        const [wasm, bb] = await Promise.all(["/wasm/nano.wasm", "/runners/riscv/images/busybox"].map((u) => fetch(u).then((r) => r.arrayBuffer())));
        const k1 = new Kernel();
        const p1 = await k1.vfs.persist("/data", { root, key });
        const vm = await NanoVM.create({ ramMB: 256, wasm: new Uint8Array(wasm), kernel: k1 });
        vm.addFile("/bin/busybox", new Uint8Array(bb), 0o755);
        vm.addFile("/tmp/w.sh", "echo from-the-guest > /data/g.txt\nmkdir -p /data/sub && echo nested > /data/sub/n.txt\n");
        const r = await vm.run("sh /tmp/w.sh", { maxSteps: 1_000_000_000 });
        if (r.exitCode !== 0) return "guest write failed: " + JSON.stringify(r);
        await p1.close();
        const k2 = new Kernel();
        const p2 = await k2.vfs.persist("/data", { root, key });
        const read = (path) => { const n = k2.vfs.rootMem.resolve(path); return n ? new TextDecoder().decode(n.data.subarray(0, n.size)) : null; };
        const got = [p2.loaded, read("/data/g.txt"), read("/data/sub/n.txt")];
        await p2.close();
        return JSON.stringify(got) === JSON.stringify([true, "from-the-guest\n", "nested\n"]) || JSON.stringify(got);
      } finally {
        await root.removeEntry(key, { recursive: true }).catch(() => {});
      }
    });
  } finally {
    await profile.close();
    rmSync(profileDir, { recursive: true, force: true });
  }

  // Without COOP/COEP there is no SharedArrayBuffer. Chromium still allows
  // shared wasm memory, so the emulator itself must keep working; the worker
  // tiers must fail with an error that names the fix.
  const bare = await browser.newPage();
  const warnings = [];
  bare.on("console", (m) => { if (m.type() === "warning") warnings.push(m.text()); });
  await bare.goto(`${plain.url}/test/browser/index.html`);
  await test("non-isolated page: the emulator runs and warns about worker tiers", bare, async () => {
    const { NanoVM } = await import("/runners/riscv/host/nanovm.mjs");
    const [wasm, bb] = await Promise.all(["/wasm/nano.wasm", "/runners/riscv/images/busybox"].map((u) => fetch(u).then((r) => r.arrayBuffer())));
    try {
      const vm = await NanoVM.create({ ramMB: 256, wasm: new Uint8Array(wasm) });
      vm.addFile("/bin/busybox", new Uint8Array(bb), 0o755);
      const r = await vm.run("echo ok", { maxSteps: 400_000_000 });
      self.__nanoBareRan = true;
      return r.stdout.includes("ok") || JSON.stringify(r);
    } catch (e) {
      self.__nanoBareRan = false;
      // Browsers that refuse shared memory outright must say why.
      return /cross-origin|COOP|COEP/i.test(String(e?.message)) || `unhelpful error: ${e?.message}`;
    }
  });
  await test("non-isolated page: a worker tier fails with an actionable error", bare, async () => {
    const { Kernel } = await import("/kernel/index.mjs");
    const { runWasm } = await import("/runners/wasm/src/wasm-runtime.mjs");
    const bytes = new Uint8Array(await fetch("/apps/core/rg.wasm").then((r) => r.arrayBuffer()));
    try { await runWasm(new Kernel(), { wasmBytes: bytes, argv: ["rg", "--version"] }); return "ran a worker tier without SharedArrayBuffer"; }
    catch (e) { return /Cross-Origin-Opener-Policy/.test(String(e?.message)) || `unhelpful error: ${e?.message}`; }
  });
  // Only a browser that let the emulator run without isolation must warn.
  const ranBare = await bare.evaluate(() => typeof self.__nanoBareRan === "boolean" ? self.__nanoBareRan : null);
  const W = "non-isolated page logs the isolation warning";
  if (ranBare && !warnings.some((w) => /cross-origin isolated/.test(w))) { failed++; record(W, "failed"); console.error(`  FAIL: ${W} (${warnings.length} warnings)`); }
  else { passed++; record(W, "passed"); console.log(`  PASS: ${W}${ranBare ? "" : " (n/a: shared memory refused)"}`); }
  await bare.close();
} finally {
  await browser.close();
  isolated.server.close();
  plain.server.close();
}
console.log(`\n=== browser e2e (${engine}): ${passed} passed, ${failed} failed ===`);
process.exit(failed ? 1 : 0);
