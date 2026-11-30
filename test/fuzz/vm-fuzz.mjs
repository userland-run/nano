#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// Emulator fuzz smoke (v1.0 WS-2a/2f) against the REAL wasm build — the
// guest controls everything a fuzzer would: its code, its ELF headers, and
// every syscall argument. The invariant is the host's: whatever the guest
// does, the wasm never traps or aborts, nothing hangs, and the VM runs the
// next program normally.
//
//   decode — random instruction streams (32-bit encodings per major opcode,
//            compressed halfwords, raw words) in an RWX segment
//   elf    — mutated ELF headers / program headers / truncation
//   sys    — table-driven random syscalls: implemented numbers (from
//            syscall.rs), random fds/flags/sizes, pointers into the guest
//            image or wild; buffers full of escape sequences for the terminal
//
//   node test/fuzz/vm-fuzz.mjs [--target T] [--seed S] [--case I] [--cases N]
//   FUZZ_SCALE=20 for nightly. Needs wasm/nano.wasm (SKIPs, 77, without).

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { rng, caseSeed } from "./rng.mjs";
import { parseSyscalls } from "../../tools/lib/syscalls.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const wasmPath = process.env.NANOVM_WASM || join(root, "wasm/nano.wasm");
if (!existsSync(wasmPath)) { console.log("  SKIP: vm fuzz (no wasm/nano.wasm — make build-minimal)"); process.exit(77); }
const { NanoVM } = await import("../../runners/riscv/host/nanovm.mjs");

const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const SEED = Number(opt("seed", 20261129)) >>> 0;
const SCALE = Number(process.env.FUZZ_SCALE ?? 1);
const FIRST = Number(opt("case", 0));
const ONLY = opt("target");
const CASE_MS = 20_000;
const MAX_STEPS = 400_000;

// ---------- a minimal RV64 ELF: one RWX PT_LOAD mapping the whole file ----------
const BASE = 0x10000, CODE_OFF = 0x1000;
function makeElf(code, data = new Uint8Array(0), dataOff = 0x3000) {
  const size = Math.max(CODE_OFF + code.length, dataOff + data.length);
  const f = new Uint8Array(size);
  const dv = new DataView(f.buffer);
  f.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]);
  dv.setUint16(16, 2, true); dv.setUint16(18, 243, true); dv.setUint32(20, 1, true);
  dv.setBigUint64(24, BigInt(BASE + CODE_OFF), true); // e_entry
  dv.setBigUint64(32, 64n, true);                      // e_phoff
  dv.setUint16(52, 64, true); dv.setUint16(54, 56, true); dv.setUint16(56, 1, true);
  dv.setUint32(64, 1, true); dv.setUint32(68, 7, true); // PT_LOAD, RWX
  dv.setBigUint64(72, 0n, true); dv.setBigUint64(80, BigInt(BASE), true); dv.setBigUint64(88, BigInt(BASE), true);
  dv.setBigUint64(96, BigInt(size), true); dv.setBigUint64(104, BigInt(size + 0x4000), true); dv.setBigUint64(112, 0x1000n, true);
  f.set(code, CODE_OFF);
  f.set(data, dataOff);
  return f;
}

// ---------- encoders for the syscall driver ----------
const I = (op, rd, f3, rs1, imm) => ((imm & 0xfff) << 20 | rs1 << 15 | f3 << 12 | rd << 7 | op) >>> 0;
const ADDI = (rd, rs1, imm) => I(0x13, rd, 0, rs1, imm);
const LD = (rd, rs1, off) => I(0x03, rd, 3, rs1, off);
const AUIPC = (rd, imm20) => ((imm20 << 12) | rd << 7 | 0x17) >>> 0;
const JAL = (rd, off) => {
  const o = off & 0x1fffff;
  return (((o >> 20) & 1) << 31 | ((o >> 1) & 0x3ff) << 21 | ((o >> 11) & 1) << 20 | ((o >> 12) & 0xff) << 12 | rd << 7 | 0x6f) >>> 0;
};
const ECALL = 0x00000073;
const words = (ws) => { const b = new Uint8Array(ws.length * 4); const dv = new DataView(b.buffer); ws.forEach((w, i) => dv.setUint32(i * 4, w, true)); return b; };

// ---------- targets ----------
// Legal instruction words from the riscv-tests binaries (every extension nano
// implements): random register fields on legal encodings reach far deeper
// into the decoder/executor than random words, which the strict decoder
// rejects at the first instruction.
const CORPUS32 = [], CORPUS16 = [];
{
  const isaDir = join(root, "test/isa/bin");
  const { readdirSync } = await import("node:fs");
  for (const f of existsSync(isaDir) ? readdirSync(isaDir).filter((x) => x.endsWith(".elf")) : []) {
    const b = readFileSync(join(isaDir, f));
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const phoff = Number(dv.getBigUint64(32, true)), phnum = dv.getUint16(56, true);
    for (let p = 0; p < phnum; p++) {
      const ph = phoff + p * 56;
      if (dv.getUint32(ph, true) !== 1 || !(dv.getUint32(ph + 4, true) & 1)) continue; // PT_LOAD, PF_X
      const off = Number(dv.getBigUint64(ph + 8, true)), sz = Number(dv.getBigUint64(ph + 32, true));
      for (let o = off; o + 2 <= off + sz;) {
        const h = dv.getUint16(o, true);
        if ((h & 3) !== 3) { if (h) CORPUS16.push(h); o += 2; continue; }
        if (o + 4 > off + sz) break;
        const w = dv.getUint32(o, true);
        if (w !== ECALL) CORPUS32.push(w);
        o += 4;
      }
    }
  }
}
const hello = readFileSync(join(root, "test/hello.elf"));
const { implemented } = parseSyscalls(readFileSync(join(root, "runners/riscv/src/syscall.rs"), "utf8"));
// Calls that can legitimately park the single-threaded guest forever (nothing
// else will ever wake it), or that replace/fork the image mid-table.
const NO = new Set([98, 73, 72, 22, 260, 95, 101, 115, 133, 137, 202, 242, 220, 221, 93, 94, 435]);
const NRS = implemented.filter((n) => !NO.has(n));

const TARGETS = {
  decode(r) {
    // Fill the whole 8 KiB code region so short jumps land on code.
    const code = new Uint8Array(0x2000);
    const dv = new DataView(code.buffer);
    let off = 0;
    while (off + 4 <= code.length) {
      const kind = r.int(4);
      if (kind === 0 && CORPUS16.length) { // a real compressed instruction
        dv.setUint16(off, r.pick(CORPUS16), true); off += 2; continue;
      }
      let w;
      if (kind === 3 && r.int(4) === 0) w = (r.next() * 2 ** 32) >>> 0; // a raw word now and then
      else {
        w = CORPUS32.length ? r.pick(CORPUS32) : 0x13;
        // Re-roll rd / rs1 / rs2: same instruction, different registers.
        if (r.int(2)) w = (w & ~(31 << 7)) | (r.int(32) << 7);
        if (r.int(2)) w = (w & ~(31 << 15)) | (r.int(32) << 15);
        if (r.int(3) === 0) w = (w & ~(31 << 20)) | (r.int(32) << 20);
        w >>>= 0;
        const op = w & 0x7f;
        // Keep control flow mostly inside the region: short branch/jal
        // offsets; register-indirect jumps (random targets) only rarely.
        if (op === 0x63) { const o = (r.int(64) - 32) * 4 & 0x1fff; w = (w & 0x01fff07f) | ((o >> 12) & 1) << 31 | ((o >> 5) & 0x3f) << 25 | ((o >> 1) & 0xf) << 8 | ((o >> 11) & 1) << 7; w >>>= 0; }
        if (op === 0x6f) { const rd = (w >> 7) & 31; w = JAL(rd, (r.int(64) - 32) * 4); }
        if (op === 0x67 && r.int(8)) w = ADDI(r.int(32), r.int(32), r.int(4096) - 2048);
      }
      if (w === ECALL) w = 0x00100073; // ebreak: no syscalls from random code (see the sys target)
      dv.setUint32(off, w, true); off += 4;
    }
    return { elf: makeElf(code) };
  },

  elf(r) {
    const e = new Uint8Array(hello);
    const dv = new DataView(e.buffer);
    const phoff = Number(dv.getBigUint64(32, true));
    for (let k = 0; k < 1 + r.int(3); k++) {
      const ph = phoff + 56 * r.int(4);
      const big = r.u64();
      switch (r.int(9)) {
        case 0: e[r.int(Math.min(e.length, 512))] = r.int(256); break;
        case 1: dv.setUint16(56, r.pick([0, 1, 8, 9, 64, 0xffff]), true); break;         // e_phnum
        case 2: dv.setBigUint64(32, r.pick([0n, 1n, BigInt(e.length - 8), big]), true); break; // e_phoff
        case 3: if (ph + 56 <= e.length) dv.setBigUint64(ph + 8, big, true); break;      // p_offset
        case 4: if (ph + 56 <= e.length) dv.setBigUint64(ph + 32, big, true); break;     // p_filesz
        case 5: if (ph + 56 <= e.length) dv.setBigUint64(ph + 40, big, true); break;     // p_memsz
        case 6: if (ph + 56 <= e.length) dv.setBigUint64(ph + 16, big, true); break;     // p_vaddr
        case 7: dv.setBigUint64(24, big, true); break;                                     // e_entry
        case 8: return { elf: e.subarray(0, r.int(e.length)) };
      }
    }
    return { elf: e };
  },

  sys(r) {
    // Data area at BASE+0x3000: strings, iovecs, escape-heavy bytes, scratch.
    const DATA = BASE + 0x3000;
    const data = new Uint8Array(0x2000);
    const enc = new TextEncoder();
    const strs = ["/tmp/f\0", "/\0", "/bin/sh\0", ".\0", "/tmp\0", "\x1b[2J\x1b[H\x1b]0;t\x07\x1b[38;2;1;2;3m\x1b[?1049h\x1b[999;999H\0"];
    let o = 0;
    for (const s of strs) { data.set(enc.encode(s), o); o += 64; }
    const ESC = o; // terminal torture: random CSI/OSC/UTF-8 fragments
    for (let i = 0; i < 1024; i++) data[ESC + i] = r.pick([0x1b, 0x5b, 0x5d, 0x3b, 0x3f, 0x07, 0x9b, 0xe2, 0x80, 0xff, 0x30 + r.int(10), 0x40 + r.int(60)]);
    const IOV = ESC + 1024; // two iovecs into the data area
    const dv = new DataView(data.buffer);
    dv.setBigUint64(IOV, BigInt(DATA), true); dv.setBigUint64(IOV + 8, 64n, true);
    dv.setBigUint64(IOV + 16, BigInt(DATA + ESC), true); dv.setBigUint64(IOV + 24, BigInt(r.pick([0, 1, 1024, 0x7fffffff])), true);
    // A struct itimerval { interval 0, value 2 s } for the case's first call:
    // a call that blocks for good (a read of its own empty pipe — real
    // blocking since concurrent processes) ends the case with SIGALRM, as a
    // syscall fuzzer on Linux arms alarm(); it also exercises a signal
    // interrupting a parked call. Fixed bytes, so no randomness is consumed
    // and earlier repro seeds stay valid.
    const ITV = IOV + 32;
    dv.setBigUint64(ITV + 16, 2n, true);
    const SCRATCH = BigInt(DATA + 0x1000);
    const arg = () => r.pick([
      () => BigInt(r.int(8)), () => BigInt(r.int(16)) - 4n, () => r.u64(), () => BigInt(r.u32()),
      () => BigInt(DATA + 64 * r.int(strs.length)), () => BigInt(DATA + IOV), () => BigInt(DATA + ESC), () => SCRATCH,
      () => BigInt(r.pick([0, 1, 2, 64, 1024, 4096, 65536])), () => -100n & 0xffffffffffffffffn, // AT_FDCWD
    ])();
    const n = 4 + r.int(40);
    const table = new Uint8Array((n + 2) * 56);
    const tv = new DataView(table.buffer);
    tv.setBigUint64(0, 103n, true); // setitimer(ITIMER_REAL, &itv, NULL)
    tv.setBigUint64(16, BigInt(DATA + ITV), true);
    for (let j = 0; j < n; j++) {
      const i = j + 1;
      const nr = r.int(10) === 0 ? r.int(500) : r.pick(NRS);
      if (NO.has(nr)) { tv.setBigUint64(i * 56, 172n, true); continue; } // getpid instead
      tv.setBigUint64(i * 56, BigInt(nr), true);
      for (let a = 1; a < 7; a++) tv.setBigUint64(i * 56 + a * 8, arg(), true);
      if (nr === 64 && r.int(2)) { // write(1|2, escapes, len): the in-wasm terminal
        tv.setBigUint64(i * 56 + 8, BigInt(1 + r.int(2)), true);
        tv.setBigUint64(i * 56 + 16, BigInt(DATA + ESC), true);
        tv.setBigUint64(i * 56 + 24, BigInt(r.int(1024)), true);
      }
    }
    tv.setBigUint64((n + 1) * 56, 94n, true); // exit_group(0)
    // t0 = &table; loop { a7,a0..a5 = *t0; ecall; t0 += 56 }
    const TABLE_AT = 0x2000; // file offset, after the code page
    // auipc t0, 1 → t0 = pc + 4096 = the table (TABLE_AT = CODE_OFF + 0x1000).
    const code = words([AUIPC(5, (TABLE_AT - CODE_OFF) >> 12), LD(17, 5, 0), LD(10, 5, 8), LD(11, 5, 16), LD(12, 5, 24), LD(13, 5, 32), LD(14, 5, 40), LD(15, 5, 48), ECALL, ADDI(5, 5, 56), JAL(0, -36)]);
    const elf = makeElf(code, data, 0x3000);
    elf.set(table.subarray(0, Math.min(table.length, 0x1000)), TABLE_AT);
    return { elf };
  },
};
// The table must fit between the code page and the data area.
if (56 * 46 > 0x1000) throw new Error("syscall table overflows its page");

const DEFAULT_CASES = { decode: 400, elf: 300, sys: 300 };
if (process.env.FUZZ_DUMP) { // write one case's ELF for debugging: FUZZ_DUMP=path --target T --case I
  const { writeFileSync } = await import("node:fs");
  writeFileSync(process.env.FUZZ_DUMP, TARGETS[ONLY](rng(caseSeed(SEED ^ ONLY.charCodeAt(0), FIRST))).elf);
  process.exit(0);
}

const wasm = new Uint8Array(readFileSync(wasmPath));
let vm = await NanoVM.create({ ramMB: 256, wasm });
const sanity = async () => {
  const r = await vm._execute(hello, ["hello"], [], { maxSteps: 2_000_000 });
  return r.exitCode === 0 && /Hello/i.test(r.stdout);
};
if (!(await sanity())) { console.error("  FAIL: hello.elf does not run on a fresh VM — fuzzing would be meaningless"); process.exit(1); }

let failures = 0;
for (const [target, gen] of Object.entries(TARGETS)) {
  if (ONLY && target !== ONLY) continue;
  const cases = Number(opt("cases", Math.round(DEFAULT_CASES[target] * SCALE)));
  const outcomes = {};
  const t0 = Date.now();
  const X = () => vm._exports;
  const insns = () => (X().debug_block_insns ? Number(X().debug_block_insns()) + Number(X().debug_baseline_insns()) : 0);
  const insn0 = insns();
  let bad = null;
  for (let i = FIRST; i < FIRST + cases && !bad; i++) {
    const r = rng(caseSeed(SEED ^ target.charCodeAt(0), i));
    const { elf } = gen(r);
    let timer;
    const timeout = new Promise((res) => { timer = setTimeout(() => res({ hang: true }), CASE_MS); });
    let res;
    try {
      res = await Promise.race([vm._execute(elf, ["fuzz"], [], { maxSteps: MAX_STEPS }), timeout]);
    } catch (e) {
      const msg = String(e?.message ?? e);
      // A clean loader refusal is an answer; anything else came out of the wasm.
      if (/^vm_load_elf failed/.test(msg)) res = { rejected: true };
      else res = { crash: `${e?.name}: ${msg.split("\n")[0]}` };
    } finally { clearTimeout(timer); }
    let label;
    if (res.hang) { bad = `case ${i} hung > ${CASE_MS / 1000}s`; vm.cancelRun?.(); }
    else if (res.crash) bad = `case ${i}: ${res.crash}`;
    else if (res.rejected) label = "rejected";
    else label = res.exitCode >= 128 ? `sig${res.exitCode - 128}` : res.exitCode === 0 ? "exit0" : "exit";
    if (label) outcomes[label] = (outcomes[label] ?? 0) + 1;
    // The VM must still be sound for the next program.
    if (!bad && i % 50 === 49 && !(await sanity())) bad = `after case ${i}: hello.elf no longer runs`;
    if (bad) {
      failures++;
      console.error(`  FAIL: ${target}: ${bad} — node test/fuzz/vm-fuzz.mjs --target ${target} --seed ${SEED} --case ${i} --cases 1`);
      vm = await NanoVM.create({ ramMB: 256, wasm });
    }
  }
  if (!bad && !(await sanity())) { failures++; console.error(`  FAIL: ${target}: hello.elf no longer runs after the target`); }
  else if (!bad) {
    const ran = insns() - insn0;
    console.log(`  PASS: ${target}: ${cases} cases, ${ran ? `${(ran / 1e6).toFixed(1)}M insns, ` : ""}${Date.now() - t0} ms (${Object.entries(outcomes).map(([k, v]) => `${k} ${v}`).join(", ")})`);
  }
}
console.log(`\n=== vm fuzz (seed ${SEED}, scale ${SCALE}): ${failures ? `${failures} target(s) FAILED` : "all targets clean"} ===`);
process.exit(failures ? 1 : 0);
