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
| SD-events-10 | events | `timerfd_create bad clock` | `4` | `-EINVAL` | WS-1: timerfd_create does not validate the clock id |
| SD-events-11 | events | `epoll_pwait ready` | `0` | `1` | WS-3d: epoll does not report readiness for PIPE fds |
| SD-events-12 | events | `epoll data` | `0` | `42` | WS-3d: epoll does not report readiness for PIPE fds |
| SD-events-13 | events | `epoll events` | `0x0` | `0x1` | WS-3d: epoll does not report readiness for PIPE fds |
| SD-fileio-01 | fileio | `openat dir as file for write` | `4` | `-EISDIR` | WS-5: opening a directory for writing is allowed (should be EISDIR) |
| SD-fileio-02 | fileio | `preadv` | `3` | `7` | WS-1: vectored I/O stops after the first iovec |
| SD-fileio-03 | fileio | `preadv data` | `no` | `yes` | WS-1: vectored I/O stops after the first iovec |
| SD-fileio-04 | fileio | `pwritev` | `2` | `4` | WS-1: vectored I/O stops after the first iovec |
| SD-fileio-05 | fileio | `size after pwritev` | `13` | `15` | WS-1: vectored I/O stops after the first iovec |
| SD-fileio-06 | fileio | `readv at offset` | `3` | `7` | WS-1: vectored I/O stops after the first iovec |
| SD-fileio-07 | fileio | `fsync bad fd` | `0` | `-EBADF` | WS-1: fsync does not validate the fd |
| SD-fileio-08 | fileio | `ftruncate grow` | `-ENOSYS` | `0` | WS-3d: ftruncate is not implemented (ENOSYS); sizes downstream follow |
| SD-fileio-09 | fileio | `size` | `13` | `20` | WS-3d: ftruncate is not implemented (ENOSYS); sizes downstream follow |
| SD-fileio-10 | fileio | `pread hole` | `0` | `5` | WS-3d: ftruncate is not implemented (ENOSYS); sizes downstream follow |
| SD-fileio-11 | fileio | `hole is zeros` | `no` | `yes` | WS-3d: ftruncate is not implemented (ENOSYS); sizes downstream follow |
| SD-fileio-12 | fileio | `ftruncate shrink` | `-ENOSYS` | `0` | WS-3d: ftruncate is not implemented (ENOSYS); sizes downstream follow |
| SD-fileio-13 | fileio | `read after shrink` | `13` | `4` | WS-3d: ftruncate is not implemented (ENOSYS); sizes downstream follow |
| SD-fileio-14 | fileio | `ftruncate negative` | `-ENOSYS` | `-EINVAL` | WS-3d: ftruncate is not implemented (ENOSYS); sizes downstream follow |
| SD-fileio-15 | fileio | `statx size` | `13` | `4` | WS-3d: ftruncate is not implemented (ENOSYS); sizes downstream follow |
| SD-fileio-16 | fileio | `mtime sec` | `*` | `1234567890` | WS-3d: utimensat is a stub: explicit timestamps are ignored |
| SD-fileio-17 | fileio | `utimensat missing` | `0` | `-ENOENT` | WS-3d: utimensat stub does not resolve the path (no ENOENT) |
| SD-fileio-18 | fileio | `dup` | `5` | `4` | WS-5: knock-on: the bogus directory open above holds fd 4 |
| SD-fileio-19 | fileio | `size after append` | `15` | `6` | WS-3d: knock-on of ftruncate (file was never shrunk) |
| SD-fileio-20 | fileio | `linkat` | `-ENOSYS` | `0` | WS-3d: linkat is not implemented (ENOSYS) |
| SD-fileio-21 | fileio | `nlink` | `1` | `2` | WS-3d: linkat is not implemented (ENOSYS) |
| SD-fileio-22 | fileio | `symlinkat` | `-ENOSYS` | `0` | WS-3d: linkat is not implemented (ENOSYS) |
| SD-fileio-23 | fileio | `readlinkat` | `-ENOENT` | `1` | WS-3d: linkat is not implemented (ENOSYS) |
| SD-fileio-24 | fileio | `lstat mode` | `0x81a4` | `0xa1ff` | WS-3d: symlinkat is not implemented (ENOSYS); the link never exists |
| SD-fileio-25 | fileio | `renameat2 into sub` | `-ENOENT` | `0` | WS-3d: knock-on of linkat: the hardlink to move never existed |
| SD-fileio-26 | fileio | `rmdir non-empty` | `0` | `-ENOTEMPTY` | WS-3d: knock-on of linkat: the hardlink to move never existed |
| SD-fileio-27 | fileio | `unlinkat file` | `-ENOENT` | `0` | WS-3d: linkat is not implemented (ENOSYS) |
| SD-fileio-28 | fileio | `rmdir empty` | `-ENOENT` | `0` | WS-3d: knock-on of linkat: the hardlink to move never existed |
| SD-fileio-29 | fileio | `fchmod` | `-ENOSYS` | `0` | WS-3d: fchmod is not implemented (ENOSYS) |
| SD-fileio-30 | fileio | `mode after fchmod` | `0x81a4` | `0x8180` | WS-3d: fchmod is not implemented (ENOSYS) |
| SD-fileio-31 | fileio | `getdents64 entries` | `3` | `4` | WS-3d: knock-on of symlinkat (one entry missing) |
| SD-fileio-32 | fileio | `getdents64 has a and l` | `no` | `yes` | WS-3d: knock-on of symlinkat (one entry missing) |
| SD-net-01 | net | `SO_TYPE value` | `0` | `1` | WS-3d: getsockopt is a stub that reports 0 for every option |
| SD-net-02 | net | `bind in use` | `0` | `-EADDRINUSE` | WS-3d: bind does not detect a port already bound by a listening socket |
| SD-net-03 | net | `socket bad type` | `-ENOSYS` | `-EINVAL` | WS-1: socket() with an unknown type returns ENOSYS instead of EINVAL |
| SD-net-04 | net | `recvfrom on non-socket` | `-EBADF` | `-ENOTSOCK` | WS-1: socket calls on a non-socket fd return EBADF instead of ENOTSOCK |
| SD-net-05 | net | `getsockopt on non-socket` | `-EBADF` | `-ENOTSOCK` | WS-1: socket calls on a non-socket fd return EBADF instead of ENOTSOCK |
| SD-net-06 | net | `socketpair AF_UNIX` | `-ENOSYS` | `0` | WS-3d: socketpair (AF_UNIX) is not implemented |
| SD-net-07 | net | `socketpair write` | `<missing>` | `2` | WS-3d: socketpair (AF_UNIX) is not implemented |
| SD-net-08 | net | `socketpair read` | `<missing>` | `2` | WS-3d: socketpair (AF_UNIX) is not implemented |
| SD-proc-01 | proc | `child getppid/getpid sane (0 = yes)` | `1` | `0` | WS-3d: getpid/getppid in a forked child are not real pids (serialized fork) |
| SD-proc-02 | proc | `getrandom bad flags` | `8` | `-EINVAL` | WS-1: getrandom does not validate flags |
| SD-proc-03 | proc | `sched_getaffinity tiny buf` | `8` | `-EINVAL` | WS-1: sched_getaffinity does not reject a buffer smaller than the cpu mask |
| SD-proc-04 | proc | `monotonic advanced >= 2ms` | `no` | `yes` | WS-3d: nanosleep returns at once (no host timer park); CLOCK_MONOTONIC does not advance by the slept time |
| SD-proc-05 | proc | `clock_gettime bad clock` | `0` | `-EINVAL` | WS-1: clock_gettime does not validate the clock id |
| SD-proc-06 | proc | `nanosleep bad nsec` | `0` | `-EINVAL` | WS-1: nanosleep does not validate tv_nsec |
| SD-proc-07 | proc | `after DONTNEED page reads zero` | `7` | `0` | WS-3c: MADV_DONTNEED does not zero anonymous pages |
| SD-signals-01 | signals | `rt_sigpending` | `-ENOSYS` | `0` | WS-3b: rt_sigpending is not implemented |
| SD-signals-02 | signals | `pending set` | `0x0` | `0x200` | WS-3b: rt_sigpending is not implemented |
| SD-signals-03 | signals | `kill bad signal` | `0` | `-EINVAL` | WS-1: kill does not validate the signal number |
| SD-signals-04 | signals | `kill nonexistent pid` | `0` | `-ESRCH` | WS-3b: kill does not resolve target pids (no ESRCH) |
| SD-signals-05 | signals | `sigaltstack too small` | `0` | `-ENOMEM` | WS-3b: sigaltstack does not enforce MINSIGSTKSZ |
