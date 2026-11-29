# NanoVM Documentation

NanoVM is a **multi-tier execution platform** for running programs in the browser: a shared
`kernel/` (bus, VFS, router, net, caps, services) plus peer **runners** that each execute a
kind of program on a different engine, and **apps** delivered through the catalog. The
historic RISC-V emulator ("NanoVM") is one of those runners — the high-fidelity oracle the
faster tiers are validated against.

> 📚 The canonical, hosted documentation is at **<https://userland.run/docs/>**. These pages
> are the in-repo source and may be slightly ahead of or behind the site.

## Pages

| Page | What it covers |
|------|----------------|
| [Architecture](architecture.md) | The platform: kernel + peer runners (riscv/node/wasm/boa) + apps, the dependency rule, and the terminal model/render split |
| [RISC-V Runner](riscv-runner.md) | The emulator core — Bellard-style interpreter, memory layout, the 12,680-byte VM struct, threading, and the `runners/riscv/src/` source map |
| [Syscalls](syscalls.md) | The RISC-V runner's Linux syscall ABI (110 syscalls), by category and handling mode |
| [Host API](host-api.md) | The RISC-V runner's WASM imports/exports and the FS_PENDING request/response protocol |
| [Virtual Server](virtual-server.md) | Injecting browser HTTP requests into in-guest Node servers for the preview iframe |
| [Build Guide](build.md) | Build targets, feature flags, WASM memory config, and the test suite |
| [Testing](testing.md) | The test layers, their known-gap registries, fuzzing, coverage ratchets |
| [Browser support](browser-support.md) | COOP/COEP requirements, behavior without isolation, the tested browser matrix |
| [Embedding](embedding.md) | Using NanoVM in your project: what you need (package, wasm, guest), the smallest program, files, I/O, the other tiers, snapshots |
| [Trust model](trust-model.md) | What each tier enforces (and doesn't): emulator, nodert, wasm, Boa; which to use for untrusted code |
| [Stability](stability.md) | The semver surface: host API, wasm ABI, bus IDL, syscall manifest; deprecations; supported environments |
| [Release checklist](release-checklist.md) | Cutting a release: version, tag, what the release workflow checks and ships |
| [Concurrency](concurrency.md) | WS-4: serialized fork today, the fork-as-instance spike (~7 ms per fork), the Stage A design |

## Quick orientation

- **New here?** Start with [Architecture](architecture.md) for the platform shape, then
  [RISC-V Runner](riscv-runner.md) for the emulator internals.
- **Integrating NanoVM?** Most consumers use the [SDK](https://github.com/userland-run/sdk),
  the [`<nano-terminal>`](https://github.com/userland-run/terminal) web component, and the
  [app catalog](https://github.com/userland-run/catalog) rather than the raw VM. See the root
  [README](../README.md#part-of-userlandrun).
- **Building from source?** See the [Build Guide](build.md); `make build` produces the slim
  default `wasm/nano.wasm`.
