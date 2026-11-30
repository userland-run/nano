# Syscall Reference

> This is the **RISC-V runner's** Linux syscall ABI — one of NanoVM's four execution tiers.
> See [Architecture](architecture.md) for how the runners fit together.

The RISC-V runner implements a Linux RISC-V userland syscall interface. Syscalls are dispatched in `runners/riscv/src/syscall.rs` when the guest executes an `ECALL` instruction. The syscall number is in `a7` (x17), arguments in `a0`-`a5` (x10-x15), and the return value goes in `a0` (x10).

## Handling Modes

Syscalls are handled in two ways:

- **Internal** — resolved entirely within the WASM module (memory, sockets, threads, time)
- **FS_PENDING** — deferred to the JS host via a shared-memory request/response protocol (file I/O)

## Implemented Syscalls

### File System (via FS_PENDING → JS MemFS)

| Nr | Name | Notes |
|----|------|-------|
| 56 | openat | O_CREAT, O_TRUNC, O_RDONLY/WRONLY/RDWR |
| 57 | close | Files, directories |
| 63 | read | Regular files, pipes, stdin |
| 64 | write | stdout/stderr → console_write; files via FS_PENDING |
| 65 | readv | Scatter read |
| 66 | writev | Gather write |
| 67 | pread64 | Positional read (does not change file offset) |
| 68 | pwrite64 | Positional write (does not change file offset) |
| 69 | preadv | Positional scatter read |
| 70 | pwritev | Positional gather write |
| 62 | lseek | SEEK_SET, SEEK_CUR, SEEK_END |
| 61 | getdents64 | Directory listing |
| 79 | newfstatat | File/directory stat |
| 80 | fstat | Stat by fd |
| 291 | statx | Extended stat |
| 78 | readlinkat | Symlink resolution |
| 34 | mkdirat | Create directory |
| 35 | unlinkat | Remove file or empty directory |
| 276 | renameat2 | Move/rename |
| 48 | faccessat | Access check |
| 53 | fchmodat | Change file permissions |
| 54 | fchownat | Succeeds for an existing path (ownership isn't stored: the guest runs as root and every file is root's); AT_SYMLINK_NOFOLLOW / AT_EMPTY_PATH honored |
| 88 | utimensat | Update timestamps (mtime, UTIME_NOW/UTIME_OMIT; futimens via a NULL path) |
| 36 | symlinkat | Create a symbolic link (EEXIST on an existing name) |
| 37 | linkat | Create a hard link (AT_SYMLINK_FOLLOW) |
| 43 | statfs | The path's mount: tmpfs-like figures (4 KiB blocks, a nominal 2 GiB or what the mount holds, used = its files' blocks) |
| 44 | fstatfs | As statfs for a file or directory; pipefs / sockfs / devpts / anon_inodefs magic for other fds |
| 45 | truncate | Set a file's size by path |
| 46 | ftruncate | Set an open file's size (EINVAL unless open for writing) |
| 52 | fchmod | Change an open file's permissions |
| 55 | fchown | Succeeds for an open fd (ownership isn't stored); EBADF otherwise |
| 81 | sync | Returns 0 (MemFS is always consistent) |
| 82 | fsync | Returns 0 |
| 83 | fdatasync | Returns 0 |
| 267 | syncfs | Returns 0 |
| 17 | getcwd | Get working directory |
| 49 | chdir | Change working directory |
| 50 | fchdir | Change to the directory a fd is open on (ENOTDIR for a file) |
| 436 | close_range | Close fds first..last (CLOSE_RANGE_CLOEXEC marks them instead; UNSHARE is a no-op) |
| 47 | fallocate | Mode 0 extends the file, KEEP_SIZE allocates nothing, PUNCH_HOLE\|KEEP_SIZE zeroes; other modes EOPNOTSUPP |
| 32 | flock | Shared / exclusive advisory locks owned by the open file description (dups and forks share them), LOCK_NB, released when its last fd closes |
| 279 | memfd_create | An anonymous file (MFD_CLOEXEC; the sealing flags are accepted, seals aren't enforced) |

### Memory Management (internal)

| Nr | Name | Notes |
|----|------|-------|
| 214 | brk | Page-aligned bump within guest RAM (zeroes growth); shrinking unmaps the pages it gives back |
| 222 | mmap | Anonymous, file-backed and fixed mappings in guest VA space, with their PROT_* permissions (PROT_NONE reservations included). A MAP_SHARED file mapping's stores are written back to the file at msync, munmap, exec and exit (changed pages only, within the file's size); it isn't updated by later writes to the file. EACCES for an fd that can't be read, or written for a shared writable mapping |
| 227 | msync | Writes a MAP_SHARED file mapping's stores back (MS_SYNC / MS_ASYNC alike); EINVAL unaligned or ASYNC\|SYNC, ENOMEM unmapped |
| 71 | sendfile | A regular file into a file, pipe or the console (EINVAL into a socket: callers fall back to read / write); the offset pointer or the file's offset advances |
| 285 | copy_file_range | File to file, with either offset pointer or the descriptions' offsets; EINVAL for flags or overlapping ranges in one file, EBADF for an O_APPEND target |
| 211 | sendmsg | A socket's iovecs in turn (as writev); ancillary data (SCM_RIGHTS) is EOPNOTSUPP |
| 212 | recvmsg | Into the iovecs in turn until a short read; no source address, control data or flags |
| 216 | mremap | Grows in place at the bump frontier, or moves with MREMAP_MAYMOVE (used by V8 heap growth) |
| 215 | munmap | Frees the range for reuse by later mappings; its pages fault until mapped again. A MAP_SHARED file mapping is written back first |
| 226 | mprotect | Validates (alignment, prot bits, range) and sets the pages' permissions: a guest load, store or instruction fetch the page denies raises SIGSEGV, as do page 0 (when the image leaves it unmapped), pages below the image, unmapped pages and addresses past RAM. The SIGSEGV is precise: a handler gets si_addr and SEGV_MAPERR / SEGV_ACCERR, and can fix the page and resume |
| 233 | madvise | MADV_DONTNEED zeroes anonymous pages (file-backed pages are kept); other known advice accepted, unknown EINVAL |

### Process & Thread (internal)

| Nr | Name | Notes |
|----|------|-------|
| 220 | clone | Creates thread slots; supports CLONE_VM, CLONE_THREAD, CLONE_SETTLS |
| 93 | exit | Thread exit |
| 94 | exit_group | Process exit |
| 172 | getpid | 1 for the first process; a forked child has its own pid (kept across execve) |
| 173 | getppid | The parent's pid (0 for the first process) |
| 154 | setpgid | Process groups, kept by the host: a child starts in its parent's group; Linux's EPERM / ESRCH / EINVAL rules (a session leader can't move; the group must exist in the session; a zombie still holds its group) |
| 155 | getpgid | The process group (ESRCH for no such process) |
| 156 | getsid | The session |
| 157 | setsid | A new session and group led by the caller (EPERM for a group leader) |
| 178 | gettid | Returns thread ID |
| 96 | set_tid_address | Sets clear_child_tid pointer |
| 98 | futex | WAIT / WAKE, WAIT_BITSET / WAKE_BITSET, REQUEUE / CMP_REQUEUE, WAKE_OP, with Linux's argument checks (EINVAL unaligned or a zero bitset, EFAULT bad timeout, ENOSYS the PI ops). Threads are cooperative: a wait switches to another runnable thread, and times out at once when there is none |
| 124 | sched_yield | Yields to another runnable thread |
| 221 | execve | Replaces the image (host-assisted; honors FD_CLOEXEC; bridges foreign tiers); `#!` scripts run their interpreter (one optional argument, up to 4 nested, then ELOOP) |
| 260 | wait4 | Reaps a child: a pid, any (-1), the caller's group (0) or group -pgid; WNOHANG; exit status or WIFSIGNALED; EINVAL for unknown options; rusage reads zero |
| 95 | waitid | P_ALL / P_PID / P_PGID with WEXITED, WNOHANG, WNOWAIT; fills siginfo (CLD_EXITED / CLD_KILLED, si_pid, si_status); no process stops, so WSTOPPED / WCONTINUED never report |
| 165 | getrusage | RUSAGE_SELF / CHILDREN / THREAD: the process's CPU time as ru_utime (the host time its slices ran); the rest, and children's usage, read zero |
| 153 | times | The process's CPU time (tms_utime), and ticks since boot (USER_HZ 100) |
| 99 | set_robust_list | Accepted (returns 0) |
| 293 | rseq | Not supported (glibc falls back) |
| 116 | syslog | Returns 0 |
| 139 | rt_sigreturn | Returns from a signal handler |
| 123 | sched_getaffinity | Reports 1 CPU |

### Signals (internal)

| Nr | Name | Notes |
|----|------|-------|
| 134 | rt_sigaction | Handler, flags and sa_mask (SA_SIGINFO, SA_RESTART, SA_NODEFER, SA_RESETHAND, SA_ONSTACK); SIGKILL/SIGSTOP refused |
| 135 | rt_sigprocmask | Per-process mask (SIGKILL/SIGSTOP unblockable) |
| 139 | rt_sigreturn | Restores registers, FP state, mask and alt-stack config from the signal frame |
| 133 | rt_sigsuspend | Waits with a temporary mask; the original comes back when the handler returns |
| 137 | rt_sigtimedwait | Takes a pending signal from the set (with siginfo) or waits, EAGAIN on timeout |
| 132 | sigaltstack | Alternate signal stack (SS_ONSTACK reported while on it, EPERM to change it then, SS_AUTODISARM, ENOMEM below MINSIGSTKSZ) |
| 136 | rt_sigpending | Signals raised but not yet delivered |
| 129 | kill | Its own pid locally; another pid, 0 (my group), -pgid (that group) and -1 (everyone but init and me) on the host, across processes; a suspended fork parent gets the signal queued until it resumes; a zombie accepts it; else ESRCH |
| 130 | tkill | A thread of this process (ESRCH otherwise) |
| 131 | tgkill | A thread of this process (tgid must be its pid) |

Delivery builds the Linux riscv64 `rt_sigframe` (siginfo + ucontext with pc, x1–x31, f0–f31, fcsr) on the
stack or alternate stack; handlers get `(signo, &siginfo, &ucontext)` and return through a trampoline in its
own private page. Signals are delivered at syscall boundaries and when an instruction budget runs out (a
busy loop still gets SIGINT/SIGALRM); an ignored signal never interrupts a blocking call; SA_RESTART
re-issues read/write/wait4/accept/recvfrom instead of returning EINTR. SIGCHLD carries the child's pid
and status; SIGILL/SIGTRAP reach an installed handler with `si_addr` = the faulting pc. Job-control stop
signals are ignored (there is no job control).

### Time (internal)

| Nr | Name | Notes |
|----|------|-------|
| 113 | clock_gettime | REALTIME (+COARSE, ALARM, TAI): wall-clock time with sub-ms precision (`performance.timeOrigin + performance.now()`); MONOTONIC (+RAW, COARSE), BOOTTIME: since the VM booted, never backwards; PROCESS / THREAD_CPUTIME: the host time the process's slices ran. EINVAL for other clocks |
| 114 | clock_getres | 1 µs (4 ms for the COARSE clocks) |
| 101 | nanosleep | Sleeps on the host clock (the VM parks; EINTR + `rem` on a signal). With other runnable guest threads it returns at once instead of stalling them |
| 115 | clock_nanosleep | As nanosleep; REALTIME / MONOTONIC / BOOTTIME / TAI, TIMER_ABSTIME in the clock's own time; EOPNOTSUPP on a CPU-time clock |
| 107 | timer_create | POSIX timers on any clock: SIGEV_SIGNAL (default SIGALRM, the id as value), SIGEV_THREAD, SIGEV_THREAD_ID, SIGEV_NONE; 32 per process; not inherited by fork, deleted by exec |
| 110 | timer_settime | One-shot or periodic, relative or TIMER_ABSTIME; the signal carries SI_TIMER, the id, the overrun count and the value |
| 108 | timer_gettime | Time left and the interval |
| 109 | timer_getoverrun | Expirations missed while the signal was pending |
| 111 | timer_delete | Also discards its pending signal |
| 103 | setitimer | ITIMER_REAL raises SIGALRM (one-shot or periodic; `alarm()` uses it); VIRTUAL/PROF accepted, never fire |
| 102 | getitimer | Remaining time and interval of ITIMER_REAL |

### Timerfd (internal)

| Nr | Name | Notes |
|----|------|-------|
| 85 | timerfd_create | Allocates a timer fd |
| 86 | timerfd_settime | Arms timer with absolute/relative expiry; supports intervals |

Timerfds integrate with ppoll/epoll — readiness compares `Date.now()` with the expiry (level-triggered: reporting doesn't consume it). A blocking read waits until the timer fires; with `TFD_NONBLOCK` it is `EAGAIN`.

### Epoll / Event (internal)

| Nr | Name | Notes |
|----|------|-------|
| 20 | epoll_create1 | Creates epoll instance |
| 21 | epoll_ctl | ADD, DEL, MOD operations |
| 22 | epoll_pwait | Readiness of pipes, sockets, eventfds, timerfds, files, stdio (EPOLLERR/EPOLLHUP always reported); context-switches on block |
| 19 | eventfd2 | Per-fd counter with epoll integration |
| 59 | pipe2 | Creates pipe pair. An empty pipe reads EOF once no writer is left, `EAGAIN` with O_NONBLOCK while one is; a write with no reader is `EPIPE` + SIGPIPE |
| 73 | ppoll | Readiness of pipes, the terminal, files, sockets, eventfd and timerfd; blocks until an fd is ready, the timeout passes or a signal arrives (other processes run meanwhile); EINVAL / EFAULT for a bad timeout |
| 72 | pselect6 | select on the same readiness model as ppoll (read: data, EOF, hangup; write: room or an error); blocks the same way; EBADF for a closed fd in a set, EINVAL for nfds outside 0..1024 or a bad timeout. The signal mask isn't applied |
| 26 | inotify_init1 | An instance on the kernel VFS (IN_NONBLOCK, IN_CLOEXEC): a pipe-like fd for read / poll / epoll that blocks while empty |
| 27 | inotify_add_watch | IN_CREATE / DELETE / MODIFY / ATTRIB / CLOSE_WRITE / MOVED_FROM+TO (paired cookies) / DELETE_SELF / MOVE_SELF, IN_ISDIR, ONLYDIR, DONT_FOLLOW, MASK_ADD / MASK_CREATE, ONESHOT. Not reported: IN_ACCESS, IN_OPEN, IN_CLOSE_NOWRITE. Watches go by path, so a renamed watched directory loses them |
| 28 | inotify_rm_watch | Removes the watch with an IN_IGNORED event |

### Sockets (internal)

| Nr | Name | Notes |
|----|------|-------|
| 198 | socket | AF_INET / AF_INET6 only, SOCK_STREAM / SOCK_DGRAM (AF_UNIX → EAFNOSUPPORT) |
| 199 | socketpair | AF_UNIX SOCK_STREAM (connected pair); datagram pairs EOPNOTSUPP |
| 200 | bind | Associates socket with port (EADDRINUSE if another socket listens on it) |
| 201 | listen | Marks socket as listening |
| 202 | accept | Legacy accept (calls accept4) |
| 242 | accept4 | Accept with flags (SOCK_NONBLOCK); pops from accept queue |
| 203 | connect | Connects to peer socket by port |
| 206 | sendto | Write to peer's recv buffer |
| 207 | recvfrom | Read from own recv buffer |
| 204 | getsockname | Returns bound address |
| 205 | getpeername | Returns peer address |
| 208 | setsockopt | Stub (returns 0) |
| 209 | getsockopt | SO_TYPE, SO_DOMAIN, SO_PROTOCOL, SO_ACCEPTCONN, SO_SNDBUF/RCVBUF, SO_ERROR; other options report 0 |
| 210 | shutdown | Marks socket as shutdown |

Sockets use 16KB ring buffers per slot. Connected sockets have peer indices — writing to a socket puts data in the peer's recv buffer.

### I/O Control (internal)

| Nr | Name | Notes |
|----|------|-------|
| 29 | ioctl | With a terminal (`setTty(true)`) on the std streams: TCGETS / TCSETS* (termios is the terminal's, shared by every process), TIOCGWINSZ / TIOCSWINSZ (SIGWINCH to the foreground group on a change), TCFLSH, TIOCGPGRP / TIOCSPGRP / TIOCGSID (job control). Without one, ENOTTY (so `isatty()` is false, which V8's init needs). FIONREAD: a terminal's, a pipe's or a file's readable bytes |
| 25 | fcntl | F_GETFL, F_SETFL (O_NONBLOCK), F_GETFD, F_SETFD, F_DUPFD |
| 23 | dup | Duplicate fd |
| 24 | dup3 | Duplicate fd to specific number |

### Identity (internal)

| Nr | Name | Notes |
|----|------|-------|
| 174 | getuid | Returns 0 (root) |
| 175 | geteuid | Returns 0 |
| 176 | getgid | Returns 0 |
| 177 | getegid | Returns 0 |
| 166 | umask | Returns 0o22 |
| 160 | uname | Reports "Linux 6.1.0 riscv64" hostname "nanovm" |
| 179 | sysinfo | Reports RAM size |
| 261 | prlimit64 | RLIMIT_NOFILE=1024, RLIMIT_STACK=8MB |
| 90 | capget | Reports all capabilities (root) |
| 278 | getrandom | Uses host Math.random() via emscripten_random |
| 167 | prctl | Stub (returns 0) |
| 259 | riscv_flush_icache | No-op (the interpreter re-reads guest memory each step) |
| 425 | io_uring_setup | Intentionally unavailable (ENOSYS) — callers fall back to thread-pool/epoll |

## Virtual Server Exports

These WASM exports let the JS host inject HTTP connections into listening sockets:

| Export | Signature | Purpose |
|--------|-----------|---------|
| `vm_inject_connection` | `(vm_ptr, port, req_ptr, req_len) -> conn_id` | Injects HTTP request into server's accept queue |
| `vm_read_response` | `(vm_ptr, conn_id, dst_ptr, dst_len) -> n` | Reads response bytes (>0=data, 0=waiting, -1=done) |
| `vm_close_connection` | `(vm_ptr, conn_id)` | Closes both sides of the virtual connection |
