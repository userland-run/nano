# Building NanoVM

## Prerequisites

- **Rust** via `rustup`: the exact **nightly** pinned in `rust-toolchain.toml`
  (currently `nightly-2026-02-17`, with `rust-src` and the `wasm32-unknown-unknown` +
  `wasm32-wasip1` targets). The shared-memory wasm recompiles `core`/`alloc` with
  `+atomics,+bulk-memory` via build-std, which needs nightly + `rust-src`; later
  nightlies' `wasm-ld` reject the host imports this one links. Install it with
  `bash .github/scripts/install-toolchain.sh` (what CI runs) — don't override it with
  `RUSTUP_TOOLCHAIN` or `+toolchain`. Bump it deliberately, in its own PR, with the
  full suite green.
- **Node.js** v20+ for running tests (CI runs 20, 22 and 24)
- **Git LFS** for the guest images (`git lfs pull`); the Makefile refuses to embed an
  un-pulled LFS pointer file
- **Docker** (optional, for building the devenv tarball)

Every `cargo build` runs `--locked` against the committed `Cargo.lock` files; use
`make CARGO_LOCKED= <target>` only while deliberately updating dependencies.

`wasm/*.wasm` are build outputs and are not tracked: run `make build-minimal` (and
`make build-boa`) before `bash test/run_tests.sh`. Released copies are attached to
each GitHub Release.

## Build Targets

```bash
make build            # Default: SLIM wasm/nano.wasm (~2.3MB, no bundled binaries)
make build-full       # Legacy all-in-one: busybox + node + devenv bundled (~68MB, --features demo)
make build-busybox    # wasm/nano.busybox.wasm (~3.1MB, BusyBox guest only — SDK/terminal smoke)
make build-minimal    # Bare emulator — no bundled binaries (dev; keeps syscall trace)
make build-min        # Release artifact: wasm/nano.min.wasm  (no trace — plain conformance)
make build-trace      # Release artifact: wasm/nano.trace.wasm (per-syscall trace coverage)
make build-boa        # Scripting engine: wasm/boa.wasm (independent nano-boa crate)
make test-trace       # Verify the trace feature gate (min emits no syscalls, trace does)
make clean            # Remove build artifacts
```

`nano.min.wasm` and `nano.trace.wasm` are the two runtimes the app publish pipeline
consumes (see `specs/nano/publish-pipeline.md`); `.github/workflows/release.yml`
builds both — plus `nano-syscalls.json` from `tools/gen-syscalls-json.mjs` — and
attaches them to the GitHub Release on each `v*` tag.

### What gets built

`cargo build --target wasm32-unknown-unknown --release` produces a `.wasm` file which is copied to `wasm/nano.wasm`.

**The default build is slim** — a bare emulator (~2.3MB) that embeds no guest binaries.
BusyBox, Node.js, and the dev tools install on demand from the signed
[app catalog](https://github.com/userland-run/catalog) into the guest VFS at runtime.
Use `make build-full` for the legacy fully-offline bundle that embeds busybox + node +
devenv (~68MB), or `make build-busybox` for a bare emulator with just the BusyBox guest
baked in (used by SDK/terminal smoke runs that must actually execute `echo`/`sort`/etc.).

### Feature flags

The default feature set is `["trace"]` only — **no guest binaries are embedded**. The
bundling features are all opt-in:

| Feature | What it embeds | Size impact |
|---------|---------------|-------------|
| `trace` | nothing; emits `debug_log(0x0A \| nr)` per syscall (**default-on**; off in `build-min`) | none |
| `busybox` | `runners/riscv/images/busybox` (static RISC-V ELF) | ~1MB |
| `node` | `runners/riscv/images/node` (static RISC-V ELF) — legacy; prefer the catalog `node` recipe | ~52MB |
| `devenv` | `build/devenv.tar.gz` (npm, tsc, eslint, prettier) — legacy; prefer catalog recipes | ~15MB |
| `demo` | busybox + node + devenv, all at once (opt-in via `make build-full`) | ~68MB |

Binaries are embedded via `include_bytes!` into the WASM data section. When a feature is disabled, the corresponding `vm_bundled_*_ptr()` returns 0 and `vm_bundled_*_size()` returns 0.

### Release profile

```toml
[profile.release]
opt-level = 3      # Speed over size (interpreter benefits from speed)
lto = "fat"        # Cross-crate inlining (critical: fuses all #[inline(always)] into exec())
codegen-units = 1  # Single compilation unit (required for fat LTO to work)
panic = "abort"    # No unwinding (saves ~10KB)
strip = true       # Remove debug info
```

### WASM memory configuration (`.cargo/config.toml`)

```toml
[target.wasm32-unknown-unknown]
rustflags = [
    "-C", "target-feature=+atomics,+bulk-memory,+mutable-globals,+sign-ext,+nontrapping-fptoint",
    "-C", "link-args=-z stack-size=1048576 --initial-memory=201326592 --max-memory=2147483648 --shared-memory --import-memory",
]
```

- 1MB stack, **192MB initial memory, 2GB max** (the WASM 32-bit ceiling)
- `--shared-memory --import-memory` — the host supplies a shared `WebAssembly.Memory`, and
  `+atomics`/`+bulk-memory` enable the atomic ops the interpreter uses, so cooperative
  clone/futex threading is **active**, not a future capability
- `+sign-ext`/`+nontrapping-fptoint` are baseline codegen features for the interpreter hot path

## Fast Iteration

```bash
# Type-check only (no linking, ~0.6s)
cargo check --target wasm32-unknown-unknown

# Dev build (opt-level=1, incremental, ~2s)
cargo build --target wasm32-unknown-unknown
```

## Running Tests

```bash
make test             # Build minimal + run all tests
make test-devenv      # Build bundled + run all tests including devenv tools

# Individual test commands:
bash test/run_tests.sh              # Run tests (emulator phases SKIP without wasm/nano.wasm)
bash test/run_tests.sh --strict     # CI mode: an un-allow-listed SKIP fails (NANO_ALLOW_SKIP=<ERE>)
bash test/run_tests.sh --build      # Build test ELFs first (needs riscv64 cross-compiler)
bash test/run_tests.sh --verbose    # With instruction tracing

# Single ELF:
node test/run.mjs test/hello.elf

# BusyBox command:
node test/run.mjs runners/riscv/images/busybox --cmd echo Hello

# With syscall tracing:
node test/run.mjs runners/riscv/images/busybox --trace --cmd ls /
```

### Test phases

1. **MemFS unit tests** — Pure JS, tests the in-memory filesystem
2. **ELF execution** — hello, test_suite, test_rvc, test_memory, test_syscalls, test_float
3. **BusyBox smoke tests** — 17 applets (echo, cat, sort, id, etc.)
4. **Devenv tool tests** — Node.js, tsc, npm, eslint, prettier (requires `--devenv` flag)

## Building the Devenv

The devenv is a compressed tarball containing Node.js packages (npm, TypeScript, ESLint, Prettier, esbuild) built for the RISC-V target:

```bash
make devenv       # Docker build (~60-90 min first time, cached after)
ls -lh build/devenv.tar.gz
```

The build script is at `build/devenv/build.sh`. It uses a multi-stage Docker build to cross-compile packages for riscv64.

