# Stability and versioning

NanoVM follows [Semantic Versioning](https://semver.org/). This page defines what the
version number promises, so you know which upgrades are safe.

Before 1.0.0, a minor release (0.x → 0.x+1) may break any of the surfaces below; the
[CHANGELOG](../CHANGELOG.md) says how. From 1.0.0 on, breaking one of them requires a major
release, and patch and minor releases never do.

## The versioned surface

| Surface | Where it is defined | Its own version |
|---|---|---|
| JS host API | the package entry points (`@userland-run/nano`, `/kernel`, `/runners/node`, `/runners/wasm`, `/boa`, `/layout`) and their TypeScript declarations, listed in [js-api.md](js-api.md) | the package version |
| wasm ABI | the imports and exports of `nano.wasm`, in the generated tables of [host-api.md](host-api.md), plus the struct layout in `runners/riscv/host/vm-layout.generated.mjs` | `vm_abi_version()` (currently 1) |
| Kernel bus IDL | the opcodes and argument shapes in `kernel/bus/opcodes.mjs` and `kernel/types.d.mts` | `PROTOCOL_MAJOR.PROTOCOL_MINOR` (currently 1.1) |
| Syscall manifest | the `nano-syscalls.json` schema (`nano_version`, `source`, `supported`, `names`) | the package version |
| Guest behavior | Linux userland semantics for the syscalls in the manifest | — |

### JS host API

- Public means exported from an entry point and documented. Members whose names start with
  `_` are private even when reachable, and so are modules outside the `exports` map, which
  Node and bundlers refuse to import anyway. Exports tagged `@internal` (plumbing the
  runners share, such as the sync-plane channel) carry no promise either;
  [js-api.md](js-api.md) marks them.
- Adding exports, methods, options or result fields is a minor change. Removing or renaming
  them, or changing their meaning, is a major change.
- The TypeScript declarations are generated from the JSDoc and follow the same rules. A
  typing fix that makes a previously accepted call fail to type-check counts as a bug fix
  only when that call never worked at runtime.

### wasm ABI

- The host checks `vm_abi_version()` at startup and refuses a `nano.wasm` that speaks
  another ABI, so a mismatched pair fails loudly instead of corrupting memory. The npm
  package ships a matching host and wasm.
- Within one ABI version, exports and imports are only ever added. A changed signature, a
  removed export or a changed struct layout bumps the ABI version, and at 1.x or later that
  means a major release.
- Never hard-code struct offsets; import them from `vm-layout.generated.mjs`, which is
  generated from `types.rs`.
- `debug_*` exports are diagnostics: they are documented but carry no compatibility
  promise. The `trace` feature's `debug_log` stream belongs to the conformance tooling and
  is not part of the ABI.

### Kernel bus IDL

- A new opcode, or a new optional argument or result field, bumps `PROTOCOL_MINOR`.
- A removed opcode, or a changed argument meaning, bumps `PROTOCOL_MAJOR`. The bus
  handshake rejects a client with another major.

### Syscall manifest and guest behavior

- Adding a syscall is a minor change; removing one from `supported` is a major change.
- Moving guest behavior closer to Linux is a bug fix, even when a program could observe
  the difference. Such changes are listed in the CHANGELOG.
- Known gaps are registered, and are not part of the contract:
  - the emulator's in [runners/riscv/DIVERGENCES.md](../runners/riscv/DIVERGENCES.md)
  - nodert's in [runners/node/DIVERGENCES.md](../runners/node/DIVERGENCES.md)
  - the wasm tier's in [runners/wasm/test/wasi-testsuite.known](../runners/wasm/test/wasi-testsuite.known)

## Not covered

- **Snapshots.** Snapshots record the ABI and build that wrote them, and restore refuses
  another ABI. A snapshot from another build restores without its decoded-block cache.
  Retake snapshots after upgrading; there is no promise that an old snapshot restores.
- **Performance.** Speed and memory use can change in any release.
- **Internals.** `test/`, `tools/`, the bench harness, the build system and the Rust crate's
  internal API (`cargo test --lib` exposes it for tests only).

## Deprecation

Deprecated surface keeps working, with a note in the CHANGELOG and a warning where one can
be shown, for at least one minor release, and is removed only in the next major release.
Currently deprecated:

| Deprecated | Replacement | Since |
|---|---|---|
| `debug_status` export | `vm_status` | 0.4.0 |
| `emscripten_date_now` import (the host still provides it for old wasm) | `host_now_ms` | 0.4.0 |
| a `nano.wasm` without `vm_abi_version` (accepted with a warning) | a wasm with ABI 1 | 0.4.0 |

## Supported environments

- Node.js 20 or newer. CI runs 20, 22 and 24.
- Chromium, Firefox and WebKit, as described in [browser-support.md](browser-support.md).
  Threads and SharedArrayBuffer need a cross-origin-isolated page.
