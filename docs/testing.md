# Testing

`bash test/run_tests.sh` runs everything that needs no network; `--strict` (CI)
fails on any SKIP not allow-listed in `NANO_ALLOW_SKIP`. Each suite reports
exit 0 (PASS), 77 (SKIP) or anything else (FAIL, with its stderr tail).

## Layers

| Layer | What it proves | Where | Known-gap registry |
|---|---|---|---|
| Unit | kernel, nodert, wasm tier, Boa, the pure Rust modules (`alu`, `fpu`, `decode`, `types`: `cargo test --lib`) | `kernel/test/`, `runners/*/test/`, `runners/riscv/src/*.rs` | — |
| ISA conformance | every RV64GC + Zba/Zbb/Zbs/Zicond instruction against the official riscv-tests | `test/isa/` | `test/isa/KNOWN_FAILURES` |
| ISA signatures | riscv-arch-test (RV64 IMAFDC, Zba/Zbb/Zbs, Zicond, Zifencei): each test's signature equals Linux's (qemu-riscv64 goldens, re-checked in CI) | `test/archtest/` | `test/archtest/KNOWN_FAILURES` |
| Syscall differential | the emulator's Linux ABI against real Linux (qemu-user oracle, goldens re-checked in CI) | `test/sysdiff/` | `runners/riscv/DIVERGENCES.md` |
| MemFS differential | the kernel VFS against the host filesystem — random POSIX op sequences, every outcome and the final tree compared (strict on Linux) | `kernel/test/test_memfs_diff.mjs` | `kernel/test/memfs-diff.known` |
| nodert differential | nodert against real Node on the builtins programs use | `runners/node/test/` | `runners/node/DIVERGENCES.md` |
| WASI | the official WebAssembly/wasi-testsuite (wasip1) on the wasm tier | `runners/wasm/test/wasi-testsuite.mjs` | `runners/wasm/test/wasi-testsuite.known` |
| Shipped host | real BusyBox through `runners/riscv/host/nanovm.mjs`: fork/exec, pipes, signals, mmap, execve, the virtual server | `test/test_nanovm_host.mjs` | — |
| Browser e2e | the unbundled modules in Chromium, Firefox and WebKit behind COOP/COEP, plus the non-isolated failure mode | `test/browser/` (`make test-browser`) | — |
| Fuzz | host parsers (bus frames, WASI pointers, tar/gzip, snapshots) and the emulator (random code, ELFs, syscall arguments) never trap, hang or corrupt the host | `test/fuzz/` | — |

Every registry works the same way: an unlisted divergence fails, and so does a
listed one that no longer occurs — fixing a gap means deleting its line in the
same commit.

## Fuzzing

Both fuzzers are seeded and dependency-free; a failure prints its exact repro
(`--seed S --case I --cases 1`). `run_tests.sh` runs them at scale 1; CI's
nightly job runs them at 50x / 20x with the run id as seed.

- `test/fuzz/fuzz-smoke.mjs` — each target in its own worker with a shared
  progress counter, so a hang is detected and named.
- `test/fuzz/vm-fuzz.mjs` — the **real** `wasm/nano.wasm`. Random code is
  built from legal instruction words harvested from the riscv-tests binaries
  with re-rolled registers and short jumps (random words die at the first
  instruction under the strict decoder); the syscall target drives a
  table of random calls (numbers parsed from `syscall.rs`) with pointers
  into the guest image or wild, including escape-heavy writes to the
  in-wasm terminal. After every 50 cases a known-good ELF must still run.

### Why the emulator is fuzzed through the wasm, not natively

The plan's 2a item proposed host shims so `cargo test`/`cargo-fuzz` could
drive `cpu`/`syscall`/`mem`/`elf` natively. Guest memory is addressed as
`ram_base + addr` in **u32** (the wasm32 pointer model, ~185 sites); a native
64-bit build would need every site widened or the guest RAM mapped below
4 GiB, which macOS/arm64 cannot do. The wasm-level fuzzers test the
artifact that ships, with the same invariants a native fuzzer would check;
behavior is pinned by ISA conformance and the syscall differential. Rust line
coverage of those modules is therefore not measured. The host-testable ones
(`alu`, `decode`, `fpu`, `types`) are: CI's `cargo-unit` job runs
`cargo llvm-cov --lib` against the `rust.lines` floor in
`test/coverage-baseline.json`, next to the JS floors.

The RVC expander (`decode.rs`) is checked against GNU binutils for all 49,152
compressed halfwords: `test/isa/rvc-golden.bin`, from `tools/gen-rvc-golden.py`
(binutils needed only to regenerate it). HINTs must execute as no-ops, and the
one encoding binutils decodes but the spec reserves (`C.ADDI16SP` with
nzimm 0) must stay illegal.

## Coverage and the status hub

`make cov` / `test/coverage.sh` run the suite under c8 and record which
syscalls executed; `tools/coverage-report.mjs` fails on a drop below the
floors in `test/coverage-baseline.json`. CI publishes per-suite results to the
status hub via `test/harness-feature-map.json`; the converter fails on a suite
name that is neither mapped nor explicitly unmapped.
