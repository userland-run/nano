// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Memory faults vs Linux (v1.0 WS-3c): a null-pointer load / store / call, a
// wild store, a load below the image and from a PROT_NONE page kill the
// process with SIGSEGV; mprotect argument checks. A SIGSEGV handler can't run
// yet (registered in runners/riscv/DIVERGENCES.md).
#include "sys.h"

#define SIGSEGV 11
#define PROT_NONE 0
#define PROT_EXEC 4
#define SA_SIGINFO 0x4
static i64 fork_(void) { return sc5(NR_clone, SIGCHLD, 0, 0, 0, 0); }
static int wtermsig(i32 s) { return s & 0x7f; }
static int wexit(i32 s) { return (s >> 8) & 0xff; }
int main(void);

/// Run fn in a child; report how it ended ("sig N" / "exit N").
static void in_child(const char *label, void (*fn)(void)) {
  i64 c = fork_();
  if (c == 0) { fn(); sc1(NR_exit, 0); }
  i32 st = 0;
  sc4(NR_wait4, c, &st, 0, 0);
  put(label); put(": ");
  if (wtermsig(st)) { put("sig "); putu(wtermsig(st)); } else { put("exit "); putu(wexit(st)); }
  put("\n"); flush();
}

static void null_load(void) { volatile int *p = (int *)0x10; sc1(NR_exit, *p + 7); }
static void null_store(void) { volatile int *p = (int *)0x20; *p = 1; }
static void null_call(void) { void (*volatile f)(void) = 0; f(); }
static void wild_store(void) { volatile u64 *p = (u64 *)0x7ff000000000ULL; *p = 1; }
static void below_image_load(void) { volatile int *p = (int *)0x2000; sc1(NR_exit, *p + 7); }
static u8 *g_page;
static void prot_none_load(void) { sc3(NR_mprotect, (i64)g_page, 4096, PROT_NONE); sc1(NR_exit, g_page[0] + 7); }
static u8 *g_code, *g_gone;
static void ro_store(void) { sc3(NR_mprotect, (i64)g_page, 4096, PROT_READ); g_page[0] = 1; sc1(NR_exit, 7); }
static void ro_load(void) { sc3(NR_mprotect, (i64)g_page, 4096, PROT_READ); sc1(NR_exit, g_page[0] + 7); }
/// Write a `ret` into g_code, give the page `prot`, and call it.
static void run_code(i64 prot) {
  *(volatile u32 *)g_code = 0x00008067; // jalr x0, 0(ra)
  sc3(NR_mprotect, (i64)g_code, 4096, prot);
  __asm__ volatile("fence.i" ::: "memory");
  ((void (*)(void))(void *)g_code)();
  sc1(NR_exit, 7);
}
static void exec_noexec(void) { run_code(PROT_READ | PROT_WRITE); }
static void exec_exec(void) { run_code(PROT_READ | PROT_EXEC); }
static void munmapped_load(void) { sc2(NR_munmap, (i64)g_gone, 4096); sc1(NR_exit, g_gone[0] + 7); }
static void text_store(void) { *(volatile u32 *)(void *)main = 0; sc1(NR_exit, 7); }
struct k_sigaction { u64 handler, flags, mask; };
static void segv_handler(int s) { (void)s; sc1(NR_exit, 42); }
static void handled_segv(void) {
  struct k_sigaction a = {(u64)segv_handler, 0, 0};
  sc4(NR_rt_sigaction, SIGSEGV, &a, 0, 8);
  volatile int *p = (int *)0x30;
  *p = 1;
}

int main(void) {
  in_child("null load", null_load);
  in_child("null store", null_store);
  in_child("call through a null pointer", null_call);
  in_child("store far outside the address space", wild_store);

  g_page = (u8 *)sc6(NR_mmap, 0, 8192, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  B("mmap", (i64)g_page > 0);
  T("mprotect unaligned", sc3(NR_mprotect, (i64)g_page + 1, 4096, PROT_READ));
  T("mprotect bad prot", sc3(NR_mprotect, (i64)g_page, 4096, 0x40));
  T("mprotect read-only", sc3(NR_mprotect, (i64)g_page, 4096, PROT_READ));
  T("mprotect back to rw", sc3(NR_mprotect, (i64)g_page, 4096, PROT_READ | PROT_WRITE));
  T("mprotect len 0", sc3(NR_mprotect, (i64)g_page, 0, PROT_READ));

  in_child("load from an unmapped page below the image", below_image_load);
  in_child("load from a PROT_NONE page", prot_none_load);
  in_child("store to a read-only page", ro_store);
  in_child("load from a read-only page", ro_load);
  g_code = (u8 *)sc6(NR_mmap, 0, 4096, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  g_gone = (u8 *)sc6(NR_mmap, 0, 4096, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  B("mmap code + scratch pages", (i64)g_code > 0 && (i64)g_gone > 0);
  in_child("run code in a page without PROT_EXEC", exec_noexec);
  in_child("run code after mprotect PROT_EXEC", exec_exec);
  in_child("load from a page after munmap", munmapped_load);
  in_child("store into the program's own text", text_store);
  in_child("SIGSEGV handler runs", handled_segv);
  S("parent alive", "yes");
  return 0;
}
