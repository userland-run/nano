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
| SD-memprot-01 | memprot | `load from an unmapped page below the image` | `*` | `sig 11` | WS-3c: only page 0 and addresses past RAM fault; other unmapped pages are readable (and may hold an earlier image's bytes) |
| SD-memprot-02 | memprot | `load from a PROT_NONE page` | `exit 7` | `sig 11` | WS-3c: mprotect validates its arguments but doesn't enforce permissions; PROT_NONE / read-only pages stay accessible |
| SD-memprot-03 | memprot | `SIGSEGV handler runs` | `sig 11` | `exit 42` | WS-3c: a memory fault is a wasm trap — imprecise, so SIGSEGV can't reach a handler; the process is killed (the default action) |
