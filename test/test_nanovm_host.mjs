#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

/**
 * Shipped-host regression tests: real BusyBox driven through the SAME host the
 * browser/SDK uses (runners/riscv/host/nanovm.mjs + the kernel MemFS), not the
 * test-only run.mjs harness. Covers the fd / path / fork semantics that only the
 * shipped host implements (serialized fork, pipes, shared open-file
 * descriptions):
 *   - "." / ".." / symlinked-directory paths in create/mkdir/unlink/rename/chdir
 *   - `cmd >f 2>&1` and `{ a; b; } >f` share one file offset (dup + fork)
 *   - a forked child closing an inherited fd doesn't close the parent's file
 *   - fork → execve(other ELF) → parent resumes correctly
 *   - rename of a directory into its own subtree is refused (EINVAL)
 *   - paths longer than 255 bytes are not truncated
 *
 * Needs wasm/nano.wasm + runners/riscv/images/busybox (skips otherwise).
 * Usage: node test/test_nanovm_host.mjs
 */
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const wasmPath = process.env.NANOVM_WASM || join(root, "wasm", "nano.wasm");
const busyboxPath = join(root, "runners", "riscv", "images", "busybox");
const helloPath = join(here, "hello.elf");

if (!existsSync(wasmPath) || !existsSync(busyboxPath)) {
  console.log("  SKIP: shipped-host tests (need wasm/nano.wasm + runners/riscv/images/busybox)");
  process.exit(77); // SKIP
}

const { NanoVM } = await import("../runners/riscv/host/nanovm.mjs");

let passed = 0;
let failed = 0;
let current = "";

function assert(cond, msg) {
  if (!cond) {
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
      console.log(`  PASS: ${name}`);
    }
  } catch (e) {
    console.error(`  FAIL: ${name} - ${e.stack || e.message}`);
    failed++;
  }
}

const vm = await NanoVM.create({ ramMB: 256, wasm: readFileSync(wasmPath) });
// The minimal build embeds no busybox: install it into the VFS like the catalog does.
vm.addFile("/bin/busybox", readFileSync(busyboxPath), 0o755);
const memfs = vm._memfs;

/** Run a shell script through `sh <file>` (run() splits its command on spaces). */
async function sh(script) {
  vm.addFile("/tmp/__t.sh", script + "\n");
  const r = await vm.run("sh /tmp/__t.sh", { maxSteps: 400_000_000 });
  return { code: r.exitCode, out: r.stdout };
}

const fileText = (p) => vm.readFileString(p);

await test("'..', '.', and symlinked-dir paths in mkdir/create/rename/unlink/cd", async () => {
  // (symlinkat isn't a guest syscall yet — plant the directory symlink host-side)
  memfs.createDir("/tmp/p/a/c");
  memfs.unlink("/tmp/p/a/c", 0x200);
  memfs.createSymlink("/tmp/p/lnk", "/tmp/p/a/c");
  const { code, out } = await sh([
    "mkdir -p /tmp/p/a/b",
    "cd /tmp/p/a/b",
    "mkdir ../c",              // mkdirat(AT_FDCWD, "../c") relative to the cwd
    "echo hi > ./../c/f",      // O_CREAT through "." and ".."
    "mv ../c/f ../../moved",   // rename with ".." on both sides
    "echo z > /tmp/p/lnk/via", // create inside a symlinked directory
    "mkdir /tmp/p/lnk/sub",    // mkdir inside a symlinked directory
    "rm ../../moved",          // unlink with ".."
    "cd ../c && pwd",          // chdir with ".." → canonical cwd
    "cd /tmp/p/lnk && pwd -P", // chdir through a symlink → physical cwd
    "cd /nonexistent 2>/dev/null || echo cd-enoent",
    "cd /test/hello.txt 2>/dev/null || echo cd-enotdir",
  ].join("\n"));
  assertEqual(code, 0, "script exit code");
  assert(out.includes("/tmp/p/a/c\n"), `cd ../c → /tmp/p/a/c (out=${JSON.stringify(out)})`);
  assert(out.split("\n").filter((l) => l === "/tmp/p/a/c").length === 2, "pwd -P through the symlink is physical");
  assert(out.includes("cd-enoent"), "chdir to a missing dir fails");
  assert(out.includes("cd-enotdir"), "chdir to a file fails");
  assertEqual(fileText("/tmp/p/a/c/via"), "z\n", "file created through the symlinked dir");
  assert(memfs.resolve("/tmp/p/a/c/sub")?.isDir, "dir created through the symlinked dir");
  assertEqual(memfs.resolve("/tmp/p/moved"), null, "unlink through '..' removed the file");
  assertEqual(memfs.resolve("/tmp/p/a/c/f"), null, "rename moved the file away");
});

await test("`cmd >f 2>&1` shares one offset between stdout and stderr", async () => {
  const { code } = await sh("ls /test /missing-dir > /tmp/o1 2>&1; true");
  assertEqual(code, 0, "exit code");
  const t = fileText("/tmp/o1") || "";
  assert(t.includes("hello.txt") && t.includes("nums.txt"), `stdout kept (${JSON.stringify(t)})`);
  assert(/missing-dir/.test(t), `stderr kept, not overwritten (${JSON.stringify(t)})`);
});

await test("`{ ls; echo done; } > out` — forked child and parent append", async () => {
  await sh("{ ls /test; echo done; } > /tmp/o2");
  assertEqual(fileText("/tmp/o2"), "hello.txt\nnums.txt\ndone\n", "group output in order");
  await sh("{ echo one; echo two; } > /tmp/o3; echo three >> /tmp/o3");
  assertEqual(fileText("/tmp/o3"), "one\ntwo\nthree\n", "builtin group + O_APPEND");
});

await test("a forked child closing an inherited fd keeps the parent's file open", async () => {
  const { out } = await sh([
    "exec 3>/tmp/o4",
    "echo a >&3",
    "( exec 3>&- )",            // subshell (fork) closes ITS copy of fd 3
    "echo b >&3 || echo write-failed",
    "exec 3>&-",
  ].join("\n"));
  assert(!out.includes("write-failed"), `parent fd 3 still writable (out=${JSON.stringify(out)})`);
  assertEqual(fileText("/tmp/o4"), "a\nb\n", "both writes landed at the shared offset");
  // Every description is released once the processes are gone.
  assertEqual(memfs.openFiles.size, 0, "no leaked open-file descriptions");
});

/**
 * A minimal static RV64 ELF whose entry point is `pc`: `li a0, 42; li a7, 93;
 * ecall` (exit 42). Mapped so its code sits at exactly `pc`.
 */
function probeElf(pc) {
  const code = [0x02a00513, 0x05d00893, 0x00000073];
  let base = Math.floor(pc / 4096) * 4096;
  if (pc - base < 120) base -= 4096; // keep the ELF + program headers below the code
  const fileSize = pc - base + code.length * 4;
  const b = new Uint8Array(fileSize);
  const dv = new DataView(b.buffer);
  b.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);     // ELF64, little-endian, v1
  dv.setUint16(16, 2, true);                      // ET_EXEC
  dv.setUint16(18, 0xf3, true);                   // EM_RISCV
  dv.setUint32(20, 1, true);
  dv.setBigUint64(24, BigInt(pc), true);          // e_entry
  dv.setBigUint64(32, 64n, true);                 // e_phoff
  dv.setUint16(52, 64, true);                     // e_ehsize
  dv.setUint16(54, 56, true);                     // e_phentsize
  dv.setUint16(56, 1, true);                      // e_phnum
  dv.setUint32(64, 1, true);                      // PT_LOAD
  dv.setUint32(68, 5, true);                      // R+X
  dv.setBigUint64(72, 0n, true);                  // p_offset
  dv.setBigUint64(80, BigInt(base), true);        // p_vaddr
  dv.setBigUint64(88, BigInt(base), true);        // p_paddr
  dv.setBigUint64(96, BigInt(fileSize), true);    // p_filesz
  dv.setBigUint64(104, BigInt(fileSize), true);   // p_memsz
  dv.setBigUint64(112, 4096n, true);              // p_align
  code.forEach((w, i) => dv.setUint32(pc - base + i * 4, w, true));
  return b;
}

await test("chmod makes a generated file executable", async () => {
  vm.addFile("/tmp/chmod-probe", probeElf(0x10100), 0o644);
  const { code } = await sh("cd /tmp && chmod u+x chmod-probe && ./chmod-probe");
  assertEqual(code, 42, "execution after chmod");
  assertEqual(memfs.resolve("/tmp/chmod-probe").mode & 0o777, 0o744, "mode after chmod");
});

await test("fork → execve(other image at the parent's resume pc) → parent resumes its own code", async () => {
  // Serialized fork only: it hooks _forkSnapshot, and the hazard (a child's
  // decoded blocks left in the parent's instance) can't occur when the child
  // is its own instance (fork: "instances").
  if (vm._forkMode !== "serialized") return;
  // The child execs an image whose code lives at the exact pc the parent
  // resumes at after clone(). Decoded blocks are keyed by address, so unless
  // the block cache is dropped when the parent is restored, the parent would
  // run the CHILD's cached block there (exit 42) instead of its own code.
  const origSnap = vm._forkSnapshot.bind(vm);
  let armed = true;
  vm._forkSnapshot = () => {
    const snap = origSnap();
    if (armed) {
      armed = false;
      const pc = Number(new DataView(snap.vmStruct.buffer, snap.vmStruct.byteOffset).getBigUint64(256, true));
      vm.addFile("/bin/probe", probeElf(pc), 0o755);
    }
    return snap;
  };
  try {
    const { code, out } = await sh("/bin/probe\necho back-$?\n/bin/probe\necho again-$?");
    assert(out.includes("back-42\n") && out.includes("again-42\n"), `parent resumed after each child (out=${JSON.stringify(out)})`);
    assertEqual(code, 0, "parent exit code (not the child's 42)");
  } finally {
    vm._forkSnapshot = origSnap;
  }
});

await test("fork → execve(another ELF) → parent resumes", async () => {
  if (!existsSync(helloPath)) { console.log("    (skipped: test/hello.elf missing)"); return; }
  vm.addFile("/bin/hello", readFileSync(helloPath), 0o755);
  const { code, out } = await sh([
    "/bin/hello", "echo back-$?",
    "/bin/hello", "x=$(echo sub)", "echo got-$x",
    "for i in 1 2 3; do ls /test >/dev/null; echo n$i; done",
    "echo end",
  ].join("\n"));
  assertEqual(code, 0, "exit code");
  assertEqual((out.match(/Hello from NanoVM/g) || []).length, 2, "child image ran twice");
  assert(out.includes("back-0\n") && out.includes("got-sub\n"), `parent resumed (out=${JSON.stringify(out)})`);
  assert(out.includes("n1\nn2\nn3\nend\n"), "loop of fork+exec completed");
});

/** Static RV64 ELF (one RX segment at 0x10000) from code words + trailing data. */
function rawElf(codeWords, data) {
  const base = 0x10000, codeOff = 0x100;
  const dataOff = codeOff + codeWords.length * 4;
  const b = new Uint8Array(dataOff + data.length);
  const dv = new DataView(b.buffer);
  b.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  dv.setUint16(16, 2, true); dv.setUint16(18, 0xf3, true); dv.setUint32(20, 1, true);
  dv.setBigUint64(24, BigInt(base + codeOff), true);
  dv.setBigUint64(32, 64n, true);
  dv.setUint16(52, 64, true); dv.setUint16(54, 56, true); dv.setUint16(56, 1, true);
  dv.setUint32(64, 1, true); dv.setUint32(68, 5, true);
  dv.setBigUint64(80, BigInt(base), true); dv.setBigUint64(88, BigInt(base), true);
  dv.setBigUint64(96, BigInt(b.length), true); dv.setBigUint64(104, BigInt(b.length), true);
  dv.setBigUint64(112, 4096n, true);
  codeWords.forEach((w, i) => dv.setUint32(codeOff + i * 4, w >>> 0, true));
  b.set(data, dataOff);
  return { bytes: b, dataAddr: base + dataOff };
}
// Tiny RV64 assembler for the handful of instructions the probes need.
const R = { zero: 0, a0: 10, a1: 11, a2: 12, a3: 13, a4: 14, a5: 15, a7: 17 };
const addi = (rd, rs, imm) => ((imm & 0xfff) << 20) | (rs << 15) | (rd << 7) | 0x13;
const li = (rd, v) => {
  if (v >= -2048 && v < 2048) return [addi(rd, 0, v)];
  const hi = (v + 0x800) >> 12;
  return [((hi & 0xfffff) << 12) | (rd << 7) | 0x37, addi(rd, rd, v - (hi << 12))];
};
const ECALL = 0x73;
const bne = (rs1, rs2, off) =>
  (((off >> 12) & 1) << 31) | (((off >> 5) & 0x3f) << 25) | (rs2 << 20) | (rs1 << 15) |
  (1 << 12) | (((off >> 1) & 0xf) << 8) | (((off >> 11) & 1) << 7) | 0x63;

await test("file-backed mmap is populated with the file's contents", async () => {
  const text = "mapped-from-file\n";
  vm.addFile("/tmp/mm.txt", text + "x".repeat(5000)); // spans two pages
  // open("/tmp/mm.txt") → mmap(0, 8192, PROT_READ, MAP_PRIVATE, fd, 0) →
  // write(1, map, len(text)) → write(1, map+4096, 4) → exit(0)
  const path = new TextEncoder().encode("/tmp/mm.txt\0");
  const build = (dataAddr) => [
    ...li(R.a0, -100), ...li(R.a1, dataAddr), ...li(R.a2, 0), ...li(R.a7, 56), ECALL,
    addi(R.a4, R.a0, 0),
    ...li(R.a0, 0), ...li(R.a1, 8192), ...li(R.a2, 1), ...li(R.a3, 2), ...li(R.a5, 0), ...li(R.a7, 222), ECALL,
    addi(R.a1, R.a0, 0), addi(R.a3, R.a0, 0),
    ...li(R.a0, 1), ...li(R.a2, text.length), ...li(R.a7, 64), ECALL,
    ...li(R.a0, 1), ...li(R.a1, 4096), 0x00d585b3 /* add a1, a1, a3 */, ...li(R.a2, 4), ...li(R.a7, 64), ECALL,
    ...li(R.a0, 0), ...li(R.a7, 93), ECALL,
  ];
  // Two passes: the data address depends on the code length.
  const probe = rawElf(build(0x10000), path);
  const elf = rawElf(build(probe.dataAddr), path);
  vm.addFile("/bin/mmprobe", elf.bytes, 0o755);
  const { code, out } = await sh("/bin/mmprobe");
  assertEqual(code, 0, "exit code");
  assertEqual(out, text + "xxxx", "mapping holds the file bytes (both pages)");
});

await test("munmap twice / MAP_FIXED never let two mappings share pages", async () => {
  const S1 = 9, S2 = 18, S3 = 19;
  const mv = (rd, rs) => addi(rd, rs, 0);
  const xor = (rd, a, b) => (b << 20) | (a << 15) | (4 << 12) | (rd << 7) | 0x33;
  const seqz = (rd, rs) => (1 << 20) | (rs << 15) | (3 << 12) | (rd << 7) | 0x13; // sltiu rd, rs, 1
  const mmap = (addr, flags) => [
    ...(addr === null ? li(R.a0, 0) : [mv(R.a0, addr)]), ...li(R.a1, 4096), ...li(R.a2, 3),
    ...li(R.a3, flags), ...li(R.a4, -1), ...li(R.a5, 0), ...li(R.a7, 222), ECALL,
  ];
  const munmap = (reg) => [mv(R.a0, reg), ...li(R.a1, 4096), ...li(R.a7, 215), ECALL];
  const exitEq = (reg) => [xor(R.a0, R.a0, reg), seqz(R.a0, R.a0), ...li(R.a7, 93), ECALL];
  const ANON = 0x22, FIXED = 0x32;
  // A, B (keeps A below the frontier); munmap(A) twice; C, D must differ.
  const dbl = [...mmap(null, ANON), mv(S1, R.a0), ...mmap(null, ANON), mv(S2, R.a0),
    ...munmap(S1), ...munmap(S1), ...mmap(null, ANON), mv(S3, R.a0), ...mmap(null, ANON), ...exitEq(S3)];
  // A, B; munmap(A); MAP_FIXED at A claims it; the next anonymous mmap must not get A.
  const fix = [...mmap(null, ANON), mv(S1, R.a0), ...mmap(null, ANON), mv(S2, R.a0),
    ...munmap(S1), ...mmap(S1, FIXED), ...mmap(null, ANON), ...exitEq(S1)];
  vm.addFile("/bin/mmdbl", rawElf(dbl, new Uint8Array(0)).bytes, 0o755);
  vm.addFile("/bin/mmfix", rawElf(fix, new Uint8Array(0)).bytes, 0o755);
  const { out } = await sh("/bin/mmdbl; echo dbl=$?; /bin/mmfix; echo fix=$?");
  assert(out.includes("dbl=0"), `double munmap → distinct mappings (out=${JSON.stringify(out)})`);
  assert(out.includes("fix=0"), `MAP_FIXED range not handed out again (out=${JSON.stringify(out)})`);
});

await test("serialized fork restores the parent's mmap free list", async () => {
  const savedAddr = 9; // s1
  const mmap = [
    ...li(R.a0, 0), ...li(R.a1, 4096), ...li(R.a2, 3), ...li(R.a3, 0x22),
    ...li(R.a4, -1), ...li(R.a5, 0), ...li(R.a7, 222), ECALL,
  ];
  const munmap = [addi(R.a0, savedAddr, 0), ...li(R.a1, 4096), ...li(R.a7, 215), ECALL];
  const fork = [
    ...li(R.a0, 17), ...li(R.a1, 0), ...li(R.a2, 0), ...li(R.a3, 0),
    ...li(R.a4, 0), ...li(R.a7, 220), ECALL,
  ];
  const exit = (code) => [...li(R.a0, code), ...li(R.a7, 93), ECALL];
  for (const parentFreesPage of [false, true]) {
    // Allocate two pages so freeing the first adds a hole below the frontier.
    // The child changes that hole in the opposite direction from the parent.
    const child = [...(parentFreesPage ? mmap : munmap), ...exit(0)];
    const samePage = exit(parentFreesPage ? 0 : 1);
    const differentPage = exit(parentFreesPage ? 1 : 0);
    const probe = [
      ...mmap, addi(savedAddr, R.a0, 0), ...mmap, ...(parentFreesPage ? munmap : []),
      ...fork, bne(R.a0, R.zero, (child.length + 1) * 4), ...child,
      ...mmap, bne(R.a0, savedAddr, (samePage.length + 1) * 4), ...samePage, ...differentPage,
    ];
    vm.addFile("/bin/forkmmap", rawElf(probe, new Uint8Array(0)).bytes, 0o755);
    const { code } = await sh("/bin/forkmmap");
    assertEqual(code, 0, parentFreesPage ? "parent reuses its freed page" : "parent keeps its live page");
  }
});

await test("vfork (clone CLONE_VM|CLONE_VFORK) runs the child first, then resumes the parent", async () => {
  const writeByte = (addr) => [...li(R.a0, 1), ...li(R.a1, addr), ...li(R.a2, 1), ...li(R.a7, 64), ECALL];
  const build = (data) => {
    const clone = [...li(R.a0, 0x4111), ...li(R.a1, 0), ...li(R.a2, 0), ...li(R.a3, 0), ...li(R.a4, 0), ...li(R.a7, 220), ECALL];
    const child = [...writeByte(data), ...li(R.a0, 0), ...li(R.a7, 93), ECALL];
    const parent = [...writeByte(data + 1), ...li(R.a0, 0), ...li(R.a7, 94), ECALL];
    return [...clone, bne(R.a0, R.zero, (child.length + 1) * 4), ...child, ...parent];
  };
  const data = new TextEncoder().encode("CP");
  const elf = rawElf(build(rawElf(build(0x10000), data).dataAddr), data);
  vm.addFile("/bin/vforkprobe", elf.bytes, 0o755);
  const { out } = await sh("/bin/vforkprobe; echo; echo rc=$?");
  assert(out.startsWith("CP\n"), `child output precedes parent's (out=${JSON.stringify(out)})`);
});

await test("a crashing child dies by SIGILL (exit 132, WIFSIGNALED) and the shell sees it", async () => {
  const crashPath = join(here, "sigill.elf");
  if (!existsSync(crashPath)) { console.log("    (skipped: test/sigill.elf missing)"); return; }
  vm.addFile("/bin/crash", readFileSync(crashPath), 0o755);
  const { code, out } = await sh(["/bin/crash", "echo rc-$?", "/bin/crash"].join("\n"));
  assert(out.includes("rc-132\n"), `$? after the crash is 128+SIGILL (out=${JSON.stringify(out)})`);
  assertEqual(code, 132, "script exits with the crashed command's status");
  // exec'd as the run's own process image: the run reports a signal death.
  vm.addFile("/tmp/__x.sh", "exec /bin/crash\n");
  const r = await vm.run("sh /tmp/__x.sh", { maxSteps: 400_000_000 });
  assertEqual(r.exitCode, 132, "exec'd crash: exit code");
  assertEqual(r.signal, 4, "exec'd crash: reports SIGILL");
});

await test("execve of an unloadable image fails with ENOEXEC and the caller survives", async () => {
  if (!existsSync(helloPath)) { console.log("    (skipped: test/hello.elf missing)"); return; }
  const good = readFileSync(helloPath);
  const mutate = (fn) => { const b = new Uint8Array(good); fn(new DataView(b.buffer)); return b; };
  // A PT_LOAD far outside guest RAM: elf.rs refuses it — but the old host only
  // found out after resetting the VM, so the caller was already destroyed
  // (it then ran garbage and died by SIGILL).
  const firstLoad = (d) => { let ph = Number(d.getBigUint64(32, true)); while (d.getUint32(ph, true) !== 1) ph += 56; return ph; };
  vm.addFile("/tmp/far.elf", mutate((d) => d.setBigUint64(firstLoad(d) + 16, 0x7fff_0000_0000n, true)), 0o755);
  vm.addFile("/tmp/x86.elf", mutate((d) => d.setUint16(18, 62, true)), 0o755); // EM_X86_64
  const { code, out } = await sh([
    "/tmp/far.elf 2>/dev/null; echo far-rc-$?",
    "/tmp/x86.elf 2>/dev/null; echo x86-rc-$?",
    "echo survived",
  ].join("\n"));
  assert(out.includes("survived\n"), `the shell outlives both failed execs (out=${JSON.stringify(out)})`);
  assert(/far-rc-\d+/.test(out) && /x86-rc-\d+/.test(out), `both report a status (out=${JSON.stringify(out)})`);
  assertEqual(code, 0, "script exit code");
  // exec in place (no fork in between): the shell itself gets the error back.
  vm.addFile("/tmp/__x.sh", "exec /tmp/far.elf\necho not-reached\n");
  const r = await vm.run("sh /tmp/__x.sh", { maxSteps: 400_000_000 });
  assertEqual(r.exitCode, 126, "a failed exec ends the shell with 126, not a crash");
  assertEqual(r.signal, undefined, "no signal death");
  assert(/exec/.test(r.stdout), `the shell reports the failed exec (out=${JSON.stringify(r.stdout)})`);
});

await test("guest string reads stop at the end of guest RAM", async () => {
  const ram = vm._ramSize;
  new Uint8Array(vm._memory.buffer, vm._ramPtr + ram - 4, 4).set([65, 66, 67, 68]); // no NUL before RAM ends
  assertEqual(vm._readGuestCStr(ram - 4), null, "unterminated at the RAM boundary → null (EFAULT)");
  assertEqual(vm._readGuestCStr(ram + 16), null, "pointer past RAM → null");
  assertEqual(vm._readGuestCStr(2 ** 40), null, "64-bit pointer is not truncated into RAM");
  new Uint8Array(vm._memory.buffer, vm._ramPtr + ram - 4, 4).fill(0);
});

await test("signal 64 (SIGRTMAX) is handled or kills by default — never aborts the VM", async () => {
  // Signal tables were sized 64 but indexed by signal number: `kill -64`
  // read past the end and aborted the whole wasm instance.
  const { code, out } = await sh([
    "trap 'echo caught-64' 64",
    "kill -64 $$",
    "echo survived",
    "sh -c 'kill -64 $$'",
    "echo default-rc-$?",
  ].join("\n"));
  assert(out.includes("caught-64\nsurvived\n"), `trapped SIGRTMAX runs the handler (out=${JSON.stringify(out)})`);
  assert(out.includes("default-rc-192\n"), `default SIGRTMAX terminates with 128+64 (out=${JSON.stringify(out)})`);
  assertEqual(code, 0, "script exit code");
});

await test("forked children have their own pid; a signal to a suspended parent arrives when it resumes", async () => {
  // getpid/getppid used to be 1 everywhere and kill() always hit the caller:
  // `kill -USR1 $PPID` from a child signalled the child itself.
  const { code, out } = await sh([
    "trap 'echo parent-got-usr1' USR1",
    "echo parent=$$",
    "sh -c 'echo child=$$ ppid=$PPID; kill -USR1 $PPID; echo child-alive'",
    "echo after-child",
    "kill -0 999999 2>/dev/null || echo no-such-pid",
  ].join("\n"));
  const parent = /parent=(\d+)/.exec(out)?.[1], child = /child=(\d+) ppid=(\d+)/.exec(out);
  assert(parent && child, `pids printed (out=${JSON.stringify(out)})`);
  assert(child && child[1] !== parent, `the child's pid differs from the parent's (${child?.[1]} vs ${parent})`);
  assertEqual(child?.[2], parent, "the child's $PPID is the parent's pid");
  assert(out.includes("child-alive\n"), "the child was not hit by its own kill");
  assert(/parent-got-usr1\n(.|\n)*after-child|after-child(.|\n)*parent-got-usr1/.test(out), `the parent's trap ran (out=${JSON.stringify(out)})`);
  assert(out.includes("no-such-pid\n"), "kill -0 on a nonexistent pid fails (ESRCH)");
  assertEqual(code, 0, "script exit code");
});

await test("execve runs #! scripts: interpreter + one argument, nested interpreters, ELOOP", async () => {
  // execve used to refuse scripts (ENOEXEC); ash then ran them as plain shell
  // scripts itself — ignoring `#!/bin/sh -e`, and treating a script whose
  // interpreter is another script as a comment.
  vm.addFile("/tmp/args.sh", "#!/bin/sh\necho \"0=$0 1=$1\"\n", 0o755);
  vm.addFile("/tmp/strict.sh", "#!/bin/sh -e\nfalse\necho not-reached\n", 0o755);
  vm.addFile("/tmp/interp.sh", "#!/bin/sh\necho \"interp got $1\"\n", 0o755);
  vm.addFile("/tmp/uses-interp", "#!/tmp/interp.sh\nignored\n", 0o755);
  vm.addFile("/tmp/loop.sh", "#!/tmp/loop.sh\n", 0o755);
  vm.addFile("/tmp/nointerp.sh", "#!/nope/missing\n", 0o755);
  const { out } = await sh([
    "/tmp/args.sh hello",
    "/tmp/strict.sh; echo strict-rc-$?",
    "/tmp/uses-interp",
    "/tmp/loop.sh 2>&1; echo loop-rc-$?",
    "/tmp/nointerp.sh 2>/dev/null; echo missing-rc-$?",
  ].join("\n"));
  assert(out.includes("0=/tmp/args.sh 1=hello\n"), `argv is [interp, script, args] (out=${JSON.stringify(out)})`);
  assert(!out.includes("not-reached") && out.includes("strict-rc-1\n"), `the interpreter's argument (-e) is passed`);
  assert(out.includes("interp got /tmp/uses-interp\n"), `an interpreter that is itself a script runs`);
  // ash reports ELOOP as "Symbolic link loop" and exits 127 for it (as on Linux).
  assert(/Symbolic link loop\nloop-rc-127\n/.test(out), `a self-referencing interpreter is ELOOP (out=${JSON.stringify(out)})`);
  assert(out.includes("missing-rc-127\n"), `a missing interpreter is ENOENT (127)`);
});

await test("a signal sent through the kernel reaches the running guest (VM signal delegate)", async () => {
  // kernel.signals.kill(vmPid, "SIGTERM") used to fail with ENOSYS (no VM
  // delegate was ever registered). The guest spins without syscalls, so the
  // signal must arrive at an instruction-budget boundary.
  vm.addFile("/tmp/sigterm.sh", "trap 'echo got-term; exit 7' TERM\nwhile true; do :; done\n");
  const run = vm.run("sh /tmp/sigterm.sh", { maxSteps: 40_000_000_000 });
  await new Promise((r) => setTimeout(r, 800));
  vm._kernel.signals.kill(vm._process.pid, "SIGTERM");
  const r = await Promise.race([run, new Promise((res) => setTimeout(() => res(null), 15000))]);
  assert(r, "the run finished");
  assertEqual(r?.exitCode, 7, "the TERM trap ran and set the exit code");
  assert(r?.stdout.includes("got-term"), `trap output (${JSON.stringify(r?.stdout)})`);
});

await test("rename of a directory into its own subtree is EINVAL", async () => {
  const { out } = await sh("mkdir -p /tmp/r/s; mv /tmp/r /tmp/r/s/inner 2>/dev/null; echo rc=$?");
  assert(/rc=[1-9]/.test(out), `mv into own subtree fails (out=${JSON.stringify(out)})`);
  assert(memfs.resolve("/tmp/r/s")?.isDir, "tree left intact");
  assertEqual(memfs.rename("/tmp/r", "/tmp/r/s/x"), -22, "MemFS.rename → EINVAL");
  assertEqual(memfs.rename("/tmp/r", "/tmp/r"), 0, "rename onto itself is a no-op");
});

await test("paths longer than 255 bytes are not truncated", async () => {
  const seg = "d".repeat(60);
  const deep = `/tmp/${seg}/${seg}/${seg}/${seg}/${seg}`; // ~310 bytes
  const { out } = await sh(`mkdir -p ${deep} && echo deep > ${deep}/file && cat ${deep}/file`);
  assert(out.includes("deep"), `long path round-trips (out=${JSON.stringify(out.slice(0, 200))})`);
  assertEqual(fileText(deep + "/file"), "deep\n", "file at the full (untruncated) path");
});

await test("dirfd-relative *at() resolution (host)", async () => {
  memfs.createDir("/tmp/dfd/inner");
  const hostFd = memfs.open("/tmp/dfd", 0x10000, 0); // O_DIRECTORY
  const dv = new DataView(vm._memory.buffer);
  vm._fdWrite(dv, 9, 5 /* FD_TYPE_DIR */, hostFd, 0, 0);
  assertEqual(vm._resolvePath("inner/../x", 9), "/tmp/dfd/inner/../x", "relative to dirfd's directory");
  assertEqual(vm._resolvePath("/abs", 9), "/abs", "absolute ignores dirfd");
  vm._fdWrite(dv, 10, 4 /* FD_TYPE_FILE */, hostFd, 0, 0);
  assertEqual(vm._resolvePath("x", 10), -20, "non-directory dirfd → ENOTDIR");
  assertEqual(vm._resolvePath("x", 11), -9, "closed dirfd → EBADF");
  vm._fdClear(dv, 9); vm._fdClear(dv, 10);
  memfs.close(hostFd);
});

await test("busybox httpd (fork per connection) answers every connection, not just the first", async () => {
  // httpd forks a child per accepted connection, and the child closes the
  // inherited listening socket. Fork is serialized (the parent's fd table is
  // suspended in a host snapshot), so that close used to free the socket slot
  // under the parent: the first request was answered, then the server was gone.
  memfs.createDir("/www");
  vm.addFile("/www/index.html", "hello-httpd\n");
  const run = vm.run("httpd -f -p 8080 -h /www", { maxSteps: 2_000_000_000 });
  try {
    // Wait until the listener exists (injection fails until bind+listen ran).
    const req = "GET /index.html HTTP/1.1\r\nHost: localhost\r\n\r\n";
    const inject = () => vm.virtualServer.injectConnection(8080, req);
    const within = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`no response in ${ms}ms`)), ms))]);
    let first = null;
    for (let i = 0; i < 100 && !first; i++) {
      try { first = await within(inject(), 10_000); } catch (e) { if (!/no server on port/.test(e.message)) throw e; await new Promise((r) => setTimeout(r, 50)); }
    }
    const responses = [first];
    for (let i = 1; i < 3; i++) responses.push(await within(inject(), 10_000));
    responses.forEach((r, i) => {
      const text = new TextDecoder().decode(r ?? new Uint8Array(0));
      assert(/^HTTP\/1\.[01] 200/.test(text), `request ${i + 1} answered 200 (${JSON.stringify(text.slice(0, 40))})`);
      assert(text.endsWith("hello-httpd\n"), `request ${i + 1} body served`);
    });
  } finally {
    vm.cancelRun();
    await run;
  }
});

await test("a stopped server: the connection in flight is settled, new ones are refused", async () => {
  // cancelRun() ends the run, and with it the server; its listening socket used
  // to stay in the socket table, so a later injection queued on it and its
  // promise never settled (SDK startServer().stop(), then a request: a hang).
  const run = vm.run("httpd -f -p 8081 -h /www", { maxSteps: 2_000_000_000 });
  const req = "GET /index.html HTTP/1.1\r\nHost: localhost\r\n\r\n";
  const within = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`not settled in ${ms}ms`)), ms))]);
  let up = false;
  for (let i = 0; i < 100 && !up; i++) {
    try { await within(vm.virtualServer.injectConnection(8081, req), 10_000); up = true; } catch (e) { if (!/no server on port/.test(e.message)) throw e; await new Promise((r) => setTimeout(r, 50)); }
  }
  assert(up, "server answered");
  const inflight = vm.virtualServer.injectConnection(8081, req);
  vm.cancelRun();
  const r = await within(inflight, 5_000);
  assert(r instanceof Uint8Array, "the connection in flight settles");
  await run;
  let err = null;
  try { await within(vm.virtualServer.injectConnection(8081, req), 5_000); } catch (e) { err = e.message; }
  assert(/no server on port 8081/.test(err ?? ""), `a new connection is refused (${err})`);
});

await test("virtual server: 40 sequential requests, a 64 KiB request, a full backlog", async () => {
  // test/vserver_echo.c answers each request with the number of bytes it read.
  const echoPath = join(here, "vserver_echo.elf");
  if (!existsSync(echoPath)) { console.log("    (skipped: test/vserver_echo.elf missing)"); return; }
  vm.addFile("/bin/vserver_echo", readFileSync(echoPath), 0o755);
  vm.addFile("/tmp/__v.sh", "exec /bin/vserver_echo\n");
  const run = vm.run("sh /tmp/__v.sh", { maxSteps: 4_000_000_000 });
  const within = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`no response in ${ms}ms`)), ms))]);
  const body = (r) => { const t = new TextDecoder().decode(r ?? new Uint8Array(0)); return t.slice(t.indexOf("\r\n\r\n") + 4); };
  try {
    const get = "GET / HTTP/1.0\r\nHost: x\r\n\r\n";
    let first = null;
    for (let i = 0; i < 100 && !first; i++) {
      try { first = await within(vm.virtualServer.injectConnection(8090, get), 10_000); }
      catch (e) { if (!/no server on port/.test(e.message)) throw e; await new Promise((r) => setTimeout(r, 50)); }
    }
    assertEqual(body(first), String(get.length), "first request echoed");
    // Each injected connection used to leak its host-side socket slot: with
    // 32 slots the server stopped answering around request 16.
    let ok = 1;
    for (let i = 1; i < 40; i++) if (body(await within(vm.virtualServer.injectConnection(8090, get), 10_000)) === String(get.length)) ok++;
    assertEqual(ok, 40, "40 sequential requests answered");
    // A request larger than the 32 KB host scratch buffer used to overwrite
    // the wasm heap; it was also cut at the socket's 16 KB buffer.
    const big = "x".repeat(65536);
    const post = `POST /u HTTP/1.0\r\nContent-Length: ${big.length}\r\n\r\n${big}`;
    assertEqual(body(await within(vm.virtualServer.injectConnection(8090, post), 30_000)), String(post.length), "64 KiB request arrives intact");
    // A full accept backlog (8) refuses the next connection instead of
    // overwriting a queued one — and the queued ones are all still answered.
    const burst = [];
    let refused = 0;
    for (let i = 0; i < 9; i++) {
      try { burst.push(vm.virtualServer.injectConnection(8090, get)); } catch (e) { if (/ECONNREFUSED/.test(e.message)) refused++; else throw e; }
    }
    const settled = await Promise.allSettled(burst.map((p) => within(p, 20_000)));
    refused += settled.filter((r) => r.status === "rejected" && /ECONNREFUSED/.test(r.reason?.message)).length;
    const answered = settled.filter((r) => r.status === "fulfilled" && body(r.value) === String(get.length)).length;
    assertEqual(refused, 1, "the 9th connection is refused");
    assertEqual(answered, 8, "the 8 queued connections are answered");
  } finally {
    vm.cancelRun();
    await run;
  }
});

await test("corrupt gzip input rejects _gunzip / loadTarGz, never an unhandled rejection", async () => {
  // A floating DecompressionStream writer promise rejects on corrupt input;
  // unobserved, that is an unhandled rejection, which kills a Node host.
  const unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  try {
    const corrupt = new Uint8Array([0x1f, 0x8b, 8, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    let threw = 0;
    await vm._gunzip(corrupt).catch(() => threw++);
    await vm.loadTarGz(corrupt).catch(() => threw++);
    assertEqual(threw, 2, "both calls reject");
    await new Promise((r) => setTimeout(r, 20)); // let any stray rejection surface
    assertEqual(unhandled.length, 0, "unhandled rejections");
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

await test("/dev/zero reads zeros (read, pread, a pipe) and discards writes", async () => {
  const { code, out } = await sh([
    "head -c 1048576 /dev/zero | wc -c",
    "dd if=/dev/zero bs=4096 count=3 2>/dev/null | wc -c",
    "od -An -tx1 -N8 /dev/zero",
    "echo junk > /dev/zero && echo written",
  ].join("; "));
  assertEqual(code, 0, "exit code");
  const lines = out.trim().split("\n").map((l) => l.trim());
  assertEqual(lines[0], "1048576", "1 MiB through a pipe");
  assertEqual(lines[1], "12288", "dd 3 x 4 KiB");
  assertEqual(lines[2].replace(/\s+/g, " "), "00 00 00 00 00 00 00 00", "zero bytes");
  assertEqual(lines[3], "written", "writes are discarded");
  assertEqual(vm.readFileString("/dev/zero"), "", "/dev/zero stays empty");
});

await test("open() returns the lowest free fd, 0 included (a background job's stdin)", async () => {
  // ash runs `close(0); open("/dev/null")` for a non-interactive background
  // job and requires fd 0 back; the host allocated from 3, so `cmd &` failed
  // with "can't open '/dev/null'".
  const { code, out } = await sh("sleep 0.1 & wait; echo ok");
  assertEqual(code, 0, "exit code");
  assert(!out.includes("can't open"), `no open failure (out=${JSON.stringify(out)})`);
  assertEqual(out, "ok\n", "output");
});

console.log(`\n=== shipped host: ${passed} passed, ${failed} failed ===`);
process.exit(failed > 0 ? 1 : 0);
