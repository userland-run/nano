// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Real signal frames vs Linux (v1.0 WS-3b): siginfo/ucontext contents, the
// handler mask (sa_mask, SA_NODEFER), SA_RESETHAND, nesting, register and FP
// state restored by rt_sigreturn (including a handler-modified a0), the
// alternate stack, SIGALRM (setitimer) interrupting a sleep, a busy loop and
// rt_sigsuspend, rt_sigtimedwait, SIGCHLD's siginfo, and SIGILL/SIGTRAP
// handlers that step over the faulting instruction.
#include "sys.h"

#define SA_SIGINFO 0x4
#define SA_ONSTACK 0x08000000
#define SA_RESTART 0x10000000
#define SA_NODEFER 0x40000000
#define SA_RESETHAND 0x80000000UL
#define SIGILL 4
#define SIGTRAP 5
#define SIGALRM 14
#define SS_ONSTACK 1
#define NR_rt_sigtimedwait 137
#define BIT(s) (1ULL << ((s) - 1))

struct k_sigaction { u64 handler, flags, mask; };
struct stack_t { u64 sp; i32 flags; i32 pad; u64 size; };
struct siginfo { i32 signo, err, code, pad; union { struct { i32 pid, uid, status; } k; u64 addr; } u; u8 rest[96]; };
struct timespec { i64 sec, nsec; };
struct itimerval { i64 isec, iusec, vsec, vusec; };

// ucontext (riscv64): uc_stack @16, uc_sigmask @40, uc_mcontext @176
// (__gregs[32], [0] = pc), FP state @432 (f[32], then fcsr).
#define UC_GREGS(uc) ((u64 *)((char *)(uc) + 176))
#define UC_SIGMASK(uc) (*(u64 *)((char *)(uc) + 40))

static i64 action(int sig, void *fn, u64 flags, u64 mask) {
  struct k_sigaction a = {(u64)fn, flags | SA_SIGINFO, mask};
  return sc4(NR_rt_sigaction, sig, &a, 0, 8);
}
static u64 cur_mask(void) { u64 m = 0; sc4(NR_rt_sigprocmask, SIG_BLOCK, 0, &m, 8); return m; }
static void set_mask(u64 m) { sc4(NR_rt_sigprocmask, SIG_SETMASK, &m, 0, 8); }
static void arm_ms(i64 ms) { struct itimerval t = {0, 0, ms / 1000, (ms % 1000) * 1000}; sc3(NR_setitimer, 0, &t, 0); }

static volatile int g_signo, g_code, g_pid_ok, g_count, g_alarm;
static volatile u64 g_mask_in, g_uc_pc, g_uc_a0, g_uc_sp, g_sp_in, g_addr;
static char trace[16];
static volatile int tlen;

static void h_info(int s, struct siginfo *si, void *uc) {
  g_signo = si->signo; g_code = si->code; g_pid_ok = si->u.k.pid == sc0(NR_getpid);
  g_mask_in = cur_mask(); g_count++;
  g_uc_pc = UC_GREGS(uc)[0]; g_uc_a0 = UC_GREGS(uc)[10]; g_uc_sp = UC_GREGS(uc)[2];
  u64 here; g_sp_in = (u64)&here;
  (void)s;
}
static void h_set_a0(int s, struct siginfo *si, void *uc) { UC_GREGS(uc)[10] = 77; (void)s; (void)si; }
static void h_inner(int s, struct siginfo *si, void *uc) { trace[tlen++] = '2'; trace[tlen++] = '<'; (void)s; (void)si; (void)uc; }
static void h_outer(int s, struct siginfo *si, void *uc) {
  trace[tlen++] = '1'; trace[tlen++] = '>';
  sc2(NR_kill, sc0(NR_getpid), SIGUSR2); // delivered now, inside this handler
  trace[tlen++] = '1'; trace[tlen++] = '<';
  (void)s; (void)si; (void)uc;
}
static void h_clobber_fp(int s, struct siginfo *si, void *uc) {
  __asm__ volatile("fmv.d.x ft0, zero\n csrwi frm, 1" ::: "ft0");
  (void)s; (void)si; (void)uc;
}
static u8 altstack[16384] __attribute__((aligned(16)));
static volatile int g_on_alt, g_ss_onstack;
static void h_alt(int s, struct siginfo *si, void *uc) {
  u64 here = (u64)&here;
  g_on_alt = here > (u64)altstack && here < (u64)altstack + sizeof altstack;
  struct stack_t cur; sc2(NR_sigaltstack, 0, &cur);
  g_ss_onstack = (cur.flags & SS_ONSTACK) != 0;
  (void)s; (void)si; (void)uc;
}
static void h_alarm(int s, struct siginfo *si, void *uc) { g_alarm++; g_code = si->code; (void)s; (void)uc; }
static volatile int c_signo, c_code, c_pid, c_status;
static void h_chld(int s, struct siginfo *si, void *uc) {
  c_signo = si->signo; c_code = si->code; c_pid = si->u.k.pid; c_status = si->u.k.status; (void)s; (void)uc;
}
static void h_skip(int s, struct siginfo *si, void *uc) {
  g_signo = s; g_code = si->code; g_addr = si->u.addr; g_uc_pc = UC_GREGS(uc)[0];
  UC_GREGS(uc)[0] += 4; // step over the 4-byte faulting instruction
}

int main(void) {
  i64 me = sc0(NR_getpid);

  // siginfo + ucontext of a kill() to self; the handler mask.
  T("sigaction SA_SIGINFO", action(SIGUSR1, h_info, 0, BIT(SIGUSR2)));
  u64 before = cur_mask();
  T("kill self", sc2(NR_kill, me, SIGUSR1));
  T("si_signo", g_signo);
  T("si_code (SI_USER)", g_code);
  B("si_pid is self", g_pid_ok);
  B("handler mask blocks the signal", (g_mask_in & BIT(SIGUSR1)) != 0);
  B("handler mask blocks sa_mask", (g_mask_in & BIT(SIGUSR2)) != 0);
  B("mask restored after return", cur_mask() == before);
  B("ucontext pc saved", g_uc_pc != 0);
  T("ucontext a0 = the syscall's result", (i64)g_uc_a0);
  B("frame below the interrupted sp", g_sp_in < g_uc_sp);
  T("tkill si_code (SI_TKILL)", (sc2(NR_tkill, sc0(NR_gettid), SIGUSR1), g_code));

  // SA_NODEFER: the signal stays unblocked inside its handler.
  action(SIGUSR1, h_info, SA_NODEFER, 0);
  sc2(NR_kill, me, SIGUSR1);
  B("SA_NODEFER leaves the signal unblocked", (g_mask_in & BIT(SIGUSR1)) == 0);

  // SA_RESETHAND: one delivery, then back to SIG_DFL.
  g_count = 0;
  action(SIGUSR2, h_info, SA_RESETHAND, 0);
  sc2(NR_kill, me, SIGUSR2);
  struct k_sigaction old = {1, 1, 1};
  sc4(NR_rt_sigaction, SIGUSR2, 0, &old, 8);
  T("SA_RESETHAND ran once", g_count);
  T("SA_RESETHAND disposition after", (i64)old.handler);

  // Nesting: SIGUSR2 delivered inside SIGUSR1's handler.
  action(SIGUSR1, h_outer, 0, 0);
  action(SIGUSR2, h_inner, 0, 0);
  sc2(NR_kill, me, SIGUSR1);
  trace[tlen] = 0;
  S("nested order", trace);

  // rt_sigreturn restores the frame's registers: the handler sets a0.
  action(SIGUSR1, h_set_a0, 0, 0);
  T("kill returns the a0 the handler wrote", sc2(NR_kill, me, SIGUSR1));

  // FP state survives a handler that clobbers ft0 and frm.
  action(SIGUSR1, h_clobber_fp, 0, 0);
  u64 bits = 0x400921fb54442d18ULL, after = 0, frm = 9;
  __asm__ volatile("fmv.d.x ft0, %0" :: "r"(bits) : "ft0");
  sc2(NR_kill, me, SIGUSR1);
  __asm__ volatile("fmv.x.d %0, ft0\n csrr %1, frm" : "=r"(after), "=r"(frm));
  B("FP register restored", after == bits);
  T("frm restored", (i64)frm);

  // The alternate stack.
  struct stack_t ss = {(u64)altstack, 0, 0, sizeof altstack};
  T("sigaltstack", sc2(NR_sigaltstack, &ss, 0));
  action(SIGUSR1, h_alt, SA_ONSTACK, 0);
  sc2(NR_kill, me, SIGUSR1);
  B("handler ran on the alternate stack", g_on_alt);
  B("sigaltstack reports SS_ONSTACK inside", g_ss_onstack);

  // SIGALRM from setitimer interrupts nanosleep (no SA_RESTART): EINTR + rem.
  action(SIGALRM, h_alarm, 0, 0);
  arm_ms(30);
  struct timespec req = {2, 0}, rem = {0, 0};
  T("nanosleep interrupted", sc2(NR_nanosleep, &req, &rem));
  T("SIGALRM handler ran", g_alarm);
  T("SIGALRM si_code (SI_KERNEL)", g_code);
  B("rem >= 1s", rem.sec >= 1);

  // ...and a loop that makes no syscalls.
  g_alarm = 0;
  arm_ms(20);
  u64 spins = 0;
  while (!g_alarm && spins < (1ULL << 33)) spins++;
  B("SIGALRM reached a busy loop", g_alarm == 1);

  // An ignored signal doesn't interrupt a sleep.
  struct k_sigaction ign = {SIG_IGN, 0, 0};
  sc4(NR_rt_sigaction, SIGALRM, &ign, 0, 8);
  arm_ms(10);
  struct timespec short_req = {0, 60000000};
  T("nanosleep with an ignored SIGALRM", sc2(NR_nanosleep, &short_req, 0));

  // rt_sigsuspend: wait with SIGALRM unblocked, mask restored afterwards.
  action(SIGALRM, h_alarm, 0, 0);
  g_alarm = 0;
  set_mask(BIT(SIGALRM));
  arm_ms(20);
  u64 none = 0;
  T("rt_sigsuspend", sc2(NR_rt_sigsuspend, &none, 8));
  T("handler ran during sigsuspend", g_alarm);
  B("mask restored after sigsuspend", cur_mask() == BIT(SIGALRM));
  set_mask(0);

  // rt_sigtimedwait takes a blocked pending signal without running a handler.
  action(SIGUSR1, h_info, 0, 0);
  g_count = 0;
  set_mask(BIT(SIGUSR1));
  sc2(NR_kill, me, SIGUSR1);
  u64 want = BIT(SIGUSR1);
  struct siginfo wi;
  struct timespec zero = {0, 0}, tenms = {0, 10000000};
  T("rt_sigtimedwait", sc4(NR_rt_sigtimedwait, &want, &wi, &zero, 8));
  T("sigtimedwait si_signo", wi.signo);
  T("handler did not run", g_count);
  T("rt_sigtimedwait nothing pending", sc4(NR_rt_sigtimedwait, &want, &wi, &tenms, 8));
  set_mask(0);

  // SIGCHLD's siginfo.
  action(SIGCHLD, h_chld, SA_RESTART, 0);
  i64 c = sc5(NR_clone, SIGCHLD, 0, 0, 0, 0);
  if (c == 0) sc1(NR_exit, 3);
  i32 st = 0;
  B("wait4 returns the child", sc4(NR_wait4, c, &st, 0, 0) == c);
  T("SIGCHLD si_signo", c_signo);
  T("SIGCHLD si_code (CLD_EXITED)", c_code);
  B("SIGCHLD si_pid is the child", c_pid == c);
  T("SIGCHLD si_status", c_status);

  // Faults with a handler: step over an illegal instruction and an ebreak.
  action(SIGILL, h_skip, 0, 0);
  __asm__ volatile(".4byte 0x0000000b"); // custom-0: illegal here
  T("SIGILL handler signo", g_signo);
  T("SIGILL si_code (ILL_ILLOPC)", g_code);
  B("SIGILL si_addr is the faulting pc", g_addr == g_uc_pc && g_addr != 0);
  action(SIGTRAP, h_skip, 0, 0);
  __asm__ volatile(".4byte 0x00100073"); // ebreak (not c.ebreak)
  T("SIGTRAP handler signo", g_signo);
  T("SIGTRAP si_code (TRAP_BRKPT)", g_code);
  S("resumed after the faults", "yes");
  return 0;
}
