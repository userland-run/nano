// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

// nodert/src/boot/crypto.mjs — node:crypto subset (spec §8.8, M1). createHash/
// createHmac are SYNC streaming APIs, so they can't use WebCrypto's async
// subtle.digest — sha256/sha1 are implemented in pure JS. randomBytes/
// randomUUID/randomFillSync use crypto.getRandomValues. The BoringSSL-wasm
// service backs the rest (legacy ciphers, DH, scrypt) in a later phase.

function makeCrypto(Buffer) {
  const enc = new TextEncoder();
  const toBytes = (d, encoding) => typeof d === "string" ? (encoding === "hex" ? hexToBytes(d) : encoding === "base64" ? b64ToBytes(d) : enc.encode(d)) : new Uint8Array(d.buffer ?? d, d.byteOffset ?? 0, d.byteLength ?? d.length);

  class Hash {
    constructor(algo) {
      this.algo = algo.toLowerCase().replace(/-/g, "");
      this._chunks = [];
      if (!HASHES[this.algo]) throw new Error(`Digest method not supported: ${algo}`);
    }
    update(data, encoding) { this._chunks.push(toBytes(data, encoding)); return this; }
    digest(encoding) {
      const all = concat(this._chunks);
      const out = HASHES[this.algo](all);
      return encoding ? encodeBytes(out, encoding) : Buffer.from(out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength));
    }
  }

  class Hmac {
    constructor(algo, key) {
      this.algo = algo.toLowerCase().replace(/-/g, "");
      const h = HASHES[this.algo];
      if (!h) throw new Error(`Digest method not supported: ${algo}`);
      const block = BLOCK[this.algo] ?? 64;
      let k = toBytes(key);
      if (k.length > block) k = h(k);
      const kp = new Uint8Array(block); kp.set(k);
      this._opad = kp.map((b) => b ^ 0x5c);
      this._ipad = kp.map((b) => b ^ 0x36);
      this._chunks = [this._ipad];
    }
    update(data, encoding) { this._chunks.push(toBytes(data, encoding)); return this; }
    digest(encoding) {
      const inner = HASHES[this.algo](concat(this._chunks));
      const out = HASHES[this.algo](concat([this._opad, inner]));
      return encoding ? encodeBytes(out, encoding) : Buffer.from(out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength));
    }
  }

  // getRandomValues fills at most 65,536 bytes per call.
  const fillRandom = (u8) => {
    for (let o = 0; o < u8.length; o += 65536) globalThis.crypto.getRandomValues(u8.subarray(o, Math.min(o + 65536, u8.length)));
    return u8;
  };
  const randomBytes = (size, cb) => {
    const buf = Buffer.allocUnsafe(size);
    fillRandom(new Uint8Array(buf.buffer, buf.byteOffset, buf.length));
    if (cb) { queueMicrotask(() => cb(null, buf)); return; }
    return buf;
  };
  // A uniform integer in [min, max) from the CSPRNG (rejection sampling, no modulo bias).
  const randomInt = (min, max, cb) => {
    if (typeof max === "function") { cb = max; max = undefined; }
    if (max === undefined) { max = min; min = 0; }
    const range = max - min;
    if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || range <= 0 || range > 2 ** 48) {
      const e = new RangeError(`The value of "max" is out of range. It must be greater than the value of "min" (${min}) and less than or equal to ${min + 2 ** 48}. Received ${max}`);
      e.code = "ERR_OUT_OF_RANGE";
      throw e;
    }
    const limit = 2 ** 48 - (2 ** 48 % range);
    const b = new Uint8Array(6);
    let x;
    do { fillRandom(b); x = b[0] * 2 ** 40 + b[1] * 2 ** 32 + b[2] * 2 ** 24 + b[3] * 2 ** 16 + b[4] * 2 ** 8 + b[5]; } while (x >= limit);
    const n = min + (x % range);
    if (cb) { queueMicrotask(() => cb(null, n)); return; }
    return n;
  };

  return {
    createHash: (algo) => new Hash(algo),
    createHmac: (algo, key) => new Hmac(algo, key),
    randomBytes,
    randomFillSync: (buf, offset = 0, size = buf.length - offset) => { fillRandom(new Uint8Array(buf.buffer, buf.byteOffset + offset, size)); return buf; },
    randomFill: (buf, cb) => { fillRandom(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)); queueMicrotask(() => cb(null, buf)); },
    randomUUID: () => globalThis.crypto.randomUUID(),
    randomInt,
    getHashes: () => Object.keys(HASHES),
    constants: {},
    webcrypto: globalThis.crypto,
    getRandomValues: (a) => globalThis.crypto.getRandomValues(a),
    timingSafeEqual: (a, b) => { if (a.length !== b.length) return false; let r = 0; for (let i = 0; i < a.length; i++) r |= a[i] ^ b[i]; return r === 0; },
  };

  function hexToBytes(s) { const o = new Uint8Array(s.length >> 1); for (let i = 0; i < o.length; i++) o[i] = parseInt(s.substr(i * 2, 2), 16); return o; }
  function b64ToBytes(s) { const bin = globalThis.atob(s); const o = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) o[i] = bin.charCodeAt(i); return o; }
  function encodeBytes(bytes, encoding) {
    if (encoding === "hex") return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
    if (encoding === "base64") { let bin = ""; for (const b of bytes) bin += String.fromCharCode(b); return globalThis.btoa(bin); }
    return new TextDecoder("latin1").decode(bytes);
  }
}

function concat(chunks) {
  let len = 0; for (const c of chunks) len += c.length;
  const out = new Uint8Array(len); let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out;
}

// --- pure-JS SHA-256 and SHA-1 (sync; the common createHash algorithms) ---
const K256 = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
function sha256(msg) {
  const H = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const padded = pad(msg, 8, false);
  const w = new Uint32Array(64);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));
  const view = new DataView(padded.buffer);
  for (let i = 0; i < padded.length; i += 64) {
    for (let t = 0; t < 16; t++) w[t] = view.getUint32(i + t * 4);
    for (let t = 16; t < 64; t++) {
      const s0 = rotr(w[t - 15], 7) ^ rotr(w[t - 15], 18) ^ (w[t - 15] >>> 3);
      const s1 = rotr(w[t - 2], 17) ^ rotr(w[t - 2], 19) ^ (w[t - 2] >>> 10);
      w[t] = (w[t - 16] + s0 + w[t - 7] + s1) | 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let t = 0; t < 64; t++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + K256[t] + w[t]) | 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) | 0;
      h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0; H[2] = (H[2] + c) | 0; H[3] = (H[3] + d) | 0;
    H[4] = (H[4] + e) | 0; H[5] = (H[5] + f) | 0; H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0;
  }
  return u32beToBytes(H);
}
function sha1(msg) {
  const H = new Uint32Array([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0]);
  const padded = pad(msg, 8, false);
  const w = new Uint32Array(80);
  const rol = (x, n) => (x << n) | (x >>> (32 - n));
  const view = new DataView(padded.buffer);
  for (let i = 0; i < padded.length; i += 64) {
    for (let t = 0; t < 16; t++) w[t] = view.getUint32(i + t * 4);
    for (let t = 16; t < 80; t++) w[t] = rol(w[t - 3] ^ w[t - 8] ^ w[t - 14] ^ w[t - 16], 1);
    let [a, b, c, d, e] = H;
    for (let t = 0; t < 80; t++) {
      let f, k;
      if (t < 20) { f = (b & c) | (~b & d); k = 0x5a827999; }
      else if (t < 40) { f = b ^ c ^ d; k = 0x6ed9eba1; }
      else if (t < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8f1bbcdc; }
      else { f = b ^ c ^ d; k = 0xca62c1d6; }
      const tmp = (rol(a, 5) + f + e + k + w[t]) | 0;
      e = d; d = c; c = rol(b, 30); b = a; a = tmp;
    }
    H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0; H[2] = (H[2] + c) | 0; H[3] = (H[3] + d) | 0; H[4] = (H[4] + e) | 0;
  }
  return u32beToBytes(H);
}
function pad(msg, lenBytes, littleEndian) {
  const bitLen = msg.length * 8;
  const withOne = msg.length + 1;
  const total = Math.ceil((withOne + 8) / 64) * 64;
  const out = new Uint8Array(total);
  out.set(msg);
  out[msg.length] = 0x80;
  const dv = new DataView(out.buffer);
  dv.setUint32(total - 4, bitLen >>> 0, littleEndian);
  dv.setUint32(total - 8, Math.floor(bitLen / 0x100000000), littleEndian);
  return out;
}
function u32beToBytes(H) {
  const out = new Uint8Array(H.length * 4);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < H.length; i++) dv.setUint32(i * 4, H[i]);
  return out;
}

// MD5 (RFC 1321).
const MD5_S = [7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21];
const MD5_K = new Uint32Array(64).map((_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32));
function md5(msg) {
  const len = msg.length, padLen = ((len + 8) >> 6) * 64 + 64;
  const p = new Uint8Array(padLen);
  p.set(msg); p[len] = 0x80;
  const dv = new DataView(p.buffer);
  dv.setUint32(padLen - 8, (len * 8) >>> 0, true);
  dv.setUint32(padLen - 4, Math.floor(len / 2 ** 29), true);
  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  const M = new Uint32Array(16);
  for (let off = 0; off < padLen; off += 64) {
    for (let i = 0; i < 16; i++) M[i] = dv.getUint32(off + i * 4, true);
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F, g;
      if (i < 16) { F = (B & C) | (~B & D); g = i; }
      else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) & 15; }
      else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) & 15; }
      else { F = C ^ (B | ~D); g = (7 * i) & 15; }
      F = (F + A + MD5_K[i] + M[g]) >>> 0;
      A = D; D = C; C = B;
      B = (B + ((F << MD5_S[i]) | (F >>> (32 - MD5_S[i])))) >>> 0;
    }
    a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0; c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
  }
  const out = new Uint8Array(16), odv = new DataView(out.buffer);
  [a0, b0, c0, d0].forEach((w, i) => odv.setUint32(i * 4, w, true));
  return out;
}

// SHA-512 / SHA-384 (FIPS 180-4), 64-bit words as BigInt.
const K512 = [
  "428a2f98d728ae22", "7137449123ef65cd", "b5c0fbcfec4d3b2f", "e9b5dba58189dbbc", "3956c25bf348b538", "59f111f1b605d019", "923f82a4af194f9b", "ab1c5ed5da6d8118",
  "d807aa98a3030242", "12835b0145706fbe", "243185be4ee4b28c", "550c7dc3d5ffb4e2", "72be5d74f27b896f", "80deb1fe3b1696b1", "9bdc06a725c71235", "c19bf174cf692694",
  "e49b69c19ef14ad2", "efbe4786384f25e3", "0fc19dc68b8cd5b5", "240ca1cc77ac9c65", "2de92c6f592b0275", "4a7484aa6ea6e483", "5cb0a9dcbd41fbd4", "76f988da831153b5",
  "983e5152ee66dfab", "a831c66d2db43210", "b00327c898fb213f", "bf597fc7beef0ee4", "c6e00bf33da88fc2", "d5a79147930aa725", "06ca6351e003826f", "142929670a0e6e70",
  "27b70a8546d22ffc", "2e1b21385c26c926", "4d2c6dfc5ac42aed", "53380d139d95b3df", "650a73548baf63de", "766a0abb3c77b2a8", "81c2c92e47edaee6", "92722c851482353b",
  "a2bfe8a14cf10364", "a81a664bbc423001", "c24b8b70d0f89791", "c76c51a30654be30", "d192e819d6ef5218", "d69906245565a910", "f40e35855771202a", "106aa07032bbd1b8",
  "19a4c116b8d2d0c8", "1e376c085141ab53", "2748774cdf8eeb99", "34b0bcb5e19b48a8", "391c0cb3c5c95a63", "4ed8aa4ae3418acb", "5b9cca4f7763e373", "682e6ff3d6b2b8a3",
  "748f82ee5defb2fc", "78a5636f43172f60", "84c87814a1f0ab72", "8cc702081a6439ec", "90befffa23631e28", "a4506cebde82bde9", "bef9a3f7b2c67915", "c67178f2e372532b",
  "ca273eceea26619c", "d186b8c721c0c207", "eada7dd6cde0eb1e", "f57d4f7fee6ed178", "06f067aa72176fba", "0a637dc5a2c898a6", "113f9804bef90dae", "1b710b35131c471b",
  "28db77f523047d84", "32caab7b40c72493", "3c9ebe0a15c9bebc", "431d67c49c100d4c", "4cc5d4becb3e42b6", "597f299cfc657e2a", "5fcb6fab3ad6faec", "6c44198c4a475817",
].map((h) => BigInt("0x" + h));
const M64 = (1n << 64n) - 1n;
const rotr64 = (x, n) => ((x >> n) | (x << (64n - n))) & M64;
function sha512core(msg, H0, outBytes) {
  const len = msg.length, padLen = ((len + 16) >> 7) * 128 + 128;
  const p = new Uint8Array(padLen);
  p.set(msg); p[len] = 0x80;
  const dv = new DataView(p.buffer);
  dv.setBigUint64(padLen - 8, BigInt(len) * 8n, false);
  const H = H0.slice();
  const W = new Array(80);
  for (let off = 0; off < padLen; off += 128) {
    for (let i = 0; i < 16; i++) W[i] = dv.getBigUint64(off + i * 8, false);
    for (let i = 16; i < 80; i++) {
      const s0 = rotr64(W[i - 15], 1n) ^ rotr64(W[i - 15], 8n) ^ (W[i - 15] >> 7n);
      const s1 = rotr64(W[i - 2], 19n) ^ rotr64(W[i - 2], 61n) ^ (W[i - 2] >> 6n);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) & M64;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 80; i++) {
      const S1 = rotr64(e, 14n) ^ rotr64(e, 18n) ^ rotr64(e, 41n);
      const ch = (e & f) ^ (~e & M64 & g);
      const t1 = (h + S1 + ch + K512[i] + W[i]) & M64;
      const S0 = rotr64(a, 28n) ^ rotr64(a, 34n) ^ rotr64(a, 39n);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) & M64;
      h = g; g = f; f = e; e = (d + t1) & M64; d = c; c = b; b = a; a = (t1 + t2) & M64;
    }
    H[0] = (H[0] + a) & M64; H[1] = (H[1] + b) & M64; H[2] = (H[2] + c) & M64; H[3] = (H[3] + d) & M64;
    H[4] = (H[4] + e) & M64; H[5] = (H[5] + f) & M64; H[6] = (H[6] + g) & M64; H[7] = (H[7] + h) & M64;
  }
  const out = new Uint8Array(64), odv = new DataView(out.buffer);
  H.forEach((w, i) => odv.setBigUint64(i * 8, w, false));
  return out.subarray(0, outBytes);
}
const H512 = ["6a09e667f3bcc908", "bb67ae8584caa73b", "3c6ef372fe94f82b", "a54ff53a5f1d36f1", "510e527fade682d1", "9b05688c2b3e6c1f", "1f83d9abfb41bd6b", "5be0cd19137e2179"].map((h) => BigInt("0x" + h));
const H384 = ["cbbb9d5dc1059ed8", "629a292a367cd507", "9159015a3070dd17", "152fecd8f70e5939", "67332667ffc00b31", "8eb44a8768581511", "db0c2e0d64f98fa7", "47b5481dbefa4fa4"].map((h) => BigInt("0x" + h));
const sha512 = (m) => sha512core(m, H512, 64);
const sha384 = (m) => sha512core(m, H384, 48);

const HASHES = { sha256, sha1, md5, sha512, sha384 };
/** HMAC block sizes (bytes). */
const BLOCK = { sha256: 64, sha1: 64, md5: 64, sha512: 128, sha384: 128 };

export { makeCrypto };
