# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

NanoVM is a `#![no_std]` Rust WebAssembly emulator implementing an **RV64 RISC-V Linux userland emulator** targeting BusyBox and Node.js workloads in the browser. The architecture is defined in `.claude/skills/bellard/SKILL.md`.

## Repository Layout

The repo is organized as **one shared kernel + peer runners + apps** (see [`runners/README.md`](runners/README.md)):

- `kernel/` — the shared OS layer (bus IDL, VFS, proc/router, net, caps, services) + `kernel/platform.mjs` (worker-spawn host infra). Its tests live in `kernel/test/`.
- `runners/riscv/` — this emulator: `src/` (Rust), `host/nanovm.mjs` (JS host, registers the `vm` delegate), `images/` (RV64 ELF, Git LFS).
- `runners/node/` — Node.js on the host JS engine (the `node` delegate).
- `runners/wasm/` — wasm32-wasip1 command tier (the `wasm` delegate).
- `runners/boa/` — sandboxed JS: `crate/` (nano-boa → boa.wasm) + `host/boa.mjs`.
- `apps/core/` — upstream tools compiled to wasm (ripgrep, coreutils) that run on `runners/wasm`.
- `integration/` — cross-runner tests (differential-vs-oracle, cross-tier chains).
- `bench/` — cross-runner workload benchmarks.

**Rule:** a runner imports only from `kernel/`; runners never import each other (cross-tier goes through the router + bus + shared VFS). Everything below (`src/…`) is the riscv runner at `runners/riscv/src/…`.

## Build Commands

```bash
make build          # Default: SLIM wasm/nano.wasm (bare emulator, no bundled binaries, no trace)
make build-full     # Legacy all-in-one bundle (busybox + node + devenv; needs prebuilt images)
make build-minimal  # Bare emulator + `trace` feature — what `make test` uses
make devenv         # Build devenv Docker image + extract tarball (slow first time)
make clean          # cargo clean + remove wasm/nano.wasm
make serve          # Build + serve wasm/ on localhost:8080
make demo           # Build + copy WASM to demo + start vite dev server
make test           # Build minimal + run all tests (ELF + MemFS + BusyBox)
make test-devenv    # Build + run all tests including devenv tools (needs a bundled wasm)

# Fast iteration (type-check only, no linking):
cargo check --target wasm32-unknown-unknown

# The npm package @userland-run/nano (root package.json; types/ is generated, not in git):
npm ci --ignore-scripts      # pinned tooling: typescript, publint, attw, esbuild
npm run types                # tools/gen-types.sh → types/*.d.mts from JSDoc
npm run check:package        # pack + publint + attw + strict TS consumer + install smoke
```

## Test Suite

Tests are in `test/` and run via Node.js:

```bash
bash test/run_tests.sh              # Run tests (emulator phases SKIP without wasm/nano.wasm)
bash test/run_tests.sh --strict     # CI mode: an un-allow-listed SKIP fails (NANO_ALLOW_SKIP=<ERE>)
bash test/run_tests.sh --build      # Build test ELFs first (requires cross-compiler)
bash test/run_tests.sh --devenv     # Include devenv tool tests (requires bundled WASM + runners/riscv/images/node)

# Run single ELF test:
node test/run.mjs test/hello.elf

# Run busybox command:
node test/run.mjs runners/riscv/images/busybox --cmd echo Hello

# Run with syscall tracing (needs a `trace` build, e.g. make build-minimal):
node test/run.mjs runners/riscv/images/busybox --trace --cmd ls /tmp

# Shipped-host regression tests (real BusyBox through runners/riscv/host/nanovm.mjs):
node test/test_nanovm_host.mjs
```

**Test phases**: MemFS unit tests (the shipped kernel MemFS, via the `test/memfs.mjs` re-export) → net bridge + kernel + nodert tiers → ELF execution (hello, test_suite, test_rvc, test_memory, test_syscalls, test_float) → BusyBox smoke tests (17 applets, `test/run.mjs` harness) → shipped-host tests (`test/test_nanovm_host.mjs`: fork/exec, pipes, shared fd offsets, path resolution, mmap) → Devenv tool tests (node, tsc, npm, eslint, prettier).

`test/run.mjs` is a single-process CLI harness (no fork/pipes) whose FS-request handler is `test/lib/harness-fs.mjs`; the shipped host's handler is `runners/riscv/host/fs-dispatch.mjs` (installed on `NanoVM`). Keep both in sync when the FS protocol changes. The catalog's conformance runner vendors `harness-fs.mjs` and the files it imports verbatim, so it imports only dependency-free modules (`vectored.mjs`, `utimens.mjs`, `statfs.mjs`).

## Build Configuration

- **Target**: `wasm32-unknown-unknown` — **nightly** toolchain (`rust-toolchain.toml`): the shared-memory build recompiles `core`/`alloc` with `+atomics,+bulk-memory` via build-std (`CARGO_UNSTABLE_BUILD_STD`, set by the Makefile)
- **Crate type**: `cdylib` (produces `.wasm`) + `rlib` (so `cargo test --lib` can run the host-safe `decode`/`types` unit tests)
- **Dependencies**: `vte` (`default-features = false`, no_std) for the in-wasm terminal parser (`term.rs`). No `libm` — `sqrt`/`sqrtf` lower directly to WASM `f64.sqrt`/`f32.sqrt`
- **Release profile**: `opt-level = 3`, `lto = "fat"`, `codegen-units = 1`, `panic = "abort"`, `strip = true` (speed-first, per the Bellard interpreter design)
- **Dev profile**: `opt-level = 1`, `codegen-units = 256` (fast incremental builds)
- **WASM memory**: 1MB stack, 192MB initial, 2GB max, shared + imported (set in `.cargo/config.toml`)
- **Features**: none by default (slim runtime). `busybox` / `node` / `devenv` embed those images into the data section (`demo` = all three, used by `make build-full`); `trace` emits a `debug_log` per syscall (conformance coverage; test builds only); `memcheck` logs out-of-range guest accesses (diagnostic)

## Architecture

### Bellard-Style Monolithic Interpreter

The core design principle is a **single monolithic `exec()` function** with dense dispatch that compiles to WASM `br_table` (jump table). Source code is split across files marked `#[inline(always)]`; fat LTO with `codegen-units = 1` fuses them into one function at compile time.

### Key Architectural Rules (from SKILL.md)

- All VM structs must be `#[repr(C)]` for stable layout
- Hot CPU state lives in **locals inside `exec()`**, not repeated struct reads
- No heap allocation, trait objects, HashMap, or recursion in the CPU hot path
- Cooperative yielding via instruction budget counter
- Syscalls batched through shared memory request/response blocks
- Threading via SharedArrayBuffer + Web Workers; worker entrypoints take `vm_ptr: u32` explicitly

### Source Layout

- `runners/riscv/src/cpu.rs` — Main RV64 interpreter loop (`exec()`) with instruction decode/dispatch
- `runners/riscv/src/decode.rs` — Instruction decode helpers
- `runners/riscv/src/syscall.rs` — Linux syscall dispatch (handles ~50 syscalls for BusyBox + Node.js)
- `runners/riscv/src/mem.rs` — Guest memory access. Guest *instructions* (loads/stores/AMOs/fetch) go through `mem::ea_guest()`: page 0 (when the image leaves it unmapped) and anything past RAM map to an address beyond wasm's 2 GiB maximum, so the access traps and the host turns the trap into SIGSEGV. Syscall-side copies use `mem::ea()`: out-of-range → a static sink (they report EFAULT, never a signal). Either way a guest can never touch the Vm struct / Rust statics. Bulk ops are range-checked and mark self-modifying-code pages
- `runners/riscv/src/elf.rs` — ELF loader (ET_EXEC at its vaddrs, ET_DYN at a load bias; a PT_INTERP interpreter via `vm_load_elf_interp` at the start of the mmap region, AT_BASE; stack with argv/envp/auxv)
- `runners/riscv/src/types.rs` — VM struct layout (ABI 2, 38400 bytes, `#[repr(C)]`, compile-time size assertion)
- `runners/riscv/src/exports.rs` — WASM exports (vm_create, vm_step, vm_load_elf, debug_*, etc.)
- `runners/riscv/src/alloc.rs` — Bump allocator for WASM linear memory
- `runners/riscv/src/host.rs` — Host import declarations (console_write, debug_log, etc.)

### VM Struct Layout (types.rs, ABI 2, 38400 bytes)

The host takes every offset from `vm-layout.generated.mjs`; these are for orientation:
- `0..560` — CPU state (x[32], pc, f[32], fcsr, status, exit_code, budget, fault info)
- `560..592` — brk / process (brk_start, brk_current, pid, ppid, stack_limit)
- `592..25168` — fd_table[MAX_FDS = 1024] (24 bytes each: fd_type, host_fd, dev, flags, fd_flags=FD_CLOEXEC). For FILE/DIR fds the real offset + status flags live on the host's shared open-file description (`memfs.openFiles[host_fd]`), shared by dup/fork. `dev` (FD_DEV_*, set by the host at open) marks a FILE fd on /dev/null, /dev/zero or /dev/(u)random, whose reads and writes Rust answers itself
- `25168..25208` — FsRequest (40 bytes: syscall_nr, fd, args, buf). The request's paths (PATH_MAX 4096, ENAMETOOLONG beyond) are at `vm_fs_path_ptr()` / `vm_fs_path2_ptr()`
- `25208..25232` — FsResponse (24 bytes); `25232` mmap_next_addr
- `25240..25560` — signals, TLS, thread bookkeeping, tty / termios
- `25560..29656` — cwd[CWD_SIZE = 4096]
- `29656..29692` — run state (tid, term_sig, run_status, fd_hwm, ram_base, ram_size, heap_ptr), then the thread area

### FS_PENDING Protocol

When the VM needs filesystem I/O:
1. Rust fills `FsRequest` struct (syscall_nr, fd, path, args)
2. Sets `vm.status = STATUS_FS_PENDING` (6)
3. JS host reads request, processes via MemFS, writes result to `a0` register
4. JS host resets `vm.status = STATUS_OK` (0)
5. VM resumes execution

Path syscalls pass their dirfd in `fd` (AT_FDCWD = -100); the host resolves relative paths against it. Host-only ops beyond the plain syscalls: `SYS_CLOSE` for FILE/DIR/PIPE (the host releases the shared description/pipe when no fd in any live process — current or suspended fork parent — still references it), `SYS_DUP3` (release the fd dup3 replaced), `SYS_FCNTL` (F_SETFL → description flags), `SYS_CHDIR` (validate + canonicalize into `cwd`), `SYS_MMAP` (populate a file-backed mapping), `SYS_CLONE` (serialized fork; also vfork), `SYS_EXECVE` (honors FD_CLOEXEC). The host wraps request handling in try/catch (→ `-EIO`) and range-checks guest buffers (→ `-EFAULT`).

### Host Boundary (JS ↔ WASM)

**WASM exports**: `vm_create`, `vm_step`, `vm_load_elf`, `vm_fs_request_ptr`, `vm_fs_path_ptr`/`vm_fs_path2_ptr`/`vm_fs_path_cap`, `vm_note_host_write` (host wrote guest RAM → invalidate cached code), `vm_reset_blocks`, `vm_ram_ptr`, `vm_ram_size`, `vm_exit_code`, `debug_pc`, `debug_reg`, `debug_status`, `vm_bundled_*`

**WASM imports**: `memory` (SharedArrayBuffer), `console_write(fd, ptr, len)`, `debug_log(val)`, `abort_js()`, `host_random_fill(ptr, len)`, `host_pipe_state(id)`, `host_now_ms()`. The generated tables in docs/host-api.md are authoritative (`node tools/gen-host-api.mjs`).

**ABI**: `vm_abi_version()` must equal `VM_ABI_VERSION` (types.rs); every Vm/FsRequest/FdEntry offset the hosts use comes from `runners/riscv/host/vm-layout.generated.mjs` (`NANO_UPDATE_LAYOUT=1 cargo test --lib vm_layout`). Never hard-code an offset.

### Browser host (`runners/riscv/host/`)

- `runners/riscv/host/nanovm.mjs` — the `NanoVM` class: the public API, wasm setup, the run loop, tty, snapshots (the package's main entry)
- Private machinery mixed into `NanoVM.prototype` (each method's `this` is the VM; only `_` members live there, so the class keeps the whole public surface):
  - `fs-dispatch.mjs` — the FS_PENDING request dispatcher (every forwarded syscall)
  - `processes.mjs` — pipes, processes as wasm instances (`fork: "instances"`), shared fd objects, serialized fork
  - `exec-bridge.mjs` — execve, the cross-tier exec bridge, console output
  - `guest-io.mjs` — the guest fd table, path resolution, sentinel devices, guest strings
- `runners/riscv/host/inotify.mjs` — inotify on the kernel VFS tap: an instance is a pipe read end (reserved ids) holding whole `inotify_event` records, with a phantom writer
- `runners/riscv/host/shared-maps.mjs` — MAP_SHARED file mappings written back (changed pages, within the file's size) at msync / munmap / exec / exit; Rust's SHARED_MAPS table (vm_shared_maps_*) says which ranges still are such mappings
- `runners/riscv/host/tty-device.mjs` — the terminal as one device for every process:
  - the root process's instance owns it (line discipline, VTE grid)
  - readers in other instances get its input handed over
  - termios / window size are copied to every process
  - ^C goes to the foreground process group
  - process groups and sessions live here (setpgid etc., kill(-pgid), TIOCSPGRP)
- `runners/riscv/host/mounted-fs.mjs` — the dispatcher's MemFS surface over a kernel with more mounts than `/` (each path to its mount, EXDEV across mounts, statfs figures); with only `/` the VM uses the root MemFS directly
  - `net-device.mjs` — the `/dev/__net__` network device
- `runners/riscv/host/vm-constants.mjs` — Vm offsets (from `vm-layout.generated.mjs`), fd types, syscall numbers, status codes, the ABI handshake
- `runners/riscv/host/virtual-server.mjs` / `snapshot-format.mjs` — the HTTP injection bridge; snapshot (de)serialization
- `runners/riscv/host/memfs.mjs` — In-memory POSIX filesystem (re-exports the kernel MemFS)

The `@container` alias in the terminal resolves to `runners/riscv/host/`. (The old
`web/demo` React IDE was removed — the terminal web component + the website are its
successors.)
