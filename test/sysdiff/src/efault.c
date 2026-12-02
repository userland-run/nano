// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Bad user pointers vs Linux: a syscall that copies from or to guest memory
// fails with EFAULT where the guest itself couldn't access it: page 0, below
// the image, a PROT_NONE page, and, for what the kernel writes, a read-only
// page (from which an input is read fine). Found by the nightly fuzz: a
// pselect6 whose fd set pointed into page 0 waited forever instead of failing.
// (clock_getres isn't here: qemu-user, the oracle, ignores its copy-out
// failure and returns 0; Linux and nano return EFAULT.)
#include "sys.h"

#define NR_pselect6 72
#define NR_futex 98
#define NR_getitimer 102
#define NR_timer_create 107
#define NR_timer_gettime 108
#define NR_timer_settime 110
#define NR_timer_delete 111
#define NR_clock_nanosleep 115
#define NR_rt_sigtimedwait 137
#define NR_times 153
#define NR_getrusage 165
#define NR_copy_file_range 285
#define PROT_NONE 0
#define AT_FDCWD (-100)
#define AF_UNIX 1
#define SOCK_STREAM 1
#define SOL_SOCKET 1
#define SO_TYPE 3
#define FUTEX_WAKE 1
#define POLLIN 1

struct iovec { u64 base, len; };
struct pollfd { i32 fd; i16 events, revents; };

static u8 *Z = (u8 *)0x13;   // page 0
static u8 *Bl = (u8 *)0x2000; // below the image
static u8 *N;                // PROT_NONE
static u8 *R;                // PROT_READ (zeros)

/// One line per bad pointer: "<what> <Z|B|N|R>: <result>".
static void each(const char *what, i64 (*call)(u8 *), int with_ro) {
  u8 *ptrs[4] = { Z, Bl, N, R };
  const char *tags[4] = { " Z", " B", " N", " R" };
  for (int i = 0; i < (with_ro ? 4 : 3); i++) {
    char label[48];
    int k = 0;
    for (const char *s = what; *s && k < 40; s++) label[k++] = *s;
    for (const char *s = tags[i]; *s; s++) label[k++] = *s;
    label[k] = 0;
    T(label, call(ptrs[i]));
  }
}

static i64 g_file, g_timer;
static i32 g_pipe[2];
static u8 g_buf[64];

// Outputs: the kernel writes there.
static i64 c_getcwd(u8 *p) { return sc2(NR_getcwd, (i64)p, 64); }
static i64 c_pipe2(u8 *p) { return sc2(NR_pipe2, (i64)p, 0); }
static i64 c_read(u8 *p) { sc3(NR_lseek, g_file, 0, 0); return sc3(NR_read, g_file, (i64)p, 8); }
static i64 c_pread(u8 *p) { return sc4(NR_pread64, g_file, (i64)p, 8, 0); }
static i64 c_readv(u8 *p) {
  struct iovec v[2] = { { (u64)g_buf, 2 }, { (u64)p, 6 } };
  sc3(NR_lseek, g_file, 0, 0);
  return sc3(NR_readv, g_file, (i64)v, 2);
}
static i64 c_clock_gettime(u8 *p) { return sc2(NR_clock_gettime, 1, (i64)p); }
static i64 c_getrandom(u8 *p) { return sc3(NR_getrandom, (i64)p, 8, 0); }
static i64 c_getitimer(u8 *p) { return sc2(NR_getitimer, 0, (i64)p); }
static i64 c_timer_gettime(u8 *p) { return sc2(NR_timer_gettime, g_timer, (i64)p); }
static i64 c_sigpending(u8 *p) { return sc2(NR_rt_sigpending, (i64)p, 8); }
static i64 c_sigprocmask_old(u8 *p) { return sc4(NR_rt_sigprocmask, 0, 0, (i64)p, 8); }
static i64 c_sigaction_old(u8 *p) { return sc4(NR_rt_sigaction, 10, 0, (i64)p, 8); }
static i64 c_getrusage(u8 *p) { return sc2(NR_getrusage, 0, (i64)p); }
static i64 c_times(u8 *p) { i64 r = sc1(NR_times, (i64)p); return r < 0 && r > -4096 ? r : 0; }
static i64 c_socketpair(u8 *p) { return sc4(NR_socketpair, AF_UNIX, SOCK_STREAM, 0, (i64)p); }
static i64 c_getsockopt(u8 *p) {
  i32 sv[2];
  sc4(NR_socketpair, AF_UNIX, SOCK_STREAM, 0, (i64)sv);
  u32 len = 4;
  i64 r = sc5(NR_getsockopt, sv[0], SOL_SOCKET, SO_TYPE, (i64)p, (i64)&len);
  sc1(NR_close, sv[0]); sc1(NR_close, sv[1]);
  return r;
}

// Inputs: the kernel only reads them (a read-only page is fine).
static i64 c_write(u8 *p) { return sc3(NR_write, g_pipe[1], (i64)p, 4); }
static i64 c_pwrite(u8 *p) { return sc4(NR_pwrite64, g_file, (i64)p, 4, 32); }
static i64 c_writev(u8 *p) {
  struct iovec v[2] = { { (u64)g_buf, 2 }, { (u64)p, 2 } };
  return sc3(NR_writev, g_pipe[1], (i64)v, 2);
}
static i64 c_iov_array(u8 *p) { return sc3(NR_writev, g_pipe[1], (i64)p, 1); }
static i64 c_nanosleep(u8 *p) { return sc2(NR_nanosleep, (i64)p, 0); }
static i64 c_clock_nanosleep(u8 *p) { return sc4(NR_clock_nanosleep, 1, 0, (i64)p, 0); }
static i64 c_sigaction_act(u8 *p) { return sc4(NR_rt_sigaction, 10, (i64)p, 0, 8); }
static i64 c_sigprocmask_set(u8 *p) { return sc4(NR_rt_sigprocmask, 2, (i64)p, 0, 8); }
static i64 c_sigsuspend(u8 *p) { return sc2(NR_rt_sigsuspend, (i64)p, 8); }
static i64 c_sigtimedwait(u8 *p) { u64 ts[2] = { 0, 0 }; return sc4(NR_rt_sigtimedwait, (i64)p, 0, (i64)ts, 8); }
static i64 c_setitimer(u8 *p) { return sc3(NR_setitimer, 0, (i64)p, 0); }
static i64 c_timer_settime(u8 *p) { return sc4(NR_timer_settime, g_timer, 0, (i64)p, 0); }
static i64 c_timer_create(u8 *p) {
  i32 id = -1;
  i64 r = sc3(NR_timer_create, 1, (i64)p, (i64)&id);
  if (r == 0) sc1(NR_timer_delete, id);
  return r;
}
static i64 c_futex_wake(u8 *p) { return sc6(NR_futex, (i64)p, FUTEX_WAKE, 1, 0, 0, 0); }

// In and out: the kernel reads and writes back.
static i64 c_ppoll(u8 *p) { u64 ts[2] = { 0, 0 }; return sc5(NR_ppoll, (i64)p, 1, (i64)ts, 0, 8); }
static i64 c_pselect6(u8 *p) { u64 ts[2] = { 0, 0 }; return sc6(NR_pselect6, 1, (i64)p, 0, 0, (i64)ts, 0); }
static i64 c_pselect6_wr(u8 *p) { u64 ts[2] = { 0, 0 }; return sc6(NR_pselect6, 1, 0, (i64)p, 0, (i64)ts, 0); }
static i64 c_sendfile(u8 *p) { return sc4(NR_sendfile, g_pipe[1], g_file, (i64)p, 1); }
static i64 c_copy_file_range(u8 *p) { return sc6(NR_copy_file_range, g_file, (i64)p, g_file, 0, 1, 0); }

int main(void) {
  N = (u8 *)sc6(NR_mmap, 0, 4096, PROT_NONE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  R = (u8 *)sc6(NR_mmap, 0, 4096, PROT_READ, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  g_file = sc4(NR_openat, AT_FDCWD, (i64)"/tmp/sd-efault", O_RDWR | O_CREAT | O_TRUNC, 0600);
  sc3(NR_write, g_file, (i64)"0123456789abcdef0123456789abcdef", 32);
  sc2(NR_pipe2, (i64)g_pipe, 0);
  i32 tid = -1;
  sc3(NR_timer_create, 1, 0, (i64)&tid);
  g_timer = tid;

  each("getcwd", c_getcwd, 1);
  each("pipe2", c_pipe2, 1);
  each("read", c_read, 1);
  each("pread64", c_pread, 1);
  each("readv", c_readv, 1);
  each("clock_gettime", c_clock_gettime, 1);
  each("getrandom", c_getrandom, 1);
  each("getitimer", c_getitimer, 1);
  each("timer_gettime", c_timer_gettime, 1);
  each("rt_sigpending", c_sigpending, 1);
  each("rt_sigprocmask old", c_sigprocmask_old, 1);
  each("rt_sigaction old", c_sigaction_old, 1);
  each("getrusage", c_getrusage, 1);
  each("times", c_times, 1);
  each("socketpair", c_socketpair, 1);
  each("getsockopt", c_getsockopt, 1);

  each("write", c_write, 1);
  each("pwrite64", c_pwrite, 1);
  each("writev", c_writev, 1);
  each("writev iov", c_iov_array, 1);
  each("nanosleep", c_nanosleep, 1);
  each("clock_nanosleep", c_clock_nanosleep, 1);
  each("rt_sigaction act", c_sigaction_act, 1);
  each("rt_sigprocmask set", c_sigprocmask_set, 1);
  each("rt_sigsuspend", c_sigsuspend, 0); // a readable all-clear mask would wait forever
  each("rt_sigtimedwait", c_sigtimedwait, 1);
  each("setitimer", c_setitimer, 1);
  each("timer_settime", c_timer_settime, 1);
  each("timer_create", c_timer_create, 1);
  // (no read-only case: qemu-user faults a FUTEX_WAKE there; Linux takes a read-only key)
  each("futex wake", c_futex_wake, 0);

  each("ppoll", c_ppoll, 1);
  each("pselect6 read", c_pselect6, 1);
  each("pselect6 write", c_pselect6_wr, 1);
  each("sendfile off", c_sendfile, 1);
  each("copy_file_range off", c_copy_file_range, 1);

  sc3(NR_unlinkat, AT_FDCWD, (i64)"/tmp/sd-efault", 0);
  S("done", "efault");
  return 0;
}

