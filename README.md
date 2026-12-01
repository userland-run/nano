# NanoVM

A RISC-V Linux userland emulator compiled to WebAssembly. Runs BusyBox, Node.js, and the full npm/TypeScript toolchain entirely in the browser — no server required.

> 📚 **Documentation lives at <https://userland.run/docs/>.** This README is a quick orientation; the
> hosted docs cover the CLI/JS API, syscalls, host API, architecture, build, and the full SDK reference.
> NanoVM is the emulator core of **[userland.run](https://userland.run)** — most users consume it through
> the [SDK](https://github.com/userland-run/sdk), the [terminal](https://github.com/userland-run/terminal)
> web component, and the [app catalog](https://github.com/userland-run/catalog) (see
> [Part of userland.run](#part-of-userlandrun) below).

## What it does

NanoVM emulates an RV64GC RISC-V CPU (plus the Zba/Zbb/Zbs/Zicond bit-manipulation extensions) with
110 Linux syscalls — the authoritative list is generated from the code into
[`wasm/nano-syscalls.json`](wasm/nano-syscalls.json) and checked against [docs/syscalls.md](docs/syscalls.md) in CI — enough to run:

- **BusyBox** — echo, cat, ls, sort, grep, head, tail, and more
- **Node.js v25** — full runtime with `require()`, fs, path, crypto, http, streams, Buffer, EventEmitter, async/await
- **npm toolchain** — TypeScript compiler, ESLint, Prettier
- **Dynamically linked programs** — PIE executables with a `PT_INTERP` interpreter, e.g. Alpine Linux's
  musl userland (its busybox, `apk`) loaded through `ld-musl`

Everything runs inside a single WASM module. The emulator handles memory management (brk/mmap), file I/O (via an in-memory POSIX filesystem), sockets, epoll, timerfds, futex-based threading, POSIX signals with real signal frames, `#!` scripts, and static or dynamic ELF loading. Floating point follows IEEE 754 exactly — every rounding mode, accumulated exception flags, a fused multiply-add — and a crash ends the guest with the right signal status (SIGILL → 132, a null-pointer dereference → SIGSEGV 139), as on Linux.

The default build is **slim** (~2.3 MB, a bare emulator with no bundled binaries): BusyBox, Node.js, and
the dev tools are not embedded — they install on demand from the signed
[app catalog](https://github.com/userland-run/catalog) into the guest VFS at runtime. A fully-bundled
build (`make build-full`, ~68 MB) embeds BusyBox + Node.js + devenv for offline use.

## Quick start

Prerequisites: `rustup` (the pinned nightly in `rust-toolchain.toml` installs itself; or run
`bash .github/scripts/install-toolchain.sh`), Node.js 20+, and Git LFS for the guest images
(`git lfs pull`). `wasm/*.wasm` are build outputs, not checked in — released copies are attached to
each [GitHub Release](https://github.com/userland-run/nano/releases).

```bash
# Build the WASM module (~2.3MB slim default, no bundled binaries)
make build

# Run the test suite (builds the trace-enabled emulator first)
make test

# Run a BusyBox command
node test/run.mjs runners/riscv/images/busybox --cmd echo "Hello from RISC-V"

# Run a Node.js script
node test/run.mjs runners/riscv/images/node --cmd node -e "console.log(process.arch)"
```

## Embedding: the npm package

The repo is the npm package **`@userland-run/nano`**: ESM with TypeScript declarations, Node.js 20+
or a cross-origin-isolated browser ([browser support](docs/browser-support.md)). Each
[release](https://github.com/userland-run/nano/releases) attaches the package tarball:

```bash
npm install https://github.com/userland-run/nano/releases/download/v0.4.0/userland-run-nano-0.4.0.tgz
```

(npm registry publishing follows.) `npm pack` builds the same tarball from a checkout, and
`npm run check:package` checks it the way a consumer sees it.

| Import | Contents |
|---|---|
| `@userland-run/nano` | `NanoVM`, the RISC-V emulator host, plus `MemFS` and snapshot (de)serialization |
| `@userland-run/nano/kernel` | the shared kernel: `Kernel`, VFS, bus, capabilities, services; the IDL types |
| `@userland-run/nano/runners/node` | `runNode`: Node.js programs on the host JS engine |
| `@userland-run/nano/runners/wasm` | `runWasm`: wasm32-wasip1 programs |
| `@userland-run/nano/boa` | `BoaRuntime`: sandboxed JavaScript |
| `@userland-run/nano/wasm/{nano.wasm,boa.wasm,nano-syscalls.json}` | the runtimes and the syscall manifest |

```js
import { readFileSync } from "node:fs";
import { NanoVM } from "@userland-run/nano";

const wasm = readFileSync(new URL(import.meta.resolve("@userland-run/nano/wasm/nano.wasm")));
const vm = await NanoVM.create({ wasm });
vm.addFile("/bin/busybox", readFileSync("busybox"), 0o755); // guest images aren't in the package
const { exitCode, stdout } = await vm.run("echo hello");
```

The guest images (BusyBox, the Node.js ELF) are not in the package: take them from a
[release](https://github.com/userland-run/nano/releases) or install apps from the catalog.

## Architecture

NanoVM follows Fabrice Bellard's approach to high-performance WASM interpreters:

- **Monolithic `exec()` function** — Dense dispatch compiles to WASM `br_table` (O(1) jump tables). Source code is split across files with `#[inline(always)]`; fat LTO fuses everything into a single function.
- **`#![no_std]` Rust** — No standard library, no heap allocation in the hot path. One crate dependency (`vte`, the no_std terminal parser); math like `sqrt` lowers straight to WASM opcodes, and the FP and integer semantics live in host-testable modules (`fpu.rs`, `alu.rs`).
- **Small host boundary** — 6 function imports plus the shared memory; 84 exports, versioned (`vm_abi_version`; the JS layout is generated from the Rust struct). Filesystem I/O goes through a shared-memory protocol, not per-instruction callbacks.
- **Cooperative threading** — clone/futex-based multithreading with context switching at syscall boundaries.

The WASM binary is ~2.3MB for the slim default (no bundled binaries), or ~68MB with BusyBox + Node.js + devenv embedded (`make build-full`).

## Project structure

One shared kernel + peer runners + apps (see [`runners/README.md`](runners/README.md)):

```
kernel/             Shared OS layer: bus IDL, VFS, proc/router, net, caps, services, platform.mjs
runners/
├── riscv/          This emulator
│   ├── src/        RV64GC interpreter — cpu/decode/syscall/mem/elf/types/exports/alloc/host/lib .rs
│   ├── host/       nanovm.mjs (browser wrapper: WASM + MemFS + virtual server) + memfs.mjs
│   └── images/     RISC-V ELF binaries (busybox, node — Git LFS)
├── node/           Node.js on the host JS engine (the `node` delegate)
├── wasm/           wasm32-wasip1 command tier (the `wasm` delegate)
└── boa/            Sandboxed JS: crate/ (nano-boa → boa.wasm) + host/boa.mjs
apps/core/          Tools compiled to wasm32-wasip1 that run on runners/wasm (rg, photon, exifstrip)
integration/        Cross-runner tests (differential-vs-oracle, cross-tier chains)
bench/              Cross-runner workload benchmarks
test/               The test orchestrator (run_tests.sh), ELF harness and suites
├── isa/            The official riscv-tests suites, built for a Linux user hart
├── archtest/       riscv-arch-test signatures, against Linux's
└── sysdiff/        Syscall differential: freestanding programs vs real Linux (qemu-user)
tools/              Manifest generator, coverage report + ratchet, status-hub converters
build/              Devenv Docker build scripts
```

A runner imports only from `kernel/` — never another runner (cross-tier goes through the router + bus + shared VFS).

## Documentation

**Full, hosted documentation: <https://userland.run/docs/>** — getting started, CLI & JS API,
syscalls, host API, networking, architecture, performance, build, and the complete SDK reference.

The source pages also live in this repo under `docs/`:

- [Architecture](docs/architecture.md) — The platform: kernel + peer runners (riscv/node/wasm/boa) + apps, and the dependency rule
- [RISC-V Runner](docs/riscv-runner.md) — Emulator internals: interpreter, memory layout, VM struct, threading, source map
- [Syscalls](docs/syscalls.md) — Complete syscall reference with handling modes
- [Host API](docs/host-api.md) — WASM imports/exports and FS_PENDING protocol
- [Virtual Server](docs/virtual-server.md) — HTTP request injection for the preview iframe
- [Build Guide](docs/build.md) — Build targets, feature flags, testing, devenv setup
- [Embedding](docs/embedding.md) — Using NanoVM in your own project: what you need, the smallest program, the API by area
- [Trust Model](docs/trust-model.md) — What each tier isolates, and which tier to use for untrusted code
- [Stability](docs/stability.md) — What the version number promises (host API, wasm ABI, bus IDL, syscall manifest)
- [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Release checklist](docs/release-checklist.md)

## Part of userland.run

NanoVM is the emulator core of the **[userland.run](https://userland.run)** workspace — a set of
repos that turn the raw VM into a product:

| Repo | What it is |
| ---- | ---------- |
| **[nano](https://github.com/userland-run/nano)** | The multi-runner platform — RV64GC emulator core + node/wasm/boa runners — **this repo** |
| [sdk](https://github.com/userland-run/sdk) | `@userland-run/nano-sdk` — typed TypeScript SDK that drives the VM (code / terminal / serve / scripting / worker) |
| [terminal](https://github.com/userland-run/terminal) | `<nano-terminal>` Shadow-DOM web component — the terminal UI, consumed via the SDK |
| [catalog](https://github.com/userland-run/catalog) | Signed, content-addressed app marketplace (node, typescript, eslint, prettier, …) installed on demand |
| [website](https://github.com/userland-run/website) | Landing page + the hosted docs at [userland.run/docs](https://userland.run/docs/) |

## Tests

```bash
bash test/run_tests.sh             # everything; emulator phases SKIP without wasm/nano.wasm
bash test/run_tests.sh --strict    # CI mode: an unexpected SKIP fails
make cov                           # + JS coverage (c8) and the syscalls executed, vs. floors
```

One run covers, among others:

- **ISA conformance** — the official [riscv-tests](https://github.com/riscv-software-src/riscv-tests)
  user-level suites (rv64ui/um/ua/uf/ud/uc + Zba/Zbb/Zbs/Zicond): all 152 pass. A new known failure
  would be listed in [`test/isa/KNOWN_FAILURES`](test/isa/KNOWN_FAILURES).
- **ISA signatures** — [riscv-arch-test](https://github.com/riscv-non-isa/riscv-arch-test) 3.10.0
  (RV64 I, M, A, F, D, C, Zba/Zbb/Zbs, Zicond, Zifencei), run as Linux user programs: all 204
  signatures equal Linux's (qemu-riscv64; CI regenerates the goldens and fails on any change).
- **Syscall differential** — eight freestanding programs (files, fds, events, processes, signals,
  sockets, memory protection, self-modifying code) run on nano and on real Linux (qemu-user); every
  remaining difference is a triaged entry in [`runners/riscv/DIVERGENCES.md`](runners/riscv/DIVERGENCES.md),
  and an unregistered one fails the run.
- **ELF and BusyBox tests** — hand-written RV64 programs (FP/IEEE, bit-manipulation, crash signals) and
  BusyBox applets, through both the test harness and the shipped host (`test_nanovm_host.mjs`: fork/exec,
  pipes, signals, mmap).
- **Kernel, Node.js runner, WASI runner, Boa** — unit suites, capability-bypass regressions, and a
  differential of nodert against real Node on the builtins programs use
  ([`runners/node/DIVERGENCES.md`](runners/node/DIVERGENCES.md) lists the known gaps).

- **MemFS differential** — random POSIX op sequences on the kernel VFS and on a real Linux filesystem;
  every outcome and the final tree must agree ([`kernel/test/memfs-diff.known`](kernel/test/memfs-diff.known)).
- **WASI** — the official [wasi-testsuite](https://github.com/WebAssembly/wasi-testsuite) on the wasm tier
  (all 72 pass; a regression would have to be registered in
  [`runners/wasm/test/wasi-testsuite.known`](runners/wasm/test/wasi-testsuite.known)).
- **Fuzzing** — seeded fuzzers for the host parsers and for the emulator itself (random code, ELFs and
  syscall arguments against the real wasm).

CI runs the suite on Node 20, 22 and 24, the browser end-to-end tests on Chromium, Firefox and WebKit,
re-checks the Linux reference results, fuzzes nightly, and enforces coverage floors
([`test/coverage-baseline.json`](test/coverage-baseline.json)) that only ever go up.
See [docs/testing.md](docs/testing.md).
