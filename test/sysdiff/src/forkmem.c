// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// fork gives the child everything the parent stored, wherever it is: the
// heap, anonymous mmap memory, a MAP_FIXED mapping far above the mmap
// frontier and one between the break and the mmap region, and both stacks
// when the fork runs in a handler on an alternate signal stack. Memory a
// shrinking brk gave back comes back zeroed in the child. Each child checks
// the bytes and exits 0 when they all match.
#include "sys.h"

#define PROT_RW 3
#define MAP_PRIVATE 2
#define MAP_FIXED 0x10
#define MAP_ANON 0x20
#define SIGUSR1 10
#define SA_ONSTACK 0x08000000
static i64 fork_(void) { return sc5(NR_clone, SIGCHLD, 0, 0, 0, 0); }
static int wexit(i32 s) { return (s >> 8) & 0xff; }
static int wtermsig(i32 s) { return s & 0x7f; }
static u8 *map(u64 addr, u64 len, i64 flags) { return (u8 *)sc6(NR_mmap, addr, len, PROT_RW, MAP_PRIVATE | MAP_ANON | flags, -1, 0); }

static void fill(volatile u8 *p, u64 n, u8 seed) { for (u64 i = 0; i < n; i++) p[i] = (u8)(seed + i * 7); }
static int same(const volatile u8 *p, u64 n, u8 seed) { for (u64 i = 0; i < n; i++) if (p[i] != (u8)(seed + i * 7)) return 0; return 1; }
static int zero(const volatile u8 *p, u64 n) { for (u64 i = 0; i < n; i++) if (p[i]) return 0; return 1; }

static void report(const char *label, i32 st) {
  put(label); put(": ");
  if (wtermsig(st)) { put("sig "); putu(wtermsig(st)); } else { put("exit "); putu(wexit(st)); }
  put("\n"); flush();
}

/// Fork; the child exits 0 when the n bytes at p still hold the pattern.
static void check_in_child(const char *label, u8 *p, u64 n, u8 seed) {
  i64 c = fork_();
  if (c == 0) sc1(NR_exit, same(p, n, seed) ? 0 : 1);
  i32 st = 0;
  sc4(NR_wait4, c, &st, 0, 0);
  report(label, st);
}

struct k_sigaction { u64 handler, flags, mask; };
struct k_stack { u64 sp; i32 flags; i32 pad; u64 size; };
static volatile u8 *g_main_local;
static volatile i32 g_alt_status = -1;

static void on_usr1(int s) {
  (void)s;
  volatile u8 alt_local[256];
  fill(alt_local, 256, 99);
  i64 c = fork_();
  if (c == 0) sc1(NR_exit, (same(g_main_local, 256, 77) ? 0 : 1) | (same(alt_local, 256, 99) ? 0 : 2));
  i32 st = 0;
  sc4(NR_wait4, c, &st, 0, 0);
  g_alt_status = st;
}

int main(void) {
  u8 *brk0 = (u8 *)sc1(NR_brk, 0);
  sc1(NR_brk, (i64)(brk0 + 3 * 4096));
  fill(brk0, 3 * 4096, 11);
  check_in_child("heap (brk)", brk0, 3 * 4096, 11);

  u8 *anon = map(0, 65536, 0);
  fill(anon, 65536, 22);
  check_in_child("anonymous mmap", anon, 65536, 22);

  // Far above anything mmap hands out (and below the stack).
  u8 *high = map(0x0A000000, 65536, MAP_FIXED);
  fill(high, 65536, 33);
  check_in_child("MAP_FIXED far above the mmap frontier", high, 65536, 33);

  // Between the break and where mmap places mappings.
  u8 *gap = map(((u64)brk0 + 0x1000000) & ~0xfffUL, 8192, MAP_FIXED);
  fill(gap, 8192, 44);
  check_in_child("MAP_FIXED between the break and the mmap region", gap, 8192, 44);

  // Grow the break, store, shrink it back, fork: the child regrows it to zeros.
  u8 *b1 = (u8 *)sc1(NR_brk, 0);
  sc1(NR_brk, (i64)(b1 + 2 * 4096));
  fill(b1, 2 * 4096, 55);
  sc1(NR_brk, (i64)b1);
  i64 c = fork_();
  if (c == 0) {
    sc1(NR_brk, (i64)(b1 + 2 * 4096));
    sc1(NR_exit, zero(b1, 2 * 4096) ? 0 : 1);
  }
  i32 st = 0;
  sc4(NR_wait4, c, &st, 0, 0);
  report("memory a shrinking brk gave back is zero when the child regrows it", st);

  // Fork in a handler running on an alternate signal stack: the child needs
  // the handler's frame and the main stack's (a pointer into it).
  volatile u8 main_local[256];
  fill(main_local, 256, 77);
  g_main_local = main_local;
  struct k_stack ss = {(u64)map(0, 65536, 0), 0, 0, 65536};
  sc2(NR_sigaltstack, &ss, 0);
  struct k_sigaction a = {(u64)on_usr1, SA_ONSTACK, 0};
  sc4(NR_rt_sigaction, SIGUSR1, &a, 0, 8);
  sc2(NR_kill, sc0(NR_getpid), SIGUSR1);
  report("fork on an alternate signal stack (handler + main stack frames)", g_alt_status);

  // The parent's own memory after all those forks.
  put("parent's memory intact after the forks: ");
  putu((same(brk0, 3 * 4096, 11) ? 0 : 1) | (same(anon, 65536, 22) ? 0 : 2) | (same(high, 65536, 33) ? 0 : 4) |
       (same(gap, 8192, 44) ? 0 : 8) | (same(main_local, 256, 77) ? 0 : 16));
  put(" (0 = all)\n");
  flush();
  return 0;
}
