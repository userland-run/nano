// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

// nodert/src/boot/buffer.mjs — a lean Buffer (M0). Subclass of Uint8Array
// backed by the host-native `buffer` binding primitives. Upstream lib/buffer.js
// runs verbatim in M1 once its full dependency closure (streams/blob) lands;
// this covers the M0 corpus (from/alloc/toString/write/concat/compare/slice/
// read-write ints). Divergence-registry note: DIV-BUF-M0.

function makeBuffer(internalBinding) {
  const b = internalBinding("buffer");
  const enc = new TextEncoder();
  const dec = new TextDecoder();

  class Buffer extends Uint8Array {
    static alloc(size, fill, encoding) {
      const buf = new Buffer(size);
      if (fill !== undefined) buf.fill(fill, 0, size, encoding);
      return buf;
    }
    static allocUnsafe(size) { return new Buffer(size); }
    static allocUnsafeSlow(size) { return new Buffer(size); }

    static from(value, encodingOrOffset, length) {
      if (typeof value === "string") return fromString(value, encodingOrOffset);
      if (value instanceof ArrayBuffer || (typeof SharedArrayBuffer !== "undefined" && value instanceof SharedArrayBuffer)) {
        // A view over the same memory, like Node (not a copy).
        const off = encodingOrOffset ?? 0;
        return new Buffer(value, off, length ?? value.byteLength - off);
      }
      if (ArrayBuffer.isView(value)) { const buf = new Buffer(value.length); buf.set(value); return buf; }
      if (Array.isArray(value)) return new Buffer(value);
      if (value && typeof value === "object" && typeof value.length === "number") return new Buffer(Array.from(value));
      throw new TypeError("Buffer.from: unsupported argument");
    }

    static concat(list, totalLength) {
      if (totalLength === undefined) { totalLength = 0; for (const x of list) totalLength += x.length; }
      const out = new Buffer(totalLength);
      let off = 0;
      for (const x of list) { if (off >= totalLength) break; out.set(x.subarray(0, Math.min(x.length, totalLength - off)), off); off += x.length; }
      return out;
    }

    static isBuffer(o) { return o instanceof Buffer; }
    static compare(a, c) { return b.compare(a, c); }
    static isEncoding(e) { return ["utf8", "utf-8", "ascii", "latin1", "binary", "base64", "base64url", "hex", "ucs2", "ucs-2", "utf16le", "utf-16le"].includes(String(e).toLowerCase()); }
    static byteLength(str, encoding) {
      if (typeof str !== "string") return str.byteLength ?? str.length;
      if (encoding === "hex") return str.length >> 1;
      if (encoding === "base64" || encoding === "base64url") return Math.floor(str.replace(/=+$/, "").length * 3 / 4);
      if (encoding === "ascii" || encoding === "latin1" || encoding === "binary") return str.length;
      return b.byteLengthUtf8(str);
    }

    toString(encoding = "utf8", start = 0, end = this.length) {
      const view = this.subarray(start, end);
      encoding = String(encoding).toLowerCase();
      if (encoding === "utf8" || encoding === "utf-8") return dec.decode(view);
      if (encoding === "hex") return [...view].map((x) => x.toString(16).padStart(2, "0")).join("");
      if (encoding === "base64") return base64(view, false);
      if (encoding === "base64url") return base64(view, true);
      if (encoding === "ascii") return [...view].map((x) => String.fromCharCode(x & 0x7f)).join("");
      if (encoding === "latin1" || encoding === "binary") return [...view].map((x) => String.fromCharCode(x)).join("");
      if (encoding === "ucs2" || encoding === "ucs-2" || encoding === "utf16le" || encoding === "utf-16le") {
        let s = ""; for (let i = 0; i + 1 < view.length; i += 2) s += String.fromCharCode(view[i] | (view[i + 1] << 8)); return s;
      }
      return dec.decode(view);
    }

    write(string, offset = 0, length, encoding = "utf8") {
      if (typeof offset === "string") { encoding = offset; offset = 0; length = this.length; }
      else if (typeof length === "string") { encoding = length; length = this.length - offset; }
      if (length === undefined) length = this.length - offset;
      encoding = String(encoding).toLowerCase();
      if (encoding === "hex") { let n = 0; for (let i = 0; i < length && i * 2 + 1 < string.length; i++) { this[offset + i] = parseInt(string.substr(i * 2, 2), 16); n++; } return n; }
      if (encoding === "latin1" || encoding === "ascii" || encoding === "binary") return b.latin1WriteStatic(this, string, offset, length);
      return b.utf8WriteStatic(this, string, offset, length);
    }

    fill(value, start = 0, end = this.length, encoding) {
      if (typeof start === "string") { encoding = start; start = 0; end = this.length; }
      if (typeof value === "string") {
        const bytes = encoding ? fromString(value, encoding) : enc.encode(value);
        if (!bytes.length) return super.fill(0, start, end);
        for (let i = start; i < end; i++) this[i] = bytes[(i - start) % bytes.length];
        return this;
      }
      if (value instanceof Uint8Array) { for (let i = start; i < end; i++) this[i] = value[(i - start) % value.length]; return this; }
      return super.fill(value & 0xff, start, end);
    }

    equals(other) { return b.compare(this, other) === 0; }
    compare(other) { return b.compare(this, other); }
    copy(target, ts = 0, ss = 0, se = this.length) { return b.copy(this, target, ts, ss, se); }
    slice(start, end) { return this.subarray(start, end); }
    subarray(start, end) { const s = super.subarray(start, end); Object.setPrototypeOf(s, Buffer.prototype); return s; }
    indexOf(val, byteOffset, encoding) {
      if (typeof val === "number") return b.indexOfNumber(this, val & 0xff, byteOffset ?? 0, true);
      const needle = typeof val === "string" ? enc.encode(val) : val;
      return b.indexOfBuffer(this, needle, byteOffset ?? 0, null, true);
    }
    includes(val, byteOffset, encoding) { return this.indexOf(val, byteOffset, encoding) !== -1; }
    lastIndexOf(val, byteOffset = this.length, encoding) {
      const needle = typeof val === "number" ? [val & 0xff] : typeof val === "string" ? fromString(val, encoding) : val;
      if (!needle.length) return Math.min(byteOffset, this.length);
      for (let i = Math.min(byteOffset, this.length - needle.length); i >= 0; i--) {
        let j = 0;
        while (j < needle.length && this[i + j] === needle[j]) j++;
        if (j === needle.length) return i;
      }
      return -1;
    }
    swap16() { for (let i = 0; i + 1 < this.length; i += 2) { const t = this[i]; this[i] = this[i + 1]; this[i + 1] = t; } return this; }
    swap32() { for (let i = 0; i + 3 < this.length; i += 4) { this.subarray(i, i + 4).reverse(); } return this; }
    swap64() { for (let i = 0; i + 7 < this.length; i += 8) { this.subarray(i, i + 8).reverse(); } return this; }
    readUIntLE(o, n) { let v = 0, m = 1; for (let i = 0; i < n; i++, m *= 256) v += this[o + i] * m; return v; }
    readUIntBE(o, n) { let v = 0; for (let i = 0; i < n; i++) v = v * 256 + this[o + i]; return v; }
    readIntLE(o, n) { const v = this.readUIntLE(o, n); return v >= 2 ** (8 * n - 1) ? v - 2 ** (8 * n) : v; }
    readIntBE(o, n) { const v = this.readUIntBE(o, n); return v >= 2 ** (8 * n - 1) ? v - 2 ** (8 * n) : v; }
    writeUIntLE(v, o, n) { for (let i = 0; i < n; i++) { this[o + i] = v & 0xff; v = Math.floor(v / 256); } return o + n; }
    writeUIntBE(v, o, n) { for (let i = n - 1; i >= 0; i--) { this[o + i] = v & 0xff; v = Math.floor(v / 256); } return o + n; }
    writeIntLE(v, o, n) { return this.writeUIntLE(v < 0 ? v + 2 ** (8 * n) : v, o, n); }
    writeIntBE(v, o, n) { return this.writeUIntBE(v < 0 ? v + 2 ** (8 * n) : v, o, n); }


    toJSON() { return { type: "Buffer", data: [...this] }; }
    get [Symbol.toStringTag]() { return "Uint8Array"; }
  }

  function fromString(str, encoding = "utf8") {
    encoding = String(encoding || "utf8").toLowerCase();
    if (encoding === "hex") { const out = new Buffer(str.length >> 1); for (let i = 0; i < out.length; i++) out[i] = parseInt(str.substr(i * 2, 2), 16); return out; }
    if (encoding === "base64" || encoding === "base64url") return Buffer.from(fromBase64(str).buffer);
    if (encoding === "latin1" || encoding === "binary" || encoding === "ascii") { const out = new Buffer(str.length); for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xff; return out; }
    if (encoding === "ucs2" || encoding === "ucs-2" || encoding === "utf16le" || encoding === "utf-16le") { const out = new Buffer(str.length * 2); const dv = new DataView(out.buffer); for (let i = 0; i < str.length; i++) dv.setUint16(i * 2, str.charCodeAt(i), true); return out; }
    return Buffer.from(enc.encode(str).buffer);
  }
  function base64(view, url) {
    let bin = ""; for (const x of view) bin += String.fromCharCode(x);
    let s = globalThis.btoa(bin);
    if (url) s = s.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    return s;
  }
  function fromBase64(str) {
    str = str.replace(/-/g, "+").replace(/_/g, "/");
    const bin = globalThis.atob(str);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  // Fixed-width reads/writes, all generated over DataView: (U)Int8/16/32,
  // BigInt64, Float/Double, LE/BE, plus Node's lowercase `Uint` aliases.
  const dv = (buf) => new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const widths = [["Int8", "Int8", 1], ["UInt8", "Uint8", 1], ["Int16", "Int16", 2], ["UInt16", "Uint16", 2],
    ["Int32", "Int32", 4], ["UInt32", "Uint32", 4], ["BigInt64", "BigInt64", 8], ["BigUInt64", "BigUint64", 8],
    ["Float", "Float32", 4], ["Double", "Float64", 8]];
  for (const [name, dvName, size] of widths) {
    for (const end of size === 1 ? [""] : ["LE", "BE"]) {
      const le = end === "LE";
      const read = function (o = 0) {
        if (o < 0 || o + size > this.length) throw new RangeError(`The value of "offset" is out of range. It must be >= 0 and <= ${this.length - size}. Received ${o}`);
        return dv(this)[`get${dvName}`](o, le);
      };
      const write = function (v, o = 0) {
        if (o < 0 || o + size > this.length) throw new RangeError(`The value of "offset" is out of range. It must be >= 0 and <= ${this.length - size}. Received ${o}`);
        dv(this)[`set${dvName}`](o, v, le);
        return o + size;
      };
      for (const n of new Set([name, name.replace("UInt", "Uint")])) {
        Buffer.prototype[`read${n}${end}`] = read;
        Buffer.prototype[`write${n}${end}`] = write;
      }
    }
  }
  for (const n of ["readUIntLE", "readUIntBE", "writeUIntLE", "writeUIntBE"]) Buffer.prototype[n.replace("UInt", "Uint")] = Buffer.prototype[n];

  Buffer.poolSize = 8192;
  return Buffer;
}

export { makeBuffer };
