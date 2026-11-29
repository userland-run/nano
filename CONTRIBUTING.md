# Contributing to NanoVM

Thanks for helping. This page covers what a change needs before it can merge.

## License agreement

NanoVM is dual-licensed (AGPL-3.0-only or the Userland Enterprise License; see
[LICENSE.md](LICENSE.md)), so contributions are accepted under the
[Contributor License Agreement](CLA.md). On your first pull request the CLA Assistant asks
you to sign it with a comment. One signature covers every userland.run repository.

## Setup

- `rustup`: the pinned nightly in `rust-toolchain.toml` installs itself
- Node.js 20 or newer
- Git LFS for the guest images (`git lfs pull`)
- Optional: Docker, for the oracle suites

```bash
make build-minimal        # the trace-enabled emulator the suite uses
npm ci --ignore-scripts   # pinned dev tooling (TypeScript, publint, attw)
make test                 # the full suite
```

[docs/build.md](docs/build.md) and [docs/testing.md](docs/testing.md) cover every target
and test layer.

## What a change needs

- **Tests.**
  - A bug fix lands with a test that fails without it.
  - A new syscall, builtin or API gets tests in the matching layer (see
    [docs/testing.md](docs/testing.md)).
  - CI runs `bash test/run_tests.sh --strict`, and an unexpected SKIP fails it.
- **Registries instead of silent gaps.** A known difference from Linux, Node or WASI is
  registered with a reason:
  - `runners/riscv/DIVERGENCES.md`
  - `runners/node/DIVERGENCES.md`
  - `kernel/test/memfs-diff.known`
  - `runners/wasm/test/wasi-testsuite.known`
  - `test/isa/KNOWN_FAILURES`

  The differential suites fail on an unregistered difference and on a stale entry.
- **Generated files stay generated.** Edit the source and regenerate; CI checks each one:
  - the struct offsets: `NANO_UPDATE_LAYOUT=1 cargo test --lib vm_layout`
  - the host API tables in `docs/host-api.md`: `node tools/gen-host-api.mjs`
  - the syscall manifest: `node tools/gen-syscalls-json.mjs`
  - the TypeScript declarations: `npm run types`
- **The dependency rule.** A runner imports only from `kernel/`; runners never import each
  other ([docs/architecture.md](docs/architecture.md)).
- **The emulator's hot path** follows the interpreter design in
  `.claude/skills/bellard/SKILL.md`: no heap allocation, trait objects or recursion in
  `exec()`, and `#[repr(C)]` VM structs. Changing the `Vm` struct layout bumps
  `VM_ABI_VERSION` ([docs/stability.md](docs/stability.md)).
- **The CHANGELOG.** Add a line under `## [Unreleased]` in [CHANGELOG.md](CHANGELOG.md) for
  anything a user or embedder would notice.
- **License headers.** New source files start with the SPDX header the existing files use.

## Commits and pull requests

Keep one logical change per commit, with a message that says what changed and why. CI must
be green, CLA check included. Report security problems privately, as described in
[SECURITY.md](SECURITY.md).
