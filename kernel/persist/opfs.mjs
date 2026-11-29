// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// kernel/persist/opfs.mjs — keep a subtree of the shared VFS in persistent
// storage: the Origin Private File System in a browser, or any object with the
// same FileSystemDirectoryHandle surface.
//
// The subtree stays an ordinary part of the root MemFS, so every tier sees it
// and every syscall on it stays synchronous. Persistence happens around it:
// - persist() loads the saved copy (if any) into the tree at `path`;
// - every mutation under `path` marks it dirty, and a debounced flush writes
//   the whole subtree (MemFS.serializeSubtree) as one image;
// - images alternate between two slots (a.img, b.img), each with a generation
//   number and a CRC-32, and a load takes the newest slot that checks out. A
//   crash or a torn write loses at most the changes since the last flush, never
//   the last good copy.
//
// One image per flush is O(subtree size): this is for project trees and home
// directories (a few MB), not for gigabytes. Call `flush()` when a change has
// to be durable now (the debounce otherwise decides).

import { ERRNO, KernelError } from "../errno.mjs";

const MAGIC = 0x4650_4f4e; // "NOPF" little-endian
const FORMAT = 1;
const HEADER = 24; // magic, format, generation, metaLen, dataLen, crc32
const SLOTS = ["a.img", "b.img"];

let crcTable = null;
/** CRC-32 (IEEE) of `bytes`. */
function crc32(bytes, crc = 0) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  crc = ~crc >>> 0;
  for (let i = 0; i < bytes.length; i++) crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return ~crc >>> 0;
}

/** Encode serializeSubtree() entries as one image: header, JSON metadata, file data. */
function encodeImage(entries, generation) {
  let dataLen = 0;
  const meta = entries.map((e) => {
    const { data, ...rest } = e;
    if (data) { rest.dataOff = dataLen; rest.dataLen = data.length; dataLen += data.length; }
    return rest;
  });
  const metaBytes = new TextEncoder().encode(JSON.stringify(meta));
  const out = new Uint8Array(HEADER + metaBytes.length + dataLen);
  out.set(metaBytes, HEADER);
  let o = HEADER + metaBytes.length;
  for (const e of entries) if (e.data) { out.set(e.data, o); o += e.data.length; }
  const dv = new DataView(out.buffer);
  dv.setUint32(0, MAGIC, true);
  dv.setUint32(4, FORMAT, true);
  dv.setUint32(8, generation >>> 0, true);
  dv.setUint32(12, metaBytes.length, true);
  dv.setUint32(16, dataLen, true);
  dv.setUint32(20, crc32(out.subarray(HEADER)), true);
  return out;
}

/** Decode an image, or null when it's absent, truncated, corrupt or of another format. */
function decodeImage(bytes) {
  if (!bytes || bytes.length < HEADER) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(0, true) !== MAGIC || dv.getUint32(4, true) !== FORMAT) return null;
  const metaLen = dv.getUint32(12, true);
  const dataLen = dv.getUint32(16, true);
  if (HEADER + metaLen + dataLen !== bytes.length) return null;
  if (crc32(bytes.subarray(HEADER)) !== dv.getUint32(20, true)) return null;
  let meta;
  try { meta = JSON.parse(new TextDecoder().decode(bytes.subarray(HEADER, HEADER + metaLen))); } catch { return null; }
  if (!Array.isArray(meta) || meta.length === 0) return null;
  const base = HEADER + metaLen;
  const entries = meta.map((m) => {
    const { dataOff, dataLen: n, ...e } = m;
    if (n !== undefined) e.data = bytes.slice(base + dataOff, base + dataOff + n);
    return e;
  });
  return { generation: dv.getUint32(8, true), entries };
}

async function readFile(dir, name) {
  try {
    const fh = await dir.getFileHandle(name);
    const file = await fh.getFile();
    return new Uint8Array(await file.arrayBuffer());
  } catch (e) {
    if (e?.name === "NotFoundError" || e?.name === "TypeMismatchError") return null;
    throw e;
  }
}

async function writeFile(dir, name, bytes) {
  const fh = await dir.getFileHandle(name, { create: true });
  if (typeof fh.createWritable === "function") {
    const w = await fh.createWritable({ keepExistingData: false });
    await w.write(bytes);
    await w.close(); // the write becomes visible only now (a swap file before)
    return;
  }
  if (typeof fh.createSyncAccessHandle === "function") { // a worker without createWritable
    const h = await fh.createSyncAccessHandle();
    try { h.truncate(0); h.write(bytes, { at: 0 }); h.flush(); } finally { h.close(); }
    return;
  }
  throw new KernelError(ERRNO.ENOSYS, undefined, "this OPFS has neither createWritable nor createSyncAccessHandle");
}

/** The storage directory for `key` ("a/b" → nested directories) under `root`. */
async function keyDir(root, key) {
  let dir = root;
  for (const part of String(key).split("/").filter(Boolean)) dir = await dir.getDirectoryHandle(part, { create: true });
  return dir;
}

/**
 * Keep the subtree at `path` of `vfs`'s root in persistent storage. Use
 * `KernelVfs.persist()`, which calls this.
 * `opts.onError(e)` hears about a failed background write (default: a
 * console warning); the write is retried.
 * @internal
 */
async function persistSubtree(vfs, path, opts = {}) {
  let root = opts.root;
  if (!root) {
    if (!globalThis.navigator?.storage?.getDirectory) {
      throw new KernelError(ERRNO.ENOSYS, undefined, "no persistent storage: pass { root } (no navigator.storage here; OPFS needs a secure context)");
    }
    try {
      root = await globalThis.navigator.storage.getDirectory();
    } catch (e) {
      // Safari refuses OPFS in Private Browsing (an ephemeral profile).
      throw new KernelError(ERRNO.ENOSYS, undefined, `no persistent storage: OPFS refused (${e?.name ?? e}); a private browsing window has none`);
    }
  }
  const key = opts.key ?? "nano" + (path === "/" ? "" : path);
  const debounceMs = opts.debounceMs ?? 250;
  const dir = await keyDir(root, key);

  // Load the newest slot that checks out.
  let newest = null;
  for (const slot of SLOTS) {
    const img = decodeImage(await readFile(dir, slot));
    if (img && (!newest || img.generation > newest.generation)) newest = img;
  }
  const loaded = !!newest;
  let generation = newest ? newest.generation : 0;
  if (newest) {
    const r = vfs.rootMem.graftSubtree(path, newest.entries);
    if (r < 0) throw KernelError.fromNegative(r, path);
  } else {
    vfs.rootMem.createDir(path);
  }
  const onError = opts.onError ?? ((e) => console.warn(`nano: persisting ${path} failed (will retry): ${e?.message ?? e}`));

  let dirty = !loaded, timer = null, flushing = null, closed = false;
  const under = (p) => path === "/" || p === path || p.startsWith(path + "/");
  const untap = vfs.tap((p) => { if (under(p) || p === "/") schedule(); });

  function schedule(delay = debounceMs) {
    dirty = true;
    if (closed || timer) return;
    timer = setTimeout(() => {
      timer = null;
      // A failed write stays dirty and is retried, less often.
      flush().catch((e) => { onError(e); schedule(Math.max(debounceMs, 1000)); });
    }, delay);
  }

  async function flushOnce() {
    dirty = false;
    // Serialized synchronously: a consistent copy of the subtree at this instant.
    const entries = vfs.rootMem.serializeSubtree(path);
    if (!entries) return; // the subtree was removed: keep the last image
    const next = generation + 1;
    try {
      // The other slot than the newest image's, so that one survives a torn write.
      await writeFile(dir, SLOTS[next % 2], encodeImage(entries, next));
    } catch (e) {
      dirty = true;
      throw e;
    }
    generation = next;
  }

  /** Write the subtree now if it changed; resolves once it's stored. */
  async function flush() {
    if (timer) { clearTimeout(timer); timer = null; }
    while (flushing) await flushing;
    if (!dirty) return;
    flushing = flushOnce().finally(() => { flushing = null; });
    await flushing;
    if (dirty && !closed) return flush(); // changed during the write
  }

  if (dirty) schedule();
  return {
    path,
    key,
    /** Whether a saved copy was found and loaded. */
    loaded,
    flush,
    /** Flush, then stop persisting (the subtree stays in the VFS). */
    async close() {
      untap();
      await flush();
      closed = true;
      if (timer) { clearTimeout(timer); timer = null; }
    },
    /** The generation of the newest stored image (0 before the first write). */
    get generation() { return generation; },
  };
}

export { persistSubtree, encodeImage, decodeImage, crc32 };
