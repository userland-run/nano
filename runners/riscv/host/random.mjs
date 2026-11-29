// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

// Guest randomness (getrandom, AT_RANDOM, /dev/urandom, /dev/random) from the
// host CSPRNG. WebCrypto refuses views of a SharedArrayBuffer (the guest's
// memory) and fills at most 65536 bytes per call, so fill a private scratch
// buffer chunk by chunk and copy.

const CHUNK = 65536;
let scratch = null;

/** Fill `len` bytes at `ptr` of `buffer` (an ArrayBuffer/SharedArrayBuffer) with CSPRNG output. */
export function randomFill(buffer, ptr, len) {
  const dst = new Uint8Array(buffer, ptr, len);
  scratch ??= new Uint8Array(CHUNK);
  for (let off = 0; off < len; off += CHUNK) {
    const part = scratch.subarray(0, Math.min(CHUNK, len - off));
    globalThis.crypto.getRandomValues(part);
    dst.set(part, off);
  }
}
