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
import { randomFill } from "./random.mjs";
import { checkElf, elfInterp, elfIsDyn } from "./elf-check.mjs";
import { VM, FD_ENTRY, FS_REQUEST, VM_ABI_VERSION } from "./vm-layout.generated.mjs";
import { Kernel, ERRNO } from "../../../kernel/index.mjs";
import { VM_STRUCT_SIZE, FD_TYPE_STDIN, FD_TYPE_STDOUT, FD_TYPE_STDERR, AT_FDCWD, FD_TABLE_OFF, FD_ENTRY_SIZE, MAX_FDS, SC_LEDGER, nanoWasmVersion, checkAbi, vmStatus, SIGNAL_NUMBERS, isGuestFault, CONN_CHUNK, STATUS_OK, STATUS_FAULT, STATUS_FS_PENDING, STATUS_EPOLL_BLOCKED, STATUS_RUNNING, SYS_OPENAT, SYS_READ, SYS_PREAD64, SYS_NEWFSTATAT, SYS_STATX, REG, SERVER_IDLE_HEARTBEAT_MS } from "./vm-constants.mjs";
import { fsDispatch } from "./fs-dispatch.mjs";
import { processMethods } from "./processes.mjs";
import { guestIoMethods } from "./guest-io.mjs";
import { execBridgeMethods } from "./exec-bridge.mjs";
import { netDeviceMethods } from "./net-device.mjs";
import { parallelMethods } from "./parallel.mjs";
import { ttyMethods } from "./tty-device.mjs";
import { sharedMapMethods } from "./shared-maps.mjs";
import { inotifyMethods } from "./inotify.mjs";
import { MountedFs } from "./mounted-fs.mjs";
import { VirtualServer } from "./virtual-server.mjs";
import { serializeSnapshot, deserializeSnapshot } from "./snapshot-format.mjs";

/** How often a busy run loop lets the host's event loop run (ms of guest work). */
const YIELD_EVERY_MS = 8;
/**
 * While every process is blocked, the longest the run loop sleeps before
 * retrying them without a host event (_wake) or a deadline of their own
 * (vm_wake_in_ms): a safety net for a wake-up that isn't wired, at the
 * latency the terminal's fallback already has (_parkStdin).
 */
const IDLE_FALLBACK_MS = 50;
/** performance.timeOrigin, read once: its getter is far slower than performance.now() (host_now_ms runs twice per vm_step). */
const TIME_ORIGIN = performance.timeOrigin;

// ============================================================
// NanoVM class
// ============================================================

/**
 * An RV64 Linux userland in WebAssembly: one emulated machine, its processes, and their in-memory
 * filesystem. Create one with `NanoVM.create()`.
 */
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
    this._liveRunId = 0; // the run id of the live _runLoop, 0 between runs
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
   * @param {"instances"|"serialized"} [opts.fork="instances"] - how fork works: "instances" makes
   *   every process its own wasm instance, run concurrently (docs/concurrency.md); "serialized"
   *   runs a child to completion inside the parent's instance (less memory, no concurrency).
   *   Default: the NANO_FORK environment variable, else "instances"
   * @param {boolean} [opts.parallel=true] - run forked processes in Workers, on several cores
   *   (docs/concurrency.md, Stage B); the process run() starts stays on this thread. Needs a
   *   cross-origin isolated page; if a Worker can't start (e.g. a bundle without vm-worker.mjs),
   *   processes run on this thread, with one warning. Default: on, unless NANO_PARALLEL=0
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
    const rootMemory = this._memory;
    const imports = {
      env: {
        memory: this._memory,
        abort_js() { throw new Error("VM abort"); },
        debug_log(v) { if (SC_LEDGER && ((v >>> 24) & 0xff) === 0x0A) SC_LEDGER(v & 0xffff); },
        emscripten_random() { return Math.random(); }, // pre-0.4 wasm builds only
        host_random_fill(ptr, len) { randomFill(self._memory.buffer, ptr >>> 0, len >>> 0); },
        host_pipe_state(id) { return self._pipeState(id); },
        // Wall-clock ms with sub-ms precision that never jumps back (the guest's clocks).
        host_now_ms() { return TIME_ORIGIN + performance.now(); },
        emscripten_date_now() { return Date.now(); }, // pre-ABI-1 wasm builds only
        // This instance's memory: the terminal owner echoes while another
        // process may be current (a forked instance gets its own closure).
        console_write(fd, ptr, len) { self._consoleWrite(rootMemory, fd, ptr, len); },
      },
    };

    // Instantiate WASM. The compiled module is kept: with `fork: "instances"`
    // every forked guest process is a new instance of it (docs/concurrency.md).
    this._module = await WebAssembly.compile(wasmBytes);
    this._importEnv = imports.env;
    const instance = await WebAssembly.instantiate(this._module, imports);
    this._exports = instance.exports;
    checkAbi(this._exports, this._memory);
    // `fork` option, else NANO_FORK in the environment (lets a test suite run in either
    // mode). Concurrent processes (one wasm instance each) are the default since 0.5.0.
    const forkMode = opts.fork ?? globalThis.process?.env?.NANO_FORK;
    this._forkMode = forkMode === "serialized" ? "serialized" : "instances";
    // `parallel` (default on; NANO_PARALLEL=0 turns it off): forked processes run in Workers (Stage B).
    this._parallelSetup(opts);
    // Guest processes (Stage A): the root, plus forked instances. With
    // serialized fork this stays [root].
    this._rootProc = { pid: 0, ppid: 0, exports: this._exports, memory: this._memory, parked: false, vforkChild: 0 };
    this._procs = [this._rootProc];
    this._cur = this._rootProc;
    this._rr = 0;
    this._turnStart = 0; // when the current process's turn began (_turnOver)
    this._idleParks = 0;
    // Run-loop pacing (see _maybeYield / _idleSleep): when the loop last let the
    // host's event loop run, and the resolver of an idle sleep that a host event
    // (_wake) ends early.
    this._lastYield = 0;
    this._wakeFn = null;
    this._wakePending = false;

    const X = this._exports;
    const RAM_SIZE = ramMB * 1024 * 1024;

    // Create VM
    this._vmPtr = X.vm_create(RAM_SIZE);
    if (this._vmPtr === 0) throw new Error("vm_create failed");
    // A build that keeps vm.fd_hwm initializes it (to 3); older ones leave 0.
    this._fdHwmKept = new DataView(this._memory.buffer).getInt32(this._vmPtr + VM.fd_hwm, true) > 0;

    this._ramPtr = X.vm_ram_ptr(this._vmPtr);
    this._ramSize = X.vm_ram_size(this._vmPtr);

    // The Kernel owns all cross-process state (spec §4); the VM is its
    // first client. Absent opts.kernel, a private Kernel keeps the
    // historical single-VM embedding working unchanged.
    this._kernel = opts.kernel || new Kernel();
    // The guest's file syscalls: the kernel's root MemFS, or, when the kernel
    // has more mounts, a facade routing each path to its mount (mounted-fs.mjs).
    this._memfs = this._kernel.vfs.mounts().length > 1 ? new MountedFs(this._kernel.vfs) : this._kernel.vfs.rootMem;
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
      this._wake(); // it may be blocked: the signal interrupts the wait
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
    m.createFile("/dev/zero", "");
    m.createDir("/etc");
    m.createFile("/etc/passwd", "root:x:0:0:root:/root:/bin/sh\n");
    m.createFile("/etc/group", "root:x:0:\n");
    m.createFile("/etc/hostname", "nanovm\n");
    m.createDir("/etc/ssl");
    m.createFile("/etc/ssl/openssl.cnf", "[openssl_init]\n");
    m.createDir("/home");
    m.createDir("/proc/self");
    m.createSymlink("/proc/self/exe", "/bin/busybox");
    // The mount table (df, findmnt): the kernel's mounts, each a tmpfs. (Not
    // "rootfs" for /: tools skip that name as the initramfs placeholder.)
    const mounts = this._kernel.vfs.mounts().map((x) => x.prefix).sort((a, b) => a.length - b.length);
    m.createFile("/proc/mounts", mounts.map((p) => `nanofs ${p} tmpfs rw 0 0\n`).join(""));
    m.createSymlink("/proc/self/mounts", "/proc/mounts");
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
    const rawPath = this._readPathAt(X.vm_fs_path_ptr(), X.vm_fs_path_cap());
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
   * Keep the directory `path` and everything under it in persistent storage
   * (OPFS in a browser): the saved copy is loaded now, and changes the guest
   * or the host make are written back. `kernel.vfs.persist()` on this VM's
   * kernel; docs/persistence.md.
   * @param {string} path
   * @param {{ root?: any, key?: string, debounceMs?: number, onError?: (e: Error) => void }} [opts]
   */
  persist(path, opts) {
    return this._kernel.vfs.persist(path, opts);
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

  /**
   * Working directory of the process currently in the run loop (e.g. "/root").
   * @returns {string}
   */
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
   * Boa comes from the kernel's "scripting" provider (registerBoaScripting(kernel)
   * from @userland-run/nano/boa), or opts.runtime (the BoaRuntime class).
   *
   * @param {Object} [opts]
   * @param {{ load(wasm: any): Promise<any> }} [opts.runtime] - the BoaRuntime class (else the kernel's provider)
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
      const Runtime = opts.runtime ?? this._kernel?.provider?.("scripting");
      if (!Runtime) {
        throw new Error("NanoVM.scripting: no Boa runtime. Call registerBoaScripting(kernel) from " +
          "@userland-run/nano/boa (with the kernel passed to NanoVM.create), or pass opts.runtime");
      }
      this._boa = await Runtime.load(wasm);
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

  /**
   * Cancel the currently running execution loop. Its servers stop with it: an
   * injected connection in flight settles with what the server sent so far, and
   * virtualServer.injectConnection() refuses new ones until the next run.
   */
  cancelRun() {
    this._runId++;
    this._liveRunId = 0;
    // The cancelled run's servers are gone: a connection in flight ends with
    // what the server sent so far (as a reset one would) instead of waiting
    // forever, and virtual-server refuses new ones.
    const pending = this._pendingConnections;
    if (this._exports && pending) for (let i = pending.length; i-- > 0;) this._resolveConnection(this._exports, pending[i], pending, i);
    // A run parked on a bridged foreign-tier child (see _runBridgedExec): kill it
    // so the run loop wakes up and observes the cancellation.
    this._killBridged();
    this._wake(); // …or one sleeping with every process blocked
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
      // Into the terminal (tty-device.mjs): the owner's line discipline, then
      // a reader in another process; ^C becomes a signal for the foreground group.
      this._ttyInput(bytes);
    } else {
      // Legacy fallback: JS queue (older wasm without the in-VM tty ring).
      this._stdinQueue.push(bytes.slice());
    }
    this._stdinEof = false; // new input cancels a prior EOF
    if (this._stdinWake) this._stdinWake(); // wake a run loop parked on idle stdin
    if (this._serverWake) this._serverWake(); // …or one parked on an idle server
    this._wake(); // …or one sleeping with every process blocked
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
    this._ttyEach((X) => X.vm_stdin_set_interactive?.(this._vmPtr, on ? 1 : 0));
  }

  /** Signal end-of-input on stdin (e.g. Ctrl-D). The next empty read returns EOF. */
  closeStdin() {
    if (this._bridgedStdin) { this._bridgedStdin.closeWrite(); this._bridgedStdin = null; return; }
    this._stdinEof = true;
    if (this._exports) this._ttyEof();
    if (this._stdinWake) this._stdinWake(); // wake a run loop parked on idle stdin
    this._wake();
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
    const X = this._expOf(this._ttyOwner());
    if (!X || !X.term_reset) throw new Error("WASM build lacks terminal exports (rebuild nano.wasm)");
    this._termCols = cols;
    this._termRows = rows;
    X.term_reset(cols, rows);
    this._termEnabled = true;
    this.setInteractiveStdin(true);
    // tty mode (isatty, termios, job control) is a separate switch: setTty(true).
  }

  /**
   * Enable/disable guest tty mode: the std fds are a terminal (isatty, window
   * size, termios with the line discipline, job control), one device shared by
   * every guest process, as on Linux. ^C signals the foreground process group.
   * Persists across runs; each run starts with cooked-mode defaults.
   * @param {boolean} on
   */
  setTty(on = true) {
    this._ttyEnabled = !!on;
    const cols = this._termCols || 80, rows = this._termRows || 25;
    this._ttyEach((X) => X.vm_tty_enable?.(this._vmPtr, on ? 1 : 0, cols, rows));
    this._ttyWin = rows | (cols << 16);
  }

  /** Resize the terminal (grid + guest window size); the foreground process group gets SIGWINCH. */
  termResize(cols, rows) {
    const X = this._expOf(this._ttyOwner());
    this._termCols = cols;
    this._termRows = rows;
    if (X.term_reset) X.term_reset(cols, rows);
    // The window size is the terminal's: every process sees it, the foreground group gets SIGWINCH.
    this._ttyEach((PX) => PX.vm_tty_set_size?.(this._vmPtr, cols, rows));
    this._ttyWin = rows | (cols << 16);
    this._ttySignalFg(28); // SIGWINCH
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
    const owner = this._ttyOwner();
    const X = this._expOf(owner);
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
    const cells = new Uint8Array(this._memOf(owner).buffer, ptr, cols * rows * 8).slice();
    const live = off === 0;
    return {
      cols, rows,
      cursorRow: live ? X.term_cursor_row() : -1,
      cursorCol: live ? X.term_cursor_col() : -1,
      cells, scrollOffset: off, scrollMax,
    };
  }

  /**
   * Write bytes straight into the terminal grid WITHOUT sending them to the
   * guest (front-end local echo, banners). With setTty(true) the guest's line
   * discipline echoes typed input itself.
   * @param {Uint8Array|string} data
   */
  termEcho(data) {
    if (!this._termEnabled) return;
    const owner = this._ttyOwner(), X = this._expOf(owner);
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
    if (bytes.length === 0) return;
    const at = this._ttyScratch(owner, bytes.length);
    new Uint8Array(this._memOf(owner).buffer).set(bytes, at);
    X.term_feed(at, bytes.length);
  }

  /** Guest output from the instance on `memory` (console_write): the terminal grid, then the taps. */
  _consoleWrite(memory, fd, ptr, len) {
    // The terminal owner's grid first, zero-copy when the owner wrote it: the
    // vte parser reads exactly the guest's bytes (escape sequences intact).
    if (this._termEnabled) this._termFeed(memory, ptr, len);
    const bytes = new Uint8Array(memory.buffer, ptr, len).slice();
    // Raw-byte tap: lets a terminal/vte consumer receive undecoded bytes
    // (escape sequences, partial UTF-8) before any lossy string decode.
    if (this._onStdoutBytes) this._onStdoutBytes(fd, bytes);
    const text = (this._textDecoder ??= new TextDecoder()).decode(bytes);
    this._stdout += text;
    if (this._onStdout) this._onStdout(text);
  }

  /** Release the VM: exits its kernel process and drops the wasm instance. */
  destroy() {
    this._parallelShutdown();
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

  // ---- Guest pipes (the host side of pipe fds) ----

  /** Pipe capacity under fork: "instances" (Linux's default): a writer parks while it's full. */
  static PIPE_CAPACITY = 65536;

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
    // Page permissions (one byte per page: the access it denies) live in a Rust
    // static too. Every restore must start from these, not from whatever the
    // previous run unmapped or mprotected (pages mapped here would fault).
    const protLen = X.vm_prot_len?.() ?? 0;
    const prot = protLen ? new Uint8Array(this._memory.buffer, X.vm_prot_ptr(), protLen).slice() : null;

    // The ABI + build that wrote it: the Vm struct follows VM_ABI_VERSION, and
    // the socket/event-loop/block-cache dumps are raw Rust statics of this build.
    const abi = VM_ABI_VERSION;
    const build = nanoWasmVersion(X, this._memory);
    return { abi, build, vmStruct, lowRAM, lowEnd, stackRAM, stackStart, memfs, sockets, evloop, blocks, prot };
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
    // One byte per page of the writer's RAM, which fits in this VM's (checked above).
    let prot = null;
    if (snap.prot?.length) {
      if (!X.vm_prot_restored) fail("this nano.wasm can't restore page permissions");
      if (!(snap.prot instanceof Uint8Array) || snap.prot.length > Math.ceil(snapRam / 4096)) fail(`its page-permission table (${snap.prot.length} bytes) doesn't match its RAM`);
      prot = snap.prot;
    }
    return { sockets, evloop, blocks, prot };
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
    // 1c. Page permissions: the snapshot's, never the previous run's (a run that
    // unmapped pages the snapshot has mapped made the next restore fault). A
    // snapshot without a table (format v2) restores with every page accessible.
    if (X.vm_prot_restored) {
      X.vm_prot_restored(0);
      if (fit.prot) {
        mem.set(fit.prot, X.vm_prot_ptr());
        X.vm_prot_restored(fit.prot.length);
      }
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
    const restoredRoot = MemFS.deserialize(snap.memfs);
    this._kernel.vfs.replaceRootMem(restoredRoot);
    if (!(this._memfs instanceof MountedFs)) this._memfs = restoredRoot; // a facade follows the new root itself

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
  /**
   * The current process's wasm instance exports (the raw ABI in docs/host-api.md).
   * @returns {any}
   */
  get exports() { return this._exports; }
  /** The current process's shared `WebAssembly.Memory`: the Vm struct and guest RAM. */
  get memory() { return this._memory; }
  /** The HTTP bridge to servers listening in the guest (docs/virtual-server.md). */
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
    // A run starts with the root process alone (forked instances of a previous run are dropped).
    if (this._rootProc) {
      this._switchTo(this._rootProc);
      this._procs = [this._rootProc];
      this._rootProc.vforkChild = 0;
      this._rootProc.forkStack = this._forkStack;
      this._rr = 0;
    }
    this._ttyReset(); // the root leads its group and session, in the terminal's foreground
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
      this._ttyWin = (this._termRows || 25) | ((this._termCols || 80) << 16);
    }

    return this._runLoop(maxSteps);
  }

  /**
   * Core execution loop. Runs the VM until exit, fault, snapshot sentinel, or budget exhaustion.
   * While it runs, `_liveRunId` names it: a guest server can only take
   * injected connections then (virtual-server.mjs refuses them otherwise).
   * @param {number} maxSteps - Max instructions to execute
   * @returns {Promise<{exitCode: number, stdout: string, snapshotReady?: boolean}>}
   */
  async _runLoop(maxSteps) {
    const run = this._runLoopBody(maxSteps); // claims its run id before its first await
    const id = this._runId;
    this._liveRunId = id;
    try {
      return await run;
    } finally {
      if (this._liveRunId === id) this._liveRunId = 0;
    }
  }

  async _runLoopBody(maxSteps) {
    const BUDGET = 100_000;
    const maxIter = Math.ceil(maxSteps / BUDGET);
    let serverMode = false;
    let listenFrom = 0; // stdout already checked for a server's "listening" banner
    this._snapshotRequested = false;
    this._idleParks = 0;
    this._idleTick = Infinity;
    this._serverMode = false; // set once a guest server is listening (see get serving)
    this._servingPort = null;
    if (this._kernel && this._process) this._kernel.ports.closeAllFor(this._process.pid);
    const myRunId = ++this._runId;

    for (let iter = 0; iter < maxIter; iter++) {
      if (this._runId !== myRunId) {
        return { exitCode: -1, stdout: this._stdout, cancelled: true };
      }
      // Several guest processes (fork: "instances"): each runs for a turn (_turnOver).
      if (this._procs.length > 1 && this._turnOver()) {
        this._nextProc();
        this._turnStart = performance.now();
      }
      this._checkBridgeFeeds();
      // ^C / ^\ typed since the last turn: to the foreground process group.
      if (this._ttySignals && this._ttySignals.length) {
        if (this._parallelOn() && this._procs.length > 1) await this._quiesce();
        this._ttyDeliverSignals();
      }
      const bp = this._cur;
      if (bp.bridged) {
        if (bp.bridgedCode === undefined) {
          // Nothing else to run: wait for the bridged program (or a tick).
          iter--;
          await this._idleSleep(IDLE_FALLBACK_MS); // its exit wakes it (_wake)
          continue;
        }
        this._exitGuest(bp.bridgedCode);
        bp.bridged = null;
        bp.bridgedCode = undefined;
      }
      const X = this._exports;
      // With `parallel`, the other forked processes run their slices in Workers
      // meanwhile (parallel.mjs); this one's slice is awaited.
      const trap = this._procs.length > 1 && this._parallelOn()
        ? await this._parallelStep(this._cur, BUDGET)
        : this._localStep(this._cur, BUDGET);
      if (this._runId !== myRunId) return { exitCode: -1, stdout: this._stdout, cancelled: true };
      if (trap) {
        // A guest access outside its address space no longer traps (it's a
        // precise SIGSEGV, mem.rs); a trap that looks like one still ends the
        // process with SIGSEGV, as before.
        const e = trap.error ?? Object.assign(new Error(trap.message), { name: trap.name });
        const looksLikeFault = isGuestFault(e) || (trap.name === "RuntimeError" && /out of bounds/i.test(trap.message));
        if (!looksLikeFault) {
          console.error("[nanovm] vm_step threw:", e);
          return { exitCode: -1, stdout: this._stdout };
        }
        const fdv = new DataView(this._memory.buffer);
        fdv.setInt32(this._vmPtr + VM.exit_code, 128 + 11, true); // exit_code
        fdv.setInt32(this._vmPtr + VM.term_sig, 11, true);      // term_sig = SIGSEGV
        fdv.setInt32(this._vmPtr + VM.status, STATUS_FAULT, true);
      }

      const status = vmStatus(X, this._vmPtr);

      if (status === STATUS_FAULT && this._cur !== this._rootProc && !this._forkStack.length) {
        // A forked instance exiting (fork: "instances"): a zombie for its parent.
        // Its SIGCHLD goes into the parent's memory: no slice may be running.
        if (this._parallelOn()) await this._quiesce();
        this._releaseWorker(this._cur);
        this._shmExit(); // its MAP_SHARED stores reach the files
        this._procExit();
        // Progress: the exit may unblock its parent (wait4) or a pipe's other end.
        this._idleParks = 0;
        continue;
      }
      if (status === STATUS_FAULT) {
        // A forked child exiting: record its status, restore the parent, and make
        // the parent's clone() return the child pid. Otherwise it's the real exit.
        if (this._forkStack && this._forkStack.length > 0) {
          this._shmExit(); // the child's MAP_SHARED stores, before the parent's memory returns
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
        // Forked instances still running are dropped with it.
        if (this._parallelOn()) { await this._quiesce(); for (const q of this._procs) if (q !== this._rootProc) this._releaseWorker(q); }
        for (const q of this._procs) this._shmExit(q); // MAP_SHARED stores reach the files
        this._procs = [this._rootProc];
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
        // kill / tkill / tgkill and the terminal ioctls (termios to every process)
        // write into another process's memory: no slice may be running.
        if (this._parallelOn() && this._procs.length > 1) {
          const nr = new DataView(this._memory.buffer).getInt32(X.vm_fs_request_ptr(this._vmPtr) + FS_REQUEST.syscall_nr, true);
          if (nr === 129 || nr === 130 || nr === 131 || nr === 29) await this._quiesce();
        }
        this._processFsRequest();
        // fork: "instances" — the child instance is created here (async).
        if (this._pendingFork) {
          const f = this._pendingFork;
          this._pendingFork = null;
          await this._forkInstance(f);
          this._idleParks = 0;
          iter--;
          continue;
        }
        // A request that can't complete yet: one the host parked (blocking pipe
        // op, wait4, ppoll), a guest sleep / timerfd wait, or — with other
        // processes to run — a read of the idle terminal. Give the other
        // processes their turn; when every one of them is blocked in a row (no
        // process ran guest code or completed a request since), only the host
        // can unblock them: sleep until a host event (_wake), a Worker slice
        // finishing, or the earliest deadline one of them has (_wakeTick).
        const stdinWait = this._blockedOnStdin && this._procs.length > 1;
        if (this._parked || this._blockedOnTimer || stdinWait) {
          this._idleTick = Math.min(this._idleTick, this._wakeTick());
          this._parked = false;
          this._blockedOnTimer = false;
          this._blockedOnStdin = false;
          iter--;
          if (++this._idleParks >= this._procs.length) await this._idleRound();
          continue;
        }
        this._idleParks = 0;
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
          const run = this._runBridgedExec(job, [0, 1, 2].map((fd) => this._fdRead(dvx, fd)));
          if (this._procs.length > 1) {
            // Other processes keep running meanwhile (one may be feeding its
            // stdin); this one sits out until the program exits.
            const bp = this._cur;
            bp.bridged = run.then((code) => { bp.bridgedCode = code; this._wake(); });
          } else {
            this._exitGuest(await run);
          }
        }
        iter--; // FS operations don't consume execution budget
        if (this._blockedOnStdin) {
          // Idle interactive prompt (the only process): sleep until keystrokes
          // arrive (or a short fallback) instead of busy-polling the tty.
          await this._parkStdin();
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
        } else {
          // A steady stream of syscalls: let the host's event loop in now and then.
          const y = this._maybeYield();
          if (y) await y;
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
        if (this._procs.length > 1) {
          // Other processes may be runnable (one may write the pipe this epoll
          // waits on): a blocked process like any other. It re-polls on its next
          // turn (EINTR below; libuv retries with its remaining timeout).
          this._idleTick = Math.min(this._idleTick, timeoutMs < 0 ? SERVER_IDLE_HEARTBEAT_MS : Math.max(1, timeoutMs), this._wakeTick(SERVER_IDLE_HEARTBEAT_MS));
          if (++this._idleParks >= this._procs.length) await this._idleRound();
        } else {
          await this._parkServer(timeoutMs);
        }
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

      // Guest code ran: progress, so blocked processes aren't all stuck.
      this._idleParks = 0;

      // Only the output since the last look (a run's stdout can be megabytes).
      if (!serverMode && this._stdout.length > listenFrom &&
          /listening/i.test(this._stdout.slice(Math.max(0, listenFrom - 9)))) {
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
      listenFrom = this._stdout.length;
      if (serverMode) iter--;

      this._pollConnections();

      const y = this._maybeYield();
      if (y) await y;
    }

    return { exitCode: -1, stdout: this._stdout };
  }

  /**
   * Let the host's event loop run (timers, I/O, input, rendering) once about
   * YIELD_EVERY_MS of guest work has passed since the last time; null when it
   * isn't due, so the hot path awaits nothing. A guest that is busy is never
   * slowed down by a timer: a blocked one sleeps through _idleSleep instead.
   * @returns {Promise<void>|null}
   */
  _maybeYield() {
    const now = performance.now();
    if (now - this._lastYield < YIELD_EVERY_MS) return null;
    this._lastYield = now;
    return this._fastYield();
  }

  /**
   * A macrotask yield that doesn't sleep. `setTimeout(0)` waits about 1 ms in
   * Node and 4 ms when nested in a browser (about 1 s in a hidden tab), which
   * at one per slice halves a busy guest's speed. Node: setImmediate. Browser:
   * MessageChannel, whose `postMessage` isn't throttled, so an actively running
   * guest keeps full speed even when the tab isn't focused.
   */
  _fastYield() {
    if (typeof setImmediate === "function") return new Promise((resolve) => setImmediate(resolve));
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
   * How long the current (blocked) process can sleep before it needs a retry:
   * until its own deadline (a sleep or a timeout ends, a timer fires), at most
   * `cap` (IDLE_FALLBACK_MS), at least 1 ms. A wasm without vm_wake_in_ms: 1 ms.
   * @param {number} [cap]
   */
  _wakeTick(cap = IDLE_FALLBACK_MS) {
    const X = this._exports;
    if (!X.vm_wake_in_ms) return 1;
    const ms = X.vm_wake_in_ms(this._vmPtr);
    return ms >= cap ? cap : ms > 1 ? Math.floor(ms) : 1;
  }

  /**
   * Every process was blocked in a row: sleep for the shortest retry tick one
   * of them asked for (this round's `_idleTick`), unless a host event ends it.
   */
  _idleRound() {
    const ms = this._idleTick;
    this._idleParks = 0;
    this._idleTick = Infinity;
    return this._idleSleep(ms === Infinity ? 1 : ms);
  }

  /**
   * Sleep while no guest process can run: until `ms` passes, a host event that
   * may unblock one (_wake: terminal input, an injected connection, data from
   * a bridged program into a pipe, an inotify event), or a Worker slice
   * finishing (its process may have written what another one waits for).
   */
  _idleSleep(ms) {
    if (this._wakePending || this._pendingConnections.length > 0) {
      this._wakePending = false;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let timer = 0;
      const done = () => { if (this._wakeFn === done) this._wakeFn = null; clearTimeout(timer); resolve(); };
      timer = setTimeout(done, ms);
      this._wakeFn = done;
      for (const q of this._procs || []) if (q.inflight) q.inflight.then(done);
    });
  }

  /** A host event that may unblock a guest process: end an idle sleep now (or the next one). */
  _wake() {
    if (this._wakeFn) this._wakeFn();
    else this._wakePending = true;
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
    this._fdHwmRecompute(dv);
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

  _setA0(dv, value) {
    const o = this._vmPtr + REG(10);
    if ((value | 0) === value) {
      // Almost every result fits 32 bits: two int32 stores, no BigInt.
      dv.setInt32(o, value, true);
      dv.setInt32(o + 4, value >> 31, true);
    } else {
      dv.setBigInt64(o, BigInt(value), true);
    }
  }

  /**
   * Configure the guest's outbound network: `disabled: true` refuses every request; `corsProxyUrl`
   * routes requests through an opt-in proxy, which never gets credentials.
   */
  setNetwork({ corsProxyUrl = null, disabled = false } = {}) {
    this._netDisabled = !!disabled;
    this._netBridge.configure({ corsProxyUrl, disabled });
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

}

// NanoVM's private machinery, by area, in its own modules (each method's `this`
// is the VM). Descriptors, not Object.assign, so getters stay getters.
for (const methods of [fsDispatch, processMethods, guestIoMethods, execBridgeMethods, netDeviceMethods, parallelMethods, ttyMethods, sharedMapMethods, inotifyMethods]) {
  const d = Object.getOwnPropertyDescriptors(methods);
  delete d.constructor;
  Object.defineProperties(NanoVM.prototype, d);
}

export { nanoWasmVersion } from "./vm-constants.mjs";
export { NanoVM, MemFS, serializeSnapshot, deserializeSnapshot };
// The "vm" spawn delegate: this VM as the kernel's BusyBox cross-tier shell.
export { registerVmDelegate, createVmDelegate } from "./vm-delegate.mjs";
