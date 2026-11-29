// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// A minimal HTTP server for the virtual-server tests (v1.0 WS-1.9): accepts
// connections on :8090 forever; for each, reads the whole request (headers +
// Content-Length body) and answers 200 with the number of bytes it received.
// So the host can check that a large request arrives intact and that many
// sequential connections keep working (socket slots are recycled).
#include "sysdiff/src/sys.h"

struct sockaddr_in { u16 family; u16 port; u32 addr; u8 zero[8]; };
static u8 req[131072];

static u64 content_length(const u8 *h, u64 n) {
  static const char key[] = "content-length:";
  for (u64 i = 0; i + 15 < n; i++) {
    u64 k = 0;
    while (k < 15 && (h[i + k] | 0x20) == (u8)key[k]) k++;
    if (k == 15) {
      u64 v = 0, j = i + 15;
      while (j < n && h[j] == ' ') j++;
      while (j < n && h[j] >= '0' && h[j] <= '9') v = v * 10 + (h[j++] - '0');
      return v;
    }
  }
  return 0;
}

int main(void) {
  i64 s = sc3(NR_socket, AF_INET, SOCK_STREAM, 0);
  i32 one = 1;
  sc5(NR_setsockopt, s, SOL_SOCKET, SO_REUSEADDR, &one, 4);
  struct sockaddr_in sa = {AF_INET, (u16)((8090 << 8) | (8090 >> 8)), 0, {0}};
  if (sc3(NR_bind, s, &sa, sizeof sa) < 0 || sc2(NR_listen, s, 8) < 0) return 1;
  for (;;) {
    i64 c = sc4(NR_accept4, s, 0, 0, 0);
    if (c < 0) continue;
    u64 got = 0, need = (u64)-1;
    while (got < need && got < sizeof req) {
      i64 r = sc3(NR_read, c, req + got, sizeof req - got);
      if (r <= 0) break;
      got += (u64)r;
      if (need == (u64)-1) {
        for (u64 i = 3; i < got; i++) {
          if (req[i - 3] == '\r' && req[i - 2] == '\n' && req[i - 1] == '\r' && req[i] == '\n') {
            need = i + 1 + content_length(req, i);
            break;
          }
        }
      }
    }
    char body[24]; int bl = 0; u64 v = got;
    char t[24]; int tl = 0;
    do t[tl++] = (char)('0' + v % 10); while (v /= 10);
    while (tl) body[bl++] = t[--tl];
    char cl[4] = {0}; int cll = 0; int b = bl;
    char tt[4]; int ttl = 0;
    do tt[ttl++] = (char)('0' + b % 10); while (b /= 10);
    while (ttl) cl[cll++] = tt[--ttl];
    static const char h1[] = "HTTP/1.0 200 OK\r\nContent-Length: ";
    sc3(NR_write, c, h1, sizeof h1 - 1);
    sc3(NR_write, c, cl, cll);
    sc3(NR_write, c, "\r\n\r\n", 4);
    sc3(NR_write, c, body, bl);
    sc1(NR_close, c);
  }
}
