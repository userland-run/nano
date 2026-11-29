#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

// The official WebAssembly/wasi-testsuite (wasm32-wasip1: rust, c,
// assemblyscript) on the wasm tier (v1.0 WS-2d). Each test is a prebuilt
// module plus an optional JSON spec: args, env, a directory preopened as "/"
// (`root`), and the expected exit_code / stdout. Fetch the pinned suite with
// runners/wasm/test/wasi-testsuite-fetch.sh (or point WASI_TESTSUITE at a
// checkout of its prod/testsuite-base branch).
//
// wasi-testsuite.known lists the tests the tier fails today, with reasons;
// an unlisted failure fails the run, and so does a listed test that passes.

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Kernel, registerBuiltinServices } from "../../../kernel/index.mjs";
import { runWasm } from "../src/wasm-runtime.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const suiteRoot = process.env.WASI_TESTSUITE || join(here, ".cache", "wasi-testsuite");
if (!existsSync(join(suiteRoot, "tests"))) {
  console.log(`  SKIP: wasi-testsuite not fetched (run runners/wasm/test/wasi-testsuite-fetch.sh)`);
  process.exit(77);
}

const known = new Map();
for (const line of readFileSync(join(here, "wasi-testsuite.known"), "utf8").split("\n")) {
  const m = line.match(/^([\w/.+-]+)\s+(.+)$/);
  if (m && !line.startsWith("#")) known.set(m[1], m[2]);
}

/** Copy a host directory into the kernel VFS (the test's private root). */
function seed(kernel, hostDir, vfsDir) {
  kernel.vfs.mkdir(vfsDir, 0o755);
  if (!existsSync(hostDir)) return;
  for (const name of readdirSync(hostDir)) {
    const h = join(hostDir, name), v = `${vfsDir}/${name}`;
    if (statSync(h).isDirectory()) seed(kernel, h, v);
    else kernel.vfs.rootMem.createFile(v, new Uint8Array(readFileSync(h)));
  }
}

let passed = 0, knownFail = 0, unexpected = 0, stale = 0;
const filter = process.argv[2] ?? "";
for (const lang of ["rust", "c", "assemblyscript"]) {
  const dir = join(suiteRoot, "tests", lang, "testsuite", "wasm32-wasip1");
  if (!existsSync(dir)) continue;
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".wasm")).sort()) {
    const name = `${lang}/${basename(file, ".wasm")}`;
    if (filter && !name.includes(filter)) continue;
    const specPath = join(dir, basename(file, ".wasm") + ".json");
    const spec = existsSync(specPath) ? JSON.parse(readFileSync(specPath, "utf8")) : {};
    const kernel = new Kernel();
    await registerBuiltinServices(kernel);
    let preopens = [];
    if (spec.root) {
      seed(kernel, join(dir, spec.root), "/root");
      preopens = [{ guestPath: "/", hostPath: "/root", readonly: false }];
    }
    let r;
    try {
      r = await runWasm(kernel, {
        wasmBytes: new Uint8Array(readFileSync(join(dir, file))),
        argv: [file, ...(spec.args ?? [])], env: spec.env ?? {}, preopens, timeoutMs: 30_000,
      });
    } catch (e) {
      r = { exitCode: -1, stdout: "", error: String(e?.message ?? e) };
    }
    const wantExit = spec.exit_code ?? 0;
    const ok = r.exitCode === wantExit && (spec.stdout === undefined || r.stdout === spec.stdout);
    if (ok) {
      passed++;
      if (known.has(name)) { stale++; console.error(`  STALE: ${name} passes now — remove it from wasi-testsuite.known`); }
    } else if (known.has(name)) {
      knownFail++;
    } else {
      unexpected++;
      const why = r.error ? r.error : r.exitCode !== wantExit ? `exit ${r.exitCode}, want ${wantExit}` : `stdout ${JSON.stringify(r.stdout.slice(0, 80))}`;
      // The panic/assert message, not the (often empty) first stderr line.
      const msg = (r.stderr ?? "").split("\n").filter((l) => l.trim() && !/RUST_BACKTRACE|^unreachable$/.test(l)).slice(-1)[0];
      console.error(`  FAIL: ${name} (${why})${msg ? ` — ${msg.slice(0, 140)}` : ""}`);
    }
  }
}
for (const name of known.keys()) {
  // A known entry whose test doesn't exist any more is stale too.
  const [lang, test] = name.split("/");
  if (!existsSync(join(suiteRoot, "tests", lang, "testsuite", "wasm32-wasip1", `${test}.wasm`))) {
    stale++; console.error(`  STALE: ${name} no longer exists in the suite`);
  }
}
console.log(`\n=== wasi-testsuite (wasm32-wasip1): ${passed} pass, ${knownFail} known failures, ${unexpected} unexpected, ${stale} stale ===`);
process.exit(unexpected || stale ? 1 : 0);
