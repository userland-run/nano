// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Processes, identity, limits, clocks, memory mapping vs real Linux.
#include "sys.h"

struct timespec { i64 sec; i64 nsec; };
struct rlimit { u64 cur, max; };
struct utsname { char sysname[65], nodename[65], release[65], version[65], machine[65], domain[65]; };

#define NR_rt_sigtimedwait 137

static int wexitstatus(i32 s) { return (s >> 8) & 0xff; }
static int wtermsig(i32 s) { return s & 0x7f; }
static int wifexited(i32 s) { return (s & 0x7f) == 0; }

static i64 fork_(void) { return sc5(NR_clone, SIGCHLD, 0, 0, 0, 0); }

int main(void) {
  i64 me = sc0(NR_getpid);
  B("getpid > 0", me > 0);
  B("getppid >= 0", sc0(NR_getppid) >= 0);
  // Ids depend on who runs the oracle (root in Docker, uid 1001 on CI): only
  // compare their relations, never their values.
  B("getuid == geteuid", sc0(NR_getuid) == sc0(NR_geteuid));
  B("getgid == getegid", sc0(NR_getgid) == sc0(NR_getegid));
  B("getuid >= 0", sc0(NR_getuid) >= 0);
  i64 old = sc1(NR_umask, 022);
  T("umask returns previous", sc1(NR_umask, old));

  // fork + exit status
  i32 st = 0;
  i64 c = fork_();
  if (c == 0) { sc1(NR_exit_group, 7); }
  B("fork returns child pid", c > 0);
  i64 w = sc4(NR_wait4, c, &st, 0, 0);
  B("wait4 returns child", w == c);
  B("WIFEXITED", wifexited(st));
  T("WEXITSTATUS", wexitstatus(st));

  // child sees itself as a new process whose parent is us
  c = fork_();
  if (c == 0) {
    i64 ok = sc0(NR_getppid) == me && sc0(NR_getpid) != me;
    sc1(NR_exit_group, ok ? 0 : 1);
  }
  sc4(NR_wait4, c, &st, 0, 0);
  T("child getppid/getpid sane (0 = yes)", wexitstatus(st));

  // death by signal is reported as such
  c = fork_();
  if (c == 0) { sc2(NR_kill, sc0(NR_getpid), SIGTERM); for (;;) {} }
  sc4(NR_wait4, c, &st, 0, 0);
  B("WIFSIGNALED", !wifexited(st));
  T("WTERMSIG", wtermsig(st));

  // fork shares nothing writable: a child's store isn't seen by the parent
  static volatile int cell = 1;
  c = fork_();
  if (c == 0) { cell = 99; sc1(NR_exit_group, cell == 99 ? 0 : 1); }
  sc4(NR_wait4, c, &st, 0, 0);
  T("child wrote its own copy (0 = yes)", wexitstatus(st));
  T("parent copy untouched", cell);
  // Process groups and sessions, in a child: how the corpus itself was started
  // (a group leader in a container, not one under CI's shell) can't matter.
  c = fork_();
  if (c == 0) {
    i64 cp = sc0(NR_getpid);
    T("setpgid(0, 0)", sc2(154, 0, 0));
    B("getpgid(0) == getpid", sc1(155, 0) == cp);
    B("getpgid(getpid) == getpid", sc1(155, cp) == cp);
    T("setsid as a group leader", sc0(157));
    T("getpgid no such pid", sc1(155, 0x7ffffff0));
    T("getsid no such pid", sc1(156, 0x7ffffff0));
    T("setpgid negative pgid", sc2(154, 0, -5));
    T("setpgid no such pid", sc2(154, 0x7ffffff0, 0));
    T("kill(0, 0): my group", sc2(NR_kill, 0, 0));
    T("kill(-my pgid, 0)", sc2(NR_kill, -cp, 0));
    T("kill(-no such group, 0)", sc2(NR_kill, -0x7ffffff0, 0));
    i64 g = fork_();
    if (g == 0) {
      i64 gp = sc0(NR_getpid);
      B("a child starts in its parent's group", sc1(155, 0) == cp);
      B("setsid returns the new session (= pid)", sc0(157) == gp);
      B("getsid(0) == getpid", sc1(156, 0) == gp);
      B("getpgid(0) == getpid after setsid", sc1(155, 0) == gp);
      T("setpgid into a group of another session", sc2(154, 0, cp));
      T("setsid again (a leader now)", sc0(157));
      sc1(NR_exit_group, 0);
    }
    sc4(NR_wait4, g, &st, 0, 0);
    i64 h = fork_();
    if (h == 0) { for (;;) sc0(NR_sched_yield); }
    T("setpgid(child, child): its own group", sc2(154, h, h));
    B("the child leads it", sc1(155, h) == h);
    T("kill(-child group, SIGKILL)", sc2(NR_kill, -h, 9));
    sc4(NR_wait4, h, &st, 0, 0);
    B("the group's member died of SIGKILL", !wifexited(st) && wtermsig(st) == 9);
    sc1(NR_exit_group, 0);
  }
  sc4(NR_wait4, c, &st, 0, 0);
  T("group/session checks child exit", wexitstatus(st));
  // wait4 options and selection, waitid, getrusage.
  {
    struct { i64 sec, nsec; } nap = { 0, 40000000 };
    c = fork_();
    if (c == 0) { sc2(NR_nanosleep, &nap, 0); sc1(NR_exit_group, 3); }
    T("wait4 WNOHANG, child running", sc4(NR_wait4, c, &st, 1, 0));
    T("wait4 unknown option", sc4(NR_wait4, c, &st, 0x10, 0));
    u64 ru[18];
    B("wait4 reaps it", sc4(NR_wait4, c, &st, 0, ru) == c);
    T("its status", wexitstatus(st));
    // A child in its own group: wait4(0) (my group) has none to wait for; wait4(-pgid) does.
    c = fork_();
    if (c == 0) { sc2(NR_nanosleep, &nap, 0); sc1(NR_exit_group, 4); }
    sc2(154, c, c);
    T("wait4(0) WNOHANG, my group has no children", sc4(NR_wait4, 0, &st, 1, 0));
    B("wait4(-pgid) reaps the child in that group", sc4(NR_wait4, -c, &st, 0, 0) == c);
    T("its status", wexitstatus(st));
    // waitid: WNOHANG zeroes si_pid; WNOWAIT leaves the zombie; WEXITED fills siginfo.
    struct { i32 signo, errno_, code, pad; i32 pid, uid, status; u8 rest[100]; } si;
    c = fork_();
    if (c == 0) { sc2(NR_nanosleep, &nap, 0); sc1(NR_exit_group, 5); }
    si.pid = -1;
    T("waitid WNOHANG, child running", sc5(95, 1, c, &si, 4 | 1, 0));
    T("waitid WNOHANG si_pid", si.pid);
    T("waitid WNOWAIT", sc5(95, 1, c, &si, 4 | 0x1000000, 0));
    B("waitid si_pid", si.pid == c);
    T("waitid si_signo", si.signo);
    T("waitid si_code", si.code);
    T("waitid si_status", si.status);
    T("waitid again (WNOWAIT left it)", sc5(95, 0, 0, &si, 4, 0));
    B("  si_pid", si.pid == c);
    T("waitid no children", sc5(95, 0, 0, &si, 4, 0));
    T("waitid no options", sc5(95, 0, 0, &si, 0, 0));
    T("waitid bad idtype", sc5(95, 7, 0, &si, 4, 0));
    T("getrusage self", sc2(165, 0, ru));
    T("getrusage children", sc2(165, -1, ru));
    T("getrusage bad who", sc2(165, 5, ru));
  }
  T("wait4 no children", sc4(NR_wait4, -1, &st, 0, 0));
  T("wait4 WNOHANG no children", sc4(NR_wait4, -1, &st, 1, 0));

  // uname: only the stable fields
  struct utsname u;
  T("uname", sc1(NR_uname, &u));
  S("sysname", u.sysname);
  S("machine", u.machine);

  // randomness
  u8 r[64];
  T("getrandom 64", sc3(NR_getrandom, r, 64, 0));
  T("getrandom 0", sc3(NR_getrandom, r, 0, 0));
  T("getrandom bad flags", sc3(NR_getrandom, r, 8, 0x100));
  // Quality, not just shape: 64 KiB of getrandom output must look uniform. For
  // 256 bins chi-square averages 255 (sd ~23); > 400 is ~never a good CSPRNG.
  static u8 big[65536];
  static u32 hist[256];
  T("getrandom 64 KiB", sc3(NR_getrandom, big, sizeof big, 0));
  for (u32 i = 0; i < sizeof big; i++) hist[big[i]]++;
  u64 chi = 0;
  for (int i = 0; i < 256; i++) { i64 d = (i64)hist[i] - 256; chi += (u64)(d * d); }
  B("getrandom bytes uniform (chi-square < 400)", chi / 256 < 400);

  // limits / scheduling
  struct rlimit rl = {0, 0};
  T("prlimit64 NOFILE get", sc4(NR_prlimit64, 0, RLIMIT_NOFILE, 0, &rl));
  B("NOFILE soft > 0", rl.cur > 0);
  B("NOFILE soft <= hard", rl.cur <= rl.max);
  u64 mask[16] = {0};
  i64 aff = sc3(NR_sched_getaffinity, 0, sizeof mask, mask);
  B("sched_getaffinity ok", aff > 0);
  B("at least one cpu", mask[0] != 0);
  T("sched_getaffinity tiny buf", sc3(NR_sched_getaffinity, 0, 1, mask));
  T("sched_yield", sc0(NR_sched_yield));
  // (set_robust_list isn't checked: qemu-user returns ENOSYS for it.)
  static i32 tidw;
  B("set_tid_address returns tid", sc1(NR_set_tid_address, &tidw) == sc0(NR_gettid));

  // clocks
  struct timespec t0, t1, d = {0, 2000000};
  T("clock_gettime MONOTONIC", sc2(NR_clock_gettime, CLOCK_MONOTONIC, &t0));
  T("nanosleep 2ms", sc2(NR_nanosleep, &d, 0));
  sc2(NR_clock_gettime, CLOCK_MONOTONIC, &t1);
  i64 dt = (t1.sec - t0.sec) * 1000000000 + (t1.nsec - t0.nsec);
  B("monotonic advanced >= 2ms", dt >= 2000000);
  T("clock_gettime REALTIME", sc2(NR_clock_gettime, CLOCK_REALTIME, &t0));
  B("realtime after 2020", t0.sec > 1577836800);
  T("clock_gettime bad clock", sc2(NR_clock_gettime, 99, &t0));

  // Clocks: CPU time grows with work; resolutions; an absolute monotonic sleep; times().
  {
    struct timespec c0, c1, m0, m1, res;
    sc2(NR_clock_gettime, 2, &c0);
    volatile u64 spin = 0;
    for (u64 i = 0; i < 20000000; i++) spin += i;
    sc2(NR_clock_gettime, 2, &c1);
    B("CPU-time clock advances with work", c1.sec * 1000000000 + c1.nsec > c0.sec * 1000000000 + c0.nsec);
    T("clock_gettime THREAD_CPUTIME", sc2(NR_clock_gettime, 3, &c0));
    T("clock_gettime BOOTTIME", sc2(NR_clock_gettime, 7, &m0));
    T("clock_getres MONOTONIC", sc2(114, 1, &res));
    B("  at most 1 ms", res.sec == 0 && res.nsec > 0 && res.nsec <= 1000000);
    T("clock_getres bad clock", sc2(114, 99, &res));
    sc2(NR_clock_gettime, 1, &m0);
    struct timespec until = {m0.sec, m0.nsec + 20000000};
    if (until.nsec >= 1000000000) { until.sec++; until.nsec -= 1000000000; }
    T("clock_nanosleep MONOTONIC TIMER_ABSTIME", sc4(115, 1, 1, &until, 0));
    sc2(NR_clock_gettime, 1, &m1);
    B("  woke at or after the deadline", m1.sec > until.sec || (m1.sec == until.sec && m1.nsec >= until.nsec));
    struct timespec shortw = {0, 1000000};
    T("clock_nanosleep on THREAD_CPUTIME", sc4(115, 3, 0, &shortw, 0));
    u64 tms[4];
    B("times: ticks since boot", sc1(153, tms) > 0);
    B("times: user CPU time", (i64)tms[0] >= 0);
  }

  // POSIX timers: SIGALRM taken with sigtimedwait (si_code SI_TIMER, the id as value).
  {
    u64 set = 1ull << 13, oldset = 0;
    sc4(NR_rt_sigprocmask, 0 /* SIG_BLOCK */, &set, &oldset, 8);
    i32 id = -1;
    T("timer_create (default: SIGALRM, value = id)", sc3(107, 1, 0, &id));
    B("  an id", id >= 0);
    struct { struct timespec interval, value; } its = {{0, 0}, {0, 30000000}}, cur;
    T("timer_settime 30 ms", sc4(110, id, 0, &its, 0));
    T("timer_gettime", sc2(108, id, &cur));
    B("  armed, at most 30 ms left", cur.value.sec == 0 && cur.value.nsec > 0 && cur.value.nsec <= 30000000);
    struct { i32 signo, errno_, code, pad; i32 tid, overrun; u64 value; u8 rest[96]; } si;
    struct timespec wait1 = {1, 0};
    T("sigtimedwait: the timer's SIGALRM", sc4(NR_rt_sigtimedwait, &set, &si, &wait1, 8));
    T("  si_code", si.code);
    T("timer_getoverrun", sc1(109, id));
    T("timer_gettime once it fired", sc2(108, id, &cur));
    T("  nothing left", cur.value.nsec);
    its.interval.nsec = 10000000;
    its.value.nsec = 10000000;
    sc4(110, id, 0, &its, 0);
    int got = 0;
    for (int k = 0; k < 3; k++) if (sc4(NR_rt_sigtimedwait, &set, &si, &wait1, 8) == 14) got++;
    T("periodic timer: signals taken", got);
    T("timer_delete", sc1(111, id));
    T("timer_delete again", sc1(111, id));
    // An explicit sigevent: its value arrives as si_value. (A default timer's is
    // its id, but qemu-user, the oracle, hands out ids of its own.)
    struct { u64 value; i32 signo, notify, tid; u8 pad[44]; } sv = {0x1234, 14, 0, 0, {0}};
    T("timer_create with a sigevent value", sc3(107, 1, &sv, &id));
    its.interval.nsec = 0;
    its.value.nsec = 10000000;
    sc4(110, id, 0, &its, 0);
    T("sigtimedwait: its SIGALRM", sc4(NR_rt_sigtimedwait, &set, &si, &wait1, 8));
    H("  si_value", (u32)si.value);
    sc1(111, id);
    T("timer_create bad clock", sc3(107, 99, 0, &id));
    struct { u64 value; i32 signo, notify, tid; u8 pad[44]; } sev = {0, 99, 0, 0, {0}};
    T("timer_create bad signal", sc3(107, 1, &sev, &id));
    sev.signo = 10;
    sev.notify = 2;
    T("timer_create SIGEV_THREAD (the C library's)", sc3(107, 1, &sev, &id));
    sev.notify = 1;
    T("timer_create SIGEV_NONE", sc3(107, 1, &sev, &id));
    its.value.nsec = 1000000000;
    T("timer_settime bad nsec", sc4(110, id, 0, &its, 0));
    sc1(111, id);
    sc4(NR_rt_sigprocmask, 2 /* SIG_SETMASK */, &oldset, 0, 8);
  }
  struct timespec bad = {0, 2000000000};
  T("nanosleep bad nsec", sc2(NR_nanosleep, &bad, 0));
  u8 si[128];
  T("sysinfo", sc1(NR_sysinfo, si));

  // memory: mmap / mremap / madvise / brk
  u8 *m = (u8 *)sc6(NR_mmap, 0, 8192, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  B("mmap anon", (u64)m < (u64)-4096);
  B("anon zero-filled", m[0] == 0 && m[8191] == 0);
  m[0] = 7; m[4096] = 9;
  u8 *m2 = (u8 *)sc5(NR_mremap, m, 8192, 65536, MREMAP_MAYMOVE, 0);
  B("mremap grow", (u64)m2 < (u64)-4096);
  B("mremap keeps data", m2[0] == 7 && m2[4096] == 9);
  B("mremap growth zeroed", m2[65535] == 0 && m2[20000] == 0);
  T("madvise DONTNEED", sc3(NR_madvise, m2, 4096, MADV_DONTNEED));
  T("after DONTNEED page reads zero", m2[0]);
  T("munmap", sc2(NR_munmap, m2, 65536));
  T("munmap unaligned", sc2(NR_munmap, (i64)m2 + 1, 4096));
  T("mmap bad fd", sc6(NR_mmap, 0, 4096, PROT_READ, MAP_PRIVATE, 99, 0));
  // Freed memory that is mapped again — in place, at the end of the region —
  // must read as zero, never as the previous mapping's bytes.
  u8 *dm = (u8 *)sc6(NR_mmap, 0, 65536, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  for (int i = 0; i < 65536; i++) dm[i] = 0xAA;
  sc2(NR_munmap, dm, 65536);
  u8 *sm = (u8 *)sc6(NR_mmap, 0, 4096, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  sm[0] = 5;
  u8 *gr = (u8 *)sc5(NR_mremap, sm, 4096, 65536, MREMAP_MAYMOVE, 0);
  int dirty = 0;
  for (int i = 4096; i < 65536; i++) dirty |= gr[i];
  B("mremap growth over freed memory reads zero", (u64)gr < (u64)-4096 && gr[0] == 5 && !dirty);
  T("mremap unaligned", sc5(NR_mremap, (i64)gr + 1, 4096, 8192, MREMAP_MAYMOVE, 0));
  T("mremap bad flags", sc5(NR_mremap, gr, 65536, 131072, 0x40, 0));
  T("mremap shrink keeps address", sc5(NR_mremap, gr, 65536, 4096, 0, 0) == (i64)gr);
  i64 b0 = sc1(NR_brk, 0);
  B("brk query > 0", b0 > 0);
  // This binary carries a 192 KiB non-loaded section of 0xAA bytes (build.sh):
  // a fresh heap must never show those staged file bytes.
  B("brk grows 1 MiB", sc1(NR_brk, b0 + (1 << 20)) == b0 + (1 << 20));
  int heapdirty = 0;
  for (int i = 0; i < (1 << 20); i++) heapdirty |= ((volatile u8 *)b0)[i];
  B("fresh brk memory reads zero", !heapdirty);
  B("brk grows", sc1(NR_brk, b0 + 65536) == b0 + 65536);
  ((volatile u8 *)b0)[65535] = 1;
  B("brk shrinks", sc1(NR_brk, b0) == b0);
  return 0;
}
