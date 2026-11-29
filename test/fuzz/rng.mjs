// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// Seeded randomness for the fuzzers: mulberry32 plus helpers biased toward the
// values that find bugs. caseSeed(seed, i) makes every case independently
// reproducible (`--seed S --case I --cases 1`).

export function rng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const r = {
    next,
    int: (n) => Math.floor(next() * n),
    pick: (xs) => xs[Math.floor(next() * xs.length)],
    bytes: (n) => { const b = new Uint8Array(n); for (let i = 0; i < n; i++) b[i] = (next() * 256) | 0; return b; },
    u32: () => r.pick([0, 1, 2, 7, 8, 255, 4095, 4096, 65535, 65536, 0x7fffffff, 0x80000000, 0xfffffff8, 0xffffffff, (next() * 2 ** 32) >>> 0]),
    u64: () => r.pick([0n, 1n, -1n & 0xffffffffffffffffn, 0x7fffffffffffffffn, 0x8000000000000000n, BigInt(r.u32()), BigInt(r.u32()) << 32n | BigInt(r.u32())]),
  };
  return r;
}

export const caseSeed = (seed, i) => (Math.imul(seed ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(i + 1, 0xc2b2ae35)) >>> 0;
