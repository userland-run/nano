// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

/**
 * NanoVM Browser Module — high-level API for the NanoVM RISC-V emulator.
 *
 * Usage:
 *   import { NanoVM } from "@container/nanovm.mjs";
 *   const vm = await NanoVM.create({ ramMB: 512, wasm: "/nano.wasm" });
 *   vm.addFile("/hello.js", 'console.log("Hello!")');
 *   const { exitCode, stdout } = await vm.node("/hello.js");
 */

import { MemFS } from "./memfs.mjs";
import { vectoredIo, iovTotal } from "./vectored.mjs";
import { randomFill } from "./random.mjs";
import { checkElf, elfInterp, elfIsDyn } from "./elf-check.mjs";
import { applyUtimens } from "./utimens.mjs";
import { VM, FD_ENTRY, FS_REQUEST, VM_STRUCT_SIZE as LAYOUT_STRUCT_SIZE, VM_ABI_VERSION } from "./vm-layout.generated.mjs";
/** Byte offset of guest register x<n> in the Vm struct. */
const REG = (n) => VM.x + n * 8;
import { Kernel, FetchBridge, ERRNO } from "../../../kernel/index.mjs";

// ============================================================
// VM struct constants (must match src/types.rs)
// ============================================================

const VM_STRUCT_SIZE = LAYOUT_STRUCT_SIZE; // from types.rs (vm-layout.generated.mjs)

// FD types
const FD_TYPE_NONE    = 0;
const FD_TYPE_STDIN   = 1;
const FD_TYPE_STDOUT  = 2;
const FD_TYPE_STDERR  = 3;
const FD_TYPE_FILE    = 4;
const FD_TYPE_DIR     = 5;
const FD_TYPE_SOCKET = 10;
const FD_TYPE_PIPE    = 6;
const FD_TYPE_EPOLL   = 7;
const FD_TYPE_EVENTFD = 8;

// fd_table entry: +0 fd_type, +4 host_fd, +8 offset (unused for FILE/DIR —
// the offset lives on the shared open-file description), +16 status flags,
// +20 descriptor flags (FD_CLOEXEC).
const FD_CLOEXEC = 1;
const O_APPEND   = 0x400;
const O_CLOEXEC  = 0x80000;
const SETFL_MASK = 0x400 | 0x800 | 0x2000 | 0x4000 | 0x40000; // F_SETFL-settable bits
const AT_FDCWD   = -100;
// host_fd values of the sentinel device files (not errnos): /dev/__snapshot__
// and /dev/__net__ writes are intercepted by the host.
const SNAPSHOT_SENTINEL_FD = -99;
const NET_SENTINEL_FD = -98;
// vm_inject_connection results < 0 (not errnos): -1 no listener on the port,
// -2 out of socket slots, -3 the accept backlog is full.
const INJECT_BACKLOG_FULL = -3;
const AT_EMPTY_PATH = 0x1000;

// VM struct offsets
const FD_TABLE_OFF  = VM.fd_table;
const FD_ENTRY_SIZE = FD_ENTRY.size;
const MAX_FDS       = 64;

// Syscall-coverage ledger (test infrastructure). Under Node, with a `trace`
// build and NANO_SYSCALL_LEDGER=<file>, every distinct syscall number a guest
// executes is appended to <file> once per process (tools/coverage-report.mjs
// turns it into the executed-vs-implemented report). Inert in browsers.
const SC_LEDGER = (() => {
  const path = globalThis.process?.env?.NANO_SYSCALL_LEDGER;
  const fs = path && globalThis.process.getBuiltinModule?.("node:fs");
  if (!fs) return null;
  const seen = new Set();
  return (nr) => { if (!seen.has(nr)) { seen.add(nr); fs.appendFileSync(path, nr + "\n"); } };
})();

/**
 * The host ↔ wasm handshake (v1.0 WS-6): this host was generated for
 * VM_ABI_VERSION and the Vm struct in vm-layout.generated.mjs. A wasm built
 * for another ABI, or with a different struct, is refused with a message that
 * says which; a pre-handshake wasm (no vm_abi_version export) is accepted
 * with a warning — its layout is unchanged.
 */
let warnedLegacyAbi = false;
export function nanoWasmVersion(X, memory) {
  try { return new TextDecoder().decode(new Uint8Array(memory.buffer, X.vm_version_ptr(), X.vm_version_len()).slice()); } catch { return null; }
}
function checkAbi(X, memory) {
  const version = () => {
    if (!X.vm_version_ptr || !X.vm_version_len || !memory) return "?";
    try { return new TextDecoder().decode(new Uint8Array(memory.buffer, X.vm_version_ptr(), X.vm_version_len()).slice()); } catch { return "?"; }
  };
  if (typeof X.vm_abi_version === "function") {
    const abi = X.vm_abi_version();
    if (abi !== VM_ABI_VERSION) {
      throw new Error(`nano.wasm ${version()} speaks ABI ${abi}; this host speaks ABI ${VM_ABI_VERSION} — use matching nano.wasm and host versions`);
    }
  } else if (!warnedLegacyAbi) {
    warnedLegacyAbi = true;
    console.warn(`NanoVM: this nano.wasm predates the ABI handshake (host ABI ${VM_ABI_VERSION}); upgrade it`);
  }
  if (typeof X.vm_struct_size === "function" && X.vm_struct_size() !== VM_STRUCT_SIZE) {
    throw new Error(`nano.wasm has a ${X.vm_struct_size()}-byte Vm struct; this host expects ${VM_STRUCT_SIZE} — mismatched builds`);
  }
}

/** vm_status, or the pre-ABI-1 debug_status alias. */
const vmStatus = (X, vmPtr) => (X.vm_status ?? X.debug_status)(vmPtr);

/** Linux signal numbers by name (without the SIG prefix). */
const SIGNAL_NUMBERS = {
  HUP: 1, INT: 2, QUIT: 3, ILL: 4, TRAP: 5, ABRT: 6, BUS: 7, FPE: 8, KILL: 9, USR1: 10, SEGV: 11,
  USR2: 12, PIPE: 13, ALRM: 14, TERM: 15, STKFLT: 16, CHLD: 17, CONT: 18, STOP: 19, TSTP: 20,
  TTIN: 21, TTOU: 22, URG: 23, XCPU: 24, XFSZ: 25, VTALRM: 26, PROF: 27, WINCH: 28, IO: 29, PWR: 30, SYS: 31,
};

/** A wasm trap from a guest access to an unmapped address (see mem::ea_guest). */
function isGuestFault(e) {
  return e instanceof WebAssembly.RuntimeError && /out of bounds/i.test(String(e.message));
}

// Injected requests are fed in chunks that fit the 32 KB scratch buffer and
// the guest socket's 16 KB receive ring.
const CONN_CHUNK = 16384;

// Status codes
const STATUS_OK             = 0;
const STATUS_FAULT          = 3;
const STATUS_FS_PENDING     = 6;
const STATUS_EPOLL_BLOCKED  = 7;
const STATUS_RUNNING        = 18;

// Safety heartbeat (ms) for parking an idle listening server whose epoll_pwait
// asked for an INFINITE wait (no near libuv timer). We wake instantly on an
// injected connection (see injectConnection); this bound is only a backstop so
// GC / missed wakes still get a turn. Finite waits honor the guest's own
// timeout instead. Small enough to feel responsive, large enough to keep an
// otherwise-idle `serve` near 0% CPU.
const SERVER_IDLE_HEARTBEAT_MS = 1000;

// Syscall numbers (RISC-V Linux)
const SYS_GETCWD     = 17;
const SYS_DUP3       = 24;
const SYS_FCNTL      = 25;
const SYS_CHDIR      = 49;
const SYS_MMAP       = 222;
const SYS_CLONE      = 220;
const SYS_EXECVE     = 221;
const SYS_WAIT4      = 260;
const SYS_MKDIRAT    = 34;
const SYS_UNLINKAT   = 35;
const SYS_FACCESSAT  = 48;
const SYS_FCHMODAT   = 53;
const SYS_SYMLINKAT  = 36;
const SYS_LINKAT     = 37;
const SYS_TRUNCATE   = 45;
const SYS_FTRUNCATE  = 46;
const SYS_FCHMOD     = 52;
const SYS_OPENAT     = 56;
const SYS_CLOSE      = 57;
const SYS_GETDENTS64 = 61;
const SYS_LSEEK      = 62;
const SYS_READ       = 63;
const SYS_NANOSLEEP  = 101;
const SYS_KILL       = 129;
const SYS_RT_SIGSUSPEND = 133;
const SYS_RT_SIGTIMEDWAIT = 137;
const VM_PID_OFF     = VM.pid; // Vm.pid (i32), Vm.ppid right after
const SYS_CLOCK_NANOSLEEP = 115;
const FD_TYPE_TIMERFD = 11;
const O_NONBLOCK = 0x800;
const SYS_WRITE      = 64;
const SYS_PPOLL      = 73;
const SYS_PREAD64    = 67;
const SYS_PWRITE64   = 68;
const SYS_READV      = 65;
const SYS_WRITEV     = 66;
const SYS_PREADV     = 69;
const SYS_PWRITEV    = 70;
const SYS_READLINKAT = 78;
const SYS_NEWFSTATAT = 79;
const SYS_FSTAT      = 80;
const SYS_UTIMENSAT  = 88;
const SYS_RENAMEAT2  = 276;
const SYS_STATX      = 291;

// Network bridge: responses whose Content-Length is at or below this stay on
// the legacy fully-buffered path (exact old framing, byte-compatible); larger
// or unsized responses stream incrementally and are terminated by EOF.
const NET_BUFFER_MAX = 256 * 1024;

// ============================================================
// NanoVM class
// ============================================================

class NanoVM {
  constructor() {
    this._exports = null;
    this._lazyFiles = new Map(); // path -> { meta, done }: catalog lazy demand-fetch
    this._memory = null;
    this._memfs = null;
    this._vmPtr = 0;
    this._ramPtr = 0;
    this._ramSize = 0;
    this._ramMB = 0;
    this._busyboxElf = null;
    this._nodeElf = null;
    this._stdout = "";
    this._onStdout = null;
    this._onStdoutBytes = null;       // optional raw-byte stdout tap: (fd, Uint8Array) — for the terminal/vte
    this._stdinQueue = [];            // queued Uint8Array chunks awaiting a guest read() on fd 0
    this._stdinHead = 0;              // bytes already consumed from _stdinQueue[0]
    this._stdinInteractive = false;   // when true, an empty blocking stdin read parks instead of returning EOF
    this._stdinEof = false;           // when true, an empty stdin read returns EOF (0) even in interactive mode
    this._termEnabled = false;        // when true, console_write also feeds the in-wasm terminal grid (term_feed)
    this._virtualServer = null;
    this._scratchPtr = 0; // WASM linear memory scratch buffer for virtual server
    this._snapshotRequested = false; // set by sentinel detection in _processFsRequest
    this._runId = 0; // incremented on each run; checked in _runLoop for cancellation
    this._boaWasm = null;             // boa.wasm source (URL/bytes) for the scripting layer
    this._boa = null;                 // lazily-loaded BoaRuntime (see scripting())
  }

  /**
   * Create a new NanoVM instance.
   * @param {Object} [opts]
   * @param {number} [opts.ramMB=512] - guest RAM in megabytes (at least the wasm's initial memory, 192)
   * @param {string|ArrayBuffer|Uint8Array} [opts.wasm="/nano.wasm"] - nano.wasm: a URL, or its bytes
   * @param {string} [opts.busyboxUrl] - URL to a busybox ELF (if not bundled)
   * @param {string} [opts.nodeUrl] - URL to a node ELF (if not bundled)
   * @param {string|ArrayBuffer|Uint8Array} [opts.boaWasm] - boa.wasm for the scripting layer (lazy)
   * @param {import("../../../kernel/kernel.mjs").Kernel} [opts.kernel] - share an existing Kernel (else a private one)
   * @returns {Promise<NanoVM>}
   */
  static async create(opts = {}) {
    const vm = new NanoVM();
    await vm._init(opts);
    return vm;
  }

  async _init(opts) {
    const { ramMB = 512, wasm, busyboxUrl, nodeUrl, boaWasm } = opts;
    this._ramMB = ramMB;
    this._boaWasm = boaWasm || null;

    // Load WASM binary (accepts URL string, ArrayBuffer, or Uint8Array)
    let wasmBytes;
    if (wasm instanceof ArrayBuffer || wasm instanceof Uint8Array) {
      wasmBytes = wasm;
    } else {
      const wasmUrl = typeof wasm === "string" ? wasm : "/nano.wasm";
      const wasmResponse = await fetch(wasmUrl);
      if (!wasmResponse.ok) throw new Error(`Failed to fetch WASM: ${wasmResponse.status}`);
      wasmBytes = await wasmResponse.arrayBuffer();
    }

    // Create shared memory
    const ramPages = Math.floor((ramMB * 1024 * 1024) / 65536);
    const maxPages = 32768; // 2GB hard max
    try {
      this._memory = new WebAssembly.Memory({
        initial: Math.min(ramPages, maxPages),
        maximum: maxPages,
        shared: true,
      });
    } catch (e) {
      // Browsers that tie shared wasm memory to cross-origin isolation.
      if (typeof globalThis.crossOriginIsolated === "boolean" && !globalThis.crossOriginIsolated) {
        throw new Error("NanoVM needs shared WebAssembly memory, which this browser only allows on cross-origin " +
          "isolated pages: serve the page with `Cross-Origin-Opener-Policy: same-origin` and " +
          "`Cross-Origin-Embedder-Policy: require-corp` (see docs/browser-support.md in the nano repo)", { cause: e });
      }
      throw e;
    }
    // Chrome allows shared memory without isolation: the emulator itself runs,
    // but the worker tiers (node, wasm apps, scripting) cannot. Say so once.
    if (typeof globalThis.crossOriginIsolated === "boolean" && !globalThis.crossOriginIsolated && !NanoVM._warnedIsolation) {
      NanoVM._warnedIsolation = true;
      console.warn("NanoVM: page is not cross-origin isolated — the emulator runs, but node / wasm-app / script " +
        "tiers need COOP/COEP headers (docs/browser-support.md)");
    }

    // WASM imports
    const self = this;
    const imports = {
      env: {
        memory: this._memory,
        abort_js() { throw new Error("VM abort"); },
        debug_log(v) { if (SC_LEDGER && ((v >>> 24) & 0xff) === 0x0A) SC_LEDGER(v & 0xffff); },
        emscripten_random() { return Math.random(); }, // pre-0.4 wasm builds only
        host_random_fill(ptr, len) { randomFill(self._memory.buffer, ptr >>> 0, len >>> 0); },
        host_pipe_state(id) { return self._pipeState(id); },
        host_now_ms() { return Date.now(); },
        emscripten_date_now() { return Date.now(); }, // pre-ABI-1 wasm builds only
        console_write(fd, ptr, len) {
          // Feed the in-wasm terminal grid first, zero-copy: ptr/len already
          // point at the guest's write buffer in linear memory, so the vte
          // parser reads exactly these bytes (escape sequences intact).
          if (self._termEnabled && self._exports.term_feed) self._exports.term_feed(ptr, len);
          const bytes = new Uint8Array(self._memory.buffer, ptr, len).slice();
          // Raw-byte tap: lets a terminal/vte consumer receive undecoded bytes
          // (escape sequences, partial UTF-8) before any lossy string decode.
          if (self._onStdoutBytes) self._onStdoutBytes(fd, bytes);
          const text = new TextDecoder().decode(bytes);
          self._stdout += text;
          if (self._onStdout) self._onStdout(text);
        },
      },
    };

    // Instantiate WASM
    const { instance } = await WebAssembly.instantiate(wasmBytes, imports);
    this._exports = instance.exports;
    checkAbi(this._exports, this._memory);

    const X = this._exports;
    const RAM_SIZE = ramMB * 1024 * 1024;

    // Create VM
    this._vmPtr = X.vm_create(RAM_SIZE);
    if (this._vmPtr === 0) throw new Error("vm_create failed");

    this._ramPtr = X.vm_ram_ptr(this._vmPtr);
    this._ramSize = X.vm_ram_size(this._vmPtr);

    // The Kernel owns all cross-process state (spec §4); the VM is its
    // first client. Absent opts.kernel, a private Kernel keeps the
    // historical single-VM embedding working unchanged.
    this._kernel = opts.kernel || new Kernel();
    this._memfs = this._kernel.vfs.rootMem;
    this._process = this._kernel.registerProcess({
      kind: "vm-init",
      argv: ["nanovm"],
      cwd: "/root",
    });
    // kill() through the kernel (another tier, the SDK) reaches the guest
    // that is running here as a real signal (its handler, or the default
    // action). Pids of other VMs sharing the kernel go to their delegates.
    const prevDelegate = this._kernel.signals._vmDelegate;
    this._kernel.signals.setVmDelegate((pid, signal) => {
      if (pid !== this._process.pid) {
        if (prevDelegate) return prevDelegate(pid, signal);
        throw new Error(`no VM owns pid ${pid}`);
      }
      const sig = typeof signal === "number" ? signal : SIGNAL_NUMBERS[String(signal).replace(/^SIG/, "")];
      if (!sig) throw new Error(`unknown signal ${signal}`);
      this._exports.vm_raise_signal?.(this._vmPtr, sig);
    });
    this._seedFS();

    // Load bundled ELFs if available (decompresses gzipped data)
    await this._loadBundledElfs();

    // Fetch external ELFs if needed and URLs provided
    if (!this._busyboxElf && busyboxUrl) {
      const resp = await fetch(busyboxUrl);
      if (resp.ok) this._busyboxElf = new Uint8Array(await resp.arrayBuffer());
    }
    if (!this._nodeElf && nodeUrl) {
      const resp = await fetch(nodeUrl);
      if (resp.ok) this._nodeElf = new Uint8Array(await resp.arrayBuffer());
    }

    // Allocate a scratch buffer in WASM memory for virtual server I/O (32KB)
    if (X.malloc) {
      this._scratchPtr = X.malloc(32768);
    }

    // Virtual server — bridges SW HTTP requests into VM sockets
    this._pendingConnections = []; // { connId, resolve, responseChunks }
    this._virtualServer = new VirtualServer(this);
    this._serverWake = null;         // resolver for a run loop parked on an idle server
    this._serverWakePending = false; // a connection arrived while not parked → don't sleep next time

    // Pre-warm WASM JIT: run a trivial busybox command so the browser's
    // optimizing compiler (TurboFan) starts compiling exec() in the background.
    if (this._busyboxElf) {
      const savedStdout = this._stdout;
      const savedOnStdout = this._onStdout;
      this._onStdout = null;
      try {
        await this.run("echo warmup", { maxSteps: 2_000_000 });
      } catch (_) {}
      this._stdout = savedStdout;
      this._onStdout = savedOnStdout;
    }
  }

  _seedFS() {
    const m = this._memfs;
    const ramMB = this._ramMB;
    const ramSize = this._ramSize;

    m.createDir("/bin");
    m.createExecutable("/bin/busybox", "");
    m.createSymlink("/bin/sh", "busybox");
    // Applet symlink farm: so PATH lookups in sh (and execve) resolve common
    // busybox commands to /bin/busybox, which execve then runs by argv[0].
    const applets = ("ls cat echo mkdir rmdir rm mv cp ln touch chmod chown pwd " +
      "sort head tail grep sed awk cut tr wc find xargs sleep env printf basename " +
      "dirname dd du df date id whoami hostname uname true false test expr seq yes " +
      "tee which tar gzip gunzip zcat md5sum sha256sum cmp stat readlink realpath " +
      "mktemp sync kill ps nl od base64 wget clear sh ash").split(" ");
    for (const a of applets) m.createSymlink("/bin/" + a, "busybox");
    m.createDir("/dev");
    m.createFile("/dev/null", "");
    m.createFile("/dev/urandom", "");
    m.createFile("/dev/random", "");
    m.createDir("/etc");
    m.createFile("/etc/passwd", "root:x:0:0:root:/root:/bin/sh\n");
    m.createFile("/etc/group", "root:x:0:\n");
    m.createFile("/etc/hostname", "nanovm\n");
    m.createDir("/etc/ssl");
    m.createFile("/etc/ssl/openssl.cnf", "[openssl_init]\n");
    m.createDir("/home");
    m.createDir("/proc/self");
    m.createSymlink("/proc/self/exe", "/bin/busybox");
    m.createFile("/proc/cpuinfo", [
      "processor\t: 0", "hart\t\t: 0", "isa\t\t: rv64imafdc_zicsr_zifencei_zba_zbb_zbs_zicond", "mmu\t\t: sv39", ""
    ].join("\n"));
    // The build's version (vm_version_ptr), as uname's version field reports it.
    const version = nanoWasmVersion(this._exports, this._memory) ?? "unknown";
    m.createFile("/proc/version_signature", `NanoVM ${version}\n`);
    m.createFile("/proc/version", `Linux version 6.1.0 (nanovm) #1 NanoVM ${version}\n`);
    m.createFile("/proc/self/cgroup", "0::/\n");
    const totalPages = Math.floor(ramSize / 4096);
    const usedPages = Math.floor(totalPages * 0.3);
    m.createFile("/proc/self/statm",
      `${totalPages} ${usedPages} 0 ${Math.floor(usedPages / 2)} 0 ${Math.floor(usedPages / 2)} 0\n`);
    m.createDir("/sys/fs/cgroup");
    m.createFile("/sys/fs/cgroup/memory.max", "max\n");
    m.createFile("/sys/fs/cgroup/memory.high", "max\n");
    m.createFile("/proc/meminfo", [
      `MemTotal:       ${ramMB * 1024} kB`,
      `MemFree:        ${Math.floor(ramMB * 1024 * 0.8)} kB`,
      `MemAvailable:   ${Math.floor(ramMB * 1024 * 0.7)} kB`,
      "Buffers:               0 kB", "Cached:                0 kB",
      "SwapTotal:             0 kB", "SwapFree:              0 kB", ""
    ].join("\n"));
    m.createDir("/root");
    m.createDir("/sbin");
    m.createDir("/tmp");
    m.createDir("/var");
    m.createDir("/test");
    m.createFile("/test/hello.txt", "Hello from NanoVM VFS!\n");
    m.createFile("/test/nums.txt", "1\n2\n3\n4\n5\n");
  }

  async _gunzip(compressed) {
    const ds = new DecompressionStream("gzip");
    const writer = ds.writable.getWriter();
    const reader = ds.readable.getReader();
    const chunks = [];
    const readAll = (async () => {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }
    })();
    // On corrupt input the write side rejects too: chain + observe it (a
    // floating write()/close() promise is an unhandled rejection, which kills
    // a Node host); the read side's error is what the caller sees.
    const writing = writer.write(compressed).then(() => writer.close());
    writing.catch(() => {});
    await readAll;
    await writing;
    const totalLen = chunks.reduce((a, c) => a + c.length, 0);
    const result = new Uint8Array(totalLen);
    let off = 0;
    for (const chunk of chunks) {
      result.set(chunk, off);
      off += chunk.length;
    }
    return result;
  }

  async _loadBundledElfs() {
    const X = this._exports;

    // Bundled busybox (gzip-compressed)
    const bbPtr = typeof X.vm_bundled_busybox_ptr === "function" ? X.vm_bundled_busybox_ptr() : 0;
    const bbSize = typeof X.vm_bundled_busybox_size === "function" ? X.vm_bundled_busybox_size() : 0;
    if (bbPtr > 0 && bbSize > 0) {
      const compressed = new Uint8Array(this._memory.buffer, bbPtr, bbSize).slice();
      this._busyboxElf = await this._gunzip(compressed);
    }

    // Bundled node (gzip-compressed)
    const nodePtr = typeof X.vm_bundled_node_ptr === "function" ? X.vm_bundled_node_ptr() : 0;
    const nodeSize = typeof X.vm_bundled_node_size === "function" ? X.vm_bundled_node_size() : 0;
    if (nodePtr > 0 && nodeSize > 0) {
      const compressed = new Uint8Array(this._memory.buffer, nodePtr, nodeSize).slice();
      this._nodeElf = await this._gunzip(compressed);
    }

  }

  // ============================================================
  // Public API — File operations
  // ============================================================

  /**
   * Create (or replace) a file in the VFS, creating missing parent directories.
   * @param {string} path - absolute guest path
   * @param {Uint8Array|string} content - bytes, or a string (UTF-8)
   * @param {number} [mode=0o644] - permission bits, e.g. 0o755 for an executable
   */
  addFile(path, content, mode) {
    this._memfs.createFile(path, content, mode);
  }

  /**
   * Register a file that is fetched on first access (catalog `{ lazy: true }`
   * installs): when a request first touches `path` (open/stat/read), the run
   * loop awaits `meta.resolve()` and writes the bytes into the VFS before
   * servicing it. No effect on runs that register nothing.
   * @param {string} path
   * @param {{ size:number, mode:string|number, resolve:() => Promise<Uint8Array> }} meta
   */
  registerLazyFile(path, meta) {
    this._lazyFiles.set(path, { meta, done: false });
  }

  /** Peek the pending FS request's syscall + resolved path without servicing it. */
  _peekFsRequest() {
    const X = this._exports;
    const reqPtr = X.vm_fs_request_ptr(this._vmPtr);
    const dv = new DataView(this._memory.buffer);
    const syscallNr = dv.getInt32(reqPtr + FS_REQUEST.syscall_nr, true);
    const gfd = dv.getInt32(reqPtr + FS_REQUEST.fd, true);
    // Same path source + dirfd resolution as _processFsRequestInner.
    const rawPath = X.vm_fs_path_ptr
      ? this._readPathAt(X.vm_fs_path_ptr(), X.vm_fs_path_cap())
      : this._readPathAt(reqPtr + FS_REQUEST.path, 256);
    const atCall = syscallNr === SYS_OPENAT || syscallNr === SYS_NEWFSTATAT || syscallNr === SYS_STATX;
    let path = "";
    if (rawPath) {
      try {
        const r = this._resolvePath(rawPath, atCall ? gfd : AT_FDCWD);
        if (typeof r === "string") path = r; // a negative errno → no lazy match
      } catch { path = ""; }
    }
    return { syscallNr, path };
  }

  /** If the pending request touches a not-yet-materialized lazy file, fetch it. */
  async _maybeMaterializeLazy() {
    if (this._lazyFiles.size === 0) return;
    const { syscallNr, path } = this._peekFsRequest();
    const triggers =
      syscallNr === SYS_OPENAT || syscallNr === SYS_NEWFSTATAT ||
      syscallNr === SYS_STATX || syscallNr === SYS_PREAD64 || syscallNr === SYS_READ;
    if (!triggers) return;
    const entry = this._lazyFiles.get(path);
    if (!entry || entry.done) return;
    entry.done = true;
    try {
      const bytes = await entry.meta.resolve();
      const mode = typeof entry.meta.mode === "string" ? parseInt(entry.meta.mode, 8) : entry.meta.mode;
      this.addFile(path, bytes, mode);
    } catch (e) {
      entry.done = false; // allow a retry on the next access
      console.error(`[nanovm] lazy materialize failed for ${path}:`, e);
    }
  }

  /**
   * A file's contents as UTF-8 text.
   * @param {string} path
   * @returns {string|null} null when the path is not a regular file
   */
  readFileString(path) {
    const node = this._memfs.resolve(path);
    if (!node || !node.isFile) return null;
    return new TextDecoder().decode(node.data || new Uint8Array(0));
  }

  /**
   * The entries of a directory.
   * @param {string} path
   * @returns {{ name: string, type: "dir"|"file"|"symlink", size: number }[] | null} null when not a directory
   */
  listDir(path) {
    const node = this._memfs.resolve(path);
    if (!node || !node.isDir) return null;
    const entries = [];
    for (const [name, child] of node.children) {
      entries.push({
        name,
        type: child.isDir ? "dir" : child.isSymlink ? "symlink" : "file",
        size: child.size,
      });
    }
    return entries;
  }

  /**
   * Extract a .tar.gz (or plain .tar) archive into the VFS root.
   * @param {ArrayBuffer|Uint8Array} buffer
   * @returns {Promise<void>}
   */
  async loadTarGz(buffer) {
    await this._memfs.loadTarGz(buffer);
  }

  /**
   * Create a directory (and any missing parents), like `mkdir -p`. Synchronous,
   * direct MemFS — takes no VM step, so it is safe while an interactive shell
   * owns the run loop. Idempotent on an existing directory; throws if the path
   * already exists as a non-directory.
   */
  makeDir(path) {
    const existing = this._memfs.resolve(path, false);
    if (existing) {
      if (existing.isDir) return; // idempotent
      throw new Error(`makeDir: path exists and is not a directory: ${path}`);
    }
    this._memfs.createDir(path);
  }

  /**
   * Recursively remove a file, symlink, or directory (like `rm -rf`).
   * Synchronous, direct MemFS. Symlinks are removed as links — never followed —
   * so a symlink cycle cannot hang the walk. No-op if the path does not exist.
   */
  removePath(path) {
    const node = this._memfs.resolve(path, /*followSymlinks=*/ false);
    if (!node) return;
    if (node.isDir) {
      const sep = path.endsWith("/") ? "" : "/";
      for (const childName of [...node.children.keys()]) {
        this.removePath(path + sep + childName);
      }
      const rc = this._memfs.unlink(path, 0x200); // AT_REMOVEDIR
      if (rc < 0) throw new Error(`removePath: rmdir failed (errno ${rc}): ${path}`);
    } else {
      const rc = this._memfs.unlink(path, 0); // file or symlink (not followed)
      if (rc < 0) throw new Error(`removePath: unlink failed (errno ${rc}): ${path}`);
    }
  }

  /**
   * Rename/move a path. Synchronous, direct MemFS. Overwrites an existing
   * destination entry. Refuses to move a directory into its own descendant
   * (which would orphan the subtree into a cycle).
   */
  renamePath(from, to) {
    const norm = (p) => "/" + p.split("/").filter(Boolean).join("/");
    const f = norm(from);
    const t = norm(to);
    if (t === f || t.startsWith(f + "/")) {
      throw new Error(`renamePath: cannot move ${from} into its own descendant: ${to}`);
    }
    const rc = this._memfs.rename(from, to);
    if (rc < 0) throw new Error(`renamePath: rename failed (errno ${rc}): ${from} -> ${to}`);
  }

  /** Working directory of the process currently in the run loop (e.g. "/root"). */
  cwd() {
    return this._readCwd();
  }

  // ============================================================
  // Public API — Scripting (host-side Boa engine)
  // ============================================================

  /**
   * Create a sandboxed Boa scripting engine that can drive this VM. Loads
   * boa.wasm lazily on first use (so consumers who never script pay nothing).
   *
   * @param {Object} [opts]
   * @param {string|ArrayBuffer|Uint8Array} [opts.wasm] - boa.wasm source (defaults to NanoVM.create({boaWasm}))
   * @param {Object} [opts.expose] - capabilities: { fs:"none"|"readonly"|"readwrite", scopes?, run, node, catalog }
   * @param {Object} [opts.caps] - kernel Capabilities for the script (overrides expose; bounded by this VM's)
   * @param {string} [opts.globalName] - bridge global name (default "nano")
   * @param {Object} [opts.env] - read-only key/value bag injected as `<global>.env`
   * @param {Object} [opts.limits] - { loopIterations, recursion }
   * @param {number} [opts.timeoutMs] - host watchdog
   * @returns {Promise<import("../../boa/host/boa.mjs").BoaEngine>}
   */
  async scripting(opts = {}) {
    const wasm = opts.wasm || this._boaWasm;
    if (!wasm) {
      throw new Error("NanoVM.scripting: provide boa.wasm via opts.wasm or NanoVM.create({ boaWasm })");
    }
    // A runtime that trapped (heap cap, stack exhaustion) is unusable: reload.
    if (!this._boa || this._boa.trapped) {
      const { BoaRuntime } = await import("../../boa/host/boa.mjs");
      this._boa = await BoaRuntime.load(wasm);
    }
    return this._boa.createEngine({ host: this._scriptingHost(), ...opts });
  }

  /** One-shot: create an engine, evaluate `source`, dispose, return the value. */
  async script(source, opts = {}) {
    const engine = await this.scripting(opts);
    try {
      return await engine.eval(source);
    } finally {
      engine.dispose();
    }
  }

  /**
   * Wire a catalog so apps can be installed into this VM — by the host, by the
   * scripting layer (`nano.catalog.install(...)`), and via {@link installApp}.
   * `catalog` is duck-typed (an SDK `Catalog`): it must expose
   * `install(target, ref, opts)` and optionally `installBundle(target, slug, opts)`.
   * The InstallTarget is this VM's VFS (addFile). Returns `this` for chaining.
   */
  useCatalog(catalog) {
    const target = { writeFile: (p, bytes, mode) => this.addFile(p, bytes, mode) };
    this._catalogInstaller = {
      install: (ref, opts) => catalog.install(target, ref, opts),
      installBundle: (slug, opts) =>
        catalog.installBundle ? catalog.installBundle(target, slug, opts)
          : Promise.reject(new Error("catalog has no installBundle")),
    };
    return this;
  }

  /** Install a catalog app into this VM's VFS (requires {@link useCatalog}). */
  installApp(ref, opts) {
    if (!this._catalogInstaller) return Promise.reject(new Error("no catalog wired — call vm.useCatalog(catalog)"));
    return this._catalogInstaller.install(ref, opts);
  }

  /**
   * Host driver mapping the Boa bridge onto this VM's MemFS + run/node + catalog.
   * The bridge enforces the script's kernel capabilities (kernel/caps checkCap)
   * using what this driver states: `caps` (the VM process's — a script can't
   * exceed them), `route` (the tier a command resolves to) and `fs.realpath`
   * (symlink targets are scope-checked too).
   */
  _scriptingHost() {
    const vm = this;
    const needCatalog = () => {
      if (!vm._catalogInstaller) throw new Error("catalog not wired — call vm.useCatalog(catalog) before scripting");
      return vm._catalogInstaller;
    };
    return {
      caps: vm._process ? vm._process.caps : undefined,
      route: (argv) => (vm._kernel ? vm._kernel.router.route(argv).tier : "vm"),
      fs: {
        realpath: (p) => {
          const r = vm._memfs.realpath(p);
          return typeof r === "string" ? r : null;
        },
        readText: (p) => vm.readFileString(p),
        readFile: (p) => {
          const node = vm._memfs.resolve(p);
          return node && node.isFile ? node.data || new Uint8Array(0) : null;
        },
        list: (p) => vm.listDir(p),
        exists: (p) => !!vm._memfs.resolve(p),
        writeFile: (p, bytes) => vm.addFile(p, bytes),
      },
      // A command the kernel routes to another tier (e.g. a wasm-app) runs
      // with the SCRIPT's capabilities, not the VM's (the bridge has already
      // checked spawn for that tier). VM commands run as the trusted guest.
      /** @param {string} command @param {{ caps?: object }} [opts] */
      run: (command, { caps } = {}) => {
        const argv = String(command).trim().split(/\s+/);
        const foreign = caps ? vm._routeForeign(argv) : null;
        if (foreign) return vm._runRouted((req) => foreign({ ...req, caps }), argv, {});
        return vm.run(command);
      },
      node: (args) => vm.node(...(Array.isArray(args) ? args : [args])),
      log: (...a) => console.log(...a),
      // Catalog: a script can load apps on demand (async; the Boa bridge supports
      // host_call_async). e.g. `await nano.catalog.install("ripgrep"); nano.run("rg --version")`.
      catalog: {
        install: (ref, opts) => needCatalog().install(ref, opts),
        installBundle: (slug, opts) => needCatalog().installBundle(slug, opts),
      },
    };
  }

  // ============================================================
  // Public API — Execution
  // ============================================================

  /**
   * Run a busybox command.
   * @param {string} command - e.g. "echo Hello" or "ls /tmp"
   * @param {Object} [opts]
   * @param {function} [opts.onStdout] - callback for stdout chunks
   * @param {number} [opts.maxSteps] - max instructions (default 2M)
   * @returns {Promise<{exitCode: number, stdout: string}>}
   */
  async run(command, opts = {}) {
    const argv = command.trim().split(/\s+/);
    // A program pinned to another tier (a registered wasm-app such as photon)
    // runs on that tier's delegate directly, with stdio bridged like a guest
    // execve would — `run("photon in.jpg out.png")` works without a shell.
    const routed = this._routeForeign(argv);
    if (routed) return this._runRouted(routed, argv, opts);
    // Prefer the embedded busybox; otherwise exec a catalog-installed
    // /bin/busybox from the guest VFS (the migration distributes it via the catalog).
    const elf = this._busyboxElf || this._readElfFromVfs("/bin/busybox");
    if (!elf) throw new Error("No busybox ELF loaded (embed it or install the busybox catalog app)");
    return this._execute(elf, argv, [], opts);
  }

  /**
   * The spawn delegate of a non-vm tier this argv is routed to (kernel routing
   * table, spec §14.2), or null when it runs in the emulator.
   */
  _routeForeign(argv) {
    if (!this._kernel || !argv.length || !argv[0]) return null;
    const route = this._kernel.router.route(argv);
    if (route.tier === "vm") return null;
    return this._kernel.router.delegateFor(route.tier) || null;
  }

  /** run() of a foreign-tier program: no guest image; stdio → the run's console. */
  async _runRouted(delegate, argv, opts) {
    this._stdout = "";
    this._onStdout = opts.onStdout || null;
    const myRunId = ++this._runId;
    const env = { HOME: "/root", PATH: "/usr/local/bin:/usr/bin:/bin", TERM: "xterm", ...(opts.env || {}) };
    const fds = [{ fd_type: FD_TYPE_STDIN, host_fd: -1 }, { fd_type: FD_TYPE_STDOUT, host_fd: -1 }, { fd_type: FD_TYPE_STDERR, host_fd: -1 }];
    const exitCode = await this._runBridgedExec({ delegate, argv, env, cwd: opts.cwd || "/" }, fds);
    if (this._runId !== myRunId) return { exitCode: -1, stdout: this._stdout, cancelled: true };
    return { exitCode, stdout: this._stdout };
  }

  /**
   * The PT_INTERP interpreter of `elfBytes` from the guest VFS: its bytes,
   * null for a static image, or -errno (ENOENT: missing; ENOEXEC: not a
   * loadable position-independent ELF, or this wasm can't load one).
   */
  _interpFor(elfBytes) {
    const p = elfInterp(elfBytes);
    if (p === null) return null;
    if (!p || !this._exports.vm_load_elf_interp) return -ERRNO.ENOEXEC;
    const node = this._memfs.resolve(p, true);
    if (!node || !node.isFile || !node.data || !node.data.length) return -ERRNO.ENOENT;
    const b = node.data;
    if (checkElf(b, this._ramSize) || !elfIsDyn(b) || elfInterp(b) !== null) return -ERRNO.ENOEXEC;
    return b;
  }

  /**
   * Stage `elfBytes` at guest 0 and load it; a dynamic image's interpreter is
   * staged high in RAM (clear of where both land) and loaded with it.
   * @returns {number} 0, or the loader's error
   */
  _loadImage(elfBytes, interp = this._interpFor(elfBytes)) {
    if (typeof interp === "number") return interp;
    const X = this._exports;
    const mem = new Uint8Array(this._memory.buffer);
    mem.set(elfBytes, this._ramPtr);
    if (!interp) return X.vm_load_elf(this._vmPtr, 0, elfBytes.length);
    const tmp = Math.floor((this._ramSize - 12 * 1024 * 1024 - interp.length) / 65536) * 65536;
    if (tmp <= elfBytes.length) return -ERRNO.ENOMEM;
    mem.set(interp, this._ramPtr + tmp);
    return X.vm_load_elf_interp(this._vmPtr, 0, elfBytes.length, tmp, interp.length);
  }

  /** Read an installed ELF from the guest VFS (follows symlinks), or null. */
  _readElfFromVfs(path) {
    const node = this._memfs.resolve(path);
    return node && node.isFile && node.data && node.data.length ? node.data : null;
  }

  /**
   * Run a node command.
   * @param {...(string|Object)} argsAndOpts - args followed by optional opts object
   * @returns {Promise<{exitCode: number, stdout: string}>}
   */
  async node(...argsAndOpts) {
    // Embedded node, else a catalog-installed /usr/bin/node from the guest VFS.
    const nodeElf = this._nodeElf || this._readElfFromVfs("/usr/bin/node");
    if (!nodeElf) throw new Error("No node ELF loaded (install the node catalog app)");
    let opts = {};
    let args;
    const last = argsAndOpts[argsAndOpts.length - 1];
    if (last && typeof last === "object" && !Array.isArray(last)) {
      opts = last;
      args = ["node", ...argsAndOpts.slice(0, -1)];
    } else {
      args = ["node", ...argsAndOpts];
    }
    const envVars = ["UV_THREADPOOL_SIZE=0"];
    return this._execute(nodeElf, args, envVars, opts);
  }

  /** Cancel the currently running execution loop. */
  cancelRun() {
    this._runId++;
    // A run parked on a bridged foreign-tier child (see _runBridgedExec): kill it
    // so the run loop wakes up and observes the cancellation.
    this._killBridged();
  }

  // ============================================================
  // Public API — stdin (interactive terminal feed)
  // ============================================================

  /**
   * Feed bytes to the guest's stdin (fd 0). Bytes are queued and delivered to
   * the next (or a currently parked) read() on stdin. Accepts a Uint8Array or
   * a string (encoded as UTF-8).
   * @param {Uint8Array|string} bytes
   */
  writeStdin(bytes) {
    if (typeof bytes === "string") bytes = new TextEncoder().encode(bytes);
    if (!bytes || bytes.length === 0) return;
    // A foreign-tier program exec'd from an interactive shell owns the terminal:
    // forward keystrokes to its stdin pipe (Ctrl-C kills it).
    if (this._bridgedStdin) {
      if (this._ttyEnabled || this._termEnabled ? bytes.includes(3) : false) { this._killBridged(); return; }
      try { this._bridgedStdin.write(bytes); } catch { /* reader gone */ }
      return;
    }
    const X = this._exports;
    if (X && X.vm_stdin_push) {
      // Push into the in-VM tty ring (applies line discipline / echo).
      if (!this._stdinScratch || this._stdinScratchCap < bytes.length) {
        this._stdinScratchCap = Math.max(bytes.length, 1024);
        this._stdinScratch = X.malloc(this._stdinScratchCap);
      }
      new Uint8Array(this._memory.buffer).set(bytes, this._stdinScratch);
      X.vm_stdin_push(this._vmPtr, this._stdinScratch, bytes.length);
    } else {
      // Legacy fallback: JS queue (older wasm without the in-VM tty ring).
      this._stdinQueue.push(bytes.slice());
    }
    this._stdinEof = false; // new input cancels a prior EOF
    if (this._stdinWake) this._stdinWake(); // wake a run loop parked on idle stdin
    if (this._serverWake) this._serverWake(); // …or one parked on an idle server
  }

  /**
   * Park the run loop while the guest is blocked on an idle interactive stdin
   * read: resolve as soon as writeStdin()/closeStdin() supplies input, otherwise
   * re-check after a short fallback. Replaces a busy-poll that spun the tty ring
   * ~50k times/sec at an idle prompt — near-zero idle CPU, no added input latency.
   */
  _parkStdin() {
    if (this._stdinAvailable() > 0 || this._stdinEof) return Promise.resolve();
    return new Promise((resolve) => {
      const wake = () => { this._stdinWake = null; clearTimeout(timer); resolve(); };
      const timer = setTimeout(wake, 50);
      this._stdinWake = wake;
    });
  }

  /**
   * Switch stdin between EOF-on-empty (default, preserves non-interactive
   * semantics) and blocking-park-on-empty (for an interactive terminal driving
   * a live shell). When interactive, an empty read parks the VM until
   * writeStdin() supplies data (or closeStdin() signals EOF).
   * @param {boolean} on
   */
  setInteractiveStdin(on = true) {
    this._stdinInteractive = !!on;
    const X = this._exports;
    if (X && X.vm_stdin_set_interactive) X.vm_stdin_set_interactive(this._vmPtr, on ? 1 : 0);
  }

  /** Signal end-of-input on stdin (e.g. Ctrl-D). The next empty read returns EOF. */
  closeStdin() {
    if (this._bridgedStdin) { this._bridgedStdin.closeWrite(); this._bridgedStdin = null; return; }
    this._stdinEof = true;
    const X = this._exports;
    if (X && X.vm_stdin_eof) X.vm_stdin_eof(this._vmPtr);
    if (this._stdinWake) this._stdinWake(); // wake a run loop parked on idle stdin
  }

  /** Total bytes currently queued on stdin. */
  _stdinAvailable() {
    let n = -this._stdinHead;
    for (const chunk of this._stdinQueue) n += chunk.length;
    return n;
  }

  /**
   * Copy up to `max` queued stdin bytes into guest physical address `bufPhys`.
   * Advances the queue. Returns the number of bytes written.
   */
  _stdinDrain(bufPhys, max) {
    let written = 0;
    const dst = new Uint8Array(this._memory.buffer);
    while (written < max && this._stdinQueue.length > 0) {
      const chunk = this._stdinQueue[0];
      const take = Math.min(chunk.length - this._stdinHead, max - written);
      dst.set(chunk.subarray(this._stdinHead, this._stdinHead + take), bufPhys + written);
      written += take;
      this._stdinHead += take;
      if (this._stdinHead >= chunk.length) {
        this._stdinQueue.shift();
        this._stdinHead = 0;
      }
    }
    return written;
  }

  // ============================================================
  // Public API — terminal grid (Console)
  // ============================================================

  /**
   * Initialise the in-wasm terminal grid and start feeding it guest stdout.
   * Also switches stdin to interactive (blocking) mode, since a terminal drives
   * a live shell. Call once after create() (and again to resize).
   * @param {number} cols
   * @param {number} rows
   */
  termInit(cols = 80, rows = 25) {
    const X = this._exports;
    if (!X || !X.term_reset) throw new Error("WASM build lacks terminal exports (rebuild nano.wasm)");
    this._termCols = cols;
    this._termRows = rows;
    X.term_reset(cols, rows);
    this._termEnabled = true;
    this.setInteractiveStdin(true);
    // NOTE: tty mode (isatty=true) is intentionally NOT enabled here yet. It
    // makes busybox ash switch to its line editor, which needs the raw-mode
    // read semantics + line discipline implemented later in Phase 1. Until then
    // the terminal uses front-end cooked mode. Call setTty(true) once those land.
  }

  /**
   * Enable/disable guest tty mode (isatty + winsize + termios on the std fds).
   * Persists across runs. Only turn on once raw-mode reads + line discipline are
   * implemented, or interactive shells will switch to a line editor that hangs.
   * @param {boolean} on
   */
  setTty(on = true) {
    this._ttyEnabled = !!on;
    const X = this._exports;
    if (X.vm_tty_enable) {
      X.vm_tty_enable(this._vmPtr, on ? 1 : 0, this._termCols || 80, this._termRows || 25);
    }
  }

  /** Resize the terminal (grid + guest winsize). SIGWINCH delivery is Phase 1's signal step. */
  termResize(cols, rows) {
    const X = this._exports;
    this._termCols = cols;
    this._termRows = rows;
    if (X.term_reset) X.term_reset(cols, rows);
    if (X.vm_tty_set_size) X.vm_tty_set_size(this._vmPtr, cols, rows);
    if (X.vm_signal) X.vm_signal(this._vmPtr, 28); // SIGWINCH
  }

  /**
   * Snapshot the grid for rendering. Returns dimensions, cursor, a copy of the
   * cell bytes (row-major, 8 bytes/cell: u32 ch, u8 fg, u8 bg, u8 flags, u8 pad),
   * and the scroll position, or null if the build lacks terminal exports.
   *
   * `scrollOffset` is the number of scrollback lines scrolled up from the live
   * bottom (0 = live). It is clamped to `scrollMax`; the cursor is hidden
   * (-1/-1) whenever the viewport is scrolled off the live region.
   * @param {number} [scrollOffset=0]
   * @returns {{cols:number, rows:number, cursorRow:number, cursorCol:number,
   *   cells:Uint8Array, scrollOffset:number, scrollMax:number}|null}
   */
  termSnapshot(scrollOffset = 0) {
    const X = this._exports;
    if (!this._termEnabled || !X.term_cells_ptr) return null;
    const cols = X.term_cols();
    const rows = X.term_rows();
    let ptr, scrollMax = 0, off = 0;
    if (X.term_compose && X.term_view_ptr && X.term_scroll_max) {
      scrollMax = X.term_scroll_max();
      off = Math.max(0, Math.min(scrollOffset | 0, scrollMax));
      X.term_compose(off);
      ptr = X.term_view_ptr();
    } else {
      ptr = X.term_cells_ptr(); // pre-scrollback build: live screen only
    }
    const cells = new Uint8Array(this._memory.buffer, ptr, cols * rows * 8).slice();
    const live = off === 0;
    return {
      cols, rows,
      cursorRow: live ? X.term_cursor_row() : -1,
      cursorCol: live ? X.term_cursor_col() : -1,
      cells, scrollOffset: off, scrollMax,
    };
  }

  /**
   * Echo bytes straight into the terminal grid WITHOUT sending them to the
   * guest. Phase-0 front-end cooked-mode stopgap for local echo of typed input
   * (the VM has no tty line discipline / echo yet — that arrives in Phase 1).
   * @param {Uint8Array|string} data
   */
  termEcho(data) {
    if (!this._termEnabled) return;
    const X = this._exports;
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
    if (bytes.length === 0) return;
    if (!this._termScratch || this._termScratchCap < bytes.length) {
      this._termScratchCap = Math.max(bytes.length, 256);
      this._termScratch = X.malloc(this._termScratchCap);
    }
    new Uint8Array(this._memory.buffer).set(bytes, this._termScratch);
    X.term_feed(this._termScratch, bytes.length);
  }

  /** Release the VM: exits its kernel process and drops the wasm instance. */
  destroy() {
    if (this._kernel && this._process) {
      this._kernel.proc.exit(this._process.pid, 0);
    }
    this._kernel = null;
    this._process = null;
    this._memfs = null;
    this._exports = null;
    this._memory = null;
    this._busyboxElf = null;
    this._nodeElf = null;
    this._pendingConnections = [];
    this._virtualServer = null;
    this._serverWake = null;
    this._serverWakePending = false;
  }

  // ============================================================
  // Public API — Snapshotting
  // ============================================================

  /**
   * Capture a snapshot of the current VM state.
   * Call this when the VM is paused at a clean boundary (e.g. after snapshotReady).
   * @returns {{ vmStruct: Uint8Array, guestRAM: Uint8Array, usedRAMSize: number, memfs: Array }}
   */
  _pipeGet(id) {
    let p = this._pipes.get(id);
    if (!p) { p = { chunks: [], head: 0, headOff: 0, avail: 0 }; this._pipes.set(id, p); }
    return p;
  }

  /**
   * ppoll/epoll readiness input for pipe `id`: bits 0-23 bytes queued
   * (saturated), bit 24 a write end is open, bit 25 a read end is open — in
   * any live process (fork parents suspended on _forkStack included).
   */
  _pipeState(id) {
    const p = this._pipes && this._pipes.get(id);
    const avail = Math.min(p ? p.avail : 0, 0xffffff);
    return (avail | (this._pipeEnds(id, true) ? 1 << 24 : 0) | (this._pipeEnds(id, false) ? 1 << 25 : 0)) >>> 0;
  }

  /** Number of open fds on pipe `id`'s write end (writer) or read end, all processes. */
  _pipeEnds(id, writer) {
    const count = (buf, off) => {
      const dv = new DataView(buf, off, MAX_FDS * FD_ENTRY_SIZE);
      let n = 0;
      for (let i = 0; i < MAX_FDS; i++) {
        const o = i * FD_ENTRY_SIZE;
        if (dv.getInt32(o, true) === FD_TYPE_PIPE && dv.getInt32(o + 4, true) === id &&
            ((dv.getInt32(o + 16, true) & 1) === 1) === writer) n++;
      }
      return n;
    };
    let n = count(this._memory.buffer, this._vmPtr + FD_TABLE_OFF);
    for (const frame of this._forkStack || []) {
      const t = frame.snap.vmStruct;
      n += count(t.buffer, t.byteOffset + FD_TABLE_OFF);
    }
    return n;
  }

  /** A pipe write with no read end left: EPIPE, and SIGPIPE for the writer. */
  _pipeBroken(id) {
    if (this._pipeEnds(id, false) > 0) return false;
    if (this._exports.vm_raise_signal) this._exports.vm_raise_signal(this._vmPtr, 13);
    return true;
  }

  /** Append guest bytes to a pipe buffer. */
  _pipeWrite(id, srcPhys, count) {
    if (count <= 0) return 0;
    const p = this._pipeGet(id);
    p.chunks.push(new Uint8Array(this._memory.buffer, srcPhys, count).slice());
    p.avail += count;
    return count;
  }

  /**
   * Drain up to `count` bytes from a pipe buffer; 0 = EOF (writer finished).
   * Consumes from a head cursor (chunk index + offset) — O(bytes copied), not a
   * rescan from the first chunk ever written — and drops drained chunks.
   */
  _pipeRead(id, dstPhys, count) {
    const p = this._pipes.get(id);
    if (!p || p.avail <= 0 || count <= 0) return 0;
    const n = Math.min(count, p.avail);
    const dst = new Uint8Array(this._memory.buffer, dstPhys, n);
    let copied = 0;
    while (copied < n) {
      const ch = p.chunks[p.head];
      const take = Math.min(ch.length - p.headOff, n - copied);
      dst.set(ch.subarray(p.headOff, p.headOff + take), copied);
      copied += take;
      p.headOff += take;
      if (p.headOff >= ch.length) { p.chunks[p.head++] = null; p.headOff = 0; }
    }
    if (p.head >= p.chunks.length) { p.chunks = []; p.head = 0; }
    else if (p.head >= 64 && p.head * 2 >= p.chunks.length) { p.chunks = p.chunks.slice(p.head); p.head = 0; }
    p.avail -= copied;
    return copied;
  }

  // ---- Shared host objects behind guest fds (open-file descriptions, pipes) ----
  //
  // FILE/DIR fds point at a MemFS open-file description (memfs.openFiles[host_fd]:
  // node + offset + status flags); PIPE fds at a pipe buffer (this._pipes[id]).
  // dup/dup2/F_DUPFD copy the fd entry and fork copies the whole table, so every
  // copy shares the SAME description — one offset, as POSIX requires. The
  // reference count is the number of fd entries that point at it across all
  // live processes: the running one plus every fork parent suspended on
  // _forkStack. It is computed on demand (a 64-entry scan per table) rather than
  // tracked incrementally, so it can't drift; the description is released
  // exactly when the last referencing fd goes away.

  /** Number of live fd entries (all processes) referencing a host object. */
  _hostRefs(fdType, hostFd) {
    const isPipe = fdType === FD_TYPE_PIPE;
    const match = (t, h) => h === hostFd &&
      (isPipe ? t === FD_TYPE_PIPE : (t === FD_TYPE_FILE || t === FD_TYPE_DIR));
    const count = (buf, off) => {
      const dv = new DataView(buf, off, MAX_FDS * FD_ENTRY_SIZE);
      let n = 0;
      for (let i = 0; i < MAX_FDS; i++) {
        if (match(dv.getInt32(i * FD_ENTRY_SIZE, true), dv.getInt32(i * FD_ENTRY_SIZE + 4, true))) n++;
      }
      return n;
    };
    let n = count(this._memory.buffer, this._vmPtr + FD_TABLE_OFF);
    for (const frame of this._forkStack || []) {
      const t = frame.snap.vmStruct;
      n += count(t.buffer, t.byteOffset + FD_TABLE_OFF);
    }
    return n;
  }

  /** A fd referencing (fdType, hostFd) went away: free the object if it was the last. */
  _releaseHost(fdType, hostFd) {
    if (hostFd < 0) return; // sentinel fds (/dev/__snapshot__, /dev/__net__)
    if (fdType !== FD_TYPE_FILE && fdType !== FD_TYPE_DIR && fdType !== FD_TYPE_PIPE) return;
    if (this._hostRefs(fdType, hostFd) > 0) return;
    if (fdType === FD_TYPE_PIPE) { if (this._pipes) this._pipes.delete(hostFd); }
    else this._memfs.close(hostFd);
  }

  /** Clear guest fds (all, or only FD_CLOEXEC ones) in the current table and release what they held. */
  _closeFds(dv, onlyCloexec) {
    const dropped = [];
    for (let i = 0; i < MAX_FDS; i++) {
      const fe = this._fdRead(dv, i);
      if (fe.fd_type === FD_TYPE_NONE) continue;
      if (onlyCloexec && !(fe.fd_flags & FD_CLOEXEC)) continue;
      this._fdClear(dv, i);
      dropped.push(fe);
    }
    for (const fe of dropped) this._releaseHost(fe.fd_type, fe.host_fd);
  }

  /** Tell the VM the host wrote guest RAM directly (drops stale decoded code blocks). */
  _noteWrite(guestAddr, len) {
    const X = this._exports;
    if (len > 0 && X && X.vm_note_host_write) X.vm_note_host_write(guestAddr >>> 0, len >>> 0);
  }

  /** True when [guestAddr, guestAddr+len) lies inside guest RAM. */
  _guestOk(guestAddr, len) {
    return guestAddr >= 0 && len >= 0 && guestAddr + len <= this._ramSize;
  }

  /** Capture parent process state for a serialized fork (struct + used RAM). */
  _forkSnapshot() {
    const X = this._exports;
    const dv = new DataView(this._memory.buffer);
    const v = this._vmPtr;
    const brkCurrent = Number(dv.getBigUint64(v + VM.brk_current, true));
    const mmapNext = Number(dv.getBigUint64(v + VM.mmap_next_addr, true));
    const lowEnd = Math.min(Math.max(brkCurrent, mmapNext), this._ramSize);
    const sp = Number(dv.getBigUint64(v + REG(2), true));
    const stackStart = Math.max(lowEnd, (sp - 65536) & ~0xFFF);
    // Signal handler tables live in Rust statics (not the Vm struct / guest RAM),
    // so capture them separately — a forked child's execve() resets them and would
    // otherwise wipe the PARENT shell's handlers (e.g. its interactive SIGINT
    // handler, so Ctrl-C at the next prompt would kill the shell instead of the
    // input line).
    let sigState = null, sigAddr = 0;
    if (X.vm_signals_dump) {
      sigAddr = X.vm_signals_dump();
      sigState = new Uint8Array(this._memory.buffer, sigAddr, X.vm_signals_dump_len?.() ?? 2 * 64 * 8).slice();
    }
    const mmapFreeSize = X.vm_mmap_free_size?.() ?? 0;
    const mmapFree = mmapFreeSize
      ? new Uint8Array(this._memory.buffer, X.vm_mmap_free_ptr(), mmapFreeSize).slice()
      : null;
    return {
      vmStruct: new Uint8Array(this._memory.buffer, v, VM_STRUCT_SIZE).slice(),
      lowRAM: new Uint8Array(this._memory.buffer, this._ramPtr, lowEnd).slice(),
      stackRAM: new Uint8Array(this._memory.buffer, this._ramPtr + stackStart, this._ramSize - stackStart).slice(),
      lowEnd,
      stackStart,
      sigState,
      sigAddr,
      mmapFree,
    };
  }

  /** Restore parent process state captured by _forkSnapshot. */
  _forkRestore(snap) {
    // Decoded blocks are keyed by guest address only. The child ran in place —
    // and after an execve, a different image lives at the same addresses — so
    // the parent must not resume on the child's cached blocks.
    if (this._exports.vm_reset_blocks) this._exports.vm_reset_blocks();
    const mem = new Uint8Array(this._memory.buffer);
    mem.set(snap.vmStruct, this._vmPtr);
    mem.set(snap.lowRAM, this._ramPtr);
    // Zero the gap between the parent's heap/mmap top and its stack. The child
    // ran in-place — execve loaded a fresh image that grew its own heap/stack
    // through this region — so it holds the child's garbage. The parent treats
    // this as free memory and expects zeroed pages when it later grows brk/stack
    // into it; leaving child bytes here corrupts the parent nondeterministically.
    // Mirrors the gap-zero in restoreAndRun()'s persistence restore.
    if (snap.stackStart > snap.lowEnd) {
      mem.fill(0, this._ramPtr + snap.lowEnd, this._ramPtr + snap.stackStart);
    }
    if (snap.stackRAM.length) mem.set(snap.stackRAM, this._ramPtr + snap.stackStart);
    // The child's munmap/execve can change the free list independently of
    // the frontier in vmStruct. Restore it even when the parent had no entries.
    const X = this._exports;
    if (snap.mmapFree) mem.set(snap.mmapFree, X.vm_mmap_free_ptr());
    X.vm_mmap_free_set_size?.(snap.mmapFree?.length ?? 0);
    // Restore the parent's signal handler tables (see _forkSnapshot) so the child's
    // execve() reset can't leave the shell with a default (fatal) SIGINT.
    if (snap.sigState && X.vm_signals_load) {
      new Uint8Array(this._memory.buffer, snap.sigAddr, snap.sigState.length).set(snap.sigState);
      X.vm_signals_load();
    }
  }

  /**
   * Capture the VM (registers, heap/mmap and stack RAM, VFS, sockets) for
   * restoreAndRun() or serializeSnapshot().
   * @returns {object} an opaque snapshot record
   */
  snapshot() {
    const dv = new DataView(this._memory.buffer);
    const v = this._vmPtr;

    // Low region: heap + mmap area (grows upward from 0)
    const brkCurrent = Number(dv.getBigUint64(v + VM.brk_current, true));
    const mmapNext = Number(dv.getBigUint64(v + VM.mmap_next_addr, true));
    const lowEnd = Math.min(Math.max(brkCurrent, mmapNext), this._ramSize);

    // High region: stack (grows downward from ram_size)
    const sp = Number(dv.getBigUint64(v + REG(2), true)); // x[2] = sp
    // 64KB margin below sp for safety, page-aligned
    const stackStart = Math.max(lowEnd, (sp - 65536) & ~0xFFF);

    // Copy VM struct
    const vmStruct = new Uint8Array(this._memory.buffer, v, VM_STRUCT_SIZE).slice();

    // Copy low region (heap + mmap)
    const lowRAM = new Uint8Array(this._memory.buffer, this._ramPtr, lowEnd).slice();

    // Copy stack region
    const stackSize = this._ramSize - stackStart;
    const stackRAM = stackSize > 0
      ? new Uint8Array(this._memory.buffer, this._ramPtr + stackStart, stackSize).slice()
      : new Uint8Array(0);

    // Serialize MemFS
    const memfs = this._memfs.serialize();

    // Capture the in-memory socket table (listening/connected sockets, accept
    // queues, recv rings). restoreAndRun()'s reset zeroes it, so without this a
    // warm-restored server (e.g. `opencode serve`) loses the sockets it bound
    // before the snapshot and its event loop watches dead fds.
    const X = this._exports;
    const sockets = X.vm_sockets_ptr
      ? new Uint8Array(this._memory.buffer, X.vm_sockets_ptr(), X.vm_sockets_size()).slice()
      : null;
    // Event-loop statics (epoll interest list, eventfd/timerfd tables + counters)
    // are also zeroed by the restore reset — a warm server needs them so its
    // libuv loop keeps watching its fds. dump() copies them into a scratch buffer.
    const evloop = X.vm_evloop_dump
      ? new Uint8Array(this._memory.buffer, X.vm_evloop_dump(), X.vm_evloop_size()).slice()
      : null;
    // Decoded-block cache — restoring it (vs re-decoding cold) is the dominant
    // warm-restore speedup (host RAM memcpy is only ~250ms; a cold block cache
    // costs ~15s re-decoding a warm server's code).
    const blocks = X.vm_blocks_ptr
      ? new Uint8Array(this._memory.buffer, X.vm_blocks_ptr(), X.vm_blocks_size()).slice()
      : null;

    // The ABI + build that wrote it: the Vm struct follows VM_ABI_VERSION, and
    // the socket/event-loop/block-cache dumps are raw Rust statics of this build.
    const abi = VM_ABI_VERSION;
    const build = nanoWasmVersion(X, this._memory);
    return { abi, build, vmStruct, lowRAM, lowEnd, stackRAM, stackStart, memfs, sockets, evloop, blocks };
  }

  /**
   * Check that `snap` fits this VM before restore writes any of it, and pick
   * the dumps that are safe to write back. Throws on a snapshot from another
   * ABI, or one whose RAM regions or Rust-static dumps don't fit this
   * instance; the decoded-block cache (a pure cache) is dropped instead when
   * it comes from another build.
   */
  _snapshotFit(snap) {
    const X = this._exports;
    const fail = (why) => { throw new Error(`restoreAndRun: ${why}; retake the snapshot with this nano.wasm`); };
    if (snap.abi != null && snap.abi !== VM_ABI_VERSION) fail(`the snapshot is VM ABI ${snap.abi}, this nano.wasm speaks ABI ${VM_ABI_VERSION}`);
    if (!snap.vmStruct || snap.vmStruct.length !== VM_STRUCT_SIZE) fail(`its Vm struct is ${snap.vmStruct?.length} bytes, not ${VM_STRUCT_SIZE}`);
    const snapRam = new DataView(snap.vmStruct.buffer, snap.vmStruct.byteOffset, snap.vmStruct.byteLength).getUint32(VM.ram_size, true);
    const ram = this._ramSize;
    const lowEnd = snap.lowEnd, stackStart = snap.stackStart;
    const intIn = (n, lo, hi) => Number.isSafeInteger(n) && n >= lo && n <= hi;
    if (!intIn(snapRam, 1, ram)) fail(`it needs ${snapRam} bytes of guest RAM, this VM has ${ram}`);
    if (!intIn(lowEnd, 0, snapRam) || !intIn(stackStart, lowEnd, snapRam)) fail("its RAM regions are out of range");
    if (snap.lowRAM.length > lowEnd || stackStart + snap.stackRAM.length > snapRam) fail("its RAM regions are out of range");
    const dump = (bytes, ptr, size, what) => {
      if (!bytes || !bytes.length) return null;
      if (!X[ptr]) fail(`this nano.wasm can't restore the ${what}`);
      if (bytes.length !== X[size]()) fail(`its ${what} is ${bytes.length} bytes, this build's is ${X[size]()}`);
      return bytes;
    };
    const sockets = dump(snap.sockets, "vm_sockets_ptr", "vm_sockets_size", "socket table");
    const evloop = dump(snap.evloop, "vm_evloop_dump", "vm_evloop_size", "event-loop state");
    const sameBuild = snap.build != null && snap.build === nanoWasmVersion(X, this._memory);
    const blocks = sameBuild && snap.blocks?.length && X.vm_blocks_ptr && snap.blocks.length === X.vm_blocks_size() ? snap.blocks : null;
    return { sockets, evloop, blocks };
  }

  /**
   * Restore a snapshot and run injected code.
   * @param {Object} snap - Snapshot from snapshot()
   * @param {string} script - JavaScript source to inject as /dev/__run__
   * @param {Object} [opts]
   * @param {function} [opts.onStdout] - callback for stdout chunks
   * @param {number} [opts.maxSteps] - max instructions (default 2M)
   * @returns {Promise<{exitCode: number, stdout: string}>}
   */
  async restoreAndRun(snap, script, opts = {}) {
    const { onStdout, maxSteps = 2_000_000 } = opts;
    const fit = this._snapshotFit(snap); // throws before anything is written

    this._stdout = "";
    this._onStdout = onStdout || null;
    this._resetProcessState();

    const X = this._exports;
    const v = this._vmPtr;
    const mem = new Uint8Array(this._memory.buffer);
    // 1. Reset block cache + syscall statics
    if (X.vm_snapshot_restore_reset) {
      X.vm_snapshot_restore_reset();
    } else if (X.vm_reset_blocks) {
      X.vm_reset_blocks(); // a wasm without the combined reset
    }

    // 1b. Restore the socket table + event-loop statics AFTER the reset zeroed
    // them, so a warm-restored server keeps its bound sockets AND its libuv loop
    // keeps watching them (epoll interest list / eventfd / timerfd). vm_evloop_dump
    // returns the (stable) scratch address; we overwrite it with the saved bytes
    // and load() copies them back into the statics.
    // Sizes were checked by _snapshotFit; the block cache only from this build.
    if (fit.sockets) mem.set(fit.sockets, X.vm_sockets_ptr());
    if (fit.evloop) {
      mem.set(fit.evloop, X.vm_evloop_dump());
      X.vm_evloop_load();
    }
    if (fit.blocks) {
      mem.set(fit.blocks, X.vm_blocks_ptr());
      X.vm_blocks_remark?.(); // the reset cleared their code-page marks
    }

    // 2. Restore VM struct; its RAM base is this instance's, not the writer's.
    mem.set(snap.vmStruct, v);
    new DataView(this._memory.buffer).setUint32(v + VM.ram_base, this._ramPtr, true);

    // 3. Restore guest RAM (dual-region: low heap/mmap + high stack)
    mem.set(snap.lowRAM, this._ramPtr);

    // 4. Zero gap between low region and stack
    if (snap.stackStart > snap.lowEnd) {
      mem.fill(0, this._ramPtr + snap.lowEnd, this._ramPtr + snap.stackStart);
    }

    // 5. Restore stack region
    if (snap.stackRAM.length > 0) {
      mem.set(snap.stackRAM, this._ramPtr + snap.stackStart);
    }

    // 6. Rebuild MemFS from snapshot (and repoint the Kernel root mount)
    this._memfs = MemFS.deserialize(snap.memfs);
    this._kernel.vfs.replaceRootMem(this._memfs);

    // 6b. Inject extra user files (e.g. from OPFS)
    if (opts.extraFiles) {
      for (const { path, content } of opts.extraFiles) {
        this._memfs.createFile(path, content);
      }
    }

    // 7. Inject user script into MemFS at /dev/__run__
    this._memfs.createFile("/dev/__run__", script);

    // 8. Complete the pending writeFileSync: a0 = 0 (success), status = OK
    const dv = new DataView(this._memory.buffer);
    dv.setBigInt64(v + REG(10), 0n, true);          // a0 = 0
    dv.setInt32(v + VM.status, STATUS_OK, true);      // status = STATUS_OK

    // 9. Resume execution
    return this._runLoop(maxSteps);
  }

  /**
   * Convenience: snapshot Node.js after V8 init using the launcher script pattern.
   * @param {Object} [opts]
   * @param {number} [opts.maxSteps] - max steps for warmup phase (default 50M)
   * @returns {Promise<Object>} snapshot object for use with restoreAndRun()
   */
  /**
   * Generic app snapshot. Loads an ELF, seeds an optional launcher script, runs
   * it with the given argv/env until the guest signals the `/dev/__snapshot__`
   * sentinel, and captures the VM state. App-specifics (which ELF, the launcher,
   * argv, env) are PARAMETERS — driven by the app's recipe — so the core stays
   * runtime-agnostic. The launcher convention: write `/dev/__snapshot__`, then
   * read + execute the per-run payload at `/dev/__run__` (see restoreAndRun).
   *
   * @param {object} opts
   * @param {Uint8Array} [opts.elf] - ELF bytes (or read from elfPath).
   * @param {string}     [opts.elfPath] - VFS path to read the ELF from.
   * @param {string}     [opts.launcher] - launcher source seeded at launcherPath.
   * @param {string}     [opts.launcherPath="/launcher.js"]
   * @param {string[]}   opts.argv - process argv (e.g. ["node","/launcher.js"]).
   * @param {string[]}   [opts.env=[]] - environment (["K=V", ...]).
   * @param {number}     [opts.maxSteps=2e9]
   */
  async snapshotApp(opts = {}) {
    const { elf, elfPath, launcher, launcherPath = "/launcher.js", argv, env = [], maxSteps = 2_000_000_000 } = opts;
    const appElf = elf || (elfPath ? this._readElfFromVfs(elfPath) : null);
    if (!appElf) throw new Error(`snapshotApp: no ELF (${elfPath || "pass elf or elfPath"})`);
    if (!argv || !argv.length) throw new Error("snapshotApp: argv required");

    if (launcher) this._memfs.createFile(launcherPath, launcher);

    this._stdout = "";
    this._onStdout = null;
    this._resetProcessState();

    this._resetVM();
    const X = this._exports;
    const loadRc = this._loadImage(appElf);
    if (loadRc !== 0) throw new Error(`vm_load_elf failed: ${loadRc}`);

    this._setupArgv(argv, env);

    const result = await this._runLoop(maxSteps);
    if (!result.snapshotReady) throw new Error("App did not reach the snapshot sentinel within budget");
    return this.snapshot();
  }

  /**
   * Snapshot a long-running server WHEN IT IS READY, not at a guest sentinel.
   * Starts the ELF, then drives a host-side readiness probe (injectConnection of
   * `readyRequest` on `readyPort`) until it returns HTTP `readyStatus`. The probe
   * also warms the request path, so capturing at that point yields a snapshot that
   * restores to an immediately-serviceable server (routes registered + handler +
   * block cache warm) — the fast-restore recipe. Use this for servers whose
   * readiness can't be reported from a guest launcher (the guest can't loopback to
   * its own listening socket the way the host injectConnection can).
   * @param {object} opts - elf|elfPath, argv, env, maxSteps, readyPort,
   *   readyRequest (raw HTTP), readyStatus=200, readyTimeoutMs=180000.
   * @returns {Promise<object>} snapshot for restoreAndRun().
   */
  async snapshotAppReady(opts = {}) {
    const { elf, elfPath, argv, env = [], maxSteps = 80_000_000_000,
      readyPort, readyRequest, readyStatus = 200, readyTimeoutMs = 180_000 } = opts;
    const appElf = elf || (elfPath ? this._readElfFromVfs(elfPath) : null);
    if (!appElf) throw new Error(`snapshotAppReady: no ELF (${elfPath || "pass elf or elfPath"})`);
    if (!argv || !argv.length) throw new Error("snapshotAppReady: argv required");
    if (!readyPort || !readyRequest) throw new Error("snapshotAppReady: readyPort + readyRequest required");

    this._stdout = "";
    this._onStdout = null;
    this._resetProcessState();
    this._resetVM();
    const X = this._exports;
    if (this._loadImage(appElf) !== 0) throw new Error("vm_load_elf failed");
    this._setupArgv(argv, env);

    // Start the app; the run loop pumps while we probe readiness from the host.
    let done = false;
    void this._runLoop(maxSteps).then(() => { done = true; }).catch(() => { done = true; });
    const t0 = Date.now();
    while (Date.now() - t0 < readyTimeoutMs && !done) {
      await new Promise((r) => setTimeout(r, 200));
      let status = 0;
      try {
        const bytes = await Promise.race([
          this._virtualServer.injectConnection(readyPort, readyRequest),
          new Promise((r) => setTimeout(() => r(null), 1500)),
        ]);
        if (bytes) {
          const txt = typeof bytes === "string" ? bytes : new TextDecoder().decode(Uint8Array.from(Object.values(bytes)));
          status = parseInt((txt.match(/HTTP\/1\.1 (\d+)/) || [])[1] || "0", 10);
        }
      } catch { /* server not up yet */ }
      if (status === readyStatus) {
        // Ready + warm. Let the loop settle to idle, then capture.
        await new Promise((r) => setTimeout(r, 300));
        const snap = this.snapshot();
        this.cancelRun();
        return snap;
      }
    }
    this.cancelRun();
    throw new Error(`snapshotAppReady: not ready on :${readyPort} within ${readyTimeoutMs}ms`);
  }

  /**
   * Node-specific convenience over {@link snapshotApp}. Prefer driving snapshotApp
   * from an app recipe (the node specifics below live in the catalog node recipe);
   * kept for backward compatibility.
   */
  async nodeSnapshot(opts = {}) {
    const nodeElf = this._nodeElf || this._readElfFromVfs("/usr/bin/node");
    return this.snapshotApp({
      elf: nodeElf,
      launcherPath: "/launcher.js",
      launcher: [
        "const fs = require('fs');",
        "fs.writeFileSync('/dev/__snapshot__', 'snap');",
        "const __s = fs.readFileSync('/dev/__run__', 'utf8');",
        "(new Function(__s))();",
      ].join("\n"),
      argv: ["node", "/launcher.js"],
      env: ["UV_THREADPOOL_SIZE=0"],
      maxSteps: opts.maxSteps ?? 2_000_000_000,
    });
  }

  // Getters for runtime.ts compatibility
  get exports() { return this._exports; }
  get memory() { return this._memory; }
  get virtualServer() { return this._virtualServer; }

  // ============================================================
  // Public API — Introspection (terminal footer stats)
  // ============================================================

  /** Total guest instructions retired so far (for an insns/sec readout). */
  instructionCount() {
    const X = this._exports;
    if (!X || !X.debug_block_insns) return 0;
    return Number(X.debug_block_insns(this._vmPtr)) + Number(X.debug_baseline_insns(this._vmPtr));
  }

  /**
   * Whether a guest server is listening this run. Sticky once detected (a server
   * either via EPOLL accept-block or a "listening …" banner); cleared on the next
   * run/reset. Good enough for a footer "port open" hint.
   */
  get serving() {
    return !!this._serverMode;
  }

  /** The listening port (best-effort, from the server banner) while serving, else null. */
  get servingPort() {
    return this._serverMode ? this._servingPort ?? null : null;
  }

  // ============================================================
  // Internal — Execution loop
  // ============================================================

  /**
   * Reset the host-side serialized-fork bookkeeping (fork stack, zombie list,
   * pid counter, pipe buffers). Every entry into the run loop — cold run,
   * snapshot warmup, and warm restore — must start from clean state; a leftover
   * pipe buffer or fork frame from a prior run corrupts the next guest image.
   */
  _resetProcessState() {
    this._forkStack = [];
    this._zombies = [];
    this._nextPid = 1000;
    this._pipes = new Map();
  }

  async _execute(elfBytes, argv, extraEnv, opts = {}) {
    const { onStdout, maxSteps = 2_000_000 } = opts;

    this._stdout = "";
    this._onStdout = onStdout || null;
    this._resetProcessState();

    // Reset VM state for a clean run
    this._resetVM();

    // Stage + load the image (and its PT_INTERP interpreter, if dynamic).
    const X = this._exports;
    const loadRc = this._loadImage(elfBytes);
    if (loadRc !== 0) throw new Error(`vm_load_elf failed: ${loadRc}`);

    // Set up argv/envp on the stack
    this._setupArgv(argv, extraEnv);

    // Re-apply tty mode — _resetVM() above cleared the Vm struct flag.
    if (this._ttyEnabled && X.vm_tty_enable) {
      X.vm_tty_enable(this._vmPtr, 1, this._termCols || 80, this._termRows || 25);
    }

    return this._runLoop(maxSteps);
  }

  /**
   * Core execution loop. Runs the VM until exit, fault, snapshot sentinel, or budget exhaustion.
   * @param {number} maxSteps - Max instructions to execute
   * @returns {Promise<{exitCode: number, stdout: string, snapshotReady?: boolean}>}
   */
  async _runLoop(maxSteps) {
    const X = this._exports;
    const BUDGET = 100_000;
    const maxIter = Math.ceil(maxSteps / BUDGET);
    let yieldCounter = 0;
    let stepCounter = 0;
    let serverMode = false;
    this._snapshotRequested = false;
    this._lastYieldPc = null; // adaptive-yield progress tracker (see _adaptiveYield)
    this._serverMode = false; // set once a guest server is listening (see get serving)
    this._servingPort = null;
    if (this._kernel && this._process) this._kernel.ports.closeAllFor(this._process.pid);
    const myRunId = ++this._runId;

    for (let iter = 0; iter < maxIter; iter++) {
      if (this._runId !== myRunId) {
        return { exitCode: -1, stdout: this._stdout, cancelled: true };
      }
      try {
        X.vm_step(this._vmPtr, BUDGET);
      } catch (e) {
        // A guest load/store/fetch outside its address space (page 0, or past
        // RAM) traps by design (mem::ea_guest): the guest process gets SIGSEGV
        // — default action, it terminates; a forked child's parent resumes.
        if (!isGuestFault(e)) {
          console.error("[nanovm] vm_step threw:", e);
          return { exitCode: -1, stdout: this._stdout };
        }
        const fdv = new DataView(this._memory.buffer);
        fdv.setInt32(this._vmPtr + VM.exit_code, 128 + 11, true); // exit_code
        fdv.setInt32(this._vmPtr + VM.term_sig, 11, true);      // term_sig = SIGSEGV
        fdv.setInt32(this._vmPtr + VM.status, STATUS_FAULT, true);
      }

      stepCounter++;
      const status = vmStatus(X, this._vmPtr);

      if (status === STATUS_FAULT) {
        // A forked child exiting: record its status, restore the parent, and make
        // the parent's clone() return the child pid. Otherwise it's the real exit.
        if (this._forkStack && this._forkStack.length > 0) {
          const frame = this._forkStack.pop();
          this._zombies.push({ pid: frame.childPid, exitCode: X.vm_exit_code(this._vmPtr), signal: this._termSig() });
          // The exiting child's fds die with it: capture them, restore the
          // parent's table, then release whatever only the child still held
          // (a description the parent shares stays open).
          const cdv = new DataView(this._memory.buffer);
          const childFds = [];
          for (let i = 0; i < MAX_FDS; i++) childFds.push(this._fdRead(cdv, i));
          // Release the child's VM-local fds (what the parent holds survives).
          if (frame.held) this._exports.vm_fork_exit(this._vmPtr);
          this._forkRestore(frame.snap);
          for (const fe of childFds) this._releaseHost(fe.fd_type, fe.host_fd);
          // SIGCHLD for the child that just exited (CLD_EXITED / CLD_KILLED), then
          // the signals the child (or a grandchild) sent this parent while it
          // was suspended — each with its sender in siginfo.
          const z = this._zombies[this._zombies.length - 1];
          if (X.vm_raise_signal_info) {
            X.vm_raise_signal_info(this._vmPtr, 17, z.signal ? 2 : 1, z.pid, z.signal || z.exitCode);
            for (const { sig, from } of frame.pendingSignals || []) X.vm_raise_signal_info(this._vmPtr, sig, 0, from, 0);
          } else {
            for (const { sig } of frame.pendingSignals || []) X.vm_raise_signal?.(this._vmPtr, sig);
          }
          const fdv = new DataView(this._memory.buffer);
          this._setA0(fdv, frame.childPid);
          fdv.setInt32(this._vmPtr + VM.status, STATUS_OK, true);
          continue;
        }
        // Real process exit: close its descriptors (frees MemFS open-file
        // descriptions + pipe buffers instead of leaking them across runs).
        this._closeFds(new DataView(this._memory.buffer), false);
        // A fatal signal (SIGILL, SIGTRAP, a default-action kill) reports as a
        // signal termination: exitCode 128+sig, plus `signal` (its number).
        const sig = this._termSig();
        return sig
          ? { exitCode: X.vm_exit_code(this._vmPtr), signal: sig, stdout: this._stdout }
          : { exitCode: X.vm_exit_code(this._vmPtr), stdout: this._stdout };
      }

      if (status === STATUS_FS_PENDING) {
        // Catalog lazy demand-fetch: materialize a registered lazy file before
        // servicing the request that first touches it. No-op when empty.
        if (this._lazyFiles.size !== 0) await this._maybeMaterializeLazy();
        this._processFsRequest();
        // Snapshot sentinel was hit — return control to caller
        if (this._snapshotRequested) {
          return { exitCode: 0, stdout: this._stdout, snapshotReady: true };
        }
        // Network sentinel: the guest wrote a request to /dev/__net__ and then
        // either closed it or read from it. Do the host fetch here (the run loop
        // is async); a read that triggered it is then served with the response.
        if (this._asyncNet) {
          const an = this._asyncNet;
          this._asyncNet = null;
          await this._netFetch();
          if (an.read) this._serveNetRead(an.bufPtr, an.bufLen);
        }
        // execve of a foreign-tier program: run it with bridged stdio, then
        // exit this guest process with its status (see _doExecve).
        if (this._pendingExec) {
          const job = this._pendingExec;
          this._pendingExec = null;
          const dvx = new DataView(this._memory.buffer);
          const code = await this._runBridgedExec(job, [0, 1, 2].map((fd) => this._fdRead(dvx, fd)));
          this._exitGuest(code);
        }
        iter--; // FS operations don't consume execution budget
        if (this._blockedOnStdin) {
          // Idle interactive prompt: sleep until keystrokes arrive (or a short
          // fallback) instead of busy-polling the tty ~50k times/sec.
          await this._parkStdin();
        } else if (this._blockedOnTimer) {
          // A guest sleep / timerfd wait: yield to the host for a tick.
          this._blockedOnTimer = false;
          await new Promise((r) => setTimeout(r, 1));
        } else if (this._blockedOnSocket) {
          // A blocking socket read with nothing buffered yet: wait for an
          // injected connection's next request bytes (or a short fallback).
          this._blockedOnSocket = false;
          await this._parkServer(5);
        } else if (this._blockedOnNet) {
          // Net read arrived before the next response chunk: sleep until the
          // stream pump delivers data / EOF (or a short fallback), mirroring
          // the stdin park above. The pending read is then re-attempted.
          await this._parkNet();
        } else if (++yieldCounter % 200 === 0) {
          await new Promise(r => setTimeout(r, 0));
        }
        continue;
      }

      if (status === STATUS_EPOLL_BLOCKED) {
        serverMode = true;
        this._serverMode = true; // a guest server is listening (footer indicator)
        this._pollConnections();
        // Truly park the run loop until a connection is injected, the guest's
        // epoll_pwait timeout (libuv's next-timer deadline) elapses, or stdin
        // arrives — instead of re-entering the event loop every macrotask. The
        // old _adaptiveYield poll pinned an idle `opencode serve` (and any HTTP
        // server) at 100% CPU: its per-loop libuv work keeps advancing the PC, so
        // the "idle" heuristic never triggered and it used the unthrottled
        // MessageChannel yield. vm_epoll_timeout_ms() is the guest's requested
        // timeout in ms (-1 = infinite); fall back to the idle heartbeat on older
        // wasm without the export.
        const timeoutMs = X.vm_epoll_timeout_ms ? X.vm_epoll_timeout_ms() : -1;
        await this._parkServer(timeoutMs);
        this._pollConnections();
        const dv = new DataView(this._memory.buffer);
        dv.setBigInt64(this._vmPtr + REG(10), BigInt(-ERRNO.EINTR), true); // a0
        dv.setInt32(this._vmPtr + VM.status, STATUS_OK, true);
        iter--;
        continue;
      }

      if (status !== STATUS_OK && status !== STATUS_RUNNING) {
        return { exitCode: -1, stdout: this._stdout };
      }

      if (!serverMode && /listening/i.test(this._stdout)) {
        serverMode = true;
        this._serverMode = true;
        // Best-effort: pull the port from the server's banner ("listening on
        // 8080", "running at http://localhost:3000", ":5173", …).
        const tail = this._stdout.slice(-240);
        const m =
          /(?:listening|running|started)[^\d]{0,14}(\d{2,5})/i.exec(tail) ||
          /:(\d{2,5})\b/.exec(tail);
        if (m) {
          this._servingPort = parseInt(m[1], 10);
          this._registerVmPort(this._servingPort);
        }
      }
      if (serverMode) iter--;

      this._pollConnections();

      if (stepCounter % 5 === 0) {
        await this._adaptiveYield(X);
      }
    }

    return { exitCode: -1, stdout: this._stdout };
  }

  /**
   * Macrotask yield via MessageChannel. Unlike `setTimeout(0)` — which Chrome
   * clamps to ~1s in background/hidden tabs — `postMessage` is NOT throttled, so
   * an actively-running guest (cold-starting Node, serving HTTP) keeps full
   * interpreter speed even when the tab isn't focused. Used by {@link _adaptiveYield}.
   */
  _fastYield() {
    if (!this._yieldChannel) {
      this._yieldQueue = [];
      this._yieldChannel = new MessageChannel();
      this._yieldChannel.port1.onmessage = () => {
        const r = this._yieldQueue.shift();
        if (r) r();
      };
    }
    return new Promise((resolve) => {
      this._yieldQueue.push(resolve);
      this._yieldChannel.port2.postMessage(0);
    });
  }

  /**
   * Yield to the host event loop, fast or slow depending on whether the guest is
   * making progress. While it executes (PC advancing) or a connection is pending,
   * use the unthrottled MessageChannel yield; when idle (e.g. an interactive
   * shell parked on an empty stdin read — same PC, no pending work), fall back to
   * `setTimeout(0)` so a quiet terminal doesn't busy-spin the CPU.
   */
  _adaptiveYield(X) {
    const pc = X.debug_pc ? X.debug_pc(this._vmPtr) : null;
    const active = pc === null || pc !== this._lastYieldPc || this._pendingConnections.length > 0;
    this._lastYieldPc = pc;
    return active ? this._fastYield() : new Promise((r) => setTimeout(r, 0));
  }

  _pollConnections() {
    const X = this._exports;
    if (!X.vm_read_response || this._pendingConnections.length === 0) return;
    if (!this._scratchPtr) return;

    const BUF_SIZE = 16384;
    const scratchPtr = this._scratchPtr;

    const pending = this._pendingConnections;
    let i = pending.length;
    while (i-- > 0) {
      const conn = pending[i];
      // Stream the rest of a large request as the server's buffer drains.
      if (conn.pendingReq) {
        const chunk = conn.pendingReq.subarray(0, CONN_CHUNK);
        new Uint8Array(this._memory.buffer).set(chunk, scratchPtr);
        const w = X.vm_conn_write(this._vmPtr, conn.connId, scratchPtr, chunk.length);
        if (w < 0) conn.pendingReq = null; // the server closed its side
        else if (w > 0) conn.pendingReq = conn.pendingReq.length > w ? conn.pendingReq.subarray(w) : null;
        // Keep the run loop from parking while request bytes are still queued.
        if (conn.pendingReq) this._serverWakePending = true;
      }
      const n = X.vm_read_response(this._vmPtr, conn.connId, scratchPtr, BUF_SIZE);
      if (n > 0) {
        // Copy response bytes from WASM memory
        const bytes = new Uint8Array(this._memory.buffer, scratchPtr, n);
        conn.responseChunks.push(new Uint8Array(bytes));
        conn.received = (conn.received || 0) + n;
        conn.stalePollCount = 0;
        // Once headers arrive, learn the expected length so we read the whole
        // body (a large static asset streams in many 16 KB chunks).
        if (conn.expectedTotal === undefined) conn.expectedTotal = this._expectedResponseLength(conn);
        if (conn.expectedTotal != null && conn.received >= conn.expectedTotal) {
          this._resolveConnection(X, conn, pending, i);
        }
      } else if (n === -1) {
        // Connection closed — response is complete
        this._resolveConnection(X, conn, pending, i);
      } else if (conn.responseChunks.length > 0) {
        // n === 0 (no bytes ready this poll). If a Content-Length told us the
        // body isn't finished, keep waiting — the server is mid-stream. Only
        // force-close when the length is unknown (Connection: close streaming),
        // after enough stale polls, to break the close-deadlock.
        if (conn.expectedTotal === undefined) conn.expectedTotal = this._expectedResponseLength(conn);
        conn.stalePollCount = (conn.stalePollCount || 0) + 1;
        const limit = conn.expectedTotal === null ? 200 : 20000; // unknown-len vs hung-server backstop
        if (conn.stalePollCount >= limit) {
          this._resolveConnection(X, conn, pending, i);
        }
      }
    }
  }

  /**
   * Inspect a connection's accumulated bytes and return the expected total
   * response size (header + body) once the headers are complete:
   *   - a number   → Content-Length known; read until `received` reaches it
   *   - `null`     → chunked or no Content-Length → rely on connection close
   *   - `undefined`→ headers not fully received yet → keep reading
   */
  _expectedResponseLength(conn) {
    let total = 0;
    for (const c of conn.responseChunks) total += c.length;
    const buf = new Uint8Array(total);
    let off = 0;
    for (const c of conn.responseChunks) { buf.set(c, off); off += c.length; }
    let sep = -1;
    for (let j = 0; j + 3 < buf.length; j++) {
      if (buf[j] === 13 && buf[j + 1] === 10 && buf[j + 2] === 13 && buf[j + 3] === 10) { sep = j; break; }
    }
    if (sep === -1) return undefined; // headers not complete
    const header = new TextDecoder().decode(buf.subarray(0, sep));
    if (/transfer-encoding:\s*chunked/i.test(header)) return null;
    const m = /content-length:\s*(\d+)/i.exec(header);
    return m ? sep + 4 + parseInt(m[1], 10) : null;
  }

  _resolveConnection(X, conn, pending, i) {
    X.vm_close_connection(this._vmPtr, conn.connId);
    const total = conn.responseChunks.reduce((s, c) => s + c.length, 0);
    const result = new Uint8Array(total);
    let off = 0;
    for (const chunk of conn.responseChunks) {
      result.set(chunk, off);
      off += chunk.length;
    }
    conn.resolve(result);
    pending.splice(i, 1);
  }

  _resetVM() {
    const dv = new DataView(this._memory.buffer);
    const v = this._vmPtr;
    const X = this._exports;

    // Reset the guest block cache AND the Rust static globals (sockets, epoll,
    // eventfd, timerfd, signals, tty, pipe ids) before each program load.
    // Resetting blocks is mandatory for correctness: translated blocks are keyed
    // by guest address, so the next program (e.g. node after busybox `sh`) would
    // otherwise execute stale blocks at the same addresses and fault.
    // vm_snapshot_restore_reset resets both.
    if (X.vm_snapshot_restore_reset) X.vm_snapshot_restore_reset();
    else if (X.vm_reset_blocks) X.vm_reset_blocks();

    // Zero entire VM struct
    new Uint8Array(this._memory.buffer, v, VM_STRUCT_SIZE).fill(0);

    // brk_start = u64::MAX sentinel
    dv.setBigUint64(v + VM.brk_start, 0xFFFFFFFFFFFFFFFFn, true);

    // stack_limit = RAM size
    dv.setBigUint64(v + VM.stack_limit, BigInt(this._ramSize), true);

    // fd_table[0] = stdin
    dv.setInt32(v + FD_TABLE_OFF + 0 * FD_ENTRY_SIZE, FD_TYPE_STDIN, true);
    dv.setInt32(v + FD_TABLE_OFF + 0 * FD_ENTRY_SIZE + 4, 0, true);
    // fd_table[1] = stdout
    dv.setInt32(v + FD_TABLE_OFF + 1 * FD_ENTRY_SIZE, FD_TYPE_STDOUT, true);
    dv.setInt32(v + FD_TABLE_OFF + 1 * FD_ENTRY_SIZE + 4, 1, true);
    // fd_table[2] = stderr
    dv.setInt32(v + FD_TABLE_OFF + 2 * FD_ENTRY_SIZE, FD_TYPE_STDERR, true);
    dv.setInt32(v + FD_TABLE_OFF + 2 * FD_ENTRY_SIZE + 4, 2, true);

    // fd_count = 3
    dv.setInt32(v + VM.fd_count, 3, true);

    // fd_configs (stdin/stdout/stderr)
    dv.setInt32(v + VM.fd_configs, FD_TYPE_STDIN, true);
    dv.setInt32(v + VM.fd_configs + FD_ENTRY.size, FD_TYPE_STDOUT, true);
    dv.setInt32(v + VM.fd_configs + 2 * FD_ENTRY.size, FD_TYPE_STDERR, true);

    // cwd = "/"
    new Uint8Array(this._memory.buffer)[v + VM.cwd] = 0x2F;

    // tid = 1
    dv.setInt32(v + VM.tid, 1, true);
    // thread_count = 1
    dv.setInt32(v + VM.thread_count, 1, true);
    // thread_tids[0] = 1
    dv.setInt32(v + VM.thread_tids, 1, true);
    // run_status = STATUS_RUNNING
    dv.setInt32(v + VM.run_status, STATUS_RUNNING, true);

    // ram_base, ram_size, heap_ptr
    dv.setUint32(v + VM.ram_base, this._ramPtr, true);
    dv.setUint32(v + VM.ram_size, this._ramSize, true);
    dv.setUint32(v + VM.heap_ptr, this._ramPtr, true);
  }

  _setupArgv(argv, envVars = []) {
    const mem = new Uint8Array(this._memory.buffer);
    const dv = new DataView(this._memory.buffer);
    const enc = new TextEncoder();
    const v = this._vmPtr;
    const ramPtr = this._ramPtr;

    // Default env vars
    const env = [
      "HOME=/root",
      "PATH=/usr/local/bin:/usr/bin:/bin",
      "TERM=xterm",
      ...envVars,
    ];

    // Write arg strings at top of stack string area
    let strGuest = this._ramSize - 4096 - 64;
    const argAddrs = [];
    for (const arg of argv) {
      const bytes = enc.encode(arg + "\0");
      argAddrs.push(strGuest);
      mem.set(bytes, ramPtr + strGuest);
      strGuest += bytes.length;
    }

    // Write env strings
    const envAddrs = [];
    for (const e of env) {
      const bytes = enc.encode(e + "\0");
      envAddrs.push(strGuest);
      mem.set(bytes, ramPtr + strGuest);
      strGuest += bytes.length;
    }

    // Read current sp from x[2] (register 2 at vmPtr + REG(2))
    const sp = Number(dv.getBigUint64(v + REG(2), true));

    // Read auxv from existing stack (layout: [argc=1][argv0][NULL][NULL][auxv...])
    const auxvStart = sp + 32;
    const auxvPairs = [];
    let auxOff = auxvStart;
    for (let i = 0; i < 16; i++) {
      const atype = Number(dv.getBigUint64(ramPtr + auxOff, true));
      const aval = dv.getBigUint64(ramPtr + auxOff + 8, true);
      auxvPairs.push([atype, aval]);
      auxOff += 16;
      if (atype === 0) break;
    }

    // Rebuild stack at a lower address
    const argc = argv.length;
    const envc = envAddrs.length;
    const stackDataSize = 8 + (argc + 1) * 8 + (envc + 1) * 8 + auxvPairs.length * 16;
    const newSp = ((sp - 512 - stackDataSize) & ~0xF) >>> 0;

    let pos = newSp;
    dv.setBigUint64(ramPtr + pos, BigInt(argc), true); pos += 8;
    for (const addr of argAddrs) {
      dv.setBigUint64(ramPtr + pos, BigInt(addr), true); pos += 8;
    }
    dv.setBigUint64(ramPtr + pos, 0n, true); pos += 8; // argv NULL
    for (const addr of envAddrs) {
      dv.setBigUint64(ramPtr + pos, BigInt(addr), true); pos += 8;
    }
    dv.setBigUint64(ramPtr + pos, 0n, true); pos += 8; // envp NULL
    for (const [atype, aval] of auxvPairs) {
      dv.setBigUint64(ramPtr + pos, BigInt(atype), true); pos += 8;
      dv.setBigUint64(ramPtr + pos, aval, true); pos += 8;
    }

    // Update x[2] = new sp
    dv.setBigUint64(v + REG(2), BigInt(newSp), true);
  }

  // ============================================================
  // Internal — FS request handling
  // ============================================================

  _readCwd() {
    const cwdBytes = new Uint8Array(this._memory.buffer, this._vmPtr + VM.cwd, 256);
    let end = 0;
    while (end < 256 && cwdBytes[end] !== 0) end++;
    return new TextDecoder().decode(cwdBytes.slice(0, end)) || "/";
  }

  /**
   * Absolute form of a guest path for an *at() syscall: relative paths resolve
   * against the directory open on `dirfd` (or the cwd for AT_FDCWD). "." and
   * empty components are dropped; ".." is left for MemFS.resolve, which applies
   * it physically (through symlinked directories, like the kernel). Returns the
   * path string, or a negative errno (EBADF / ENOTDIR for a bad dirfd).
   */
  _resolvePath(path, dirfd = AT_FDCWD) {
    if (!path) return this._readCwd();
    let base = "";
    if (!path.startsWith("/")) {
      if (dirfd === AT_FDCWD) {
        base = this._readCwd();
      } else {
        if (dirfd < 0 || dirfd >= MAX_FDS) return -ERRNO.EBADF;
        const fe = this._fdRead(new DataView(this._memory.buffer), dirfd);
        if (fe.fd_type === FD_TYPE_NONE) return -ERRNO.EBADF;
        if (fe.fd_type !== FD_TYPE_DIR) return -ERRNO.ENOTDIR;
        const desc = this._memfs.openFiles.get(fe.host_fd);
        if (!desc) return -ERRNO.EBADF;
        base = this._memfs._pathOf(desc.node);
      }
    }
    // ".." is left for MemFS (resolved physically, like Linux); a trailing
    // slash is kept — it means "must be a directory".
    const joined = "/" + (base + "/" + path).split("/").filter((seg) => seg && seg !== ".").join("/");
    return joined.length > 1 && path.length > 1 && path.endsWith("/") ? joined + "/" : joined;
  }

  // FD table helpers

  _fdRead(dv, gfd) {
    const o = this._vmPtr + FD_TABLE_OFF + gfd * FD_ENTRY_SIZE;
    return {
      fd_type:  dv.getInt32(o, true),
      host_fd:  dv.getInt32(o + 4, true),
      offset:   Number(dv.getBigInt64(o + 8, true)),
      flags:    dv.getInt32(o + 16, true),
      fd_flags: dv.getInt32(o + 20, true),
    };
  }

  _fdWrite(dv, gfd, fd_type, host_fd, offset, flags) {
    const o = this._vmPtr + FD_TABLE_OFF + gfd * FD_ENTRY_SIZE;
    dv.setInt32(o, fd_type, true);
    dv.setInt32(o + 4, host_fd, true);
    dv.setBigInt64(o + 8, BigInt(offset), true);
    dv.setInt32(o + 16, flags, true);
    dv.setInt32(o + 20, (flags & O_CLOEXEC) ? FD_CLOEXEC : 0, true);
  }

  _fdClear(dv, gfd) {
    this._fdWrite(dv, gfd, 0, -1, 0, 0);
  }

  _fdAlloc(dv) {
    for (let i = 3; i < MAX_FDS; i++) {
      const o = this._vmPtr + FD_TABLE_OFF + i * FD_ENTRY_SIZE;
      if (dv.getInt32(o, true) === FD_TYPE_NONE) return i;
    }
    return -ERRNO.EMFILE;
  }

  /** The shared open-file description behind a FILE/DIR guest fd, or null. */
  _desc(fe) {
    return (fe.fd_type === FD_TYPE_FILE || fe.fd_type === FD_TYPE_DIR) && fe.host_fd >= 0
      ? this._memfs.openFiles.get(fe.host_fd) || null
      : null;
  }

  /** /dev/urandom or /dev/random: reads return CSPRNG bytes, writes are discarded. */
  _isDevRandom(node) {
    return !!node && (node.name === "urandom" || node.name === "random") && !!node.parent &&
      node.parent.name === "dev" && node.parent.parent === this._memfs.root;
  }

  /** The seeded /dev/null node (a MemFS file): reads are EOF, writes are discarded. */
  _isDevNull(node) {
    return !!node && node.name === "null" && !!node.parent && node.parent.name === "dev" &&
      node.parent.parent === this._memfs.root;
  }

  _setA0(dv, value) {
    dv.setBigInt64(this._vmPtr + REG(10), BigInt(value), true);
  }

  /** Read a NUL-terminated C string from guest address `gptr`. */
  /**
   * Read a NUL-terminated guest string, never past guest RAM. Returns null
   * when it runs off RAM or exceeds `max` bytes without a NUL (Linux's
   * MAX_ARG_STRLEN for argv/envp strings).
   */
  _readGuestCStr(gptr, max = 131072) {
    if (!gptr) return "";
    const g = Number(gptr);
    if (!Number.isSafeInteger(g) || g < 0 || g >= this._ramSize) return null;
    const lim = Math.min(max, this._ramSize - g);
    const view = new Uint8Array(this._memory.buffer, this._ramPtr + g, lim);
    const e = view.indexOf(0);
    if (e < 0) return null;
    // `.slice()` (not `.subarray()`) — copies into a non-shared ArrayBuffer.
    // The browser's TextDecoder rejects views backed by the SharedArrayBuffer
    // that `_memory.buffer` is (WASM memory is shared:true). Node's is lenient,
    // so this only bites in the browser (e.g. reading execve argv).
    return new TextDecoder().decode(view.slice(0, e));
  }

  /**
   * Read a NULL-terminated array of guest string pointers (argv/envp).
   * Returns -14 (EFAULT) for a pointer or string outside guest RAM, and -7
   * (E2BIG) past Linux's limits (ARG_MAX-ish 2 MiB total, 128 KiB per string).
   */
  _readGuestStrArray(gptr) {
    const out = [];
    if (!gptr) return out;
    const dv = new DataView(this._memory.buffer);
    let total = 0;
    for (let i = 0; ; i++) {
      const at = Number(gptr) + i * 8;
      if (at + 8 > this._ramSize) return -ERRNO.EFAULT;
      const strPtr = Number(dv.getBigUint64(this._ramPtr + at, true));
      if (strPtr === 0) break;
      const str = this._readGuestCStr(strPtr);
      if (str === null) return this._readGuestCStr(strPtr, Infinity) === null ? -ERRNO.EFAULT : -ERRNO.E2BIG;
      total += str.length + 1 + 8;
      if (total > 2 * 1024 * 1024) return -ERRNO.E2BIG;
      out.push(str);
    }
    return out;
  }

  // ---- execve bridge: guest process → foreign-tier delegate (wasm-app, …) ----

  /** The signal that ended the guest (0 = a normal exit); older wasm lacks the export. */
  _termSig() {
    return this._exports.vm_term_sig ? this._exports.vm_term_sig(this._vmPtr) | 0 : 0;
  }

  /** End the current guest process with `code` (as exit_group would). */
  _exitGuest(code) {
    const dv = new DataView(this._memory.buffer);
    dv.setInt32(this._vmPtr + VM.exit_code, code | 0, true); // exit_code
    dv.setInt32(this._vmPtr + VM.term_sig, 0, true); // term_sig: a normal exit
    dv.setInt32(this._vmPtr + VM.status, STATUS_FAULT, true); // → the run loop's exit path
  }

  /** Hard-kill the foreign-tier child a bridged exec is waiting on (Ctrl-C / cancel). */
  _killBridged() {
    const pid = this._bridgedPid;
    if (!pid || !this._kernel) return;
    this._bridgedKilled = true;
    try { this._kernel.signals.kill(pid, "SIGKILL"); } catch { /* already exited */ }
  }

  /**
   * Run `job.delegate` as the exec'd image of a guest process: spawn it async
   * (Kernel pipes), feed its stdin from guest fd 0, stream its stdout/stderr
   * into guest fds 1/2 while the VM stays parked, and resolve its exit status.
   * `fds` are the guest's fd-table entries for 0/1/2.
   * @returns {Promise<number>} exit status (128+n for a signal)
   */
  async _runBridgedExec(job, fds) {
    const k = this._kernel;
    const enc = new TextEncoder();
    const decoders = [null, new TextDecoder(), new TextDecoder()];
    const emit = (fd, bytes) => this._bridgeWrite(fds[fd], fd, bytes, decoders[fd]);
    let spawned;
    try {
      spawned = await job.delegate({
        parent: this._process,
        argv: job.argv,
        env: job.env,
        cwd: job.cwd,
        caps: this._process ? this._process.caps : undefined,
        wait: false,
        fromExecve: true,
        ...(this.execTimeoutMs ? { timeoutMs: this.execTimeoutMs } : {}),
      });
    } catch (e) {
      emit(2, enc.encode(`${job.argv[0]}: ${e && e.message ? e.message : e}\n`));
      return 126;
    }
    // A delegate that only implements the synchronous (wait) form answered
    // with a finished result instead of pipes.
    if (!spawned || typeof spawned.pid !== "number") {
      if (spawned && typeof spawned.exitCode === "number") {
        for (const [fd, out] of [[1, spawned.stdoutBytes ?? spawned.stdout], [2, spawned.stderrBytes ?? spawned.stderr]]) {
          if (out && out.length) emit(fd, typeof out === "string" ? enc.encode(out) : out);
        }
        return spawned.exitCode;
      }
      return 126;
    }

    const pin = k.pipes.get(spawned.stdin);
    const pout = k.pipes.get(spawned.stdout);
    const perr = k.pipes.get(spawned.stderr);
    this._bridgedPid = spawned.pid;
    this._bridgedKilled = false;
    try {
      if (pin) this._feedBridgedStdin(fds[0], pin);
      const exited = k.proc.waitpid(spawned.pid).catch(() => null);
      let finished = false;
      const pump = async (pipe, fd) => {
        if (!pipe) return;
        while (!finished) {
          const r = pipe.read(1 << 16);
          if (r === "eof") return;
          if (r) emit(fd, r);
          else await Promise.race([pipe.waitReadable(), exited]);
        }
        // The child is gone: flush whatever it wrote before exiting.
        for (;;) { const r = pipe.read(1 << 16); if (!r || r === "eof") return; emit(fd, r); }
      };
      const pumps = Promise.all([pump(pout, 1), pump(perr, 2)]);
      const info = await exited;
      finished = true;
      await pumps;
      for (const fd of [1, 2]) { const tail = decoders[fd].decode(); if (tail) this._consoleText(tail); }
      if (this._bridgedKilled) return 130;
      if (!info) return 1;
      if (typeof info.exitCode === "number") return info.exitCode;
      return info.signal === "SIGKILL" ? 137 : 143;
    } finally {
      this._bridgedPid = 0;
      if (this._bridgedStdin) { try { this._bridgedStdin.closeWrite(); } catch {} this._bridgedStdin = null; }
    }
  }

  /** Feed a bridged child's stdin pipe from the guest's fd 0, then EOF it. */
  _feedBridgedStdin(fe, pin) {
    const write = (b) => { if (b && b.length) pin.write(b); };
    if (fe.fd_type === FD_TYPE_PIPE) {
      // Serialized fork: the pipe's writer already ran to completion, so its
      // whole output is buffered — hand it over (consuming it, like a read).
      const p = this._pipes && this._pipes.get(fe.host_fd);
      if (p) {
        for (let i = p.head; i < p.chunks.length; i++) {
          const ch = p.chunks[i];
          if (ch) write(i === p.head ? ch.subarray(p.headOff) : ch);
        }
        p.chunks = []; p.head = 0; p.headOff = 0; p.avail = 0;
      }
    } else if (fe.fd_type === FD_TYPE_FILE) {
      // `< file`: the rest of the file from the shared description's offset.
      const desc = this._desc(fe);
      if (desc && !this._isDevNull(desc.node)) {
        const size = this._memfs.lseekSize(fe.host_fd);
        if (size > desc.offset) {
          const buf = new Uint8Array(size - desc.offset);
          const n = this._memfs.readInto(fe.host_fd, buf, 0, buf.length, desc.offset);
          if (n > 0) { write(buf.subarray(0, n)); desc.offset += n; }
        }
      }
    } else if (fe.fd_type === FD_TYPE_STDIN) {
      // The host's stdin: queued (legacy) input first; an interactive session
      // then keeps forwarding keystrokes (writeStdin) until closeStdin / exit.
      while (this._stdinQueue.length) {
        const ch = this._stdinQueue.shift();
        write(this._stdinHead ? ch.subarray(this._stdinHead) : ch);
        this._stdinHead = 0;
      }
      if (this._stdinInteractive && !this._stdinEof) { this._bridgedStdin = pin; return; }
    }
    pin.closeWrite();
  }

  /** Deliver bridged child output to guest fd `fd` (entry `fe`). */
  _bridgeWrite(fe, fd, bytes, decoder) {
    if (!fe || !bytes || !bytes.length) return;
    if (fe.fd_type === FD_TYPE_STDOUT || fe.fd_type === FD_TYPE_STDERR) {
      this._consoleBytes(fe.fd_type === FD_TYPE_STDERR ? 2 : 1, bytes, decoder);
    } else if (fe.fd_type === FD_TYPE_PIPE) {
      if (!this._pipes) this._pipes = new Map();
      const p = this._pipeGet(fe.host_fd);
      p.chunks.push(bytes.slice());
      p.avail += bytes.length;
    } else if (fe.fd_type === FD_TYPE_FILE) {
      const desc = this._desc(fe);
      if (!desc || this._isDevNull(desc.node)) return;
      let off = desc.offset;
      if (desc.flags & O_APPEND) { const sz = this._memfs.lseekSize(fe.host_fd); if (sz >= 0) off = sz; }
      const n = this._memfs.writeFrom(fe.host_fd, bytes, off);
      if (n > 0) desc.offset = off + n;
    }
    // Closed / other fd kinds: the output is discarded (as with a real EBADF write).
  }

  /** Console output from the host side — mirrors the console_write import. */
  _consoleBytes(fd, bytes, decoder) {
    // A tty's OPOST|ONLCR: the guest kernel would turn "\n" into "\r\n".
    if (this._ttyEnabled) {
      let extra = 0;
      for (let i = 0; i < bytes.length; i++) if (bytes[i] === 10 && (i === 0 || bytes[i - 1] !== 13)) extra++;
      if (extra) {
        const out = new Uint8Array(bytes.length + extra);
        for (let i = 0, j = 0; i < bytes.length; i++) {
          if (bytes[i] === 10 && (i === 0 || bytes[i - 1] !== 13)) out[j++] = 13;
          out[j++] = bytes[i];
        }
        bytes = out;
      }
    }
    const X = this._exports;
    if (this._termEnabled && X && X.term_feed && X.malloc) {
      if (!this._termScratch || this._termScratchCap < bytes.length) {
        this._termScratchCap = Math.max(bytes.length, 256);
        this._termScratch = X.malloc(this._termScratchCap);
      }
      new Uint8Array(this._memory.buffer).set(bytes, this._termScratch);
      X.term_feed(this._termScratch, bytes.length);
    }
    if (this._onStdoutBytes) this._onStdoutBytes(fd, bytes);
    this._consoleText(decoder ? decoder.decode(bytes, { stream: true }) : new TextDecoder().decode(bytes));
  }

  _consoleText(text) {
    if (!text) return;
    this._stdout += text;
    if (this._onStdout) this._onStdout(text);
  }

  /**
   * execve: replace the current process image, preserving inherited fds and cwd.
   * Two cases are supported: the target resolves to /bin/busybox (an applet
   * symlink or busybox itself) → run the bundled busybox image, dispatched by
   * argv[0]; OR it's any other executable ELF in the VFS (e.g. a catalog-installed
   * /usr/bin/<tool>) → load THAT image. argv/envp are read from the OLD image
   * before the reset overwrites RAM. Resumes at the new ELF entry; on failure
   * writes a negative errno to a0 (execve "returns" only on error).
   */
  _doExecve(dv, execPath, argvPtr, envpPtr) {
    const X = this._exports;
    const fail = (errno) => { this._setA0(dv, errno); dv.setInt32(this._vmPtr + VM.status, STATUS_OK, true); };
    const argv = this._readGuestStrArray(argvPtr);
    const envp = this._readGuestStrArray(envpPtr);
    if (typeof argv === "number") return fail(argv);
    if (typeof envp === "number") return fail(envp);
    // Hand the exec to another tier's delegate: the request stays FS_PENDING
    // and the run loop completes it (see the routing seam below).
    const execForeign = (delegate, av) => {
      this._pendingExec = {
        delegate,
        argv: av,
        env: Object.fromEntries(envp.map((e) => {
          const i = e.indexOf("=");
          return i > 0 ? [e.slice(0, i), e.slice(i + 1)] : [e, ""];
        })),
        cwd: this._readCwd(),
      };
    };

    // Kernel routing seam (spec §14.2): consult the spawn routing table
    // BEFORE the VM-side resolution. A program pinned to a non-vm tier with a
    // registered delegate (e.g. a wasm-app such as photon/rg) is exec'd THERE:
    // the request stays FS_PENDING, and _runLoop awaits _runBridgedExec(),
    // which spawns the delegate with this process's argv/env/cwd, bridges its
    // stdin/stdout/stderr to this process's fds 0/1/2 (tty, pipe, or file —
    // so `| wc -l`, `> out` and `2>&1` work), and then exits this process with
    // the delegate's exit status — exactly what the image replacement would
    // have done. Unrouted programs fall through to the emulator below.
    {
      const av = argv.length ? argv : [execPath];
      const delegate = this._routeForeign(av);
      if (delegate) return execForeign(delegate, av);
    }

    // Resolve the target in the guest VFS (following symlinks).
    let target = this._memfs.resolve(execPath, true);
    if (!target || !target.isFile) return fail(-ERRNO.ENOENT);
    if (!(target.mode & 0o111)) return fail(-ERRNO.EACCES); // present but not executable

    // `#!` scripts (Linux binfmt_script): the first line (≤ 255 bytes) names
    // the interpreter and at most one argument; the interpreter runs with
    // [interp, arg?, script, argv[1..]]. Interpreters may be scripts too, up
    // to 4 levels (then ELOOP).
    for (let depth = 0; target.data && target.data[0] === 0x23 && target.data[1] === 0x21; depth++) {
      if (depth >= 4) return fail(-ERRNO.ELOOP);
      const head = target.data.subarray(2, Math.min(target.data.length, 256));
      let nl = head.indexOf(0x0a);
      if (nl < 0) nl = head.length;
      const line = new TextDecoder().decode(head.subarray(0, nl)).replace(/^[ \t]+|[ \t\r]+$/g, "");
      const sp = line.search(/[ \t]/);
      const interp = sp < 0 ? line : line.slice(0, sp);
      const optArg = sp < 0 ? "" : line.slice(sp).replace(/^[ \t]+/, "");
      if (!interp) return fail(-ERRNO.ENOEXEC); // "#!" with no interpreter
      const scriptArg = execPath;
      const interpPath = this._resolvePath(interp, AT_FDCWD);
      if (typeof interpPath === "number") return fail(interpPath);
      const it = this._memfs.resolve(interpPath, true);
      if (!it || !it.isFile) return fail(-ERRNO.ENOENT);
      if (!(it.mode & 0o111)) return fail(-ERRNO.EACCES);
      argv.splice(0, argv.length ? 1 : 0, interp, ...(optArg ? [optArg] : []), scriptArg);
      execPath = interpPath;
      target = it;
      // The interpreter may be pinned to another tier (e.g. a wasm-app).
      const routed = this._routeForeign(argv);
      if (routed) return execForeign(routed, argv);
    }

    // Applet symlinks (and busybox itself) run the bundled busybox image, which
    // dispatches on argv[0]. Anything else runs its own ELF bytes from the VFS.
    const busyboxNode = this._memfs.resolve("/bin/busybox", true);
    const elfBytes = (busyboxNode && target === busyboxNode && this._busyboxElf)
      ? this._busyboxElf
      : (target.data && target.data.length ? target.data : null);
    // Everything elf.rs would reject is rejected HERE, while the old image is
    // still intact and execve can return an error to it (point of no return
    // is _resetVM below).
    const bad = elfBytes ? checkElf(elfBytes, this._ramSize) : -ERRNO.ENOEXEC;
    if (bad) return fail(bad);
    // A dynamic executable's interpreter must exist and be loadable too.
    const interp = this._interpFor(elfBytes);
    if (typeof interp === "number") return fail(interp);

    // Preserve inherited fds + cwd + tty/termios across the image replacement.
    // Like a real execve, the controlling tty's state (isatty + winsize + the
    // termios flags, incl. OPOST/ONLCR) belongs to the terminal, not the process
    // image, so it must survive the reset — otherwise the new program writes with
    // no output post-processing and every '\n' line-feeds without a carriage
    // return (the classic "staircase"). Block [3632, 3680) = tty_enabled, ws_row,
    // ws_col, c_iflag/oflag/cflag/lflag, c_cc[19], c_line (see src/types.rs).
    const v = this._vmPtr;
    const fdTable = new Uint8Array(this._memory.buffer, v + FD_TABLE_OFF, 64 * 24).slice();
    const cwd = new Uint8Array(this._memory.buffer, v + VM.cwd, 256).slice();
    const ttyState = new Uint8Array(this._memory.buffer, v + VM.tty_enabled, 48).slice();
    const pids = new DataView(this._memory.buffer, v + VM_PID_OFF, 8);
    const pid = pids.getInt32(0, true), ppid = pids.getInt32(4, true);

    this._resetVM();
    // The process (pid, parent) survives its image being replaced.
    if (pid > 0 && X.vm_set_pid) X.vm_set_pid(v, pid, ppid);

    new Uint8Array(this._memory.buffer).set(fdTable, v + FD_TABLE_OFF);
    new Uint8Array(this._memory.buffer).set(cwd, v + VM.cwd);
    new Uint8Array(this._memory.buffer).set(ttyState, v + VM.tty_enabled);
    // Close-on-exec: fds marked FD_CLOEXEC (O_CLOEXEC opens, F_DUPFD_CLOEXEC,
    // F_SETFD, pipe2/dup3 with O_CLOEXEC) don't survive into the new image.
    this._closeFds(new DataView(this._memory.buffer), true);

    // Load the new image and set up argv/envp.
    const loadRc = this._loadImage(elfBytes, interp);
    const dv2 = new DataView(this._memory.buffer);
    if (loadRc !== 0) {
      // Past the point of no return there is no image to return to: like
      // Linux, the process dies (SIGSEGV), it doesn't resume garbage.
      dv2.setInt32(v + VM.exit_code, 128 + 11, true);  // exit_code
      dv2.setInt32(v + VM.term_sig, 11, true);       // term_sig = SIGSEGV
      dv2.setInt32(v + VM.status, STATUS_FAULT, true);
      return;
    }
    this._setupArgv(argv.length ? argv : [execPath], envp);

    // Resume at the new entry; vm_load_elf set pc/sp, _setupArgv set the argv stack.
    dv2.setInt32(v + VM.status, STATUS_OK, true);
  }

  // ---- Network bridge (Tier 1): host-brokered fetch via /dev/__net__ ----

  /**
   * Configure the network bridge. `corsProxyUrl` (Tier 1.5) is a CORS-proxy
   * Worker the bridge retries through when a direct fetch is CORS-blocked;
   * `disabled` turns the /dev/__net__ device off (open returns EACCES).
   */
  // Register a sniffed guest listener in the Kernel port table (spec §11.4)
  // so the ServeBridge can resolve the owning injector uniformly. Best-effort:
  // a stale sniff must never break the serve path.
  _registerVmPort(port) {
    if (!this._kernel || !port) return;
    try {
      if (!this._kernel.ports.lookup(port)) {
        this._kernel.ports.listen(this._process ? this._process.pid : 1, port, {
          kind: "vm",
          inject: (rawHTTP) => this.virtualServer.injectConnection(port, rawHTTP),
        });
      }
    } catch { /* EADDRINUSE from a stale sniff — injection still works */ }
  }

  setNetwork({ corsProxyUrl = null, disabled = false } = {}) {
    this._netDisabled = !!disabled;
    this._netBridge.configure({ corsProxyUrl, disabled });
  }

  // The outbound bridge lives in the Kernel (kernel/net/fetch-bridge.mjs) so
  // the VM path and nodert's net.fetch_* share one implementation. A bare
  // NanoVM (unit tests construct without _init) gets a private instance.
  get _netBridge() {
    if (this._kernel) return this._kernel.fetchBridge;
    if (!this.__localNetBridge) this.__localNetBridge = new FetchBridge();
    return this.__localNetBridge;
  }

  /**
   * Register an in-page LLM bridge. Requests to the internal origin
   * `nanoinfer.internal` (any scheme/port) bypass fetch() and are handed to
   * `handler({ method, url, headers, body })`, which returns (a Promise of)
   * either a WHATWG `Response` or a plain
   * `{ status, statusText, headers, body: Uint8Array|string|ReadableStream }`.
   * A ReadableStream body flows through the same streaming path as network
   * responses, so an in-page OpenAI facade can serve SSE token-by-token.
   * Pass `null` to unregister.
   */
  setLlmBridge(handler) {
    this._netBridge.setLlmBridge(handler);
  }

  // Concatenate the accumulated request bytes, do the host fetch, and expose
  // the HTTP-like response as an incremental chunk stream for the guest's
  // reads. Resolves as soon as the response HEAD is available (the body may
  // still be arriving via the background pump).
  async _netFetch() {
    const parts = this._netReq || []; this._netReq = [];
    let total = 0; for (const p of parts) total += p.length;
    const reqBytes = new Uint8Array(total); let o = 0;
    for (const p of parts) { reqBytes.set(p, o); o += p.length; }
    this._netStream = await this._doNetFetch(reqBytes);
  }

  async _doNetFetch(reqBytes) {
    return this._netBridge.openFromRawRequest(reqBytes);
  }

  // Turn a fetch()-style Response into a net stream. Small responses with a
  // known Content-Length keep the legacy fully-buffered framing (byte-identical
  // to the pre-streaming bridge); everything else streams and ends with EOF.
  async _respToNetStream(resp) {
    return this._netBridge.respToStream(resp);
  }

  // Normalize a setLlmBridge() handler result into a net stream.
  async _llmResultToStream(r) {
    return this._netBridge.llmResultToStream(r);
  }

  // A net stream whose full framed response is already in memory (legacy path).
  _bufferedNetStream(bytes) {
    return this._netBridge.bufferedStream(bytes);
  }

  // Emit the response head immediately (no content-length — the body length is
  // unknown up-front; the guest reads until EOF), then pump body chunks from
  // `reader` into the queue in the background, waking any parked guest read.
  _pumpNetStream(status, statusText, headers, reader) {
    return this._netBridge.pumpStream(status, statusText, headers, reader);
  }

  // Copy the next chunk(s) of the response stream into the guest read buffer
  // and complete the read (a0 = bytes copied; 0 = EOF; -EIO on a mid-stream
  // reader error once queued data is drained). If the queue is empty but the
  // stream is still open, leave the syscall FS_PENDING and park the run loop
  // (mirrors the blocked-stdin park); the read is re-attempted on wake.
  _serveNetRead(bufPtr, bufLen) {
    const dv = new DataView(this._memory.buffer);
    const st = this._netStream;
    if (!st || bufLen === 0) {
      this._setA0(dv, 0);
      dv.setInt32(this._vmPtr + VM.status, STATUS_OK, true);
      return;
    }
    const dest = new Uint8Array(this._memory.buffer, this._ramPtr + bufPtr, bufLen);
    const r = this._netBridge.readFromStream(st, dest);
    if (r.park) {
      // Stream open, no data yet: park (status stays FS_PENDING; the run loop
      // sleeps in _parkNet and then re-enters this read via _processFsRequest).
      this._blockedOnNet = true;
      return;
    }
    if (!r.error && r.copied > 0) this._noteWrite(bufPtr, r.copied);
    this._setA0(dv, r.error ? -ERRNO.EIO : r.copied);
    dv.setInt32(this._vmPtr + VM.status, STATUS_OK, true);
  }

  // Guest closed the /dev/__net__ fd. If it read from this response, the cycle
  // is over: cancel a still-open host stream (early close) and drop the stream
  // so the next request starts clean. A close with served=false is the
  // "printf > dev; cat dev" pattern — keep the response for the follow-up
  // open+read.
  _netOnClose() {
    const st = this._netStream;
    if (st && st.served) {
      this._netBridge.cancelStream(st);
      this._netStream = null;
    }
  }

  /**
   * Park the run loop while a guest net read waits for the next response
   * chunk: resolve as soon as the stream pump delivers data / EOF / an error,
   * otherwise re-check after a short fallback. Mirror of {@link _parkStdin}.
   */
  _parkNet() {
    return this._netBridge.parkStream(this._netStream);
  }

  /**
   * Park the run loop while a guest server sits in epoll_pwait with nothing
   * ready. Resolves as soon as {@link VirtualServer#injectConnection} delivers a
   * connection (or writeStdin supplies input), otherwise after the guest's own
   * epoll timeout — libuv's next-timer deadline — so timers still fire on time.
   * `timeoutMs < 0` means the guest asked for an infinite wait (idle listening
   * server, no near timer); we back that with a heartbeat and rely on the
   * connection wake for real responsiveness. Replaces the _adaptiveYield poll
   * that busy-re-entered the event loop and pinned an idle server at 100% CPU.
   * Mirror of {@link _parkStdin} / {@link _parkNet}.
   * @param {number} timeoutMs
   */
  _parkServer(timeoutMs) {
    // A connection is already queued (or arrived while we weren't parked) →
    // re-enter the guest immediately so it can accept it.
    if (this._pendingConnections.length > 0 || this._serverWakePending) {
      this._serverWakePending = false;
      return Promise.resolve();
    }
    const ms = timeoutMs < 0 ? SERVER_IDLE_HEARTBEAT_MS : Math.max(1, timeoutMs);
    return new Promise((resolve) => {
      const wake = () => { this._serverWake = null; clearTimeout(timer); resolve(); };
      const timer = setTimeout(wake, ms);
      this._serverWake = wake;
    });
  }

  // Frame a host response as HTTP/1.1 (status line + headers + body) for the guest.
  _httpResp(status, statusText, headers, body) {
    return this._netBridge.httpResp(status, statusText, headers, body);
  }

  /** Read a NUL-terminated string of at most `cap` bytes at linear address `ptr`. */
  _readPathAt(ptr, cap) {
    const bytes = new Uint8Array(this._memory.buffer, ptr, cap);
    let e = 0; while (e < cap && bytes[e] !== 0) e++;
    return e > 0 ? new TextDecoder().decode(bytes.slice(0, e)) : "";
  }

  /**
   * Service one FS_PENDING request. Never throws: a host-side exception (a bad
   * guest pointer, an allocation failure, a MemFS bug) completes the syscall
   * with -EIO instead of escaping into the run loop and wedging the VM in
   * FS_PENDING forever.
   */
  _processFsRequest() {
    try {
      this._processFsRequestInner();
    } catch (e) {
      if (!this._fsErrWarned) {
        this._fsErrWarned = true;
        console.warn("[NanoVM] FS request failed on the host; returning EIO:", e);
      }
      const dv = new DataView(this._memory.buffer);
      this._blockedOnStdin = false;
      this._blockedOnNet = false;
      this._asyncNet = null;
      this._setA0(dv, -ERRNO.EIO);
      dv.setInt32(this._vmPtr + VM.status, STATUS_OK, true);
    }
  }

  _processFsRequestInner() {
    const X = this._exports;
    this._blockedOnStdin = false; // set true below when a stdin read parks (idle prompt)
    this._blockedOnNet = false;   // set true below when a net read parks awaiting a stream chunk
    const reqPtr = X.vm_fs_request_ptr(this._vmPtr);
    const dv = new DataView(this._memory.buffer);
    const ramPtr = this._ramPtr;
    const memfs = this._memfs;

    const syscallNr = dv.getInt32(reqPtr, true);
    const gfd       = dv.getInt32(reqPtr + FS_REQUEST.fd, true);
    const arg1      = Number(dv.getBigInt64(reqPtr + FS_REQUEST.arg1, true));
    const arg2      = Number(dv.getBigInt64(reqPtr + FS_REQUEST.arg2, true));
    const arg3      = Number(dv.getBigInt64(reqPtr + FS_REQUEST.arg3, true));
    const bufPtr    = dv.getUint32(reqPtr + FS_REQUEST.buf_ptr, true);
    const bufLen    = dv.getUint32(reqPtr + FS_REQUEST.buf_len, true);

    // In-VM stdin park: a stdin read()/ppoll() blocked waiting for input.
    // Re-attempt against the tty ring; if still waiting, leave FS_PENDING so the
    // run loop re-polls (and yields to the event loop so keystrokes can arrive).
    // A blocking socket read parked waiting for data (e.g. the next chunk of
    // a streamed injected request): push queued request bytes, then retry.
    if (X.vm_io_retry && syscallNr === SYS_READ && gfd >= 0 && gfd < MAX_FDS &&
        this._fdRead(dv, gfd).fd_type === FD_TYPE_SOCKET) {
      this._pollConnections();
      X.vm_io_retry(this._vmPtr);
      this._blockedOnSocket = vmStatus(X, this._vmPtr) === STATUS_FS_PENDING;
      return;
    }
    // A parked sleep (nanosleep/clock_nanosleep) or blocking timerfd read:
    // retry; while still pending, the run loop sleeps a moment.
    if (X.vm_io_retry && (syscallNr === SYS_NANOSLEEP || syscallNr === SYS_CLOCK_NANOSLEEP ||
        syscallNr === SYS_RT_SIGSUSPEND || syscallNr === SYS_RT_SIGTIMEDWAIT ||
        (syscallNr === SYS_READ && gfd >= 0 && gfd < MAX_FDS && this._fdRead(dv, gfd).fd_type === FD_TYPE_TIMERFD))) {
      X.vm_io_retry(this._vmPtr);
      this._blockedOnTimer = vmStatus(X, this._vmPtr) === STATUS_FS_PENDING;
      return;
    }
    if (X.vm_io_retry && (syscallNr === SYS_READ || syscallNr === SYS_PPOLL)) {
      const isStdin = syscallNr === SYS_PPOLL ||
        (gfd >= 0 && gfd < MAX_FDS && this._fdRead(dv, gfd).fd_type === FD_TYPE_STDIN);
      if (isStdin) {
        X.vm_io_retry(this._vmPtr); // completes (sets a0 + status) or leaves pending
        // Still pending → the guest is parked on an idle interactive stdin read.
        // Let the run loop sleep until input arrives instead of busy-polling.
        this._blockedOnStdin = vmStatus(X, this._vmPtr) === STATUS_FS_PENDING;
        return;
      }
    }

    const done = (value) => {
      this._setA0(dv, value);
      dv.setInt32(this._vmPtr + VM.status, STATUS_OK, true);
    };

    // Paths: the full (PATH_MAX) copies when the wasm exports them, else the
    // legacy 256-byte FsRequest fields (+40 / +296).
    const rawPath = X.vm_fs_path_ptr
      ? this._readPathAt(X.vm_fs_path_ptr(), X.vm_fs_path_cap())
      : this._readPathAt(reqPtr + FS_REQUEST.path, 256);
    const rawPath2 = () => X.vm_fs_path2_ptr
      ? this._readPathAt(X.vm_fs_path2_ptr(), X.vm_fs_path_cap())
      : this._readPathAt(reqPtr + FS_REQUEST.path2, 256);

    // Path-taking *at() syscalls resolve relative paths against their dirfd
    // (the request's fd field); execve/chdir and the rest use the cwd.
    const AT_CALLS = [SYS_OPENAT, SYS_NEWFSTATAT, SYS_READLINKAT, SYS_MKDIRAT, SYS_UNLINKAT,
      SYS_FACCESSAT, SYS_FCHMODAT, SYS_UTIMENSAT, SYS_STATX, SYS_RENAMEAT2, SYS_LINKAT, SYS_SYMLINKAT, SYS_TRUNCATE];
    const path = this._resolvePath(rawPath, AT_CALLS.includes(syscallNr) ? gfd : AT_FDCWD);

    if (syscallNr === SYS_EXECVE) {
      if (typeof path === "number") return done(path);
      this._doExecve(dv, path, arg1, arg2);
      return;
    }

    if (syscallNr === SYS_CLONE) {
      // Serialized fork (and vfork): snapshot the parent and run the child
      // first (clone returns 0 to the child). The parent is restored when the
      // child exits. The child's fd table is a copy of the parent's, so its
      // FILE/DIR/PIPE fds share the parent's open-file descriptions.
      // vm_fork_hold records the parent's fd table in the VM too, so a child
      // closing an inherited socket/eventfd/timerfd/epoll fd (httpd's
      // per-connection child closes the listening socket) doesn't free it.
      const held = this._exports.vm_fork_hold ? this._exports.vm_fork_hold(this._vmPtr) === 0 : false;
      const parentPid = dv.getInt32(this._vmPtr + VM_PID_OFF, true) || 1;
      const childPid = this._nextPid++;
      this._forkStack.push({ snap: this._forkSnapshot(), childPid, held });
      // The child (running now) is its own process: getpid() = childPid,
      // getppid() = the parent. The parent's identity is in the snapshot.
      if (this._exports.vm_set_pid) this._exports.vm_set_pid(this._vmPtr, childPid, parentPid);
      // A caller-supplied child stack (posix_spawn's CLONE_VM|CLONE_VFORK) is
      // installed only now, after the parent's sp went into the snapshot.
      if (arg3) dv.setBigUint64(this._vmPtr + REG(2), BigInt(arg3), true);
      return done(0);
    }

    if (syscallNr === SYS_KILL) {
      // kill(pid, sig) for a pid other than the caller's own: a zombie child
      // accepts (and ignores) it; a fork parent suspended on _forkStack gets it
      // queued, raised when it resumes; anything else doesn't exist.
      const target = Math.abs(arg1 | 0), sig = arg2 | 0;
      if (this._zombies.some((z) => z.pid === target)) return done(0);
      for (const frame of this._forkStack || []) {
        const t = frame.snap.vmStruct;
        const pid = new DataView(t.buffer, t.byteOffset).getInt32(VM_PID_OFF, true) || 1;
        if (pid === target) {
          const from = dv.getInt32(this._vmPtr + VM_PID_OFF, true) || 1;
          if (sig) (frame.pendingSignals ||= []).push({ sig, from });
          return done(0);
        }
      }
      return done(-ERRNO.ESRCH);
    }

    if (syscallNr === SYS_WAIT4) {
      const wpid = arg1 | 0; // -1 / 0 = any child
      const statusPtr = arg2 >>> 0;
      let zi = -1;
      for (let i = 0; i < this._zombies.length; i++) {
        if (wpid <= 0 || this._zombies[i].pid === wpid) { zi = i; break; }
      }
      if (zi < 0) return done(-ERRNO.ECHILD);
      if (statusPtr && !this._guestOk(statusPtr, 4)) return done(-ERRNO.EFAULT);
      const z = this._zombies.splice(zi, 1)[0];
      // wait status: WEXITSTATUS = (status >> 8) & 0xff.
      if (statusPtr) {
        // Linux wait status: WIFSIGNALED → the signal number in the low 7
        // bits; WIFEXITED → the exit code in bits 8..15.
        dv.setInt32(this._ramPtr + statusPtr, z.signal ? z.signal & 0x7f : (z.exitCode & 0xff) << 8, true);
        this._noteWrite(statusPtr, 4);
      }
      return done(z.pid);
    }

    if (syscallNr === SYS_CHDIR) {
      if (typeof path === "number") return done(path);
      if (!rawPath) return done(-ERRNO.ENOENT);
      const node = memfs.resolve(path, true);
      if (!node) return done(-ERRNO.ENOENT);
      if (!node.isDir) return done(-ERRNO.ENOTDIR);
      // Store the canonical (physical) path, like the kernel's getcwd().
      const canon = new TextEncoder().encode(memfs._pathOf(node));
      if (canon.length >= 256) return done(-ERRNO.ENAMETOOLONG); // vm.cwd is 256 bytes
      const cwd = new Uint8Array(this._memory.buffer, this._vmPtr + VM.cwd, 256);
      cwd.fill(0);
      cwd.set(canon);
      return done(0);
    }

    if (syscallNr === SYS_DUP3) {
      // dup3/dup2 replaced fd `gfd`, which held (arg1 = type, arg2 = host_fd):
      // the table already has the new entry, so release the old object now.
      this._releaseHost(arg1, arg2);
      return done(gfd);
    }

    // Snapshot sentinel: detect openat for /dev/__snapshot__
    // writeFileSync will open, write, then close. We intercept the open
    // to assign SNAPSHOT_SENTINEL_FD as its host_fd, and intercept the write to that
    // fd to trigger the snapshot.
    if (syscallNr === SYS_OPENAT && path === "/dev/__snapshot__") {
      const newGfd = this._fdAlloc(dv);
      if (newGfd >= 0) {
        this._fdWrite(dv, newGfd, FD_TYPE_FILE, SNAPSHOT_SENTINEL_FD, 0, 0);
      }
      return done(newGfd >= 0 ? newGfd : -ERRNO.ENOSPC);
    }

    // Network sentinel: openat /dev/__net__ assigns NET_SENTINEL_FD. The guest writes
    // a request ("METHOD URL\nHeader: v\n\nbody") then reads back an HTTP-like
    // response; the actual host fetch runs in the (async) run loop after close.
    if (syscallNr === SYS_OPENAT && path === "/dev/__net__") {
      if (this._netDisabled) return done(-ERRNO.EACCES);
      // A fully-consumed previous response (guest saw EOF/EIO) is stale — drop
      // it so this open can start a fresh request/response cycle.
      if (this._netStream && this._netStream.eofDelivered) this._netStream = null;
      const newGfd = this._fdAlloc(dv);
      if (newGfd >= 0) this._fdWrite(dv, newGfd, FD_TYPE_FILE, NET_SENTINEL_FD, 0, 0);
      return done(newGfd >= 0 ? newGfd : -ERRNO.ENOSPC);
    }
    // Handle sentinel fd operations (host_fd === SNAPSHOT_SENTINEL_FD)
    if (gfd >= 0 && gfd < MAX_FDS && syscallNr !== SYS_MMAP) {
      const fe = this._fdRead(dv, gfd);
      if (fe.host_fd === SNAPSHOT_SENTINEL_FD) {
        if (syscallNr === SYS_WRITE) {
          // Pretend write succeeded
          return done(bufLen || arg1);
        }
        if (syscallNr === SYS_FSTAT) {
          // Return fake regular file stat
          if (!this._guestOk(arg1 >>> 0, 128)) return done(-ERRNO.EFAULT);
          const statBufPhys = ramPtr + (arg1 >>> 0);
          new Uint8Array(this._memory.buffer, statBufPhys, 128).fill(0);
          const sdv = new DataView(this._memory.buffer, statBufPhys, 128);
          sdv.setUint32(16, 0o100644, true); // st_mode = regular file
          sdv.setUint32(20, 1, true);        // st_nlink
          sdv.setInt32(56, 4096, true);      // st_blksize
          this._noteWrite(arg1 >>> 0, 128);
          return done(0);
        }
        if (syscallNr === SYS_CLOSE) {
          // Close triggers the snapshot — writeFileSync is complete
          this._fdClear(dv, gfd);
          this._snapshotRequested = true;
          return done(0);
        }
      }
      // Network sentinel fd (host_fd === NET_SENTINEL_FD): accumulate the request on write,
      // serve the streamed response on read; close after a write triggers fetch.
      if (fe.host_fd === NET_SENTINEL_FD) {
        if (syscallNr === SYS_WRITE) {
          const count = bufLen || arg1;
          if (!this._guestOk(bufPtr, count)) return done(-ERRNO.EFAULT);
          (this._netReq = this._netReq || []).push(
            new Uint8Array(this._memory.buffer, ramPtr + bufPtr, count).slice());
          return done(count);
        }
        if (syscallNr === SYS_READ) {
          if (!this._guestOk(bufPtr, bufLen)) return done(-ERRNO.EFAULT);
          // First read after a written request (single-fd RDWR shim): fetch first,
          // then serve — the run loop awaits and calls _serveNetRead.
          if (this._netReq && this._netReq.length && !this._netStream) {
            this._asyncNet = { read: true, bufPtr, bufLen };
            return; // leave FS_PENDING; the run loop completes this read
          }
          this._serveNetRead(bufPtr, bufLen);
          return;
        }
        if (syscallNr === SYS_FSTAT) {
          if (!this._guestOk(arg1 >>> 0, 128)) return done(-ERRNO.EFAULT);
          const statBufPhys = ramPtr + (arg1 >>> 0);
          new Uint8Array(this._memory.buffer, statBufPhys, 128).fill(0);
          const sdv = new DataView(this._memory.buffer, statBufPhys, 128);
          sdv.setUint32(16, 0o100644, true); sdv.setUint32(20, 1, true); sdv.setInt32(56, 4096, true);
          this._noteWrite(arg1 >>> 0, 128);
          return done(0);
        }
        if (syscallNr === SYS_CLOSE) {
          this._fdClear(dv, gfd);
          this._netOnClose();
          // A request written then closed without reading (printf>; cat pattern):
          // fetch now so the next open+read serves it.
          if (this._netReq && this._netReq.length && !this._netStream) this._asyncNet = { read: false };
          return done(0);
        }
      }
    }

    // Any path error (bad dirfd, …) for the remaining path syscalls.
    if (AT_CALLS.includes(syscallNr) && typeof path === "number") return done(path);

    let result = 0;

    switch (syscallNr) {

      case SYS_OPENAT: {
        if (!rawPath) { result = -ERRNO.ENOENT; break; }
        const flags = arg1;
        const mode = arg2;
        const hostFd = memfs.open(path, flags, mode);
        if (hostFd < 0) {
          result = hostFd;
        } else {
          const newGfd = this._fdAlloc(dv);
          if (newGfd < 0) {
            memfs.close(hostFd);
            result = newGfd;
          } else {
            const entry = memfs.openFiles.get(hostFd);
            const fdType = (entry && entry.node.isDir) ? FD_TYPE_DIR : FD_TYPE_FILE;
            this._fdWrite(dv, newGfd, fdType, hostFd, 0, flags);
            result = newGfd;
          }
        }
        break;
      }

      case SYS_CLOSE: {
        if (gfd < 0 || gfd >= MAX_FDS) { result = -ERRNO.EBADF; break; }
        const fe = this._fdRead(dv, gfd);
        if (fe.fd_type === FD_TYPE_NONE) { result = -ERRNO.EBADF; break; }
        // Drop this fd, then release the description / pipe only if it was the
        // last reference (dups, and fork parents' tables, keep it alive).
        this._fdClear(dv, gfd);
        this._releaseHost(fe.fd_type, fe.host_fd);
        result = 0;
        break;
      }

      case SYS_FCNTL: {
        // F_SETFL on a FILE/DIR fd: the status flags live on the shared
        // description (Rust already updated this process's fd copies).
        if (gfd < 0 || gfd >= MAX_FDS) { result = -ERRNO.EBADF; break; }
        const desc = this._desc(this._fdRead(dv, gfd));
        if (desc && arg1 === 4) desc.flags = (desc.flags & ~SETFL_MASK) | (arg2 & SETFL_MASK);
        result = 0;
        break;
      }

      case SYS_LSEEK: {
        if (gfd < 0 || gfd >= MAX_FDS) { result = -ERRNO.EBADF; break; }
        const fe = this._fdRead(dv, gfd);
        if (fe.fd_type === FD_TYPE_NONE) { result = -ERRNO.EBADF; break; }
        if (fe.fd_type === FD_TYPE_PIPE) { result = -ERRNO.ESPIPE; break; }
        const desc = this._desc(fe);
        if (!desc) { result = -ERRNO.ESPIPE; break; }
        const offset = arg1;
        const whence = arg2;
        let newOff;
        if (whence === 0) newOff = offset;                                     // SEEK_SET
        else if (whence === 1) newOff = desc.offset + offset;                  // SEEK_CUR
        else if (whence === 2) {                                               // SEEK_END
          const sz = memfs.lseekSize(fe.host_fd);
          newOff = (sz < 0 ? 0 : sz) + offset;
        } else { result = -ERRNO.EINVAL; break; }
        if (newOff < 0) { result = -ERRNO.EINVAL; break; }
        desc.offset = newOff;
        result = newOff;
        break;
      }

      case SYS_READ: {
        if (gfd < 0 || gfd >= MAX_FDS) { result = -ERRNO.EBADF; break; }
        const fe = this._fdRead(dv, gfd);
        const count = bufLen || arg1;
        if (!this._guestOk(bufPtr, count)) { result = -ERRNO.EFAULT; break; }
        if (fe.fd_type === FD_TYPE_STDIN) {
          const avail = this._stdinAvailable();
          if (avail > 0) {
            result = this._stdinDrain(ramPtr + bufPtr, Math.min(count, avail));
            this._noteWrite(bufPtr, result);
            break;
          }
          // No queued input. In interactive mode park the read (leave the VM
          // FS_PENDING so _runLoop re-polls) until writeStdin() supplies data;
          // otherwise preserve legacy EOF-on-empty semantics for batch runs.
          if (this._stdinInteractive && !this._stdinEof) return;
          result = 0;
          break;
        }
        if (fe.fd_type === FD_TYPE_PIPE) {
          result = this._pipeRead(fe.host_fd, ramPtr + bufPtr, count);
          // Empty: EOF once no writer is left. With a writer still open a
          // blocking read would wait — under serialized fork that writer can
          // only be this process or a suspended parent, so EOF stands in
          // (WS-4 makes pipes block); O_NONBLOCK gets the honest EAGAIN.
          if (result === 0 && count > 0 && (fe.flags & O_NONBLOCK) && this._pipeEnds(fe.host_fd, true) > 0) result = -ERRNO.EAGAIN;
          if (result > 0) this._noteWrite(bufPtr, result);
          break;
        }
        if (fe.fd_type !== FD_TYPE_FILE && fe.fd_type !== FD_TYPE_DIR) { result = -ERRNO.EBADF; break; }
        const desc = this._desc(fe);
        if (!desc) { result = -ERRNO.EBADF; break; }
        if (this._isDevNull(desc.node)) { result = 0; break; } // /dev/null: always EOF
        if (this._isDevRandom(desc.node)) { // /dev/(u)random: CSPRNG bytes, never EOF
          randomFill(this._memory.buffer, ramPtr + bufPtr, count);
          this._noteWrite(bufPtr, count);
          result = count;
          break;
        }
        const n = memfs.pread(fe.host_fd, this._memory, ramPtr + bufPtr, count, desc.offset);
        if (n > 0) { desc.offset += n; this._noteWrite(bufPtr, n); }
        result = n;
        break;
      }

      // Vectored I/O: the emulator hands over the whole iovec array (bufPtr,
      // arg1 = iovcnt, arg2 = offset; the cursor for readv/writev), so every
      // buffer is transferred — not just the first, as before.
      case SYS_READV:
      case SYS_PREADV:
      case SYS_WRITEV:
      case SYS_PWRITEV: {
        if (gfd < 0 || gfd >= MAX_FDS) { result = -ERRNO.EBADF; break; }
        const fe = this._fdRead(dv, gfd);
        const write = syscallNr === SYS_WRITEV || syscallNr === SYS_PWRITEV;
        const positional = syscallNr === SYS_PREADV || syscallNr === SYS_PWRITEV;
        if (fe.fd_type === FD_TYPE_PIPE && write && !positional) {
          result = this._pipeBroken(fe.host_fd) ? -32
            : vectoredIo(dv, ramPtr, bufPtr, arg1, 0, (p, len) => this._pipeWrite(fe.host_fd, p, len));
          break;
        }
        if (fe.fd_type !== FD_TYPE_FILE) { result = -ERRNO.EBADF; break; }
        const desc = this._desc(fe);
        if (!desc) { result = -ERRNO.EBADF; break; }
        if (this._isDevNull(desc.node)) { result = write ? iovTotal(dv, ramPtr, bufPtr, arg1) : 0; break; }
        if (this._isDevRandom(desc.node)) {
          result = write ? iovTotal(dv, ramPtr, bufPtr, arg1)
            : vectoredIo(dv, ramPtr, bufPtr, arg1, 0, (p, len, o, guest) => { randomFill(this._memory.buffer, p, len); this._noteWrite(guest, len); return len; });
          break;
        }
        let off = positional ? arg2 : desc.offset;
        if (write && !positional && (desc.flags & O_APPEND)) {
          const sz = memfs.lseekSize(fe.host_fd);
          if (sz >= 0) off = sz;
        }
        result = vectoredIo(dv, ramPtr, bufPtr, arg1, off, write
          ? (p, len, o) => memfs.pwrite(fe.host_fd, this._memory, p, len, o)
          : (p, len, o, guest) => { const n = memfs.pread(fe.host_fd, this._memory, p, len, o); if (n > 0) this._noteWrite(guest, n); return n; });
        if (result > 0 && !positional) desc.offset = off + result;
        break;
      }

      case SYS_PREAD64: {
        // Read at an explicit offset (arg2) without moving the fd cursor.
        if (gfd < 0 || gfd >= MAX_FDS) { result = -ERRNO.EBADF; break; }
        const fe = this._fdRead(dv, gfd);
        if (fe.fd_type !== FD_TYPE_FILE) { result = -ERRNO.EBADF; break; }
        const count = bufLen || arg1;
        if (!this._guestOk(bufPtr, count)) { result = -ERRNO.EFAULT; break; }
        if (arg2 < 0) { result = -ERRNO.EINVAL; break; }
        result = memfs.pread(fe.host_fd, this._memory, ramPtr + bufPtr, count, arg2);
        if (result > 0) this._noteWrite(bufPtr, result);
        break;
      }

      // Positioned writes: write at an explicit offset WITHOUT moving the fd
      // cursor (mirror of pread64/preadv). SQLite's unix VFS uses pwrite for all
      // DB-file writes, so without these opencode's migrations fail with
      // "SQL logic error" / "Failed to execute statement". (pwritev delegates the
      // first non-empty iovec from Rust, exactly like preadv.)
      case SYS_PWRITE64: {
        if (gfd < 0 || gfd >= MAX_FDS) { result = -ERRNO.EBADF; break; }
        const fe = this._fdRead(dv, gfd);
        if (fe.fd_type !== FD_TYPE_FILE) { result = -ERRNO.EBADF; break; }
        const count = bufLen || arg1;
        if (!this._guestOk(bufPtr, count)) { result = -ERRNO.EFAULT; break; }
        result = memfs.pwrite(fe.host_fd, this._memory, ramPtr + bufPtr, count, arg2);
        break;
      }

      case SYS_WRITE: {
        if (gfd < 0 || gfd >= MAX_FDS) { result = -ERRNO.EBADF; break; }
        const fe = this._fdRead(dv, gfd);
        const count = bufLen || arg1;
        if (!this._guestOk(bufPtr, count)) { result = -ERRNO.EFAULT; break; }
        if (fe.fd_type === FD_TYPE_PIPE) {
          result = this._pipeBroken(fe.host_fd) ? -ERRNO.EPIPE : this._pipeWrite(fe.host_fd, ramPtr + bufPtr, count);
          break;
        }
        if (fe.fd_type !== FD_TYPE_FILE) { result = -ERRNO.EBADF; break; }
        const desc = this._desc(fe);
        if (!desc) { result = -ERRNO.EBADF; break; }
        if (this._isDevNull(desc.node) || this._isDevRandom(desc.node)) { result = count; break; } // discard
        // O_APPEND is a property of the description: every write lands at EOF.
        let writeOff = desc.offset;
        if (desc.flags & O_APPEND) {
          const sz = memfs.lseekSize(fe.host_fd);
          if (sz >= 0) writeOff = sz;
        }
        const n = memfs.pwrite(fe.host_fd, this._memory, ramPtr + bufPtr, count, writeOff);
        if (n > 0) desc.offset = writeOff + n;
        result = n;
        break;
      }

      case SYS_GETDENTS64: {
        if (gfd < 0 || gfd >= MAX_FDS) { result = -ERRNO.EBADF; break; }
        const fe = this._fdRead(dv, gfd);
        if (fe.fd_type !== FD_TYPE_DIR) { result = -ERRNO.ENOTDIR; break; }
        const desc = this._desc(fe);
        if (!desc) { result = -ERRNO.EBADF; break; }
        const bufGuestAddr = arg1;
        const bufSize = arg2;
        if (!this._guestOk(bufGuestAddr, bufSize)) { result = -ERRNO.EFAULT; break; }
        // The directory cursor is the description's offset (lseek/rewinddir reset it).
        const r = memfs.getdents(fe.host_fd, this._memory, ramPtr + bufGuestAddr, bufSize, desc.offset);
        if (typeof r === "object") {
          result = r.bytes;
          desc.offset = r.nextCookie;
          this._noteWrite(bufGuestAddr, r.bytes);
        } else {
          result = r;
        }
        break;
      }

      case SYS_FSTAT: {
        if (gfd < 0 || gfd >= MAX_FDS) { result = -ERRNO.EBADF; break; }
        const fe = this._fdRead(dv, gfd);
        if (!this._guestOk(arg1 >>> 0, 128)) { result = -ERRNO.EFAULT; break; }
        const statBufPhys = ramPtr + (arg1 >>> 0);
        if (fe.fd_type >= FD_TYPE_STDIN && fe.fd_type <= FD_TYPE_STDERR) {
          result = memfs._writeCharDevStat(this._memory, statBufPhys);
        } else if (fe.fd_type === FD_TYPE_FILE || fe.fd_type === FD_TYPE_DIR) {
          result = memfs.fstat(fe.host_fd, this._memory, statBufPhys);
        } else {
          result = -ERRNO.EBADF;
        }
        if (result === 0) this._noteWrite(arg1 >>> 0, 128);
        break;
      }

      case SYS_NEWFSTATAT:
      case SYS_STATX: {
        const isStatx = syscallNr === SYS_STATX;
        const bufG = (isStatx ? arg2 : arg1) >>> 0;
        const flags = isStatx ? arg1 : arg2;
        const size = isStatx ? 256 : 128;
        if (!this._guestOk(bufG, size)) { result = -ERRNO.EFAULT; break; }
        const bufPhys = ramPtr + bufG;
        if (!rawPath) {
          // fstatat(fd, "", AT_EMPTY_PATH) / statx(fd, "", AT_EMPTY_PATH, …) —
          // libuv's fstat — stats the fd's own node (AT_FDCWD → the cwd).
          if (!(flags & AT_EMPTY_PATH)) { result = -ERRNO.ENOENT; break; }
          let node;
          if (gfd === AT_FDCWD) node = memfs.resolve(this._readCwd());
          else if (gfd >= 0 && gfd < MAX_FDS) {
            const fe = this._fdRead(dv, gfd);
            if (fe.fd_type >= FD_TYPE_STDIN && fe.fd_type <= FD_TYPE_STDERR) {
              // std streams are character devices (matches SYS_FSTAT).
              result = isStatx ? memfs._writeCharDevStatx(this._memory, bufPhys)
                               : memfs._writeCharDevStat(this._memory, bufPhys);
              this._noteWrite(bufG, size);
              break;
            }
            const desc = this._desc(fe);
            node = desc && desc.node;
          }
          if (!node) { result = -ERRNO.EBADF; break; }
          result = isStatx ? memfs._writeStatx(node, this._memory, bufPhys)
                           : memfs._writeStat(node, this._memory, bufPhys);
        } else {
          result = isStatx ? memfs.statx(path, this._memory, bufPhys, flags)
                           : memfs.stat(path, this._memory, bufPhys, flags);
        }
        if (result === 0) this._noteWrite(bufG, size);
        break;
      }

      case SYS_READLINKAT: {
        const rBufG = arg1 >>> 0;
        const rCount = arg2;
        if (!this._guestOk(rBufG, rCount)) { result = -ERRNO.EFAULT; break; }
        result = memfs.readlink(path, this._memory, ramPtr + rBufG, rCount);
        if (result > 0) this._noteWrite(rBufG, result);
        break;
      }

      case SYS_MKDIRAT: {
        result = rawPath ? memfs.mkdir(path, arg1) : -ERRNO.ENOENT;
        break;
      }

      case SYS_UNLINKAT: {
        result = rawPath ? memfs.unlink(path, arg1) : -ERRNO.ENOENT;
        break;
      }

      case SYS_FACCESSAT: {
        result = rawPath ? memfs.access(path) : -ERRNO.ENOENT;
        break;
      }

      case SYS_FCHMODAT: {
        result = rawPath ? memfs.chmod(path, arg1) : -ERRNO.ENOENT;
        break;
      }

      case SYS_RENAMEAT2: {
        // fd = olddirfd, arg1 = newdirfd, arg2 = flags (RENAME_NOREPLACE = 1).
        const raw2 = rawPath2();
        const path2 = this._resolvePath(raw2, arg1);
        if (typeof path2 === "number") { result = path2; break; }
        if (!rawPath || !raw2) { result = -ERRNO.ENOENT; break; }
        if ((arg2 & 1) && memfs.resolve(path2, false)) { result = -ERRNO.EEXIST; break; }
        result = memfs.rename(path, path2);
        break;
      }

      case SYS_UTIMENSAT: {
        // arg1 = struct timespec times[2] (0 = now), arg2 = flags. An empty
        // path with a dirfd is futimens(fd).
        const AT_SYMLINK_NOFOLLOW = 0x100;
        if (arg2 & ~(AT_SYMLINK_NOFOLLOW | AT_EMPTY_PATH)) { result = -ERRNO.EINVAL; break; }
        let node;
        if (!rawPath) {
          if (gfd === AT_FDCWD) { result = -ERRNO.ENOENT; break; } // "" relative to the cwd (NULL is EFAULT in Rust)
          const fe = gfd >= 0 && gfd < MAX_FDS ? this._fdRead(dv, gfd) : null;
          const desc = fe && this._desc(fe);
          if (!desc) { result = -ERRNO.EBADF; break; }
          node = desc.node;
        } else {
          node = memfs.resolve(path, !(arg2 & AT_SYMLINK_NOFOLLOW));
          if (!node) { result = -ERRNO.ENOENT; break; }
        }
        const timesG = arg1 >>> 0;
        if (timesG && !this._guestOk(timesG, 32)) { result = -ERRNO.EFAULT; break; }
        result = applyUtimens(dv, timesG ? ramPtr + timesG : -1, node);
        break;
      }

      case SYS_TRUNCATE: {
        result = rawPath ? memfs.truncate(path, arg1) : -ERRNO.ENOENT;
        break;
      }

      case SYS_FTRUNCATE: {
        // Linux: EINVAL unless a regular file open for writing.
        const fe = gfd >= 0 && gfd < MAX_FDS ? this._fdRead(dv, gfd) : null;
        if (!fe || fe.fd_type === 0) { result = -ERRNO.EBADF; break; }
        const desc = this._desc(fe);
        if (!desc || !desc.node.isFile || (desc.flags & 3) === 0) { result = -ERRNO.EINVAL; break; }
        result = memfs.ftruncate(fe.host_fd, arg1);
        break;
      }

      case SYS_FCHMOD: {
        const fe = gfd >= 0 && gfd < MAX_FDS ? this._fdRead(dv, gfd) : null;
        if (!fe || fe.fd_type === 0) { result = -ERRNO.EBADF; break; }
        const desc = this._desc(fe);
        if (!desc) { result = 0; break; } // pipes/sockets/ttys: nothing to record
        desc.node.mode = (desc.node.mode & ~0o7777) | (arg1 & 0o7777);
        result = 0;
        break;
      }

      case SYS_LINKAT: {
        // fd = olddirfd, arg1 = newdirfd, arg2 = flags (AT_SYMLINK_FOLLOW 0x400).
        const path2 = this._resolvePath(rawPath2(), arg1);
        if (typeof path2 === "number") { result = path2; break; }
        if (!rawPath || !rawPath2()) { result = -ERRNO.ENOENT; break; }
        let src = path;
        if (arg2 & 0x400) { const real = memfs.realpath(path); if (typeof real === "number") { result = real; break; } src = real; }
        result = memfs.link(src, path2);
        break;
      }

      case SYS_SYMLINKAT: {
        // path = the link (resolved against newdirfd); path2 = the target, verbatim.
        const target = rawPath2();
        if (!target || !rawPath) { result = -ERRNO.ENOENT; break; }
        result = memfs.symlink(path, target);
        break;
      }

      case SYS_MMAP: {
        // Populate a file-backed mapping Rust already reserved + zeroed:
        // copy up to bufLen bytes of the file at offset arg2 to guest arg1.
        const fe = gfd >= 0 && gfd < MAX_FDS ? this._fdRead(dv, gfd) : null;
        const desc = fe && this._desc(fe);
        if (!desc || !desc.node.isFile) { result = -ERRNO.ENODEV; break; }
        const gaddr = arg1;
        if (!this._guestOk(gaddr, bufLen)) { result = -ERRNO.EFAULT; break; }
        const n = memfs.pread(fe.host_fd, this._memory, ramPtr + gaddr, bufLen, arg2);
        if (n < 0) { result = n; break; }
        this._noteWrite(gaddr, n);
        result = gaddr;
        break;
      }

      default: {
        console.warn(`[NanoVM] unhandled FS syscall ${syscallNr}`);
        result = -ERRNO.ENOSYS;
        break;
      }
    }

    // Write result to a0 register and reset status
    done(result);
  }
}

// ============================================================
// VirtualServer — bridges Service Worker HTTP to VM sockets
// ============================================================

class VirtualServer {
  constructor(vm) {
    this._vm = vm;
  }

  /**
   * Inject an HTTP connection into the VM's socket layer.
   * Called by sw-bridge when the Service Worker intercepts a request
   * from the preview iframe.
   *
   * @param {number} port - Target port (e.g. 8080)
   * @param {string} httpRequest - Raw HTTP request string (e.g. "GET / HTTP/1.1\r\n...")
   * @returns {Promise<Uint8Array>} Raw HTTP response bytes
   */
  async injectConnection(port, httpRequest) {
    const vm = this._vm;
    const X = vm._exports;

    if (!X.vm_inject_connection) {
      throw new Error("WASM missing vm_inject_connection export");
    }

    // The raw HTTP request: a string, or bytes (binary-safe bodies from a
    // service worker).
    const requestBytes = typeof httpRequest === "string" ? new TextEncoder().encode(httpRequest) : new Uint8Array(httpRequest);

    if (!vm._scratchPtr) {
      throw new Error("Scratch buffer not allocated");
    }

    // Inject with the first chunk only — it must fit the 32 KB scratch buffer
    // and the socket's 16 KB receive ring (a bigger request used to be copied
    // whole into scratch, overwriting the wasm heap, then cut at 16 KB).
    // _pollConnections streams the rest as the server drains its buffer.
    const first = Math.min(requestBytes.length, CONN_CHUNK);
    new Uint8Array(vm._memory.buffer).set(requestBytes.subarray(0, first), vm._scratchPtr);
    const connId = X.vm_inject_connection(vm._vmPtr, port, vm._scratchPtr, first);

    if (connId === INJECT_BACKLOG_FULL) {
      throw new Error(`inject_connection failed: ECONNREFUSED (accept backlog on port ${port} is full)`);
    }
    if (connId < 0) {
      throw new Error(`inject_connection failed: ${connId} (no server on port ${port}?)`);
    }
    let pendingReq = requestBytes.subarray(first);
    if (pendingReq.length && !X.vm_conn_write) {
      console.warn(`[nanovm] request truncated to ${first} bytes: this wasm build has no vm_conn_write`);
      pendingReq = null;
    }

    // Return a promise that resolves when the response is complete
    return new Promise((resolve) => {
      vm._pendingConnections.push({
        connId,
        resolve,
        responseChunks: [],
        pendingReq: pendingReq && pendingReq.length ? pendingReq : null,
      });
      // Wake a run loop parked on an idle server so it accepts this connection
      // now instead of after the heartbeat. If it isn't parked yet, latch the
      // wake so the next _parkServer() returns immediately.
      vm._serverWakePending = true;
      if (vm._serverWake) vm._serverWake();
    });
  }
}

// ============================================================
// Snapshot ↔ bytes — serialize a snapshot() to one portable Uint8Array (and
// back) so it can be gzipped, shipped in a recipe, and restored on a fresh VM.
// "NSN1" | u32 metaLen | meta(JSON) | vmStruct|lowRAM|stackRAM|sockets|evloop|
// blocks | memfs-node-data-blobs (in node order). The big regions are already
// Uint8Arrays; the 1.3GB RAM is mostly zero pages → ~170MB gzipped.
// meta.v 2 (current) adds `abi` + `build` (restore refuses another ABI and
// drops another build's block cache) and the MemFS timestamps; v1 is still
// read. deserializeSnapshot checks every length against the input.
// ============================================================
const _SNAP_MAGIC = [0x4e, 0x53, 0x4e, 0x31]; // "NSN1"

function serializeSnapshot(snap) {
  const emptyU8 = new Uint8Array(0);
  const regions = [snap.vmStruct, snap.lowRAM, snap.stackRAM, snap.sockets || emptyU8, snap.evloop || emptyU8, snap.blocks || emptyU8];
  const meta = {
    v: 2,
    abi: snap.abi ?? null,
    build: snap.build ?? null,
    lowEnd: snap.lowEnd,
    stackStart: snap.stackStart,
    regions: {
      vmStruct: snap.vmStruct.length,
      lowRAM: snap.lowRAM.length,
      stackRAM: snap.stackRAM.length,
      sockets: snap.sockets ? snap.sockets.length : 0,
      evloop: snap.evloop ? snap.evloop.length : 0,
      blocks: snap.blocks ? snap.blocks.length : 0,
    },
    memfs: snap.memfs.map((n) => {
      const e = {
        id: n.id, parentId: n.parentId, name: n.name, mode: n.mode, nlink: n.nlink, size: n.size,
        dataLen: n.data ? n.data.length : -1,
        target: n.target === undefined ? null : n.target,
      };
      for (const k of ["mtime", "mtimeNsec", "atime", "atimeNsec"]) if (n[k] != null) e[k] = n[k];
      return e;
    }),
  };
  const metaBytes = new TextEncoder().encode(JSON.stringify(meta));
  let total = 8 + metaBytes.length;
  for (const r of regions) total += r.length;
  for (const n of snap.memfs) if (n.data) total += n.data.length;
  const out = new Uint8Array(total);
  out.set(_SNAP_MAGIC, 0);
  new DataView(out.buffer).setUint32(4, metaBytes.length, true);
  out.set(metaBytes, 8);
  let o = 8 + metaBytes.length;
  for (const r of regions) { out.set(r, o); o += r.length; }
  for (const n of snap.memfs) if (n.data) { out.set(n.data, o); o += n.data.length; }
  return out;
}

/**
 * Parse serializeSnapshot() bytes. Every length is checked against the input:
 * a truncated, padded or corrupt snapshot throws instead of restoring garbage.
 * @param {Uint8Array|ArrayBuffer} bytes
 */
function deserializeSnapshot(bytes) {
  const fail = (why) => { throw new Error(`deserializeSnapshot: ${why}`); };
  if (bytes instanceof ArrayBuffer) bytes = new Uint8Array(bytes);
  if (!(bytes instanceof Uint8Array)) fail("expected a Uint8Array");
  if (bytes.length < 8 || _SNAP_MAGIC.some((b, i) => bytes[i] !== b)) fail("bad magic (not a NanoVM snapshot)");
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const metaLen = dv.getUint32(4, true);
  if (metaLen > bytes.length - 8) fail("truncated metadata");
  let meta;
  try { meta = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(8, 8 + metaLen))); } catch { fail("corrupt metadata"); }
  if (!meta || (meta.v !== 1 && meta.v !== 2)) fail(`unsupported format version ${meta?.v}`);
  const r = meta.regions;
  if (!r || typeof r !== "object" || !Array.isArray(meta.memfs)) fail("corrupt metadata");
  let o = 8 + metaLen;
  const take = (len, what) => {
    if (!Number.isSafeInteger(len) || len < 0) fail(`bad ${what} length`);
    if (len > bytes.length - o) fail(`truncated (${what})`);
    const s = bytes.subarray(o, o + len).slice();
    o += len;
    return s;
  };
  const vmStruct = take(r.vmStruct, "vmStruct");
  const lowRAM = take(r.lowRAM, "lowRAM");
  const stackRAM = take(r.stackRAM, "stackRAM");
  const sockets = r.sockets ? take(r.sockets, "sockets") : null;
  const evloop = r.evloop ? take(r.evloop, "evloop") : null;
  const blocks = r.blocks ? take(r.blocks, "blocks") : null;
  const memfs = meta.memfs.map((n) => {
    if (!n || typeof n !== "object") fail("corrupt MemFS entry");
    const node = { id: n.id, parentId: n.parentId, name: n.name, mode: n.mode, nlink: n.nlink, size: n.size };
    for (const k of ["mtime", "mtimeNsec", "atime", "atimeNsec"]) if (n[k] != null) node[k] = n[k];
    if (n.dataLen !== -1) node.data = take(n.dataLen, `file ${n.name}`);
    if (n.target != null) node.target = n.target;
    return node;
  });
  if (o !== bytes.length) fail(`${bytes.length - o} trailing bytes`);
  return {
    abi: meta.abi ?? null, build: meta.build ?? null,
    vmStruct, lowRAM, lowEnd: meta.lowEnd, stackRAM, stackStart: meta.stackStart, memfs, sockets, evloop, blocks,
  };
}

export { NanoVM, MemFS, serializeSnapshot, deserializeSnapshot };
