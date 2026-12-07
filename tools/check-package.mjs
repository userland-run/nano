#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// Check the npm package @userland-run/nano the way a consumer sees it:
//   1. tools/gen-types.sh, then `npm pack` → the real tarball
//   2. publint on the package
//   3. attw (are-the-types-wrong) on the tarball's JS + declarations. (attw
//      0.18 keeps only the last chunk fflate's Gunzip emits; fflate 0.8.3 ends
//      with empty chunks, so package.json overrides fflate to 0.8.2.)
//   4. the tarball installed into a scratch project: test/package/consumer.mts
//      compiles with `tsc --strict`, and every entry point imports under Node
//      with the expected exports; NanoVM boots the packaged nano.wasm.
//   5. the same entry points bundled by esbuild (as tsup and Vite's dev
//      pre-bundling do): every export is defined, NanoVM boots.
// Needs `npm ci` (typescript, publint, attw, esbuild) and wasm/nano.wasm +
// wasm/nano.busybox.wasm + wasm/boa.wasm.

import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, statSync, writeFileSync, copyFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const bin = (n) => join(root, "node_modules/.bin", n);
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: "inherit", ...opts });
const work = mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), "nano-pkg-"));
let failed = 0;
const step = (name, fn) => {
  try { fn(); console.log(`  PASS: ${name}`); }
  catch (e) { failed++; console.log(`  FAIL: ${name}${e.status != null ? ` (exit ${e.status})` : `: ${e.message}`}`); }
};

for (const f of ["wasm/nano.wasm", "wasm/nano.busybox.wasm", "wasm/boa.wasm"]) {
  try { statSync(join(root, f)); } catch { console.error(`check-package: ${f} missing (build it first)`); process.exit(1); }
}

// 1. pack (types generated first: a prepack script's output would land in --json's stdout)
run("bash", [join(root, "tools/gen-types.sh")], { cwd: root });
const packed = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", work], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }));
const tgz = join(work, packed[0].filename);
console.log(`packed ${packed[0].name}@${packed[0].version}: ${packed[0].entryCount} files, ${(packed[0].size / 1e6).toFixed(1)} MB`);
const paths = new Set(packed[0].files.map((f) => f.path));
step("tarball holds every exports target", () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const targets = Object.values(pkg.exports).flatMap((v) => (typeof v === "string" ? [v] : Object.values(v)));
  const missing = targets.map((t) => t.replace(/^\.\//, "")).filter((t) => !paths.has(t));
  if (missing.length) throw new Error(`missing: ${missing.join(", ")}`);
});
step("no tests, sources or build trees in the tarball", () => {
  const bad = [...paths].filter((p) => /(^|\/)test\/|\.rs$|^runners\/riscv\/src\/|^build\/|^apps\//.test(p));
  if (bad.length) throw new Error(bad.slice(0, 5).join(", "));
});

// 2. publint (lints the files `npm pack` selects, in place)
step("publint --strict", () => run(bin("publint"), ["--strict", "--pack", "npm"], { cwd: root }));

// 3. attw
step("attw (types resolve for every entry point, esm-only)", () =>
  run(bin("attw"), [tgz, "--profile", "esm-only", "--exclude-entrypoints", "./wasm/nano.wasm", "./wasm/nano.busybox.wasm", "./wasm/boa.wasm", "./wasm/nano-syscalls.json", "./package.json"]));

// 4. install into a consumer project
const app = join(work, "app");
mkdirSync(app);
writeFileSync(join(app, "package.json"), JSON.stringify({ name: "consumer", private: true, type: "module" }));
run("npm", ["install", "--no-save", "--no-package-lock", "--ignore-scripts", "--no-audit", "--no-fund", tgz], { cwd: app });
copyFileSync(join(root, "test/package/consumer.mts"), join(app, "consumer.mts"));
step("consumer.mts type-checks (tsc --strict, nodenext)", () =>
  run(bin("tsc"), ["--noEmit", "--strict", "--module", "nodenext", "--moduleResolution", "nodenext", "--target", "es2022", "consumer.mts"], { cwd: app }));
// The exports every entry point must have.
const WANT = {
  "@userland-run/nano": ["NanoVM", "MemFS", "serializeSnapshot", "deserializeSnapshot", "nanoWasmVersion", "registerVmDelegate", "createVmDelegate"],
  "@userland-run/nano/kernel": ["Kernel", "KernelVfs", "MemFS", "ERRNO", "PROTOCOL_MAJOR", "SabChannel", "ST", "capProfiles", "spawnWorker"],
  "@userland-run/nano/runners/node": ["runNode", "registerNodertDelegate"],
  "@userland-run/nano/runners/wasm": ["runWasm", "registerWasmDelegate", "createWasiShim"],
  "@userland-run/nano/boa": ["BoaRuntime", "ScriptError", "registerBoaScripting", "default"],
  "@userland-run/nano/layout": ["VM", "VM_ABI_VERSION", "VM_STRUCT_SIZE", "MAX_FDS", "CWD_SIZE", "FD_ENTRY", "FS_REQUEST"],
};
step("every entry point imports under Node; NanoVM boots the packaged wasms", () => {
  writeFileSync(join(app, "smoke.mjs"), `
    import { readFileSync } from "node:fs";
    import { fileURLToPath } from "node:url";
    const want = ${JSON.stringify(WANT)};
    for (const [spec, names] of Object.entries(want)) {
      const m = await import(spec);
      const missing = names.filter((n) => !(n in m));
      if (missing.length) throw new Error(spec + " lacks " + missing.join(", "));
    }
    const { NanoVM } = await import("@userland-run/nano");
    const wasm = readFileSync(fileURLToPath(import.meta.resolve("@userland-run/nano/wasm/nano.wasm")));
    const vm = await NanoVM.create({ ramMB: 256, wasm });
    vm.addFile("/tmp/x", "ok");
    if (vm.readFileString("/tmp/x") !== "ok") throw new Error("VFS round trip");
    const syscalls = JSON.parse(readFileSync(fileURLToPath(import.meta.resolve("@userland-run/nano/wasm/nano-syscalls.json")), "utf8"));
    if (!Object.keys(syscalls).length) throw new Error("empty syscall manifest");
    // A guest that forks (the syscall corpus's proc.elf): its children run in
    // Workers loaded from the installed vm-worker.mjs. A missing worker entry
    // would only show as the main-thread fallback's warning.
    const warned = [];
    const warn = console.warn;
    console.warn = (m) => warned.push(String(m));
    // run() executes /bin/busybox with the argv; proc.elf ignores its argv.
    vm.addFile("/bin/busybox", new Uint8Array(readFileSync(${JSON.stringify(join(root, "test/sysdiff/bin/proc.elf"))})), 0o755);
    const fr = await vm.run("forker", { maxSteps: 4_000_000_000 });
    console.warn = warn;
    if (fr.exitCode !== 0 || !fr.stdout.includes("group/session checks child exit: 0")) throw new Error("forking guest: " + JSON.stringify(fr).slice(0, 300));
    if (warned.length) throw new Error("forking guest warned: " + warned.join("; "));
    vm.destroy();
    // The core a page loads from the CDN: the runtime with BusyBox embedded.
    const core = await NanoVM.create({ ramMB: 256, wasm: readFileSync(fileURLToPath(import.meta.resolve("@userland-run/nano/wasm/nano.busybox.wasm"))) });
    const er = await core.run("echo core-ok");
    if (er.exitCode !== 0 || er.stdout !== "core-ok\\n") throw new Error("nano.busybox.wasm: " + JSON.stringify(er).slice(0, 300));
    core.destroy();
    // Real workloads from the installed files: catches a module, worker entry,
    // fixture or vendored bundle the "files" list forgot.
    const { Kernel, registerBuiltinServices } = await import("@userland-run/nano/kernel");
    const { runNode, registerNodertDelegate } = await import("@userland-run/nano/runners/node");
    const kernel = new Kernel();
    await registerBuiltinServices(kernel);
    registerNodertDelegate(kernel);
    const src = "const zlib = require('zlib'); console.log(zlib.gunzipSync(zlib.gzipSync('packed')).toString(), [1,2,3].map((x) => x * 2).join())";
    const r = await runNode(kernel, { argv: ["node", "-e", src], source: src, cwd: "/", env: {}, timeoutMs: 40000 });
    if (r.exitCode !== 0 || r.stdout !== "packed 2,4,6\\n") throw new Error("runNode: " + JSON.stringify(r));
    const { BoaRuntime } = await import("@userland-run/nano/boa");
    const boa = await BoaRuntime.load(readFileSync(fileURLToPath(import.meta.resolve("@userland-run/nano/wasm/boa.wasm"))));
    if ((await boa.script("40 + 2")) !== 42) throw new Error("boa script");
    console.log("    node + boa + vm ran from the installed package");
    process.exit(0);
  `);
  run(process.execPath, ["smoke.mjs"], { cwd: app });
});

// 5. a bundled consumer: esbuild hoists the package's modules into one file.
// A dynamic import inside the package's graph makes it wrap them in lazy
// initializers; a consumer whose package says "sideEffects": false and only
// re-exports nano (`export * from`, as the SDK does) then never ran them, and
// NanoVM came out undefined (1.0.0-rc.2's vm-delegate.mjs). Each import shape
// is its own bundle, in such a package: one shape's init would cover the other's.
// Named imports, as an app writes them (a namespace import builds the module's
// namespace object, which runs its init).
step("bundled by esbuild: every export defined, NanoVM boots", () => {
  const dir = join(app, "bundle");
  mkdirSync(dir);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "bundled", private: true, type: "module", sideEffects: false }));
  const specs = Object.keys(WANT);
  specs.forEach((spec, i) => writeFileSync(join(dir, `re${i}.mjs`), `export * from ${JSON.stringify(spec)};\n`));
  const wasm = join(app, "node_modules/@userland-run/nano/wasm/nano.wasm");
  for (const shape of ["direct", "reexported"]) {
    // export * leaves out the default export
    const names = (spec) => WANT[spec].filter((n) => shape === "direct" || n !== "default");
    const local = (i, n) => `m${i}_${n}`;
    writeFileSync(join(dir, `${shape}.mjs`), `
      import { readFileSync } from "node:fs";
      ${specs.map((spec, i) => `import { ${names(spec).map((n) => `${n} as ${local(i, n)}`).join(", ")} } from ${shape === "direct" ? JSON.stringify(spec) : `"./re${i}.mjs"`};`).join("\n      ")}
      const got = { ${specs.flatMap((spec, i) => names(spec).map((n) => `${JSON.stringify(`${spec} ${n}`)}: ${local(i, n)}`)).join(", ")} };
      const undef = Object.keys(got).filter((k) => got[k] === undefined);
      if (undef.length) throw new Error("${shape}, bundled: undefined " + undef.join(", "));
      const vm = await m0_NanoVM.create({ ramMB: 256, wasm: readFileSync(process.argv[2]) });
      vm.addFile("/tmp/x", "ok");
      if (vm.readFileString("/tmp/x") !== "ok") throw new Error("${shape}, bundled: VFS round trip");
      vm.destroy();
      process.exit(0);
    `);
    run(bin("esbuild"), [`${shape}.mjs`, "--bundle", "--format=esm", "--platform=node", "--log-level=error", `--outfile=out/${shape}.mjs`], { cwd: dir });
    run(process.execPath, [`out/${shape}.mjs`, wasm], { cwd: dir });
  }
});

console.log(`\n=== package check: ${failed ? `${failed} FAILED` : "all passed"} ===`);
process.exit(failed ? 1 : 0);
