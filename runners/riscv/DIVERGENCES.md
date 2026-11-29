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
| SD-events-01 | events | `ppoll empty pipe` | `0` | `1` | WS-3d: ppoll readiness for PIPE fds is not reported (pipes always look idle) |
| SD-events-02 | events | `ppoll revents w` | `0x0` | `0x4` | WS-3d: ppoll readiness for PIPE fds is not reported (pipes always look idle) |
| SD-events-03 | events | `ppoll readable` | `0` | `1` | WS-3d: ppoll readiness for PIPE fds is not reported (pipes always look idle) |
| SD-events-04 | events | `ppoll revents r2` | `0x0` | `0x1` | WS-3d: ppoll readiness for PIPE fds is not reported (pipes always look idle) |
| SD-events-05 | events | `read empty nonblock` | `0` | `-EAGAIN` | WS-3d: O_NONBLOCK on a pipe read end is ignored: an empty pipe reads 0 instead of EAGAIN |
| SD-events-06 | events | `POLLHUP after writer closed` | `no` | `yes` | WS-3d: ppoll readiness for PIPE fds is not reported (pipes always look idle) |
| SD-events-07 | events | `write without reader` | `1` | `-EPIPE` | WS-3b/WS-4: no EPIPE/SIGPIPE when the read end is closed (pipes become kernel pipes in WS-4) |
| SD-events-08 | events | `timerfd read (blocks until expiry)` | `-EAGAIN` | `8` | WS-3d: timerfd read does not block until expiry (returns EAGAIN) |
| SD-events-09 | events | `expirations` | `0` | `1` | WS-3d: timerfd read does not block until expiry (returns EAGAIN) |
| SD-events-11 | events | `epoll_pwait ready` | `0` | `1` | WS-3d: epoll does not report readiness for PIPE fds |
| SD-events-12 | events | `epoll data` | `0` | `42` | WS-3d: epoll does not report readiness for PIPE fds |
| SD-events-13 | events | `epoll events` | `0x0` | `0x1` | WS-3d: epoll does not report readiness for PIPE fds |
| SD-net-01 | net | `SO_TYPE value` | `0` | `1` | WS-3d: getsockopt is a stub that reports 0 for every option |
| SD-net-02 | net | `bind in use` | `0` | `-EADDRINUSE` | WS-3d: bind does not detect a port already bound by a listening socket |
| SD-net-06 | net | `socketpair AF_UNIX` | `-ENOSYS` | `0` | WS-3d: socketpair (AF_UNIX) is not implemented |
| SD-net-07 | net | `socketpair write` | `<missing>` | `2` | WS-3d: socketpair (AF_UNIX) is not implemented |
| SD-net-08 | net | `socketpair read` | `<missing>` | `2` | WS-3d: socketpair (AF_UNIX) is not implemented |
| SD-proc-01 | proc | `child getppid/getpid sane (0 = yes)` | `1` | `0` | WS-3d: getpid/getppid in a forked child are not real pids (serialized fork) |
| SD-proc-04 | proc | `monotonic advanced >= 2ms` | `no` | `yes` | WS-3d: nanosleep returns at once (no host timer park); CLOCK_MONOTONIC does not advance by the slept time |
| SD-proc-07 | proc | `after DONTNEED page reads zero` | `7` | `0` | WS-3c: MADV_DONTNEED does not zero anonymous pages |
| SD-signals-01 | signals | `rt_sigpending` | `-ENOSYS` | `0` | WS-3b: rt_sigpending is not implemented |
| SD-signals-02 | signals | `pending set` | `0x0` | `0x200` | WS-3b: rt_sigpending is not implemented |
| SD-signals-04 | signals | `kill nonexistent pid` | `0` | `-ESRCH` | WS-3b: kill does not resolve target pids (no ESRCH) |
| SD-signals-05 | signals | `sigaltstack too small` | `0` | `-ENOMEM` | WS-3b: sigaltstack does not enforce MINSIGSTKSZ |
