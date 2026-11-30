// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Loopback TCP sockets in one process vs real Linux.
#include "sys.h"

struct sockaddr_in { u16 family; u16 port; u32 addr; u8 zero[8]; };
static u16 be16(u16 v) { return (u16)((v << 8) | (v >> 8)); }
#define PORT 47321
#define LOOPBACK 0x0100007f /* 127.0.0.1, network order on little-endian */

int main(void) {
  struct sockaddr_in sa = {AF_INET, be16(PORT), LOOPBACK, {0}}, got;
  u32 len;
  i32 one = 1, val = -1;

  i64 s = T("socket", sc3(NR_socket, AF_INET, SOCK_STREAM, 0));
  T("setsockopt REUSEADDR", sc5(NR_setsockopt, s, SOL_SOCKET, SO_REUSEADDR, &one, 4));
  T("bind", sc3(NR_bind, s, &sa, sizeof sa));
  T("listen", sc2(NR_listen, s, 4));
  len = sizeof got;
  T("getsockname listener", sc3(NR_getsockname, s, &got, &len));
  T("listener port", be16(got.port));
  T("listener family", got.family);

  i64 c = T("socket client", sc3(NR_socket, AF_INET, SOCK_STREAM, 0));
  T("connect", sc3(NR_connect, c, &sa, sizeof sa));
  len = sizeof got;
  i64 a = T("accept4", sc4(NR_accept4, s, &got, &len, O_CLOEXEC));
  T("accepted peer family", got.family);
  T("F_GETFD accepted (cloexec)", sc3(NR_fcntl, a, F_GETFD, 0));
  len = sizeof got;
  T("getpeername client", sc3(NR_getpeername, c, &got, &len));
  T("peer port", be16(got.port));
  B("peer addr is loopback", got.addr == LOOPBACK);
  len = sizeof got;
  T("getsockname accepted", sc3(NR_getsockname, a, &got, &len));
  T("accepted local port", be16(got.port));

  T("sendto", sc6(NR_sendto, c, (i64)"ping", 4, 0, 0, 0));
  char buf[16] = {0};
  T("recvfrom", sc6(NR_recvfrom, a, (i64)buf, 16, 0, 0, 0));
  B("recvfrom data", mem_eq(buf, "ping", 4));
  T("write back", sc3(NR_write, a, "pong!", 5));
  T("read reply", sc3(NR_read, c, buf, 16));
  len = 4;
  T("getsockopt SO_ERROR", sc5(NR_getsockopt, c, SOL_SOCKET, SO_ERROR, &val, &len));
  T("SO_ERROR value", val);
  len = 4;
  T("getsockopt SO_TYPE", sc5(NR_getsockopt, c, SOL_SOCKET, SO_TYPE, &val, &len));
  T("SO_TYPE value", val);
  T("shutdown WR", sc2(NR_shutdown, c, SHUT_WR));
  T("read after peer shutdown (EOF)", sc3(NR_read, a, buf, 16));
  sc1(NR_close, a);
  sc1(NR_close, c);
  sc1(NR_close, s);

  // errors
  i64 r = sc3(NR_socket, AF_INET, SOCK_STREAM, 0);
  struct sockaddr_in closed = {AF_INET, be16(PORT + 1), LOOPBACK, {0}};
  T("connect refused", sc3(NR_connect, r, &closed, sizeof closed));
  sc1(NR_close, r);
  i64 x = sc3(NR_socket, AF_INET, SOCK_STREAM, 0), y = sc3(NR_socket, AF_INET, SOCK_STREAM, 0);
  sc3(NR_bind, x, &sa, sizeof sa);
  sc2(NR_listen, x, 1);
  T("bind in use", sc3(NR_bind, y, &sa, sizeof sa));
  sc1(NR_close, x);
  sc1(NR_close, y);
  T("socket bad type", sc3(NR_socket, AF_INET, 77, 0));
  T("recvfrom on non-socket", sc6(NR_recvfrom, 1, (i64)buf, 1, 0, 0, 0));
  T("getsockopt on non-socket", sc5(NR_getsockopt, 1, SOL_SOCKET, SO_ERROR, &val, &len));
  i32 sv[2] = {-1, -1};
  T("socketpair AF_UNIX", sc4(NR_socketpair, AF_UNIX, SOCK_STREAM, 0, sv));
  if (sv[0] >= 0) {
    T("socketpair write", sc3(NR_write, sv[0], "hi", 2));
    T("socketpair read", sc3(NR_read, sv[1], buf, 16));
    // sendmsg / recvmsg: the iovecs in turn.
    struct iov { const void *base; u64 len; } out[2] = {{"ab", 2}, {"cde", 3}};
    struct { void *name; u32 namelen, pad; void *iov; u64 iovlen; void *control; u64 controllen; i32 flags, pad2; } mh = {0};
    mh.iov = out; mh.iovlen = 2;
    T("sendmsg two iovecs", sc3(211, sv[0], (i64)&mh, 0));
    char r1[3] = {0}, r2[8] = {0};
    struct iov in[2] = {{r1, 2}, {r2, 8}};
    struct { void *name; u32 namelen, pad; void *iov; u64 iovlen; void *control; u64 controllen; i32 flags, pad2; } rh = {0};
    rh.iov = in; rh.iovlen = 2; rh.namelen = 99; rh.flags = 7;
    T("recvmsg two iovecs", sc3(212, sv[1], (i64)&rh, 0));
    S("  first iovec", r1);
    S("  second iovec", r2);
    T("  msg_namelen", rh.namelen);
    T("  msg_flags", rh.flags);
    T("sendmsg on a non-socket", sc3(211, 1, (i64)&mh, 0));
    T("recvmsg bad msghdr", sc3(212, sv[1], 8, 0));
  }
  return 0;
}
