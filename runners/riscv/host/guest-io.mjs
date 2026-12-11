// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// NanoVM's guest fd table, path resolution against the guest cwd, the sentinel
// devices, and bounded reads of guest strings.
// Mixed into NanoVM.prototype by nanovm.mjs, so `this` is the VM.

import { randomFill } from "./random.mjs";
import { VM, FD_ENTRY } from "./vm-layout.generated.mjs";
import { ERRNO } from "../../../kernel/index.mjs";
import { FD_TYPE_NONE, FD_TYPE_FILE, FD_TYPE_DIR, FD_CLOEXEC, O_CLOEXEC, AT_FDCWD, FD_TABLE_OFF, FD_ENTRY_SIZE, MAX_FDS, CWD_SIZE, FD_DEV_NULL, FD_DEV_ZERO, FD_DEV_RANDOM } from "./vm-constants.mjs";

/** One decoder for guest strings (a TextDecoder per call cost more than the decode). */
const UTF8 = new TextDecoder();

class GuestIoMethods {
  _readCwd() {
    const cwdBytes = new Uint8Array(this._memory.buffer, this._vmPtr + VM.cwd, CWD_SIZE);
    const end = cwdBytes.indexOf(0);
    return UTF8.decode(cwdBytes.slice(0, end < 0 ? CWD_SIZE : end)) || "/";
  }

  /**
   * Absolute form of a guest path for an *at() syscall: relative paths resolve
   * against the directory open on `dirfd` (or the cwd for AT_FDCWD). "." and
   * empty components are dropped; ".." is left for MemFS.resolve, which applies
   * it physically (through symlinked directories, like the kernel). Returns the
   * path string, or a negative errno (EBADF / ENOTDIR for a bad dirfd).
   */
  _resolvePath(path, dirfd = AT_FDCWD) {
    if (!path) return this._readCwd();
    let base = "";
    if (!path.startsWith("/")) {
      if (dirfd === AT_FDCWD) {
        base = this._readCwd();
      } else {
        if (dirfd < 0 || dirfd >= MAX_FDS) return -ERRNO.EBADF;
        const fe = this._fdRead(new DataView(this._memory.buffer), dirfd);
        if (fe.fd_type === FD_TYPE_NONE) return -ERRNO.EBADF;
        if (fe.fd_type !== FD_TYPE_DIR) return -ERRNO.ENOTDIR;
        const desc = this._memfs.openFiles.get(fe.host_fd);
        if (!desc) return -ERRNO.EBADF;
        base = this._memfs._pathOf(desc.node);
      }
    }
    // ".." is left for MemFS (resolved physically, like Linux); a trailing
    // slash is kept — it means "must be a directory".
    const joined = "/" + (base + "/" + path).split("/").filter((seg) => seg && seg !== ".").join("/");
    return joined.length > 1 && path.length > 1 && path.endsWith("/") ? joined + "/" : joined;
  }

  // FD table helpers

  _fdRead(dv, gfd) {
    const o = this._vmPtr + FD_TABLE_OFF + gfd * FD_ENTRY_SIZE;
    return {
      fd_type:  dv.getInt32(o + FD_ENTRY.fd_type, true),
      host_fd:  dv.getInt32(o + FD_ENTRY.host_fd, true),
      dev:      dv.getInt32(o + FD_ENTRY.dev, true),
      flags:    dv.getInt32(o + FD_ENTRY.flags, true),
      fd_flags: dv.getInt32(o + FD_ENTRY.fd_flags, true),
    };
  }

  /**
   * Write fd entry `gfd`. `dev` (FD_DEV_*, _devCode) marks a FILE fd on a
   * device the emulator reads and writes itself; 0 forwards them here.
   */
  _fdWrite(dv, gfd, fd_type, host_fd, dev, flags) {
    const o = this._vmPtr + FD_TABLE_OFF + gfd * FD_ENTRY_SIZE;
    dv.setInt32(o + FD_ENTRY.fd_type, fd_type, true);
    dv.setInt32(o + FD_ENTRY.host_fd, host_fd, true);
    dv.setInt32(o + FD_ENTRY.dev, dev, true);
    dv.setInt32(o + FD_ENTRY.dev + 4, 0, true); // reserved
    dv.setInt32(o + FD_ENTRY.flags, flags, true);
    dv.setInt32(o + FD_ENTRY.fd_flags, (flags & O_CLOEXEC) ? FD_CLOEXEC : 0, true);
    // Keep vm.fd_hwm above every used fd (0 = a build that doesn't keep it).
    if (fd_type !== FD_TYPE_NONE) {
      const h = this._vmPtr + VM.fd_hwm;
      const hwm = dv.getInt32(h, true);
      if (hwm > 0 && hwm <= gfd) dv.setInt32(h, gfd + 1, true);
    }
  }

  /**
   * Re-derive vm.fd_hwm (one past the highest used fd) from the table, after
   * the host rewrote the whole table (the reset before a program load, exec's
   * restore). Only on a build that keeps fd_hwm (vm_create set it); otherwise
   * it stays 0, which means "scan every entry".
   */
  _fdHwmRecompute(dv) {
    if (!this._fdHwmKept) return;
    let hwm = 1;
    for (let i = MAX_FDS - 1; i > 0; i--) {
      if (dv.getInt32(this._vmPtr + FD_TABLE_OFF + i * FD_ENTRY_SIZE, true) !== FD_TYPE_NONE) { hwm = i + 1; break; }
    }
    dv.setInt32(this._vmPtr + VM.fd_hwm, hwm, true);
  }

  _fdClear(dv, gfd) {
    this._fdWrite(dv, gfd, 0, -1, 0, 0);
  }

  /** The lowest free guest fd, as POSIX requires: after close(0), open() returns 0. */
  _fdAlloc(dv) {
    for (let i = 0; i < MAX_FDS; i++) {
      const o = this._vmPtr + FD_TABLE_OFF + i * FD_ENTRY_SIZE;
      if (dv.getInt32(o, true) === FD_TYPE_NONE) return i;
    }
    return -ERRNO.EMFILE;
  }

  /** The shared open-file description behind a FILE/DIR guest fd, or null. */
  _desc(fe) {
    return (fe.fd_type === FD_TYPE_FILE || fe.fd_type === FD_TYPE_DIR) && fe.host_fd >= 0
      ? this._memfs.openFiles.get(fe.host_fd) || null
      : null;
  }

  /** /dev/urandom or /dev/random: reads return CSPRNG bytes, writes are discarded. */
  _isDevRandom(node) {
    return !!node && (node.name === "urandom" || node.name === "random") && !!node.parent &&
      node.parent.name === "dev" && node.parent.parent === this._memfs.root;
  }

  /** /dev/zero: reads return zero bytes, writes are discarded. */
  _isDevZero(node) {
    return !!node && node.name === "zero" && !!node.parent && node.parent.name === "dev" &&
      node.parent.parent === this._memfs.root;
  }

  /**
   * Fill `len` guest bytes at wasm address `p` for a read from a fill device
   * (/dev/zero, /dev/urandom, /dev/random), or return false for other nodes.
   */
  _devFill(node, p, len) {
    if (this._isDevRandom(node)) randomFill(this._memory.buffer, p, len);
    else if (this._isDevZero(node)) new Uint8Array(this._memory.buffer).fill(0, p, p + len);
    else return false;
    return true;
  }

  /** The seeded /dev/null node (a MemFS file): reads are EOF, writes are discarded. */
  _isDevNull(node) {
    return !!node && node.name === "null" && !!node.parent && node.parent.name === "dev" &&
      node.parent.parent === this._memfs.root;
  }

  /**
   * FdEntry.dev for a file opened on `node`: the device the emulator then
   * reads and writes itself (/dev/null, /dev/zero, /dev/(u)random), else 0.
   * This dispatcher answers those devices too, for a build without it.
   */
  _devCode(node) {
    if (!node || !node.parent || node.parent.name !== "dev") return 0;
    if (this._isDevNull(node)) return FD_DEV_NULL;
    if (this._isDevZero(node)) return FD_DEV_ZERO;
    return this._isDevRandom(node) ? FD_DEV_RANDOM : 0;
  }

  /** Read a NUL-terminated C string from guest address `gptr`. */
  /**
   * Read a NUL-terminated guest string, never past guest RAM. Returns null
   * when it runs off RAM or exceeds `max` bytes without a NUL (Linux's
   * MAX_ARG_STRLEN for argv/envp strings).
   */
  _readGuestCStr(gptr, max = 131072) {
    if (!gptr) return "";
    const g = Number(gptr);
    if (!Number.isSafeInteger(g) || g < 0 || g >= this._ramSize) return null;
    const lim = Math.min(max, this._ramSize - g);
    const view = new Uint8Array(this._memory.buffer, this._ramPtr + g, lim);
    const e = view.indexOf(0);
    if (e < 0) return null;
    // `.slice()` (not `.subarray()`) — copies into a non-shared ArrayBuffer.
    // The browser's TextDecoder rejects views backed by the SharedArrayBuffer
    // that `_memory.buffer` is (WASM memory is shared:true). Node's is lenient,
    // so this only bites in the browser (e.g. reading execve argv).
    return UTF8.decode(view.slice(0, e));
  }

  /**
   * Read a NULL-terminated array of guest string pointers (argv/envp).
   * Returns -14 (EFAULT) for a pointer or string outside guest RAM, and -7
   * (E2BIG) past Linux's limits (ARG_MAX-ish 2 MiB total, 128 KiB per string).
   */
  _readGuestStrArray(gptr) {
    const out = [];
    if (!gptr) return out;
    const dv = new DataView(this._memory.buffer);
    let total = 0;
    for (let i = 0; ; i++) {
      const at = Number(gptr) + i * 8;
      if (at + 8 > this._ramSize) return -ERRNO.EFAULT;
      const strPtr = Number(dv.getBigUint64(this._ramPtr + at, true));
      if (strPtr === 0) break;
      const str = this._readGuestCStr(strPtr);
      if (str === null) return this._readGuestCStr(strPtr, Infinity) === null ? -ERRNO.EFAULT : -ERRNO.E2BIG;
      total += str.length + 1 + 8;
      if (total > 2 * 1024 * 1024) return -ERRNO.E2BIG;
      out.push(str);
    }
    return out;
  }

  // ---- execve bridge: guest process → foreign-tier delegate (wasm-app, …) ----

  /** Read a NUL-terminated string of at most `cap` bytes at linear address `ptr`. */
  _readPathAt(ptr, cap) {
    const bytes = new Uint8Array(this._memory.buffer, ptr, cap);
    let e = bytes.indexOf(0);
    if (e < 0) e = cap;
    return e > 0 ? UTF8.decode(bytes.slice(0, e)) : "";
  }
}

export const guestIoMethods = GuestIoMethods.prototype;
