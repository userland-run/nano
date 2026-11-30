// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// WS-4 Stage A: concurrent guest processes (fork: "instances",
// docs/concurrency.md). Each fork is a new wasm instance; a scheduler runs
// them in turn; pipes are bounded (64 KiB) and block; wait4 waits. These
// cases can't pass under serialized fork (yes | head never terminates).

import { readFileSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const wasmPath = process.env.NANOVM_WASM || resolve(root, "wasm/nano.wasm");
const bbPath = resolve(root, "runners/riscv/images/busybox");
if (!existsSync(wasmPath) || !existsSync(bbPath) || readFileSync(bbPath).subarray(0, 4).toString("latin1") !== "\x7fELF") {
  console.log("SKIP: needs wasm/nano.wasm and the BusyBox image (git lfs pull)");
  process.exit(77);
}
const { NanoVM } = await import("../runners/riscv/host/nanovm.mjs");

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  PASS: ${name}`); }
  catch (e) { failed++; console.log(`  FAIL: ${name} - ${e.message}`); }
}
const eq = (a, b, what) => { if (a !== b) throw new Error(`${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };

const vm = await NanoVM.create({ ramMB: 512, wasm: readFileSync(wasmPath), fork: "instances" });
vm.addFile("/bin/busybox", new Uint8Array(readFileSync(bbPath)), 0o755);
await vm.run("busybox --install -s /bin", { maxSteps: 400_000_000 });

/** Run a shell script; fail if it takes longer than `ms` (a hang under serialized fork). */
async function sh(script, ms = 30000) {
  vm.addFile("/tmp/case.sh", script + "\n", 0o755);
  let timer;
  const r = await Promise.race([
    vm.run("sh /tmp/case.sh", { maxSteps: 8_000_000_000 }),
    new Promise((_, rej) => { timer = setTimeout(() => { vm.cancelRun(); rej(new Error(`no result in ${ms} ms`)); }, ms); }),
  ]);
  clearTimeout(timer);
  return { code: r.exitCode, out: r.stdout };
}

await test("yes | head -1 terminates (head exits, yes dies of SIGPIPE)", async () => {
  const { code, out } = await sh("yes | head -1");
  eq(out, "y\n", "output (no 'Broken pipe': SIGPIPE is delivered before yes runs on)");
  eq(code, 0, "exit code");
});

await test("a 3-stage pipeline runs its stages concurrently", async () => {
  const { out } = await sh("seq 1 2000 | grep 7 | wc -l");
  eq(out.trim(), "542", "numbers in 1..2000 containing a 7");
});

await test("1 MB through a 64 KiB pipe (the writer parks while it's full)", async () => {
  const { out } = await sh("head -c 1000000 /dev/zero | wc -c");
  eq(out.trim(), "1000000", "bytes");
});

await test("seq 100000 | tail -1", async () => {
  const { out } = await sh("seq 100000 | tail -1");
  eq(out.trim(), "100000", "last line");
});

await test("a background job runs while the shell goes on; wait collects it", async () => {
  const { out } = await sh("sleep 0.3 & echo started; wait; echo done");
  eq(out, "started\ndone\n", "output order");
});

await test("a child's exit status reaches wait (sh -c 'exit 3')", async () => {
  const { out } = await sh("sh -c 'exit 3'; echo rc=$?");
  eq(out.trim(), "rc=3", "status");
});

await test("kill reaches a running child; wait reports 128+SIGTERM", async () => {
  // ash prints "Terminated" when the child dies while it's in `wait` (Linux,
  // parallel); when the child is scheduled first and dies before the wait,
  // ash has already reaped it and prints only the status. Both are legal.
  const { out } = await sh("sleep 5 & p=$!; kill $p; wait $p; echo rc=$?", 20000);
  const lines = out.trim().split("\n");
  eq(lines.at(-1), "rc=143", "status");
  if (lines.length > 1) eq(lines.slice(0, -1).join("|"), "Terminated", "job message");
});

await test("writer and reader interleave ((echo a; sleep; echo b) | cat)", async () => {
  const { out } = await sh("(echo a; sleep 0.1; echo b) | cat");
  eq(out, "a\nb\n", "output");
});

await test("a read loop waits for a slow writer (poll blocks until the pipe has data)", async () => {
  // BusyBox's read builtin polls before each byte; a poll that came back at
  // once on an empty pipe ended the loop at "a".
  const { out } = await sh("(echo a; sleep 0.2; echo b) | while read l; do echo got $l; done");
  eq(out, "got a\ngot b\n", "both lines");
});

await test("a read loop over a busy pipeline counts every line, run after run", async () => {
  for (let k = 0; k < 3; k++) {
    const { out } = await sh("(i=0; while [ $i -lt 2000 ]; do i=$((i+1)); echo $i; done) | (n=0; while read l; do n=$((n+1)); done; echo $n)");
    eq(out, "2000\n", `run ${k + 1}`);
  }
});

await test("two background pipelines don't share a pipe (per-process pipe ids)", async () => {
  // Each subshell is its own instance with a copy of the parent's pipe-id
  // counter; both used to create the same id and share one host buffer.
  const { out } = await sh("(seq 1 2000 | wc -l > /tmp/pa) & (seq 1 3000 | wc -l > /tmp/pb) & wait; cat /tmp/pa /tmp/pb");
  eq(out.trim().split("\n").map((l) => l.trim()).join(","), "2000,3000", "line counts");
});

// A guard against a pathological slowdown, not a benchmark: 0.4 s on an M3,
// 6.5 s under serialized fork. Coverage instrumentation (c8) is far slower.
await test("flock: a waiter blocks until the holder lets go; -n reports a held lock", async () => {
  const { out } = await sh("(flock -x 9; sleep 0.3; echo holder-done) 9>/tmp/l & sleep 0.1; flock -x /tmp/l -c 'echo waiter-got'; wait; " +
    "flock -n /tmp/l2 -c 'flock -n /tmp/l2 -c \"echo inner\" || echo busy'");
  eq(out, "holder-done\nwaiter-got\nbusy\n", "lock order");
});

await test("without working Workers, processes run on the main thread (one warning, no hang)", async () => {
  // A bundle without vm-worker.mjs, a CSP, or shared memory that can't be posted:
  // the Worker can't be spawned, or the attach can't be sent.
  const failures = {
    spawn() { throw new Error("no Worker here"); },
    post() {
      return { handle: { postMessage() { throw new Error("DataCloneError"); }, ref() {}, unref() {}, terminate() {}, onMessage() {}, onError() {} }, pending: new Map() };
    },
  };
  for (const [how, take] of Object.entries(failures)) {
    const v = await NanoVM.create({ ramMB: 256, wasm: readFileSync(wasmPath), fork: "instances", parallel: true });
    v.addFile("/bin/busybox", new Uint8Array(readFileSync(bbPath)), 0o755);
    await v.run("busybox --install -s /bin", { maxSteps: 400_000_000 });
    v._takeWorker = take;
    const warned = [];
    const warn = console.warn;
    console.warn = (m) => warned.push(String(m));
    try {
      v.addFile("/tmp/c.sh", "seq 500 | (n=0; while read l; do n=$((n+1)); done; echo $n) | cat\n", 0o755);
      const r = await Promise.race([v.run("sh /tmp/c.sh", { maxSteps: 8_000_000_000 }), new Promise((_, rej) => setTimeout(() => rej(new Error("hung")), 30000))]);
      eq(r.stdout, "500\n", `${how}: output`);
      eq(warned.filter((m) => /parallel processes unavailable/.test(m)).length, 1, `${how}: one warning`);
    } finally {
      console.warn = warn;
      v.destroy();
    }
  }
});

await test("fork+exec is fast (50 x /bin/true)", async () => {
  const budget = process.env.NODE_V8_COVERAGE ? 30000 : 10000;
  const t0 = Date.now();
  const { out } = await sh("i=0; while [ $i -lt 50 ]; do /bin/true; i=$((i+1)); done; echo done", 60000);
  eq(out.trim(), "done", "output");
  const ms = Date.now() - t0;
  if (ms > budget) throw new Error(`took ${ms} ms (budget ${budget})`);
});

console.log(`\n=== concurrency (fork: "instances"): ${passed} passed, ${failed} failed ===`);
process.exit(failed ? 1 : 0);
