// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// /dev/null, /dev/zero and /dev/urandom through every read and write call
// (the emulator answers them without the host): what each returns and
// fills, the open mode (a read on a write-only fd is EBADF, and the other
// way round), negative offsets, unwritable buffers, and that dup and fork
// keep the fd a device.
#include "sys.h"

#define PROT_READ 1
#define MAP_PRIVATE 2
#define MAP_ANON 0x20
struct iovec { u64 base, len; };
static i64 fork_(void) { return sc5(NR_clone, SIGCHLD, 0, 0, 0, 0); }
static int all(const u8 *p, u64 n, u8 v) { while (n--) if (*p++ != v) return 0; return 1; }
static void fill(u8 *p, u64 n, u8 v) { while (n--) *p++ = v; }
static u8 buf[256];

int main(void) {
  i64 nul = sc3(NR_openat, AT_FDCWD, "/dev/null", O_RDWR);
  i64 zro = sc3(NR_openat, AT_FDCWD, "/dev/zero", O_RDWR);
  i64 urn = sc3(NR_openat, AT_FDCWD, "/dev/urandom", O_RDONLY);
  B("open /dev/null, /dev/zero, /dev/urandom", nul >= 0 && zro >= 0 && urn >= 0);

  T("read /dev/null", sc3(NR_read, nul, buf, 64));
  T("write /dev/null", sc3(NR_write, nul, "hello", 5));
  fill(buf, 256, 0xAA);
  T("read /dev/zero", sc3(NR_read, zro, buf, 100));
  B("read /dev/zero — zeros, nothing past them", all(buf, 100, 0) && all(buf + 100, 156, 0xAA));
  T("write /dev/zero", sc3(NR_write, zro, buf, 256));
  fill(buf, 64, 0);
  T("read /dev/urandom", sc3(NR_read, urn, buf, 64));
  B("read /dev/urandom — not all zero", !all(buf, 64, 0));
  T("read 0 bytes from /dev/zero", sc3(NR_read, zro, buf, 0));

  fill(buf, 256, 0xAA);
  T("pread /dev/zero at 1000000", sc4(NR_pread64, zro, buf, 32, 1000000));
  B("pread /dev/zero — zeros", all(buf, 32, 0) && all(buf + 32, 224, 0xAA));
  T("pread /dev/null", sc4(NR_pread64, nul, buf, 32, 0));
  T("pwrite /dev/null at 7", sc4(NR_pwrite64, nul, buf, 32, 7));
  T("pread /dev/zero at -1", sc4(NR_pread64, zro, buf, 32, -1));
  T("pwrite /dev/null at -1", sc4(NR_pwrite64, nul, buf, 32, -1));

  struct iovec v[3] = {{(u64)buf, 8}, {(u64)(buf + 100), 0}, {(u64)(buf + 16), 24}};
  fill(buf, 256, 0xAA);
  T("readv /dev/zero (8 + 0 + 24)", sc3(NR_readv, zro, v, 3));
  B("readv /dev/zero — the buffers zeroed, the gap kept",
    all(buf, 8, 0) && all(buf + 8, 8, 0xAA) && all(buf + 16, 24, 0) && all(buf + 40, 216, 0xAA));
  T("readv /dev/null", sc3(NR_readv, nul, v, 3));
  T("writev /dev/null", sc3(NR_writev, nul, v, 3));
  T("writev /dev/zero", sc3(NR_writev, zro, v, 3));
  fill(buf, 256, 0xAA);
  T("preadv /dev/zero at 4096", sc5(NR_preadv, zro, v, 3, 4096, 0));
  B("preadv /dev/zero — zeros", all(buf, 8, 0) && all(buf + 16, 24, 0));
  T("pwritev /dev/null at 4096", sc5(NR_pwritev, nul, v, 3, 4096, 0));
  T("preadv /dev/zero at -1", sc5(NR_preadv, zro, v, 3, -1, 0));

  i64 wo = sc3(NR_openat, AT_FDCWD, "/dev/null", O_WRONLY);
  i64 ro = sc3(NR_openat, AT_FDCWD, "/dev/zero", O_RDONLY);
  T("read /dev/null opened write-only", sc3(NR_read, wo, buf, 8));
  T("readv /dev/null opened write-only", sc3(NR_readv, wo, v, 3));
  T("pread /dev/null opened write-only", sc4(NR_pread64, wo, buf, 8, 0));
  T("write /dev/zero opened read-only", sc3(NR_write, ro, buf, 8));
  T("writev /dev/zero opened read-only", sc3(NR_writev, ro, v, 3));
  T("pwrite /dev/zero opened read-only", sc4(NR_pwrite64, ro, buf, 8, 0));
  T("write /dev/urandom opened read-only", sc3(NR_write, urn, buf, 8));
  T("write /dev/null opened write-only", sc3(NR_write, wo, buf, 8));
  T("read /dev/zero opened read-only", sc3(NR_read, ro, buf, 8));

  u8 *ropage = (u8 *)sc6(NR_mmap, 0, 4096, PROT_READ, MAP_PRIVATE | MAP_ANON, -1, 0);
  T("read /dev/zero into a read-only page", sc3(NR_read, zro, ropage, 16));
  T("read /dev/zero into unmapped memory", sc3(NR_read, zro, 0x3000000000L, 16));

  i64 d = sc1(NR_dup, zro);
  fill(buf, 16, 0xAA);
  T("read a dup of /dev/zero", sc3(NR_read, d, buf, 16));
  B("read a dup of /dev/zero — zeros", all(buf, 16, 0));
  i64 c = fork_();
  if (c == 0) {
    fill(buf, 16, 0xAA);
    int bad = sc3(NR_read, zro, buf, 16) != 16 || !all(buf, 16, 0);
    bad |= (sc3(NR_write, nul, buf, 16) != 16) << 1;
    sc1(NR_exit, bad);
  }
  i32 st = 0;
  sc4(NR_wait4, c, &st, 0, 0);
  T("a forked child reads /dev/zero and writes /dev/null (exit status)", (st >> 8) & 0xff);
  sc1(NR_close, d);
  T("read a closed dup", sc3(NR_read, d, buf, 16));
  return 0;
}
