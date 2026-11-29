// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// Self-modifying code vs Linux (v1.0 WS-8): code written into an RWX mapping,
// run, rewritten and run again must execute the NEW instructions. Covers the
// emulator's per-page block invalidation:
//   - a block that straddles two pages, rewritten in its second page only,
//     then in its first
//   - data stores into a code page (no code change) don't disturb it
//   - one instruction rewritten 20 times, run after each rewrite
//   - more than 16 code pages rewritten between two calls (the full-flush
//     fallback)
#include "sys.h"

#define PROT_RWX 7
#define PAGE 4096

// RV64 encodings: addi a0, rs, imm  and  ret.
static u32 addi_a0(int rs_a0, int imm) { return ((u32)(imm & 0xfff) << 20) | ((rs_a0 ? 10u : 0u) << 15) | (10u << 7) | 0x13u; }
#define RET 0x00008067u

typedef i64 (*fn_t)(void);
static void sync_icache(void) { __asm__ volatile("fence.i" ::: "memory"); }
static i64 call(void *code) { sync_icache(); return ((fn_t)code)(); }
static void say(const char *label, i64 v) { put(label); put(": "); puti(v); put("\n"); flush(); }

int main(void) {
  u8 *m = (u8 *)sc6(NR_mmap, 0, 24 * PAGE, PROT_RWX, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  if ((i64)m < 0) { put("mmap failed\n"); flush(); return 1; }

  // A function straddling the boundary of pages 0 and 1:
  //   4088: addi a0, zero, 1   4092: addi a0, a0, 2 | 4096: addi a0, a0, 4   4100: ret
  volatile u32 *f = (volatile u32 *)(m + PAGE - 8);
  f[0] = addi_a0(0, 1); f[1] = addi_a0(1, 2); f[2] = addi_a0(1, 4); f[3] = RET;
  say("straddle", call((void *)f));                // 7
  f[2] = addi_a0(1, 40);                           // second page only
  say("second page rewritten", call((void *)f));   // 43
  f[0] = addi_a0(0, 100);                          // first page only
  say("first page rewritten", call((void *)f));    // 142

  // Data stores into the code page, nowhere near the function.
  volatile u32 *data = (volatile u32 *)m;
  for (int i = 0; i < 200; i++) data[i] = (u32)i * 7;
  say("after data stores", call((void *)f));       // 142

  // The same instruction rewritten and run 20 times.
  volatile u32 *g = (volatile u32 *)(m + 2 * PAGE);
  i64 sum = 0;
  g[1] = RET;
  for (int k = 0; k < 20; k++) { g[0] = addi_a0(0, k); sum += call((void *)g); }
  say("rewritten 20 times, sum", sum);             // 190

  // 20 code pages: run each, rewrite all, run each again.
  i64 before = 0, after = 0;
  for (int p = 0; p < 20; p++) {
    volatile u32 *h = (volatile u32 *)(m + (4 + p) * PAGE);
    h[0] = addi_a0(0, p); h[1] = RET;
    before += call((void *)h);
  }
  for (int p = 0; p < 20; p++) ((volatile u32 *)(m + (4 + p) * PAGE))[0] = addi_a0(0, p + 1000);
  for (int p = 0; p < 20; p++) after += call((void *)(m + (4 + p) * PAGE));
  say("20 pages before", before);                  // 190
  say("20 pages after", after);                    // 20190
  return 0;
}
