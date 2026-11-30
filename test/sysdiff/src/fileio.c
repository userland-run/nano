// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// File I/O, metadata and fd semantics vs real Linux.
#include "sys.h"

struct iovec { void *base; u64 len; };
struct timespec { i64 sec; i64 nsec; };
// riscv64 struct stat (asm-generic): we read st_mode @16, st_nlink @20, st_size @48.
static u8 st[128];
static u32 st_mode(void) { return *(u32 *)(st + 16); }
static u32 st_nlink(void) { return *(u32 *)(st + 20); }
static i64 st_size(void) { return *(i64 *)(st + 48); }
// struct statx: stx_mask @0, stx_nlink @16, stx_mode @28 (u16), stx_size @40, stx_mtime @112 {sec,nsec}
static u8 sx[256];

#define D "/tmp/sd_fileio"

int main(void) {
  sc3(NR_unlinkat, AT_FDCWD, D "/a", 0);
  sc3(NR_unlinkat, AT_FDCWD, D "/b", 0);
  sc3(NR_unlinkat, AT_FDCWD, D "/l", 0);
  sc3(NR_unlinkat, AT_FDCWD, D "/sub", AT_REMOVEDIR);
  sc3(NR_unlinkat, AT_FDCWD, D, AT_REMOVEDIR);

  T("mkdirat", sc3(NR_mkdirat, AT_FDCWD, D, 0755));
  T("mkdirat exists", sc3(NR_mkdirat, AT_FDCWD, D, 0755));
  i64 fd = T("openat creat", sc4(NR_openat, AT_FDCWD, D "/a", O_CREAT | O_RDWR | O_TRUNC, 0644));
  // chown to the caller's own uid:gid succeeds for any user (the oracle runs
  // unprivileged, nano as root); nano stores no owners.
  i64 uid = sc6(174, 0, 0, 0, 0, 0, 0), gid = sc6(176, 0, 0, 0, 0, 0, 0);
  T("fchownat own uid:gid", sc5(54, AT_FDCWD, D "/a", uid, gid, 0));
  T("fchownat missing", sc5(54, AT_FDCWD, D "/nope", uid, gid, 0));
  T("fchown open fd", sc3(55, fd, uid, gid));
  T("fchown bad fd", sc3(55, 999, uid, gid));
  // fchdir, close_range, fallocate, flock, memfd_create.
  {
    char cwd[256];
    i64 d = sc4(NR_openat, AT_FDCWD, D, 0x10000 /* O_DIRECTORY */, 0);
    T("fchdir dir", sc1(50, d));
    i64 n = sc2(NR_getcwd, cwd, sizeof cwd);
    B("fchdir: getcwd is the dir", n > 0 && mem_eq(cwd, D, slen(D) + 1));
    T("fchdir a file", sc1(50, fd));
    T("fchdir bad fd", sc1(50, 999));
    sc1(NR_chdir, "/");
    sc1(NR_close, d);

    i64 a1 = sc1(NR_dup, fd), a2 = sc1(NR_dup, fd);
    T("close_range CLOEXEC", sc3(436, a1, a2, 4));
    T("  F_GETFD", sc3(NR_fcntl, a2, 1 /* F_GETFD */, 0));
    T("close_range", sc3(436, a1, a2, 0));
    T("  closed", sc3(NR_fcntl, a1, 1, 0));
    T("close_range bad flags", sc3(436, a1, a2, 1));
    T("close_range first > last", sc3(436, 9, 3, 0));

    i64 f = sc4(NR_openat, AT_FDCWD, D "/falloc", O_CREAT | O_RDWR | O_TRUNC, 0644);
    struct { u64 dev, ino; u32 mode, nlink, uid, gid; u64 rdev, pad; i64 size; u8 rest[72]; } st;
    T("fallocate grow", sc4(47, f, 0, 0, 8192));
    sc2(NR_fstat, f, &st);
    T("  size", st.size);
    T("fallocate KEEP_SIZE past the end", sc4(47, f, 1, 8192, 4096));
    sc2(NR_fstat, f, &st);
    T("  size kept", st.size);
    sc4(NR_pwrite64, f, "xxxxxxxx", 8, 100);
    T("fallocate PUNCH_HOLE|KEEP_SIZE", sc4(47, f, 3, 100, 8));
    char hb[8] = {1, 1, 1, 1, 1, 1, 1, 1};
    sc4(NR_pread64, f, hb, 8, 100);
    B("  hole reads zero", hb[0] == 0 && hb[7] == 0);
    T("fallocate len 0", sc4(47, f, 0, 0, 0));
    T("fallocate PUNCH_HOLE alone", sc4(47, f, 2, 0, 8));
    i64 ro = sc4(NR_openat, AT_FDCWD, D "/falloc", O_RDONLY, 0);
    T("fallocate read-only fd", sc4(47, ro, 0, 0, 8));
    int fp[2];
    sc2(NR_pipe2, fp, 0);
    T("fallocate pipe", sc4(47, fp[1], 0, 0, 8));
    sc1(NR_close, fp[0]); sc1(NR_close, fp[1]);

    // flock: owned by the open file description (f and ro are two; a dup shares).
    T("flock EX", sc2(32, f, 2));
    T("flock EX|NB from another description", sc2(32, ro, 2 | 4));
    T("flock SH|NB from another description", sc2(32, ro, 1 | 4));
    i64 fd2 = sc1(NR_dup, f);
    T("flock UN through a dup", sc2(32, fd2, 8));
    T("flock SH|NB now", sc2(32, ro, 1 | 4));
    T("flock SH|NB shared", sc2(32, f, 1 | 4));
    T("flock EX|NB while another shares", sc2(32, f, 2 | 4));
    sc1(NR_close, ro);
    T("flock EX|NB after the other closed", sc2(32, f, 2 | 4));
    T("flock bad op", sc2(32, f, 16));
    T("flock bad fd", sc2(32, 999, 2));
    sc1(NR_close, fd2);
    sc1(NR_close, f);
    sc3(NR_unlinkat, AT_FDCWD, D "/falloc", 0);

    i64 m = sc2(279, "nano", 1 /* MFD_CLOEXEC */);
    B("memfd_create", m >= 0);
    T("  write", sc3(NR_write, m, "hello", 5));
    sc3(NR_lseek, m, 0, 0);
    char mb[8];
    T("  read back", sc3(NR_read, m, mb, 8));
    sc2(NR_fstat, m, &st);
    T("  size", st.size);
    T("  nlink", st.nlink);
    T("  F_GETFD", sc3(NR_fcntl, m, 1, 0));
    sc1(NR_close, m);
    T("memfd_create bad flags", sc2(279, "x", 0x100));
    char longname[300];
    for (int i = 0; i < 299; i++) longname[i] = 'n';
    longname[299] = 0;
    T("memfd_create name too long", sc2(279, longname, 0));
  }
  // MAP_SHARED: stores reach the file (read back only after msync / munmap /
  // the storing process's exit, where nano writes them back), within its size.
  {
    i64 f = sc4(NR_openat, AT_FDCWD, D "/shared", O_CREAT | O_RDWR | O_TRUNC, 0644);
    sc3(NR_write, f, "hello world", 11);
    volatile char *p = (volatile char *)sc6(NR_mmap, 0, 4096, 3, 1 /* MAP_SHARED */, f, 0);
    B("mmap MAP_SHARED", (i64)p > 0);
    p[0] = 'J';
    p[100] = 'x'; // past EOF: the file doesn't grow
    T("msync MS_SYNC", sc3(227, (i64)p, 4096, 4));
    char rb[12] = {0};
    sc4(NR_pread64, f, rb, 11, 0);
    S("  file after msync", rb);
    p[6] = 'W';
    T("munmap a shared mapping", sc2(NR_munmap, (i64)p, 4096));
    sc4(NR_pread64, f, rb, 11, 0);
    S("  file after munmap", rb);
    struct { u64 dev, ino; u32 mode, nlink, uid, gid; u64 rdev, pad; i64 size; u8 rest[72]; } st;
    sc2(NR_fstat, f, &st);
    T("  size unchanged", st.size);
    T("msync unmapped", sc3(227, (i64)p, 4096, 4));
    // A forked child's stores reach the file when it exits.
    p = (volatile char *)sc6(NR_mmap, 0, 4096, 3, 1, f, 0);
    i64 c = sc5(NR_clone, 17, 0, 0, 0, 0);
    if (c == 0) { p[1] = 'E'; sc1(NR_exit_group, 0); }
    i32 cst;
    sc4(NR_wait4, c, &cst, 0, 0);
    sc4(NR_pread64, f, rb, 11, 0);
    S("  file after a child's store", rb);
    T("msync unaligned", sc3(227, (i64)p + 1, 4096, 4));
    T("msync ASYNC|SYNC", sc3(227, (i64)p, 4096, 5));
    sc2(NR_munmap, (i64)p, 4096);
    // MAP_PRIVATE stores stay private.
    p = (volatile char *)sc6(NR_mmap, 0, 4096, 3, 2 /* MAP_PRIVATE */, f, 0);
    p[0] = 'Z';
    sc2(NR_munmap, (i64)p, 4096);
    sc4(NR_pread64, f, rb, 11, 0);
    S("  file after a private store", rb);
    i64 ro = sc4(NR_openat, AT_FDCWD, D "/shared", O_RDONLY, 0);
    T("mmap SHARED|PROT_WRITE on a read-only fd", sc6(NR_mmap, 0, 4096, 3, 1, ro, 0));
    T("mmap PRIVATE|PROT_WRITE on a read-only fd ok", sc6(NR_mmap, 0, 4096, 3, 2, ro, 0) > 0 ? 0 : -1);
    i64 wo = sc4(NR_openat, AT_FDCWD, D "/shared", 1 /* O_WRONLY */, 0);
    T("mmap a write-only fd", sc6(NR_mmap, 0, 4096, 1, 2, wo, 0));
    T("mmap neither SHARED nor PRIVATE", sc6(NR_mmap, 0, 4096, 1, 0, f, 0));
    sc1(NR_close, ro); sc1(NR_close, wo); sc1(NR_close, f);
    sc3(NR_unlinkat, AT_FDCWD, D "/shared", 0);
  }
  // sendfile / copy_file_range.
  {
    i64 src = sc4(NR_openat, AT_FDCWD, D "/src", O_CREAT | O_RDWR | O_TRUNC, 0644);
    sc3(NR_write, src, "0123456789", 10);
    int sp[2];
    sc2(NR_pipe2, sp, 0);
    i64 off = 2;
    T("sendfile file to pipe, offset pointer", sc4(NR_sendfile, sp[1], src, &off, 5));
    T("  offset advanced", off);
    T("  file offset untouched", sc3(NR_lseek, src, 0, 1 /* SEEK_CUR */));
    char pb[8] = {0};
    sc3(NR_read, sp[0], pb, 8);
    S("  pipe got", pb);
    sc3(NR_lseek, src, 7, 0);
    i64 dst = sc4(NR_openat, AT_FDCWD, D "/dst", O_CREAT | O_RDWR | O_TRUNC, 0644);
    T("sendfile file to file, file offset", sc4(NR_sendfile, dst, src, 0, 100));
    T("  source offset", sc3(NR_lseek, src, 0, 1));
    T("sendfile from a pipe", sc4(NR_sendfile, dst, sp[0], 0, 4));
    T("sendfile bad fd", sc4(NR_sendfile, dst, 999, 0, 4));
    i64 oi = 0, oo = 3;
    T("copy_file_range with offsets", sc6(285, src, (i64)&oi, dst, (i64)&oo, 4, 0));
    T("  off_in", oi);
    T("  off_out", oo);
    char db[16] = {0};
    sc4(NR_pread64, dst, db, 15, 0);
    S("  dst", db);
    T("copy_file_range flags", sc6(285, src, (i64)&oi, dst, (i64)&oo, 4, 1));
    oi = 0; oo = 2;
    T("copy_file_range overlapping in one file", sc6(285, src, (i64)&oi, src, (i64)&oo, 4, 0));
    T("copy_file_range to a pipe", sc6(285, src, (i64)&oi, sp[1], 0, 4, 0));
    i64 ap = sc4(NR_openat, AT_FDCWD, D "/dst", O_RDWR | 0x400 /* O_APPEND */, 0);
    T("copy_file_range to O_APPEND", sc6(285, src, (i64)&oi, ap, 0, 4, 0));
    sc1(NR_close, ap); sc1(NR_close, sp[0]); sc1(NR_close, sp[1]); sc1(NR_close, src); sc1(NR_close, dst);
    sc3(NR_unlinkat, AT_FDCWD, D "/src", 0);
    sc3(NR_unlinkat, AT_FDCWD, D "/dst", 0);
  }
  // inotify: create, write, close, unlink in a watched directory; a rename's cookies.
  {
    i64 in = sc1(26, 0x800 /* IN_NONBLOCK */);
    B("inotify_init1", in >= 0);
    i64 wd = sc3(27, in, D, 0x100 | 0x200 | 0x2 | 0x8 | 0x40 | 0x80);
    T("inotify_add_watch", wd);
    T("  the same path again: the same wd", sc3(27, in, D, 0x100 | 0x200 | 0x2 | 0x8 | 0x40 | 0x80));
    i64 f = sc4(NR_openat, AT_FDCWD, D "/ino", O_CREAT | O_RDWR | O_TRUNC, 0644);
    sc3(NR_write, f, "x", 1);
    sc1(NR_close, f);
    sc5(NR_renameat2, AT_FDCWD, D "/ino", AT_FDCWD, D "/ino2", 0);
    sc3(NR_unlinkat, AT_FDCWD, D "/ino2", 0);
    char eb[512];
    i64 n = sc3(NR_read, in, eb, sizeof eb);
    B("read events", n > 0);
    u32 c1 = 0;
    for (i64 o = 0; o + 16 <= n;) {
      u32 m = *(u32 *)(eb + o + 4), ck = *(u32 *)(eb + o + 8), len = *(u32 *)(eb + o + 12);
      H("  event", m);
      S("    name", len ? eb + o + 16 : "");
      if (m == 0x40) c1 = ck;
      if (m == 0x80) B("    cookie pairs it with its MOVED_FROM", ck == c1 && ck != 0);
      o += 16 + len;
    }
    T("read, nothing queued (IN_NONBLOCK)", sc3(NR_read, in, eb, sizeof eb));
    f = sc4(NR_openat, AT_FDCWD, D "/ino3", O_CREAT | O_RDWR, 0644);
    char small[8];
    T("read into a buffer too small for the event", sc3(NR_read, in, small, sizeof small));
    sc1(NR_close, f);
    sc3(NR_unlinkat, AT_FDCWD, D "/ino3", 0);
    sc3(NR_read, in, eb, sizeof eb);
    T("inotify_rm_watch", sc2(28, in, wd));
    n = sc3(NR_read, in, eb, sizeof eb);
    T("  its event", n);
    H("  IN_IGNORED", *(u32 *)(eb + 4));
    T("inotify_rm_watch again", sc2(28, in, wd));
    T("add_watch a missing path", sc3(27, in, D "/nope", 0x100));
    T("add_watch no events", sc3(27, in, D, 0));
    T("add_watch IN_ONLYDIR on a file", sc3(27, in, D "/a", 0x100 | 0x01000000));
    T("add_watch on a non-inotify fd", sc3(27, fd, D, 0x100));
    T("inotify_init1 bad flags", sc1(26, 1));
    sc1(NR_close, in);
    // A blocking read waits for another process's change.
    in = sc1(26, 0);
    sc3(27, in, D, 0x100);
    i64 c = sc5(NR_clone, 17, 0, 0, 0, 0);
    if (c == 0) {
      struct { i64 s, ns; } nap = {0, 30000000};
      sc2(NR_nanosleep, &nap, 0);
      i64 g = sc4(NR_openat, AT_FDCWD, D "/late", O_CREAT | O_RDWR, 0644);
      sc1(NR_close, g);
      sc1(NR_exit_group, 0);
    }
    n = sc3(NR_read, in, eb, sizeof eb);
    B("a blocking read gets a child's create", n >= 16 && *(u32 *)(eb + 4) == 0x100);
    S("  name", n >= 16 && *(u32 *)(eb + 12) ? eb + 16 : "");
    i32 cst;
    sc4(NR_wait4, c, &cst, 0, 0);
    sc3(NR_unlinkat, AT_FDCWD, D "/late", 0);
    sc1(NR_close, in);
  }
  // FIONREAD on a regular file: the bytes from the offset to the end.
  {
    i64 f = sc4(NR_openat, AT_FDCWD, D "/fionread", O_CREAT | O_RDWR | O_TRUNC, 0644);
    sc3(NR_write, f, "0123456789", 10);
    sc3(NR_lseek, f, 3, 0);
    int n = -1;
    T("FIONREAD file", sc3(NR_ioctl, f, 0x541B, &n));
    T("FIONREAD file bytes past the offset", n);
    sc1(NR_close, f);
    sc3(NR_unlinkat, AT_FDCWD, D "/fionread", 0);
  }
  // statfs / fstatfs: the figures differ by filesystem; the block size and name
  // length don't (4096 / 255 on tmpfs, ext4 and overlayfs alike).
  {
    i64 sf[15];
    i64 r = sc2(43, D, sf);
    T("statfs dir", r);
    if (r == 0) { T("statfs bsize", sf[1]); T("statfs namelen", sf[8]); T("statfs frsize", sf[9]); }
    T("statfs missing", sc2(43, D "/nope/x", sf));
    T("statfs through a file", sc2(43, D "/a/x", sf));
    r = sc2(44, fd, sf);
    T("fstatfs file", r);
    if (r == 0) T("fstatfs bsize", sf[1]);
    T("fstatfs bad fd", sc2(44, 999, sf));
    int pp[2];
    if (sc2(NR_pipe2, pp, 0) == 0) {
      r = sc2(44, pp[0], sf);
      T("fstatfs pipe", r);
      if (r == 0) T("fstatfs pipe is pipefs", sf[0] == 0x50495045);
      int avail = -1;
      sc3(NR_write, pp[1], "hello", 5);
      T("FIONREAD pipe", sc3(NR_ioctl, pp[0], 0x541B, &avail));
      T("FIONREAD pipe bytes", avail);
      sc1(NR_close, pp[0]); sc1(NR_close, pp[1]);
    }
  }
  T("openat excl exists", sc4(NR_openat, AT_FDCWD, D "/a", O_CREAT | O_EXCL | O_RDWR, 0644));
  T("openat missing", sc3(NR_openat, AT_FDCWD, D "/nope", O_RDONLY));
  T("openat dir as file for write", sc3(NR_openat, AT_FDCWD, D, O_WRONLY));
  T("write", sc3(NR_write, fd, "hello world", 11));
  T("lseek cur", sc3(NR_lseek, fd, 0, SEEK_CUR));
  T("lseek end", sc3(NR_lseek, fd, 0, SEEK_END));
  T("lseek negative", sc3(NR_lseek, fd, -100, SEEK_SET));

  // positional I/O leaves the file offset alone
  char buf[32] = {0};
  T("pread64", sc4(NR_pread64, fd, buf, 5, 6));
  B("pread64 data", mem_eq(buf, "world", 5));
  T("pwrite64", sc4(NR_pwrite64, fd, "HELLO", 5, 0));
  T("offset unchanged", sc3(NR_lseek, fd, 0, SEEK_CUR));
  char a[3] = {0}, b[4] = {0};
  struct iovec iov[2] = {{a, 3}, {b, 4}};
  T("preadv", sc5(NR_preadv, fd, iov, 2, 2, 0));
  B("preadv data", mem_eq(a, "LLO", 3) && mem_eq(b, " wor", 4));
  struct iovec wv[2] = {{"ab", 2}, {"cd", 2}};
  T("pwritev", sc5(NR_pwritev, fd, wv, 2, 11, 0));
  T("size after pwritev", (sc2(NR_fstat, fd, st), st_size()));
  T("readv at offset", (sc3(NR_lseek, fd, 0, SEEK_SET), sc3(NR_readv, fd, iov, 2)));
  T("readv iovcnt > IOV_MAX", sc3(NR_readv, fd, iov, 1025));
  T("pwritev negative offset", sc5(NR_pwritev, fd, wv, 2, -1, 0));

  // durability calls succeed on regular files
  T("fsync", sc1(NR_fsync, fd));
  T("fdatasync", sc1(NR_fdatasync, fd));
  T("syncfs", sc1(NR_syncfs, fd));
  sc0(NR_sync);
  S("sync", "returned");
  T("fsync bad fd", sc1(NR_fsync, 99));

  // truncate grows with zeros, shrinks
  T("ftruncate grow", sc2(NR_ftruncate, fd, 20));
  T("size", (sc2(NR_fstat, fd, st), st_size()));
  T("pread hole", sc4(NR_pread64, fd, buf, 8, 15));
  B("hole is zeros", buf[0] == 0 && buf[4] == 0);
  T("ftruncate shrink", sc2(NR_ftruncate, fd, 4));
  T("read after shrink", (sc3(NR_lseek, fd, 0, SEEK_SET), sc3(NR_read, fd, buf, 32)));
  T("ftruncate negative", sc2(NR_ftruncate, fd, -1));

  // fstat / statx agree
  sc2(NR_fstat, fd, st);
  H("fstat mode", st_mode());
  T("statx", sc5(NR_statx, AT_FDCWD, D "/a", 0, STATX_BASIC_STATS, sx));
  H("statx mode", *(u16 *)(sx + 28));
  T("statx size", *(i64 *)(sx + 40));
  B("statx mask has size", (*(u32 *)sx & 0x200) != 0);
  T("statx missing", sc5(NR_statx, AT_FDCWD, D "/nope", 0, STATX_BASIC_STATS, sx));

  // utimensat sets an exact mtime
  struct timespec ts[2] = {{1000000000, 0}, {1234567890, 500}};
  T("utimensat", sc4(NR_utimensat, AT_FDCWD, D "/a", ts, 0));
  sc5(NR_statx, AT_FDCWD, D "/a", 0, STATX_BASIC_STATS, sx);
  T("mtime sec", *(i64 *)(sx + 112));
  T("utimensat missing", sc4(NR_utimensat, AT_FDCWD, D "/nope", ts, 0));

  // dup family + descriptor flags
  i64 d1 = T("dup", sc1(NR_dup, fd));
  T("dup bad", sc1(NR_dup, 77));
  T("dup3 to 10", sc3(NR_dup3, fd, 10, O_CLOEXEC));
  T("dup3 same fd", sc3(NR_dup3, fd, fd, 0));
  T("F_GETFD dup3 cloexec", sc3(NR_fcntl, 10, F_GETFD, 0));
  T("F_GETFD dup", sc3(NR_fcntl, d1, F_GETFD, 0));
  T("F_DUPFD_CLOEXEC >= 20", sc3(NR_fcntl, fd, F_DUPFD_CLOEXEC, 20));
  T("F_GETFL accmode", sc3(NR_fcntl, fd, F_GETFL, 0) & 3);
  T("shared offset via dup", (sc3(NR_lseek, fd, 2, SEEK_SET), sc3(NR_lseek, d1, 0, SEEK_CUR)));
  T("close dup", sc1(NR_close, d1));
  T("close twice", sc1(NR_close, d1));

  // O_APPEND always writes at the end
  i64 ap = sc3(NR_openat, AT_FDCWD, D "/a", O_WRONLY | O_APPEND);
  sc3(NR_lseek, ap, 0, SEEK_SET);
  T("append write", sc3(NR_write, ap, "zz", 2));
  T("size after append", (sc2(NR_fstat, ap, st), st_size()));
  sc1(NR_close, ap);

  // links, renames, directories
  T("linkat", sc5(NR_linkat, AT_FDCWD, D "/a", AT_FDCWD, D "/b", 0));
  T("nlink", (sc4(NR_newfstatat, AT_FDCWD, D "/a", st, 0), st_nlink()));
  T("symlinkat", sc3(NR_symlinkat, "a", AT_FDCWD, D "/l"));
  T("readlinkat", sc4(NR_readlinkat, AT_FDCWD, D "/l", buf, 32));
  T("readlinkat not a link", sc4(NR_readlinkat, AT_FDCWD, D "/a", buf, 32));
  H("lstat mode", (sc4(NR_newfstatat, AT_FDCWD, D "/l", st, AT_SYMLINK_NOFOLLOW), st_mode()));
  H("stat through link", (sc4(NR_newfstatat, AT_FDCWD, D "/l", st, 0), st_mode()));
  T("mkdirat sub", sc3(NR_mkdirat, AT_FDCWD, D "/sub", 0700));
  T("renameat2 into sub", sc5(NR_renameat2, AT_FDCWD, D "/b", AT_FDCWD, D "/sub/b", 0));
  T("renameat2 dir into itself", sc5(NR_renameat2, AT_FDCWD, D "/sub", AT_FDCWD, D "/sub/x", 0));
  T("unlinkat dir without flag", sc3(NR_unlinkat, AT_FDCWD, D "/sub", 0));
  T("rmdir non-empty", sc3(NR_unlinkat, AT_FDCWD, D "/sub", AT_REMOVEDIR));
  T("unlinkat file", sc3(NR_unlinkat, AT_FDCWD, D "/sub/b", 0));
  T("rmdir empty", sc3(NR_unlinkat, AT_FDCWD, D "/sub", AT_REMOVEDIR));
  T("openat O_DIRECTORY on file", sc3(NR_openat, AT_FDCWD, D "/a", O_RDONLY | O_DIRECTORY));
  T("faccessat ok", sc3(NR_faccessat, AT_FDCWD, D "/a", 0));
  T("faccessat missing", sc3(NR_faccessat, AT_FDCWD, D "/nope", 0));
  T("fchmod", sc2(NR_fchmod, fd, 0600));
  H("mode after fchmod", (sc2(NR_fstat, fd, st), st_mode()));

  // getdents64 lists the entries (order is unspecified: count them)
  i64 dfd = sc3(NR_openat, AT_FDCWD, D, O_RDONLY | O_DIRECTORY);
  u8 dents[1024];
  int n = 0, seen_a = 0, seen_l = 0;
  for (;;) {
    i64 r = sc3(NR_getdents64, dfd, dents, sizeof dents);
    if (r <= 0) break;
    for (i64 off = 0; off < r;) {
      u16 reclen = *(u16 *)(dents + off + 16);
      const char *name = (const char *)(dents + off + 19);
      if (name[0] == 'a' && !name[1]) seen_a = 1;
      if (name[0] == 'l' && !name[1]) seen_l = 1;
      n++;
      off += reclen;
    }
  }
  T("getdents64 entries", n); // . .. a l
  B("getdents64 has a and l", seen_a && seen_l);
  T("getdents64 on file", sc3(NR_getdents64, fd, dents, sizeof dents));
  sc1(NR_close, dfd);
  // /dev/urandom: always readable, never EOF, never the same twice
  i64 ur = sc3(NR_openat, AT_FDCWD, "/dev/urandom", O_RDONLY);
  B("open /dev/urandom", ur >= 0);
  char r1[16], r2[16];
  T("read /dev/urandom", sc3(NR_read, ur, r1, 16));
  sc3(NR_read, ur, r2, 16);
  B("two reads differ", !mem_eq(r1, r2, 16));
  sc1(NR_close, ur);
  T("close", sc1(NR_close, fd));
  T("read closed", sc3(NR_read, fd, buf, 1));

  // Many fds: 200 opens all succeed (RLIMIT_NOFILE is 1024), the last fd number.
  {
    i64 last = -1, fails = 0;
    for (int i = 0; i < 200; i++) {
      i64 f = sc3(NR_openat, AT_FDCWD, "/dev/null", O_RDONLY);
      if (f < 0) fails++; else last = f;
    }
    S("200 opens, failures", fails ? "some" : "none");
    B("200th fd is above 64", last > 64);
    for (i64 f = 3; f <= last; f++) sc1(NR_close, f);
  }

  // A cwd longer than 255 bytes: chdir into it, getcwd returns all of it.
  {
    static char path[400];
    int n = 0;
    for (const char *p = D; *p; p++) path[n++] = *p;
    for (int level = 0; level < 6; level++) {
      path[n++] = '/';
      for (int k = 0; k < 50; k++) path[n++] = (char)('a' + level);
      path[n] = 0;
      sc3(NR_mkdirat, AT_FDCWD, path, 0755);
    }
    T("chdir into a 320-byte path", sc1(NR_chdir, path));
    static char got[512];
    i64 r = sc2(NR_getcwd, got, sizeof got);
    int same = r > 0;
    for (int k = 0; same && k <= n; k++) if (got[k] != path[k]) same = 0;
    B("getcwd returns the whole path", same);
    sc1(NR_chdir, "/");
    for (int level = 5; level >= 0; level--) {
      sc3(NR_unlinkat, AT_FDCWD, path, 0x200);
      n -= 51;
      path[n] = 0;
    }
  }
  return 0;
}
