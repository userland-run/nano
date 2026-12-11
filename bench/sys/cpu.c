// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// Interpreter microbenchmarks (freestanding RV64, no libc): each kernel runs a
// fixed amount of work and prints `<name> <ms> ms (<check value>)`. The check
// value keeps the compiler from deleting the work and catches a wrong result.
// They take seconds, not minutes, so an interpreter change can be measured
// without booting the Node guest (bench/run.mjs stays the end-to-end measure).
#include "sysdiff/src/sys.h"

struct ts { i64 s, ns; };
static i64 now_ns(void) { struct ts t; sc2(NR_clock_gettime, CLOCK_MONOTONIC, &t); return t.s * 1000000000L + t.ns; }
static void report(const char *name, i64 t0, i64 t1, u64 check) {
  put(name); put(" "); putu((u64)((t1 - t0) / 1000000)); put(" ms ("); putu(check); put(")\n"); flush();
}

// Integer ALU loop: adds, xors, shifts, a compare and branch per iteration.
static u64 alu_loop(u64 n) {
  u64 a = 1, b = 2, c = 3;
  for (u64 i = 0; i < n; i++) { a += b ^ i; b = (b << 1) ^ (a >> 3); c += a & 0xff; }
  return a ^ b ^ c;
}

// Recursive calls: one call + one return per node.
static __attribute__((noinline)) u64 fib(u64 n) { return n < 2 ? n : fib(n - 1) + fib(n - 2); }

// Word copy loop, as a libc memcpy's main loop.
static u64 src[131072], dst[131072];  // 1 MiB each
static u64 copy_loop(u64 reps) {
  for (u64 i = 0; i < 131072; i++) src[i] = i * 0x9e3779b97f4a7c15UL;
  for (u64 r = 0; r < reps; r++) {
    u64 *d = dst, *s = src, *e = src + 131072;
    while (s < e) { d[0] = s[0]; d[1] = s[1]; d[2] = s[2]; d[3] = s[3]; d += 4; s += 4; }
  }
  return dst[131071] ^ dst[12345];
}

// Byte loop: a naive strlen/memchr style scan.
static u8 text[1 << 20];
static u64 byte_scan(u64 reps) {
  for (u64 i = 0; i < sizeof text; i++) text[i] = (u8)(i * 7 + 1) | 1;
  text[sizeof text - 1] = 0;
  u64 total = 0;
  for (u64 r = 0; r < reps; r++) { const u8 *p = text; while (*p) p++; total += (u64)(p - text); }
  return total;
}

// Sieve of Eratosthenes: byte stores, loads and nested loops.
static u8 sieve_buf[2000000];
static u64 sieve(u64 reps) {
  u64 count = 0;
  for (u64 r = 0; r < reps; r++) {
    for (u64 i = 0; i < sizeof sieve_buf; i++) sieve_buf[i] = 1;
    count = 0;
    for (u64 i = 2; i < sizeof sieve_buf; i++) {
      if (!sieve_buf[i]) continue;
      count++;
      for (u64 j = i * i; j < sizeof sieve_buf; j += i) sieve_buf[j] = 0;
    }
  }
  return count;
}

// Double-precision multiply-add loop (FP ops inside blocks).
static u64 fp_loop(u64 n) {
  double x = 1.0, y = 0.5, acc = 0.0;
  for (u64 i = 0; i < n; i++) { acc = acc * 0.999999 + x * y; x += 1e-9; y = y * 1.0000001; }
  return (u64)(acc * 1000.0);
}

// 64-bit multiply-high (MULHU) as in hashing / division by constants.
static u64 mulh_loop(u64 n) {
  u64 h = 0x12345678, k = 0x9e3779b97f4a7c15UL;
  for (u64 i = 0; i < n; i++) h = (u64)(((unsigned __int128)(h ^ i) * k) >> 64) + i;
  return h;
}

int main(void) {
  i64 t;
  t = now_ns(); u64 v = alu_loop(200000000); report("alu_loop", t, now_ns(), v);
  t = now_ns(); v = fib(32); report("fib32", t, now_ns(), v);
  t = now_ns(); v = copy_loop(200); report("copy_1mib_x200", t, now_ns(), v);
  t = now_ns(); v = byte_scan(50); report("byte_scan_1mib_x50", t, now_ns(), v);
  t = now_ns(); v = sieve(10); report("sieve_2m_x10", t, now_ns(), v);
  t = now_ns(); v = fp_loop(30000000); report("fp_madd", t, now_ns(), v);
  t = now_ns(); v = mulh_loop(50000000); report("mulhu_loop", t, now_ns(), v);
  return 0;
}
