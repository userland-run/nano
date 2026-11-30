// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// MAP_SHARED file mappings, written back to their files. A mapping is a copy
// of the file in guest memory (the guest's loads and stores never reach the
// host), so its stores reach the file at msync, munmap, exec and exit. Only
// the pages that changed since the mapping was made (or last written back) are
// written, and only within the file's size, as Linux does. So an untouched
// mapping never overwrites what write() put in the file meanwhile.
//
// Rust decides which guest ranges still are shared file mappings (mmap,
// MAP_FIXED over one, munmap) and exports that table; the host keeps, per
// process, each mapping's open file description (held open as an fd would
// hold it), file offset and a snapshot of its bytes. A write-back covers only
// ranges both know. Mixed into NanoVM.prototype by nanovm.mjs.

import { FD_TYPE_FILE } from "./vm-constants.mjs";

const PAGE = 4096;

function same(a, b) {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

class SharedMaps {
  /** A MAP_SHARED mapping the dispatcher just populated: [gaddr, end) of description hostFd at offset. */
  _shmAdd(pid, gaddr, end, hostFd, offset) {
    this._shmDrop(pid, gaddr, end); // it replaces what was mapped there
    const snap = new Uint8Array(this._memory.buffer, this._ramPtr + gaddr, end - gaddr).slice();
    const m = (this._shm ??= new Map());
    if (!m.has(pid)) m.set(pid, []);
    m.get(pid).push({ gaddr, end, hostFd, offset, snap });
  }

  /** How many mappings hold description `hostFd` (it stays open while any does). */
  _shmRefs(hostFd) {
    let n = 0;
    for (const list of this._shm ? this._shm.values() : []) for (const r of list) if (r.hostFd === hostFd) n++;
    return n;
  }

  /** The ranges Rust still has as shared file mappings, in the instance (exports X, `memory`). */
  _shmLive(X, memory) {
    const n = X.vm_shared_maps_count ? X.vm_shared_maps_count() : 0;
    if (!n) return [];
    const at = X.vm_shared_maps_ptr();
    const dv = new DataView(memory.buffer);
    const out = [];
    for (let i = 0; i < n; i++) out.push([Number(dv.getBigUint64(at + i * 16, true)), Number(dv.getBigUint64(at + i * 16 + 8, true))]);
    return out;
  }

  /** Write process `pid`'s changed pages in [from, to) back to their files. */
  _shmWriteBack(pid, from, to, X = this._exports, memory = this._memory) {
    const list = this._shm && this._shm.get(pid);
    if (!list) return;
    const live = this._shmLive(X, memory);
    const bytes = new Uint8Array(memory.buffer);
    for (const r of list) {
      const desc = this._memfs.openFiles.get(r.hostFd);
      if (!desc) continue;
      for (const [ls, le] of live) {
        const s = Math.max(from, r.gaddr, ls), e = Math.min(to, r.end, le);
        for (let p = s; p < e; p = (Math.floor((p - r.gaddr) / PAGE) + 1) * PAGE + r.gaddr) {
          const b = Math.min((Math.floor((p - r.gaddr) / PAGE) + 1) * PAGE + r.gaddr, e);
          const off = p - r.gaddr;
          const cur = bytes.subarray(this._ramPtr + p, this._ramPtr + b);
          const old = r.snap.subarray(off, off + (b - p));
          if (same(cur, old)) continue;
          const pos = r.offset + off;
          const n = Math.min(b - p, desc.node.size - pos); // the file doesn't grow
          if (n > 0) this._memfs.pwrite(r.hostFd, memory, this._ramPtr + p, n, pos);
          old.set(cur);
        }
      }
    }
  }

  /** Forget [from, to) of `pid`'s mappings (trimming or splitting them); close descriptions nothing holds any more. */
  _shmDrop(pid, from, to) {
    const list = this._shm && this._shm.get(pid);
    if (!list) return;
    const kept = [], touched = new Set();
    for (const r of list) {
      if (r.end <= from || r.gaddr >= to) { kept.push(r); continue; }
      if (r.gaddr < from) kept.push({ ...r, end: from, snap: r.snap.subarray(0, from - r.gaddr) });
      if (r.end > to) kept.push({ ...r, gaddr: to, offset: r.offset + (to - r.gaddr), snap: r.snap.subarray(to - r.gaddr) });
      touched.add(r.hostFd);
    }
    if (kept.length) this._shm.set(pid, kept); else this._shm.delete(pid);
    for (const h of touched) this._releaseHost(FD_TYPE_FILE, h);
  }

  /** A process's image goes (exit, exec): everything written back, then forgotten. */
  _shmExit(p = this._cur) {
    const pid = this._pidOf(p);
    if (!this._shm || !this._shm.has(pid)) return;
    this._shmWriteBack(pid, 0, Infinity, this._expOf(p), this._memOf(p));
    this._shmDrop(pid, 0, Infinity);
  }

  /** fork: the child has its parent's mappings, over its own copy of the memory. */
  _shmFork(parentPid, childPid) {
    const list = this._shm && this._shm.get(parentPid || 1);
    if (list && list.length) this._shm.set(childPid, list.map((r) => ({ ...r, snap: r.snap.slice() })));
  }
}

export const sharedMapMethods = SharedMaps.prototype;
