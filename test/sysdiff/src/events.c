// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Pipes, readiness (ppoll/epoll), eventfd and timerfd vs real Linux.
#include "sys.h"

struct pollfd { i32 fd; i16 events; i16 revents; };
struct timespec { i64 sec; i64 nsec; };
struct itimerspec { struct timespec interval, value; };
struct epoll_event { u32 events; u32 pad; u64 data; } __attribute__((packed));
struct k_sigaction { u64 handler, flags, mask; };

int main(void) {
  // Ignore SIGPIPE so a write to a reader-less pipe returns EPIPE.
  struct k_sigaction ign = {SIG_IGN, 0, 0};
  T("ignore SIGPIPE", sc4(NR_rt_sigaction, SIGPIPE, &ign, 0, 8));

  i32 p[2];
  T("pipe2", sc2(NR_pipe2, p, 0));
  T("pipe fds", p[0] * 100 + p[1]);
  struct timespec zero = {0, 0};
  struct pollfd pf[2] = {{p[0], POLLIN, 0}, {p[1], POLLOUT, 0}};
  T("ppoll empty pipe", sc5(NR_ppoll, pf, 2, &zero, 0, 8));
  H("ppoll revents r", (u16)pf[0].revents);
  H("ppoll revents w", (u16)pf[1].revents);
  T("write pipe", sc3(NR_write, p[1], "abc", 3));
  pf[0].revents = pf[1].revents = 0;
  T("ppoll readable", sc5(NR_ppoll, pf, 1, &zero, 0, 8));
  H("ppoll revents r2", (u16)pf[0].revents);
  char buf[16];
  T("read pipe", sc3(NR_read, p[0], buf, 16));
  T("F_SETFL nonblock", sc3(NR_fcntl, p[0], F_SETFL, O_NONBLOCK));
  T("read empty nonblock", sc3(NR_read, p[0], buf, 16));
  T("close write end", sc1(NR_close, p[1]));
  T("read after writer closed", sc3(NR_read, p[0], buf, 16));
  pf[0].revents = 0;
  sc5(NR_ppoll, pf, 1, &zero, 0, 8);
  B("POLLHUP after writer closed", (pf[0].revents & POLLHUP) != 0);
  sc1(NR_close, p[0]);
  T("pipe2 again", sc2(NR_pipe2, p, O_CLOEXEC));
  T("F_GETFD pipe cloexec", sc3(NR_fcntl, p[0], F_GETFD, 0));
  sc1(NR_close, p[0]);
  T("write without reader", sc3(NR_write, p[1], "x", 1));
  sc1(NR_close, p[1]);
  T("ppoll timeout zero, no fds", sc5(NR_ppoll, 0, 0, &zero, 0, 8));
  struct timespec shortw = {0, 2000000};
  T("ppoll 2ms sleep", sc5(NR_ppoll, 0, 0, &shortw, 0, 8));
  // pselect6: the readiness of fd_sets.
  {
    int q[2];
    sc2(NR_pipe2, q, 0);
    u64 rs[16] = {0}, ws[16] = {0};
    struct timespec z0 = {0, 0}, t20 = {0, 20000000};
    rs[0] = 1ull << q[0];
    T("pselect6 empty pipe, zero timeout", sc6(72, q[0] + 1, (i64)rs, 0, 0, (i64)&z0, 0));
    H("  read set", rs[0]);
    rs[0] = 1ull << q[0];
    T("pselect6 times out on an idle pipe", sc6(72, q[0] + 1, (i64)rs, 0, 0, (i64)&t20, 0));
    sc3(NR_write, q[1], "s", 1);
    rs[0] = 1ull << q[0];
    ws[0] = 1ull << q[1];
    T("pselect6 readable + writable", sc6(72, q[1] + 1, (i64)rs, (i64)ws, 0, (i64)&z0, 0));
    B("  read bit", rs[0] == 1ull << q[0]);
    B("  write bit", ws[0] == 1ull << q[1]);
    rs[0] = 1ull << 60;
    T("pselect6 closed fd in a set", sc6(72, 61, (i64)rs, 0, 0, (i64)&z0, 0));
    T("pselect6 negative nfds", sc6(72, -1, 0, 0, 0, (i64)&z0, 0));
    T("pselect6 as a 20 ms sleep", sc6(72, 0, 0, 0, 0, (i64)&t20, 0));
    char b;
    sc3(NR_read, q[0], &b, 1);
    // Blocks until a child writes.
    i64 c = sc5(NR_clone, 17, 0, 0, 0, 0);
    if (c == 0) {
      struct timespec nap = {0, 30000000};
      sc2(NR_nanosleep, &nap, 0);
      sc3(NR_write, q[1], "w", 1);
      sc1(NR_exit_group, 0);
    }
    rs[0] = 1ull << q[0];
    T("pselect6 blocks until a writer writes", sc6(72, q[0] + 1, (i64)rs, 0, 0, 0, 0));
    i32 st;
    sc4(NR_wait4, c, &st, 0, 0);
    sc1(NR_close, q[0]);
    sc1(NR_close, q[1]);
  }
  // ppoll blocks until an fd is ready: here the write end's other holder, a
  // child, writes after a short sleep (a timeout of 0 used to come back at once).
  {
    int q[2];
    sc2(NR_pipe2, q, 0);
    i64 c = sc5(NR_clone, 17 /* SIGCHLD */, 0, 0, 0, 0);
    if (c == 0) {
      struct { i64 sec, nsec; } nap = { 0, 30000000 };
      sc2(NR_nanosleep, &nap, 0);
      sc3(NR_write, q[1], "w", 1);
      sc1(NR_exit_group, 0);
    }
    struct pollfd wp = { q[0], POLLIN, 0 };
    T("ppoll blocks until a writer writes", sc5(NR_ppoll, &wp, 1, 0, 0, 8));
    H("ppoll blocked revents", (u16)wp.revents);
    char b;
    sc3(NR_read, q[0], &b, 1);
    struct { i64 sec, nsec; } tmo = { 0, 20000000 };
    wp.revents = 0;
    T("ppoll times out on an empty pipe with a writer", sc5(NR_ppoll, &wp, 1, &tmo, 0, 8));
    struct { i64 sec, nsec; } badts = { 0, -1 };
    T("ppoll negative nsec", sc5(NR_ppoll, &wp, 1, &badts, 0, 8));
    T("ppoll timeout pointer unmapped", sc5(NR_ppoll, &wp, 1, 8, 0, 8));
    i32 st;
    sc4(NR_wait4, c, &st, 0, 0);
    sc1(NR_close, q[0]);
    sc1(NR_close, q[1]);
  }

  // eventfd: counter semantics
  i64 efd = T("eventfd2", sc2(NR_eventfd2, 3, 0));
  u64 v = 4;
  T("eventfd write", sc3(NR_write, efd, &v, 8));
  v = 0;
  T("eventfd read", sc3(NR_read, efd, &v, 8));
  T("eventfd value", (i64)v);
  T("eventfd short read", sc3(NR_read, efd, &v, 4));
  sc1(NR_close, efd);

  // timerfd: a relative one-shot expires once
  i64 tfd = T("timerfd_create", sc2(NR_timerfd_create, CLOCK_MONOTONIC, 0));
  struct itimerspec its = {{0, 0}, {0, 3000000}};
  T("timerfd_settime", sc4(NR_timerfd_settime, tfd, 0, &its, 0));
  u64 exp = 0;
  T("timerfd read (blocks until expiry)", sc3(NR_read, tfd, &exp, 8));
  T("expirations", (i64)exp);
  T("timerfd_create bad clock", sc2(NR_timerfd_create, 77, 0));
  sc1(NR_close, tfd);

  // epoll over a pipe
  i64 ep = T("epoll_create1", sc1(NR_epoll_create1, 0));
  sc2(NR_pipe2, p, 0);
  struct epoll_event ev = {EPOLLIN, 0, 42}, out[4];
  T("epoll_ctl add", sc4(NR_epoll_ctl, ep, EPOLL_CTL_ADD, p[0], &ev));
  T("epoll_ctl add twice", sc4(NR_epoll_ctl, ep, EPOLL_CTL_ADD, p[0], &ev));
  T("epoll_pwait idle", sc6(NR_epoll_pwait, ep, (i64)out, 4, 0, 0, 8));
  sc3(NR_write, p[1], "z", 1);
  T("epoll_pwait ready", sc6(NR_epoll_pwait, ep, (i64)out, 4, 0, 0, 8));
  T("epoll data", (i64)out[0].data);
  H("epoll events", out[0].events);
  T("epoll_ctl bad fd", sc4(NR_epoll_ctl, ep, EPOLL_CTL_ADD, 99, &ev));
  // futex with one thread: the value check, wakes with no waiter, a timeout,
  // and the argument errors.
  {
    static int fw = 7;
    struct { i64 sec, nsec; } ts = { 0, 2000000 };
    T("futex WAIT value changed", sc6(98, (i64)&fw, 128, 8, 0, 0, 0));
    T("futex WAKE no waiters", sc6(98, (i64)&fw, 129, 1, 0, 0, 0));
    T("futex WAIT times out", sc6(98, (i64)&fw, 128, 7, (i64)&ts, 0, 0));
    T("futex WAIT unaligned", sc6(98, (i64)&fw + 1, 128, 7, 0, 0, 0));
    T("futex WAIT_BITSET bitset 0", sc6(98, (i64)&fw, 9 | 128, 7, 0, 0, 0));
    T("futex unknown op", sc6(98, (i64)&fw, 99 | 128, 0, 0, 0, 0));
    T("futex WAIT bad timeout", sc6(98, (i64)&fw, 128, 7, 8, 0, 0));
    static int fw2 = 10;
    T("futex WAKE_BITSET no waiters", sc6(98, (i64)&fw, 10 | 128, 1, 0, 0, 0xffffffff));
    T("futex CMP_REQUEUE value changed", sc6(98, (i64)&fw, 4 | 128, 1, 1, (i64)&fw2, 8));
    T("futex CMP_REQUEUE no waiters", sc6(98, (i64)&fw, 4 | 128, 1, 1, (i64)&fw2, 7));
    // WAKE_OP: *fw2 += 5 (op 1, oparg 5), compare oldval == 10 (cmp 0, cmparg 10).
    T("futex WAKE_OP", sc6(98, (i64)&fw, 5 | 128, 1, 1, (i64)&fw2, (1 << 28) | (0 << 24) | (5 << 12) | 10));
    T("futex WAKE_OP stored", fw2);
    // FUTEX_OP_OPARG_SHIFT: *fw2 |= 1 << 4.
    T("futex WAKE_OP shift", sc6(98, (i64)&fw, 5 | 128, 1, 1, (i64)&fw2, (8u << 28) | (2 << 28) | (4 << 12)));
    T("futex WAKE_OP shift stored", fw2);
    T("futex WAKE_OP bad op", sc6(98, (i64)&fw, 5 | 128, 1, 1, (i64)&fw2, (5 << 28)));
    T("futex CLOCK_REALTIME on WAIT", sc6(98, (i64)&fw, 0 | 128 | 256, 8, 0, 0, 0));
  }
  return 0;
}
