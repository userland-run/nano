// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

// Pre-flight check for execve: decide whether elf.rs will accept an image
// BEFORE the host resets the VM for it. Loading happens after the point of no
// return (the old image is gone), so everything elf.rs would reject must be
// rejected here, while execve can still fail cleanly with -ENOEXEC.

const EM_RISCV = 243;
const PT_LOAD = 1, PT_INTERP = 3;
const MAX_LOADS = 8; // elf.rs keeps at most 8 PT_LOAD segments
const PIE_BASE = 0x10000n; // elf.rs: where an ET_DYN program loads

/**
 * @param {Uint8Array} b   the image
 * @param {number} ramSize guest RAM size in bytes
 * @returns {number} 0 if loadable, else -errno (-8 ENOEXEC, -12 ENOMEM)
 */
export function checkElf(b, ramSize) {
  if (b.length > ramSize) return -12; // can't even be staged
  if (b.length < 64 || b[0] !== 0x7f || b[1] !== 0x45 || b[2] !== 0x4c || b[3] !== 0x46) return -8;
  if (b[4] !== 2 || b[5] !== 1) return -8; // ELFCLASS64, little-endian
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const type = dv.getUint16(16, true);
  if (type !== 2 && type !== 3) return -8; // ET_EXEC / ET_DYN
  if (dv.getUint16(18, true) !== EM_RISCV) return -8;
  const phoff = Number(dv.getBigUint64(32, true));
  const phentsize = dv.getUint16(54, true);
  const phnum = dv.getUint16(56, true);
  if (phentsize < 56 || phnum === 0 || phoff + phnum * phentsize > b.length) return -8;
  let loads = 0;
  for (let i = 0; i < phnum; i++) {
    const ph = phoff + i * phentsize;
    const pType = dv.getUint32(ph, true);
    if (pType !== PT_LOAD) continue;
    loads++;
    const off = dv.getBigUint64(ph + 8, true);
    const vaddr = dv.getBigUint64(ph + 16, true) + (type === 3 ? PIE_BASE : 0n);
    const filesz = dv.getBigUint64(ph + 32, true);
    const memsz = dv.getBigUint64(ph + 40, true);
    if (off + filesz > BigInt(b.length)) return -8;
    const span = memsz > filesz ? memsz : filesz;
    if (vaddr + span > BigInt(ramSize)) return -12;
  }
  if (loads === 0 || loads > MAX_LOADS) return -8;
  return 0;
}

/**
 * The PT_INTERP path of a dynamically linked image (e.g.
 * "/lib/ld-musl-riscv64.so.1"), or null for a static one.
 * @param {Uint8Array} b
 */
export function elfInterp(b) {
  if (b.length < 64) return null;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const phoff = Number(dv.getBigUint64(32, true)), phentsize = dv.getUint16(54, true), phnum = dv.getUint16(56, true);
  for (let i = 0; i < phnum; i++) {
    const ph = phoff + i * phentsize;
    if (ph + 56 > b.length || dv.getUint32(ph, true) !== PT_INTERP) continue;
    const off = Number(dv.getBigUint64(ph + 8, true)), len = Number(dv.getBigUint64(ph + 32, true));
    if (off + len > b.length || len === 0 || len > 4096) return "";
    let end = off;
    while (end < off + len && b[end] !== 0) end++;
    return new TextDecoder().decode(b.subarray(off, end));
  }
  return null;
}

/** ET_DYN? (an interpreter must be one) */
export function elfIsDyn(b) {
  return b.length >= 18 && new DataView(b.buffer, b.byteOffset, b.byteLength).getUint16(16, true) === 3;
}
