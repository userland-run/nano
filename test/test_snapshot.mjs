#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

/**
 * Snapshot round-trip tests for NanoVM.
 * Tests MemFS serialization and (when bundled WASM + node ELF available) full VM snapshotting.
 *
 * Usage:
 *   node test/test_snapshot.mjs                    # MemFS-only tests (no WASM needed)
 *   node test/test_snapshot.mjs --vm               # Include VM round-trip tests (needs wasm/nano.wasm + busybox)
 *   node test/test_snapshot.mjs --node             # Include Node.js warm-start test (needs bundled WASM)
 */
import { MemFS } from "../runners/riscv/host/memfs.mjs";
import { VM_STRUCT_SIZE } from "../runners/riscv/host/vm-layout.generated.mjs";

let passed = 0;
let failed = 0;
let skipped = 0;
let current = "";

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

function test(name, fn) {
  current = name;
  try {
    fn();
    passed++;
    console.log(`  OK: ${name}`);
  } catch (e) {
    console.error(`  FAIL: ${name} - ${e.message}`);
    failed++;
  }
}

async function testAsync(name, fn) {
  current = name;
  try {
    await fn();
    passed++;
    console.log(`  OK: ${name}`);
  } catch (e) {
    console.error(`  FAIL: ${name} - ${e.message}`);
    failed++;
  }
}

// ============================================================
// MemFS serialization tests
// ============================================================

console.log("\n=== MemFS Serialization Tests ===");

test("serialize empty FS", () => {
  const fs = new MemFS();
  const data = fs.serialize();
  assert(Array.isArray(data), "serialize returns array");
  assert(data.length === 1, "root only"); // just root
  assertEqual(data[0].name, "", "root name is empty string");
});

test("round-trip files and directories", () => {
  const fs = new MemFS();
  fs.createDir("/tmp");
  fs.createDir("/tmp/sub");
  fs.createFile("/tmp/hello.txt", "Hello World!");
  fs.createFile("/tmp/sub/deep.txt", "deep content");

  const data = fs.serialize();
  const fs2 = MemFS.deserialize(data);

  // Verify files survived
  const hello = fs2.resolve("/tmp/hello.txt");
  assert(hello !== null, "hello.txt exists");
  assert(hello.isFile, "hello.txt is a file");
  assertEqual(new TextDecoder().decode(hello.data), "Hello World!", "hello.txt content");

  const deep = fs2.resolve("/tmp/sub/deep.txt");
  assert(deep !== null, "deep.txt exists");
  assertEqual(new TextDecoder().decode(deep.data), "deep content", "deep.txt content");
});

test("round-trip symlinks", () => {
  const fs = new MemFS();
  fs.createDir("/bin");
  fs.createExecutable("/bin/busybox", "ELF");
  fs.createSymlink("/bin/sh", "busybox");

  const data = fs.serialize();
  const fs2 = MemFS.deserialize(data);

  const sh = fs2.resolve("/bin/sh", false);
  assert(sh !== null, "/bin/sh exists");
  assert(sh.isSymlink, "/bin/sh is symlink");
  assertEqual(sh.target, "busybox", "symlink target");

  // Following the symlink should reach busybox
  const resolved = fs2.resolve("/bin/sh", true);
  assert(resolved !== null, "symlink resolves");
  assertEqual(resolved.name, "busybox", "resolves to busybox");
});

test("round-trip preserves file modes", () => {
  const fs = new MemFS();
  fs.createExecutable("/run.sh", "#!/bin/sh\necho hi");

  const data = fs.serialize();
  const fs2 = MemFS.deserialize(data);

  const node = fs2.resolve("/run.sh");
  assert(node !== null, "run.sh exists");
  assertEqual(node.mode, 0o100755, "executable mode preserved");
});

test("round-trip preserves binary data", () => {
  const fs = new MemFS();
  const binary = new Uint8Array([0, 1, 2, 255, 254, 128, 0, 0]);
  fs.createFile("/bin/test.elf", binary);

  const data = fs.serialize();
  const fs2 = MemFS.deserialize(data);

  const node = fs2.resolve("/bin/test.elf");
  assert(node !== null, "test.elf exists");
  assertEqual(node.data.length, binary.length, "binary length");
  for (let i = 0; i < binary.length; i++) {
    assertEqual(node.data[i], binary[i], `byte ${i}`);
  }
});

test("deserialized FS supports new file creation", () => {
  const fs = new MemFS();
  fs.createDir("/tmp");
  fs.createFile("/tmp/existing.txt", "existing");

  const data = fs.serialize();
  const fs2 = MemFS.deserialize(data);

  // Create new file in deserialized FS
  fs2.createFile("/tmp/new.txt", "new content");
  const node = fs2.resolve("/tmp/new.txt");
  assert(node !== null, "new file created");
  assertEqual(new TextDecoder().decode(node.data), "new content", "new file content");

  // Original file still intact
  const existing = fs2.resolve("/tmp/existing.txt");
  assert(existing !== null, "existing file still present");
});

test("round-trip large FS with many entries", () => {
  const fs = new MemFS();
  fs.createDir("/data");
  for (let i = 0; i < 100; i++) {
    fs.createFile(`/data/file_${i}.txt`, `content ${i}`);
  }

  const data = fs.serialize();
  assertEqual(data.length, 102, "102 nodes (root + /data + 100 files)");

  const fs2 = MemFS.deserialize(data);
  for (let i = 0; i < 100; i++) {
    const node = fs2.resolve(`/data/file_${i}.txt`);
    assert(node !== null, `file_${i}.txt exists`);
    assertEqual(new TextDecoder().decode(node.data), `content ${i}`, `file_${i}.txt content`);
  }
});

// ============================================================
// VM snapshot tests (optional, need WASM)
// ============================================================

const runVM = process.argv.includes("--vm") || process.argv.includes("--node");

if (runVM) {
  console.log("\n=== VM Snapshot Tests ===");

  // Dynamic import to avoid failure when WASM not available
  const { NanoVM } = await import("../runners/riscv/host/nanovm.mjs");
  const { readFileSync, existsSync } = await import("fs");
  const { resolve, dirname } = await import("path");
  const { fileURLToPath } = await import("url");

  const __dirname = dirname(fileURLToPath(import.meta.url));
  const root = resolve(__dirname, "..");
  const wasmPath = resolve(root, "wasm/nano.wasm");

  const busyboxPath = resolve(root, "runners/riscv/images/busybox");
  const busybox = existsSync(busyboxPath) ? readFileSync(busyboxPath) : null;
  if (!existsSync(wasmPath)) {
    console.log("  SKIP: wasm/nano.wasm not found (run 'make build' first)");
    skipped++;
  } else if (!busybox || busybox[0] !== 0x7f || busybox[1] !== 0x45) {
    console.log("  SKIP: runners/riscv/images/busybox missing or an LFS pointer (git lfs pull)");
    skipped++;
  } else {
    const wasmBytes = readFileSync(wasmPath);
    // The slim runtime bundles no guest image: install busybox like an embedder.
    const newVM = async (ramMB) => {
      const vm = await NanoVM.create({ ramMB, wasm: wasmBytes });
      vm.addFile("/bin/busybox", new Uint8Array(busybox), 0o755);
      return vm;
    };

    // Create a minimal VM for busybox snapshot test
    await testAsync("busybox snapshot round-trip", async () => {
      const vm = await newVM(512);

      // Run a busybox command that produces known output, but first
      // we need to test the snapshot mechanism works by triggering it
      // through a file write sentinel.

      // For busybox, we test MemFS round-trip during a run:
      // 1. Run "echo snapshot_test" to produce output
      const result = await vm.run("echo snapshot_test");
      assertEqual(result.stdout.trim(), "snapshot_test", "busybox output correct");

      // 2. Test that snapshot() captures state
      const snap = vm.snapshot();
      assert(snap.vmStruct.length === VM_STRUCT_SIZE, "VM struct size");
      assert(snap.lowRAM.length > 0, "low RAM (heap/mmap) captured");
      assert(snap.stackRAM.length > 0, "stack RAM captured");
      assert(snap.memfs.length > 0, "MemFS serialized");

      vm.destroy();
    });

    const { serializeSnapshot, deserializeSnapshot } = await import("../runners/riscv/host/nanovm.mjs");
    const { VM, VM_ABI_VERSION } = await import("../runners/riscv/host/vm-layout.generated.mjs");
    const throwsMsg = (fn, re, what) => {
      try { fn(); } catch (e) { assert(re.test(e.message), `${what}: ${e.message}`); return; }
      throw new Error(`${what}: did not throw`);
    };
    const rejectsMsg = async (p, re, what) => {
      try { await p; } catch (e) { assert(re.test(e.message), `${what}: ${e.message}`); return; }
      throw new Error(`${what}: did not throw`);
    };

    await testAsync("snapshot format v2: ABI + build, timestamps, strict bounds", async () => {
      const vm = await newVM(512);
      await vm.run("touch /tmp/stamp");
      const snap = vm.snapshot();
      assertEqual(snap.abi, VM_ABI_VERSION, "snapshot records the ABI");
      assert(typeof snap.build === "string" && /^\d+\.\d+\.\d+/.test(snap.build), `snapshot records the build (${snap.build})`);
      const bytes = serializeSnapshot(snap);
      const back = deserializeSnapshot(bytes);
      assertEqual(back.abi, snap.abi, "abi round-trips");
      assertEqual(back.build, snap.build, "build round-trips");
      const stamp = (s) => s.memfs.find((n) => n.name === "stamp");
      assert(stamp(snap).mtime > 0 && stamp(back).mtime === stamp(snap).mtime, "file mtime survives (v1 dropped it)");
      assertEqual(back.vmStruct.length, snap.vmStruct.length, "vm struct round-trips");
      // Malformed input throws a precise error instead of restoring garbage.
      throwsMsg(() => deserializeSnapshot(bytes.subarray(0, bytes.length - 1)), /truncated/, "truncated");
      const padded = new Uint8Array(bytes.length + 3); padded.set(bytes);
      throwsMsg(() => deserializeSnapshot(padded), /3 trailing bytes/, "trailing bytes");
      const badMagic = bytes.slice(); badMagic[0] = 0;
      throwsMsg(() => deserializeSnapshot(badMagic), /bad magic/, "magic");
      const hugeMeta = bytes.slice(); new DataView(hugeMeta.buffer).setUint32(4, 0xffffffff, true);
      throwsMsg(() => deserializeSnapshot(hugeMeta), /truncated metadata/, "metadata length");
      const badJson = bytes.slice(); badJson[8] = 0x5d; // "]" — not JSON
      throwsMsg(() => deserializeSnapshot(badJson), /corrupt metadata/, "metadata JSON");
      throwsMsg(() => deserializeSnapshot(bytes.subarray(0, 5)), /bad magic/, "tiny input");
      vm.destroy();
    });

    await testAsync("restore refuses a snapshot that doesn't fit, before writing anything", async () => {
      const vm = await newVM(512);
      await vm.run("echo hi");
      const snap = vm.snapshot();
      await rejectsMsg(vm.restoreAndRun({ ...snap, abi: VM_ABI_VERSION + 1 }, ""), new RegExp(`VM ABI ${VM_ABI_VERSION + 1}`), "another ABI");
      await rejectsMsg(vm.restoreAndRun({ ...snap, vmStruct: snap.vmStruct.subarray(1) }, ""), /Vm struct/, "another struct size");
      if (snap.sockets?.length) {
        await rejectsMsg(vm.restoreAndRun({ ...snap, sockets: new Uint8Array(snap.sockets.length + 8) }, ""), /socket table/, "another socket table");
      }
      await rejectsMsg(vm.restoreAndRun({ ...snap, lowRAM: new Uint8Array(snap.lowEnd + 1) }, ""), /out of range/, "low RAM past lowEnd");
      const bigRam = snap.vmStruct.slice();
      new DataView(bigRam.buffer).setUint32(VM.ram_size, 0x7fff0000, true);
      await rejectsMsg(vm.restoreAndRun({ ...snap, vmStruct: bigRam }, ""), /bytes of guest RAM/, "needs more RAM");
      // A smaller VM can't take a bigger one's snapshot.
      const small = await newVM(256);
      await rejectsMsg(small.restoreAndRun(snap, ""), /bytes of guest RAM, this VM has/, "smaller VM");
      small.destroy();
      // Nothing was written: the VM still runs normally.
      const r = await vm.run("echo still_ok");
      assertEqual(r.stdout.trim(), "still_ok", "VM intact after refused restores");
      vm.destroy();
    });

    // Every restore starts from the snapshot's page permissions. A restore used
    // to keep the previous run's: once a run unmapped pages the snapshot has
    // mapped (a warm node's GC does), the next restore died with SIGSEGV (139).
    await testAsync("restore starts from the snapshot's page permissions", async () => {
      const vm = await NanoVM.create({ ramMB: 256, wasm: wasmBytes });
      const elf = new Uint8Array(readFileSync(resolve(root, "test/snapshot/prot.elf")));
      const snap = await vm.snapshotApp({ elf, argv: ["prot"] });
      assert(snap.prot && snap.prot.length === 256 * 256, `snapshot carries the page-permission table (${snap.prot?.length})`);
      const run = (s, cmd) => vm.restoreAndRun(s, cmd);
      assertEqual((await run(snap, "touch")).stdout, "touch: ok\n", "pages mapped at the snapshot");
      assertEqual((await run(snap, "unmap")).stdout, "munmap: 0\nmprotect: 0\nmprotect guard: 0\n", "a run unmaps them");
      assertEqual((await run(snap, "touch")).stdout, "touch: ok\n", "the next restore has them again");
      assertEqual((await run(snap, "guard")).exitCode, 139, "a PROT_NONE page at the snapshot stays PROT_NONE");
      // Serialized (format v3) and back: the table travels with the snapshot.
      const bytes = serializeSnapshot(snap);
      assertEqual(JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + new DataView(bytes.buffer).getUint32(4, true)))).v, 3, "format v3");
      const back = deserializeSnapshot(bytes);
      assert(back.prot && back.prot.every((b, i) => b === snap.prot[i]), "prot round-trips");
      await run(back, "unmap");
      assertEqual((await run(back, "touch")).stdout, "touch: ok\n", "deserialized snapshot restores its permissions");
      assertEqual((await run(back, "guard")).exitCode, 139, "deserialized guard page faults");
      // Without a table (format v2) every page is accessible after a restore.
      assert(!deserializeSnapshot(serializeSnapshot({ ...snap, prot: null })).prot, "no table: v2");
      await run(snap, "unmap");
      assertEqual((await run({ ...snap, prot: null }, "touch")).stdout, "touch: ok\n", "v2 restore: pages accessible");
      await rejectsMsg(run({ ...snap, prot: new Uint8Array(snap.prot.length + 1) }, "touch"), /page-permission table/, "oversized table");
      vm.destroy();
    });

    // The page table also marks the pages decoded blocks come from, so a store
    // there drops them. A restore writes the saved block cache, then the saved
    // table back: the restored blocks' pages must end up marked, or code the
    // guest rewrites after a restore runs stale.
    await testAsync("code rewritten after a restore runs the new code", async () => {
      const vm = await NanoVM.create({ ramMB: 256, wasm: wasmBytes });
      const elf = new Uint8Array(readFileSync(resolve(root, "test/snapshot/smc.elf")));
      const snap = await vm.snapshotApp({ elf, argv: ["smc"] });
      assert(snap.blocks?.length > 0 && snap.prot?.length > 0, "snapshot carries the block cache and the page table");
      const run = async (cmd) => (await vm.restoreAndRun(snap, cmd)).stdout;
      assertEqual(await run("run"), "run: 2000\n", "restored code runs");
      assertEqual(await run("patch"), "patched: 6000\n", "rewritten code runs rewritten");
      assertEqual(await run("run"), "run: 2000\n", "the next restore runs the snapshot's code");
      assertEqual(await run("patch"), "patched: 6000\n", "and rewrites it again");
      vm.destroy();
    });
  }
}

// ============================================================
// Node.js warm-start test (optional, needs bundled WASM with node)
// ============================================================

if (process.argv.includes("--node")) {
  console.log("\n=== Node.js Warm-Start Snapshot Test ===");

  const { NanoVM } = await import("../runners/riscv/host/nanovm.mjs");
  const { readFileSync, existsSync } = await import("fs");
  const { resolve, dirname } = await import("path");
  const { fileURLToPath } = await import("url");

  const __dirname = dirname(fileURLToPath(import.meta.url));
  const root = resolve(__dirname, "..");
  const wasmPath = resolve(root, "wasm/nano.wasm");

  if (!existsSync(wasmPath)) {
    console.log("  SKIP: wasm/nano.wasm not found");
    skipped++;
  } else {
    const wasmBytes = readFileSync(wasmPath);

    await testAsync("Node.js snapshot + restore", async () => {
      // Node.js V8 needs substantial RAM for heap tables
      const wasmSizeMB = wasmBytes.length / (1024 * 1024);
      const ramMB = Math.floor(2000 - wasmSizeMB - 20);
      console.log(`  RAM: ${ramMB} MB (WASM: ${wasmSizeMB.toFixed(0)} MB)`);
      const vm = await NanoVM.create({ ramMB, wasm: wasmBytes });

      if (!vm._nodeElf) {
        console.log("  SKIP: no bundled Node.js ELF (run 'make build')");
        skipped++;
        vm.destroy();
        return;
      }

      // === Cold start: run node -e directly for baseline ===
      console.log("  Cold start baseline...");
      const coldStart = performance.now();
      const coldResult = await vm.node("-e", 'process.stdout.write("cold_hello\\n")', {
        maxSteps: 2_000_000_000,
      });
      const coldMs = performance.now() - coldStart;
      console.log(`  Cold start: ${coldMs.toFixed(0)}ms, stdout="${coldResult.stdout.trim()}"`);

      // === Take snapshot after V8 init ===
      console.log("  Taking Node.js snapshot...");
      const snapStart = performance.now();
      const snap = await vm.nodeSnapshot();
      const snapMs = performance.now() - snapStart;

      assert(snap.vmStruct.length === VM_STRUCT_SIZE, "VM struct captured");
      assert(snap.lowRAM.length > 1024 * 1024, "substantial low RAM captured");
      assert(snap.stackRAM.length > 0, "stack RAM captured");
      const totalSnap = snap.lowRAM.length + snap.stackRAM.length;
      console.log(`  Snapshot: ${(snap.lowRAM.length / 1024 / 1024).toFixed(1)} MB low + ${(snap.stackRAM.length / 1024).toFixed(0)} KB stack, took ${snapMs.toFixed(0)}ms`);

      // === Warm start: restore and run ===
      console.log("  Warm start from snapshot...");
      // Instrument FS request tracking
      const origProcess = vm._processFsRequest.bind(vm);
      let fsCount = 0;
      const fsCalls = [];
      vm._processFsRequest = function() {
        const X = vm._exports;
        const reqPtr = X.vm_fs_request_ptr(vm._vmPtr);
        const dv = new DataView(vm._memory.buffer);
        const nr = dv.getInt32(reqPtr, true);
        const gfd = dv.getInt32(reqPtr + 4, true);
        const pathBytes = new Uint8Array(vm._memory.buffer, reqPtr + 40, 256);
        let pe = 0; while (pe < 256 && pathBytes[pe] !== 0) pe++;
        const path = pe > 0 ? new TextDecoder().decode(pathBytes.slice(0, pe)) : "";
        fsCalls.push({ nr, gfd, path });
        fsCount++;
        return origProcess();
      };
      const warmStart = performance.now();
      const warmResult = await vm.restoreAndRun(snap, 'process.stdout.write("warm_hello\\n")', {
        maxSteps: 2_000_000_000,
      });
      const warmMs = performance.now() - warmStart;
      console.log(`  Warm start: ${warmMs.toFixed(0)}ms, exitCode=${warmResult.exitCode}, stdout="${warmResult.stdout.trim()}"`);
      console.log(`  FS calls during warm start: ${fsCount}`);
      for (const c of fsCalls.slice(0, 30)) {
        const names = {17:'getcwd',34:'mkdirat',35:'unlinkat',48:'faccessat',56:'openat',57:'close',61:'getdents64',62:'lseek',63:'read',64:'write',67:'pread64',79:'fstatat',80:'fstat',88:'utimensat',291:'statx'};
        console.log(`    ${names[c.nr]||c.nr} gfd=${c.gfd} path="${c.path}"`);
      }
      if (fsCalls.length > 30) console.log(`    ... and ${fsCalls.length - 30} more`);

      // Check /dev/__run__ exists in restored MemFS
      const runNode = vm._memfs.resolve("/dev/__run__");
      console.log(`  /dev/__run__ exists: ${runNode !== null}, size=${runNode?.size}`);

      assert(warmResult.stdout.trim().startsWith("warm_hello"), "warm-started script output starts with warm_hello");

      // === Summary ===
      const speedup = coldMs / warmMs;
      console.log(`\n  === Benchmark Summary ===`);
      console.log(`  Cold start: ${coldMs.toFixed(0)}ms`);
      console.log(`  Snapshot:   ${snapMs.toFixed(0)}ms (one-time cost)`);
      console.log(`  Warm start: ${warmMs.toFixed(0)}ms`);
      console.log(`  Speedup:    ${speedup.toFixed(1)}x faster`);

      vm.destroy();
    });
  }
}

// ============================================================
// Summary
// ============================================================

console.log(`\n=== Results: ${passed} passed, ${failed} failed, ${skipped} skipped ===`);
process.exit(failed > 0 ? 1 : 0);
