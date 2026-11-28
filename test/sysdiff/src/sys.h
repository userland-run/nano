// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Freestanding riscv64 Linux syscall harness for the syscall differential
// (v1.0 WS-2c). No libc: every call below is exactly one `ecall`, so a diff
// between nano and real Linux (qemu-user) is a diff in the syscall ABI itself.
//
// Output contract: one line per check, `label: value`. Values must not
// depend on the environment (no pids, times, inode numbers, addresses) — print
// a predicate (`>0`, `yes`) instead. Errors print as -ENAME.
#pragma once

typedef unsigned long u64;
typedef long i64;
typedef unsigned int u32;
typedef int i32;
typedef unsigned short u16;
typedef short i16;
typedef unsigned char u8;

// asm-generic syscall numbers (riscv64)
enum {
  NR_getcwd = 17, NR_eventfd2 = 19, NR_epoll_create1 = 20, NR_epoll_ctl = 21, NR_epoll_pwait = 22,
  NR_dup = 23, NR_dup3 = 24, NR_fcntl = 25, NR_ioctl = 29, NR_mkdirat = 34, NR_unlinkat = 35,
  NR_symlinkat = 36, NR_linkat = 37, NR_ftruncate = 46, NR_faccessat = 48,
  NR_chdir = 49, NR_fchmod = 52, NR_fchmodat = 53, NR_openat = 56, NR_close = 57, NR_pipe2 = 59,
  NR_getdents64 = 61, NR_lseek = 62, NR_read = 63, NR_write = 64, NR_readv = 65, NR_writev = 66,
  NR_pread64 = 67, NR_pwrite64 = 68, NR_preadv = 69, NR_pwritev = 70, NR_sendfile = 71,
  NR_ppoll = 73, NR_readlinkat = 78, NR_newfstatat = 79, NR_fstat = 80, NR_sync = 81,
  NR_fsync = 82, NR_fdatasync = 83, NR_timerfd_create = 85, NR_timerfd_settime = 86,
  NR_utimensat = 88, NR_exit = 93, NR_exit_group = 94, NR_set_tid_address = 96,
  NR_set_robust_list = 99, NR_nanosleep = 101, NR_setitimer = 103, NR_clock_gettime = 113,
  NR_sched_getaffinity = 123, NR_sched_yield = 124, NR_kill = 129, NR_tkill = 130,
  NR_tgkill = 131, NR_sigaltstack = 132, NR_rt_sigsuspend = 133, NR_rt_sigaction = 134,
  NR_rt_sigprocmask = 135, NR_rt_sigpending = 136, NR_rt_sigreturn = 139, NR_uname = 160,
  NR_umask = 166, NR_prctl = 167, NR_gettimeofday = 169, NR_getpid = 172, NR_getppid = 173,
  NR_getuid = 174, NR_geteuid = 175, NR_getgid = 176, NR_getegid = 177, NR_gettid = 178,
  NR_sysinfo = 179, NR_socket = 198, NR_socketpair = 199, NR_bind = 200, NR_listen = 201,
  NR_accept = 202, NR_connect = 203, NR_getsockname = 204, NR_getpeername = 205,
  NR_sendto = 206, NR_recvfrom = 207, NR_setsockopt = 208, NR_getsockopt = 209,
  NR_shutdown = 210, NR_brk = 214, NR_munmap = 215, NR_mremap = 216, NR_clone = 220,
  NR_execve = 221, NR_mmap = 222, NR_mprotect = 226, NR_madvise = 233, NR_accept4 = 242,
  NR_wait4 = 260, NR_prlimit64 = 261, NR_syncfs = 267, NR_getrandom = 278,
  NR_renameat2 = 276, NR_memfd_create = 279, NR_statx = 291,
};

#define AT_FDCWD (-100)
#define AT_REMOVEDIR 0x200
#define AT_SYMLINK_NOFOLLOW 0x100
#define O_RDONLY 0
#define O_WRONLY 1
#define O_RDWR 2
#define O_CREAT 0x40
#define O_EXCL 0x80
#define O_TRUNC 0x200
#define O_APPEND 0x400
#define O_NONBLOCK 0x800
#define O_DIRECTORY 0x10000
#define O_CLOEXEC 0x80000
#define F_DUPFD 0
#define F_GETFD 1
#define F_SETFD 2
#define F_GETFL 3
#define F_SETFL 4
#define F_DUPFD_CLOEXEC 1030
#define SEEK_SET 0
#define SEEK_CUR 1
#define SEEK_END 2
#define SIGKILL 9
#define SIGUSR1 10
#define SIGUSR2 12
#define SIGPIPE 13
#define SIGTERM 15
#define SIGCHLD 17
#define SIGSTOP 19
#define SIG_BLOCK 0
#define SIG_UNBLOCK 1
#define SIG_SETMASK 2
#define SIG_DFL 0
#define SIG_IGN 1
#define POLLIN 1
#define POLLOUT 4
#define POLLHUP 0x10
#define EPOLLIN 1
#define EPOLLOUT 4
#define EPOLL_CTL_ADD 1
#define CLOCK_REALTIME 0
#define CLOCK_MONOTONIC 1
#define AF_UNIX 1
#define AF_INET 2
#define SOCK_STREAM 1
#define SOL_SOCKET 1
#define SO_REUSEADDR 2
#define SO_TYPE 3
#define SO_ERROR 4
#define SHUT_WR 1
#define STATX_BASIC_STATS 0x7ff
#define RLIMIT_NOFILE 7
#define PROT_READ 1
#define PROT_WRITE 2
#define MAP_PRIVATE 2
#define MAP_ANONYMOUS 0x20
#define MREMAP_MAYMOVE 1
#define MADV_DONTNEED 4

static inline i64 sc6(i64 n, i64 a, i64 b, i64 c, i64 d, i64 e, i64 f) {
  register i64 a0 __asm__("a0") = a, a1 __asm__("a1") = b, a2 __asm__("a2") = c;
  register i64 a3 __asm__("a3") = d, a4 __asm__("a4") = e, a5 __asm__("a5") = f;
  register i64 a7 __asm__("a7") = n;
  __asm__ volatile("ecall" : "+r"(a0) : "r"(a1), "r"(a2), "r"(a3), "r"(a4), "r"(a5), "r"(a7) : "memory");
  return a0;
}
#define sc0(n) sc6(n, 0, 0, 0, 0, 0, 0)
#define sc1(n, a) sc6(n, (i64)(a), 0, 0, 0, 0, 0)
#define sc2(n, a, b) sc6(n, (i64)(a), (i64)(b), 0, 0, 0, 0)
#define sc3(n, a, b, c) sc6(n, (i64)(a), (i64)(b), (i64)(c), 0, 0, 0)
#define sc4(n, a, b, c, d) sc6(n, (i64)(a), (i64)(b), (i64)(c), (i64)(d), 0, 0)
#define sc5(n, a, b, c, d, e) sc6(n, (i64)(a), (i64)(b), (i64)(c), (i64)(d), (i64)(e), 0)

// The compiler may emit calls to these for struct copies / zeroing.
void *memset(void *d, int c, u64 n) { u8 *p = d; while (n--) *p++ = (u8)c; return d; }
void *memcpy(void *d, const void *s, u64 n) { u8 *p = d; const u8 *q = s; while (n--) *p++ = *q++; return d; }
static inline u64 slen(const char *s) { u64 n = 0; while (s[n]) n++; return n; }
static inline int mem_eq(const void *a, const void *b, u64 n) { const u8 *p = a, *q = b; while (n--) if (*p++ != *q++) return 0; return 1; }

// ---- output (unbuffered across fork: flushed per line) ----
static char obuf[256];
static int olen;
static void flush(void) { if (olen) sc3(NR_write, 1, obuf, olen); olen = 0; }
static void put(const char *s) { while (*s) { if (olen == (int)sizeof obuf) flush(); obuf[olen++] = *s++; } }
static void putu(u64 v) { char t[24]; int i = 0; do t[i++] = (char)('0' + v % 10); while (v /= 10); while (i) { char c[2] = {t[--i], 0}; put(c); } }
static void puti(i64 v) { if (v < 0) { put("-"); putu((u64)-v); } else putu((u64)v); }
static void puthex(u64 v) {
  const char *h = "0123456789abcdef"; char t[19] = "0x"; int i = 2, s = 60;
  while (s > 0 && !((v >> s) & 15)) s -= 4;
  for (; s >= 0; s -= 4) t[i++] = h[(v >> s) & 15];
  t[i] = 0; put(t);
}

static const char *ename(i64 e) {
  switch (e) {
    case 1: return "EPERM"; case 2: return "ENOENT"; case 3: return "ESRCH"; case 4: return "EINTR";
    case 5: return "EIO"; case 7: return "E2BIG"; case 8: return "ENOEXEC"; case 9: return "EBADF";
    case 10: return "ECHILD"; case 11: return "EAGAIN"; case 12: return "ENOMEM"; case 13: return "EACCES";
    case 14: return "EFAULT"; case 16: return "EBUSY"; case 17: return "EEXIST"; case 18: return "EXDEV";
    case 20: return "ENOTDIR"; case 21: return "EISDIR"; case 22: return "EINVAL"; case 24: return "EMFILE";
    case 25: return "ENOTTY"; case 27: return "EFBIG"; case 28: return "ENOSPC"; case 29: return "ESPIPE";
    case 30: return "EROFS"; case 32: return "EPIPE"; case 34: return "ERANGE"; case 36: return "ENAMETOOLONG";
    case 38: return "ENOSYS"; case 39: return "ENOTEMPTY"; case 40: return "ELOOP"; case 88: return "ENOTSOCK";
    case 95: return "EOPNOTSUPP"; case 97: return "EAFNOSUPPORT"; case 98: return "EADDRINUSE";
    case 103: return "ECONNABORTED"; case 104: return "ECONNRESET"; case 106: return "EISCONN";
    case 107: return "ENOTCONN"; case 110: return "ETIMEDOUT"; case 111: return "ECONNREFUSED";
    case 115: return "EINPROGRESS";
    default: return 0;
  }
}

/** `label: <r>` — a non-negative result as a number, an error as -ENAME. */
static i64 T(const char *label, i64 r) {
  put(label); put(": ");
  if (r < 0 && r > -4096) { const char *n = ename(-r); put("-"); if (n) put(n); else putu((u64)-r); }
  else puti(r);
  put("\n"); flush();
  return r;
}
/** `label: <text>`. */
static void S(const char *label, const char *v) { put(label); put(": "); put(v); put("\n"); flush(); }
/** `label: yes|no`. */
static void B(const char *label, int ok) { S(label, ok ? "yes" : "no"); }
/** `label: 0x…`. */
static void H(const char *label, u64 v) { put(label); put(": "); puthex(v); put("\n"); flush(); }
/** `label: ok` when r >= 0, else the error (for calls whose success value varies). */
static i64 OK(const char *label, i64 r) { if (r >= 0) { S(label, "ok"); return r; } return T(label, r); }

int main(void);
// No crt0: set up gp ourselves (gcc addresses small globals relative to it).
__asm__(".section .text._start\n.global _start\n_start:\n"
        "  .option push\n  .option norelax\n  la gp, __global_pointer$\n  .option pop\n"
        "  call main\n  li a7, 94\n  ecall\n");
