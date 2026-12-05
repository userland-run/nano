// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// A snapshot-launcher guest for test/test_snapshot.mjs: two pages are mapped
// and a third is PROT_NONE when the snapshot is taken (the close of
// /dev/__snapshot__); each restored run then reads its command from /dev/__run__:
//   "unmap"  munmap the first page, mprotect the second PROT_NONE, and open
//            up the guard page
//   "touch"  read both pages
//   "guard"  read the guard page (SIGSEGV: exit 139)
// Every restore starts from the snapshot, so a "touch" after an "unmap" must
// still find both pages mapped (a restore that kept the previous run's page
// protections faulted here with SIGSEGV), and the guard page stays PROT_NONE.
//   riscv64-elf-gcc ... (see build.sh)
#include "sys.h"

#define PROT_NONE 0

int main(void) {
  u8 *p = (u8 *)sc6(NR_mmap, 0, 8192, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  p[0] = 'o';
  p[4096] = 'k';
  u8 *g = (u8 *)sc6(NR_mmap, 0, 4096, PROT_NONE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  i64 fd = sc4(NR_openat, AT_FDCWD, (i64)"/dev/__snapshot__", O_WRONLY | O_CREAT | O_TRUNC, 0644);
  sc3(NR_write, fd, (i64)"s", 1);
  sc1(NR_close, fd); // the snapshot is taken here; every restore resumes after it

  char cmd[8] = { 0 };
  i64 rf = sc4(NR_openat, AT_FDCWD, (i64)"/dev/__run__", O_RDONLY, 0);
  sc3(NR_read, rf, (i64)cmd, sizeof cmd - 1);
  sc1(NR_close, rf);
  if (cmd[0] == 'u') {
    T("munmap", sc2(NR_munmap, (i64)p, 4096));
    T("mprotect", sc3(NR_mprotect, (i64)(p + 4096), 4096, PROT_NONE));
    T("mprotect guard", sc3(NR_mprotect, (i64)g, 4096, PROT_READ));
    return 0;
  }
  if (cmd[0] == 'g') {
    char got[2] = { (char)(g[0] + '0'), 0 };
    S("guard", got); // unreachable while the guard page is PROT_NONE
    return 0;
  }
  char got[3] = { (char)p[0], (char)p[4096], 0 };
  S("touch", got);
  return 0;
}
