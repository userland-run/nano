#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// Dynamically linked programs (v1.0 WS-3e): the Alpine Linux riscv64
// minirootfs — a musl userland where every binary is a PIE with
// PT_INTERP=/lib/ld-musl-riscv64.so.1 — loaded into the VFS and run through
// the shipped host. Fetch it with test/alpine/fetch.sh (SKIPs, 77, without).

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const rootfs = join(here, "alpine", ".cache", "alpine-minirootfs-3.21.10-riscv64.tar.gz");
const wasmPath = process.env.NANOVM_WASM || join(root, "wasm/nano.wasm");
if (!existsSync(rootfs)) { console.log("  SKIP: Alpine rootfs not fetched (bash test/alpine/fetch.sh)"); process.exit(77); }
if (!existsSync(wasmPath)) { console.log("  SKIP: no wasm/nano.wasm"); process.exit(77); }
const { NanoVM } = await import("../runners/riscv/host/nanovm.mjs");

let passed = 0, failed = 0, current = "";
const check = (cond, msg) => { if (cond) return true; failed++; console.error(`  FAIL: ${current} — ${msg}`); return false; };
async function test(name, fn) {
  current = name;
  const before = failed;
  try { await fn(); } catch (e) { failed++; console.error(`  FAIL: ${name} — threw ${e?.stack ?? e}`); }
  if (failed === before) { passed++; console.log(`  PASS: ${name}`); }
}

const vm = await NanoVM.create({ ramMB: 256, wasm: readFileSync(wasmPath) });
await vm.loadTarGz(readFileSync(rootfs));
const busybox = vm._readElfFromVfs("/bin/busybox");
const run = (argv) => vm._execute(busybox, argv, [], { maxSteps: 4_000_000_000 });
const sh = (script) => run(["sh", "-c", script]);

await test("Alpine's busybox is a PIE with a PT_INTERP interpreter", async () => {
  const dv = new DataView(busybox.buffer, busybox.byteOffset, busybox.byteLength);
  check(dv.getUint16(16, true) === 3, "ET_DYN");
  const { elfInterp } = await import("../runners/riscv/host/elf-check.mjs");
  check(elfInterp(busybox) === "/lib/ld-musl-riscv64.so.1", `interp ${elfInterp(busybox)}`);
});

await test("a dynamic program runs (ld-musl loads, relocates, starts it)", async () => {
  const r = await run(["busybox", "echo", "hello-from-alpine"]);
  check(r.exitCode === 0 && r.stdout === "hello-from-alpine\n", JSON.stringify(r));
});

await test("a dynamic shell forks and execs dynamic programs, with pipes and exit codes", async () => {
  const r = await sh("grep PRETTY_NAME /etc/os-release; ls /bin | wc -l; echo abc | tr a-c x-z; uname -m; sh -c 'exit 3'; echo rc=$?");
  check(r.stdout.includes('PRETTY_NAME="Alpine Linux v3.21"\n'), `os-release (${JSON.stringify(r.stdout)})`);
  check(/\n\s*\d{2,}\n/.test(r.stdout), "ls | wc -l counted the applet links");
  check(r.stdout.includes("xyz\nriscv64\nrc=3\n"), `pipeline, uname, exit code (${JSON.stringify(r.stdout)})`);
});

await test("apk-tools runs: a program with several shared libraries (libapk, libcrypto, libssl, libz)", async () => {
  const r = await sh("/sbin/apk --version; /sbin/apk info 2>/dev/null | grep -c .");
  check(/^apk-tools 2\.\d+\.\d+, compiled for riscv64\.\n/.test(r.stdout), JSON.stringify(r.stdout));
  check(/\n(1[0-9]|[2-9][0-9])\n$/.test(r.stdout), `installed packages listed (${JSON.stringify(r.stdout)})`);
});

await test("execve of a dynamic program whose interpreter is missing is ENOENT", async () => {
  // Same bytes, interpreter path pointing nowhere (same length, so the image is otherwise intact).
  const off = busybox.indexOf(0x2f, 0x270); // "/lib/ld-musl…" at PT_INTERP's offset
  const patched = busybox.slice();
  patched.set(new TextEncoder().encode("/nop/ld-musl-riscv64.so.1"), off);
  vm.addFile("/tmp/ld-gone", patched, 0o755);
  const r = await sh("/tmp/ld-gone echo x 2>&1; echo rc=$?");
  check(/rc=127\n$/.test(r.stdout), `the shell reports not-found (${JSON.stringify(r.stdout)})`);
});

console.log(`\n=== Alpine (dynamically linked musl): ${passed} passed, ${failed} failed ===`);
process.exit(failed ? 1 : 0);
