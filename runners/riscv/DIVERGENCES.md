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
| SD-net-01 | net | `SO_TYPE value` | `0` | `1` | WS-3d: getsockopt is a stub that reports 0 for every option |
| SD-net-02 | net | `bind in use` | `0` | `-EADDRINUSE` | WS-3d: bind does not detect a port already bound by a listening socket |
| SD-net-06 | net | `socketpair AF_UNIX` | `-ENOSYS` | `0` | WS-3d: socketpair (AF_UNIX) is not implemented |
| SD-net-07 | net | `socketpair write` | `<missing>` | `2` | WS-3d: socketpair (AF_UNIX) is not implemented |
| SD-net-08 | net | `socketpair read` | `<missing>` | `2` | WS-3d: socketpair (AF_UNIX) is not implemented |
| SD-proc-01 | proc | `child getppid/getpid sane (0 = yes)` | `1` | `0` | WS-3d: getpid/getppid in a forked child are not real pids (serialized fork) |
| SD-proc-07 | proc | `after DONTNEED page reads zero` | `7` | `0` | WS-3c: MADV_DONTNEED does not zero anonymous pages |
| SD-signals-01 | signals | `rt_sigpending` | `-ENOSYS` | `0` | WS-3b: rt_sigpending is not implemented |
| SD-signals-02 | signals | `pending set` | `0x0` | `0x200` | WS-3b: rt_sigpending is not implemented |
| SD-signals-04 | signals | `kill nonexistent pid` | `0` | `-ESRCH` | WS-3b: kill does not resolve target pids (no ESRCH) |
| SD-signals-05 | signals | `sigaltstack too small` | `0` | `-ENOMEM` | WS-3b: sigaltstack does not enforce MINSIGSTKSZ |
