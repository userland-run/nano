// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// Syscall and process-creation microbenchmark (freestanding RV64, no libc).
// Each line: `<name> <ns per op> ns/op (<iterations>)`. bench/sys/run.mjs
// runs it on the shipped NanoVM host; on real Linux (qemu-user, a board) the
// same binary gives the comparison numbers.
//
// The ops are the ones whose cost decides how an interactive system feels:
// a syscall answered inside the emulator (getppid), syscalls served by the
// host (read /dev/zero, write /dev/null, pipes, files), and process creation.
#include "sysdiff/src/sys.h"

struct ts { i64 s, ns; };
static i64 now_ns(void) { struct ts t; sc2(NR_clock_gettime, CLOCK_MONOTONIC, &t); return t.s * 1000000000L + t.ns; }

static void report(const char *name, i64 t0, i64 t1, i64 n) {
  put(name); put(" "); putu((u64)((t1 - t0) / n)); put(" ns/op ("); putu((u64)n); put(")\n"); flush();
}

static u8 buf[4096];

static void bench_getppid(i64 n) {
  i64 t0 = now_ns();
  for (i64 i = 0; i < n; i++) sc0(NR_getppid);
  report("getppid", t0, now_ns(), n);
}

static void bench_clock(i64 n) {
  struct ts t;
  i64 t0 = now_ns();
  for (i64 i = 0; i < n; i++) sc2(NR_clock_gettime, CLOCK_MONOTONIC, &t);
  report("clock_gettime", t0, now_ns(), n);
}

static void bench_dev(const char *name, const char *path, int nr, int flags, i64 n) {
  i64 fd = sc4(NR_openat, AT_FDCWD, path, flags, 0);
  if (fd < 0) { T(name, fd); return; }
  i64 t0 = now_ns();
  for (i64 i = 0; i < n; i++) sc3(nr, fd, buf, 64);
  report(name, t0, now_ns(), n);
  sc1(NR_close, fd);
}

static void bench_pipe(i64 n) {
  i32 p[2];
  if (sc2(NR_pipe2, p, 0) < 0) { S("pipe_write_read64", "pipe2 failed"); return; }
  i64 t0 = now_ns();
  for (i64 i = 0; i < n; i++) { sc3(NR_write, p[1], buf, 64); sc3(NR_read, p[0], buf, 64); }
  report("pipe_write_read64", t0, now_ns(), n);
  sc1(NR_close, p[0]); sc1(NR_close, p[1]);
}

static void bench_file(i64 n) {
  i64 fd = sc4(NR_openat, AT_FDCWD, "/tmp/sysbench.dat", O_RDWR | O_CREAT | O_TRUNC, 0644);
  if (fd < 0) { T("file", fd); return; }
  for (int k = 0; k < 16; k++) sc3(NR_write, fd, buf, sizeof buf);
  i64 t0 = now_ns();
  for (i64 i = 0; i < n; i++) sc4(NR_pread64, fd, buf, sizeof buf, (i & 15) * 4096);
  report("pread4k_file", t0, now_ns(), n);
  t0 = now_ns();
  for (i64 i = 0; i < n; i++) sc4(NR_pwrite64, fd, buf, sizeof buf, (i & 15) * 4096);
  report("pwrite4k_file", t0, now_ns(), n);
  sc1(NR_close, fd);
  t0 = now_ns();
  for (i64 i = 0; i < n; i++) { i64 f = sc4(NR_openat, AT_FDCWD, "/tmp/sysbench.dat", O_RDONLY, 0); sc1(NR_close, f); }
  report("open_close", t0, now_ns(), n);
  sc3(NR_unlinkat, AT_FDCWD, "/tmp/sysbench.dat", 0);
}

static void bench_fork(i64 n) {
  i64 t0 = now_ns();
  for (i64 i = 0; i < n; i++) {
    i64 pid = sc2(NR_clone, SIGCHLD, 0);   // clone(SIGCHLD) = fork
    if (pid == 0) sc1(NR_exit, 0);
    i32 st;
    sc4(NR_wait4, pid, &st, 0, 0);
  }
  report("fork_exit_wait", t0, now_ns(), n);
}

static void bench_fork_exec(i64 n) {
  static const char *argv[] = { "true", 0 };
  static const char *envp[] = { 0 };
  i64 t0 = now_ns();
  for (i64 i = 0; i < n; i++) {
    i64 pid = sc2(NR_clone, SIGCHLD, 0);
    if (pid == 0) { sc3(NR_execve, "/bin/busybox", argv, envp); sc1(NR_exit, 127); }
    i32 st;
    sc4(NR_wait4, pid, &st, 0, 0);
  }
  report("fork_exec_busybox_true", t0, now_ns(), n);
}

int main(void) {
  bench_getppid(500000);
  bench_clock(500000);
  bench_dev("read64_devzero", "/dev/zero", NR_read, O_RDONLY, 100000);
  bench_dev("write64_devnull", "/dev/null", NR_write, O_WRONLY, 100000);
  bench_pipe(50000);
  bench_file(20000);
  bench_fork(100);
  bench_fork_exec(50);
  return 0;
}
