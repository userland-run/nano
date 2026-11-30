// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// The terminal (runners/riscv/host/tty-device.mjs, runners/riscv/src/tty.rs,
// term.rs) as real BusyBox programs see it, with setTty(true) + termInit():
// one device shared by every process, as on Linux. termios set by one process
// (stty) holds for the next, input reaches whichever process reads it, ^C
// signals the foreground process group, an interactive ash runs job control,
// and the VTE grid shows every process's output. Runs under the default fork
// mode; NANO_FORK=serialized runs it the other way.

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
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const vm = await NanoVM.create({ ramMB: 512, wasm: readFileSync(wasmPath) });
vm.addFile("/bin/busybox", new Uint8Array(readFileSync(bbPath)), 0o755);
await vm.run("busybox --install -s /bin", { maxSteps: 400_000_000 });
vm.termInit(40, 6);
vm.setTty(true);

/** Run a script on the terminal, typing `keys` (one string per pause) once it is running. */
async function onTty(script, keys = [], { pause = 80 } = {}) {
  vm.addFile("/tmp/t.sh", script + "\n", 0o755);
  const run = vm.run("sh /tmp/t.sh", { maxSteps: 8_000_000_000 });
  for (const k of [].concat(keys)) { await wait(pause); vm.writeStdin(k); }
  const timeout = wait(10_000).then(() => { throw new Error("timed out"); });
  const r = await Promise.race([run, timeout]);
  return { out: r.stdout, code: r.exitCode };
}

/** The grid as text rows (trailing blanks trimmed). */
function grid() {
  const s = vm.termSnapshot();
  const dv = new DataView(s.cells.buffer);
  const rows = [];
  for (let r = 0; r < s.rows; r++) {
    let line = "";
    for (let c = 0; c < s.cols; c++) { const ch = dv.getUint32((r * s.cols + c) * 8, true); line += ch ? String.fromCodePoint(ch) : " "; }
    rows.push(line.trimEnd());
  }
  return { rows, s };
}

await test("a terminal: isatty, its size, cooked-mode flags, ONLCR", async () => {
  const { out } = await onTty("stty size; [ -t 0 ] && [ -t 1 ] && echo tty; stty -a | tr ' ;' '\\n\\n' | grep -x -e icanon -e echo -e isig -e onlcr | sort | tr '\\n' ,");
  eq(out, "6 40\r\ntty\r\necho,icanon,isig,onlcr,", "stty");
});

await test("cooked mode: echo, erase, the line delivered on Enter", async () => {
  const { out } = await onTty('read x; echo "got:$x"', ["abc\x7fd\r"]);
  eq(out, "abc\b \bd\r\ngot:abd\r\n", "edited line");
});

await test("^D at the start of a line is end-of-file", async () => {
  const { out, code } = await onTty('cat; echo "rc=$?"', ["hi\r", "\x04"]);
  eq(out, "hi\r\nhi\r\nrc=0\r\n", "cat to EOF");
  eq(code, 0, "exit");
});

await test("termios is the terminal's: stty in one process holds for the next", async () => {
  const { out } = await onTty("stty -echo; stty -a | tr ' ;' '\\n\\n' | grep -x -e echo -e -echo; stty echo");
  eq(out, "-echo\r\n", "after stty -echo");
});

await test("raw mode set by stty reaches a reader in a pipeline", async () => {
  const { out } = await onTty("stty -icanon min 1; dd bs=1 count=3 2>/dev/null | od -An -c; stty icanon", ["xyz"]);
  eq(out, "   x   y   z\r\n", "three raw bytes");
});

await test("stty -echo hides what read gets", async () => {
  const { out } = await onTty('stty -echo; read pw; stty echo; echo "len=${#pw}"', ["hunter2\r"]);
  eq(out, "len=7\r\n", "nothing echoed");
});

await test("^C signals the foreground process group: the child dies, the shell runs its trap", async () => {
  const { out, code } = await onTty("trap 'echo int-in-sh' INT; cat; echo \"rc=$?\"", ["\x03"]);
  // "^C" is the echo (ECHOCTL); a non-interactive shell starts no new line, as on Linux.
  eq(out, "^Cint-in-sh\r\nrc=130\r\n", "trap + child status");
  eq(code, 0, "script exit");
});

await test("^C ends a script without a trap", async () => {
  const { out, code } = await onTty("cat; echo not-reached", ["\x03"]);
  eq(out, "^C", "echo only");
  eq(code, 130, "killed by SIGINT");
});

await test("input typed before anyone reads it waits for the reader", async () => {
  const { out } = await onTty('sleep 0.3; read x; echo "got:$x"', ["early\r"]);
  eq(out, "early\r\ngot:early\r\n", "type-ahead");
});

await test("resizing the terminal sends SIGWINCH to the foreground job", async () => {
  vm.addFile("/tmp/t.sh", "trap 'stty size' WINCH; sleep 0.4; sleep 0.1\n", 0o755);
  const run = vm.run("sh /tmp/t.sh", { maxSteps: 8_000_000_000 });
  await wait(100);
  vm.termResize(50, 6);
  const r = await run;
  vm.termResize(40, 6);
  eq(r.stdout, "6 50\r\n", "the trap saw the new size");
});

await test("interactive ash: job control, ^C back to the prompt, pipelines, jobs", async () => {
  let out = "";
  const run = vm.run("sh -i", { maxSteps: 40_000_000_000, onStdout: (t) => { out += t; } });
  const until = async (re, from) => {
    for (const t0 = Date.now(); !re.test(out.slice(from));) {
      if (Date.now() - t0 > 5000) throw new Error(`no ${re} in ${JSON.stringify(out.slice(from))}`);
      await wait(20);
    }
  };
  const type = async (keys, re) => { const from = out.length; vm.writeStdin(keys); await until(re, from); return out.slice(from); };
  await until(/# $/, 0);
  await type("sleep 5\r", /sleep 5\r\n/);
  await wait(200);
  eq(await type("\x03", /# $/), "^C\r\n/ # ", "^C ends the job");
  eq(await type("echo rc=$?\r", /# $/), "echo rc=$?\r\nrc=130\r\n/ # ", "its status");
  eq(await type("echo abc | tr a-z A-Z\r", /# $/), "echo abc | tr a-z A-Z\r\nABC\r\n/ # ", "a foreground pipeline");
  await type("(sleep 0.2; echo bgdone) &\r", /# $/);
  const done = await type("wait; echo waited\r", /waited\r\n[\s\S]*# $/);
  if (!/bgdone/.test(out) || !/Done/.test(out)) throw new Error(`background job: ${JSON.stringify(out.slice(-200))}`);
  if (/job control turned off/.test(out)) throw new Error("ash has no job control");
  eq(/waited/.test(done), true, "wait returned");
  vm.writeStdin("exit\r");
  eq((await run).exitCode, 0, "ash exits");
});

await test("the VTE grid: cursor addressing, attributes, every process's output", async () => {
  vm.termInit(20, 4);
  await onTty("printf 'ab\\033[2;3Hxy\\033[1;1H\\033[1mZ\\033[0m'; sh -c \"printf '\\\\033[4;1Hchild'\"");
  const { rows, s } = grid();
  eq(rows[0], "Zb", "row 1");
  eq(rows[1], "  xy", "row 2");
  eq(rows[3], "child", "a child process's output");
  eq((s.cells[6] & 1) === 1, true, "Z is bold");
});

await test("the VTE grid scrolls into scrollback", async () => {
  vm.termInit(20, 4);
  await onTty("printf '1\\n2\\n3\\n4\\n5\\n6'");
  const { rows, s } = grid();
  eq(rows.join("|"), "3|4|5|6", "live screen");
  eq(s.scrollMax, 2, "two lines in scrollback");
  vm.termInit(40, 6);
});

console.log(`\n=== terminal (tty): ${passed} passed, ${failed} failed ===`);
process.exit(failed ? 1 : 0);
