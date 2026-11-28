// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Signal dispositions, delivery to self, masks and pending sets vs real Linux.
#include "sys.h"

struct k_sigaction { u64 handler, flags, mask; };
struct stack_t { u64 sp; i32 flags; i32 pad; u64 size; };

static volatile int got, count;
static void h(int s) { got = s; count++; }

static i64 install(int sig, void (*fn)(int)) {
  struct k_sigaction a = {(u64)fn, 0, 0};
  return sc4(NR_rt_sigaction, sig, &a, 0, 8);
}

int main(void) {
  i64 me = sc0(NR_getpid), tid = sc0(NR_gettid);
  B("gettid == getpid (single thread)", me == tid);

  T("sigaction SIGUSR1", install(SIGUSR1, h));
  T("kill self SIGUSR1", sc2(NR_kill, me, SIGUSR1));
  T("handler ran with", got);
  got = 0;
  T("sigaction SIGUSR2", install(SIGUSR2, h));
  T("tkill self SIGUSR2", sc2(NR_tkill, tid, SIGUSR2));
  T("handler ran with (tkill)", got);
  got = 0;
  T("tgkill self SIGUSR1", sc3(NR_tgkill, me, tid, SIGUSR1));
  T("handler ran with (tgkill)", got);

  // oldact reports the installed handler
  struct k_sigaction old = {0, 0, 0};
  T("sigaction query", sc4(NR_rt_sigaction, SIGUSR1, 0, &old, 8));
  B("oldact is our handler", old.handler == (u64)h);

  // blocked signals stay pending until unblocked
  u64 set = 1ul << (SIGUSR1 - 1), pend = 0, oldmask = 7;
  count = 0;
  T("block SIGUSR1", sc4(NR_rt_sigprocmask, SIG_BLOCK, &set, &oldmask, 8));
  H("old mask", oldmask);
  T("kill while blocked", sc2(NR_kill, me, SIGUSR1));
  T("not delivered yet", count);
  T("rt_sigpending", sc2(NR_rt_sigpending, &pend, 8));
  H("pending set", pend);
  T("unblock", sc4(NR_rt_sigprocmask, SIG_UNBLOCK, &set, 0, 8));
  T("delivered after unblock", count);
  u64 cur = 99;
  T("query mask", sc4(NR_rt_sigprocmask, SIG_BLOCK, 0, &cur, 8));
  H("mask now", cur);
  T("sigprocmask bad how", sc4(NR_rt_sigprocmask, 7, &set, 0, 8));

  // SIG_IGN swallows. (SIGRTMAX is not checked here: qemu-user reserves the
  // top real-time signals for itself, so the oracle can't deliver them; the
  // shipped-host test covers `kill -64`.)
  struct k_sigaction ign = {SIG_IGN, 0, 0};
  T("ignore SIGUSR2", sc4(NR_rt_sigaction, SIGUSR2, &ign, 0, 8));
  T("kill ignored", sc2(NR_kill, me, SIGUSR2));

  // rejected
  T("sigaction SIGKILL", install(SIGKILL, h));
  T("sigaction SIGSTOP", install(SIGSTOP, h));
  T("sigaction 0", install(0, h));
  T("sigaction 65", install(65, h));
  T("kill bad signal", sc2(NR_kill, me, 65));
  T("kill signal 0 (probe)", sc2(NR_kill, me, 0));
  T("kill nonexistent pid", sc2(NR_kill, 999999, 0));

  // sigaltstack round trip
  static u8 alt[16384];
  struct stack_t ss = {(u64)alt, 0, 0, sizeof alt}, os = {0, 0, 0, 0};
  T("sigaltstack set", sc2(NR_sigaltstack, &ss, 0));
  T("sigaltstack get", sc2(NR_sigaltstack, 0, &os));
  B("altstack sp matches", os.sp == (u64)alt);
  T("altstack size", (i64)os.size);
  struct stack_t tiny = {(u64)alt, 0, 0, 16};
  T("sigaltstack too small", sc2(NR_sigaltstack, &tiny, 0));
  return 0;
}
