// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

// kernel/services/zlib.mjs — the zlib Kernel Service (spec §8.8, §13).
// Real gzip/deflate backed by the platform: the browser's native
// CompressionStream/DecompressionStream (no wasm needed), or node:zlib under
// Node. `node:zlib` on the nodert tier maps onto this service. A pluggable
// wasm backend can replace the platform impl where byte-exact zlib framing
// matters (the spec keeps zlib-wasm authoritative; this is the fast default).

// Node built-ins through a computed specifier: bundlers leave it alone (it
// only runs under Node), so a browser build doesn't try to resolve "node:*".
const nodeImport = (name) => import(/* webpackIgnore: true */ /* @vite-ignore */ "node:" + name);
/** The zlib service: deflate, gzip and brotli over node:zlib or the browser's CompressionStream. */
async function createZlibService() {
  const impl = await pickBackend();
  return {
    id: "zlib",
    version: "1.0.0",
    kind: "wasm-service",
    methods: ["gzip", "gunzip", "deflate", "inflate", "deflateRaw", "inflateRaw", "brotliCompress", "brotliDecompress"],
    async invoke(method, payload) {
      const data = toU8(payload?.data ?? payload);
      const out = await impl(method, data);
      // Result binary rides as an ArrayBuffer (transferable).
      return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength);
    },
  };
}

function toU8(v) {
  if (v instanceof Uint8Array) return v;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  if (typeof v === "string") return new TextEncoder().encode(v);
  throw new Error("zlib: unsupported payload");
}

async function pickBackend() {
  // Node first: it has CompressionStream too (since 18), but only node:zlib has
  // brotli, so the stream branch is for browsers.
  if (!globalThis.process?.versions?.node) return pickStreamBackend();
  return pickNodeBackend();
}

async function pickStreamBackend() {
  // Browser: native streams for gzip/deflate; brotli needs a wasm backend.
  {
    const via = async (fmt, data) => runStream(new CompressionStream(fmt), data);
    const unvia = async (fmt, data) => runStream(new DecompressionStream(fmt), data);
    return async (method, data) => {
      switch (method) {
        case "gzip": return via("gzip", data);
        case "gunzip": return unvia("gzip", data);
        case "deflate": return via("deflate", data);
        case "inflate": return unvia("deflate", data);
        case "deflateRaw": return via("deflate-raw", data);
        case "inflateRaw": return unvia("deflate-raw", data);
        default: throw new Error(`zlib: ${method} needs the wasm backend in this environment`);
      }
    };
  }
}

async function pickNodeBackend() {
  // Node (headless/tests): node:zlib covers everything incl. brotli.
  const z = await nodeImport("zlib");
  const map = {
    gzip: z.gzipSync, gunzip: z.gunzipSync, deflate: z.deflateSync, inflate: z.inflateSync,
    deflateRaw: z.deflateRawSync, inflateRaw: z.inflateRawSync,
    brotliCompress: z.brotliCompressSync, brotliDecompress: z.brotliDecompressSync,
  };
  return async (method, data) => {
    const fn = map[method];
    if (!fn) throw new Error(`zlib: unknown method ${method}`);
    return new Uint8Array(fn(data));
  };
}

async function runStream(stream, data) {
  const writer = stream.writable.getWriter();
  // The write side runs concurrently with the read loop below. On corrupt input
  // its promises reject too, so they are chained and observed — a floating
  // write()/close() promise is an unhandled rejection, which kills a Node host.
  const writing = writer.write(data).then(() => writer.close());
  writing.catch(() => {}); // the read side reports the error; see the await below
  const chunks = [];
  const reader = stream.readable.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  await writing; // a write-side failure the read side did not surface
  let len = 0;
  for (const c of chunks) len += c.length;
  const out = new Uint8Array(len);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out;
}

export { createZlibService };
