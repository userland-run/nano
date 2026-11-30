// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// The VM sees the kernel's mounts (runners/riscv/host/mounted-fs.mjs): a
// separate MemFS mounted at /mnt is the same tree for the guest and for the
// kernel's other clients (KernelVfs), and crossing a mount boundary behaves
// as on Linux (rename / link → EXDEV, which mv handles by copying).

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
const { Kernel } = await import("../kernel/index.mjs");

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  PASS: ${name}`); }
  catch (e) { failed++; console.log(`  FAIL: ${name} - ${e.message}`); }
}
const eq = (a, b, what) => { if (a !== b) throw new Error(`${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };

const kernel = new Kernel({ mounts: { "/mnt": { backend: "mem" } } });
const vm = await NanoVM.create({ ramMB: 512, wasm: readFileSync(wasmPath), kernel });
vm.addFile("/bin/busybox", new Uint8Array(readFileSync(bbPath)), 0o755);
await vm.run("busybox --install -s /bin", { maxSteps: 400_000_000 });
const sh = async (script) => {
  vm.addFile("/tmp/m.sh", script + "\n", 0o755);
  const r = await vm.run("sh /tmp/m.sh", { maxSteps: 4_000_000_000 });
  return r.stdout;
};
const kread = (path) => {
  const fd = kernel.vfs.open(path, 0, 0);
  try { const buf = new Uint8Array(4096); const n = kernel.vfs.read(fd, buf, 0, buf.length, 0); return new TextDecoder().decode(buf.subarray(0, n)); }
  finally { kernel.vfs.close(fd); }
};

await test("a file the guest writes under the mount is in the mounted MemFS", async () => {
  await sh("echo from-guest > /mnt/g.txt");
  eq(kread("/mnt/g.txt"), "from-guest\n", "kernel reads it");
  eq(kernel.vfs.rootMem.resolve("/mnt/g.txt"), null, "not in the root MemFS");
});

await test("a file the kernel writes under the mount is visible to the guest", async () => {
  const fd = kernel.vfs.open("/mnt/k.txt", 0x1 | 0x40 | 0x200, 0o644);
  kernel.vfs.write(fd, new TextEncoder().encode("from-kernel\n"), 0);
  kernel.vfs.close(fd);
  eq(await sh("cat /mnt/k.txt; ls /mnt | sort | tr '\\n' ' '"), "from-kernel\ng.txt k.txt ", "cat + ls");
});

await test("cd into the mount; relative paths and pwd", async () => {
  eq(await sh("mkdir -p /mnt/d/e && cd /mnt/d && echo rel > e/r.txt && pwd && cat /mnt/d/e/r.txt"), "/mnt/d\nrel\n", "pwd + file");
});

await test("crossing the mount: mv copies (EXDEV), ln fails", async () => {
  const out = await sh("echo moved > /tmp/x.txt; mv /tmp/x.txt /mnt/x.txt && cat /mnt/x.txt; [ -e /tmp/x.txt ] && echo still-there || echo gone; ln /mnt/x.txt /tmp/hard 2>/dev/null && echo linked || echo no-link");
  eq(out, "moved\ngone\nno-link\n", "mv / ln across mounts");
});

await test("\"..\" out of a mount leads back into the root mount", async () => {
  eq(await sh("echo r > /tmp/up.txt; mkdir -p /mnt/u/v && cd /mnt/u/v && cat ../../../tmp/up.txt && cd .. && cd .. && pwd && ls -d ../tmp"), "r\n/mnt\n../tmp\n", "cd/cat through ..");
});

await test("the mountpoint shows in its parent; each mount is its own device", async () => {
  // Inode numbers are per mount (both roots are inode 1): only st_dev tells them apart.
  const out = await sh("ls / | grep -x mnt; [ / -ef /mnt ] && echo same || echo different; [ \"$(stat -c %d /)\" != \"$(stat -c %d /mnt/g.txt)\" ] && echo dev-differs; [ \"$(stat -c %d /mnt)\" = \"$(stat -c %d /mnt/d)\" ] && echo dev-same-within");
  eq(out, "mnt\ndifferent\ndev-differs\ndev-same-within\n", "listing + devices");
});

await test("df and stat -f see the mounts (/proc/mounts, statfs)", async () => {
  const out = await sh("df /mnt | tail -1 | awk '{print $1, $6}'; df / | tail -1 | awk '{print $1, $6}'; stat -f -c %T /mnt; grep -c tmpfs /proc/mounts");
  eq(out, "nanofs /mnt\nnanofs /\ntmpfs\n2\n", "df + stat -f");
});

await test("the root mount works as before", async () => {
  eq(await sh("echo root > /tmp/r.txt; cat /tmp/r.txt; stat -c %s /tmp/r.txt"), "root\n5\n", "root file");
});

console.log(`\n=== VM sees kernel mounts: ${passed} passed, ${failed} failed ===`);
process.exit(failed ? 1 : 0);
