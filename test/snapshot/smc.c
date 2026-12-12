// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// A snapshot-launcher guest for test/test_snapshot.mjs: a loop in an RWX page
// runs before the snapshot (the close of /dev/__snapshot__), so the snapshot's
// block cache holds its decoded block. Each restored run reads its command
// from /dev/__run__:
//   "run"    run the loop as it is              (2000)
//   "patch"  rewrite the loop's increment to 3, then run it (6000)
// A restore writes the saved block cache back and then the saved page table;
// the store that patches the loop must still find its page marked as holding
// decoded code, or the stale block runs and "patch" prints 2000.
//   riscv64-elf-gcc ... (see build.sh)
#include "sys.h"

#define PROT_RWX 7
#define N 2000

// RV64 encodings: addi rd, rs1, imm; bne rs1, x0, back; ret.
static u32 addi(int rd, int rs1, int imm) { return ((u32)(imm & 0xfff) << 20) | ((u32)rs1 << 15) | ((u32)rd << 7) | 0x13u; }
static u32 bnez_back(int rs1, int back) {
  u32 i = (u32)-back;
  return (((i >> 12) & 1) << 31) | (((i >> 5) & 0x3f) << 25) | ((u32)rs1 << 15) | (1u << 12) | (((i >> 1) & 0xf) << 8) | (((i >> 11) & 1) << 7) | 0x63u;
}
#define RET 0x00008067u
#define A0 10
#define T0 5

typedef i64 (*fn_t)(void);
static i64 call(u32 *code) {
  __asm__ volatile("fence.i" ::: "memory");
  return ((fn_t)code)();
}
static void say(const char *label, i64 v) { put(label); put(": "); puti(v); put("\n"); flush(); }

int main(void) {
  u32 *code = (u32 *)sc6(NR_mmap, 0, 4096, PROT_RWX, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  if ((i64)code < 0) { put("mmap failed\n"); flush(); return 1; }
  code[0] = addi(A0, 0, 0);    //    li   a0, 0
  code[1] = addi(T0, 0, N);    //    li   t0, N
  code[2] = addi(A0, A0, 1);   // L: addi a0, a0, 1
  code[3] = addi(T0, T0, -1);  //    addi t0, t0, -1
  code[4] = bnez_back(T0, 8);  //    bnez t0, L
  code[5] = RET;
  i64 warm = 0;
  for (int i = 0; i < 4; i++) warm += call(code);
  if (warm != 4 * N) { say("warm-up", warm); return 1; }

  i64 fd = sc4(NR_openat, AT_FDCWD, (i64)"/dev/__snapshot__", O_WRONLY | O_CREAT | O_TRUNC, 0644);
  sc3(NR_write, fd, (i64)"s", 1);
  sc1(NR_close, fd); // the snapshot is taken here; every restore resumes after it

  char cmd[8] = { 0 };
  i64 rf = sc4(NR_openat, AT_FDCWD, (i64)"/dev/__run__", O_RDONLY, 0);
  sc3(NR_read, rf, (i64)cmd, sizeof cmd - 1);
  sc1(NR_close, rf);
  if (cmd[0] == 'p') {
    code[2] = addi(A0, A0, 3);
    say("patched", call(code));
    return 0;
  }
  say("run", call(code));
  return 0;
}
