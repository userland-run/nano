# Changelog

All notable changes to NanoVM are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/). The versioned surface is the JS host API,
the wasm ABI (`vm_abi_version`), the kernel bus IDL (`PROTOCOL_MAJOR`) and the
`nano-syscalls.json` schema.

Release notes are generated from this file: `node tools/version.mjs notes <version>`.

## [Unreleased]

### Added
- The npm package ships `wasm/nano.busybox.wasm` (the runtime with BusyBox built in) next to
  `wasm/nano.wasm` and `wasm/boa.wasm`, so the whole core comes from one package version. Once
  a version is on npm, a page can load the core from jsDelivr instead of hosting copies
  ([docs/embedding.md](docs/embedding.md#loading-the-core-from-a-cdn)).

## [1.0.0-rc.5] - 2026-12-06

### Fixed
- `restoreAndRun()` starts every run from the snapshot's page permissions. A restore used to
  keep the previous run's, so once a run unmapped or `mprotect`ed pages the snapshot has
  mapped (a warm Node's GC does), the next restore died with SIGSEGV (exit 139). Found
  through the website: the SDK's `provision()` and `NodeRuntime` ran once, then every
  further run exited 139 with no output. `snapshot()` now carries the table (`prot`), and
  `serializeSnapshot` writes it as format v3. A snapshot without a table (v2) restores with
  every page accessible.
- A cancelled run's servers stop with it. The listening socket used to outlive `cancelRun()`,
  so a later `virtualServer.injectConnection()` queued on it and never settled (the SDK's
  `startServer().stop()` followed by a request hung). An injection now fails at once while
  no run is live (`no server on port`), and connections in flight at the cancel settle with
  what the server sent so far.

### Changed
- The release asset `busybox-<v>-source.tar.gz` (BusyBox's GPL corresponding source) is
  reproducible: fixed entry order, modes, owners and mtimes (`SOURCE_DATE_EPOCH`), and gzip
  without a name or timestamp. Building it twice gives the same bytes.
- `build/busybox/build.sh` falls back to two mirrors (Alpine distfiles, buildroot sources)
  when busybox.net is unreachable; the pinned sha256 decides which copy is used. The
  1.0.0-rc.4 release build had failed on a busybox.net timeout.

## [1.0.0-rc.4] - 2026-12-03

### Fixed
- Syscalls fail with EFAULT on guest memory the guest itself couldn't access, as Linux does:
  page 0, below the image, PROT_NONE pages, and read-only pages for what the kernel writes.
  They used to check only that a pointer lay in RAM, so `pselect6` with an fd set in page 0
  waited forever instead of failing; the nightly fuzz found it. About 45 pointer arguments
  now say which way they're copied (`mem::user_readable` / `user_writable` / `user_rw`),
  TIOCGWINSZ and TCGETS check theirs at all, readv/writev move the buffers before the first
  bad one (Linux's partial transfer), and sendfile checks its offset before its fds. New
  sysdiff program `efault.c` (139 checks vs Linux).
- `test/lib/harness-fs.mjs` answers `pwrite64` (it returned ENOSYS); the catalog's
  conformance runner, which vendors it, needs it for node.

## [1.0.0-rc.3] - 2026-12-02

### Added
- `test/lib/harness-fs.mjs`: `test/run.mjs`'s single-process FS dispatcher as a module that
  imports only dependency-free files, so the catalog's conformance runner can vendor it
  verbatim. Its helpers read the fd table through the layout, up to 1024 fds (was 64).

### Fixed
- Bundled by esbuild (tsup, esbuild, Vite's dev pre-bundling), a consumer that re-exports
  nano from a package marked `"sideEffects": false`, as the SDK does, got `NanoVM`,
  `Kernel` and the layout constants as `undefined` (1.0.0-rc.2). `vm-delegate.mjs`'s
  `import("./nanovm.mjs")` made esbuild wrap the package's modules in lazy initializers, and
  that re-export never ran them. The import is static now, and `npm run check:package`
  bundles the installed package with esbuild, directly and through such a re-export.

## [1.0.0-rc.2] - 2026-12-01

### Changed
- Node 20.16 or later (was 20): the kernel loads Node's built-ins with
  `process.getBuiltinModule`. Node 20 itself is past its end of life.

### Fixed
- A Vite build of an app that includes NanoVM failed since 0.7.0: "Module format iife does not
  support top-level await" in `vm-worker.mjs`. Vite builds `new Worker(new URL(…))` entries in
  its default IIFE format, and every worker entry (the VM's, the wasm tier's two, nodert's),
  as well as `kernel/platform.mjs` which they all import, awaited at the top level. None does
  now: `platform.mjs` loads Node's built-ins with `process.getBuiltinModule`, so Node 20.16 or
  later is required (`engines`), and `tools/check-deps.mjs` fails on a top-level await in any
  shipped module.

## [1.0.0-rc.1] - 2026-12-01

The first release candidate for 1.0. Its versioned surface (the JS host API, the wasm ABI,
the bus IDL and the `nano-syscalls.json` schema; [docs/stability.md](docs/stability.md)) is
what 1.0 freezes. 1.0.0 follows once the release candidate has soaked: dependents green on
it, and a week of nightly fuzzing with no new crash.

### Added
- riscv-arch-test 3.10.0 (RV64 I, M, A, F, D, C, Zba/Zbb/Zbs, Zicond, Zifencei: 204 tests)
  runs as Linux user programs; every signature equals Linux's (`test/archtest/`, goldens from
  qemu-riscv64, regenerated and compared in CI).

### Fixed
- `fence.i` ends the decoded block, so code stored just before it runs after it. A store
  to the instruction right after `fence.i` used to run the stale instruction.

## [0.8.0] - 2026-12-01

### Changed
- Parallel processes are the default: forked processes run in Workers, on several cores
  (`NanoVM.create({ parallel: false })` or `NANO_PARALLEL=0` turns it off). Four
  CPU-bound background jobs run 4× faster; no shell workload measured more than 5%
  slower. On a page that isn't cross-origin isolated, or if `vm-worker.mjs` can't be
  loaded (a bundler that didn't emit it, a CSP), processes run on the main thread, with
  one warning instead of a hang.

### Added
- The VM sees the kernel's mounts. With `new Kernel({ mounts: { "/mnt": { backend: "mem" } } })`,
  the guest's `/mnt` is the same filesystem the other tiers see; before, the VM saw only the
  root mount. `/proc/mounts` lists the mounts, so `df` works. A rename or hard link across
  mounts fails with EXDEV, as on Linux, so `mv` copies.
- Syscalls `statfs` / `fstatfs` (tmpfs-like figures per mount; pipefs, sockfs and devpts for
  those fds), and `fchown` / `fchownat`, which succeed as they would for root (ownership
  isn't stored). Before, `mv` across a mount printed "can't preserve ownership".

- Process groups and sessions: `setpgid`, `getpgid`, `getsid`, `setsid`, `kill(0)` /
  `kill(-pgid)` / `kill(-1)` across processes, and job control on the terminal
  (`TIOCGPGRP` / `TIOCSPGRP` / `TIOCGSID`). An interactive ash now runs with job
  control.
- futex `WAIT_BITSET` / `WAKE_BITSET`, `CMP_REQUEUE` and `WAKE_OP`, with Linux's
  argument checks. Before, they returned 0 without doing anything.
- `waitid` (P_ALL / P_PID / P_PGID, WEXITED / WNOHANG / WNOWAIT, siginfo) and
  `getrusage` (usage isn't tracked: it reads zero).
- `pselect6`: select on the poll readiness model, blocking like `ppoll`.
- inotify (`inotify_init1`, `inotify_add_watch`, `inotify_rm_watch`) on the kernel VFS:
  create / delete / modify / attrib / close-write / moves with paired cookies /
  delete-self / move-self, across processes. Tools that watch files (`tsc --watch`,
  bundlers, Node's `fs.watch`) get events instead of ENOSYS. The kernel VFS tap now
  says what changed (a third `detail` argument).
- POSIX timers (`timer_create` / `settime` / `gettime` / `getoverrun` / `delete`) on any
  clock, with SI_TIMER siginfo and overruns; 32 per process, not inherited by fork,
  deleted by exec.
- Real clocks: CLOCK_MONOTONIC and BOOTTIME count from the VM's boot and never go
  back, and the CPU-time clocks, `times` and `getrusage` report the host time the
  process actually ran. Before, every clock returned the wall clock, at millisecond
  precision. `rdtime` reads the monotonic clock at 10 MHz (it read 0).
- `sendfile` (from a file into a file, pipe or the console; into a socket it's EINVAL,
  so callers fall back to read / write), `copy_file_range`, and `sendmsg` / `recvmsg`
  on sockets (iovecs; no ancillary data). 139 syscalls in all (110 in 0.7.0).
- MAP_SHARED file mappings write back to their files: the changed pages, within the
  file's size, at `msync` (new), `munmap`, exec and exit (a forked child's too). Before,
  their stores never reached the file. `mmap` checks the fd's access mode (EACCES) and
  that exactly one of MAP_SHARED / MAP_PRIVATE is given (EINVAL).
- `fchdir`, `close_range`, `fallocate` (grow, KEEP_SIZE, punch hole), `flock` and
  `memfd_create`. `flock` locks are shared and exclusive, owned by the open file
  description, with LOCK_NB and blocking waits across processes.
- `FIONREAD` reports a terminal's, a pipe's or a file's readable bytes. It always
  reported 0.

### Fixed
- The terminal is one device shared by every guest process, as on Linux. Before, each
  forked process had its own copy:
  - `stty -echo` or `stty raw` in one process didn't reach the next
    (`stty -echo; read pw` echoed the password, and `stty raw` hung the reader).
  - Keystrokes went to whichever process was current.
  - ^C signalled one process. Now it reaches the foreground process group, so a
    script's own trap runs and a script without one ends.
  - The terminal grid showed only the current process's output.
  - An exec dropped typed-ahead input.
  - The window size and SIGWINCH reached one process.
- `wait4` ignored its options: WNOHANG was read from whatever an earlier request
  left behind, so a non-blocking wait could block. It now honors WNOHANG and rejects
  unknown options with EINVAL. `wait4(0)` and `wait4(-pgid)` wait for that process
  group, not for any child.
- `poll` on pipes waits. With nothing ready it returned 0 at once, even with no timeout,
  so a `while read` loop over a pipe ended early whenever it outran its writer:
  `(echo a; sleep 1; echo b) | while read l; ...` saw only `a`. Parallel processes hit
  it all the time. It now blocks until an fd is ready, the timeout passes or a signal
  arrives, while the other processes run.
- Parallel processes: the pipe-state table Workers read is rewritten under a seqlock,
  and a pipe it doesn't list yet reads as open, not as "no writer left" (EOF).
- ^C echoes as `^C`, as on Linux; the shell starts the new line. Before, it was
  followed by a blank line.
- Kernel VFS: each mount has its own `st_dev`. Inode numbers are per mount, so two files
  on different mounts could look identical (`[ a -ef b ]`, `cp`'s same-file check).
- Kernel VFS: a mountpoint is a directory in the mount above it, so it shows in a listing
  of its parent.
- Kernel VFS: a path that leaves a mount through ".." (`/mnt/d/../../tmp/x`) resolves; it
  failed with ENOENT.

## [0.7.0] - 2026-11-30

### Added
- Parallel processes (Stage B), opt-in: with `NanoVM.create({ parallel: true })` or
  `NANO_PARALLEL=1`, forked processes run in Workers, on several cores. Four CPU-bound
  background jobs run 4× faster and a CPU-heavy pipeline 1.5× faster. The process `run()`
  started stays on the main thread, and so does every piece of host state.
  docs/concurrency.md describes the design and the spike that gated it.

### Fixed
- A guest command that execs a foreign-tier program (a wasm app) with a pipe as stdin got
  only what was buffered when it started. `(echo a; sleep 1; echo b) | app` gave the app
  "a" alone. The pipe now streams into the program until the last writer closes, and the
  run loop keeps serving the other processes while the program runs. The loop used to block
  on it, so a writer that hadn't finished never could.
- Concurrent processes could share a pipe: each forked instance started with a copy of its
  parent's pipe-id counter, so two subshells that each created a pipe got the same id and
  shared one host buffer. For example `(seq 2000 | wc -l) & (seq 3000 | wc -l) & wait`
  printed 4998 and 2. Each pid now allocates pipe ids from its own range. Affects 0.5.0 and
  0.6.0, where concurrent processes are the default.

## [0.6.0] - 2026-11-30

### Breaking
- **wasm ABI 2** (`vm_abi_version()` = 2). The host refuses an ABI 1 `nano.wasm`, and a
  wasm without the handshake, which 0.4 still accepted with a warning. Use the host and the
  wasm from the same release; a host that drives `nano.wasm` itself takes the new offsets
  from `@userland-run/nano/layout` (or the release asset `vm-layout.mjs`). ABI 1 snapshots
  don't restore.
  - The fd table holds 1024 descriptors (64 before), so the RLIMIT_NOFILE nano reports
    (1024) is real. A program could open only 64 files at once.
  - The working directory holds a PATH_MAX path: `chdir` into a path of 256 bytes or more
    failed with ENAMETOOLONG.
  - Dead fields are gone: the reserved mmap table, the debug pc ring, `fd_count` /
    `fd_configs`, and FsRequest's 255-byte `path` / `path2` copies. The request's paths
    are only at `vm_fs_path_ptr()` / `vm_fs_path2_ptr()`.
  - The layout adds `CWD_SIZE`; the Vm struct is 38400 bytes.

## [0.5.0] - 2026-11-30

### Breaking
What to change when upgrading from 0.4 (details below):
- **Fork mode.** Concurrent processes are the default. For the old one-at-a-time
  behavior, pass `NanoVM.create({ fork: "serialized" })`.
- **Boa scripting.** `vm.scripting()` / `vm.script()` need Boa from the kernel: call
  `registerBoaScripting(kernel)` (from `@userland-run/nano/boa`) and pass that kernel to
  `NanoVM.create`, or pass `{ runtime: BoaRuntime }`.
- **The vm delegate moved.** `registerVmDelegate` / `createVmDelegate` are exported from
  `@userland-run/nano`, not from `@userland-run/nano/runners/node`.
- **Frozen constants.** `ERRNO`, `NS`, `ST` and `NATIVE_APPLETS` are frozen.
  `KernelOptions.mounts` types only `"mem"` mounts (`"opfs"` / `"cas"` always threw).
- **Guest behavior, now as on Linux:**
  - page permissions are enforced: writing read-only memory, executing non-executable
    memory or touching unmapped memory raises SIGSEGV
  - nodert's `dns` no longer resolves a host name to itself
  - tar archives keep their file modes

### Added
- Page permissions (WS-3c): guest loads, stores and instruction fetches obey
  `mmap`/`mprotect` `PROT_*` and the ELF segment flags. Unmapped pages (after `munmap`, a
  shrinking `brk`, below the image) fault too. A violation raises SIGSEGV, like Linux.
  The SIGSEGV is precise: a guest handler runs with `si_addr` and SEGV_MAPERR or
  SEGV_ACCERR, and can fix the page and resume the faulting instruction. That's what Go's
  nil-pointer panics and V8's wasm trap handler rely on. A null-pointer fault used to be
  a wasm trap that killed the process even with a handler. The emulator's divergence
  registry is now empty: the syscall differential matches Linux on all 328 checks. The
  cost is within noise: guest MIPS +2% on the benchmarks. New exports `vm_prot_ptr` /
  `vm_prot_len` / `vm_prot_restored` let a serialized fork save the table.
- Persistence: `vm.persist(path)` / `kernel.vfs.persist(path)` keeps a directory across
  reloads in the Origin Private File System (or any `FileSystemDirectoryHandle`). The
  saved copy loads into the shared VFS, so every tier sees it, and changes are written
  back after a quiet period, as whole-directory images in two alternating CRC-checked
  slots, so a torn write never loses the last good copy. `MemFS.serializeSubtree` /
  `graftSubtree`; docs/persistence.md.
- `docs/js-api.md`, the JS host API reference, generated from the JSDoc by
  `tools/gen-js-api.mjs`: every export of every entry point, and every public member of
  the exported classes. CI checks that it's current and that nothing exported is
  undocumented. Plumbing the runners share is tagged `@internal`.
- Concurrent guest processes (the default, see Changed): every fork is a new wasm instance
  and a scheduler runs them in turn.
  - Pipes are bounded (64 KiB) and block; `wait4` waits for a running child; signals
    interrupt a blocked call.
  - `yes | head -1` terminates, and fork+exec is about 17× faster.
  - A fork copies only non-zero pages: about 12.7 MiB RSS per forked shell.
  - Processes holding sockets still fork serialized. See `docs/concurrency.md`.
- `vm_interrupt_pending` export.
- nodert:
  - `crypto`: md5, sha384 and sha512 (hashes and HMACs)
  - `vm`: `createContext` / `runInContext` / `runInNewContext` / `isContext`, as a
    sandbox scope; a top-level `var` stays local (DIV-VM-CONTEXT)
  - `process.stdin` reads the process's stdin pipe
  - `spawnSync` / `execFileSync` `input` reaches node, wasm and kernel-applet children
  - `http.request` / `https.request` / `get` to an outside host go through the kernel fetch
    bridge (the host's `fetch`, under the process's fetch policy), binary bodies included.
    They used to reach the in-kernel loopback and fail with ECONNREFUSED. A loopback host
    still uses the net loopback. `https` defaults to `https:` / 443; URL objects and the
    `(url, options, cb)` form work; responses support `pipe` / `resume`.
  - honest errors instead of fakes:
    - `tls.connect` to an outside host fails with ERR_NODE_HOST_UNSUPPORTED (DIV-TLS-RAW)
    - `dns` answers localhost and IP literals, and ENOTFOUND for other names, which used
      to be echoed back as their own "address" (DIV-DNS)
    - a `dgram` send reports that UDP isn't available (DIV-DGRAM)
- Bus protocol 1.1: `fs.fstat` (stat an open fd, even after an unlink) and `fs.copyfile`
  (with `COPYFILE_EXCL`) answer now; they returned ENOSYS. The opcodes that still have no
  handler are marked reserved.
- `SpawnRouter.addRule(rule)`: a runner adds a routing rule (consulted after pins, before
  the defaults) instead of wrapping `route()`. The wasm runner's `*.wasm` rule uses it, and
  its unregister now removes the rule too.

### Fixed
- `loadTar` / `loadTarGz` (MemFS, `vm.loadTarGz`):
  - they kept only a file's executable bit and no mtimes; permission bits and mtimes
    now come from the archive, for directories too
  - a hardlink entry became an empty regular file; it's a hard link now
  - pax headers were ignored (long paths, linkpaths, sub-second mtimes, sizes); they're
    read now, and GNU base-256 sizes too
  - device and FIFO entries became regular files; they're skipped
  - a `../` entry created a directory literally named `..`; paths are normalized under
    the root
- `C.LUI` and `C.SLLI` with rd = x0 raised SIGILL. The RVC spec makes them HINTs, which
  execute as no-ops. Found by checking all 49,152 compressed encodings against GNU
  binutils (`test/isa/rvc-golden.bin`).
- nodert `crypto.randomBytes` / `randomFillSync` over 64 KiB threw: they fill in chunks
  now. `randomInt` uses the CSPRNG without modulo bias, instead of `Math.random`.
- `zlib` brotli under a Node host failed with "needs the wasm backend": the service took
  the browser stream branch because Node has `CompressionStream` too.
- CAS objects are copy-on-write. A write, truncate, chmod or utimes through a
  `node_modules` hard link gives that path its own copy, and the shared object and the other
  links stay intact. Before, patching one package's file changed it everywhere, and
  `CasStore.link` with a mode chmodded the shared inode. Modifying an object inside the
  store itself is EROFS, and executables are linked as copies with their own mode.
- Spawning the kernel-applet and wasm-app tiers checked capabilities (`spawn.kernel`,
  `spawn.wasm-app`) that no profile grants. They need their engine's: `spawn.vm` and
  `spawn.wasm` (`spawnCapFor`).
- `open()` returns the lowest free fd, including 0–2. The host allocated from 3, so a
  background job (`cmd &`, whose stdin ash reopens as fd 0) failed with
  `can't open '/dev/null'`.
- Signals the host raises during a syscall (SIGPIPE, SIGCHLD, another process's kill) are
  delivered before the guest runs again, instead of after its next budget slice.
- LR/SC: an SC succeeds only on the address of a standing LR reservation, and every SC
  consumes it; an ecall clears it. SC used to always succeed. riscv-tests ISA conformance is
  now 152/152.

### Security
- Kernel-native applets (`cat`, `head`, `tail`, `wc`, `ls`, …) read files with no
  capability check, straight from the root MemFS. A process confined to fs scopes could run
  `cat` on any file. They now read through the kernel VFS, honoring mounts, with the
  spawner's capabilities (narrowed by any it requests).

### Changed
- Concurrent guest processes are the default: every fork is a new wasm instance (Stage A).
  `NanoVM.create({ fork: "serialized" })` or `NANO_FORK=serialized` keeps the one-at-a-time
  model, which uses less memory. The full strict suite passes in both modes.
- `runners/riscv/host/nanovm.mjs` is split: its private machinery moved to `processes.mjs`,
  `exec-bridge.mjs`, `guest-io.mjs` and `net-device.mjs`, mixed into `NanoVM.prototype` like
  `fs-dispatch.mjs` (2,951 → 1,939 lines). The public API is unchanged; `cwd()` now declares
  `string` and `memory` `WebAssembly.Memory`.
- The weekly bench job gates on `bench/baseline.json` (recorded on the CI runner): a
  benchmark more than 35% below its baseline guest MIPS fails. Where no instructions are
  counted, it still compares the slowdown.
- `KernelOptions.mounts` types only `"mem"` mounts: `"opfs"` and `"cas"` always threw
  ENOSYS. The error now points at `kernel.vfs.persist()`.
- `ERRNO`, `NS`, `ST` and `NATIVE_APPLETS` are frozen.
- The "vm" spawn delegate (BusyBox as the kernel's cross-tier shell) moved from the node
  runner to the riscv host. `registerVmDelegate` / `createVmDelegate` are exported
  from `@userland-run/nano`, not `@userland-run/nano/runners/node`, and `createVmDelegate`
  no longer needs `{ NanoVM }`. The shell-word helpers both "vm" delegates share are in
  `kernel/proc/sh-lite.mjs`.
- The dependency rule is checked: `tools/check-deps.mjs` (a suite phase and a CI step)
  fails when a runner imports another runner or the kernel imports a runner. The
  cross-runner tests moved to `integration/`: signals-across-tiers, execve-bridge,
  boa-vm, the CAS ↔ nodert cases, and a new node → wasm spawn test.
- `NanoVM.scripting()` / `script()` take Boa from the kernel's "scripting" provider: call
  `registerBoaScripting(kernel)` (from `@userland-run/nano/boa`) and pass that kernel to
  `NanoVM.create`, or pass `{ runtime: BoaRuntime }`. NanoVM no longer imports the Boa
  runner, which removes the last exception to the dependency rule. New:
  `Kernel.provide()` / `provider()`.
- The devenv and node-riscv images pin every input:
  - base images by digest
  - the Node.js and Linux source tarballs by sha256
  - musl-cross-make by commit
  - the devenv npm tools by version; TypeScript stays on 6.x, since 7.x is native and can't
    run in the guest
- Issue and pull-request templates and CODEOWNERS.

### Removed
- `@anthropic-ai/claude-code` from the devenv image.
- Dead files: the nodert bootstrap spike's tracer (its findings moved to
  `runners/node/docs/`), `test/find_*.py`, `test/serve.py`, `test/test.html` (superseded by
  the browser e2e) and `.gitkeep` placeholders.

## [0.4.0] - 2026-11-29

### Added
- npm package `@userland-run/nano`: `NanoVM` plus `./kernel`, `./runners/node`,
  `./runners/wasm`, `./boa` and `./wasm/*`. It ships TypeScript declarations generated from
  the JSDoc and is checked in CI with publint, attw, a strict TypeScript consumer and an
  install smoke test.
- wasm ABI handshake: `vm_abi_version()` (ABI 1) and `vm_version_ptr/len`. The host refuses a
  mismatched `nano.wasm`. Every struct offset comes from `vm-layout.generated.mjs`, which is
  generated from `types.rs`. It is published as `@userland-run/nano/layout` and as the release
  asset `vm-layout.mjs`.
- POSIX signals: real `rt_sigframe`/`ucontext`, `sa_mask`, `SA_NODEFER`, `SA_RESETHAND`,
  `SA_ONSTACK`, `SA_RESTART`, `sigaltstack`, `rt_sigsuspend`, `rt_sigtimedwait`,
  `setitimer`/`alarm`, SIGCHLD on child exit, SIGPIPE, and handlers for SIGSEGV, SIGILL and
  SIGTRAP.
- Memory faults: null-pointer and wild guest accesses raise SIGSEGV (exit 139).
- Dynamically linked programs (`PT_INTERP`, `AT_BASE`): Alpine's musl userland runs, `apk`
  included.
- `execve` runs `#!` scripts.
- Syscalls:
  - files: `ftruncate`, `truncate`, `linkat`, `symlinkat`, `fchmod`, a real `utimensat`
  - processes: real pids, `kill`/`tkill`/`tgkill` routing, `socketpair`, `madvise`,
    `sigpending`
  - waiting: blocking `timerfd`, real `nanosleep`/`clock_nanosleep`
  - readiness: `ppoll`/`epoll` for pipes
- Zba/Zbb/Zbs/Zicond, reported in `/proc/cpuinfo`.
- WASI preview1 on the wasm tier passes the official wasi-testsuite (72/72): per-fd rights,
  path and symlink semantics, nanosecond timestamps.
- MemFS: Linux path-walk semantics (`..`, ELOOP, ENOTDIR, trailing slash), enforced access
  modes, `O_APPEND`, nanosecond mtime/atime, `utimens`.
- nodert:
  - `fs`: streams, `FileHandle`, `opendir`, `cp`
  - async `zlib`, `crc32`
  - `util.isDeepStrictEqual`
- Signals reach every tier. SIGKILL settles `runNode`/`runWasm`, and the VM delegates
  signals to the guest.
- `registerLazyFile` (fetch a file on first access) and binary-safe
  `VirtualServer.injectConnection`, both formerly SDK-only.
- `/proc/version`. `uname` and `/proc/version_signature` report the build's version.
- Test program:
  - riscv-tests ISA conformance (151/152)
  - a syscall differential against qemu-user (309 rows, 3 registered divergences)
  - MemFS vs Linux `fs` (0 divergences)
  - browser e2e on Chromium, Firefox and WebKit
  - seeded fuzzers
  - coverage ratchets
  - status-hub mapping for every suite

### Changed
- The BusyBox guest image is built from source by `build/busybox/` (1.36.1, defconfig +
  static, Alpine 3.21 toolchain pinned by digest), reproducibly. Each release attaches its
  GPL corresponding source. The applet set and behavior are unchanged.
- Floating point is IEEE-correct: static and dynamic rounding modes, a fused `fma`, `fflags`,
  canonical NaNs and saturating conversions.
- A crashing guest exits by signal (128 + signum) instead of 0.
- Illegal encodings raise SIGILL instead of executing as other instructions.
- Guest randomness (`getrandom`, `AT_RANDOM`, `/dev/urandom`) comes from the host CSPRNG.
- Host import `emscripten_date_now` is renamed `host_now_ms`; the host still provides the old
  name. `vm_status` replaces `debug_status`, which remains as an alias.
- Snapshot format v2 records the ABI and build and keeps file timestamps. Restore refuses a
  snapshot that doesn't fit the VM before writing anything; v1 snapshots still load.
- One errno table (`kernel/errno.mjs`) everywhere. Every Linux errno that WASI shares now
  maps to its WASI number instead of EIO.
- The syscall manifest (`nano-syscalls.json`) and the host API tables in `docs/host-api.md`
  are generated from the Rust sources.
- The toolchain is pinned (`nightly-2026-02-17`), lockfiles are committed, and `wasm/*.wasm`
  are build outputs, no longer tracked.

### Fixed
- Self-modifying code invalidates only the blocks decoded from the written pages, instead of
  flushing the whole decoded-block cache on any write to a code page. After a warm snapshot
  restore, writes to restored code are detected again.
- WASI `fd_readdir` treats its cookie as a u64: a cookie of -1 threw out of the shim.
- brk/mmap/mremap: bounded regions, no stale memory on growth, no mmap into the stack.
- The virtual server recycles connection slots, streams large requests and bounds its
  backlog. A request over 32 KB used to overwrite the wasm heap.
- `execve` validates the new image before the point of no return.
- Vectored I/O and guest loops are bounded (IOV_MAX, nfds).
- Pipes report EAGAIN and EPIPE correctly, and `F_SETFL` on one end no longer changes the
  other.
- `symlink(2)` no longer clobbers an existing entry. A tar archive can no longer hang the
  loader.
- Many nodert `fs` and `Buffer` fidelity fixes, found by a builtins differential corpus.
- An idle nodert event loop sleeps instead of spinning.
- The sqlite/DuckDB service reports statement errors and binds parameters.

### Security
- Closed kernel capability bypasses:
  - `..` and symlink escapes from fs scopes
  - cross-process fds and pipes
  - unchecked `proc.kill` and `net.fetch_open_raw`
  - `fs.open` with write flags under read-only caps
  - caps not inherited by child processes
- The host is hardened against guests: guest buffers are range-checked (EFAULT), request
  handling is wrapped (EIO), and signal numbers can no longer abort the wasm.
- Boa sandbox limits are on by default. The fetch bridge follows redirects hop by hop, and
  its CORS proxy is opt-in and strips credentials.
- The wasm module cache is keyed by SHA-256 instead of FNV-32.

### Removed
- Ten exports nothing used, the legacy `vm_bundled_elf_*` aliases, and the duplicate RVC
  fast path in the interpreter.

## [0.3.0] - 2026-10-11

### Added
- The guest shell runs wasm-tier apps: `execve` bridges to wasm32-wasip1 programs.
- Full WASI preview1 surface on the wasm tier.
- `exifstrip`: lossless photo-metadata removal as a wasm32-wasip1 core app.

### Fixed
- nodert no longer passes `process`, `Buffer` or `console` as CommonJS wrapper parameters.

## [0.2.2] - 2026-10-11

### Fixed
- Fork-inherited sockets stay alive when a child closes them (httpd).
- SharedArrayBuffer-backed bytes are copied before `TextDecoder.decode` (browser host engine).

## [0.2.1] - 2026-10-11

### Added
- The repository is one shared kernel plus peer runners: riscv, node (nodert), wasm, boa.
- nodert runs Node.js programs on the host JS engine:
  - streams, net/http, crypto, ESM, `worker_threads`, `child_process`
  - the real TypeScript compiler and opencode
- The wasm tier runs wasip1 apps as kernel processes, with a module cache and inspection.
- Kernel-native applets, difftested against BusyBox.
- `apps/core`: ripgrep and Photon as wasm32-wasip1 apps.

### Fixed
- File-descriptor offset sharing, fork/exec, path handling and host robustness.

## [0.2.0] - 2026-06-30

### Added
- Boa scripting layer (`boa.wasm` + loader + bridge).
- Host-fetch network bridge through the `/dev/__net__` sentinel.
- Catalog integration: install and run busybox, node and the toolchain from the guest VFS.
- `snapshotApp` for generic warm snapshots.
- Release artifacts for the publish pipeline: `nano.min.wasm`, `nano.trace.wasm`,
  `nano.busybox.wasm`, `boa.wasm`, `nano-syscalls.json`.
- `pwrite64`, `pwritev`, `riscv_flush_icache`, `io_uring_setup` (ENOSYS).
- Terminal scrollback ring and a scroll-aware viewport snapshot.

### Changed
- `nano.wasm` is slim by default: node and devenv come from the catalog.
- The node image is built with small-icu.

## [0.1.0] - 2026-02-24

### Added
- First release: an RV64GC Linux userland emulator compiled to WebAssembly. It runs BusyBox
  and Node.js in the browser, with an in-memory filesystem and snapshots.

[Unreleased]: https://github.com/userland-run/nano/compare/v1.0.0-rc.1...HEAD
[1.0.0-rc.1]: https://github.com/userland-run/nano/compare/v0.8.0...v1.0.0-rc.1
[0.8.0]: https://github.com/userland-run/nano/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/userland-run/nano/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/userland-run/nano/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/userland-run/nano/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/userland-run/nano/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/userland-run/nano/compare/v0.2.2...v0.3.0
[0.2.2]: https://github.com/userland-run/nano/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/userland-run/nano/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/userland-run/nano/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/userland-run/nano/releases/tag/v0.1.0
