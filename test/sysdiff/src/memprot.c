// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Memory faults vs Linux (v1.0 WS-3c): a null-pointer load / store / call and
// a wild store kill the process with SIGSEGV; mprotect argument checks. Page
// protection proper (PROT_NONE pages, unmapped holes, precise SIGSEGV handlers)
// is registered in runners/riscv/DIVERGENCES.md.
#include "sys.h"

#define SIGSEGV 11
#define PROT_NONE 0
#define SA_SIGINFO 0x4
static i64 fork_(void) { return sc5(NR_clone, SIGCHLD, 0, 0, 0, 0); }
static int wtermsig(i32 s) { return s & 0x7f; }
static int wexit(i32 s) { return (s >> 8) & 0xff; }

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
  in_child("SIGSEGV handler runs", handled_segv);
  S("parent alive", "yes");
  return 0;
}
