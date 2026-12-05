// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

// ============================================================
// Snapshot ↔ bytes — serialize a snapshot() to one portable Uint8Array (and
// back) so it can be gzipped, shipped in a recipe, and restored on a fresh VM.
// "NSN1" | u32 metaLen | meta(JSON) | vmStruct|lowRAM|stackRAM|sockets|evloop|
// blocks|prot | memfs-node-data-blobs (in node order). The big regions are
// already Uint8Arrays; the 1.3GB RAM is mostly zero pages → ~170MB gzipped.
// meta.v 2 adds `abi` + `build` (restore refuses another ABI and drops another
// build's block cache) and the MemFS timestamps. v3 adds `prot`, the page-
// permission table (restore starts from it); it's written only for a snapshot
// that has one, so the others stay v2. v1 and v2 are still read.
// deserializeSnapshot checks every length against the input.
// ============================================================
const _SNAP_MAGIC = [0x4e, 0x53, 0x4e, 0x31]; // "NSN1"

/** Encode a `vm.snapshot()` as bytes (format v3 with a page-permission table, else v2). */
function serializeSnapshot(snap) {
  const emptyU8 = new Uint8Array(0);
  const prot = snap.prot?.length ? snap.prot : null;
  const regions = [snap.vmStruct, snap.lowRAM, snap.stackRAM, snap.sockets || emptyU8, snap.evloop || emptyU8, snap.blocks || emptyU8, prot || emptyU8];
  const meta = {
    v: prot ? 3 : 2,
    abi: snap.abi ?? null,
    build: snap.build ?? null,
    lowEnd: snap.lowEnd,
    stackStart: snap.stackStart,
    regions: {
      vmStruct: snap.vmStruct.length,
      lowRAM: snap.lowRAM.length,
      stackRAM: snap.stackRAM.length,
      sockets: snap.sockets ? snap.sockets.length : 0,
      evloop: snap.evloop ? snap.evloop.length : 0,
      blocks: snap.blocks ? snap.blocks.length : 0,
      ...(prot ? { prot: prot.length } : {}),
    },
    memfs: snap.memfs.map((n) => {
      const e = {
        id: n.id, parentId: n.parentId, name: n.name, mode: n.mode, nlink: n.nlink, size: n.size,
        dataLen: n.data ? n.data.length : -1,
        target: n.target === undefined ? null : n.target,
      };
      for (const k of ["mtime", "mtimeNsec", "atime", "atimeNsec"]) if (n[k] != null) e[k] = n[k];
      return e;
    }),
  };
  const metaBytes = new TextEncoder().encode(JSON.stringify(meta));
  let total = 8 + metaBytes.length;
  for (const r of regions) total += r.length;
  for (const n of snap.memfs) if (n.data) total += n.data.length;
  const out = new Uint8Array(total);
  out.set(_SNAP_MAGIC, 0);
  new DataView(out.buffer).setUint32(4, metaBytes.length, true);
  out.set(metaBytes, 8);
  let o = 8 + metaBytes.length;
  for (const r of regions) { out.set(r, o); o += r.length; }
  for (const n of snap.memfs) if (n.data) { out.set(n.data, o); o += n.data.length; }
  return out;
}

/**
 * Parse serializeSnapshot() bytes. Every length is checked against the input:
 * a truncated, padded or corrupt snapshot throws instead of restoring garbage.
 * @param {Uint8Array|ArrayBuffer} bytes
 */
function deserializeSnapshot(bytes) {
  const fail = (why) => { throw new Error(`deserializeSnapshot: ${why}`); };
  if (bytes instanceof ArrayBuffer) bytes = new Uint8Array(bytes);
  if (!(bytes instanceof Uint8Array)) fail("expected a Uint8Array");
  if (bytes.length < 8 || _SNAP_MAGIC.some((b, i) => bytes[i] !== b)) fail("bad magic (not a NanoVM snapshot)");
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const metaLen = dv.getUint32(4, true);
  if (metaLen > bytes.length - 8) fail("truncated metadata");
  let meta;
  try { meta = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(8, 8 + metaLen))); } catch { fail("corrupt metadata"); }
  if (!meta || ![1, 2, 3].includes(meta.v)) fail(`unsupported format version ${meta?.v}`);
  const r = meta.regions;
  if (!r || typeof r !== "object" || !Array.isArray(meta.memfs)) fail("corrupt metadata");
  let o = 8 + metaLen;
  const take = (len, what) => {
    if (!Number.isSafeInteger(len) || len < 0) fail(`bad ${what} length`);
    if (len > bytes.length - o) fail(`truncated (${what})`);
    const s = bytes.subarray(o, o + len).slice();
    o += len;
    return s;
  };
  const vmStruct = take(r.vmStruct, "vmStruct");
  const lowRAM = take(r.lowRAM, "lowRAM");
  const stackRAM = take(r.stackRAM, "stackRAM");
  const sockets = r.sockets ? take(r.sockets, "sockets") : null;
  const evloop = r.evloop ? take(r.evloop, "evloop") : null;
  const blocks = r.blocks ? take(r.blocks, "blocks") : null;
  const prot = meta.v >= 3 && r.prot ? take(r.prot, "prot") : null;
  const memfs = meta.memfs.map((n) => {
    if (!n || typeof n !== "object") fail("corrupt MemFS entry");
    const node = { id: n.id, parentId: n.parentId, name: n.name, mode: n.mode, nlink: n.nlink, size: n.size };
    for (const k of ["mtime", "mtimeNsec", "atime", "atimeNsec"]) if (n[k] != null) node[k] = n[k];
    if (n.dataLen !== -1) node.data = take(n.dataLen, `file ${n.name}`);
    if (n.target != null) node.target = n.target;
    return node;
  });
  if (o !== bytes.length) fail(`${bytes.length - o} trailing bytes`);
  return {
    abi: meta.abi ?? null, build: meta.build ?? null,
    vmStruct, lowRAM, lowEnd: meta.lowEnd, stackRAM, stackStart: meta.stackStart, memfs, sockets, evloop, blocks, prot,
  };
}

export { serializeSnapshot, deserializeSnapshot };
