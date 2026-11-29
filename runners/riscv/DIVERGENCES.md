# RISC-V emulator divergence registry

The reference is real Linux: the freestanding programs in `test/sysdiff/src/`
run under `qemu-riscv64` (`test/sysdiff/oracle.sh`) and their transcripts are
committed as `test/sysdiff/expected/*.out`. `test/sysdiff/run.mjs` runs the
same binaries on nano (the shipped host) and fails on any difference **not
recorded here** — and on any entry here that has gone stale (nano matches
Linux again: delete the row in the commit that fixes it).

Each row is a known bug or a deliberate divergence, tagged with the v1.0
workstream that addresses it. Format:
`id | program | check | nano value | linux value | rationale` — a nano value
of `*` matches any differing value (outputs that vary run to run).

| id | program | check | nano | linux | rationale |
|---|---|---|---|---|---|
| SD-memprot-03 | memprot | `SIGSEGV handler runs` | `sig 11` | `exit 42` | WS-3c: a memory fault (an unmapped or protected page, a null pointer) is a wasm trap, which loses the interpreter's register state, so SIGSEGV can't reach a handler; the process is killed (the default action) |
