// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// The riscv host's constants and ABI helpers: Vm struct offsets (from the
// generated layout), fd types, syscall numbers, status codes, the ABI
// handshake. Shared by nanovm.mjs and its parts (fs-dispatch.mjs,
// virtual-server.mjs).

import { VM, FD_ENTRY, VM_STRUCT_SIZE as LAYOUT_STRUCT_SIZE, VM_ABI_VERSION, MAX_FDS as LAYOUT_MAX_FDS, CWD_SIZE as LAYOUT_CWD_SIZE } from "./vm-layout.generated.mjs";

/** Byte offset of guest register x<n> in the Vm struct. */
export const REG = (n) => VM.x + n * 8;

// ============================================================
// VM struct constants (must match src/types.rs)
// ============================================================

export const VM_STRUCT_SIZE = LAYOUT_STRUCT_SIZE; // from types.rs (vm-layout.generated.mjs)

// FD types
export const FD_TYPE_NONE    = 0;
export const FD_TYPE_STDIN   = 1;
export const FD_TYPE_STDOUT  = 2;
export const FD_TYPE_STDERR  = 3;
export const FD_TYPE_FILE    = 4;
export const FD_TYPE_DIR     = 5;
export const FD_TYPE_SOCKET = 10;
export const FD_TYPE_PIPE    = 6;
export const FD_TYPE_EPOLL   = 7;
export const FD_TYPE_EVENTFD = 8;

// fd_table entry: +0 fd_type, +4 host_fd, +8 offset (unused for FILE/DIR —
// the offset lives on the shared open-file description), +16 status flags,
// +20 descriptor flags (FD_CLOEXEC).
export const FD_CLOEXEC = 1;
export const O_APPEND   = 0x400;
export const O_CLOEXEC  = 0x80000;
export const SETFL_MASK = 0x400 | 0x800 | 0x2000 | 0x4000 | 0x40000; // F_SETFL-settable bits
export const AT_FDCWD   = -100;
// host_fd values of the sentinel device files (not errnos): /dev/__snapshot__
// and /dev/__net__ writes are intercepted by the host.
export const SNAPSHOT_SENTINEL_FD = -99;
export const NET_SENTINEL_FD = -98;
// vm_inject_connection results < 0 (not errnos): -1 no listener on the port,
// -2 out of socket slots, -3 the accept backlog is full.
export const INJECT_BACKLOG_FULL = -3;
export const AT_EMPTY_PATH = 0x1000;

// VM struct offsets
export const FD_TABLE_OFF  = VM.fd_table;
export const FD_ENTRY_SIZE = FD_ENTRY.size;
export const MAX_FDS       = LAYOUT_MAX_FDS;  // guest fd slots (types.rs MAX_FDS)
export const CWD_SIZE      = LAYOUT_CWD_SIZE; // bytes of Vm.cwd (types.rs CWD_SIZE)

// Syscall-coverage ledger (test infrastructure). Under Node, with a `trace`
// build and NANO_SYSCALL_LEDGER=<file>, every distinct syscall number a guest
// executes is appended to <file> once per process (tools/coverage-report.mjs
// turns it into the executed-vs-implemented report). Inert in browsers.
export const SC_LEDGER = (() => {
  const path = globalThis.process?.env?.NANO_SYSCALL_LEDGER;
  const fs = path && globalThis.process.getBuiltinModule?.("node:fs");
  if (!fs) return null;
  const seen = new Set();
  return (nr) => { if (!seen.has(nr)) { seen.add(nr); fs.appendFileSync(path, nr + "\n"); } };
})();

/**
 * The host ↔ wasm handshake (v1.0 WS-6): this host was generated for
 * VM_ABI_VERSION and the Vm struct in vm-layout.generated.mjs. A wasm built
 * for another ABI, or with a different struct, is refused with a message that
 * says which; a pre-handshake wasm (no vm_abi_version export) is accepted
 * with a warning — its layout is unchanged.
 */
let warnedLegacyAbi = false;
/**
 * The version string a `nano.wasm` reports (`vm_version_ptr/len`), or null for a wasm without one.
 */
export function nanoWasmVersion(X, memory) {
  try { return new TextDecoder().decode(new Uint8Array(memory.buffer, X.vm_version_ptr(), X.vm_version_len()).slice()); } catch { return null; }
}
/**
 * Refuse a `nano.wasm` built for another ABI or struct layout (a pre-handshake wasm is accepted
 * with a warning).
 * @internal
 */
export function checkAbi(X, memory) {
  const version = () => {
    if (!X.vm_version_ptr || !X.vm_version_len || !memory) return "?";
    try { return new TextDecoder().decode(new Uint8Array(memory.buffer, X.vm_version_ptr(), X.vm_version_len()).slice()); } catch { return "?"; }
  };
  // A wasm without the handshake predates ABI 1, so its layout can't be ABI 2's.
  const abi = typeof X.vm_abi_version === "function" ? X.vm_abi_version() : 0;
  if (abi !== VM_ABI_VERSION) {
    throw new Error(`nano.wasm ${version()} speaks ABI ${abi || "0 (no vm_abi_version)"}; this host speaks ABI ${VM_ABI_VERSION} — use matching nano.wasm and host versions`);
  }
  if (typeof X.vm_struct_size === "function" && X.vm_struct_size() !== VM_STRUCT_SIZE) {
    throw new Error(`nano.wasm has a ${X.vm_struct_size()}-byte Vm struct; this host expects ${VM_STRUCT_SIZE} — mismatched builds`);
  }
}

/** vm_status, or the pre-ABI-1 debug_status alias. */
export const vmStatus = (X, vmPtr) => (X.vm_status ?? X.debug_status)(vmPtr);

/** Linux signal numbers by name (without the SIG prefix). */
export const SIGNAL_NUMBERS = {
  HUP: 1, INT: 2, QUIT: 3, ILL: 4, TRAP: 5, ABRT: 6, BUS: 7, FPE: 8, KILL: 9, USR1: 10, SEGV: 11,
  USR2: 12, PIPE: 13, ALRM: 14, TERM: 15, STKFLT: 16, CHLD: 17, CONT: 18, STOP: 19, TSTP: 20,
  TTIN: 21, TTOU: 22, URG: 23, XCPU: 24, XFSZ: 25, VTALRM: 26, PROF: 27, WINCH: 28, IO: 29, PWR: 30, SYS: 31,
};

/** A wasm trap from a guest access to an unmapped address (see mem::ea_guest). */
export function isGuestFault(e) {
  return e instanceof WebAssembly.RuntimeError && /out of bounds/i.test(String(e.message));
}

// Injected requests are fed in chunks that fit the 32 KB scratch buffer and
// the guest socket's 16 KB receive ring.
export const CONN_CHUNK = 16384;

// Status codes
export const STATUS_OK             = 0;
export const STATUS_FAULT          = 3;
export const STATUS_FS_PENDING     = 6;
export const STATUS_EPOLL_BLOCKED  = 7;
export const STATUS_RUNNING        = 18;

// Safety heartbeat (ms) for parking an idle listening server whose epoll_pwait
// asked for an INFINITE wait (no near libuv timer). We wake instantly on an
// injected connection (see injectConnection); this bound is only a backstop so
// GC / missed wakes still get a turn. Finite waits honor the guest's own
// timeout instead. Small enough to feel responsive, large enough to keep an
// otherwise-idle `serve` near 0% CPU.
export const SERVER_IDLE_HEARTBEAT_MS = 1000;

// Syscall numbers (RISC-V Linux)
export const SYS_GETCWD     = 17;
export const SYS_DUP3       = 24;
export const SYS_FCNTL      = 25;
export const SYS_CHDIR      = 49;
export const SYS_FCHDIR     = 50;
export const SYS_FLOCK      = 32;
export const SYS_FALLOCATE  = 47;
export const SYS_MEMFD_CREATE = 279;
export const SYS_CLOSE_RANGE = 436;
export const SYS_MSYNC      = 227;
export const SYS_PSELECT6   = 72;
export const SYS_SENDFILE   = 71;
export const SYS_INOTIFY_INIT1 = 26;
export const SYS_INOTIFY_ADD_WATCH = 27;
export const SYS_INOTIFY_RM_WATCH = 28;
export const SYS_COPY_FILE_RANGE = 285;
export const SYS_MUNMAP     = 215;
export const SYS_MMAP       = 222;
export const SYS_CLONE      = 220;
export const SYS_EXECVE     = 221;
export const SYS_WAIT4      = 260;
export const SYS_WAITID     = 95;
export const SYS_MKDIRAT    = 34;
export const SYS_UNLINKAT   = 35;
export const SYS_FACCESSAT  = 48;
export const SYS_FCHMODAT   = 53;
export const SYS_FCHOWNAT   = 54;
export const SYS_SYMLINKAT  = 36;
export const SYS_LINKAT     = 37;
export const SYS_STATFS     = 43;
export const SYS_FSTATFS    = 44;
export const SYS_TRUNCATE   = 45;
export const SYS_FTRUNCATE  = 46;
export const SYS_FCHMOD     = 52;
export const SYS_OPENAT     = 56;
export const SYS_CLOSE      = 57;
export const SYS_GETDENTS64 = 61;
export const SYS_LSEEK      = 62;
export const SYS_READ       = 63;
export const SYS_NANOSLEEP  = 101;
export const SYS_KILL       = 129;
export const SYS_IOCTL      = 29;
export const SYS_SETPGID    = 154;
export const SYS_GETPGID    = 155;
export const SYS_GETSID     = 156;
export const SYS_SETSID     = 157;
export const SYS_RT_SIGSUSPEND = 133;
export const SYS_RT_SIGTIMEDWAIT = 137;
export const VM_PID_OFF     = VM.pid; // Vm.pid (i32), Vm.ppid right after
export const SYS_CLOCK_NANOSLEEP = 115;
export const FD_TYPE_TIMERFD = 11;
// FdEntry.dev (types.rs): a FILE fd on a device whose reads and writes the
// emulator answers without a request (0 = forward them, as for any file).
export const FD_DEV_NULL = 1;
export const FD_DEV_ZERO = 2;
export const FD_DEV_RANDOM = 3;
export const O_NONBLOCK = 0x800;
export const SYS_WRITE      = 64;
export const SYS_PPOLL      = 73;
export const SYS_PREAD64    = 67;
export const SYS_PWRITE64   = 68;
export const SYS_READV      = 65;
export const SYS_WRITEV     = 66;
export const SYS_PREADV     = 69;
export const SYS_PWRITEV    = 70;
export const SYS_READLINKAT = 78;
export const SYS_NEWFSTATAT = 79;
export const SYS_FSTAT      = 80;
export const SYS_UTIMENSAT  = 88;
export const SYS_RENAMEAT2  = 276;
export const SYS_STATX      = 291;

// Network bridge: responses whose Content-Length is at or below this stay on
// the legacy fully-buffered path (exact old framing, byte-compatible); larger
// or unsized responses stream incrementally and are terminated by EOF.
export const NET_BUFFER_MAX = 256 * 1024;
