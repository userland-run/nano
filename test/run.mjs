#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

/**
 * NanoVM RISC-V interpreter test - runs a RISC-V ELF on the command line via Node.js + WASM.
 *
 * Usage:  node test/run.mjs [path-to-elf]
 *         node test/run.mjs images/busybox --cmd ls /tmp
 * Default ELF: test/hello.elf
 */
import { appendFileSync, readFileSync } from "fs";
import { dirname, resolve } from "path";
import { fileURLToPath } from "url";
import { MemFS } from "./memfs.mjs";
import { vectoredIo, iovTotal } from "../runners/riscv/host/vectored.mjs";
import { randomFill } from "../runners/riscv/host/random.mjs";
import { applyUtimens } from "../runners/riscv/host/utimens.mjs";
import { statfsOf, writeStatfs } from "../runners/riscv/host/mounted-fs.mjs";
import { VM, FD_ENTRY, FS_REQUEST, CWD_SIZE } from "../runners/riscv/host/vm-layout.generated.mjs";
const REG = (n) => VM.x + n * 8;

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..");

// --- Load binaries ---
const elfPath = process.argv[2] || resolve(__dirname, "hello.elf");
const wasmPath = process.env.NANOVM_WASM || resolve(root, "wasm/nano.wasm");

const wasmBytes = readFileSync(wasmPath);
const elfBytes = readFileSync(elfPath);

console.error(`WASM: ${wasmPath} (${wasmBytes.length} bytes)`);
console.error(`ELF:  ${elfPath} (${elfBytes.length} bytes)`);

// --- Create shared memory ---
// Auto-detect bundled builds: if WASM > 1MB, reserve headroom for the data section.
// NANOVM_RAM_MB env var overrides auto-detection.
const wasmSizeMB = wasmBytes.length / (1024 * 1024);
const defaultRAM = wasmSizeMB > 1 ? Math.floor(2000 - wasmSizeMB - 20) : 2000;
const RAM_MB = parseInt(process.env.NANOVM_RAM_MB || String(defaultRAM), 10);
const ramPages = Math.floor((RAM_MB * 1024 * 1024) / 65536);
const maxPages = 32768; // 2GB hard max
const memory = new WebAssembly.Memory({ initial: Math.min(ramPages, maxPages), maximum: maxPages, shared: true });

// --- Console output collection ---
let stdout = "";
let stderr = "";
const trace = process.argv.includes('--trace');
const syscallTrace = [];
const syscallCounts = {};
// Syscall-coverage ledger: NANO_SYSCALL_LEDGER=<file> appends each distinct
// syscall number once (needs a `trace` build; see tools/coverage-report.mjs).
const SC_LEDGER = (() => {
  const path = process.env.NANO_SYSCALL_LEDGER;
  if (!path) return null;
  const seen = new Set();
  return (nr) => { if (!seen.has(nr)) { seen.add(nr); appendFileSync(path, nr + "\n"); } };
})();

// --- Optional stdin feed ---
// `--stdin` reads all of fd 0 (a pipe or redirected file) up front, so guest
// reads on stdin drain it and then see EOF — matching `cat < file` semantics.
// Without the flag, stdin reads return EOF immediately (legacy behavior).
const useStdin = process.argv.includes('--stdin');
let stdinData = new Uint8Array(0);
if (useStdin) {
  try { stdinData = new Uint8Array(readFileSync(0)); }
  catch (e) { console.error(`[run] --stdin: failed to read stdin: ${e.message}`); }
}
let stdinPos = 0;

const imports = {
  env: {
    memory,
    abort_js()   { console.error("abort_js() called!"); process.exit(1); },
    debug_log(v) {
      const tag = (v >>> 24) & 0xFF;
      // Context switch diagnostics always print
      if (tag === 0x0F) {
        const from = v & 0xFF;
        const to = (v >>> 8) & 0xFF;
        const reason = (v >>> 16) & 0xFF;
        const reasons = ['?', 'futex_wait', 'epoll_wait', 'exit'];
        console.error(`  [SWITCH] ${from}→${to} (${reasons[reason] || '?'})`);
        return;
      }
      // Epoll debug (tag 0x0D = epoll_ctl, 0x0E = epoll_pwait event)
      if (tag === 0x0D) {
        const op = v & 0xF;
        const fd = (v >>> 4) & 0xFF;
        const events = (v >>> 12) & 0xFF;
        const data_lo = (v >>> 20) & 0xFF;
        const ops = ['?', 'ADD', 'DEL', 'MOD'];
        console.error(`  [EPOLL_CTL] ${ops[op]||op} fd=${fd} events=0x${events.toString(16)} data_lo=${data_lo}`);
        return;
      }
      if (tag === 0x0E) {
        const idx = v & 0xFF;
        const events = (v >>> 8) & 0xFF;
        const data_lo = (v >>> 16) & 0xFFFF;
        console.error(`  [EPOLL_RET] idx=${idx} events=0x${events.toString(16)} data_lo=${data_lo}`);
        return;
      }
      if (SC_LEDGER && tag === 0x0A) SC_LEDGER(v & 0xFFFF);
      if (!trace) return;
      const val = v & 0xFFFF;
      if (tag === 0x0A) {
        syscallCounts[val] = (syscallCounts[val] || 0) + 1;
        syscallTrace.push(val);
        if (syscallTrace.length > 500) syscallTrace.shift();
      }
    },
    emscripten_random() { return Math.random(); }, // pre-0.4 wasm builds only
    host_random_fill(ptr, len) { randomFill(memory.buffer, ptr >>> 0, len >>> 0); },
    // No pipe buffer in this harness: report "empty, both ends open".
    host_pipe_state() { return (1 << 24) | (1 << 25); },
    emscripten_date_now() { return Date.now(); },
    host_now_ms() { return performance.timeOrigin + performance.now(); },
    console_write(fd, ptr, len) {
      const bytes = new Uint8Array(memory.buffer, ptr, len);
      const text = new TextDecoder().decode(bytes);
      if (fd === 2) { stderr += text; process.stderr.write(text); }
      else          { stdout += text; process.stdout.write(text); }
    },
  },
};

// --- Instantiate WASM ---
const { instance } = await WebAssembly.instantiate(wasmBytes, imports);
const X = instance.exports;

// --- Create VM ---
const RAM_SIZE = RAM_MB * 1024 * 1024;
const vmPtr = X.vm_create(RAM_SIZE);
if (vmPtr === 0) { console.error("vm_create failed"); process.exit(1); }

const ramPtr  = X.vm_ram_ptr(vmPtr);
const ramSize = X.vm_ram_size(vmPtr);

// --- Optional tty mode (--tty): make std fds report as a terminal (isatty) ---
if (process.argv.includes("--tty") && X.vm_tty_enable) {
  X.vm_tty_enable(vmPtr, 1, 80, 25);
  console.error("tty mode enabled (80x25)");
}

// --- Push --stdin data into the in-VM tty ring (new wasm). Older wasm without
//     vm_stdin_push falls back to the SYS_READ drain in processFsRequest. ---
if (useStdin && X.vm_stdin_push && stdinData.length > 0) {
  const p = X.malloc(stdinData.length);
  new Uint8Array(memory.buffer).set(stdinData, p);
  X.vm_stdin_push(vmPtr, p, stdinData.length);
}
if (useStdin && X.vm_stdin_eof) X.vm_stdin_eof(vmPtr);

console.error(`VM created: ptr=${vmPtr}  RAM base=${ramPtr} size=${ramSize} (${(ramSize/1024/1024)|0} MB)`);
console.error(`vm_struct_size = ${X.vm_struct_size()}`);

// --- Copy ELF into guest RAM at guest offset 0 ---
const mem = new Uint8Array(memory.buffer);
mem.set(elfBytes, ramPtr);               // physical WASM addr = ramPtr, guest offset = 0

// --- Load ELF (elf_offset is guest-relative, not physical) ---
const loadRc = X.vm_load_elf(vmPtr, 0, elfBytes.length);
if (loadRc !== 0) { console.error(`vm_load_elf failed: ${loadRc}`); process.exit(1); }

const entryPC = X.debug_pc(vmPtr);
console.error(`ELF loaded – entry PC = 0x${entryPC.toString(16)}`);

// --- Overwrite argv if --cmd flag is specified ---
// Usage: node run.mjs busybox --cmd echo hello world
const cmdIdx = process.argv.indexOf("--cmd");
if (cmdIdx !== -1 && cmdIdx + 1 < process.argv.length) {
  const args = process.argv.slice(cmdIdx + 1); // [applet, arg1, arg2, ...]
  const enc = new TextEncoder();
  const dv = new DataView(memory.buffer);

  // Collect env vars: --env KEY=VALUE flags + defaults for Node.js
  const envVars = [];
  // Default env vars that help Node.js run in our single-threaded emulator
  envVars.push("UV_THREADPOOL_SIZE=0");
  envVars.push("HOME=/root");
  envVars.push("PATH=/usr/local/bin:/usr/bin:/bin");
  envVars.push("TERM=xterm");
  // Parse --env flags from command line (before --cmd)
  {
    const scanEnd = cmdIdx;
    const scanArgs = process.argv.slice(3, scanEnd);
    for (let i = 0; i < scanArgs.length; i++) {
      if (scanArgs[i] === '--env' && i + 1 < scanArgs.length) {
        envVars.push(scanArgs[++i]);
      }
    }
  }

  // Write arg strings at the top of the stack string area
  let strGuest = RAM_SIZE - 4096 - 64;
  const argGuestAddrs = [];
  for (const arg of args) {
    const bytes = enc.encode(arg + "\0");
    argGuestAddrs.push(strGuest);
    mem.set(bytes, ramPtr + strGuest);
    strGuest += bytes.length;
  }

  // Write env strings right after argv strings
  const envGuestAddrs = [];
  for (const env of envVars) {
    const bytes = enc.encode(env + "\0");
    envGuestAddrs.push(strGuest);
    mem.set(bytes, ramPtr + strGuest);
    strGuest += bytes.length;
  }

  // Read current sp and auxv from existing stack
  const sp = Number(dv.getBigUint64(vmPtr + REG(2), true)); // x[2]

  // Current layout: [argc=1][argv0 ptr][NULL][NULL][auxv...]
  // auxv starts at sp + 32
  const auxvStart = sp + 32;
  const auxvPairs = [];
  let auxOff = auxvStart;
  for (let i = 0; i < 16; i++) { // max 16 pairs safety limit
    const atype = Number(dv.getBigUint64(ramPtr + auxOff, true));
    const aval = dv.getBigUint64(ramPtr + auxOff + 8, true);
    auxvPairs.push([atype, aval]);
    auxOff += 16;
    if (atype === 0) break; // AT_NULL
  }

  // Rebuild stack at a lower address to avoid overlap
  const argc = args.length;
  const envc = envGuestAddrs.length;
  const stackDataSize = 8 + (argc + 1) * 8 + (envc + 1) * 8 + auxvPairs.length * 16;
  let newSp = (sp - 512 - stackDataSize) & ~0xF; // 16-byte aligned, enough room

  let pos = newSp;
  dv.setBigUint64(ramPtr + pos, BigInt(argc), true); pos += 8;
  for (const addr of argGuestAddrs) {
    dv.setBigUint64(ramPtr + pos, BigInt(addr), true); pos += 8;
  }
  dv.setBigUint64(ramPtr + pos, 0n, true); pos += 8; // argv NULL
  for (const addr of envGuestAddrs) {
    dv.setBigUint64(ramPtr + pos, BigInt(addr), true); pos += 8;
  }
  dv.setBigUint64(ramPtr + pos, 0n, true); pos += 8; // envp NULL
  for (const [atype, aval] of auxvPairs) {
    dv.setBigUint64(ramPtr + pos, BigInt(atype), true); pos += 8;
    dv.setBigUint64(ramPtr + pos, aval, true); pos += 8;
  }

  // Update x[2] = sp
  dv.setBigUint64(vmPtr + REG(2), BigInt(newSp), true);
  console.error(`argv[0..${argc-1}] = [${args.join(", ")}]  sp: 0x${newSp.toString(16)}`);
  console.error(`envp[0..${envc-1}] = [${envVars.join(", ")}]`);
}

// ============================================================
// VFS Setup
// ============================================================
const memfs = new MemFS();

// Seed standard directories and files
memfs.createDir("/bin");
memfs.createExecutable("/bin/busybox", "");
memfs.createSymlink("/bin/sh", "busybox");
memfs.createDir("/dev");
memfs.createFile("/dev/null", "");
memfs.createDir("/etc");
memfs.createFile("/etc/passwd", "root:x:0:0:root:/root:/bin/sh\n");
memfs.createFile("/etc/group", "root:x:0:\n");
memfs.createFile("/etc/hostname", "nanovm\n");
memfs.createDir("/etc/ssl");
memfs.createFile("/etc/ssl/openssl.cnf", "[openssl_init]\n");
memfs.createDir("/home");
memfs.createDir("/proc/self");
memfs.createSymlink("/proc/self/exe", "/bin/busybox");
memfs.createFile("/proc/cpuinfo", [
  "processor\t: 0",
  "hart\t\t: 0",
  "isa\t\t: rv64imafdc",
  "mmu\t\t: sv39",
  ""
].join("\n"));
{
  let v = "unknown";
  try { v = new TextDecoder().decode(new Uint8Array(memory.buffer, X.vm_version_ptr(), X.vm_version_len()).slice()); } catch {}
  memfs.createFile("/proc/version_signature", `NanoVM ${v}\n`);
  memfs.createFile("/proc/version", `Linux version 6.1.0 (nanovm) #1 NanoVM ${v}\n`);
}
memfs.createFile("/proc/self/cgroup", "0::/\n");
// /proc/self/statm: size resident shared text lib data dt (values in pages)
const totalPages = Math.floor(RAM_SIZE / 4096);
const usedPages = Math.floor(totalPages * 0.3);
memfs.createFile("/proc/self/statm", `${totalPages} ${usedPages} 0 ${Math.floor(usedPages/2)} 0 ${Math.floor(usedPages/2)} 0\n`);
memfs.createDir("/sys/fs/cgroup");
memfs.createFile("/sys/fs/cgroup/memory.max", "max\n");
memfs.createFile("/sys/fs/cgroup/memory.high", "max\n");
memfs.createFile("/proc/meminfo", [
  `MemTotal:       ${RAM_MB * 1024} kB`,
  `MemFree:        ${Math.floor(RAM_MB * 1024 * 0.8)} kB`,
  `MemAvailable:   ${Math.floor(RAM_MB * 1024 * 0.7)} kB`,
  `Buffers:               0 kB`,
  `Cached:                0 kB`,
  `SwapTotal:             0 kB`,
  `SwapFree:              0 kB`,
  ""
].join("\n"));
memfs.createDir("/root");
memfs.createDir("/sbin");
memfs.createDir("/tmp");
memfs.createDir("/var");
memfs.createDir("/test");
memfs.createFile("/test/hello.txt", "Hello from NanoVM VFS!\n");
memfs.createFile("/test/nums.txt", "1\n2\n3\n4\n5\n");

// --- Load bundled devenv tarball if available ---
{
  const devenvPtr = typeof X.vm_bundled_devenv_ptr === "function" ? X.vm_bundled_devenv_ptr() : 0;
  const devenvSize = typeof X.vm_bundled_devenv_size === "function" ? X.vm_bundled_devenv_size() : 0;
  if (devenvPtr > 0 && devenvSize > 0) {
    console.error(`Loading bundled devenv (${(devenvSize / 1024 / 1024).toFixed(1)} MB compressed)...`);
    const tarGz = new Uint8Array(memory.buffer, devenvPtr, devenvSize);
    // Copy to a separate buffer since memory.buffer can be detached during decompression
    const tarGzCopy = new Uint8Array(tarGz);
    await memfs.loadTarGz(tarGzCopy);
    console.error(`Devenv loaded into VFS`);
  }
}

// --- Load local files into guest MemFS (--load localpath:/guestpath) ---
{
  const endIdx = process.argv.indexOf('--cmd');
  const scanArgs = process.argv.slice(3, endIdx !== -1 ? endIdx : undefined);
  for (let i = 0; i < scanArgs.length; i++) {
    if (scanArgs[i] === '--load' && i + 1 < scanArgs.length) {
      const spec = scanArgs[++i];
      const m = spec.match(/^(.+):(\/.+)$/);
      if (m) {
        const data = readFileSync(m[1], 'utf-8');
        const parts = m[2].split('/').filter(Boolean);
        let dir = '';
        for (let j = 0; j < parts.length - 1; j++) {
          dir += '/' + parts[j];
          try { memfs.createDir(dir); } catch {}
        }
        memfs.createFile(m[2], data);
        console.error(`Loaded ${m[1]} → ${m[2]} (${data.length} chars)`);
      }
    }
  }
}

// ============================================================
// FD table helpers
// ============================================================
const FD_TABLE_OFF = VM.fd_table;
const FD_ENTRY_SIZE = FD_ENTRY.size;
const MAX_FDS = 64;
const FD_TYPE_NONE = 0;
const FD_TYPE_STDIN = 1;
const FD_TYPE_STDOUT = 2;
const FD_TYPE_STDERR = 3;
const FD_TYPE_FILE = 4;
const FD_TYPE_DIR = 5;
const FD_TYPE_PIPE = 6;
const FD_TYPE_EPOLL = 7;
const FD_TYPE_EVENTFD = 8;

function fdRead(dv, gfd) {
  const o = vmPtr + FD_TABLE_OFF + gfd * FD_ENTRY_SIZE;
  return {
    fd_type: dv.getInt32(o, true),
    host_fd: dv.getInt32(o + 4, true),
    offset:  Number(dv.getBigInt64(o + 8, true)),
    flags:   dv.getInt32(o + 16, true),
  };
}

function fdWrite(dv, gfd, fd_type, host_fd, offset, flags) {
  const o = vmPtr + FD_TABLE_OFF + gfd * FD_ENTRY_SIZE;
  dv.setInt32(o, fd_type, true);
  dv.setInt32(o + 4, host_fd, true);
  dv.setBigInt64(o + 8, BigInt(offset), true);
  dv.setInt32(o + 16, flags, true);
  dv.setInt32(o + 20, (flags & 0x80000) ? 1 : 0, true); // FD_CLOEXEC from O_CLOEXEC
}

function fdClear(dv, gfd) {
  fdWrite(dv, gfd, 0, -1, 0, 0);
}

function fdAlloc(dv) {
  for (let i = 0; i < MAX_FDS; i++) { // the lowest free fd (POSIX)
    const o = vmPtr + FD_TABLE_OFF + i * FD_ENTRY_SIZE;
    if (dv.getInt32(o, true) === FD_TYPE_NONE) return i;
  }
  return -24; // EMFILE
}

// FILE/DIR fds share an open-file description (memfs.openFiles[host_fd]) with
// their dups: the offset and status flags live there, not in the fd entry.
function fdDesc(fe) {
  return (fe.fd_type === FD_TYPE_FILE || fe.fd_type === FD_TYPE_DIR) && fe.host_fd >= 0
    ? memfs.openFiles.get(fe.host_fd) || null
    : null;
}

// Close the host file behind (type, hostFd) once no fd in the table uses it.
function releaseHost(dv, fdType, hostFd) {
  if (hostFd < 0 || (fdType !== FD_TYPE_FILE && fdType !== FD_TYPE_DIR)) return;
  for (let i = 0; i < MAX_FDS; i++) {
    const fe = fdRead(dv, i);
    if ((fe.fd_type === FD_TYPE_FILE || fe.fd_type === FD_TYPE_DIR) && fe.host_fd === hostFd) return;
  }
  memfs.close(hostFd);
}

// Read the cwd from the Vm struct (CWD_SIZE bytes, NUL-terminated)
function readCwd() {
  const cwdBytes = new Uint8Array(memory.buffer, vmPtr + VM.cwd, CWD_SIZE);
  let end = 0;
  while (end < CWD_SIZE && cwdBytes[end] !== 0) end++;
  return new TextDecoder().decode(cwdBytes.subarray(0, end)) || "/";
}

// Resolve path: if relative, prepend the dirfd's directory (or the CWD for
// AT_FDCWD). Returns a negative errno for a bad dirfd.
function resolvePath(path, dirfd = -100) {
  if (!path) return readCwd();
  let base = "";
  if (!path.startsWith("/")) {
    if (dirfd === -100) base = readCwd();
    else {
      if (dirfd < 0 || dirfd >= MAX_FDS) return -9;
      const fe = fdRead(new DataView(memory.buffer), dirfd);
      if (fe.fd_type !== FD_TYPE_DIR) return fe.fd_type === FD_TYPE_NONE ? -9 : -20;
      const desc = fdDesc(fe);
      if (!desc) return -9;
      base = memfs._pathOf(desc.node);
    }
  }
  return "/" + (base + "/" + path).split("/").filter((s) => s && s !== ".").join("/");
}

// Write return value to x[10] (a0 register at vmPtr + REG(10))
function setA0(dv, value) {
  dv.setBigInt64(vmPtr + REG(10), BigInt(value), true);
}

// ============================================================
// processFsRequest — main FS dispatch
// ============================================================
// Syscall numbers (RISC-V Linux)
const SYS_GETCWD = 17, SYS_MKDIRAT = 34, SYS_UNLINKAT = 35,
      SYS_FACCESSAT = 48, SYS_FCHMODAT = 53, SYS_OPENAT = 56, SYS_CLOSE = 57,
      SYS_GETDENTS64 = 61, SYS_LSEEK = 62, SYS_READ = 63,
      SYS_WRITE = 64, SYS_READV = 65, SYS_WRITEV = 66, SYS_PREAD64 = 67, SYS_PREADV = 69, SYS_PWRITEV = 70,
      SYS_READLINKAT = 78, SYS_NEWFSTATAT = 79, SYS_FSTAT = 80,
      SYS_UTIMENSAT = 88, SYS_RENAMEAT2 = 276, SYS_STATX = 291,
      SYS_DUP3 = 24, SYS_FCNTL = 25, SYS_CHDIR = 49, SYS_MMAP = 222,
      SYS_SYMLINKAT = 36, SYS_LINKAT = 37, SYS_TRUNCATE = 45, SYS_FTRUNCATE = 46, SYS_FCHMOD = 52,
      SYS_STATFS = 43, SYS_FSTATFS = 44, SYS_FCHOWNAT = 54;

function processFsRequest() {
  const reqPtr  = X.vm_fs_request_ptr(vmPtr);
  const dv = new DataView(memory.buffer);

  const syscallNr = dv.getInt32(reqPtr, true);
  const gfd       = dv.getInt32(reqPtr + FS_REQUEST.fd, true);  // guest fd or dirfd
  const arg1      = Number(dv.getBigInt64(reqPtr + FS_REQUEST.arg1, true));
  const arg2      = Number(dv.getBigInt64(reqPtr + FS_REQUEST.arg2, true));
  const arg3      = Number(dv.getBigInt64(reqPtr + FS_REQUEST.arg3, true));
  const bufPtr    = dv.getUint32(reqPtr + FS_REQUEST.buf_ptr, true); // guest buffer addr
  const bufLen    = dv.getUint32(reqPtr + FS_REQUEST.buf_len, true);

  // Read the null-terminated paths: the full PATH_MAX buffers when exported,
  // else the legacy 256-byte FsRequest fields (+40 / +296).
  const readPath = (ptr, cap) => {
    const b = new Uint8Array(memory.buffer, ptr, cap);
    let e = 0; while (e < cap && b[e] !== 0) e++;
    return e > 0 ? new TextDecoder().decode(b.slice(0, e)) : "";
  };
  const rawPath = readPath(X.vm_fs_path_ptr(), X.vm_fs_path_cap());
  const rawPath2 = readPath(X.vm_fs_path2_ptr(), X.vm_fs_path_cap());

  // *at() syscalls resolve relative paths against their dirfd (the fd field).
  const atCall = [SYS_OPENAT, SYS_NEWFSTATAT, SYS_READLINKAT, SYS_MKDIRAT, SYS_UNLINKAT,
    SYS_FACCESSAT, SYS_FCHMODAT, SYS_FCHOWNAT, SYS_UTIMENSAT, SYS_STATX, SYS_RENAMEAT2, SYS_LINKAT, SYS_SYMLINKAT, SYS_TRUNCATE].includes(syscallNr);
  const path = resolvePath(rawPath, atCall ? gfd : -100);
  const path2 = (syscallNr === SYS_RENAMEAT2 || syscallNr === SYS_LINKAT) && rawPath2 ? resolvePath(rawPath2, arg1) : "";

  let result = 0;

  if (trace) {
    const fsNames = {17:'getcwd',34:'mkdirat',35:'unlinkat',48:'faccessat',56:'openat',57:'close',61:'getdents64',62:'lseek',63:'read',64:'write',67:'pread64',69:'preadv',78:'readlinkat',79:'newfstatat',80:'fstat',88:'utimensat',276:'renameat2',291:'statx'};
    const name = fsNames[syscallNr] || `?${syscallNr}`;
    if (syscallNr === SYS_OPENAT || syscallNr === SYS_STATX)
      console.error(`  [fs] ${name} path="${path}"`);
  }

  if (atCall && typeof path === "number") {
    setA0(dv, path);
    dv.setInt32(vmPtr + VM.status, 0, true);
    return syscallNr;
  }

  switch (syscallNr) {

    case SYS_OPENAT: {
      const flags = arg1;
      const mode = arg2;
      const hostFd = memfs.open(path, flags, mode);
      if (hostFd < 0) {
        result = hostFd; // error
      } else {
        // Allocate guest fd
        const newGfd = fdAlloc(dv);
        if (newGfd < 0) {
          memfs.close(hostFd);
          result = newGfd;
        } else {
          // Determine fd type
          const entry = memfs.openFiles.get(hostFd);
          const fdType = (entry && entry.node.isDir) ? FD_TYPE_DIR : FD_TYPE_FILE;
          fdWrite(dv, newGfd, fdType, hostFd, 0, flags);
          result = newGfd;
        }
      }
      break;
    }

    case SYS_CLOSE: {
      if (gfd < 0 || gfd >= MAX_FDS) { result = -9; break; }
      const fe = fdRead(dv, gfd);
      if (fe.fd_type === FD_TYPE_NONE) { result = -9; break; }
      fdClear(dv, gfd);
      releaseHost(dv, fe.fd_type, fe.host_fd); // only if no dup still uses it
      result = 0;
      break;
    }

    case SYS_DUP3: {
      // dup3 replaced fd gfd, which held (arg1 = type, arg2 = host_fd).
      releaseHost(dv, arg1, arg2);
      result = gfd;
      break;
    }

    case SYS_FCNTL: {
      // F_SETFL on a FILE/DIR fd → update the shared description's status flags.
      const desc = gfd >= 0 && gfd < MAX_FDS ? fdDesc(fdRead(dv, gfd)) : null;
      const MASK = 0x400 | 0x800 | 0x2000 | 0x4000 | 0x40000;
      if (desc && arg1 === 4) desc.flags = (desc.flags & ~MASK) | (arg2 & MASK);
      result = 0;
      break;
    }

    case SYS_CHDIR: {
      const node = rawPath && typeof path === "string" ? memfs.resolve(path, true) : null;
      if (!node) { result = typeof path === "number" ? path : -2; break; }
      if (!node.isDir) { result = -20; break; }
      const canon = new TextEncoder().encode(memfs._pathOf(node));
      if (canon.length >= CWD_SIZE) { result = -36; break; }
      const cwd = new Uint8Array(memory.buffer, vmPtr + VM.cwd, CWD_SIZE);
      cwd.fill(0);
      cwd.set(canon);
      result = 0;
      break;
    }

    case SYS_MMAP: {
      // Populate a file-backed mapping: bufLen bytes of the file at offset
      // arg2 into guest arg1; a0 = the mapping address.
      const desc = gfd >= 0 && gfd < MAX_FDS ? fdDesc(fdRead(dv, gfd)) : null;
      if (!desc || !desc.node.isFile) { result = -19; break; }
      const n = memfs.pread(fdRead(dv, gfd).host_fd, memory, ramPtr + arg1, bufLen, arg2);
      result = n < 0 ? n : arg1;
      break;
    }

    case SYS_LSEEK: {
      if (gfd < 0 || gfd >= MAX_FDS) { result = -9; break; }
      const fe = fdRead(dv, gfd);
      if (fe.fd_type === FD_TYPE_NONE) { result = -9; break; }
      const desc = fdDesc(fe);
      if (!desc) { result = -29; break; } // ESPIPE
      const offset = arg1;
      const whence = arg2;
      let newOff;
      if (whence === 0) {        // SEEK_SET
        newOff = offset;
      } else if (whence === 1) { // SEEK_CUR
        newOff = desc.offset + offset;
      } else if (whence === 2) { // SEEK_END
        const sz = memfs.lseekSize(fe.host_fd);
        newOff = (sz < 0 ? 0 : sz) + offset;
      } else {
        result = -22; break;
      }
      if (newOff < 0) { result = -22; break; }
      desc.offset = newOff;
      result = newOff;
      break;
    }

    case SYS_READ: {
      if (gfd < 0 || gfd >= MAX_FDS) { result = -9; break; }
      const fe = fdRead(dv, gfd);
      // stdin → drain the pre-seeded --stdin buffer, then EOF
      if (fe.fd_type === FD_TYPE_STDIN) {
        if (stdinPos < stdinData.length) {
          const count = bufLen || arg1;
          const n = Math.min(count, stdinData.length - stdinPos);
          new Uint8Array(memory.buffer).set(stdinData.subarray(stdinPos, stdinPos + n), ramPtr + bufPtr);
          stdinPos += n;
          result = n;
          break;
        }
        result = 0; break; // EOF
      }
      // pipe → EOF (no pipe buffer implemented)
      if (fe.fd_type === FD_TYPE_PIPE) { result = 0; break; }
      if (fe.fd_type !== FD_TYPE_FILE && fe.fd_type !== FD_TYPE_DIR) { result = -9; break; }
      const count = bufLen || arg1;
      const bufPhys = ramPtr + bufPtr;
      const desc = fdDesc(fe);
      if (!desc) { result = -9; break; }
      const n = memfs.pread(fe.host_fd, memory, bufPhys, count, desc.offset);
      if (n > 0) desc.offset += n;
      result = n;
      break;
    }

    case SYS_PREAD64: {
      // pread64: read at explicit offset (arg2) without updating FD cursor
      if (gfd < 0 || gfd >= MAX_FDS) { result = -9; break; }
      const fe = fdRead(dv, gfd);
      if (fe.fd_type !== FD_TYPE_FILE) { result = -9; break; }
      const count = bufLen || arg1;
      const preadOffset = arg2;  // explicit offset from pread64
      const bufPhys = ramPtr + bufPtr;
      const n = memfs.pread(fe.host_fd, memory, bufPhys, count, preadOffset);
      // Do NOT update FD cursor — pread64 semantics
      result = n;
      break;
    }

    // Vectored I/O: the whole iovec array (bufPtr, arg1 = iovcnt, arg2 = offset).
    case SYS_READV:
    case SYS_PREADV:
    case SYS_WRITEV:
    case SYS_PWRITEV: {
      if (gfd < 0 || gfd >= MAX_FDS) { result = -9; break; }
      const fe = fdRead(dv, gfd);
      const write = syscallNr === SYS_WRITEV || syscallNr === SYS_PWRITEV;
      const positional = syscallNr === SYS_PREADV || syscallNr === SYS_PWRITEV;
      // pipe write: accept and discard (this harness has no pipe buffer)
      if (fe.fd_type === FD_TYPE_PIPE && write) { result = iovTotal(dv, ramPtr, bufPtr, arg1); break; }
      if (fe.fd_type !== FD_TYPE_FILE) { result = -9; break; }
      const desc = fdDesc(fe);
      if (!desc) { result = -9; break; }
      let off = positional ? arg2 : desc.offset;
      if (write && !positional && (desc.flags & 0x400)) { const sz = memfs.lseekSize(fe.host_fd); if (sz >= 0) off = sz; }
      result = vectoredIo(dv, ramPtr, bufPtr, arg1, off, write
        ? (p, len, o) => memfs.pwrite(fe.host_fd, memory, p, len, o)
        : (p, len, o) => memfs.pread(fe.host_fd, memory, p, len, o));
      if (result > 0 && !positional) desc.offset = off + result;
      break;
    }

    case SYS_WRITE: {
      if (gfd < 0 || gfd >= MAX_FDS) { result = -9; break; }
      const fe = fdRead(dv, gfd);
      // pipe write: accept and discard (no pipe buffer)
      if (fe.fd_type === FD_TYPE_PIPE) { result = bufLen || arg1; break; }
      if (fe.fd_type !== FD_TYPE_FILE) { result = -9; break; }
      const count = bufLen || arg1;
      const bufPhys = ramPtr + bufPtr;
      const desc = fdDesc(fe);
      if (!desc) { result = -9; break; }
      // O_APPEND (a description flag): seek to end before writing
      let writeOff = desc.offset;
      if (desc.flags & 0x400) { // O_APPEND
        const sz = memfs.lseekSize(fe.host_fd);
        if (sz >= 0) writeOff = sz;
      }
      const n = memfs.pwrite(fe.host_fd, memory, bufPhys, count, writeOff);
      if (n > 0) desc.offset = writeOff + n;
      result = n;
      break;
    }

    case SYS_GETDENTS64: {
      if (gfd < 0 || gfd >= MAX_FDS) { result = -9; break; }
      const fe = fdRead(dv, gfd);
      if (fe.fd_type !== FD_TYPE_DIR) { result = -20; break; }
      const bufGuestAddr = arg1;
      const bufSize = arg2;
      const bufPhys = ramPtr + bufGuestAddr;
      const desc = fdDesc(fe);
      if (!desc) { result = -9; break; }
      const r = memfs.getdents(fe.host_fd, memory, bufPhys, bufSize, desc.offset);
      if (typeof r === "object") {
        result = r.bytes;
        desc.offset = r.nextCookie;
      } else {
        result = r; // error or 0 (EOF via empty bytes)
      }
      break;
    }

    case SYS_FSTAT: {
      if (gfd < 0 || gfd >= MAX_FDS) { result = -9; break; }
      const fe = fdRead(dv, gfd);
      const statBufPhys = ramPtr + (arg1 >>> 0);
      // stdin/stdout/stderr → character device stat
      if (fe.fd_type >= FD_TYPE_STDIN && fe.fd_type <= FD_TYPE_STDERR) {
        result = memfs._writeCharDevStat(memory, statBufPhys);
      } else if (fe.fd_type === FD_TYPE_FILE || fe.fd_type === FD_TYPE_DIR) {
        result = memfs.fstat(fe.host_fd, memory, statBufPhys);
      } else {
        result = -9;
      }
      break;
    }

    case SYS_NEWFSTATAT: {
      const statBufPhys = ramPtr + (arg1 >>> 0);
      const flags = arg2;
      result = memfs.stat(path, memory, statBufPhys, flags);
      break;
    }

    case SYS_READLINKAT: {
      const rBufPhys = ramPtr + (arg1 >>> 0);
      const rCount = arg2;
      result = memfs.readlink(path, memory, rBufPhys, rCount);
      break;
    }

    case SYS_MKDIRAT: {
      const mode = arg1;
      result = memfs.mkdir(path, mode);
      break;
    }

    case SYS_UNLINKAT: {
      const flags = arg1;
      result = memfs.unlink(path, flags);
      break;
    }

    case SYS_FACCESSAT: {
      result = memfs.access(path);
      break;
    }

    case SYS_FCHMODAT: {
      result = rawPath ? memfs.chmod(path, arg1) : -2;
      break;
    }

    case SYS_RENAMEAT2: {
      result = memfs.rename(path, path2);
      break;
    }

    // Mirrors runners/riscv/host/fs-dispatch.mjs (one MemFS here: no mounts).
    case SYS_FCHOWNAT: {
      if (!rawPath && (arg1 & 0x1000)) { result = 0; break; }
      result = rawPath && memfs.resolve(path, !(arg1 & 0x100)) ? 0 : -2;
      break;
    }

    case SYS_STATFS:
    case SYS_FSTATFS: {
      const bufG = arg1 >>> 0;
      if (bufG + 120 > ramSize) { result = -14; break; }
      let info;
      if (syscallNr === SYS_STATFS) {
        const a = rawPath ? memfs.access(path) : -2;
        if (a < 0) { result = a; break; }
        info = statfsOf(memfs);
      } else {
        const fe = fdRead(dv, gfd);
        if (fe.fd_type === FD_TYPE_FILE || fe.fd_type === FD_TYPE_DIR) info = statfsOf(memfs);
        else if (fe.fd_type === 6) info = { type: 0x50495045 };
        else if (fe.fd_type >= FD_TYPE_STDIN && fe.fd_type <= FD_TYPE_STDERR) info = { type: 0x1cd1 };
        else info = { type: 0x09041934 };
      }
      writeStatfs(memory, ramPtr + bufG, info);
      result = 0;
      break;
    }

    case 129: { // kill(pid ≠ self): this harness runs one process
      // Its own group (0, -pid) is itself; -1 (everyone but init and me) and other pids: none.
      const me = dv.getInt32(vmPtr + VM.pid, true) || 1;
      if (arg1 === 0 || arg1 === -me) {
        if (arg2) X.vm_raise_signal_info(vmPtr, arg2, 0, me, 0);
        result = 0;
      } else result = -3;
      break;
    }

    // Process groups (mirrors runners/riscv/host/tty-device.mjs for one process,
    // which leads its own group and session).
    case 154: case 155: case 156: case 157: {
      const me = dv.getInt32(vmPtr + VM.pid, true) || 1;
      const pid = arg1 === 0 ? me : arg1;
      if (syscallNr === 157) result = -1;              // setsid: a group leader already (EPERM)
      else if (syscallNr === 154) {                     // setpgid: a session leader can't move (EPERM)
        result = (arg2 === 0 ? pid : arg2) < 0 ? -22 : pid !== me ? -3 : -1;
      } else result = pid === me ? me : -3;             // getpgid / getsid: itself, or ESRCH
      break;
    }

    case 29: { // ioctl the guest forwards: FIONREAD on a file (no tty, no pipes here)
      const fe = fdRead(dv, gfd);
      const desc = fe && fdDesc(fe);
      const n = arg1 === 0x541B && desc ? Math.max(0, desc.node.size - desc.offset) : 0;
      if (arg1 !== 0x541B) { result = -25; break; }
      if ((arg2 >>> 0) + 4 > ramSize) { result = -14; break; }
      dv.setInt32(ramPtr + (arg2 >>> 0), n, true);
      result = 0;
      break;
    }

    case SYS_UTIMENSAT: {
      // Mirrors runners/riscv/host/nanovm.mjs (arg1 = times, arg2 = flags).
      if (arg2 & ~0x1100) { result = -22; break; }
      let node;
      if (!rawPath) {
        const fe = gfd >= 0 && gfd < MAX_FDS ? fdRead(dv, gfd) : null;
        const desc = fe && fdDesc(fe);
        if (!desc) { result = gfd === -100 ? -2 : -9; break; }
        node = desc.node;
      } else {
        node = memfs.resolve(path, !(arg2 & 0x100));
        if (!node) { result = -2; break; }
      }
      result = applyUtimens(dv, arg1 ? ramPtr + (arg1 >>> 0) : -1, node);
      break;
    }

    case SYS_TRUNCATE: {
      result = rawPath ? memfs.truncate(path, arg1) : -2;
      break;
    }

    case SYS_FTRUNCATE: {
      const fe = gfd >= 0 && gfd < MAX_FDS ? fdRead(dv, gfd) : null;
      if (!fe || fe.fd_type === 0) { result = -9; break; }
      const desc = fdDesc(fe);
      if (!desc || !desc.node.isFile || (desc.flags & 3) === 0) { result = -22; break; }
      result = memfs.ftruncate(fe.host_fd, arg1);
      break;
    }

    case SYS_FCHMOD: {
      const fe = gfd >= 0 && gfd < MAX_FDS ? fdRead(dv, gfd) : null;
      if (!fe || fe.fd_type === 0) { result = -9; break; }
      const desc = fdDesc(fe);
      if (desc) desc.node.mode = (desc.node.mode & ~0o7777) | (arg1 & 0o7777);
      result = 0;
      break;
    }

    case SYS_LINKAT: {
      if (!rawPath || !rawPath2) { result = -2; break; }
      if (typeof path2 === "number") { result = path2; break; }
      let src = path;
      if (arg2 & 0x400) { const real = memfs.realpath(path); if (typeof real === "number") { result = real; break; } src = real; }
      result = memfs.link(src, path2);
      break;
    }

    case SYS_SYMLINKAT: {
      if (!rawPath || !rawPath2) { result = -2; break; }
      result = memfs.symlink(path, rawPath2);
      break;
    }

    case SYS_STATX: {
      // arg1 = flags, arg2 = statxbuf guest addr
      const statxBufPhys = ramPtr + (arg2 >>> 0);
      const flags = arg1;
      result = memfs.statx(path, memory, statxBufPhys, flags);
      break;
    }

    case 260: case 95: // wait4 / waitid: this harness runs one process, so no children
      result = -10;
      break;

    default: {
      console.error(`  [fs] unhandled syscall ${syscallNr} – returning -38 (ENOSYS)`);
      result = -38;
      break;
    }
  }

  // Write result to a0 register and reset status
  setA0(dv, result);
  dv.setInt32(vmPtr + VM.status, 0, true); // vm.status = STATUS_OK

  return syscallNr;
}

// ============================================================
// Execution loop
// ============================================================

console.error("--- execution start ---");

const verbose = process.argv.includes("--verbose") || process.argv.includes("-v");
const BUDGET   = verbose ? 1 : 100_000;
const MAX_ITER = verbose ? 50000 : 2_000_000;
let totalInsns = 0; // since the last [progress] line (for its MIPS)
let allInsns = 0;   // the whole run (for the exit line)
let lastReport = Date.now();

for (let iter = 0; iter < MAX_ITER; iter++) {
  if (verbose) {
    const pc = X.debug_pc(vmPtr);
    const insn = X.debug_read_guest(vmPtr, pc);
    console.error(`  [${iter}] PC=0x${pc.toString(16)} insn=0x${insn.toString(16).padStart(8,"0")} sp=0x${X.debug_reg(vmPtr,2).toString(16)} a7=0x${X.debug_reg(vmPtr,17).toString(16)}`);
  }
  let left;
  try {
    left = X.vm_step(vmPtr, BUDGET);
  } catch (e) {
    // A guest access to page 0 / past RAM traps by design (mem::ea_guest):
    // that's the guest's SIGSEGV, reported like the shipped host does.
    if (e instanceof WebAssembly.RuntimeError && /out of bounds/i.test(e.message)) {
      console.error(`  [SIGNAL 11] guest memory fault near PC=0x${BigInt(X.debug_pc(vmPtr)).toString(16)}`);
      console.error(`--- execution end ---\nExit code 139  (SIGSEGV)`);
      process.exit(139);
    }
    console.error(`\nCRASH: ${e.message}`);
    console.error(`  PC=0x${X.debug_pc(vmPtr).toString(16)}  fault_pc=0x${X.debug_fault_pc(vmPtr).toString(16)}`);
    console.error(`  fault_addr=0x${X.debug_fault_addr(vmPtr).toString(16)}  status=${X.debug_status(vmPtr)}`);
    for (let r = 0; r < 32; r += 4) {
      let line = "";
      for (let j = 0; j < 4; j++) {
        const v = X.debug_reg(vmPtr, r + j);
        line += `x${String(r+j).padStart(2)}=0x${v.toString(16).padStart(16,"0")} `;
      }
      console.error("  " + line);
    }
    process.exit(1);
  }
  totalInsns += BUDGET - Math.max(0, left);
  allInsns += BUDGET - Math.max(0, left);

  // Progress reporting every 5 seconds
  const now = Date.now();
  if (now - lastReport > 5000) {
    const mips = totalInsns / ((now - lastReport) / 1000) / 1e6;
    const scTotal = Object.values(syscallCounts).reduce((a,b) => a+b, 0);
    const names = {29:'ioctl',56:'openat',63:'read',64:'write',80:'fstat',93:'exit',94:'exit_group',98:'futex',113:'clock_gettime',124:'sched_yield',134:'rt_sigaction',135:'rt_sigprocmask',172:'getpid',178:'gettid',214:'brk',215:'munmap',216:'mremap',222:'mmap',226:'mprotect',233:'madvise',261:'prlimit64',278:'getrandom'};
    const top3 = Object.entries(syscallCounts).sort((a,b)=>b[1]-a[1]).slice(0,3).map(([k,v])=>`${names[k]||k}:${v}`).join(' ');
    // C1: cumulative block-cache coverage (block insns / all insns)
    const bIns = X.debug_block_insns ? Number(X.debug_block_insns()) : 0;
    const baseIns = X.debug_baseline_insns ? Number(X.debug_baseline_insns()) : 0;
    const cov = (bIns + baseIns) > 0 ? (100 * bIns / (bIns + baseIns)) : 0;
    console.error(`  [progress] ~${(totalInsns/1e6).toFixed(1)}M insns  ${mips.toFixed(0)} MIPS  blockcov=${cov.toFixed(1)}%  syscalls=${scTotal}  top=[${top3}]`);
    lastReport = now;
    totalInsns = 0;
  }

  const status = X.debug_status(vmPtr);

  if (status === 3) {
    const code = X.vm_exit_code(vmPtr);
    // A fatal signal (illegal instruction, ebreak, default-action kill) ends
    // the guest with exit code 128+sig; a normal exit has term_sig 0.
    const termSig = X.vm_term_sig ? X.vm_term_sig(vmPtr) : 0;
    if (termSig !== 0) {
      const faultPc = BigInt(X.debug_fault_pc(vmPtr));
      console.error(`  [SIGNAL ${termSig}] PC=0x${BigInt(X.debug_pc(vmPtr)).toString(16)} fault_pc=0x${faultPc.toString(16)}`);
    }
    console.error("--- execution end ---");
    console.error(`Exit code ${code}  (~${allInsns} insns)`);
    if (X.debug_block_insns) {
      // C1: final block-cache coverage / hit-rate summary
      const bIns = Number(X.debug_block_insns());
      const baseIns = Number(X.debug_baseline_insns());
      const tot = bIns + baseIns;
      const covPct = tot > 0 ? (100 * bIns / tot).toFixed(1) : "0.0";
      console.error(`  [blockstats] coverage=${covPct}%  block_insns=${bIns}  baseline_insns=${baseIns}  hits=${Number(X.debug_block_hits())}  builds=${Number(X.debug_block_builds())}` +
        (X.debug_block_page_flushes ? `  smc_page_flushes=${Number(X.debug_block_page_flushes())}  smc_full_flushes=${Number(X.debug_block_full_flushes())}` : ""));
      if (X.debug_jalr_execs) {
        const jalr = Number(X.debug_jalr_execs());
        const jalf = Number(X.debug_jalfwd_execs());
        const brf = Number(X.debug_brfwd_execs());
        console.error(`  [cflow] baseline jalr=${jalr}  jal_fwd=${jalf}  branch_fwd=${brf}  (these never enter a block today)`);
      }
    }
    if (trace) {
      const names = {17:'getcwd',29:'ioctl',25:'fcntl',48:'faccessat',56:'openat',57:'close',61:'getdents64',62:'lseek',63:'read',64:'write',65:'readv',66:'writev',78:'readlinkat',79:'fstatat',80:'fstat',93:'exit',94:'exit_group',96:'set_tid_addr',98:'futex',99:'set_robust_list',101:'nanosleep',113:'clock_gettime',114:'clock_getres',123:'sched_getaff',124:'sched_yield',129:'kill',130:'tkill',131:'tgkill',132:'sigaltstack',134:'rt_sigaction',135:'rt_sigprocmask',153:'times',160:'uname',166:'umask',167:'prctl',172:'getpid',174:'getuid',175:'geteuid',176:'getgid',177:'getegid',178:'gettid',179:'sysinfo',214:'brk',215:'munmap',220:'clone',222:'mmap',226:'mprotect',233:'madvise',261:'prlimit64',278:'getrandom',291:'statx',293:'rseq'};
      const total = Object.values(syscallCounts).reduce((a,b) => a+b, 0);
      const summary = Object.entries(syscallCounts).sort((a,b)=>b[1]-a[1]).map(([k,v])=>`${names[k]||k}×${v}`).join(' ');
      console.error(`  [syscall total] ${total}`);
      console.error(`  [syscall summary] ${summary}`);
      console.error(`  [last 50] ${syscallTrace.slice(-50).map(n=>names[n]||n).join(', ')}`);
    }
    process.exit(code);
  }

  if (status === 6) {
    // STATUS_FS_PENDING – filesystem request from guest
    const nr = processFsRequest();
    if (verbose) {
      const dv = new DataView(memory.buffer);
      const a0 = Number(dv.getBigInt64(vmPtr + REG(10), true));
      console.error(`  [fs] syscall ${nr} → ${a0}`);
    }
    continue;
  }

  if (status === 7) {
    // STATUS_EPOLL_BLOCKED – VM is blocked in epoll_wait with a listening socket.
    // In CLI mode, set a0 = -EINTR to let libuv retry. This creates a busy loop
    // but keeps the server alive for testing purposes.
    const dv = new DataView(memory.buffer);
    dv.setBigInt64(vmPtr + REG(10), BigInt(-4), true); // a0 = -EINTR
    dv.setInt32(vmPtr + VM.status, 0, true); // STATUS_OK
    continue;
  }

  if (status !== 0 && status !== 18) {
    console.error(`Unexpected status ${status} at PC=0x${X.debug_pc(vmPtr).toString(16)}`);
    console.error(`  fault_pc=0x${X.debug_fault_pc(vmPtr).toString(16)}  fault_addr=0x${X.debug_fault_addr(vmPtr).toString(16)}`);
    for (let r = 0; r < 32; r += 4) {
      let line = "";
      for (let j = 0; j < 4; j++) {
        const v = X.debug_reg(vmPtr, r + j);
        line += `x${String(r+j).padStart(2)}=0x${v.toString(16).padStart(16,"0")} `;
      }
      console.error("  " + line);
    }
    process.exit(1);
  }
}

console.error(`Max iterations (${MAX_ITER}) reached`);
process.exit(1);
