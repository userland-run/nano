// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

use crate::host;
use crate::mem;
use crate::types::*;

// Linux RISC-V syscall numbers
const SYS_GETCWD: u64 = 17;
const SYS_EVENTFD2: u64 = 19;
const SYS_EPOLL_CREATE1: u64 = 20;
const SYS_EPOLL_CTL: u64 = 21;
const SYS_EPOLL_PWAIT: u64 = 22;
const SYS_DUP: u64 = 23;
const SYS_DUP3: u64 = 24;
const SYS_FCNTL: u64 = 25;
const SYS_IOCTL: u64 = 29;
const SYS_MKDIRAT: u64 = 34;
const SYS_UNLINKAT: u64 = 35;
const SYS_FACCESSAT: u64 = 48;
const SYS_CHDIR: u64 = 49;
const SYS_FCHDIR: u64 = 50;
const SYS_INOTIFY_INIT1: u64 = 26;
const SYS_INOTIFY_ADD_WATCH: u64 = 27;
const SYS_INOTIFY_RM_WATCH: u64 = 28;
const SYS_FLOCK: u64 = 32;
const SYS_FALLOCATE: u64 = 47;
const SYS_MEMFD_CREATE: u64 = 279;
const SYS_CLOSE_RANGE: u64 = 436;
const SYS_FCHMODAT: u64 = 53;
const SYS_FCHOWNAT: u64 = 54;
const SYS_FCHOWN: u64 = 55;
const SYS_SYMLINKAT: u64 = 36;
const SYS_LINKAT: u64 = 37;
const SYS_STATFS: u64 = 43;
const SYS_FSTATFS: u64 = 44;
const SYS_TRUNCATE: u64 = 45;
const SYS_FTRUNCATE: u64 = 46;
const SYS_FCHMOD: u64 = 52;
const SYS_OPENAT: u64 = 56;
const SYS_CLOSE: u64 = 57;
const SYS_PIPE2: u64 = 59;
const SYS_GETDENTS64: u64 = 61;
const SYS_LSEEK: u64 = 62;
const SYS_READ: u64 = 63;
const SYS_WRITE: u64 = 64;
const SYS_READV: u64 = 65;
const SYS_WRITEV: u64 = 66;
const SYS_PREAD64: u64 = 67;
const SYS_PWRITE64: u64 = 68;
const SYS_PREADV: u64 = 69;
const SYS_PWRITEV: u64 = 70;
const SYS_SYNC: u64 = 81;      // whole-system sync — no-op (memfs is in RAM)
const SYS_FSYNC: u64 = 82;     // flush a file — no-op (memfs is in RAM)
const SYS_FDATASYNC: u64 = 83; // flush file data — no-op (memfs is in RAM)
const SYS_SYNCFS: u64 = 267;   // sync a filesystem — no-op (memfs is in RAM)
const SYS_RISCV_FLUSH_ICACHE: u64 = 259; // RISC-V: flush icache (no-op on the interpreter)
const SYS_IO_URING_SETUP: u64 = 425;     // io_uring: intentionally unavailable (callers fall back)
const SYS_READLINKAT: u64 = 78;
const SYS_NEWFSTATAT: u64 = 79;
const SYS_FSTAT: u64 = 80;
const SYS_EXIT: u64 = 93;
const SYS_EXIT_GROUP: u64 = 94;
const SYS_SET_TID_ADDRESS: u64 = 96;
const SYS_FUTEX: u64 = 98;
const SYS_SET_ROBUST_LIST: u64 = 99;
const SYS_NANOSLEEP: u64 = 101;
const SYS_CLOCK_NANOSLEEP: u64 = 115;
const SYS_CLOCK_GETTIME: u64 = 113;
const SYS_SYSLOG: u64 = 116;
const SYS_SCHED_GETAFFINITY: u64 = 123;
const SYS_SCHED_YIELD: u64 = 124;
const SYS_KILL: u64 = 129;
const SYS_SETPGID: u64 = 154;
const SYS_GETPGID: u64 = 155;
const SYS_GETSID: u64 = 156;
const SYS_SETSID: u64 = 157;
const SYS_RT_SIGPENDING: u64 = 136;
const SYS_RT_SIGSUSPEND: u64 = 133;
const SYS_RT_SIGTIMEDWAIT: u64 = 137;
const SYS_GETITIMER: u64 = 102;
const SYS_TIMER_CREATE: u64 = 107;
const SYS_TIMER_GETTIME: u64 = 108;
const SYS_TIMER_GETOVERRUN: u64 = 109;
const SYS_TIMER_SETTIME: u64 = 110;
const SYS_TIMER_DELETE: u64 = 111;
const SYS_SETITIMER: u64 = 103;
const SYS_TKILL: u64 = 130;
const SYS_TGKILL: u64 = 131;
const SYS_SIGALTSTACK: u64 = 132;
const SYS_RT_SIGACTION: u64 = 134;
const SYS_RT_SIGPROCMASK: u64 = 135;
const SYS_RT_SIGRETURN: u64 = 139;
const SYS_TIMES: u64 = 153;
const SYS_UNAME: u64 = 160;
const SYS_UMASK: u64 = 166;
const SYS_GETPID: u64 = 172;
const SYS_GETPPID: u64 = 173;
const SYS_GETUID: u64 = 174;
const SYS_GETEUID: u64 = 175;
const SYS_GETGID: u64 = 176;
const SYS_GETEGID: u64 = 177;
const SYS_GETTID: u64 = 178;
const SYS_SYSINFO: u64 = 179;
const SYS_BRK: u64 = 214;
const SYS_MUNMAP: u64 = 215;
const SYS_MSYNC: u64 = 227;
const SYS_MREMAP: u64 = 216;
const SYS_CLONE: u64 = 220;
const SYS_EXECVE: u64 = 221;
const SYS_WAIT4: u64 = 260;
const SYS_WAITID: u64 = 95;
const SYS_GETRUSAGE: u64 = 165;
const SYS_MMAP: u64 = 222;
const SYS_MPROTECT: u64 = 226;
const SYS_PRLIMIT64: u64 = 261;
const SYS_GETRANDOM: u64 = 278;
const SYS_MADVISE: u64 = 233;
const SYS_UTIMENSAT: u64 = 88;
const SYS_CAPGET: u64 = 90;
const SYS_PPOLL: u64 = 73;
const SYS_PSELECT6: u64 = 72;
const SYS_RENAMEAT2: u64 = 276;
const SYS_STATX: u64 = 291;
const SYS_TIMERFD_CREATE: u64 = 85;
const SYS_TIMERFD_SETTIME: u64 = 86;
const SYS_RSEQ: u64 = 293;
const SYS_CLOCK_GETRES: u64 = 114;
const SYS_PRCTL: u64 = 167;

// Socket syscalls
const SYS_SOCKET: u64 = 198;
const SYS_SOCKETPAIR: u64 = 199;
const SYS_BIND: u64 = 200;
const SYS_LISTEN: u64 = 201;
const SYS_ACCEPT: u64 = 202;
const SYS_CONNECT: u64 = 203;
const SYS_GETSOCKNAME: u64 = 204;
const SYS_GETPEERNAME: u64 = 205;
const SYS_SENDTO: u64 = 206;
const SYS_SENDMSG: u64 = 211;
const SYS_RECVMSG: u64 = 212;
const SYS_SENDFILE: u64 = 71;
const SYS_COPY_FILE_RANGE: u64 = 285;
const SYS_RECVFROM: u64 = 207;
const SYS_SETSOCKOPT: u64 = 208;
const SYS_GETSOCKOPT: u64 = 209;
const SYS_SHUTDOWN: u64 = 210;
const SYS_ACCEPT4: u64 = 242;

// Error codes
const ENOSYS: i64 = -38;
const ENOMEM: i64 = -12;
const EINTR: i64 = -4;
const ENOTSOCK: i64 = -88;
const ESPIPE: i64 = -29;
const EBADF: i64 = -9;
const EINVAL: i64 = -22;
const ENOENT: i64 = -2;
const EPERM: i64 = -1;
const EAGAIN: i64 = -11;
const ESRCH: i64 = -3;
const ENOTCONN: i64 = -107;
const ECONNREFUSED: i64 = -111;
const EINPROGRESS: i64 = -115;
const EAFNOSUPPORT: i64 = -97;
const EFAULT: i64 = -14;
const ENODEV: i64 = -19;
const ENOTDIR: i64 = -20;
const EACCES: i64 = -13;
/// A syscall handed to the host (FS_PENDING): its arm returns without a0.
const FORWARDED: i64 = i64::MIN + 1;
const EEXIST: i64 = -17;
const ENOSPC: i64 = -28;
const EMFILE: i64 = -24;

// open/fcntl flag bits (RISC-V Linux generic values)
const O_NONBLOCK: i32 = 0x800;
const O_CLOEXEC: i32 = 0x80000;
/// Status flags F_SETFL may change (O_APPEND|O_NONBLOCK|O_ASYNC|O_DIRECT|O_NOATIME);
/// the access mode and creation flags are fixed at open time.
const SETFL_MASK: i32 = 0x400 | 0x800 | 0x2000 | 0x4000 | 0x40000;

// ============================================================
// In-memory loopback socket layer
// ============================================================

const MAX_SOCKETS: usize = 32;
const SOCK_BUF_SIZE: usize = 16384; // 16KB per socket recv buffer

const SOCK_FREE: u8 = 0;
const SOCK_CREATED: u8 = 1;
const SOCK_BOUND: u8 = 2;
const SOCK_LISTENING: u8 = 3;
const SOCK_CONNECTED: u8 = 4;
const SOCK_SHUTDOWN: u8 = 5;

const ACCEPT_QUEUE_SIZE: usize = 8;
const HOST_CONN: u8 = 1;

/// Return a socket slot to the pool.
unsafe fn free_socket_slot(slot: usize) {
    SOCKETS[slot].state = SOCK_FREE;
    SOCKETS[slot].guest_fd = -1;
    SOCKETS[slot].peer_idx = -1;
    SOCKETS[slot].recv_head = 0;
    SOCKETS[slot].recv_tail = 0;
    SOCKETS[slot].accept_head = 0;
    SOCKETS[slot].accept_tail = 0;
    SOCKETS[slot]._pad[0] = 0;
}

#[derive(Copy, Clone)]
struct SocketSlot {
    state: u8,
    nonblock: u8,
    /// _pad[0] = HOST_CONN marks the host's side of an injected connection
    /// (the virtual client); the layout is unchanged for snapshots.
    _pad: [u8; 2],
    local_port: u16,
    _pad2: u16,
    peer_idx: i32,    // connected peer socket index (-1 if none)
    guest_fd: i32,    // which guest FD this socket is on (-1 if not yet assigned)
    // Accept queue (for listening sockets)
    accept_queue: [i32; ACCEPT_QUEUE_SIZE],
    accept_head: u32,
    accept_tail: u32,
    // Receive ring buffer
    recv_head: u32,
    recv_tail: u32,
    recv_buf: [u8; SOCK_BUF_SIZE],
}

const EMPTY_SOCKET: SocketSlot = SocketSlot {
    state: 0, nonblock: 0, _pad: [0; 2],
    local_port: 0, _pad2: 0,
    peer_idx: -1, guest_fd: -1,
    accept_queue: [-1; ACCEPT_QUEUE_SIZE],
    accept_head: 0, accept_tail: 0,
    recv_head: 0, recv_tail: 0,
    recv_buf: [0; SOCK_BUF_SIZE],
};

static mut SOCKETS: [SocketSlot; MAX_SOCKETS] = [EMPTY_SOCKET; MAX_SOCKETS];

/// Address + byte size of the SOCKETS table, so the host can persist the
/// in-memory socket state (listening sockets, accept queues, recv rings) across
/// snapshot()/restoreAndRun(). SocketSlot is pure value state (no host handles /
/// pointers), so a raw byte copy round-trips it. reset_statics() zeroes SOCKETS,
/// so the host must write these bytes back AFTER vm_snapshot_restore_reset() —
/// otherwise a warm-restored server (e.g. `opencode serve`) loses the sockets it
/// bound before the snapshot and its event loop watches dead fds.
pub unsafe fn sockets_ptr() -> u32 {
    core::ptr::addr_of!(SOCKETS) as u32
}
pub unsafe fn sockets_bytes() -> u32 {
    (MAX_SOCKETS * core::mem::size_of::<SocketSlot>()) as u32
}

// ============================================================
// Epoll interest list (tracks registered FD watches)
// ============================================================

const MAX_EPOLL_ENTRIES: usize = 64;

#[derive(Copy, Clone)]
struct EpollEntry {
    epfd: i32,
    fd: i32,
    events: u32,
    data: u64,
}

const EMPTY_EPOLL: EpollEntry = EpollEntry { epfd: -1, fd: -1, events: 0, data: 0 };

static mut EPOLL_ENTRIES: [EpollEntry; MAX_EPOLL_ENTRIES] = [EMPTY_EPOLL; MAX_EPOLL_ENTRIES];
static mut EPOLL_COUNT: usize = 0;

const EPOLLIN: u32 = 0x001;
const EPOLLOUT: u32 = 0x004;
const EPOLLERR: u32 = 0x008;
const EPOLLHUP: u32 = 0x010;

// ============================================================
// Per-FD eventfd counters (fixes shared-counter bug)
// ============================================================

const MAX_EVENTFDS: usize = 16;
static mut EVENTFD_COUNTERS: [u32; MAX_EVENTFDS] = [0; MAX_EVENTFDS];
static mut EVENTFD_ALLOC: usize = 0;
/// Bitmask of eventfd slots below EVENTFD_ALLOC released by close() and free
/// for reuse. Deliberately not part of the evloop snapshot dump (its layout is
/// fixed); after a restore every slot below the high-water mark counts as used.
static mut EVENTFD_FREE: u32 = 0;

// Pipe identity counter — monotonic across the VM lifetime (deliberately NOT reset
// by reset_statics, so pipe ids stay unique across execve/fork). The host keys its
// per-pipe buffers by this id and clears them between top-level runs.
static mut PIPE_NEXT_ID: i32 = 1;

/// Pipe ids are global to the host (it keys pipe buffers by id), but each
/// process instance has its own copy of this counter (fork: "instances"
/// copies the parent's). So pid P allocates ids in its own range:
/// (P << 16) | n, n in 1..=65535 (wrapping). An execve keeps the range, and
/// with it the ids of pipes inherited across the exec.
pub unsafe fn pipe_ids_for_pid(pid: i32) {
    if pid > 0 && (PIPE_NEXT_ID >> 16) != (pid & 0x7fff) {
        PIPE_NEXT_ID = ((pid & 0x7fff) << 16) | 1;
    }
}

// ============================================================
// Timerfd state — stores expiry time in ms (from host_now_ms)
// ============================================================

const MAX_TIMERFDS: usize = 16;
/// Absolute expiry time in ms (0.0 = disarmed)
static mut TIMERFD_EXPIRY_MS: [f64; MAX_TIMERFDS] = [0.0; MAX_TIMERFDS];
/// Interval in ms for repeating timers (0.0 = one-shot)
static mut TIMERFD_INTERVAL_MS: [f64; MAX_TIMERFDS] = [0.0; MAX_TIMERFDS];
static mut TIMERFD_ALLOC: usize = 0;
/// Released timerfd slots (see EVENTFD_FREE).
static mut TIMERFD_FREE: u32 = 0;

/// Hint for find_runnable: set when any thread enters EPOLL_WAIT with a
/// finite positive timeout (e.g. libuv timer). Tells find_runnable to wake
/// epoll_wait threads so the event loop can yield to the host for real time
/// to advance.
static mut EPOLL_FINITE_TIMEOUT_ACTIVE: bool = false;

/// The epoll_pwait timeout (ms, -1 = infinite) of the wait that most recently
/// yielded STATUS_EPOLL_BLOCKED. The host reads this via vm_epoll_timeout_ms()
/// to park an idle listening server for exactly that long (waking early on an
/// injected connection) instead of busy re-entering the event loop every
/// macrotask — which pinned the tab at 100% for `opencode serve`.
static mut EPOLL_BLOCKED_TIMEOUT_MS: i32 = 0;

/// Timeout (ms; -1 = infinite) the last STATUS_EPOLL_BLOCKED wait asked for.
pub unsafe fn epoll_blocked_timeout_ms() -> i32 {
    EPOLL_BLOCKED_TIMEOUT_MS
}

// ioctl constants
const TIOCGWINSZ: u64 = 0x5413;
const TIOCSWINSZ: u64 = 0x5414;
const TCGETS: u64 = 0x5401;
const TCSETS: u64 = 0x5402;
const TCSETSW: u64 = 0x5403;
const TCSETSF: u64 = 0x5404;
const FIONREAD: u64 = 0x541B;
const TCFLSH: u64 = 0x540B;
const TIOCGPGRP: u64 = 0x540F;
const TIOCSPGRP: u64 = 0x5410;
const TIOCGSID: u64 = 0x5429;
/// sys_ioctl's "forwarded to the host" result: the caller returns without a0.
const IOCTL_FORWARDED: i64 = i64::MIN;

// termios c_oflag bits (output post-processing).
const OPOST: u32 = 0x0001;
const ONLCR: u32 = 0x0004;

/// Install sane "cooked mode" termios defaults on a freshly-enabled tty so the
/// guest reads back a believable terminal (ICANON+ECHO+ISIG, ^C/^D/erase, etc.).
pub unsafe fn tty_init_termios(vm: &mut Vm) {
    vm.c_iflag = 0x4500; // ICRNL | IXON | IUTF8
    vm.c_oflag = 0x0005; // OPOST | ONLCR
    vm.c_cflag = 0x00BF; // B38400 | CS8 | CREAD
    vm.c_lflag = 0x8A3B; // ISIG ICANON ECHO ECHOE ECHOK ECHOCTL ECHOKE IEXTEN
    vm.c_line = 0;
    vm.c_cc = [0; 19];
    vm.c_cc[0] = 0x03; // VINTR  = ^C
    vm.c_cc[1] = 0x1C; // VQUIT  = ^\
    vm.c_cc[2] = 0x7F; // VERASE = DEL
    vm.c_cc[3] = 0x15; // VKILL  = ^U
    vm.c_cc[4] = 0x04; // VEOF   = ^D
    vm.c_cc[6] = 0x01; // VMIN   = 1
    vm.c_cc[8] = 0x11; // VSTART = ^Q
    vm.c_cc[9] = 0x13; // VSTOP  = ^S
    vm.c_cc[10] = 0x1A; // VSUSP  = ^Z
    vm.c_cc[12] = 0x12; // VREPRINT = ^R
    vm.c_cc[13] = 0x0F; // VDISCARD = ^O
    vm.c_cc[14] = 0x17; // VWERASE  = ^W
    vm.c_cc[15] = 0x16; // VLNEXT   = ^V
}

// ============================================================
// Signals
// ============================================================
//
// A pragmatic delivery model: rt_sigaction records handlers; pending signals
// (set by ^C/kill/the host) are delivered at the next syscall boundary or when
// a parked stdin op is interrupted. Custom handlers are invoked with a
// simplified frame — the pre-signal context is saved to a static (single level,
// no nesting), a0=signum, and ra points at an injected `li a7,139; ecall`
// trampoline so the handler returns through rt_sigreturn, which restores the
// context. We don't synthesise a full ucontext (handlers that inspect it are
// rare for SIGINT/SIGWINCH).

const NSIG: usize = 64;
/// Per-signal tables are indexed by the signal number itself (1..=NSIG), so
/// they need NSIG + 1 slots; slot 0 is unused. (Sizing them NSIG let
/// `kill -64` — SIGRTMAX — index past the end and abort the whole wasm.)
const SIG_SLOTS: usize = NSIG + 1;
const SIGINT: u32 = 2;
// --- POSIX signals (v1.0 WS-3b) ---------------------------------------------
//
// Delivery builds the Linux riscv64 rt_sigframe on the guest stack (or the
// alternate signal stack): siginfo (128 bytes) followed by a ucontext whose
// mcontext holds pc + x1..x31 and the FP registers. The handler runs with
// a0 = signo, a1 = &siginfo, a2 = &ucontext, ra = the rt_sigreturn trampoline;
// rt_sigreturn restores everything from that frame, so handlers nest, mask
// (sa_mask, SA_NODEFER) and SA_RESETHAND/SA_ONSTACK/SS_AUTODISARM behave as on
// Linux, and a handler that siglongjmps out simply abandons its frame.

const SA_SIGINFO: u64 = 0x4;
const SA_ONSTACK: u64 = 0x0800_0000;
const SA_RESTART: u64 = 0x1000_0000;
const SA_NODEFER: u64 = 0x4000_0000;
const SA_RESETHAND: u64 = 0x8000_0000;
const SS_ONSTACK: i32 = 1;
const SS_DISABLE: i32 = 2;
const SS_AUTODISARM: i32 = 1 << 31;
/// SIGKILL / SIGSTOP can't be blocked.
const UNBLOCKABLE: u64 = (1 << 8) | (1 << 18);
pub const SI_USER: i32 = 0;
pub const SI_KERNEL: i32 = 0x80;
pub const SI_TKILL: i32 = -6;
pub const SI_TIMER: i32 = -2;

// rt_sigframe layout (Linux riscv64).
const FRAME_SIZE: u64 = 128 + 960;
const UC: u64 = 128; // struct ucontext
const UC_STACK: u64 = UC + 16; // stack_t { ss_sp; ss_flags; ss_size }
const UC_SIGMASK: u64 = UC + 40;
const UC_MCONTEXT: u64 = UC + 176; // __gregs[32] ([0] = pc), then FP state
const UC_FPREGS: u64 = UC_MCONTEXT + 256; // f[32] (u64), fcsr (u32)

static mut SIG_HANDLERS: [u64; SIG_SLOTS] = [0; SIG_SLOTS]; // 0 = SIG_DFL, 1 = SIG_IGN, else addr
static mut SIG_FLAGS: [u64; SIG_SLOTS] = [0; SIG_SLOTS];
static mut SIG_MASKS: [u64; SIG_SLOTS] = [0; SIG_SLOTS]; // sa_mask

/// What a pending signal's siginfo will say.
#[derive(Clone, Copy)]
pub struct SigInfo {
    pub code: i32,
    pub pid: i32,
    pub status: i32,
    pub addr: u64,
}
const NO_INFO: SigInfo = SigInfo { code: SI_USER, pid: 0, status: 0, addr: 0 };
static mut SIG_INFO: [SigInfo; SIG_SLOTS] = [NO_INFO; SIG_SLOTS];

/// Guest address of the rt_sigreturn trampoline page (0 = not mapped yet).
static mut TRAMPOLINE: u64 = 0;
/// While rt_sigsuspend waits: the mask to put back once a handler returns.
static mut SUSPEND_MASK: u64 = 0;
static mut SUSPENDED: bool = false;

/// ITIMER_REAL (setitimer/alarm): next expiry and period, host ms (0 = off).
/// The VM's boot instant (host ms): CLOCK_MONOTONIC / BOOTTIME count from it.
/// Set by vm_create; a forked process has its parent's.
pub static mut BOOT_MS: f64 = 0.0;
/// Host time this process has spent executing (its vm_step slices): the
/// CPU-time clocks, times() and getrusage.
pub static mut CPU_MS: f64 = 0.0;

/// Time since boot (ms): CLOCK_MONOTONIC.
pub unsafe fn mono_ms() -> f64 {
    host::host_now_ms() - BOOT_MS
}

/// Clock `clk` now (ms), or None for a clock that doesn't exist.
unsafe fn clock_ms(clk: i32) -> Option<f64> {
    match clk {
        0 | 5 | 8 | 11 => Some(host::host_now_ms()), // REALTIME, _COARSE, _ALARM, TAI
        1 | 4 | 6 | 7 | 9 => Some(mono_ms()),        // MONOTONIC, _RAW, _COARSE, BOOTTIME, _ALARM
        2 | 3 => Some(CPU_MS),                        // PROCESS_CPUTIME_ID, THREAD_CPUTIME_ID
        _ => None,
    }
}

/// A POSIX timer (timer_create): its clock, how it notifies, and its next
/// expiry in that clock's time (ms).
#[derive(Clone, Copy)]
struct PTimer {
    used: bool,
    armed: bool,
    clock: i32,
    notify: i32,
    signo: u32,
    value: u64,
    deadline: f64,
    interval: f64,
    overrun: i32,
}
const PT0: PTimer = PTimer { used: false, armed: false, clock: 0, notify: 0, signo: 0, value: 0, deadline: 0.0, interval: 0.0, overrun: 0 };
const MAX_PTIMERS: usize = 32;
static mut PTIMERS: [PTimer; MAX_PTIMERS] = [PT0; MAX_PTIMERS];
/// Whether a POSIX timer may be armed: set when timer_settime arms one,
/// cleared by a check_ptimers scan that finds none, so the check every
/// syscall makes skips the table while no timer runs.
static mut PTIMERS_LIVE: bool = false;

/// A forked child: no timers, no CPU time yet (Linux doesn't inherit them).
pub unsafe fn fork_child_reset() {
    PTIMERS = [PT0; MAX_PTIMERS];
    ITIMER_DEADLINE = 0.0;
    ITIMER_INTERVAL = 0.0;
    CPU_MS = 0.0;
}

static mut ITIMER_DEADLINE: f64 = 0.0;
static mut ITIMER_INTERVAL: f64 = 0.0;

pub unsafe fn signals_reset() {
    SIG_HANDLERS = [0; SIG_SLOTS];
    SIG_FLAGS = [0; SIG_SLOTS];
    SIG_MASKS = [0; SIG_SLOTS];
    SIG_INFO = [NO_INFO; SIG_SLOTS];
    TRAMPOLINE = 0;
    SUSPENDED = false;
    ITIMER_DEADLINE = 0.0;
    ITIMER_INTERVAL = 0.0;
}

// Serialized-fork signal preservation. The dispositions are process-global
// statics, but a forked child's execve() runs reset_statics()/signals_reset() —
// which would also clobber the PARENT shell's handlers (they share the globals).
// The host saves them on clone() and restores them when the child exits, through
// this scratch buffer, so an interactive shell KEEPS its SIGINT handler across
// running a command. Layout: handlers | flags | masks | trampoline | itimer×2.
const SIG_DUMP_WORDS: usize = 3 * SIG_SLOTS + 3;
static mut SIG_DUMP: [u64; SIG_DUMP_WORDS] = [0; SIG_DUMP_WORDS];

/// Copy the current disposition tables into the scratch buffer; return its addr.
pub unsafe fn signals_dump() -> u32 {
    let mut i = 0;
    while i < SIG_SLOTS {
        SIG_DUMP[i] = SIG_HANDLERS[i];
        SIG_DUMP[SIG_SLOTS + i] = SIG_FLAGS[i];
        SIG_DUMP[2 * SIG_SLOTS + i] = SIG_MASKS[i];
        i += 1;
    }
    SIG_DUMP[3 * SIG_SLOTS] = TRAMPOLINE;
    SIG_DUMP[3 * SIG_SLOTS + 1] = ITIMER_DEADLINE.to_bits();
    SIG_DUMP[3 * SIG_SLOTS + 2] = ITIMER_INTERVAL.to_bits();
    SIG_DUMP.as_ptr() as u32
}

/// Byte size of the signals_dump() buffer.
pub fn signals_dump_len() -> u32 {
    (SIG_DUMP_WORDS * 8) as u32
}

/// Restore the disposition tables from the scratch buffer (written by the host).
pub unsafe fn signals_load() {
    let mut i = 0;
    while i < SIG_SLOTS {
        SIG_HANDLERS[i] = SIG_DUMP[i];
        SIG_FLAGS[i] = SIG_DUMP[SIG_SLOTS + i];
        SIG_MASKS[i] = SIG_DUMP[2 * SIG_SLOTS + i];
        i += 1;
    }
    TRAMPOLINE = SIG_DUMP[3 * SIG_SLOTS];
    ITIMER_DEADLINE = f64::from_bits(SIG_DUMP[3 * SIG_SLOTS + 1]);
    ITIMER_INTERVAL = f64::from_bits(SIG_DUMP[3 * SIG_SLOTS + 2]);
}

/// Mark a signal pending on this VM (from ^C, kill, or the host), sent by this process.
pub unsafe fn raise_signal(vm: &mut Vm, signum: u32) {
    let pid = if vm.pid > 0 { vm.pid } else { 1 };
    raise_signal_info(vm, signum, SigInfo { code: SI_USER, pid, status: 0, addr: 0 });
}

/// Mark a signal pending with the siginfo its handler will see. Standard
/// signals don't queue: a signal already pending keeps its first siginfo.
pub unsafe fn raise_signal_info(vm: &mut Vm, signum: u32, info: SigInfo) {
    if signum >= 1 && (signum as usize) <= NSIG {
        let bit = 1u64 << (signum - 1);
        if vm.sig_pending & bit == 0 {
            SIG_INFO[signum as usize] = info;
        }
        vm.sig_pending |= bit;
    }
}

/// Signals whose default disposition doesn't terminate: ignore, and the
/// job-control stops (there is no job control here, so a stop is a no-op
/// rather than a kill).
fn default_ignore(sig: u32) -> bool {
    matches!(sig, 17 | 18 | 19 | 20 | 21 | 22 | 23 | 28 | 29) // CHLD CONT STOP TSTP TTIN TTOU URG WINCH IO
}

unsafe fn sig_ignored(sig: u32) -> bool {
    let h = SIG_HANDLERS[sig as usize];
    h == 1 || (h == 0 && default_ignore(sig))
}

fn terminate_by_signal(vm: &mut Vm, sig: u32) {
    vm.exit_code = 128 + sig as i32;
    vm.term_sig = sig as i32;
    vm.status = STATUS_FAULT;
}

/// The rt_sigreturn trampoline, in its own private page (Linux uses the vDSO).
unsafe fn ensure_trampoline(vm: &mut Vm) -> u64 {
    if TRAMPOLINE != 0 {
        return TRAMPOLINE;
    }
    let a = sys_mmap(vm, 0, PAGE_SIZE, 5, 0x22, -1, 0); // PROT_READ|EXEC, MAP_PRIVATE|ANONYMOUS
    let addr = if a > 0 { a as u64 } else { 0x800 };
    mem::write_u32(vm.ram_base, addr, 0x08B0_0893); // li a7, 139 (rt_sigreturn)
    mem::write_u32(vm.ram_base, addr + 4, 0x0000_0073); // ecall
    mem::note_store_range(addr, 8);
    TRAMPOLINE = addr;
    addr
}

/// The next pending, unblocked signal that isn't ignored — ignored ones are
/// discarded on the way. 0 if none.
unsafe fn next_signal(vm: &mut Vm) -> u32 {
    loop {
        let d = vm.sig_pending & !(vm.sig_mask & !UNBLOCKABLE);
        if d == 0 {
            return 0;
        }
        let sig = d.trailing_zeros() + 1;
        if sig_ignored(sig) {
            vm.sig_pending &= !(1u64 << (sig - 1));
            continue;
        }
        return sig;
    }
}

/// Deliver one pending, unblocked signal: run its handler (building the
/// frame) or apply the default action (terminate). Ignored signals are dropped.
pub unsafe fn deliver_signals(vm: &mut Vm) {
    let sig = next_signal(vm);
    if sig == 0 {
        return;
    }
    if SIG_HANDLERS[sig as usize] == 0 {
        vm.sig_pending &= !(1u64 << (sig - 1));
        terminate_by_signal(vm, sig);
        return;
    }
    setup_frame(vm, sig);
}

/// Build the rt_sigframe for `sig` and enter its handler.
unsafe fn setup_frame(vm: &mut Vm, sig: u32) {
    let idx = sig as usize;
    let bit = 1u64 << (sig - 1);
    vm.sig_pending &= !bit;
    let info = SIG_INFO[idx];
    SIG_INFO[idx] = NO_INFO;
    let flags = SIG_FLAGS[idx];
    let handler = SIG_HANDLERS[idx];
    let tramp = ensure_trampoline(vm);
    let base = vm.ram_base;

    // Alternate stack: when SA_ONSTACK asks for it, it is configured, and we
    // aren't on it already.
    let sp = vm.x[2];
    let (ss_sp, ss_size, ss_flags) = (vm.sigaltstack_sp, vm.sigaltstack_size, vm.sigaltstack_flags);
    let alt_ok = ss_size != 0 && ss_flags & SS_DISABLE == 0;
    let on_alt = alt_ok && sp > ss_sp && sp - ss_sp <= ss_size;
    let switching = flags & SA_ONSTACK != 0 && alt_ok && !on_alt;
    let top = if switching { ss_sp + ss_size } else { sp };
    let frame = top.wrapping_sub(FRAME_SIZE) & !15;
    if !mem::user_writable(frame, FRAME_SIZE) {
        terminate_by_signal(vm, 11); // no room for a frame: SIGSEGV
        return;
    }
    mem::zero_mem(base, frame, FRAME_SIZE as usize);

    // siginfo_t
    mem::write_u32(base, frame, sig);
    mem::write_u32(base, frame + 8, info.code as u32);
    if matches!(sig, 4 | 5 | 7 | 8 | 11) && info.code > 0 {
        mem::write_u64(base, frame + 16, info.addr); // si_addr (a fault)
    } else if info.code == SI_TIMER {
        mem::write_u32(base, frame + 16, info.pid as u32); // si_timerid
        mem::write_u32(base, frame + 20, info.status as u32); // si_overrun
        mem::write_u64(base, frame + 24, info.addr); // si_value
    } else {
        mem::write_u32(base, frame + 16, info.pid as u32); // si_pid
        mem::write_u32(base, frame + 20, 0); // si_uid
        if sig == 17 {
            mem::write_u32(base, frame + 24, info.status as u32); // si_status
        }
    }

    // ucontext: the stack config, the mask to restore, the interrupted context.
    let saved_ss_flags = (ss_flags & SS_AUTODISARM)
        | if on_alt { SS_ONSTACK } else if ss_size == 0 || ss_flags & SS_DISABLE != 0 { SS_DISABLE } else { 0 };
    mem::write_u64(base, frame + UC_STACK, ss_sp);
    mem::write_u32(base, frame + UC_STACK + 8, saved_ss_flags as u32);
    mem::write_u64(base, frame + UC_STACK + 16, ss_size);
    let restore_mask = if SUSPENDED { SUSPENDED = false; SUSPEND_MASK } else { vm.sig_mask };
    mem::write_u64(base, frame + UC_SIGMASK, restore_mask);
    mem::write_u64(base, frame + UC_MCONTEXT, vm.pc);
    let mut i = 1;
    while i < 32 {
        mem::write_u64(base, frame + UC_MCONTEXT + 8 * i as u64, vm.x[i]);
        i += 1;
    }
    let mut j = 0;
    while j < 32 {
        mem::write_u64(base, frame + UC_FPREGS + 8 * j as u64, vm.f[j]);
        j += 1;
    }
    mem::write_u32(base, frame + UC_FPREGS + 256, vm.fcsr);

    if switching && ss_flags & SS_AUTODISARM != 0 {
        vm.sigaltstack_sp = 0;
        vm.sigaltstack_size = 0;
        vm.sigaltstack_flags = SS_DISABLE;
    }
    // Block sa_mask (and the signal itself unless SA_NODEFER) while it runs.
    vm.sig_mask = (restore_mask | SIG_MASKS[idx] | if flags & SA_NODEFER == 0 { bit } else { 0 }) & !UNBLOCKABLE;
    if flags & SA_RESETHAND != 0 {
        SIG_HANDLERS[idx] = 0;
        SIG_FLAGS[idx] &= !SA_SIGINFO;
    }

    vm.x[1] = tramp;
    vm.x[2] = frame;
    vm.x[10] = sig as u64;
    vm.x[11] = frame;
    vm.x[12] = frame + UC;
    vm.pc = handler;
}

/// A synchronous fault (SIGILL / SIGTRAP from the executor) with a handler
/// installed and the signal not blocked runs that handler, its siginfo
/// carrying the faulting pc. Otherwise it stays fatal — Linux forces the
/// default action for a blocked or ignored fault. Returns true if a handler
/// was entered (the VM runs again).
pub unsafe fn fault_to_handler(vm: &mut Vm) -> bool {
    let sig = vm.term_sig as u32;
    if !matches!(sig, 4 | 5 | 11) || SIG_HANDLERS[sig as usize] <= 1 || vm.sig_mask & (1u64 << (sig - 1)) != 0 {
        return false;
    }
    vm.status = STATUS_RUNNING;
    vm.exit_code = 0;
    vm.term_sig = 0;
    // si_code: ILL_ILLOPC / TRAP_BRKPT (1) with si_addr = the faulting pc;
    // SIGSEGV: SEGV_MAPERR (1, nothing mapped) or SEGV_ACCERR (2, the page's
    // permissions), with si_addr = the address the instruction touched.
    let info = if sig == 11 {
        SigInfo { code: if mem::last_fault_maperr() { 1 } else { 2 }, pid: 0, status: 0, addr: vm.fault_addr }
    } else {
        SigInfo { code: 1, pid: 0, status: 0, addr: vm.fault_pc }
    };
    raise_signal_info(vm, sig, info);
    setup_frame(vm, sig);
    vm.status == STATUS_RUNNING
}

/// Raise SIGALRM if the ITIMER_REAL timer is due (re-arming a periodic one).
pub unsafe fn check_timers(vm: &mut Vm) {
    check_ptimers(vm);
    if ITIMER_DEADLINE <= 0.0 {
        return;
    }
    let now = host::host_now_ms();
    if now < ITIMER_DEADLINE {
        return;
    }
    raise_signal_info(vm, 14, SigInfo { code: SI_KERNEL, pid: 0, status: 0, addr: 0 });
    ITIMER_DEADLINE = if ITIMER_INTERVAL > 0.0 { (ITIMER_DEADLINE + ITIMER_INTERVAL).max(now) } else { 0.0 };
}

/// Fire the POSIX timers that are due. A periodic one that missed expiries
/// counts them as overruns, and so does one whose signal is still pending
/// (Linux queues a timer's signal once).
unsafe fn check_ptimers(vm: &mut Vm) {
    if !PTIMERS_LIVE {
        return;
    }
    let mut live = false;
    let mut i = 0;
    while i < MAX_PTIMERS {
        let t = PTIMERS[i];
        if t.used && t.armed {
            let now = clock_ms(t.clock).unwrap_or(0.0);
            if now >= t.deadline {
                let mut extra = 0i32;
                if t.interval > 0.0 {
                    let n = ((now - t.deadline) / t.interval) as u64 as f64; // whole periods missed
                    extra = n.min(i32::MAX as f64) as i32;
                    PTIMERS[i].deadline = t.deadline + (n + 1.0) * t.interval;
                } else {
                    PTIMERS[i].armed = false;
                }
                if t.notify != 1 {
                    let s = t.signo as usize;
                    let queued = vm.sig_pending & (1u64 << (s - 1)) != 0
                        && SIG_INFO[s].code == SI_TIMER
                        && SIG_INFO[s].pid == i as i32;
                    if queued {
                        PTIMERS[i].overrun = PTIMERS[i].overrun.saturating_add(1 + extra);
                        SIG_INFO[s].status = PTIMERS[i].overrun;
                    } else {
                        PTIMERS[i].overrun = extra;
                        raise_signal_info(vm, t.signo, SigInfo { code: SI_TIMER, pid: i as i32, status: extra, addr: t.value });
                    }
                }
            }
        }
        live |= PTIMERS[i].used && PTIMERS[i].armed;
        i += 1;
    }
    PTIMERS_LIVE = live;
}

/// timer_create(clockid, sevp, timerid): SIGEV_SIGNAL (default: SIGALRM with
/// the id as its value), SIGEV_NONE, SIGEV_THREAD_ID (a thread of ours).
unsafe fn sys_timer_create(vm: &mut Vm, clk: i32, sevp: u64, idp: u64) -> i64 {
    if clock_ms(clk).is_none() {
        return EINVAL;
    }
    let (mut value, mut signo, mut notify) = (0u64, 14u32, 0i32);
    if sevp != 0 {
        if !mem::user_readable(sevp, 20) {
            return EFAULT;
        }
        value = mem::read_u64(vm.ram_base, sevp);
        signo = mem::read_u32(vm.ram_base, sevp + 8);
        notify = mem::read_i32(vm.ram_base, sevp + 12);
        let tid = mem::read_i32(vm.ram_base, sevp + 16);
        match notify {
            1 => {}
            // SIGEV_SIGNAL, SIGEV_THREAD (the kernel signals; the C library makes the thread),
            // SIGEV_THREAD_ID.
            0 | 2 | 4 if signo >= 1 && signo as usize <= NSIG => {
                if notify == 4 && !vm.thread_tids.iter().any(|&t| t == tid) && tid != vm.pid.max(1) {
                    return EINVAL;
                }
            }
            _ => return EINVAL, // a bad signal, an unknown kind
        }
    }
    if !mem::user_writable(idp, 4) {
        return EFAULT;
    }
    let slot = match (0..MAX_PTIMERS).find(|&i| !PTIMERS[i].used) {
        Some(s) => s,
        None => return EAGAIN,
    };
    if sevp == 0 {
        value = slot as u64;
    }
    PTIMERS[slot] = PTimer { used: true, armed: false, clock: clk, notify, signo, value, deadline: 0.0, interval: 0.0, overrun: 0 };
    mem::write_u32(vm.ram_base, idp, slot as u32);
    0
}

unsafe fn ptimer_of(id: u64) -> Option<usize> {
    let i = id as i32;
    if i >= 0 && (i as usize) < MAX_PTIMERS && PTIMERS[i as usize].used { Some(i as usize) } else { None }
}

/// struct itimerspec { interval, value } of timer `i` at `at`.
unsafe fn write_ptimer(vm: &mut Vm, i: usize, at: u64) {
    let t = PTIMERS[i];
    let left = if t.armed { (t.deadline - clock_ms(t.clock).unwrap_or(0.0)).max(0.000001) } else { 0.0 };
    for (off, ms) in [(0u64, t.interval), (16, left)] {
        let ns = (ms * 1e6) as u64;
        mem::write_u64(vm.ram_base, at + off, ns / 1_000_000_000);
        mem::write_u64(vm.ram_base, at + off + 8, ns % 1_000_000_000);
    }
}

unsafe fn sys_timer_settime(vm: &mut Vm, id: u64, flags: u64, new: u64, old: u64) -> i64 {
    let i = match ptimer_of(id) {
        Some(i) => i,
        None => return EINVAL,
    };
    if !mem::user_readable(new, 32) || (old != 0 && !mem::user_writable(old, 32)) {
        return EFAULT;
    }
    let rd = |o: u64| mem::read_u64(vm.ram_base, new + o) as i64;
    let (is, ins, vs, vns) = (rd(0), rd(8), rd(16), rd(24));
    if is < 0 || vs < 0 || !(0..1_000_000_000).contains(&ins) || !(0..1_000_000_000).contains(&vns) {
        return EINVAL;
    }
    if old != 0 {
        write_ptimer(vm, i, old);
    }
    let value = vs as f64 * 1000.0 + vns as f64 / 1e6;
    let t = &mut PTIMERS[i];
    t.interval = is as f64 * 1000.0 + ins as f64 / 1e6;
    t.overrun = 0;
    if value == 0.0 {
        t.armed = false; // disarm
    } else {
        t.armed = true;
        t.deadline = if flags & 1 != 0 { value } else { clock_ms(t.clock).unwrap_or(0.0) + value };
        PTIMERS_LIVE = true;
    }
    0
}

/// True when a pending, unblocked signal is deliverable at the next boundary.
pub unsafe fn signal_deliverable(vm: &Vm) -> bool {
    vm.sig_pending & !(vm.sig_mask & !UNBLOCKABLE) != 0
}

unsafe fn sys_rt_sigaction(vm: &mut Vm, signum: u32, act: u64, oldact: u64, sigsetsize: u64) -> i64 {
    if sigsetsize != 8 || signum < 1 || signum as usize > NSIG {
        return EINVAL;
    }
    // SIGKILL (9) / SIGSTOP (19) cannot be caught or ignored (Linux: EINVAL).
    if act != 0 && (signum == 9 || signum == 19) {
        return EINVAL;
    }
    if (act != 0 && !mem::user_readable(act, 24)) || (oldact != 0 && !mem::user_writable(oldact, 24)) {
        return EFAULT;
    }
    let idx = signum as usize;
    // struct sigaction (riscv64 kernel): handler, flags, mask — no restorer.
    let (h, fl, m) = if act != 0 {
        (mem::read_u64(vm.ram_base, act), mem::read_u64(vm.ram_base, act + 8), mem::read_u64(vm.ram_base, act + 16))
    } else {
        (0, 0, 0)
    };
    if oldact != 0 {
        mem::write_u64(vm.ram_base, oldact, SIG_HANDLERS[idx]);
        mem::write_u64(vm.ram_base, oldact + 8, SIG_FLAGS[idx]);
        mem::write_u64(vm.ram_base, oldact + 16, SIG_MASKS[idx]);
    }
    if act != 0 {
        SIG_HANDLERS[idx] = h;
        SIG_FLAGS[idx] = fl;
        SIG_MASKS[idx] = m & !UNBLOCKABLE;
        // A signal that is now ignored is discarded if it is pending.
        if sig_ignored(signum) {
            vm.sig_pending &= !(1u64 << (signum - 1));
        }
    }
    0
}

unsafe fn sys_rt_sigprocmask(vm: &mut Vm, how: i32, set: u64, oldset: u64, sigsetsize: u64) -> i64 {
    if sigsetsize != 8 {
        return EINVAL;
    }
    if (set != 0 && !mem::user_readable(set, 8)) || (oldset != 0 && !mem::user_writable(oldset, 8)) {
        return EFAULT;
    }
    let s = if set != 0 { mem::read_u64(vm.ram_base, set) } else { 0 };
    if set != 0 && !(0..=2).contains(&how) {
        return EINVAL;
    }
    if oldset != 0 {
        mem::write_u64(vm.ram_base, oldset, vm.sig_mask);
    }
    if set != 0 {
        match how {
            0 => vm.sig_mask |= s,  // SIG_BLOCK
            1 => vm.sig_mask &= !s, // SIG_UNBLOCK
            _ => vm.sig_mask = s,   // SIG_SETMASK
        }
        vm.sig_mask &= !UNBLOCKABLE;
    }
    0
}

/// rt_sigsuspend(mask, sigsetsize): wait for a signal with `mask` in place;
/// the original mask comes back when the handler returns. Always EINTR.
unsafe fn sys_rt_sigsuspend(vm: &mut Vm, mask: u64, sigsetsize: u64) -> i64 {
    if sigsetsize != 8 {
        return EINVAL;
    }
    if !mem::user_readable(mask, 8) {
        return EFAULT;
    }
    SUSPEND_MASK = vm.sig_mask;
    SUSPENDED = true;
    vm.sig_mask = mem::read_u64(vm.ram_base, mask) & !UNBLOCKABLE;
    if next_signal(vm) != 0 {
        return -4; // EINTR; the signal is delivered at the syscall boundary
    }
    vm.fs_request.syscall_nr = SYS_RT_SIGSUSPEND as i32;
    vm.status = STATUS_FS_PENDING;
    0
}

/// rt_sigtimedwait(set, info, timeout, sigsetsize): take a pending signal in
/// `set` (it is not delivered); wait for one (EAGAIN on timeout).
static mut SIGWAIT_SET: u64 = 0;
static mut SIGWAIT_INFO: u64 = 0;
static mut SIGWAIT_UNTIL_MS: f64 = 0.0;

unsafe fn sigwait_take(vm: &mut Vm) -> i64 {
    let hit = vm.sig_pending & SIGWAIT_SET;
    if hit == 0 {
        return 0;
    }
    let sig = hit.trailing_zeros() + 1;
    vm.sig_pending &= !(1u64 << (sig - 1));
    let info = SIG_INFO[sig as usize];
    SIG_INFO[sig as usize] = NO_INFO;
    if SIGWAIT_INFO != 0 {
        mem::zero_mem(vm.ram_base, SIGWAIT_INFO, 128);
        mem::write_u32(vm.ram_base, SIGWAIT_INFO, sig);
        mem::write_u32(vm.ram_base, SIGWAIT_INFO + 8, info.code as u32);
        mem::write_u32(vm.ram_base, SIGWAIT_INFO + 16, info.pid as u32);
        if info.code == SI_TIMER {
            mem::write_u32(vm.ram_base, SIGWAIT_INFO + 20, info.status as u32); // si_overrun
            mem::write_u64(vm.ram_base, SIGWAIT_INFO + 24, info.addr); // si_value
        }
    }
    sig as i64
}

unsafe fn sys_rt_sigtimedwait(vm: &mut Vm, set: u64, info: u64, timeout: u64, sigsetsize: u64) -> i64 {
    if sigsetsize != 8 {
        return EINVAL;
    }
    if !mem::user_readable(set, 8) || (info != 0 && !mem::user_writable(info, 128)) || (timeout != 0 && !mem::user_readable(timeout, 16)) {
        return EFAULT;
    }
    SIGWAIT_SET = mem::read_u64(vm.ram_base, set) & !UNBLOCKABLE;
    SIGWAIT_INFO = info;
    let got = sigwait_take(vm);
    if got != 0 {
        return got;
    }
    SIGWAIT_UNTIL_MS = f64::INFINITY;
    if timeout != 0 {
        let s = mem::read_u64(vm.ram_base, timeout) as i64;
        let ns = mem::read_u64(vm.ram_base, timeout + 8) as i64;
        if s < 0 || !(0..1_000_000_000).contains(&ns) {
            return EINVAL;
        }
        if s == 0 && ns == 0 {
            return EAGAIN;
        }
        SIGWAIT_UNTIL_MS = host::host_now_ms() + s as f64 * 1000.0 + ns as f64 / 1e6;
    }
    vm.fs_request.syscall_nr = SYS_RT_SIGTIMEDWAIT as i32;
    vm.status = STATUS_FS_PENDING;
    0
}

/// setitimer(which, new, old) / getitimer(which, cur): ITIMER_REAL raises
/// SIGALRM (alarm(3) is built on it). ITIMER_VIRTUAL/PROF are accepted but
/// never fire (no CPU-time clock).
unsafe fn write_itimer(vm: &mut Vm, at: u64) {
    let now = host::host_now_ms();
    let left = if ITIMER_DEADLINE > 0.0 { (ITIMER_DEADLINE - now).max(0.001) } else { 0.0 };
    let tv = |ms: f64| ((ms / 1000.0) as u64, ((ms % 1000.0) * 1000.0) as u64);
    let (is, iu) = tv(ITIMER_INTERVAL);
    let (vs, vu) = tv(left);
    mem::write_u64(vm.ram_base, at, is);
    mem::write_u64(vm.ram_base, at + 8, iu);
    mem::write_u64(vm.ram_base, at + 16, vs);
    mem::write_u64(vm.ram_base, at + 24, vu);
}

unsafe fn sys_setitimer(vm: &mut Vm, which: i32, new: u64, old: u64) -> i64 {
    if !(0..=2).contains(&which) {
        return EINVAL;
    }
    if (new != 0 && !mem::user_readable(new, 32)) || (old != 0 && !mem::user_writable(old, 32)) {
        return EFAULT;
    }
    if which != 0 {
        if old != 0 {
            mem::zero_mem(vm.ram_base, old, 32);
        }
        return 0;
    }
    let rd = |o: u64| mem::read_u64(vm.ram_base, new + o) as i64;
    let (is, iu, vs, vu) = if new != 0 { (rd(0), rd(8), rd(16), rd(24)) } else { (0, 0, 0, 0) };
    if new != 0 && (is < 0 || vs < 0 || !(0..1_000_000).contains(&iu) || !(0..1_000_000).contains(&vu)) {
        return EINVAL;
    }
    if old != 0 {
        write_itimer(vm, old);
    }
    if new != 0 {
        let value = vs as f64 * 1000.0 + vu as f64 / 1000.0;
        ITIMER_INTERVAL = is as f64 * 1000.0 + iu as f64 / 1000.0;
        ITIMER_DEADLINE = if value > 0.0 { host::host_now_ms() + value } else { 0.0 };
    }
    0
}

unsafe fn sys_getitimer(vm: &mut Vm, which: i32, cur: u64) -> i64 {
    if !(0..=2).contains(&which) {
        return EINVAL;
    }
    if !mem::user_writable(cur, 32) {
        return EFAULT;
    }
    if which != 0 {
        mem::zero_mem(vm.ram_base, cur, 32);
        return 0;
    }
    write_itimer(vm, cur);
    0
}

/// rt_sigreturn: restore the context saved in the frame at sp.
unsafe fn sys_rt_sigreturn(vm: &mut Vm) -> i64 {
    let frame = vm.x[2];
    if !mem::user_readable(frame, FRAME_SIZE) {
        terminate_by_signal(vm, 11);
        return 0;
    }
    let base = vm.ram_base;
    vm.pc = mem::read_u64(base, frame + UC_MCONTEXT);
    let mut i = 1;
    while i < 32 {
        vm.x[i] = mem::read_u64(base, frame + UC_MCONTEXT + 8 * i as u64);
        i += 1;
    }
    let mut j = 0;
    while j < 32 {
        vm.f[j] = mem::read_u64(base, frame + UC_FPREGS + 8 * j as u64);
        j += 1;
    }
    vm.fcsr = mem::read_u32(base, frame + UC_FPREGS + 256) & 0xff;
    vm.sig_mask = mem::read_u64(base, frame + UC_SIGMASK) & !UNBLOCKABLE;
    // restore_altstack: put back the stack config the frame saved (this is
    // what re-arms an SS_AUTODISARM stack). Not while still on that stack.
    let ss_flags = mem::read_u32(base, frame + UC_STACK + 8) as i32;
    if ss_flags & SS_ONSTACK == 0 {
        vm.sigaltstack_sp = mem::read_u64(base, frame + UC_STACK);
        vm.sigaltstack_flags = ss_flags;
        vm.sigaltstack_size = mem::read_u64(base, frame + UC_STACK + 16);
    }
    // handle() writes the return value into a0: return the restored a0.
    vm.x[10] as i64
}

// Event-loop syscall statics that reset_statics() clears but a warm snapshot
// must preserve (paired with the SOCKETS ptr/size restore): the epoll interest
// list + count, eventfd counters + alloc, timerfd expiries/intervals + alloc,
// and the finite-timeout latch. Serialized into a scratch buffer for the host,
// mirroring signals_dump(). Without these, a warm-restored server's libuv loop
// watches an empty epoll set and never wakes. Layout: EPOLL_ENTRIES |
// EVENTFD_COUNTERS | TIMERFD_EXPIRY | TIMERFD_INTERVAL | 4 u64 counters.
const EVLOOP_DUMP_SIZE: usize = MAX_EPOLL_ENTRIES * core::mem::size_of::<EpollEntry>()
    + MAX_EVENTFDS * 4
    + MAX_TIMERFDS * 8
    + MAX_TIMERFDS * 8
    + 4 * 8;
static mut EVLOOP_DUMP: [u8; EVLOOP_DUMP_SIZE] = [0; EVLOOP_DUMP_SIZE];

pub unsafe fn evloop_size() -> u32 {
    EVLOOP_DUMP_SIZE as u32
}

/// Copy the event-loop statics into the scratch buffer; return its address.
pub unsafe fn evloop_dump() -> u32 {
    let dst = core::ptr::addr_of_mut!(EVLOOP_DUMP) as *mut u8;
    let mut o = 0usize;
    let n_ep = MAX_EPOLL_ENTRIES * core::mem::size_of::<EpollEntry>();
    core::ptr::copy_nonoverlapping(core::ptr::addr_of!(EPOLL_ENTRIES) as *const u8, dst.add(o), n_ep);
    o += n_ep;
    let n_ev = MAX_EVENTFDS * 4;
    core::ptr::copy_nonoverlapping(core::ptr::addr_of!(EVENTFD_COUNTERS) as *const u8, dst.add(o), n_ev);
    o += n_ev;
    let n_tf = MAX_TIMERFDS * 8;
    core::ptr::copy_nonoverlapping(core::ptr::addr_of!(TIMERFD_EXPIRY_MS) as *const u8, dst.add(o), n_tf);
    o += n_tf;
    core::ptr::copy_nonoverlapping(core::ptr::addr_of!(TIMERFD_INTERVAL_MS) as *const u8, dst.add(o), n_tf);
    o += n_tf;
    let c = [EPOLL_COUNT as u64, EVENTFD_ALLOC as u64, TIMERFD_ALLOC as u64, EPOLL_FINITE_TIMEOUT_ACTIVE as u64];
    core::ptr::copy_nonoverlapping(c.as_ptr() as *const u8, dst.add(o), 4 * 8);
    dst as u32
}

/// Restore the event-loop statics from the scratch buffer (host wrote it back).
pub unsafe fn evloop_load() {
    let src = core::ptr::addr_of!(EVLOOP_DUMP) as *const u8;
    let mut o = 0usize;
    let n_ep = MAX_EPOLL_ENTRIES * core::mem::size_of::<EpollEntry>();
    core::ptr::copy_nonoverlapping(src.add(o), core::ptr::addr_of_mut!(EPOLL_ENTRIES) as *mut u8, n_ep);
    o += n_ep;
    let n_ev = MAX_EVENTFDS * 4;
    core::ptr::copy_nonoverlapping(src.add(o), core::ptr::addr_of_mut!(EVENTFD_COUNTERS) as *mut u8, n_ev);
    o += n_ev;
    let n_tf = MAX_TIMERFDS * 8;
    core::ptr::copy_nonoverlapping(src.add(o), core::ptr::addr_of_mut!(TIMERFD_EXPIRY_MS) as *mut u8, n_tf);
    o += n_tf;
    core::ptr::copy_nonoverlapping(src.add(o), core::ptr::addr_of_mut!(TIMERFD_INTERVAL_MS) as *mut u8, n_tf);
    o += n_tf;
    let mut c = [0u64; 4];
    core::ptr::copy_nonoverlapping(src.add(o), c.as_mut_ptr() as *mut u8, 4 * 8);
    EPOLL_COUNT = c[0] as usize;
    EVENTFD_ALLOC = c[1] as usize;
    TIMERFD_ALLOC = c[2] as usize;
    EPOLL_FINITE_TIMEOUT_ACTIVE = c[3] != 0;
    EVENTFD_FREE = 0;
    TIMERFD_FREE = 0;
}

/// Reset all static mut globals to their initial state.
/// Must be called before each new program execution to avoid stale state.
pub unsafe fn reset_statics() {
    PTIMERS = [PT0; MAX_PTIMERS]; // exec deletes POSIX timers
    SOCKETS = [EMPTY_SOCKET; MAX_SOCKETS];
    EPOLL_ENTRIES = [EMPTY_EPOLL; MAX_EPOLL_ENTRIES];
    EPOLL_COUNT = 0;
    EVENTFD_COUNTERS = [0; MAX_EVENTFDS];
    EVENTFD_ALLOC = 0;
    TIMERFD_EXPIRY_MS = [0.0; MAX_TIMERFDS];
    TIMERFD_INTERVAL_MS = [0.0; MAX_TIMERFDS];
    TIMERFD_ALLOC = 0;
    EVENTFD_FREE = 0;
    TIMERFD_FREE = 0;
    EPOLL_FINITE_TIMEOUT_ACTIVE = false;
    EPOLL_BLOCKED_TIMEOUT_MS = 0;
    MMAP_FREE_COUNT = 0; // free-list isn't part of the snapshot image
    FORK_DEPTH = 0; // a cancelled run can leave suspended fork parents behind
    crate::tty::reset();
    signals_reset();
}

/// Handle a syscall. Called from cpu.rs when ECALL is executed.
/// Reads syscall number from x[17] (a7), args from x[10..16] (a0..a6).
/// Result goes into x[10] (a0).
pub unsafe fn handle(vm: &mut Vm) {
    let nr = vm.x[17];
    let a0 = vm.x[10];
    let a1 = vm.x[11];
    let a2 = vm.x[12];
    let a3 = vm.x[13];
    let a4 = vm.x[14];
    let a5 = vm.x[15];

    // Per-syscall trace event (tag 0x0A, low 16 bits = syscall nr). Gated behind
    // the `trace` feature so the plain (min) build skips the hot-path host call;
    // the conformance pipeline runs a `trace`-built wasm to collect syscall coverage.
    #[cfg(feature = "trace")]
    host::debug_log(0x0A000000 | (nr as i32 & 0xFFFF));
    let result: i64 = match nr {
        SYS_EXIT => {
            let current_slot = vm._tid_extra as usize;
            if current_slot != 0 {
                // Non-main thread exiting: mark slot unused, switch to another
                set_tstate(vm, current_slot, TSTATE_UNUSED);
                // Write 0 to clear_child_tid and futex_wake it (CLONE_CHILD_CLEARTID)
                let ctid_addr = vm.thread_ctids[current_slot];
                if ctid_addr != 0 {
                    mem::write_u32(vm.ram_base, ctid_addr, 0);
                    // Wake any thread waiting on this address (pthread_join)
                    let n = vm.thread_count as usize;
                    let mut i = 0;
                    while i < n && i < MAX_THREADS {
                        if i != current_slot
                            && get_tstate(vm, i) == TSTATE_FUTEX_WAIT
                            && get_futex_addr(vm, i) == ctid_addr
                        {
                            set_tstate(vm, i, TSTATE_RUNNABLE);
                        }
                        i += 1;
                    }
                }
                // Find another runnable thread (prefer main=0)
                let mut target: i32 = -1;
                let n = vm.thread_count as usize;
                // Try slot 0 (main) first
                let s0 = get_tstate(vm, 0);
                if s0 == TSTATE_RUNNABLE || s0 == TSTATE_FUTEX_WAIT || s0 == TSTATE_EPOLL_WAIT {
                    target = 0;
                } else {
                    let mut i = 0;
                    while i < n && i < MAX_THREADS {
                        if i != current_slot {
                            let st = get_tstate(vm, i);
                            if st == TSTATE_RUNNABLE || st == TSTATE_FUTEX_WAIT || st == TSTATE_EPOLL_WAIT {
                                target = i as i32;
                                break;
                            }
                        }
                        i += 1;
                    }
                }
                if target >= 0 {
                    let t = target as usize;
                    log_switch(current_slot, t, 3); // 3=thread_exit
                    let was_futex = get_tstate(vm, t) == TSTATE_FUTEX_WAIT;
                    load_thread(vm, t);
                    if was_futex {
                        vm.x[10] = 0; // return 0 from futex_wait
                    }
                    // Epoll-wait threads keep their saved x[10] (EINTR)
                    set_tstate(vm, t, TSTATE_UNUSED); // running
                    vm._tid_extra = t as i32;
                    return; // continue execution as target thread
                }
                // No other threads — fall through to exit
            }
            vm.exit_code = a0 as i32 & 0xff;
            vm.term_sig = 0;
            vm.status = STATUS_FAULT;
            return;
        }
        SYS_EXIT_GROUP => {
            vm.exit_code = a0 as i32 & 0xff; // wait status carries 8 bits
            vm.term_sig = 0;
            vm.status = STATUS_FAULT; // ends the run loop (exit, not a fault)
            return;
        }

        SYS_BRK => sys_brk(vm, a0),
        SYS_MMAP => sys_mmap(vm, a0, a1, a2, a3, a4 as i32, a5),
        SYS_MUNMAP => {
            let r = sys_munmap(vm, a0, a1);
            if r == FORWARDED {
                return;
            }
            r
        }
        // msync(addr, len, flags): write a MAP_SHARED file mapping's stores back.
        SYS_MSYNC => {
            let end = a0.saturating_add(a1.saturating_add(PAGE_SIZE - 1) & PAGE_MASK);
            if a0 & (PAGE_SIZE - 1) != 0 || a2 & !7 != 0 || (a2 & 1 != 0 && a2 & 4 != 0) {
                EINVAL // MS_ASYNC 1, MS_INVALIDATE 2, MS_SYNC 4; not ASYNC and SYNC
            } else if !mem::range_ok(a0, end - a0) || (a0..end).step_by(PAGE_SIZE as usize).any(|p| mem::page_deny(p) & 8 != 0) {
                ENOMEM // part of it isn't mapped
            } else if shared_mapped(a0, end) {
                sys_fs_request(vm, SYS_MSYNC as i32, -1, 0, a0 as i64, (end - a0) as i64);
                return;
            } else {
                0
            }
        }
        SYS_MREMAP => sys_mremap(vm, a0, a1, a2, a3),
        // mprotect validates like Linux (page-aligned start, known prot bits,
        // inside the address space) and sets the pages' permissions, which
        // guest loads, stores and fetches obey (mem::prot_set).
        SYS_MPROTECT => {
            let len = a1.checked_add(PAGE_SIZE - 1).map(|l| l & PAGE_MASK);
            if a0 & (PAGE_SIZE - 1) != 0 || a2 & !(7 | 0x0100_0000 | 0x0200_0000) != 0 {
                EINVAL
            } else {
                match len {
                    None => EINVAL,
                    Some(l) if a0.checked_add(l).map_or(true, |e| e > vm.ram_size as u64) => -12, // ENOMEM
                    Some(l) => {
                        mem::prot_set(a0, l, mem::deny_of_prot(a2));
                        0
                    }
                }
            }
        }
        SYS_MADVISE => sys_madvise(vm, a0, a1, a2 as i32),

        SYS_WRITE => sys_write(vm, a0 as i32, a1, a2 as u32),
        SYS_WRITEV => sys_writev(vm, a0 as i32, a1, a2 as u32),
        SYS_READ => sys_read(vm, a0 as i32, a1, a2 as u32),
        SYS_READV => sys_readv(vm, a0 as i32, a1, a2 as u32),
        SYS_PREAD64 => sys_pread64(vm, a0 as i32, a1, a2 as u32, a3),
        SYS_PREADV => sys_preadv(vm, a0 as i32, a1, a2 as u32, a3),
        SYS_PWRITE64 => sys_pwrite64(vm, a0 as i32, a1, a2 as u32, a3),
        SYS_PWRITEV => sys_pwritev(vm, a0 as i32, a1, a2 as u32, a3),

        SYS_OPENAT => {
            sys_fs_request(vm, SYS_OPENAT as i32, a0 as i32, a1, a2 as i64, a3 as i64);
            return;
        }
        SYS_CLOSE => sys_close(vm, a0 as i32),
        SYS_LSEEK => {
            sys_fs_request(vm, SYS_LSEEK as i32, a0 as i32, 0, a1 as i64, a2 as i64);
            return;
        }
        SYS_FSTAT => {
            sys_fs_request(vm, SYS_FSTAT as i32, a0 as i32, 0, a1 as i64, 0);
            return;
        }
        SYS_NEWFSTATAT => {
            sys_fs_request(vm, SYS_NEWFSTATAT as i32, a0 as i32, a1, a2 as i64, a3 as i64);
            return;
        }
        SYS_GETDENTS64 => {
            sys_fs_request(vm, SYS_GETDENTS64 as i32, a0 as i32, 0, a1 as i64, a2 as i64);
            return;
        }
        SYS_READLINKAT => {
            sys_fs_request(vm, SYS_READLINKAT as i32, a0 as i32, a1, a2 as i64, a3 as i64);
            return;
        }
        SYS_MKDIRAT => {
            sys_fs_request(vm, SYS_MKDIRAT as i32, a0 as i32, a1, a2 as i64, 0);
            return;
        }
        SYS_UNLINKAT => {
            sys_fs_request(vm, SYS_UNLINKAT as i32, a0 as i32, a1, a2 as i64, 0);
            return;
        }
        SYS_FACCESSAT => {
            sys_fs_request(vm, SYS_FACCESSAT as i32, a0 as i32, a1, a2 as i64, a3 as i64);
            return;
        }
        SYS_FCHMODAT => {
            if a1 == 0 {
                EFAULT
            } else {
                sys_fs_request(vm, SYS_FCHMODAT as i32, a0 as i32, a1, a2 as u32 as i64, 0);
                return;
            }
        }
        // A NULL path means "the dirfd itself" (futimens) — not for AT_FDCWD.
        SYS_UTIMENSAT if a1 == 0 && a0 as i32 == -100 => EFAULT,
        SYS_UTIMENSAT => {
            sys_fs_request(vm, SYS_UTIMENSAT as i32, a0 as i32, a1, a2 as i64, a3 as i64);
            return;
        }
        // truncate(path, len) / ftruncate(fd, len): the host owns file sizes.
        SYS_TRUNCATE | SYS_FTRUNCATE if (a1 as i64) < 0 => EINVAL,
        SYS_TRUNCATE => {
            if a0 == 0 {
                EFAULT
            } else {
                sys_fs_request(vm, SYS_TRUNCATE as i32, -100, a0, a1 as i64, 0);
                return;
            }
        }
        SYS_FTRUNCATE => {
            sys_fs_request(vm, SYS_FTRUNCATE as i32, a0 as i32, 0, a1 as i64, 0);
            return;
        }
        SYS_FCHMOD => {
            sys_fs_request(vm, SYS_FCHMOD as i32, a0 as i32, 0, (a1 & 0o7777) as i64, 0);
            return;
        }
        // inotify: the host's (an instance is a pipe read end holding its events).
        SYS_INOTIFY_INIT1 => {
            if a0 & !(0x800 | 0x80000) != 0 {
                EINVAL // IN_NONBLOCK, IN_CLOEXEC only
            } else {
                sys_fs_request(vm, SYS_INOTIFY_INIT1 as i32, -1, 0, a0 as i64, 0);
                return;
            }
        }
        SYS_INOTIFY_ADD_WATCH | SYS_INOTIFY_RM_WATCH => {
            if fd_type_of(vm, a0 as i32) == FD_TYPE_NONE {
                EBADF
            } else if nr == SYS_INOTIFY_ADD_WATCH && a1 == 0 {
                EFAULT
            } else {
                let path = if nr == SYS_INOTIFY_ADD_WATCH { a1 } else { 0 };
                let arg = if nr == SYS_INOTIFY_ADD_WATCH { a2 } else { a1 };
                sys_fs_request(vm, nr as i32, a0 as i32, path, arg as i64, 0);
                return;
            }
        }
        // fchdir(fd): the host knows which directory a DIR fd is open on.
        SYS_FCHDIR => match fd_type_of(vm, a0 as i32) {
            FD_TYPE_NONE => EBADF,
            FD_TYPE_DIR => {
                sys_fs_request(vm, SYS_FCHDIR as i32, a0 as i32, 0, 0, 0);
                return;
            }
            _ => ENOTDIR,
        },
        // close_range(first, last, flags): CLOSE_RANGE_CLOEXEC (4) marks instead of
        // closing; CLOSE_RANGE_UNSHARE (2) has no fd table to unshare.
        SYS_CLOSE_RANGE => {
            let (first, last, flags) = (a0 as u32, a1 as u32, a2);
            if flags & !(2 | 4) != 0 || first > last {
                EINVAL
            } else if (first as usize) >= MAX_FDS {
                0
            } else {
                let end = (last as usize).min(MAX_FDS - 1);
                let mut host = false;
                let mut fd = first as usize;
                while fd <= end {
                    let t = vm.fd_table[fd].fd_type;
                    if t != FD_TYPE_NONE {
                        if flags & 4 != 0 {
                            vm.fd_table[fd].fd_flags |= FD_CLOEXEC;
                        } else if host_owned(t) {
                            epoll_forget_unheld(vm, fd);
                            host = true; // the host clears these and frees what only they held
                        } else {
                            drop_fd_local(vm, fd);
                        }
                    }
                    fd += 1;
                }
                if host {
                    sys_fs_request(vm, SYS_CLOSE_RANGE as i32, first as i32, 0, end as i64, 0);
                    return;
                }
                0
            }
        }
        // fallocate(fd, mode, offset, len): mode 0, KEEP_SIZE, PUNCH_HOLE|KEEP_SIZE.
        SYS_FALLOCATE => {
            let (off, len) = (a2 as i64, a3 as i64);
            match fd_type_of(vm, a0 as i32) {
                FD_TYPE_NONE => EBADF,
                _ if off < 0 || len <= 0 => EINVAL,
                _ if a1 & !3 != 0 || a1 == 2 => -95, // EOPNOTSUPP (PUNCH_HOLE needs KEEP_SIZE)
                FD_TYPE_PIPE => ESPIPE,
                FD_TYPE_DIR => EBADF, // open read-only
                FD_TYPE_FILE => {
                    sys_fs_request(vm, SYS_FALLOCATE as i32, a0 as i32, 0, a1 as i64, off);
                    vm.fs_request.arg3 = len;
                    return;
                }
                _ => ENODEV,
            }
        }
        // flock(fd, op): advisory locks on the open file description (the host's).
        SYS_FLOCK => {
            let cmd = a1 & !4; // LOCK_NB
            match fd_type_of(vm, a0 as i32) {
                FD_TYPE_NONE => EBADF,
                _ if cmd != 1 && cmd != 2 && cmd != 8 => EINVAL,
                FD_TYPE_FILE | FD_TYPE_DIR => {
                    sys_fs_request(vm, SYS_FLOCK as i32, a0 as i32, 0, a1 as i64, 0);
                    return;
                }
                _ => 0, // a pipe, socket, tty: nothing else can hold it
            }
        }
        // memfd_create(name, flags): an anonymous file (the host's MemFS).
        // MFD_CLOEXEC, MFD_ALLOW_SEALING, MFD_NOEXEC_SEAL, MFD_EXEC; no huge pages.
        SYS_MEMFD_CREATE => {
            if a1 & !(1 | 2 | 8 | 0x10) != 0 {
                EINVAL
            } else {
                sys_fs_request(vm, SYS_MEMFD_CREATE as i32, -1, a0, a1 as i64, 0);
                return;
            }
        }
        // statfs(path, buf) / fstatfs(fd, buf): the host knows the mounts.
        SYS_STATFS => {
            if a0 == 0 {
                EFAULT
            } else {
                sys_fs_request(vm, SYS_STATFS as i32, -100, a0, a1 as i64, 0);
                return;
            }
        }
        SYS_FSTATFS => {
            let fd = a0 as i64;
            if fd < 0 || fd >= MAX_FDS as i64 || vm.fd_table[fd as usize].fd_type == FD_TYPE_NONE {
                EBADF
            } else {
                sys_fs_request(vm, SYS_FSTATFS as i32, a0 as i32, 0, a1 as i64, 0);
                return;
            }
        }
        // chown: ownership isn't stored (the guest runs as root and every file is
        // root's), so it succeeds as it would for root, for a file that exists.
        // fchownat(dirfd, path, owner, group, flags): the host resolves the path.
        SYS_FCHOWNAT => {
            sys_fs_request(vm, SYS_FCHOWNAT as i32, a0 as i32, a1, a4 as i64, 0);
            return;
        }
        SYS_FCHOWN => {
            let fd = a0 as i64;
            if fd < 0 || fd >= MAX_FDS as i64 || vm.fd_table[fd as usize].fd_type == FD_TYPE_NONE { EBADF } else { 0 }
        }
        // linkat(olddirfd, oldpath, newdirfd, newpath, flags): AT_SYMLINK_FOLLOW
        // (0x400) and AT_EMPTY_PATH (0x1000) are the only valid flags.
        SYS_LINKAT => {
            if a4 & !0x1400 != 0 {
                EINVAL
            } else {
                sys_fs_request_2paths(vm, SYS_LINKAT as i32, a0 as i32, a1, a2 as i32, a3, a4 as i64);
                return;
            }
        }
        // symlinkat(target, newdirfd, linkpath): the link path is resolved
        // against newdirfd (FS_PATH, fd); the target is stored verbatim (FS_PATH2).
        SYS_SYMLINKAT => {
            if a0 == 0 || a2 == 0 {
                EFAULT
            } else {
                sys_fs_request_2paths(vm, SYS_SYMLINKAT as i32, a1 as i32, a2, -100, a0, 0);
                return;
            }
        }
        SYS_RENAMEAT2 => {
            // Copy first path, then second path into path2
            sys_fs_request_2paths(vm, SYS_RENAMEAT2 as i32, a0 as i32, a1, a2 as i32, a3, a4 as i64);
            return;
        }
        SYS_STATX => {
            sys_fs_request(vm, SYS_STATX as i32, a0 as i32, a1, a2 as i64, a4 as i64);
            return;
        }

        SYS_GETCWD => sys_getcwd(vm, a0, a1 as u32),
        SYS_CHDIR => {
            // The host validates the target (ENOENT/ENOTDIR), canonicalizes it
            // against the current cwd, and stores it into vm.cwd.
            sys_fs_request(vm, SYS_CHDIR as i32, -100, a0, 0, 0);
            return;
        }

        // Known clock ids: 0-9 and CLOCK_TAI (11); 10 and negatives are invalid here.
        SYS_CLOCK_GETTIME => sys_clock_gettime(vm, a0 as i32, a1),
        SYS_TIMER_CREATE => sys_timer_create(vm, a0 as i32, a1, a2),
        SYS_TIMER_SETTIME => sys_timer_settime(vm, a0, a1, a2, a3),
        SYS_TIMER_GETTIME => match ptimer_of(a0) {
            None => EINVAL,
            Some(_) if !mem::user_writable(a1, 32) => EFAULT,
            Some(i) => {
                write_ptimer(vm, i, a1);
                0
            }
        },
        SYS_TIMER_GETOVERRUN => match ptimer_of(a0) {
            None => EINVAL,
            Some(i) => PTIMERS[i].overrun as i64,
        },
        SYS_TIMER_DELETE => match ptimer_of(a0) {
            None => EINVAL,
            Some(i) => {
                // Its signal, if still pending, goes with it (as on Linux).
                let s = PTIMERS[i].signo as usize;
                if s >= 1 && s <= NSIG && SIG_INFO[s].code == SI_TIMER && SIG_INFO[s].pid == i as i32 {
                    vm.sig_pending &= !(1u64 << (s - 1));
                    SIG_INFO[s] = NO_INFO;
                }
                PTIMERS[i] = PT0;
                0
            }
        },
        SYS_NANOSLEEP => sys_nanosleep(vm, a0, a1),
        SYS_CLOCK_NANOSLEEP => sys_clock_nanosleep(vm, a0 as i32, a1, a2, a3),

        SYS_UNAME => sys_uname(vm, a0),
        SYS_GETPID => if vm.pid > 0 { vm.pid as i64 } else { 1 },
        SYS_GETPPID => vm.ppid as i64,
        SYS_GETUID | SYS_GETEUID | SYS_GETGID | SYS_GETEGID => 0,
        SYS_GETTID => {
            let slot = vm._tid_extra as usize;
            vm.thread_tids[slot] as i64
        }
        SYS_SCHED_GETAFFINITY => sys_sched_getaffinity(vm, a1 as u32, a2),
        SYS_SCHED_YIELD => 0,

        // GRND_NONBLOCK | GRND_RANDOM | GRND_INSECURE; anything else is EINVAL.
        SYS_GETRANDOM => if a2 & !7 != 0 { EINVAL } else { sys_getrandom(vm, a0, a1 as u32) },

        SYS_RT_SIGACTION => sys_rt_sigaction(vm, a0 as u32, a1, a2, a3),
        SYS_RT_SIGPROCMASK => sys_rt_sigprocmask(vm, a0 as i32, a1, a2, a3),
        SYS_RT_SIGSUSPEND => sys_rt_sigsuspend(vm, a0, a1),
        SYS_RT_SIGTIMEDWAIT => sys_rt_sigtimedwait(vm, a0, a1, a2, a3),
        SYS_SETITIMER => sys_setitimer(vm, a0 as i32, a1, a2),
        SYS_GETITIMER => sys_getitimer(vm, a0 as i32, a1),
        SYS_RT_SIGRETURN => sys_rt_sigreturn(vm),
        SYS_SIGALTSTACK => sys_sigaltstack(vm, a0, a1),
        // rt_sigpending(set, sigsetsize): signals raised but not yet delivered.
        SYS_RT_SIGPENDING => {
            if a1 != 8 {
                EINVAL
            } else if !mem::user_writable(a0, 8) {
                EFAULT
            } else {
                mem::write_u64(vm.ram_base, a0, vm.sig_pending);
                0
            }
        }
        SYS_KILL => {
            // kill(pid, sig): this process is handled here; any other pid, and
            // the group forms (0 = my group, -pgid, -1 = everyone), go to the
            // host, which knows every process, the process groups, the suspended
            // fork parents and the zombies.
            let pid = a0 as i32;
            let me = if vm.pid > 0 { vm.pid } else { 1 };
            if a1 > NSIG as u64 {
                EINVAL
            } else if pid == i32::MIN {
                ESRCH
            } else if pid == me {
                if a1 != 0 {
                    raise_signal_info(vm, a1 as u32, SigInfo { code: SI_USER, pid: me, status: 0, addr: 0 });
                }
                0
            } else {
                vm.fs_request.syscall_nr = SYS_KILL as i32;
                vm.fs_request.fd = -1;
                vm.fs_request.arg1 = pid as i64;
                vm.fs_request.arg2 = a1 as i64;
                vm.status = STATUS_FS_PENDING;
                return;
            }
        }
        // tkill(tid, sig) / tgkill(tgid, tid, sig): a thread of this process.
        SYS_TKILL | SYS_TGKILL => {
            let (tgid, tid, sig) = if nr == SYS_TGKILL { (a0 as i32, a1 as i32, a2) } else { (0, a0 as i32, a1) };
            let me = if vm.pid > 0 { vm.pid } else { 1 };
            if sig > NSIG as u64 || tid <= 0 || (nr == SYS_TGKILL && tgid <= 0) {
                EINVAL
            } else if (nr == SYS_TGKILL && tgid != me) || !vm.thread_tids.iter().any(|&t| t == tid) {
                ESRCH
            } else {
                if sig != 0 {
                    raise_signal_info(vm, sig as u32, SigInfo { code: SI_TKILL, pid: me, status: 0, addr: 0 });
                }
                0
            }
        }

        SYS_SET_TID_ADDRESS => {
            let slot = vm._tid_extra as usize;
            vm.thread_ctids[slot] = a0;
            vm.thread_tids[slot] as i64
        }
        SYS_SET_ROBUST_LIST => 0, // stub
        SYS_FUTEX => sys_futex(vm, a0, a1 as i32, a2 as u32, a3, a4, a5 as u32),
        SYS_CLONE => sys_clone(vm, a0, a1, a2, a3, a4),
        SYS_EXECVE => {
            sys_execve(vm, a0, a1, a2);
            return;
        }
        // wait4(pid, status, options, rusage): WNOHANG, WUNTRACED, WCONTINUED and
        // the __W* flags; the host keeps the children.
        SYS_WAIT4 if a2 & !(1 | 2 | 8 | 0xE000_0000) != 0 => EINVAL,
        SYS_WAIT4 => {
            sys_wait4(vm, a0, a1, a2, a3);
            return;
        }
        // waitid(idtype, id, infop, options, rusage): P_ALL / P_PID / P_PGID
        // (P_PIDFD: there are no pidfds); options need WEXITED, WSTOPPED or WCONTINUED.
        SYS_WAITID if a0 == 3 => EBADF,
        SYS_WAITID if a0 > 3 || a3 & !(1 | 2 | 4 | 8 | 0x0100_0000 | 0xE000_0000) != 0 || a3 & (2 | 4 | 8) == 0 => EINVAL,
        SYS_WAITID => {
            vm.fs_request.syscall_nr = SYS_WAITID as i32;
            vm.fs_request.fd = a0 as i32;
            vm.fs_request.arg1 = a1 as i64;
            vm.fs_request.arg2 = a2 as i64;
            vm.fs_request.arg3 = a3 as i64;
            vm.fs_request.buf_ptr = a4 as u32;
            vm.status = STATUS_FS_PENDING;
            return;
        }
        // getrusage(who, usage): this process's CPU time as ru_utime; the rest
        // (and children's usage) isn't tracked, so it reads zero.
        SYS_GETRUSAGE => {
            let who = a0 as i64;
            if who != 0 && who != -1 && who != 1 {
                EINVAL
            } else if !mem::user_writable(a1, 144) {
                EFAULT
            } else {
                mem::zero_mem(vm.ram_base, a1, 144);
                if who != -1 {
                    let us = (CPU_MS * 1000.0) as u64;
                    mem::write_u64(vm.ram_base, a1, us / 1_000_000); // ru_utime.tv_sec
                    mem::write_u64(vm.ram_base, a1 + 8, us % 1_000_000); // ru_utime.tv_usec
                }
                0
            }
        }

        SYS_DUP => sys_dup(vm, a0 as i32),
        SYS_DUP3 => sys_dup3(vm, a0 as i32, a1 as i32, a2 as i32),
        SYS_FCNTL => sys_fcntl(vm, a0 as i32, a1 as i32, a2),
        SYS_IOCTL => {
            let r = sys_ioctl(vm, a0 as i32, a1);
            if r == IOCTL_FORWARDED {
                return;
            }
            r
        }
        // Process groups and sessions: the host keeps them, since it knows every
        // process (instances, suspended fork parents) and the terminal.
        SYS_SETPGID | SYS_GETPGID | SYS_GETSID | SYS_SETSID => {
            sys_fs_request(vm, nr as i32, -1, 0, a0 as i64, a1 as i64);
            return;
        }
        SYS_PIPE2 => sys_pipe2(vm, a0, a1 as i32),
        SYS_PPOLL => sys_ppoll(vm, a0, a1 as u32, a2),
        SYS_PSELECT6 => sys_pselect6(vm, a0 as i64, a1, a2, a3, a4),

        SYS_EPOLL_CREATE1 => sys_epoll_create1(vm, a0 as i32),
        SYS_EPOLL_CTL => sys_epoll_ctl(vm, a0 as i32, a1 as i32, a2 as i32, a3),
        SYS_EPOLL_PWAIT => sys_epoll_pwait(vm, a0 as i32, a1, a2 as i32, a3 as i32),
        SYS_EVENTFD2 => sys_eventfd2(vm, a0 as u32, a1 as i32),

        SYS_PRLIMIT64 => sys_prlimit64(vm, a0 as i32, a1 as i32, a2, a3),
        SYS_SYSINFO => sys_sysinfo(vm, a0),
        SYS_SYSLOG => 0,      // stub
        SYS_UMASK => 0o022,   // stub: return old mask
        SYS_CAPGET => sys_capget(vm, a0, a1),
        // times(buf): this process's CPU time and the time since boot, in USER_HZ (100) ticks.
        SYS_TIMES => {
            if a0 != 0 && !mem::user_writable(a0, 32) {
                EFAULT
            } else {
                if a0 != 0 {
                    mem::zero_mem(vm.ram_base, a0, 32);
                    mem::write_u64(vm.ram_base, a0, (CPU_MS / 10.0) as u64); // tms_utime
                }
                (mono_ms() / 10.0) as i64
            }
        }
        SYS_CLOCK_GETRES => sys_clock_getres(vm, a0 as i32, a1),
        SYS_PRCTL => 0,        // stub: always succeed
        // timerfd clocks: REALTIME, MONOTONIC, BOOTTIME (+ the _ALARM variants).
        SYS_TIMERFD_CREATE => match a0 {
            0 | 1 | 7 | 8 | 9 => sys_timerfd_create(vm, a1 as i32),
            _ => EINVAL,
        },
        SYS_TIMERFD_SETTIME => sys_timerfd_settime(vm, a0 as i32, a1 as i32, a2, a3),
        SYS_RSEQ => ENOSYS,       // not supported

        // Socket syscalls
        SYS_SOCKET => sys_socket(vm, a0 as i32, a1 as i32, a2 as i32),
        SYS_BIND => sys_bind(vm, a0 as i32, a1, a2 as u32),
        SYS_LISTEN => sys_listen(vm, a0 as i32, a1 as i32),
        SYS_ACCEPT | SYS_ACCEPT4 => sys_accept4(vm, a0 as i32, a1, a2, a3 as i32),
        SYS_CONNECT => sys_connect(vm, a0 as i32, a1, a2 as u32),
        SYS_GETSOCKNAME => sys_getsockname(vm, a0 as i32, a1, a2),
        SYS_GETPEERNAME => sys_getpeername(vm, a0 as i32, a1, a2),
        SYS_SETSOCKOPT => 0, // stub: always succeed
        SYS_GETSOCKOPT => sys_getsockopt(vm, a0 as i32, a1 as i32, a2 as i32, a3, a4),
        SYS_SHUTDOWN => sys_shutdown(vm, a0 as i32, a1 as i32),
        SYS_SENDTO => sys_sendto(vm, a0 as i32, a1, a2 as u32, a3 as i32),
        SYS_SENDMSG => sys_msg(vm, a0 as i32, a1, true),
        SYS_RECVMSG => sys_msg(vm, a0 as i32, a1, false),
        // sendfile(out_fd, in_fd, offset*, count): a file to a file, pipe or the
        // console (the host's). A socket isn't supported: EINVAL, which callers
        // (busybox, libuv) answer by falling back to read / write.
        SYS_SENDFILE => {
            let (to, ti) = (fd_type_of(vm, a0 as i32), fd_type_of(vm, a1 as i32));
            // Linux reads the offset before it looks at the fds.
            if a2 != 0 && !mem::user_rw(a2, 8) {
                EFAULT
            } else if to == FD_TYPE_NONE || ti == FD_TYPE_NONE {
                EBADF
            } else if ti != FD_TYPE_FILE || !matches!(to, FD_TYPE_FILE | FD_TYPE_PIPE | FD_TYPE_STDOUT | FD_TYPE_STDERR) {
                EINVAL
            } else {
                sys_fs_request(vm, SYS_SENDFILE as i32, a0 as i32, 0, a1 as i64, a2 as i64);
                vm.fs_request.arg3 = a3.min(0x7fff_f000) as i64;
                return;
            }
        }
        // copy_file_range(fd_in, off_in*, fd_out, off_out*, len, flags): file to file.
        SYS_COPY_FILE_RANGE => {
            let (ti, to) = (fd_type_of(vm, a0 as i32), fd_type_of(vm, a2 as i32));
            if a5 != 0 {
                EINVAL
            } else if ti == FD_TYPE_NONE || to == FD_TYPE_NONE {
                EBADF
            } else if ti == FD_TYPE_DIR || to == FD_TYPE_DIR {
                -21 // EISDIR
            } else if ti != FD_TYPE_FILE || to != FD_TYPE_FILE {
                EINVAL
            } else if (a1 != 0 && !mem::user_rw(a1, 8)) || (a3 != 0 && !mem::user_rw(a3, 8)) {
                EFAULT
            } else {
                sys_fs_request(vm, SYS_COPY_FILE_RANGE as i32, a0 as i32, 0, a1 as i64, a2 as i64);
                vm.fs_request.arg3 = a3 as i64;
                vm.fs_request.buf_ptr = a4.min(0x7fff_f000) as u32;
                return;
            }
        }
        SYS_RECVFROM => sys_recvfrom(vm, a0 as i32, a1, a2 as u32, a3 as i32),
        SYS_SOCKETPAIR => sys_socketpair(vm, a0 as i32, a1 as i32, a2 as i32, a3),

        // Durability syscalls: the memfs lives in RAM, so there is nothing to
        // flush to stable storage — succeed. Without this, fsync/fdatasync fall
        // through to ENOSYS and SQLite's unix VFS reports SQLITE_IOERR_FSYNC
        // ("disk I/O error") on every commit, blocking all file-backed node:sqlite.
        // MemFS is always consistent: the flushes only validate their fd.
        SYS_SYNC => 0,
        SYS_FSYNC | SYS_FDATASYNC | SYS_SYNCFS => {
            if fd_type_of(vm, a0 as i32) == FD_TYPE_NONE { EBADF } else { 0 }
        }

        // RISC-V icache flush after JIT codegen — the interpreter re-reads guest
        // memory every step, so there is no separate icache to flush. Succeed.
        SYS_RISCV_FLUSH_ICACHE => 0,
        // io_uring probe at startup (node, V8). Intentionally unavailable so the
        // caller falls back to the thread-pool / epoll path. Acknowledged, ENOSYS.
        SYS_IO_URING_SETUP => ENOSYS,

        _ => {
            // Unknown syscall - return ENOSYS
            ENOSYS
        }
    };

    // A parked call (FS_PENDING) gets its result from the host / io_retry;
    // keep a0 (its first argument) intact so an SA_RESTART restart re-issues
    // the same call.
    if vm.status != STATUS_FS_PENDING {
        vm.x[10] = result as u64;
    }
    check_timers(vm);
}

// --- Direct syscall implementations ---

// Per-region high-water marks for the brk and mmap bump allocators.
//
// WASM linear memory is zero-initialized by the engine, and these bump
// allocators never reuse address space within a run (munmap is a no-op), so
// any region at/above its allocator's high-water mark is virgin memory that is
// already zero — re-`memset`ing it is pure waste. Only space below the mark
// (reused after a _resetVM that rewinds the allocators) can hold stale bytes
// and must be zeroed. The marks persist across resets (the memory image does
// too), so reused space is correctly re-zeroed.
//
// NOTE: module-global like the block-cache stats — assumes one VM executes at
// a time (the cooperative model). Promote to Vm fields for multi-VM isolation.
static mut BRK_HWM: u64 = 0;
static mut MMAP_HWM: u64 = 0;

/// The brk heap may span this much above brk_start; the mmap region begins
/// right after it (elf.rs / exports.rs place mmap_next_addr there). Beyond
/// it brk fails, and allocators fall back to mmap (musl and glibc both do).
pub const BRK_SPAN: u64 = 64 * 1024 * 1024;
/// Address space kept free below the stack top for the stack to grow into
/// (matches the RLIMIT_STACK we report); mmap never hands it out.
const STACK_RESERVE: u64 = 8 * 1024 * 1024;

/// Highest end address a non-fixed mapping may reach.
#[inline(always)]
unsafe fn mmap_limit(vm: &Vm) -> u64 {
    vm.stack_limit.saturating_sub(STACK_RESERVE).min(vm.ram_size as u64)
}

/// Fresh anonymous memory must read as zero: zero the part of [start, end)
/// below the mmap high-water mark (above it is engine-zero), then raise it.
unsafe fn zero_mmap_growth(vm: &Vm, start: u64, end: u64) {
    let zero_end = core::cmp::min(end, MMAP_HWM);
    if zero_end > start {
        mem::zero_mem(vm.ram_base, start, (zero_end - start) as usize);
    }
    if end > MMAP_HWM {
        MMAP_HWM = end;
    }
}

unsafe fn sys_brk(vm: &mut Vm, addr: u64) -> i64 {
    // brk_start == u64::MAX means uninitialized
    if vm.brk_start == u64::MAX {
        return 0;
    }
    if addr == 0 {
        return vm.brk_current as i64;
    }
    if addr < vm.brk_start {
        return vm.brk_current as i64;
    }
    // Align up to page
    let new_brk = (addr + PAGE_SIZE - 1) & PAGE_MASK;
    let old_brk = vm.brk_current;
    // The heap ends where the mmap region (or the stack reserve) begins: a
    // request past it fails the Linux way — brk returns the unchanged break.
    if new_brk > vm.brk_start.saturating_add(BRK_SPAN) || new_brk > mmap_limit(vm) {
        return old_brk as i64;
    }

    // A shrinking break unmaps the pages it gives back; growth maps them.
    if new_brk < old_brk {
        mem::prot_set(new_brk, old_brk - new_brk, mem::UNMAPPED);
    } else if new_brk > old_brk {
        mem::prot_set(old_brk, new_brk - old_brk, 0);
    }

    // Zero new memory if expanding — but only the part below the brk
    // high-water mark; memory above it is virgin (engine-zero) already.
    if new_brk > old_brk {
        if old_brk < BRK_HWM {
            let zero_end = core::cmp::min(new_brk, BRK_HWM);
            mem::zero_mem(vm.ram_base, old_brk, (zero_end - old_brk) as usize);
        }
        if new_brk > BRK_HWM {
            BRK_HWM = new_brk;
        }
    }

    vm.brk_current = new_brk;
    new_brk as i64
}

unsafe fn sys_mmap(
    vm: &mut Vm,
    addr: u64,
    length: u64,
    prot: u64,
    flags: u64,
    fd: i32,
    offset: u64,
) -> i64 {
    if length == 0 || offset & (PAGE_SIZE - 1) != 0 {
        return EINVAL;
    }
    let len = (length + PAGE_SIZE - 1) & PAGE_MASK;

    // MAP_ANONYMOUS (0x20)
    let is_anon = flags & 0x20 != 0;
    // MAP_FIXED (0x10)
    let is_fixed = flags & 0x10 != 0;

    // File-backed mapping: only regular files can be mapped. Validate before
    // reserving address space so a failure can't leak a region.
    if !is_anon {
        if fd < 0 || fd >= MAX_FDS as i32 {
            return EBADF;
        }
        let fe = vm.fd_table[fd as usize];
        if fe.fd_type != FD_TYPE_FILE || fe.host_fd < 0 {
            return if fe.fd_type == FD_TYPE_NONE { EBADF } else { ENODEV };
        }
        // A mapping reads the file; a shared writable one writes it too.
        let acc = fe.flags & 3;
        if acc == 1 || (flags & 1 != 0 && prot & 2 != 0 && acc != 2) {
            return EACCES;
        }
    }
    // Exactly one of MAP_SHARED (1) / MAP_PRIVATE (2) / MAP_SHARED_VALIDATE (3).
    if flags & 3 == 0 {
        return EINVAL;
    }
    let shared = !is_anon && flags & 1 != 0;

    let ram_limit = vm.ram_size as u64;
    // Non-fixed mappings stay below the stack reserve.
    let bump_limit = mmap_limit(vm);

    // True when this address came from the munmap free list (below the frontier,
    // holding stale bytes) → must be fully zeroed.
    let mut reused = false;
    let guest_addr = if is_fixed && addr != 0 {
        // MAP_FIXED: must use the exact address
        addr
    } else {
        // Anonymous requests first try to reuse a previously-freed region so a
        // long-running guest stays bounded to its working set; otherwise bump.
        if is_anon {
            if let Some(a) = take_free_region(len) {
                reused = true;
                a
            } else {
                let next = vm.mmap_next_addr;
                let end = next + len;
                if end > bump_limit {
                    host::debug_log(0x1E000000 | ((next >> 10) as i32 & 0xFFFFFF));
                    host::debug_log(0x1F000000 | ((len >> 10) as i32 & 0xFFFFFF));
                    return ENOMEM;
                }
                vm.mmap_next_addr = end;
                next
            }
        } else {
            // Bump allocator — check bounds BEFORE advancing pointer
            let next = vm.mmap_next_addr;
            let end = next + len;
            if end > bump_limit {
                // Log: next_addr in KB (fits in 24 bits up to 16GB)
                host::debug_log(0x1E000000 | ((next >> 10) as i32 & 0xFFFFFF));
                // Log: len in KB
                host::debug_log(0x1F000000 | ((len >> 10) as i32 & 0xFFFFFF));
                return ENOMEM;
            }
            vm.mmap_next_addr = end;
            next
        }
    };

    // Check bounds for MAP_FIXED
    let end = match guest_addr.checked_add(len) {
        Some(e) => e,
        None => return ENOMEM,
    };
    if end > ram_limit {
        return ENOMEM;
    }

    if is_fixed && guest_addr < 4096 {
        vm.page0_unmapped = 0; // MAP_FIXED over page 0 maps it
    }
    if is_fixed && addr != 0 {
        // A fixed mapping now owns [addr, end): it must never be handed out
        // again by the free list, and if it overlaps the bump frontier the
        // frontier moves past it so the next bump allocation can't alias it.
        free_list_remove(guest_addr, len);
        FIXED_SPAN[0] = FIXED_SPAN[0].min(guest_addr);
        FIXED_SPAN[1] = FIXED_SPAN[1].max(end);
        if guest_addr < vm.mmap_next_addr && end > vm.mmap_next_addr {
            vm.mmap_next_addr = end;
        }
    }

    // Zero the region (anonymous memory must read as zero; a file mapping's
    // tail past EOF must too). Mappings taken from the bump frontier at/above
    // the high-water mark are virgin (engine-zero) memory — skip the redundant
    // memset. MAP_FIXED and free-list reuse can land on dirty memory, so zero
    // those unconditionally.
    if reused {
        mem::zero_mem(vm.ram_base, guest_addr, len as usize);
    } else {
        let end_addr = guest_addr + len;
        let from_bump = !(is_fixed && addr != 0);
        if !(from_bump && guest_addr >= MMAP_HWM) {
            // MAP_FIXED, or a bump region rewound below the high-water mark
            // (post-reset reuse) — may hold stale bytes, so zero the dirty part.
            let zero_end = if from_bump { core::cmp::min(end_addr, MMAP_HWM) } else { end_addr };
            if zero_end > guest_addr {
                mem::zero_mem(vm.ram_base, guest_addr, (zero_end - guest_addr) as usize);
            }
        }
        // else: virgin bump frontier — already engine-zero, skip the memset.
        if from_bump && end_addr > MMAP_HWM {
            MMAP_HWM = end_addr;
        }
    }

    if is_anon {
        file_map_remove(guest_addr, guest_addr + len);
    } else {
        file_map_add(guest_addr, guest_addr + len);
    }
    // A new mapping replaces any shared file mapping in its range. (Its stores
    // not yet written back are dropped: Linux's page cache would keep them.)
    shared_map_remove(guest_addr, guest_addr + len);
    if shared {
        shared_map_add(guest_addr, guest_addr + len);
    }
    // The new mapping's permissions (PROT_NONE reservations included).
    mem::prot_set(guest_addr, len, mem::deny_of_prot(prot));
    if !is_anon {
        // Populate the mapping from the file: the host preads up to `length`
        // bytes at `offset` into [guest_addr, …) and returns guest_addr in a0
        // (or -errno). This is a private snapshot of the file contents —
        // MAP_SHARED stores are NOT written back to the file.
        vm.fs_request.syscall_nr = SYS_MMAP as i32;
        vm.fs_request.fd = fd;
        vm.fs_request.buf_ptr = guest_addr as u32;
        vm.fs_request.buf_len = length.min(len) as u32;
        vm.fs_request.arg1 = guest_addr as i64;
        vm.fs_request.arg2 = offset as i64;
        // Bit 62: a MAP_SHARED mapping, which the host records for write-back.
        vm.fs_request.arg3 = length as i64 | if shared { 1 << 62 } else { 0 };
        vm.status = STATUS_FS_PENDING;
    }

    guest_addr as i64
}

/// A table of disjoint guest ranges [start, end) with add / remove (trimming
/// or splitting overlapping entries) / overlap queries. A full table drops the
/// new range, which only costs what that table is for, never memory safety.
macro_rules! range_table {
    ($tab:ident, $count:ident, $cap:expr, $add:ident, $remove:ident, $overlaps:ident) => {
        static mut $tab: [(u64, u64); $cap] = [(0, 0); $cap];
        static mut $count: usize = 0;

        #[allow(dead_code)]
        unsafe fn $add(start: u64, end: u64) {
            $remove(start, end);
            if $count < $cap {
                $tab[$count] = (start, end);
                $count += 1;
            }
        }

        unsafe fn $remove(start: u64, end: u64) {
            let mut i = 0;
            while i < $count {
                let (s, e) = $tab[i];
                if e <= start || s >= end {
                    i += 1;
                    continue;
                }
                // Overlap: keep the parts outside [start, end).
                let left = (s, start.max(s));
                let right = (end.min(e), e);
                $tab[i] = $tab[$count - 1];
                $count -= 1;
                for (ls, le) in [left, right] {
                    if le > ls && $count < $cap {
                        $tab[$count] = (ls, le);
                        $count += 1;
                    }
                }
            }
        }

        unsafe fn $overlaps(start: u64, end: u64) -> bool {
            (0..$count).any(|i| $tab[i].0 < end && start < $tab[i].1)
        }
    };
}

// File-backed mappings, so MADV_DONTNEED can tell them from anonymous memory:
// Linux re-reads a private file page from the file, anonymous pages read zero.
range_table!(FILE_MAPS, FILE_MAP_COUNT, 256, file_map_add, file_map_remove, file_mapped);
// MAP_SHARED file mappings, whose stores the host writes back to the file
// (msync, munmap, exec, exit). Which ranges still are such a mapping is
// decided here (mmap / MAP_FIXED / munmap); the host reads this table.
range_table!(SHARED_MAPS, SHARED_MAP_COUNT, 64, shared_map_add, shared_map_remove, shared_mapped);

/// The shared-mapping table for the host: its address and entry count.
pub unsafe fn shared_maps() -> (u32, u32) {
    (core::ptr::addr_of!(SHARED_MAPS) as u32, SHARED_MAP_COUNT as u32)
}

/// The host wrote [start, end) back after a munmap: it's no longer shared.
pub unsafe fn shared_unmap(start: u64, end: u64) {
    shared_map_remove(start, end);
}

/// madvise: MADV_DONTNEED (and DONTNEED_LOCKED) zero anonymous pages, as on
/// Linux; other known advice is accepted, unknown advice is EINVAL.
unsafe fn sys_madvise(vm: &mut Vm, addr: u64, length: u64, advice: i32) -> i64 {
    if addr & (PAGE_SIZE - 1) != 0 {
        return EINVAL;
    }
    let len = match length.checked_add(PAGE_SIZE - 1) {
        Some(l) => l & PAGE_MASK,
        None => return EINVAL,
    };
    if !matches!(advice, 0..=4 | 8..=25 | 100 | 101) {
        return EINVAL;
    }
    if len == 0 {
        return 0;
    }
    let end = match addr.checked_add(len) {
        Some(e) if e <= vm.ram_size as u64 => e,
        _ => return -12, // ENOMEM: outside the address space
    };
    if advice == 4 || advice == 24 {
        let mut page = addr;
        while page < end {
            if !file_mapped(page, page + PAGE_SIZE) {
                mem::zero_mem(vm.ram_base, page, PAGE_SIZE as usize);
            }
            page += PAGE_SIZE;
        }
    }
    0
}

unsafe fn sys_munmap(vm: &mut Vm, addr: u64, length: u64) -> i64 {
    let r = munmap_ranges(vm, addr, length);
    let end = addr.saturating_add(length.saturating_add(PAGE_SIZE - 1) & PAGE_MASK);
    if r == 0 && shared_mapped(addr, end) {
        // A MAP_SHARED file mapping: the host writes its stores back (the bytes
        // are still there: unmapping doesn't clear them), then calls
        // vm_shared_unmap, and munmap returns 0.
        sys_fs_request(vm, SYS_MUNMAP as i32, -1, 0, addr as i64, (end - addr) as i64);
        return FORWARDED;
    }
    r
}

unsafe fn munmap_ranges(vm: &mut Vm, addr: u64, length: u64) -> i64 {
    if addr & (PAGE_SIZE - 1) != 0 || length == 0 {
        return EINVAL;
    }
    // Unmapped pages fault until something maps them again.
    mem::prot_set(addr, length.saturating_add(PAGE_SIZE - 1) & PAGE_MASK, mem::UNMAPPED);
    file_map_remove(addr, addr.saturating_add((length + PAGE_SIZE - 1) & PAGE_MASK));
    // Frontier reclaim: the mmap bump allocator normally never shrinks, so a
    // long-running guest (e.g. `opencode serve`, whose V8 GC churns tens of
    // thousands of mmap/munmap pairs) marches mmap_next_addr to the RAM limit
    // and OOMs. When a region reaches the frontier, pull the frontier back so
    // the space is reused — this reclaims LIFO-freed allocations (the common V8
    // page-pool pattern) with zero bookkeeping and no reuse hazard (only the
    // bump pointer moves; nothing stale is ever handed back live). Also absorb
    // any free-listed regions that are now adjacent to the frontier.
    if addr != 0 {
        let len = (length + PAGE_SIZE - 1) & PAGE_MASK;
        let end = addr.saturating_add(len);
        // Drop any overlap with ranges already on the free list first, so a
        // double munmap (or an overlapping one) can never list the same pages
        // twice and hand them out to two later mmaps.
        free_list_remove(addr, len);
        let front = vm.mmap_next_addr;
        if addr >= front {
            // Above the bump frontier (MAP_FIXED area / stack): not bump space,
            // never reused by the allocator.
            return 0;
        }
        if end >= front {
            vm.mmap_next_addr = addr;
            coalesce_free_frontier(vm);
            return 0;
        }
        // Below the frontier: record it for first-fit reuse (bounded list; a
        // full list just means that region stays un-reclaimed — degrades to the
        // old no-op, never corrupts).
        if MMAP_FREE_COUNT < MMAP_FREE_CAP {
            MMAP_FREE[MMAP_FREE_COUNT] = (addr, len);
            MMAP_FREE_COUNT += 1;
        }
    }
    0
}

// Bounded free list of non-frontier munmap'd regions, reused by later anonymous
// mmap (first-fit) so the guest address space stays bounded to the working set.
// Module-global (single guest, cooperative). Cleared on program load and
// saved/restored with the suspended parent's memory on serialized fork.
// Invariant: entries never overlap each other (sys_munmap / MAP_FIXED subtract
// a range before inserting or claiming it).
const MMAP_FREE_CAP: usize = 1024;
static mut MMAP_FREE: [(u64, u64); MMAP_FREE_CAP] = [(0, 0); MMAP_FREE_CAP];
static mut MMAP_FREE_COUNT: usize = 0;

/// Clear the mmap free list (call whenever the mmap frontier is reset — new ELF
/// load / snapshot restore — so freed ranges from a prior image aren't reused).
pub unsafe fn reset_mmap_free() {
    MMAP_FREE_COUNT = 0;
    FIXED_SPAN = [u64::MAX, 0];
}

/// The span [lo, hi) every MAP_FIXED mapping of this image has covered (empty:
/// lo > hi). A fixed mapping can sit anywhere — between the break and the mmap
/// region, above the bump frontier — where nothing else would make a fork
/// copy it. A serialized fork saves and restores it (the child's execve resets
/// it): fixed_span_ptr.
static mut FIXED_SPAN: [u64; 2] = [u64::MAX, 0];

/// Address of the MAP_FIXED span (two u64s).
pub fn fixed_span_ptr() -> u32 {
    core::ptr::addr_of!(FIXED_SPAN) as u32
}
/// vm_fork_ranges' result: [count, start0, end0, start1, end1, …].
static mut FORK_RANGES: [u64; 1 + 2 * 4] = [0; 1 + 2 * 4];

/// The guest ranges [start, end) a fork copies into the child, or a
/// serialized fork saves for the parent (the host scans them for non-zero
/// pages): everything the program can have stored to. The
/// image and the heap below the break; the mmap region up to its frontier;
/// the MAP_FIXED span; the live stack (from 64 KiB below sp, or the whole
/// stack reserve when sp is elsewhere: a thread's or a signal stack, while
/// the main stack's frames still matter). Not copied, as on Linux nothing
/// is there: the gap between the break and the mmap region (64 MiB, which a
/// fork used to scan page by page), memory a shrinking brk or a munmap at
/// the frontier gave back (it is zeroed when handed out again), the rest of
/// the stack reserve. Ranges may overlap. Returns the table's address.
pub unsafe fn fork_ranges(vm: &Vm) -> u32 {
    let ram = vm.ram_size as u64;
    let r = &mut *core::ptr::addr_of_mut!(FORK_RANGES);
    let mut n = 0usize;
    let mut push = |a: u64, b: u64| {
        let b = b.min(ram);
        if a < b && n < 4 {
            r[1 + 2 * n] = a;
            r[2 + 2 * n] = b;
            n += 1;
        }
    };
    if vm.brk_start == u64::MAX {
        // No program image laid out (nothing loaded yet): below both frontiers.
        push(0, vm.brk_current.max(vm.mmap_next_addr));
    } else {
        push(0, vm.brk_current.max(vm.brk_start));
        push(vm.brk_start.saturating_add(BRK_SPAN).min(vm.mmap_next_addr), vm.mmap_next_addr);
    }
    if FIXED_SPAN[0] < FIXED_SPAN[1] {
        push(FIXED_SPAN[0], FIXED_SPAN[1]);
    }
    let reserve = ram.saturating_sub(STACK_RESERVE);
    let sp = vm.x[2];
    push(if sp >= reserve && sp <= ram { sp.saturating_sub(65536) & PAGE_MASK } else { reserve }, ram);
    r[0] = n as u64;
    r.as_ptr() as u32
}

pub fn mmap_free_ptr() -> u32 {
    core::ptr::addr_of_mut!(MMAP_FREE) as u32
}

pub unsafe fn mmap_free_size() -> u32 {
    (MMAP_FREE_COUNT * core::mem::size_of::<(u64, u64)>()) as u32
}

pub unsafe fn mmap_free_set_size(size: u32) {
    let count = size as usize / core::mem::size_of::<(u64, u64)>();
    MMAP_FREE_COUNT = count.min(MMAP_FREE_CAP);
}

/// Subtract [addr, addr+len) from every free-list entry (splitting an entry
/// that strictly contains it). If the list is full when a split needs a second
/// slot, the right-hand remainder is dropped — it just stays un-reclaimed.
unsafe fn free_list_remove(addr: u64, len: u64) {
    let end = addr.saturating_add(len);
    let mut i = 0;
    while i < MMAP_FREE_COUNT {
        let (faddr, flen) = MMAP_FREE[i];
        let fend = faddr + flen;
        if fend <= addr || faddr >= end {
            i += 1;
            continue;
        }
        let left = if faddr < addr { Some((faddr, addr - faddr)) } else { None };
        let right = if fend > end { Some((end, fend - end)) } else { None };
        match (left, right) {
            (Some(l), Some(r)) => {
                MMAP_FREE[i] = l;
                if MMAP_FREE_COUNT < MMAP_FREE_CAP {
                    MMAP_FREE[MMAP_FREE_COUNT] = r;
                    MMAP_FREE_COUNT += 1;
                }
                i += 1;
            }
            (Some(l), None) => {
                MMAP_FREE[i] = l;
                i += 1;
            }
            (None, Some(r)) => {
                MMAP_FREE[i] = r;
                i += 1;
            }
            (None, None) => {
                // Fully covered: swap-remove and re-examine slot i.
                MMAP_FREE[i] = MMAP_FREE[MMAP_FREE_COUNT - 1];
                MMAP_FREE_COUNT -= 1;
            }
        }
    }
}

/// After the frontier moves back, absorb any free-listed region that now ends at
/// (or past) the frontier (repeatedly), turning scattered LIFO frees into one
/// contiguous reclaim.
unsafe fn coalesce_free_frontier(vm: &mut Vm) {
    let mut progress = true;
    while progress {
        progress = false;
        let mut i = 0;
        while i < MMAP_FREE_COUNT {
            let (faddr, flen) = MMAP_FREE[i];
            if faddr + flen >= vm.mmap_next_addr && faddr < vm.mmap_next_addr {
                vm.mmap_next_addr = faddr;
                MMAP_FREE[i] = MMAP_FREE[MMAP_FREE_COUNT - 1];
                MMAP_FREE_COUNT -= 1;
                progress = true;
            } else if faddr >= vm.mmap_next_addr {
                // Entirely at/above the frontier now — no longer free-list space.
                MMAP_FREE[i] = MMAP_FREE[MMAP_FREE_COUNT - 1];
                MMAP_FREE_COUNT -= 1;
            } else {
                i += 1;
            }
        }
    }
}

/// First-fit a freed region of at least `len` bytes; returns its address and
/// removes/splits it from the free list, or None. The caller must zero it
/// (MAP_ANONYMOUS memory must read as zero and a reused region isn't virgin).
unsafe fn take_free_region(len: u64) -> Option<u64> {
    let mut i = 0;
    while i < MMAP_FREE_COUNT {
        let (faddr, flen) = MMAP_FREE[i];
        if flen >= len {
            if flen == len {
                MMAP_FREE[i] = MMAP_FREE[MMAP_FREE_COUNT - 1];
                MMAP_FREE_COUNT -= 1;
            } else {
                MMAP_FREE[i] = (faddr + len, flen - len); // keep the remainder free
            }
            return Some(faddr);
        }
        i += 1;
    }
    None
}

/// mremap(old_addr, old_size, new_size, flags, [new_addr])
/// V8 uses this to grow heap segments. flags: MREMAP_MAYMOVE=1, MREMAP_FIXED=2
unsafe fn sys_mremap(vm: &mut Vm, old_addr: u64, old_size: u64, new_size: u64, flags: u64) -> i64 {
    const MREMAP_MAYMOVE: u64 = 1;
    // MREMAP_FIXED / MREMAP_DONTUNMAP aren't supported (EINVAL, as Linux
    // gives for flags it doesn't know).
    if old_addr & (PAGE_SIZE - 1) != 0 || new_size == 0 || flags & !MREMAP_MAYMOVE != 0 {
        return EINVAL;
    }
    let old_len = (old_size + PAGE_SIZE - 1) & PAGE_MASK;
    let new_len = (new_size + PAGE_SIZE - 1) & PAGE_MASK;
    let (old_end, new_end) = match (old_addr.checked_add(old_len), old_addr.checked_add(new_len)) {
        (Some(a), Some(b)) => (a, b),
        _ => return EINVAL,
    };

    // Shrink: the tail is unmapped (reusable), the mapping stays put.
    if new_len <= old_len {
        if new_len < old_len {
            sys_munmap(vm, new_end, old_len - new_len);
        }
        return old_addr as i64;
    }

    // Grow in place only at the bump frontier (nothing can sit after it). The
    // growth may cover memory freed earlier, so it is zeroed like mmap.
    // The mapping keeps its permissions (those of its first page) as it grows or moves.
    let deny = mem::page_deny(old_addr);
    if old_end == vm.mmap_next_addr && new_end <= mmap_limit(vm) {
        zero_mmap_growth(vm, old_end, new_end);
        vm.mmap_next_addr = new_end;
        mem::prot_set(old_end, new_end - old_end, deny);
        return old_addr as i64;
    }

    if flags & MREMAP_MAYMOVE == 0 {
        return ENOMEM;
    }
    // Move: a freed region big enough, else the frontier. Copy the contents,
    // zero the growth, and release the old range.
    let (new_addr, dirty) = match take_free_region(new_len) {
        Some(a) => (a, true),
        None => {
            let a = vm.mmap_next_addr;
            let e = match a.checked_add(new_len) {
                Some(e) if e <= mmap_limit(vm) => e,
                _ => return ENOMEM,
            };
            vm.mmap_next_addr = e;
            (a, false)
        }
    };
    mem::copy_within(vm.ram_base, old_addr, new_addr, old_len as usize);
    if dirty {
        mem::zero_mem(vm.ram_base, new_addr + old_len, (new_len - old_len) as usize);
    } else {
        zero_mmap_growth(vm, new_addr + old_len, new_addr + new_len);
    }
    sys_munmap(vm, old_addr, old_len);
    mem::prot_set(new_addr, new_len, deny);
    new_addr as i64
}

/// writev(fd, iov, iovcnt) - write from gather buffers
/// struct iovec { void *iov_base; size_t iov_len; }  (16 bytes each on RV64)
/// Linux UIO_MAXIOV: the most iovecs one vectored call may pass (EINVAL beyond).
const IOV_MAX: u32 = 1024;

#[inline(always)]
unsafe fn fd_type_of(vm: &Vm, fd: i32) -> i32 {
    if fd < 0 || fd >= MAX_FDS as i32 { FD_TYPE_NONE } else { vm.fd_table[fd as usize].fd_type }
}

/// Hand a whole iovec array to the host in ONE FS request (buf_ptr = the array,
/// arg1 = iovcnt, arg2 = offset, -1 = the description's cursor), so a vectored
/// transfer moves every buffer — not just the first, as it used to.
/// The device a FILE fd is open on, when its reads and writes are answered
/// here (FdEntry::dev: FD_DEV_*), or 0. `fd` is in range.
#[inline(always)]
unsafe fn file_dev(vm: &Vm, fd: i32) -> i32 {
    let e = &vm.fd_table[fd as usize];
    if e.fd_type == FD_TYPE_FILE { e.dev } else { 0 }
}

/// Whether a device fd's open mode allows reading (or writing): O_RDONLY
/// reads, O_WRONLY writes, O_RDWR both, access mode 3 neither (as on Linux).
#[inline(always)]
unsafe fn dev_mode_ok(vm: &Vm, fd: i32, write: bool) -> bool {
    let acc = vm.fd_table[fd as usize].flags & 3;
    if write { acc == 1 || acc == 2 } else { acc == 0 || acc == 2 }
}

/// A read from a device into [buf, buf+count), already checked writable:
/// /dev/null is at EOF; /dev/zero and /dev/(u)random fill the whole buffer.
unsafe fn dev_fill(vm: &Vm, dev: i32, buf: u64, count: u64) -> i64 {
    match dev {
        FD_DEV_NULL => 0,
        FD_DEV_ZERO => {
            mem::zero_mem(vm.ram_base, buf, count as usize);
            count as i64
        }
        _ => {
            host::host_random_fill(mem::ea(vm.ram_base, buf), count as u32);
            mem::note_store_range(buf, count);
            count as i64
        }
    }
}

unsafe fn fs_vectored(vm: &mut Vm, nr: u64, fd: i32, iov: u64, iovcnt: u32, offset: i64) -> i64 {
    if !mem::user_readable(iov, iovcnt as u64 * 16) {
        return EFAULT;
    }
    let mut i = 0u32;
    while i < iovcnt {
        if mem::read_u64(vm.ram_base, iov + (i as u64) * 16 + 8) > i64::MAX as u64 {
            return EINVAL;
        }
        i += 1;
    }
    let read = matches!(nr, SYS_READV | SYS_PREADV);
    let dev = file_dev(vm, fd);
    if dev != 0 && !dev_mode_ok(vm, fd, !read) {
        return EBADF;
    }
    // Linux moves the buffers in order and stops at the first it can't access:
    // the result is the bytes moved before it, or EFAULT when that's none.
    let deny = if read { mem::DENY_W } else { mem::DENY_R };
    let (mut n, mut before) = (0u32, 0u64);
    while n < iovcnt {
        let base = mem::read_u64(vm.ram_base, iov + (n as u64) * 16);
        let len = mem::read_u64(vm.ram_base, iov + (n as u64) * 16 + 8);
        if !mem::user_access(base, len, deny) {
            if before == 0 {
                return EFAULT;
            }
            break;
        }
        before = before.saturating_add(len);
        n += 1;
    }
    if dev != 0 {
        // A device: a write takes every byte; a read fills each buffer (none from /dev/null).
        if !read || dev == FD_DEV_NULL {
            return if read { 0 } else { before as i64 };
        }
        let mut i = 0u32;
        while i < n {
            let base = mem::read_u64(vm.ram_base, iov + (i as u64) * 16);
            let len = mem::read_u64(vm.ram_base, iov + (i as u64) * 16 + 8);
            dev_fill(vm, dev, base, len);
            i += 1;
        }
        return before as i64;
    }
    vm.fs_request.syscall_nr = nr as i32;
    vm.fs_request.fd = fd;
    vm.fs_request.buf_ptr = iov as u32;
    vm.fs_request.buf_len = n * 16;
    vm.fs_request.arg1 = n as i64;
    vm.fs_request.arg2 = offset;
    vm.status = STATUS_FS_PENDING;
    0 // the host fills the result
}

unsafe fn sys_writev(vm: &mut Vm, fd: i32, iov: u64, iovcnt: u32) -> i64 {
    if iovcnt > IOV_MAX {
        return EINVAL;
    }
    if !mem::user_readable(iov, iovcnt as u64 * 16) {
        return EFAULT;
    }
    let t = fd_type_of(vm, fd);
    if t == FD_TYPE_FILE || t == FD_TYPE_PIPE {
        return fs_vectored(vm, SYS_WRITEV, fd, iov, iovcnt, -1);
    }
    let mut total: i64 = 0;
    let mut i: u32 = 0;
    while i < iovcnt {
        let iov_base = mem::read_u64(vm.ram_base, iov + (i as u64) * 16);
        let iov_len = mem::read_u64(vm.ram_base, iov + (i as u64) * 16 + 8) as u32;
        if iov_len > 0 {
            let ret = sys_write(vm, fd, iov_base, iov_len);
            if ret < 0 {
                return if total > 0 { total } else { ret };
            }
            total += ret;
            // If write triggered FS_PENDING, we need to stop
            if vm.status == STATUS_FS_PENDING {
                return total;
            }
        }
        i += 1;
    }
    total
}

/// readv(fd, iov, iovcnt) - read into scatter buffers
/// struct iovec { void *iov_base; size_t iov_len; }  (16 bytes each on RV64)
unsafe fn sys_readv(vm: &mut Vm, fd: i32, iov: u64, iovcnt: u32) -> i64 {
    if iovcnt > IOV_MAX {
        return EINVAL;
    }
    if !mem::user_readable(iov, iovcnt as u64 * 16) {
        return EFAULT;
    }
    if fd_type_of(vm, fd) == FD_TYPE_FILE {
        return fs_vectored(vm, SYS_READV, fd, iov, iovcnt, -1);
    }
    let mut total: i64 = 0;
    let mut i: u32 = 0;
    while i < iovcnt {
        let iov_base = mem::read_u64(vm.ram_base, iov + (i as u64) * 16);
        let iov_len = mem::read_u64(vm.ram_base, iov + (i as u64) * 16 + 8) as u32;
        if iov_len > 0 {
            let ret = sys_read(vm, fd, iov_base, iov_len);
            if ret < 0 {
                return if total > 0 { total } else { ret };
            }
            total += ret;
            if vm.status == STATUS_FS_PENDING {
                return total;
            }
            // Short read: stop
            if ret < iov_len as i64 {
                break;
            }
        }
        i += 1;
    }
    total
}

/// pread64(fd, buf, count, offset) - read at explicit offset without updating FD cursor.
/// Used by Node.js v25's internalModuleReadJSON to read package.json files.
unsafe fn sys_pread64(vm: &mut Vm, fd: i32, buf: u64, count: u32, offset: u64) -> i64 {
    if fd < 0 || fd >= MAX_FDS as i32 {
        return EBADF;
    }
    let fd_type = vm.fd_table[fd as usize].fd_type;

    match fd_type {
        FD_TYPE_FILE => {
            let dev = file_dev(vm, fd);
            if dev != 0 {
                if (offset as i64) < 0 {
                    return EINVAL;
                }
                if !dev_mode_ok(vm, fd, false) {
                    return EBADF;
                }
            }
            if !mem::user_writable(buf, count as u64) {
                return EFAULT;
            }
            if dev != 0 {
                return dev_fill(vm, dev, buf, count as u64);
            }
            // Delegate to host via FS protocol with SYS_PREAD64 marker
            // arg1 = count, arg2 = explicit offset
            vm.fs_request.syscall_nr = SYS_PREAD64 as i32;
            vm.fs_request.fd = fd;
            vm.fs_request.buf_ptr = buf as u32;
            vm.fs_request.buf_len = count;
            vm.fs_request.arg1 = count as i64;
            vm.fs_request.arg2 = offset as i64;
            vm.status = STATUS_FS_PENDING;
            0
        }
        _ => EBADF,
    }
}

/// preadv(fd, iov, iovcnt, offset) - read into scatter buffers at explicit offset.
/// For file FDs, dispatches each iovec buffer as an FS read with the given offset.
/// Does NOT update the file position (unlike readv).
// Positional write — the mirror of sys_pread64. Writes at an explicit offset
// without moving the FD cursor (node uses this heavily when emitting files).
unsafe fn sys_pwrite64(vm: &mut Vm, fd: i32, buf: u64, count: u32, offset: u64) -> i64 {
    if fd < 0 || fd >= MAX_FDS as i32 {
        return EBADF;
    }
    let fd_type = vm.fd_table[fd as usize].fd_type;

    match fd_type {
        FD_TYPE_FILE => {
            let dev = file_dev(vm, fd);
            if dev != 0 {
                if (offset as i64) < 0 {
                    return EINVAL;
                }
                if !dev_mode_ok(vm, fd, true) {
                    return EBADF;
                }
            }
            if !mem::user_readable(buf, count as u64) {
                return EFAULT;
            }
            if dev != 0 {
                return count as i64; // a device discards what it is written
            }
            // Delegate to host via FS protocol with SYS_PWRITE64 marker.
            // arg1 = count, arg2 = explicit offset (the FD cursor is left alone).
            vm.fs_request.syscall_nr = SYS_PWRITE64 as i32;
            vm.fs_request.fd = fd;
            vm.fs_request.buf_ptr = buf as u32;
            vm.fs_request.buf_len = count;
            vm.fs_request.arg1 = count as i64;
            vm.fs_request.arg2 = offset as i64;
            vm.status = STATUS_FS_PENDING;
            0
        }
        _ => EBADF,
    }
}

// Positional vectored write — the mirror of sys_preadv (first non-empty iovec).
unsafe fn sys_pwritev(vm: &mut Vm, fd: i32, iov: u64, iovcnt: u32, offset: u64) -> i64 {
    if fd < 0 || fd >= MAX_FDS as i32 {
        return EBADF;
    }
    if iovcnt > IOV_MAX || (offset as i64) < 0 {
        return EINVAL;
    }
    match vm.fd_table[fd as usize].fd_type {
        FD_TYPE_FILE => fs_vectored(vm, SYS_PWRITEV, fd, iov, iovcnt, offset as i64),
        FD_TYPE_PIPE | FD_TYPE_SOCKET => ESPIPE,
        FD_TYPE_NONE => EBADF,
        _ => EINVAL,
    }
}

unsafe fn sys_preadv(vm: &mut Vm, fd: i32, iov: u64, iovcnt: u32, offset: u64) -> i64 {
    if fd < 0 || fd >= MAX_FDS as i32 {
        return EBADF;
    }
    if iovcnt > IOV_MAX || (offset as i64) < 0 {
        return EINVAL;
    }
    match vm.fd_table[fd as usize].fd_type {
        FD_TYPE_FILE => fs_vectored(vm, SYS_PREADV, fd, iov, iovcnt, offset as i64),
        FD_TYPE_PIPE | FD_TYPE_SOCKET => ESPIPE,
        FD_TYPE_NONE => EBADF,
        _ => EINVAL,
    }
}

/// Scratch buffer for OPOST output translation (NL -> CR NL). Reused per write;
/// safe because `console_write` forwards synchronously to the term parser and
/// execution is single-threaded (same contract as tty::ECHO_BUF).
const OPOST_BUF_CAP: usize = 1024;
static mut OPOST_BUF: [u8; OPOST_BUF_CAP] = [0; OPOST_BUF_CAP];

/// Write guest bytes to the console with terminal output post-processing. With a
/// tty in OPOST|ONLCR mode (the cooked default), each NL becomes CR-NL — exactly
/// what the kernel's n_tty write path does. Without it a program's bare '\n'
/// line-feeds with no carriage return, producing the classic "staircase" where
/// every line starts under the end of the previous one. Raw mode (OPOST cleared)
/// and non-tty consoles pass through untouched.
unsafe fn console_write_tty(vm: &Vm, fd: i32, buf: u64, count: u32) {
    let onlcr = vm.tty_enabled != 0 && (vm.c_oflag & OPOST) != 0 && (vm.c_oflag & ONLCR) != 0;
    if !onlcr {
        let ptr = (vm.ram_base + buf as u32) as i32;
        host::console_write(fd, ptr, count as i32);
        return;
    }
    let mut out: usize = 0;
    let mut i: u32 = 0;
    while i < count {
        // Each iteration appends at most 2 bytes (CR NL); flush first if needed.
        if out + 2 > OPOST_BUF_CAP {
            host::console_write(fd, OPOST_BUF.as_ptr() as i32, out as i32);
            out = 0;
        }
        let b = mem::read_u8(vm.ram_base, buf + i as u64);
        if b == b'\n' {
            OPOST_BUF[out] = b'\r';
            OPOST_BUF[out + 1] = b'\n';
            out += 2;
        } else {
            OPOST_BUF[out] = b;
            out += 1;
        }
        i += 1;
    }
    if out > 0 {
        host::console_write(fd, OPOST_BUF.as_ptr() as i32, out as i32);
    }
}

unsafe fn sys_write(vm: &mut Vm, fd: i32, buf: u64, count: u32) -> i64 {
    if fd < 0 || fd >= MAX_FDS as i32 {
        return EBADF;
    }
    let fd_type = vm.fd_table[fd as usize].fd_type;

    match fd_type {
        FD_TYPE_STDOUT | FD_TYPE_STDERR => {
            // The host reads [buf, buf+count) straight out of linear memory, so
            // it must lie inside guest RAM.
            if !mem::user_readable(buf, count as u64) {
                return EFAULT;
            }
            // Console output, with tty OPOST/ONLCR post-processing.
            console_write_tty(vm, fd, buf, count);
            count as i64
        }
        FD_TYPE_FILE | FD_TYPE_PIPE => {
            let dev = file_dev(vm, fd);
            if dev != 0 && !dev_mode_ok(vm, fd, true) {
                return EBADF;
            }
            if !mem::user_readable(buf, count as u64) {
                return EFAULT;
            }
            if dev != 0 {
                return count as i64; // a device discards what it is written
            }
            // Delegate to host via FS protocol
            vm.fs_request.syscall_nr = SYS_WRITE as i32;
            vm.fs_request.fd = fd;
            vm.fs_request.buf_ptr = buf as u32;
            vm.fs_request.buf_len = count;
            vm.fs_request.arg1 = count as i64;
            vm.status = STATUS_FS_PENDING;
            return 0; // will be filled by host
        }
        FD_TYPE_EVENTFD => {
            // eventfd write: add the 8-byte value to the per-fd counter
            if count < 8 {
                return EINVAL;
            }
            let val = mem::read_u64(vm.ram_base, buf) as u32;
            let efd_slot = vm.fd_table[fd as usize].host_fd as usize;
            if efd_slot < MAX_EVENTFDS {
                EVENTFD_COUNTERS[efd_slot] = EVENTFD_COUNTERS[efd_slot].wrapping_add(val);
            }
            // Wake epoll-waiting threads (libuv uses eventfd for event loop wakeup)
            wake_epoll_threads(vm);
            8
        }
        FD_TYPE_SOCKET => sock_write(vm, fd, buf, count),
        _ => EBADF,
    }
}

unsafe fn sys_read(vm: &mut Vm, fd: i32, buf: u64, count: u32) -> i64 {
    if fd < 0 || fd >= MAX_FDS as i32 {
        return EBADF;
    }
    let fd_type = vm.fd_table[fd as usize].fd_type;

    match fd_type {
        FD_TYPE_STDIN => {
            // stdin is owned by the in-VM tty ring (line discipline). Try to
            // satisfy the read now; if interactive and empty, park (FS_PENDING)
            // and let the host retry via vm_io_retry when input arrives.
            let r = crate::tty::try_read(vm, buf, count);
            if r == crate::tty::WAIT {
                vm.fs_request.syscall_nr = SYS_READ as i32;
                vm.fs_request.fd = fd;
                vm.fs_request.buf_ptr = buf as u32;
                vm.fs_request.buf_len = count;
                vm.fs_request.arg1 = count as i64;
                vm.status = STATUS_FS_PENDING;
                0
            } else {
                r
            }
        }
        FD_TYPE_FILE | FD_TYPE_PIPE => {
            let dev = file_dev(vm, fd);
            if dev != 0 && !dev_mode_ok(vm, fd, false) {
                return EBADF;
            }
            if !mem::user_writable(buf, count as u64) {
                return EFAULT;
            }
            if dev != 0 {
                return dev_fill(vm, dev, buf, count as u64);
            }
            // Delegate to host via FS protocol
            vm.fs_request.syscall_nr = SYS_READ as i32;
            vm.fs_request.fd = fd;
            vm.fs_request.buf_ptr = buf as u32;
            vm.fs_request.buf_len = count;
            vm.fs_request.arg1 = count as i64;
            vm.status = STATUS_FS_PENDING;
            0
        }
        FD_TYPE_EVENTFD => {
            // Read eventfd per-fd counter
            if count < 8 {
                return EINVAL;
            }
            let efd_slot = vm.fd_table[fd as usize].host_fd as usize;
            let val = if efd_slot < MAX_EVENTFDS { EVENTFD_COUNTERS[efd_slot] as u64 } else { 0 };
            mem::write_u64(vm.ram_base, buf, val);
            if efd_slot < MAX_EVENTFDS {
                EVENTFD_COUNTERS[efd_slot] = 0;
            }
            8
        }
        FD_TYPE_TIMERFD => {
            // Read timerfd — returns u64 number of expirations
            if count < 8 {
                return EINVAL;
            }
            let r = timerfd_try_read(vm, fd, buf);
            // Armed, not yet expired, blocking fd: park until it fires
            // (host retries via vm_io_retry; a signal interrupts with EINTR).
            if r == EAGAIN && vm.fd_table[fd as usize].flags & O_NONBLOCK == 0 && timerfd_armed(vm, fd) {
                vm.fs_request.syscall_nr = SYS_READ as i32;
                vm.fs_request.fd = fd;
                vm.fs_request.buf_ptr = buf as u32;
                vm.fs_request.buf_len = count;
                vm.status = STATUS_FS_PENDING;
                return 0;
            }
            r
        }
        FD_TYPE_SOCKET => sock_read(vm, fd, buf, count),
        _ => EBADF,
    }
}

/// True when another guest fd (≠ `fd`) in this table is `fd_type` with `host_fd`.
unsafe fn other_fd_ref(vm: &Vm, fd: usize, fd_type: i32, host_fd: i32) -> bool {
    let mut i = 0;
    while i < MAX_FDS {
        if i != fd && vm.fd_table[i].fd_type == fd_type && vm.fd_table[i].host_fd == host_fd {
            return true;
        }
        i += 1;
    }
    fork_held(None, fd_type, host_fd)
}

// ---- Suspended fork parents' fd tables ----
//
// Fork is serialized: the host snapshots the parent and runs the child to exit
// first. The parent's fd table then lives only in the host's snapshot, so the
// "is this the last reference?" scan for VM-local objects (socket / eventfd /
// timerfd slots, epoll interest) must also see it — otherwise a forked child
// closing an inherited fd frees the object under the parent. (BusyBox httpd's
// per-connection child closes the listening socket: the server then answered
// one connection and was gone.) The host pushes the parent's table here at
// fork (vm_fork_hold) and pops it when the child exits (vm_fork_exit).
const FORK_MAX_DEPTH: usize = 32;
// All-zero so the tables cost no wasm data; only rows < FORK_DEPTH are read.
const ZERO_FD: FdEntry = FdEntry { fd_type: FD_TYPE_NONE, host_fd: 0, dev: 0, _reserved: 0, flags: 0, fd_flags: 0 };
static mut FORK_FD_TABLES: [[FdEntry; MAX_FDS]; FORK_MAX_DEPTH] = [[ZERO_FD; MAX_FDS]; FORK_MAX_DEPTH];
static mut FORK_DEPTH: usize = 0;

/// True when a suspended fork parent references (fd_type, host_fd) — at guest
/// fd `at` only (epoll interest is keyed by fd number), or at any fd (`None`).
unsafe fn fork_held(at: Option<usize>, fd_type: i32, host_fd: i32) -> bool {
    let mut d = 0;
    while d < FORK_DEPTH {
        let t = &*core::ptr::addr_of!(FORK_FD_TABLES[d]);
        let (mut i, end) = match at {
            Some(fd) => (fd, fd + 1),
            None => (0, MAX_FDS),
        };
        while i < end && i < MAX_FDS {
            if t[i].fd_type == fd_type && t[i].host_fd == host_fd {
                return true;
            }
            i += 1;
        }
        d += 1;
    }
    false
}

/// Drop guest fd `fd`'s epoll interest unless a suspended fork parent holds
/// the same object at the same fd number (its registration must survive).
unsafe fn epoll_forget_unheld(vm: &Vm, fd: usize) {
    let e = vm.fd_table[fd];
    if !fork_held(Some(fd), e.fd_type, e.host_fd) {
        epoll_forget_fd(fd as i32, e.fd_type == FD_TYPE_EPOLL);
    }
}

/// Fork: record the parent's fd table (the host snapshots the rest). Returns
/// 0, or -1 when nesting exceeds FORK_MAX_DEPTH (then nothing is recorded and
/// the caller must not call fork_exit for this frame).
pub unsafe fn fork_hold(vm: &Vm) -> i32 {
    if FORK_DEPTH >= FORK_MAX_DEPTH {
        return -1;
    }
    FORK_FD_TABLES[FORK_DEPTH] = vm.fd_table;
    FORK_DEPTH += 1;
    0
}

/// A forked child exited: release its VM-local fds (those the parent — or an
/// outer suspended ancestor — still holds survive), then forget the parent's
/// recorded table. Call before the host restores the parent's Vm struct.
pub unsafe fn fork_exit(vm: &mut Vm) {
    let mut fd = 0;
    while fd < MAX_FDS {
        let t = vm.fd_table[fd].fd_type;
        if t != FD_TYPE_NONE && !host_owned(t) {
            drop_fd_local(vm, fd);
        }
        fd += 1;
    }
    if FORK_DEPTH > 0 {
        FORK_DEPTH -= 1;
    }
}

/// Release the Rust-side resource behind guest fd `fd` (socket slot, eventfd /
/// timerfd slot, epoll interest entries) when this fd is its last reference in
/// the table, then clear the entry. FILE/DIR/PIPE resources are host-owned
/// (shared open-file descriptions / pipe buffers) — the caller notifies the
/// host for those. Returns the entry that was there.
unsafe fn drop_fd_local(vm: &mut Vm, fd: usize) -> FdEntry {
    let e = vm.fd_table[fd];
    epoll_forget_unheld(vm, fd);
    let last = !other_fd_ref(vm, fd, e.fd_type, e.host_fd);
    match e.fd_type {
        FD_TYPE_SOCKET if last => {
            let slot = e.host_fd as usize;
            if slot < MAX_SOCKETS {
                let peer = SOCKETS[slot].peer_idx;
                free_socket_slot(slot);
                // The host's virtual client of an injected connection is freed
                // with the guest's side once the host is done with it too —
                // otherwise every request leaked a slot (32 slots → ~16 requests).
                if peer >= 0 && (peer as usize) < MAX_SOCKETS {
                    let p = peer as usize;
                    if SOCKETS[p]._pad[0] == HOST_CONN && SOCKETS[p].peer_idx == slot as i32
                        && SOCKETS[p].state == SOCK_SHUTDOWN
                    {
                        free_socket_slot(p);
                    }
                }
                // Peer will see EPOLLHUP — wake epoll threads
                wake_epoll_threads(vm);
            }
        }
        FD_TYPE_EVENTFD if last => {
            let slot = e.host_fd as usize;
            if slot < MAX_EVENTFDS {
                EVENTFD_COUNTERS[slot] = 0;
                EVENTFD_FREE |= 1 << slot;
            }
        }
        FD_TYPE_TIMERFD if last => {
            let slot = e.host_fd as usize;
            if slot < MAX_TIMERFDS {
                TIMERFD_EXPIRY_MS[slot] = 0.0;
                TIMERFD_INTERVAL_MS[slot] = 0.0;
                TIMERFD_FREE |= 1 << slot;
            }
        }
        _ => {}
    }
    vm.fd_table[fd] = FdEntry { fd_type: FD_TYPE_NONE, host_fd: -1, dev: 0, _reserved: 0, flags: 0, fd_flags: 0 };
    e
}

/// FILE/DIR/PIPE fds reference host-side shared state (an open-file description
/// in MemFS.openFiles, or a pipe buffer) that the host reference-counts across
/// every process's fd table.
#[inline(always)]
fn host_owned(fd_type: i32) -> bool {
    fd_type == FD_TYPE_FILE || fd_type == FD_TYPE_DIR || fd_type == FD_TYPE_PIPE
}

unsafe fn sys_close(vm: &mut Vm, fd: i32) -> i64 {
    if fd < 0 || fd >= MAX_FDS as i32 {
        return EBADF;
    }
    let fd_type = vm.fd_table[fd as usize].fd_type;
    if fd_type == FD_TYPE_NONE {
        return EBADF;
    }

    if host_owned(fd_type) {
        // The host clears the entry and releases the shared open-file
        // description / pipe buffer only when no other fd — in this process or
        // a suspended fork parent — still references it. (Deciding that here
        // would miss the parent's references: a forked child closing an
        // inherited fd must not close the parent's file.)
        epoll_forget_unheld(vm, fd as usize);
        sys_fs_request(vm, SYS_CLOSE as i32, fd, 0, 0, 0);
        return 0; // status set by fs_request
    }

    drop_fd_local(vm, fd as usize);
    0
}

/// PATH_MAX: capacity (including the NUL) of the host-visible path buffers.
pub const PATH_CAP: usize = 4096;
static mut FS_PATH: [u8; PATH_CAP] = [0; PATH_CAP];
static mut FS_PATH2: [u8; PATH_CAP] = [0; PATH_CAP];

/// Linear-memory address of the full first / second FS request path.
pub unsafe fn fs_path_ptr() -> u32 {
    core::ptr::addr_of!(FS_PATH) as u32
}
pub unsafe fn fs_path2_ptr() -> u32 {
    core::ptr::addr_of!(FS_PATH2) as u32
}

/// Copy the guest path at `addr` into FS_PATH (or FS_PATH2 when `second`). A
/// NULL pointer stages the empty path. Returns 0, or -ENAMETOOLONG / -EFAULT —
/// never a silently truncated path.
unsafe fn stage_path(vm: &mut Vm, addr: u64, second: bool) -> i64 {
    let full = if second {
        core::ptr::addr_of_mut!(FS_PATH2) as *mut u8
    } else {
        core::ptr::addr_of_mut!(FS_PATH) as *mut u8
    };
    if addr == 0 {
        *full = 0;
        return 0;
    }
    let n = mem::copy_cstr(vm.ram_base, addr, full, PATH_CAP);
    if n < 0 {
        *full = 0;
        return n;
    }
    0
}

/// Set up a FS request and switch to FS_PENDING status.
/// The JS host will process the request and resume. If the path can't be
/// staged (too long / bad pointer) the syscall fails immediately with that
/// errno in a0 and no request is issued.
unsafe fn sys_fs_request(
    vm: &mut Vm,
    syscall_nr: i32,
    fd: i32,
    path_addr: u64,
    arg1: i64,
    arg2: i64,
) {
    let r = stage_path(vm, path_addr, false);
    if r < 0 {
        vm.x[10] = r as u64;
        return;
    }
    vm.fs_request.syscall_nr = syscall_nr;
    vm.fs_request.fd = fd;
    vm.fs_request.arg1 = arg1;
    vm.fs_request.arg2 = arg2;
    vm.status = STATUS_FS_PENDING;
}

/// A two-path request (renameat2, linkat, symlinkat): fd = the first path's
/// dirfd, arg1 = the second's, arg2 = flags; paths in FS_PATH / FS_PATH2.
unsafe fn sys_fs_request_2paths(
    vm: &mut Vm,
    syscall_nr: i32,
    old_dirfd: i32,
    old_path_addr: u64,
    new_dirfd: i32,
    new_path_addr: u64,
    flags: i64,
) {
    let mut r = stage_path(vm, old_path_addr, false);
    if r == 0 {
        r = stage_path(vm, new_path_addr, true);
    }
    if r < 0 {
        vm.x[10] = r as u64;
        return;
    }
    vm.fs_request.syscall_nr = syscall_nr;
    vm.fs_request.fd = old_dirfd;
    vm.fs_request.arg1 = new_dirfd as i64;
    vm.fs_request.arg2 = flags;
    vm.status = STATUS_FS_PENDING;
}

unsafe fn sys_getcwd(vm: &mut Vm, buf: u64, size: u32) -> i64 {
    let mut len = 0;
    while len < CWD_SIZE - 1 && vm.cwd[len] != 0 {
        len += 1;
    }
    if len + 1 > size as usize {
        return -34; // ERANGE
    }
    if !mem::user_writable(buf, (len + 1) as u64) {
        return EFAULT;
    }
    mem::write_bytes(vm.ram_base, buf, &vm.cwd[..len + 1]);
    buf as i64
}

unsafe fn sys_clock_gettime(vm: &mut Vm, clk: i32, tp: u64) -> i64 {
    let ms = match clock_ms(clk) {
        Some(m) => m,
        None => return EINVAL,
    };
    if !mem::user_writable(tp, 16) {
        return EFAULT;
    }
    let ns = (ms.max(0.0) * 1e6) as u64;
    mem::write_u64(vm.ram_base, tp, ns / 1_000_000_000);
    mem::write_u64(vm.ram_base, tp + 8, ns % 1_000_000_000);
    0
}

unsafe fn sys_clock_getres(vm: &mut Vm, clk: i32, res: u64) -> i64 {
    if clock_ms(clk).is_none() {
        return EINVAL;
    }
    if res != 0 {
        if !mem::user_writable(res, 16) {
            return EFAULT;
        }
        // The host clock's microsecond, or a coarse clock's 4 ms tick.
        mem::write_u64(vm.ram_base, res, 0);
        mem::write_u64(vm.ram_base, res + 8, if clk == 5 || clk == 6 { 4_000_000 } else { 1_000 });
    }
    0
}

/// Deadline (host ms) and `rem` pointer of the parked nanosleep/clock_nanosleep.
static mut SLEEP_UNTIL_MS: f64 = 0.0;
/// A parked ppoll's deadline (host_now_ms; infinity for no timeout).
static mut PPOLL_UNTIL_MS: f64 = 0.0;
static mut SLEEP_REM: u64 = 0;

unsafe fn sys_nanosleep(vm: &mut Vm, req: u64, rem: u64) -> i64 {
    if !mem::user_readable(req, 16) {
        return EFAULT;
    }
    let secs = mem::read_u64(vm.ram_base, req) as i64;
    let nsecs = mem::read_u64(vm.ram_base, req + 8) as i64;
    if secs < 0 || !(0..1_000_000_000).contains(&nsecs) {
        return EINVAL;
    }
    let ms = secs as f64 * 1000.0 + nsecs as f64 / 1e6;
    sleep_park(vm, host::host_now_ms() + ms, rem, SYS_NANOSLEEP)
}

/// clock_nanosleep(clockid, flags, req, rem): REALTIME / MONOTONIC / BOOTTIME
/// (all on the host clock); TIMER_ABSTIME (1) takes an absolute deadline.
unsafe fn sys_clock_nanosleep(vm: &mut Vm, clk: i32, flags: u64, req: u64, rem: u64) -> i64 {
    // REALTIME, MONOTONIC, BOOTTIME, TAI; sleeping on a CPU-time clock isn't
    // supported (EOPNOTSUPP, as Linux answers for a thread's).
    if clk == 2 || clk == 3 {
        return -95;
    }
    if !matches!(clk, 0 | 1 | 7 | 11) {
        return EINVAL;
    }
    if !mem::user_readable(req, 16) {
        return EFAULT;
    }
    let secs = mem::read_u64(vm.ram_base, req) as i64;
    let nsecs = mem::read_u64(vm.ram_base, req + 8) as i64;
    if secs < 0 || !(0..1_000_000_000).contains(&nsecs) {
        return EINVAL;
    }
    let ms = secs as f64 * 1000.0 + nsecs as f64 / 1e6;
    let abs = flags & 1 != 0;
    // An absolute time is in the clock's own time: the monotonic clocks count from boot.
    let deadline = if !abs { host::host_now_ms() + ms } else if clk == 1 || clk == 7 { ms + BOOT_MS } else { ms };
    // rem is only written for relative sleeps.
    sleep_park(vm, deadline, if abs { 0 } else { rem }, SYS_CLOCK_NANOSLEEP)
}

/// Sleep until `deadline` (host ms). With other runnable guest threads the call
/// returns at once (parking the VM would stall them — the cooperative threads
/// of a node process); otherwise the VM parks and the host retries via
/// vm_io_retry until the deadline. A signal interrupts with EINTR (+ rem).
unsafe fn sleep_park(vm: &mut Vm, deadline: f64, rem: u64, nr: u64) -> i64 {
    if deadline <= host::host_now_ms() {
        return 0;
    }
    if find_runnable(vm, vm._tid_extra as usize, false) >= 0 {
        return 0;
    }
    if rem != 0 && !mem::user_writable(rem, 16) {
        return EFAULT;
    }
    SLEEP_UNTIL_MS = deadline;
    SLEEP_REM = rem;
    vm.fs_request.syscall_nr = nr as i32;
    vm.status = STATUS_FS_PENDING;
    0
}

/// uname: fills struct utsname (65-byte fields × 6)
unsafe fn sys_uname(vm: &mut Vm, buf: u64) -> i64 {
    // Zero the buffer (390 bytes = 6 * 65)
    mem::zero_mem(vm.ram_base, buf, 390);
    // sysname
    mem::write_bytes(vm.ram_base, buf, b"Linux\0");
    // nodename
    mem::write_bytes(vm.ram_base, buf + 65, b"nanovm\0");
    // release
    mem::write_bytes(vm.ram_base, buf + 130, b"6.1.0\0");
    // version
    mem::write_bytes(vm.ram_base, buf + 195, concat!("#1 NanoVM ", env!("CARGO_PKG_VERSION"), "\0").as_bytes());
    // machine
    mem::write_bytes(vm.ram_base, buf + 260, b"riscv64\0");
    // domainname
    mem::write_bytes(vm.ram_base, buf + 325, b"(none)\0");
    0
}

unsafe fn sys_getrandom(vm: &mut Vm, buf: u64, count: u32) -> i64 {
    // Linux caps one call at 32 MiB - 1 (a short read for larger requests).
    let count = if count > 33_554_431 { 33_554_431 } else { count };
    if count == 0 {
        return 0;
    }
    if !mem::user_writable(buf, count as u64) {
        return EFAULT;
    }
    host::host_random_fill(mem::ea(vm.ram_base, buf), count);
    mem::note_store_range(buf, count as u64);
    count as i64
}

unsafe fn sys_sigaltstack(vm: &mut Vm, ss: u64, old_ss: u64) -> i64 {
    // Linux reports the state relative to the current sp: SS_ONSTACK while
    // running on the stack, SS_DISABLE when there is none (+ SS_AUTODISARM).
    let sp = vm.x[2];
    let size = vm.sigaltstack_size;
    let on = size != 0 && vm.sigaltstack_flags & 2 == 0 && sp > vm.sigaltstack_sp && sp - vm.sigaltstack_sp <= size;
    if old_ss != 0 {
        let fl = (vm.sigaltstack_flags & (1 << 31)) | if on { 1 } else if size == 0 || vm.sigaltstack_flags & 2 != 0 { 2 } else { 0 };
        mem::write_u64(vm.ram_base, old_ss, vm.sigaltstack_sp);
        mem::write_u32(vm.ram_base, old_ss + 8, fl as u32);
        mem::write_u64(vm.ram_base, old_ss + 16, vm.sigaltstack_size);
    }
    if ss != 0 && on {
        return -1; // EPERM: can't change the stack while running on it
    }
    if ss != 0 {
        let sp = mem::read_u64(vm.ram_base, ss);
        let flags = mem::read_u32(vm.ram_base, ss + 8) as i32;
        let size = mem::read_u64(vm.ram_base, ss + 16);
        // SS_DISABLE (2) and SS_AUTODISARM (1 << 31) are the settable flags.
        if flags & !(2 | (1 << 31)) != 0 {
            return EINVAL;
        }
        // An enabled stack must hold at least MINSIGSTKSZ (2048 on riscv64).
        if flags & 2 == 0 && size < 2048 {
            return -12; // ENOMEM
        }
        vm.sigaltstack_sp = sp;
        vm.sigaltstack_flags = flags;
        vm.sigaltstack_size = size;
    }
    0
}

// ============================================================
// Cooperative threading (2-thread model)
//
// Thread context is saved in Vm.thread_area (16 slots).
// Layout per thread slot (544 bytes):
//   0..255   x[32]     (256 bytes)
//   256..263 pc        (8 bytes)
//   264..519 f[32]     (256 bytes)
//   520..523 fcsr      (4 bytes)
//   524..527 state     (4 bytes: 0=unused, 1=runnable, 2=futex_wait, 3=epoll_wait)
//   528..535 tls_base  (8 bytes)
//   536..543 futex_addr(8 bytes)  - address being waited on
// Total: 544 bytes per slot. Slot 0 at thread_area[0..544].
// ============================================================

const TCTX_SIZE: usize = 544;
const TCTX_X: usize = 0;
const TCTX_PC: usize = 256;
const TCTX_F: usize = 264;
const TCTX_FCSR: usize = 520;
const TCTX_STATE: usize = 524;
const TCTX_TLS: usize = 528;
const TCTX_FUTEX_ADDR: usize = 536;

const TSTATE_UNUSED: i32 = 0;
const TSTATE_RUNNABLE: i32 = 1;
const TSTATE_FUTEX_WAIT: i32 = 2;
const TSTATE_EPOLL_WAIT: i32 = 3;

const MAX_THREADS: usize = 16;

#[inline(always)]
unsafe fn tctx_ptr(vm: &mut Vm, slot: usize) -> *mut u8 {
    vm.thread_area.as_mut_ptr().add(slot * TCTX_SIZE)
}

/// Save current VM CPU state into a thread slot.
#[inline(always)]
unsafe fn save_thread(vm: &mut Vm, slot: usize) {
    let p = tctx_ptr(vm, slot);
    core::ptr::copy_nonoverlapping(vm.x.as_ptr() as *const u8, p.add(TCTX_X), 256);
    core::ptr::copy_nonoverlapping(&vm.pc as *const u64 as *const u8, p.add(TCTX_PC), 8);
    core::ptr::copy_nonoverlapping(vm.f.as_ptr() as *const u8, p.add(TCTX_F), 256);
    core::ptr::copy_nonoverlapping(&vm.fcsr as *const u32 as *const u8, p.add(TCTX_FCSR), 4);
    core::ptr::copy_nonoverlapping(&vm.tls_base as *const u64 as *const u8, p.add(TCTX_TLS), 8);
}

/// Load a thread slot into VM CPU state.
#[inline(always)]
unsafe fn load_thread(vm: &mut Vm, slot: usize) {
    let p = tctx_ptr(vm, slot);
    core::ptr::copy_nonoverlapping(p.add(TCTX_X), vm.x.as_mut_ptr() as *mut u8, 256);
    core::ptr::copy_nonoverlapping(p.add(TCTX_PC), &mut vm.pc as *mut u64 as *mut u8, 8);
    core::ptr::copy_nonoverlapping(p.add(TCTX_F), vm.f.as_mut_ptr() as *mut u8, 256);
    core::ptr::copy_nonoverlapping(p.add(TCTX_FCSR), &mut vm.fcsr as *mut u32 as *mut u8, 4);
    core::ptr::copy_nonoverlapping(p.add(TCTX_TLS), &mut vm.tls_base as *mut u64 as *mut u8, 8);
    // Sanity check: PC should never be 0 after loading a thread
    if vm.pc == 0 {
        host::debug_log(0x0D200000 | (slot as i32 & 0xFF));
    }
}

#[inline(always)]
unsafe fn get_tstate(vm: &Vm, slot: usize) -> i32 {
    let p = vm.thread_area.as_ptr().add(slot * TCTX_SIZE + TCTX_STATE);
    core::ptr::read_unaligned(p as *const i32)
}

#[inline(always)]
unsafe fn set_tstate(vm: &mut Vm, slot: usize, state: i32) {
    let p = vm.thread_area.as_mut_ptr().add(slot * TCTX_SIZE + TCTX_STATE);
    core::ptr::write_unaligned(p as *mut i32, state);
}

#[inline(always)]
unsafe fn get_futex_addr(vm: &Vm, slot: usize) -> u64 {
    let p = vm.thread_area.as_ptr().add(slot * TCTX_SIZE + TCTX_FUTEX_ADDR);
    core::ptr::read_unaligned(p as *const u64)
}

#[inline(always)]
unsafe fn set_futex_addr(vm: &mut Vm, slot: usize, addr: u64) {
    let p = vm.thread_area.as_mut_ptr().add(slot * TCTX_SIZE + TCTX_FUTEX_ADDR);
    core::ptr::write_unaligned(p as *mut u64, addr);
}

/// Find a runnable thread slot (not the current one). Returns slot or -1.
/// Find a thread to switch to. The first two passes return a thread that will
/// make real progress (RUNNABLE, or an EPOLL_WAIT thread whose fds are ready).
///
/// `allow_idle_epoll` controls the third pass, which returns an EPOLL_WAIT thread
/// that has *no* ready events. That is a spin hazard: node's event loop runs on
/// two idle EPOLL_WAIT threads, and letting one eventless epoll_pwait switch to
/// the other just ping-pongs between them at 100% CPU, never yielding to the
/// host. So `sys_epoll_pwait` passes `false` — an eventless wait with no
/// progressable peer yields STATUS_EPOLL_BLOCKED to the host instead. `sys_futex`
/// passes `true` (a blocked futex has genuinely nowhere else to go; the epoll
/// thread it wakes will itself park via the fixed epoll path).
unsafe fn find_runnable(vm: &Vm, exclude: usize, allow_idle_epoll: bool) -> i32 {
    let n = vm.thread_count as usize;
    // First pass: prefer RUNNABLE threads
    let mut i = 0;
    while i < n && i < MAX_THREADS {
        if i != exclude && get_tstate(vm, i) == TSTATE_RUNNABLE {
            return i as i32;
        }
        i += 1;
    }
    // Second pass: pick an EPOLL_WAIT thread that has events pending
    i = 0;
    while i < n && i < MAX_THREADS {
        if i != exclude && get_tstate(vm, i) == TSTATE_EPOLL_WAIT {
            if has_epoll_events(vm) {
                return i as i32;
            }
        }
        i += 1;
    }
    // Third pass (opt-in): any EPOLL_WAIT thread even without ready events.
    if allow_idle_epoll && (has_listening_socket() || EPOLL_FINITE_TIMEOUT_ACTIVE) {
        i = 0;
        while i < n && i < MAX_THREADS {
            if i != exclude && get_tstate(vm, i) == TSTATE_EPOLL_WAIT {
                return i as i32;
            }
            i += 1;
        }
    }
    -1
}

/// Check if any epoll-registered FD has ready events.
unsafe fn has_epoll_events(vm: &Vm) -> bool {
    let mut i = 0;
    while i < EPOLL_COUNT {
        let fd = EPOLL_ENTRIES[i].fd;
        let wanted = EPOLL_ENTRIES[i].events;
        if fd >= 0 && fd < MAX_FDS as i32 {
            let fd_type = vm.fd_table[fd as usize].fd_type;
            if fd_type == FD_TYPE_SOCKET {
                let slot = vm.fd_table[fd as usize].host_fd as usize;
                if slot < MAX_SOCKETS {
                    let s = &SOCKETS[slot];
                    if wanted & EPOLLIN != 0 {
                        if s.state == SOCK_LISTENING && s.accept_tail > s.accept_head {
                            return true;
                        }
                        if (s.state == SOCK_CONNECTED || s.state == SOCK_SHUTDOWN)
                            && s.recv_tail > s.recv_head {
                            return true;
                        }
                    }
                    if wanted & EPOLLOUT != 0 && s.state == SOCK_CONNECTED {
                        if s.peer_idx >= 0 && (s.peer_idx as usize) < MAX_SOCKETS {
                            let used = SOCKETS[s.peer_idx as usize].recv_tail
                                - SOCKETS[s.peer_idx as usize].recv_head;
                            if (used as usize) < SOCK_BUF_SIZE {
                                return true;
                            }
                        }
                    }
                }
            } else if fd_type == FD_TYPE_EVENTFD {
                let efd_slot = vm.fd_table[fd as usize].host_fd as usize;
                if wanted & EPOLLIN != 0 && efd_slot < MAX_EVENTFDS && EVENTFD_COUNTERS[efd_slot] > 0 {
                    return true;
                }
            } else if fd_type == FD_TYPE_TIMERFD {
                let tfd_slot = vm.fd_table[fd as usize].host_fd as usize;
                if wanted & EPOLLIN != 0 && tfd_slot < MAX_TIMERFDS {
                    let expiry = TIMERFD_EXPIRY_MS[tfd_slot];
                    if expiry > 0.0 && host::host_now_ms() >= expiry {
                        return true;
                    }
                }
            }
        }
        i += 1;
    }
    false
}

/// Wake all EPOLL_WAIT threads to RUNNABLE (called when socket state changes).
unsafe fn wake_epoll_threads(vm: &mut Vm) {
    let n = vm.thread_count as usize;
    let mut i = 0;
    while i < n && i < MAX_THREADS {
        if get_tstate(vm, i) == TSTATE_EPOLL_WAIT {
            set_tstate(vm, i, TSTATE_RUNNABLE);
        }
        i += 1;
    }
}

/// Log a context switch for the trace stream. Tag 0x0F: low byte = from, next
/// byte = to, next byte = reason. Compiled out of non-trace builds, where it
/// used to cost a host call per switch.
#[inline(always)]
unsafe fn log_switch(from: usize, to: usize, reason: u8) {
    #[cfg(feature = "trace")]
    host::debug_log(0x0F000000 | (from as i32 & 0xFF) | ((to as i32 & 0xFF) << 8) | ((reason as i32) << 16));
    #[cfg(not(feature = "trace"))]
    let _ = (from, to, reason);
}

/// Context-switch from current_thread to target slot.
/// The current thread's state must already be in vm.x/pc/f/etc (saved by exec before ecall).
/// After this function returns, vm.x/pc/f/etc contain the target thread's state.
unsafe fn context_switch(vm: &mut Vm, from: usize, to: usize) {
    save_thread(vm, from);
    load_thread(vm, to);
    // Update active thread index (stored in _tid_extra)
    vm._tid_extra = to as i32;
}

/// Waiters on `uaddr` made runnable (up to `max`); with `to` set, the rest
/// (up to `requeue`) move to wait on `to` instead.
unsafe fn futex_wake(vm: &mut Vm, uaddr: u64, max: u32, to: Option<u64>, requeue: u32) -> u32 {
    let current_slot = vm._tid_extra as usize;
    let (mut woken, mut moved) = (0u32, 0u32);
    let n = vm.thread_count as usize;
    let mut i = 0;
    while i < n && i < MAX_THREADS {
        if i != current_slot && get_tstate(vm, i) == TSTATE_FUTEX_WAIT && get_futex_addr(vm, i) == uaddr {
            if woken < max {
                set_tstate(vm, i, TSTATE_RUNNABLE);
                woken += 1;
            } else if let (Some(t), true) = (to, moved < requeue) {
                set_futex_addr(vm, i, t);
                moved += 1;
            } else {
                break;
            }
        }
        i += 1;
    }
    woken + moved
}

/// futex(2), with threads cooperative on one hart: a wait switches to another
/// runnable thread (or times out at once when there is none), and the
/// read-modify-write ops are atomic because nothing runs in between. The bitset
/// ops share the plain ones' bookkeeping: a waker may wake more than its bitset
/// selects, which futex callers allow (a spurious wakeup).
unsafe fn sys_futex(
    vm: &mut Vm,
    uaddr: u64,
    futex_op: i32,
    val: u32,
    timeout: u64,
    uaddr2: u64,
    val3: u32,
) -> i64 {
    const WAIT: i32 = 0;
    const WAKE: i32 = 1;
    const REQUEUE: i32 = 3;
    const CMP_REQUEUE: i32 = 4;
    const WAKE_OP: i32 = 5;
    const WAIT_BITSET: i32 = 9;
    const WAKE_BITSET: i32 = 10;
    let op = futex_op & 0x7F; // mask out FUTEX_PRIVATE_FLAG / FUTEX_CLOCK_REALTIME
    if !matches!(op, WAIT | WAKE | REQUEUE | CMP_REQUEUE | WAKE_OP | WAIT_BITSET | WAKE_BITSET) {
        return ENOSYS; // the PI ops among them
    }
    // FUTEX_CLOCK_REALTIME only goes with a bitset wait.
    if futex_op & 0x100 != 0 && op != WAIT_BITSET {
        return ENOSYS;
    }
    if (op == WAIT || op == WAIT_BITSET) && timeout != 0 {
        if !mem::user_readable(timeout, 16) {
            return EFAULT;
        }
        let nsec = mem::read_u64(vm.ram_base, timeout + 8) as i64;
        if (mem::read_u64(vm.ram_base, timeout) as i64) < 0 || !(0..1_000_000_000).contains(&nsec) {
            return EINVAL;
        }
    }
    if (op == WAIT_BITSET || op == WAKE_BITSET) && val3 == 0 {
        return EINVAL;
    }
    if uaddr & 3 != 0 {
        return EINVAL;
    }
    if !mem::user_readable(uaddr, 4) {
        return EFAULT;
    }
    let current_slot = vm._tid_extra as usize;

    match op {
        WAIT | WAIT_BITSET => {
            // FUTEX_WAIT
            let current = mem::read_u32(vm.ram_base, uaddr);
            if current != val {
                return -11; // EAGAIN - value changed
            }

            // Would block. Try to switch to another runnable thread.
            let target = find_runnable(vm, current_slot, true);
            if target >= 0 {
                let target = target as usize;

                log_switch(current_slot, target, 1); // 1=futex_wait
                // Save current thread as futex-waiting
                save_thread(vm, current_slot);
                // The saved x[10] will be set to 0 when this thread
                // is woken (either by futex_wake or when switched back to).
                let p = tctx_ptr(vm, current_slot);
                core::ptr::write_unaligned(p.add(TCTX_X + 80) as *mut u64, 0u64);
                set_tstate(vm, current_slot, TSTATE_FUTEX_WAIT);
                set_futex_addr(vm, current_slot, uaddr);

                // Load target thread
                load_thread(vm, target);
                set_tstate(vm, target, TSTATE_UNUSED); // mark as "running" (state in vm)
                vm._tid_extra = target as i32;

                // Return the target thread's x[10] as the syscall result.
                // For a freshly-cloned child, x[10]=0 (clone returns 0).
                // For a woken futex-waiter, x[10] was set to 0 when saved.
                return vm.x[10] as i64;
            }

            // No other thread to run — all threads blocked. Return ETIMEDOUT.
            -110 // ETIMEDOUT
        }
        // FUTEX_WAKE / WAKE_BITSET: up to val waiters on uaddr.
        WAKE | WAKE_BITSET => futex_wake(vm, uaddr, val, None, 0) as i64,
        // FUTEX_REQUEUE / CMP_REQUEUE: wake up to val, move up to val2 (passed
        // in the timeout argument) to uaddr2. CMP_ first checks *uaddr == val3.
        REQUEUE | CMP_REQUEUE => {
            if !mem::user_readable(uaddr2, 4) || uaddr2 & 3 != 0 {
                return if uaddr2 & 3 != 0 { EINVAL } else { EFAULT };
            }
            if op == CMP_REQUEUE && mem::read_u32(vm.ram_base, uaddr) != val3 {
                return EAGAIN;
            }
            futex_wake(vm, uaddr, val, Some(uaddr2), timeout as u32) as i64
        }
        // FUTEX_WAKE_OP: *uaddr2 = oldval OP oparg; wake up to val on uaddr,
        // and up to val2 on uaddr2 if (oldval CMP cmparg).
        WAKE_OP => {
            if uaddr2 & 3 != 0 {
                return EINVAL;
            }
            if !mem::user_rw(uaddr2, 4) {
                return EFAULT;
            }
            let wop = (val3 >> 28) & 7;
            let cmp = (val3 >> 24) & 15;
            let sext12 = |v: u32| ((v << 20) as i32) >> 20;
            let mut oparg = sext12((val3 >> 12) & 0xfff) as u32;
            let cmparg = sext12(val3 & 0xfff);
            if val3 & (8 << 28) != 0 {
                oparg = 1u32.wrapping_shl(oparg); // FUTEX_OP_OPARG_SHIFT
            }
            if wop > 4 || cmp > 5 {
                return ENOSYS;
            }
            let old = mem::read_u32(vm.ram_base, uaddr2);
            let new = match wop {
                0 => oparg,
                1 => old.wrapping_add(oparg),
                2 => old | oparg,
                3 => old & !oparg,
                _ => old ^ oparg,
            };
            mem::write_u32(vm.ram_base, uaddr2, new);
            let mut n = futex_wake(vm, uaddr, val, None, 0);
            let o = old as i32;
            let hit = match cmp {
                0 => o == cmparg,
                1 => o != cmparg,
                2 => o < cmparg,
                3 => o <= cmparg,
                4 => o > cmparg,
                _ => o >= cmparg,
            };
            if hit {
                n += futex_wake(vm, uaddr2, timeout as u32, None, 0);
            }
            n as i64
        }
        _ => ENOSYS,
    }
}

/// execve(path, argv, envp). Marshals the request to the host, which resolves the
/// path (busybox/node, following symlinks), reads the argv/envp pointer arrays from
/// guest memory, and reloads the process image in place (preserving fds and cwd).
/// On success the host replaces the image and execution resumes at the new entry;
/// on failure the host writes a negative errno to a0.
unsafe fn sys_execve(vm: &mut Vm, path_addr: u64, argv: u64, envp: u64) {
    // Copy the executable path into the FS path buffer (null-terminated).
    let r = stage_path(vm, path_addr, false);
    if r < 0 {
        vm.x[10] = r as u64;
        return;
    }

    vm.fs_request.syscall_nr = SYS_EXECVE as i32;
    vm.fs_request.fd = 0;
    vm.fs_request.arg1 = argv as i64; // guest ptr to argv[] (NULL-terminated)
    vm.fs_request.arg2 = envp as i64; // guest ptr to envp[] (NULL-terminated)
    vm.status = STATUS_FS_PENDING;
}

/// wait4(pid, wstatus, options, rusage). Marshals to the host, which holds the
/// serialized children's exit codes (zombies) and writes the wait status word.
unsafe fn sys_wait4(vm: &mut Vm, pid: u64, wstatus: u64, options: u64, rusage: u64) {
    vm.fs_request.syscall_nr = SYS_WAIT4 as i32;
    vm.fs_request.arg1 = pid as i64;
    vm.fs_request.arg2 = wstatus as i64;
    vm.fs_request.arg3 = options as i64;
    vm.fs_request.buf_ptr = rusage as u32;
    vm.status = STATUS_FS_PENDING;
}

unsafe fn sys_clone(
    vm: &mut Vm,
    flags: u64,
    stack: u64,
    ptid: u64,
    tls: u64,
    ctid: u64,
) -> i64 {
    const CLONE_VM: u64 = 0x00000100;
    const CLONE_PARENT_SETTID: u64 = 0x00100000;
    const CLONE_CHILD_SETTID: u64 = 0x01000000;
    const CLONE_CHILD_CLEARTID: u64 = 0x00200000;
    const CLONE_SETTLS: u64 = 0x00080000;
    const CLONE_VFORK: u64 = 0x00004000;

    let new_tid = vm.tid + 1;
    vm.tid = new_tid;

    // Write TID to parent_tidptr if CLONE_PARENT_SETTID
    if flags & CLONE_PARENT_SETTID != 0 && ptid != 0 {
        mem::write_u32(vm.ram_base, ptid, new_tid as u32);
    }
    // Write TID to child_tidptr if CLONE_CHILD_SETTID
    if flags & CLONE_CHILD_SETTID != 0 && ctid != 0 {
        mem::write_u32(vm.ram_base, ctid, new_tid as u32);
    }

    // fork (no CLONE_VM): serialized fork orchestrated by the host. The host
    // snapshots the parent, runs the child first (clone returns 0 to the child),
    // and on the child's exit restores the parent (clone returns the child pid).
    // The value returned here is a placeholder the host overwrites.
    //
    // vfork (CLONE_VM|CLONE_VFORK — musl's vfork() and posix_spawn()) takes the
    // same path: the parent is suspended until the child execs/exits either
    // way, and a vfork child may only exec or _exit, so running it on a
    // snapshot of the parent is indistinguishable from sharing its memory.
    // Treating it as a thread instead ran parent and child concurrently on one
    // address space and stack. `stack` (arg3) is the child's sp — posix_spawn
    // passes a separate child stack that __clone's child path reads fn/arg
    // from; the host installs it AFTER snapshotting the parent.
    if flags & CLONE_VM == 0 || flags & CLONE_VFORK != 0 {
        vm.fs_request.syscall_nr = SYS_CLONE as i32;
        vm.fs_request.arg1 = flags as i64;
        vm.fs_request.arg2 = ctid as i64;
        vm.fs_request.arg3 = stack as i64;
        vm.status = STATUS_FS_PENDING;
        return new_tid as i64;
    }

    if flags & CLONE_VM != 0 {
        // Thread creation: set up child context in a new thread slot
        let slot = vm.thread_count as usize;
        if slot >= MAX_THREADS {
            return -11; // EAGAIN - too many threads
        }
        vm.thread_count = slot as i32 + 1;

        // Save parent's current state as the child's starting state.
        // At this point, vm.x/pc/f/fcsr are the parent's state
        // (exec saved them before the ecall). vm.pc is already
        // post-ecall (the instruction AFTER the ecall).
        save_thread(vm, slot);

        // Patch child's registers:
        //   x[10] = 0 (clone returns 0 to child)
        //   x[2]  = child stack (if provided)
        //   tls_base = tls (if CLONE_SETTLS)
        let p = tctx_ptr(vm, slot);
        // x[10] at offset 10*8 = 80
        core::ptr::write_unaligned(p.add(TCTX_X + 80) as *mut u64, 0);
        // x[2] (sp) at offset 2*8 = 16
        if stack != 0 {
            core::ptr::write_unaligned(p.add(TCTX_X + 16) as *mut u64, stack);
        }
        if flags & CLONE_SETTLS != 0 {
            core::ptr::write_unaligned(p.add(TCTX_TLS) as *mut u64, tls);
            // Also set x[4] (tp) = tls for the child thread
            core::ptr::write_unaligned(p.add(TCTX_X + 32) as *mut u64, tls);
        }
        // Store the new thread's TID in per-thread tracking
        vm.thread_tids[slot] = new_tid;
        // Store ctid for CLONE_CHILD_CLEARTID
        if flags & CLONE_CHILD_CLEARTID != 0 && ctid != 0 {
            vm.thread_ctids[slot] = ctid;
        }
        set_tstate(vm, slot, TSTATE_RUNNABLE);
    }

    // Set TLS for parent if CLONE_SETTLS (fork-like only)
    if flags & CLONE_VM == 0 && flags & CLONE_SETTLS != 0 {
        vm.tls_base = tls;
    }

    new_tid as i64
}

/// Fd `fd` is being filled: keep `vm.fd_hwm` (one past the highest fd ever
/// used) above it. Every site that stores a non-empty fd_table entry calls
/// this; the host relies on no entry at or above fd_hwm being in use.
#[inline(always)]
pub(crate) fn fd_used(vm: &mut Vm, fd: usize) {
    if fd as i32 >= vm.fd_hwm {
        vm.fd_hwm = fd as i32 + 1;
    }
}

/// Copy fd `old` into slot `new` (sharing the host open-file description /
/// socket / eventfd …), with a fresh descriptor-flag word (FD_CLOEXEC is
/// per-descriptor and never inherited by a dup).
#[inline(always)]
unsafe fn dup_into(vm: &mut Vm, old: usize, new: usize, cloexec: bool) {
    fd_used(vm, new);
    vm.fd_table[new] = vm.fd_table[old];
    vm.fd_table[new].fd_flags = if cloexec { FD_CLOEXEC } else { 0 };
}

/// Lowest free fd >= min, or -EMFILE.
unsafe fn lowest_free_fd(vm: &Vm, min: usize) -> i64 {
    let mut i = min;
    while i < MAX_FDS {
        if vm.fd_table[i].fd_type == FD_TYPE_NONE {
            return i as i64;
        }
        i += 1;
    }
    EMFILE
}

unsafe fn sys_dup(vm: &mut Vm, old_fd: i32) -> i64 {
    if old_fd < 0 || old_fd >= MAX_FDS as i32 {
        return EBADF;
    }
    if vm.fd_table[old_fd as usize].fd_type == FD_TYPE_NONE {
        return EBADF;
    }
    let n = lowest_free_fd(vm, 0);
    if n >= 0 {
        dup_into(vm, old_fd as usize, n as usize, false);
    }
    n
}

/// dup3(old, new, flags) — also musl's dup2 (which handles old == new itself).
/// Atomically closes whatever `new` held: Rust-side resources are released
/// here; a host-owned FILE/DIR/PIPE occupant is released by the host (SYS_DUP3
/// request: fd = new, arg1 = old occupant's type, arg2 = its host_fd), after
/// the table already holds the dup so the host's reference scan sees it.
unsafe fn sys_dup3(vm: &mut Vm, old_fd: i32, new_fd: i32, flags: i32) -> i64 {
    if old_fd < 0 || old_fd >= MAX_FDS as i32 || new_fd < 0 || new_fd >= MAX_FDS as i32 {
        return EBADF;
    }
    if vm.fd_table[old_fd as usize].fd_type == FD_TYPE_NONE {
        return EBADF;
    }
    if old_fd == new_fd || flags & !O_CLOEXEC != 0 {
        return EINVAL;
    }
    let mut prev = FdEntry { fd_type: FD_TYPE_NONE, host_fd: -1, dev: 0, _reserved: 0, flags: 0, fd_flags: 0 };
    if vm.fd_table[new_fd as usize].fd_type != FD_TYPE_NONE {
        prev = vm.fd_table[new_fd as usize];
        if host_owned(prev.fd_type) {
            epoll_forget_unheld(vm, new_fd as usize);
        } else {
            drop_fd_local(vm, new_fd as usize);
        }
    }
    dup_into(vm, old_fd as usize, new_fd as usize, flags & O_CLOEXEC != 0);
    if host_owned(prev.fd_type) {
        vm.fs_request.syscall_nr = SYS_DUP3 as i32;
        vm.fs_request.fd = new_fd;
        vm.fs_request.arg1 = prev.fd_type as i64;
        vm.fs_request.arg2 = prev.host_fd as i64;
        vm.status = STATUS_FS_PENDING; // host releases prev, returns new_fd
    }
    new_fd as i64
}

unsafe fn sys_fcntl(vm: &mut Vm, fd: i32, cmd: i32, arg: u64) -> i64 {
    if fd < 0 || fd >= MAX_FDS as i32 {
        return EBADF;
    }
    if vm.fd_table[fd as usize].fd_type == FD_TYPE_NONE {
        return EBADF;
    }

    match cmd {
        // F_DUPFD (0) / F_DUPFD_CLOEXEC (1030): duplicate to the lowest free fd
        // >= arg (busybox sh relies on moving the script fd to a high number,
        // e.g. fcntl(fd, F_DUPFD, 10)). The CLOEXEC variant marks the new fd
        // close-on-exec, which execve honors.
        0 | 1030 => {
            if arg >= MAX_FDS as u64 {
                return EINVAL;
            }
            let n = lowest_free_fd(vm, arg as usize);
            if n >= 0 {
                dup_into(vm, fd as usize, n as usize, cmd == 1030);
            }
            n
        }
        1 => {
            // F_GETFD
            (vm.fd_table[fd as usize].fd_flags & FD_CLOEXEC) as i64
        }
        2 => {
            // F_SETFD
            vm.fd_table[fd as usize].fd_flags = arg as i32 & FD_CLOEXEC;
            0
        }
        3 => {
            // F_GETFL
            vm.fd_table[fd as usize].flags as i64
        }
        4 => {
            // F_SETFL: only the status bits are settable. They belong to the
            // open-file description, so update every fd in this table that
            // shares it — and, for host-owned files, the host's description
            // (SYS_FCNTL request; arg2 = new flags).
            let e = vm.fd_table[fd as usize];
            let nf = (e.flags & !SETFL_MASK) | (arg as i32 & SETFL_MASK);
            // A pipe's two ends share a host buffer id but are separate
            // descriptions: match the end too (flags bit 0 = write end), or
            // F_SETFL on the read end would rewrite the write end's flags
            // (and its end bit with them).
            let pipe_end = if e.fd_type == FD_TYPE_PIPE { Some(e.flags & 1) } else { None };
            let mut i = 0;
            while i < MAX_FDS {
                let t = vm.fd_table[i];
                if t.fd_type == e.fd_type && t.host_fd == e.host_fd && pipe_end.map_or(true, |b| t.flags & 1 == b) {
                    vm.fd_table[i].flags = nf;
                }
                i += 1;
            }
            if e.fd_type == FD_TYPE_SOCKET && (e.host_fd as usize) < MAX_SOCKETS {
                SOCKETS[e.host_fd as usize].nonblock = if nf & O_NONBLOCK != 0 { 1 } else { 0 };
            }
            if (e.fd_type == FD_TYPE_FILE || e.fd_type == FD_TYPE_DIR) && e.host_fd >= 0 {
                vm.fs_request.syscall_nr = SYS_FCNTL as i32;
                vm.fs_request.fd = fd;
                vm.fs_request.arg1 = 4;
                vm.fs_request.arg2 = nf as i64;
                vm.status = STATUS_FS_PENDING;
            }
            0
        }
        // POSIX advisory record locks (F_GETLK=5, F_SETLK=6, F_SETLKW=7) and the
        // open-file-description variants (F_OFD_GETLK=36, F_OFD_SETLK=37,
        // F_OFD_SETLKW=38). The VM runs one guest process cooperatively, so these
        // locks never contend — grant every request. Without this, SQLite's unix
        // VFS gets a lock error on the first write to a file-backed DB and reports
        // SQLITE_IOERR_LOCK ("disk I/O error"), which blocks node:sqlite (e.g.
        // opencode's serve DB) entirely. For the GETLK queries, report the region
        // as unlocked so the caller proceeds: struct flock has `short l_type` at
        // offset 0; F_UNLCK = 2.
        5 | 36 => {
            if arg != 0 {
                mem::write_u16(vm.ram_base, arg, 2); // l_type = F_UNLCK
            }
            0
        }
        6 | 7 | 37 | 38 => 0,
        _ => EINVAL,
    }
}

unsafe fn sys_ioctl(vm: &mut Vm, fd: i32, request: u64) -> i64 {
    if fd < 0 || fd >= MAX_FDS as i32 {
        return EBADF;
    }

    // A fd is a terminal only when the host has opted this VM into tty mode and
    // the fd is one of the std streams. Otherwise the tty ioctls return ENOTTY,
    // exactly as before — so isatty() stays false for files and for node/batch
    // runs that never enable tty mode (the V8 init-path workaround is preserved).
    let is_tty_fd = vm.tty_enabled != 0
        && matches!(
            vm.fd_table[fd as usize].fd_type,
            FD_TYPE_STDIN | FD_TYPE_STDOUT | FD_TYPE_STDERR
        );

    match request {
        TIOCGWINSZ => {
            if !is_tty_fd {
                return -25; // ENOTTY
            }
            // struct winsize { u16 ws_row, ws_col, ws_xpixel, ws_ypixel }
            let a2 = vm.x[12];
            if !mem::user_writable(a2, 8) {
                return EFAULT;
            }
            mem::write_u16(vm.ram_base, a2, vm.ws_row);
            mem::write_u16(vm.ram_base, a2 + 2, vm.ws_col);
            mem::write_u16(vm.ram_base, a2 + 4, 0);
            mem::write_u16(vm.ram_base, a2 + 6, 0);
            0
        }
        TIOCSWINSZ => {
            if !is_tty_fd {
                return -25;
            }
            let a2 = vm.x[12];
            if !mem::user_readable(a2, 8) {
                return EFAULT;
            }
            vm.ws_row = mem::read_u16(vm.ram_base, a2);
            vm.ws_col = mem::read_u16(vm.ram_base, a2 + 2);
            // The size is the terminal's: the host gives it to every process and
            // sends SIGWINCH to the foreground group if it changed.
            sys_fs_request(vm, SYS_IOCTL as i32, fd, 0, request as i64, a2 as i64);
            IOCTL_FORWARDED
        }
        TCGETS => {
            if !is_tty_fd {
                return -25;
            }
            // struct termios { tcflag_t c_iflag,c_oflag,c_cflag,c_lflag;
            //                  cc_t c_line; cc_t c_cc[19]; }
            let a2 = vm.x[12];
            if !mem::user_writable(a2, 36) {
                return EFAULT;
            }
            mem::write_u32(vm.ram_base, a2, vm.c_iflag);
            mem::write_u32(vm.ram_base, a2 + 4, vm.c_oflag);
            mem::write_u32(vm.ram_base, a2 + 8, vm.c_cflag);
            mem::write_u32(vm.ram_base, a2 + 12, vm.c_lflag);
            mem::write_u8(vm.ram_base, a2 + 16, vm.c_line);
            let mut i = 0;
            while i < 19 {
                mem::write_u8(vm.ram_base, a2 + 17 + i as u64, vm.c_cc[i]);
                i += 1;
            }
            0
        }
        TCSETS | TCSETSW | TCSETSF => {
            if !is_tty_fd {
                return -25;
            }
            let a2 = vm.x[12];
            if !mem::user_readable(a2, 36) {
                return EFAULT;
            }
            vm.c_iflag = mem::read_u32(vm.ram_base, a2);
            vm.c_oflag = mem::read_u32(vm.ram_base, a2 + 4);
            vm.c_cflag = mem::read_u32(vm.ram_base, a2 + 8);
            vm.c_lflag = mem::read_u32(vm.ram_base, a2 + 12);
            vm.c_line = mem::read_u8(vm.ram_base, a2 + 16);
            let mut i = 0;
            while i < 19 {
                vm.c_cc[i] = mem::read_u8(vm.ram_base, a2 + 17 + i as u64);
                i += 1;
            }
            if request == TCSETSF {
                crate::tty::flush_input();
            }
            // termios belongs to the terminal, not the process: the host copies
            // it to every other process (and flushes the terminal's input for
            // TCSETSF), so `stty -echo` holds for the commands that follow.
            sys_fs_request(vm, SYS_IOCTL as i32, fd, 0, request as i64, a2 as i64);
            IOCTL_FORWARDED
        }
        TCFLSH => {
            if !is_tty_fd {
                return -25;
            }
            let how = vm.x[12];
            if how > 2 {
                return EINVAL;
            }
            if how != 1 {
                crate::tty::flush_input();
            }
            sys_fs_request(vm, SYS_IOCTL as i32, fd, 0, request as i64, how as i64);
            IOCTL_FORWARDED
        }
        // The foreground process group and the session: host state.
        TIOCGPGRP | TIOCSPGRP | TIOCGSID => {
            if !is_tty_fd {
                return -25;
            }
            let a2 = vm.x[12];
            if !mem::user_access(a2, 4, if request == TIOCSPGRP { mem::DENY_R } else { mem::DENY_W }) {
                return EFAULT;
            }
            sys_fs_request(vm, SYS_IOCTL as i32, fd, 0, request as i64, a2 as i64);
            IOCTL_FORWARDED
        }
        FIONREAD => {
            let a2 = vm.x[12];
            if !mem::user_writable(a2, 4) {
                return EFAULT;
            }
            match vm.fd_table[fd as usize].fd_type {
                // The terminal's input, a pipe's or a file's bytes: the host knows.
                FD_TYPE_STDIN | FD_TYPE_PIPE | FD_TYPE_FILE => {
                    sys_fs_request(vm, SYS_IOCTL as i32, fd, 0, request as i64, a2 as i64);
                    IOCTL_FORWARDED
                }
                FD_TYPE_NONE => EBADF,
                _ => {
                    mem::write_u32(vm.ram_base, a2, 0);
                    0
                }
            }
        }
        _ => -25, // ENOTTY
    }
}

unsafe fn sys_pipe2(vm: &mut Vm, pipefd: u64, flags: i32) -> i64 {
    if !mem::user_writable(pipefd, 8) {
        return EFAULT;
    }
    // Find two free FDs
    let mut fds = [0i32; 2];
    let mut found = 0;
    for i in 0..MAX_FDS {
        if vm.fd_table[i].fd_type == FD_TYPE_NONE {
            fds[found] = i as i32;
            found += 1;
            if found == 2 {
                break;
            }
        }
    }
    if found < 2 {
        return -24; // EMFILE
    }

    let fd0 = fds[0] as usize;
    let fd1 = fds[1] as usize;
    // Both ends share a host-buffer id so writes to the write end are visible to
    // reads on the read end (and survive dup/dup2 of either end).
    let id = PIPE_NEXT_ID;
    // The next id in this process's range (pipe_ids_for_pid), never 0.
    let next = (id & 0xffff) + 1;
    PIPE_NEXT_ID = (id & !0xffff) | if next > 0xffff { 1 } else { next };
    let st = flags & O_NONBLOCK;
    let fdf = if flags & O_CLOEXEC != 0 { FD_CLOEXEC } else { 0 };
    fd_used(vm, fd0);
    fd_used(vm, fd1);
    vm.fd_table[fd0] = FdEntry { fd_type: FD_TYPE_PIPE, host_fd: id, dev: 0, _reserved: 0, flags: st, fd_flags: fdf }; // read end
    vm.fd_table[fd1] = FdEntry { fd_type: FD_TYPE_PIPE, host_fd: id, dev: 0, _reserved: 0, flags: st | 1, fd_flags: fdf }; // write end

    vm.pipe_read_fd = fds[0];
    vm.pipe_write_fd = fds[1];

    mem::write_u32(vm.ram_base, pipefd, fds[0] as u32);
    mem::write_u32(vm.ram_base, pipefd + 4, fds[1] as u32);
    0
}

const POLLIN: u16 = 0x0001;
const POLLERR: u16 = 0x0008;
const POLLHUP: u16 = 0x0010;
const POLLNVAL: u16 = 0x0020;

unsafe fn timerfd_armed(vm: &Vm, fd: i32) -> bool {
    let slot = vm.fd_table[fd as usize].host_fd as usize;
    slot < MAX_TIMERFDS && TIMERFD_EXPIRY_MS[slot] > 0.0
}

/// Consume a timerfd expiration: 8 (one expiration written to buf), or EAGAIN.
unsafe fn timerfd_try_read(vm: &mut Vm, fd: i32, buf: u64) -> i64 {
    let slot = vm.fd_table[fd as usize].host_fd as usize;
    if slot >= MAX_TIMERFDS {
        return EINVAL;
    }
    let expiry = TIMERFD_EXPIRY_MS[slot];
    if expiry > 0.0 {
        let now = host::host_now_ms();
        if now >= expiry {
            mem::write_u64(vm.ram_base, buf, 1);
            let interval = TIMERFD_INTERVAL_MS[slot];
            TIMERFD_EXPIRY_MS[slot] = if interval > 0.0 { now + interval } else { 0.0 };
            return 8;
        }
    }
    EAGAIN
}

/// Readiness of guest fd `fd` as poll/epoll bits (POLLIN/OUT/ERR/HUP share
/// values with EPOLLIN/OUT/ERR/HUP). Side-effect free: reporting a timerfd or
/// eventfd ready doesn't consume it — read does (level-triggered, as on Linux).
unsafe fn fd_readiness(vm: &Vm, fd: i32) -> u32 {
    if fd < 0 || fd as usize >= MAX_FDS {
        return 0;
    }
    let e = &vm.fd_table[fd as usize];
    match e.fd_type {
        FD_TYPE_STDIN => if crate::tty::pollin() { EPOLLIN } else { 0 },
        FD_TYPE_STDOUT | FD_TYPE_STDERR => EPOLLOUT,
        // Regular files and directories are always ready.
        FD_TYPE_FILE | FD_TYPE_DIR => EPOLLIN | EPOLLOUT,
        FD_TYPE_PIPE => {
            // Host-owned buffer: bytes queued + whether any writer / reader fd
            // is still open in any live process.
            let st = host::host_pipe_state(e.host_fd);
            let avail = st & 0x00ff_ffff;
            let writers = st & (1 << 24) != 0;
            let readers = st & (1 << 25) != 0;
            if e.flags & 1 != 0 {
                // Write end: the buffer is unbounded; no reader = POLLERR.
                EPOLLOUT | if readers { 0 } else { EPOLLERR }
            } else {
                (if avail > 0 { EPOLLIN } else { 0 }) | if writers { 0 } else { EPOLLHUP }
            }
        }
        FD_TYPE_EVENTFD => {
            let slot = e.host_fd as usize;
            EPOLLOUT | if slot < MAX_EVENTFDS && EVENTFD_COUNTERS[slot] > 0 { EPOLLIN } else { 0 }
        }
        FD_TYPE_TIMERFD => {
            let slot = e.host_fd as usize;
            if slot < MAX_TIMERFDS && TIMERFD_EXPIRY_MS[slot] > 0.0
                && host::host_now_ms() >= TIMERFD_EXPIRY_MS[slot]
            {
                EPOLLIN
            } else {
                0
            }
        }
        FD_TYPE_SOCKET => {
            let slot = e.host_fd as usize;
            if slot >= MAX_SOCKETS {
                return 0;
            }
            let s = &SOCKETS[slot];
            let mut ready = 0u32;
            if s.state == SOCK_LISTENING {
                if s.accept_tail > s.accept_head {
                    ready |= EPOLLIN;
                }
            } else if s.state == SOCK_CONNECTED || s.state == SOCK_SHUTDOWN {
                if s.recv_tail > s.recv_head {
                    ready |= EPOLLIN;
                }
                // Peer closed → readable (returns 0 = EOF)
                if s.peer_idx >= 0 && (s.peer_idx as usize) < MAX_SOCKETS
                    && SOCKETS[s.peer_idx as usize].state == SOCK_FREE
                {
                    ready |= EPOLLIN | EPOLLHUP;
                }
            }
            if s.state == SOCK_CONNECTED && s.peer_idx >= 0 && (s.peer_idx as usize) < MAX_SOCKETS {
                let peer = &SOCKETS[s.peer_idx as usize];
                if ((peer.recv_tail - peer.recv_head) as usize) < SOCK_BUF_SIZE {
                    ready |= EPOLLOUT;
                }
            }
            ready
        }
        _ => 0,
    }
}

/// revents for every pollfd in [fds, fds + nfds): the ready count, and the
/// index of a stdin entry polled for POLLIN (-1 if none).
unsafe fn ppoll_scan(vm: &Vm, fds: u64, nfds: u32) -> (i64, i64) {
    let mut stdin_idx: i64 = -1;
    let mut ready = 0i64;
    let mut i = 0u32;
    while i < nfds {
        let pfd = fds + (i as u64) * 8; // struct pollfd { int fd; short events; short revents; }
        let gfd = mem::read_i32(vm.ram_base, pfd);
        let events = mem::read_u16(vm.ram_base, pfd + 4);
        let revents = if gfd < 0 {
            0 // ignored entry
        } else if gfd as usize >= MAX_FDS || vm.fd_table[gfd as usize].fd_type == FD_TYPE_NONE {
            POLLNVAL
        } else {
            (fd_readiness(vm, gfd) as u16) & (events | POLLERR | POLLHUP)
        };
        mem::write_u16(vm.ram_base, pfd + 6, revents);
        if revents != 0 {
            ready += 1;
        }
        if gfd >= 0
            && (gfd as usize) < MAX_FDS
            && vm.fd_table[gfd as usize].fd_type == FD_TYPE_STDIN
            && (events & POLLIN) != 0
        {
            stdin_idx = i as i64;
        }
        i += 1;
    }
    (ready, stdin_idx)
}

unsafe fn sys_ppoll(vm: &mut Vm, fds: u64, nfds: u32, timeout: u64) -> i64 {
    // nfds beyond RLIMIT_NOFILE is EINVAL — and bounds this guest-driven loop.
    if nfds > 1024 {
        return EINVAL;
    }
    if nfds > 0 && !mem::user_rw(fds, nfds as u64 * 8) {
        return EFAULT;
    }
    let mut until = f64::INFINITY;
    if timeout != 0 {
        if !mem::user_readable(timeout, 16) {
            return EFAULT;
        }
        let sec = mem::read_i64(vm.ram_base, timeout);
        let nsec = mem::read_i64(vm.ram_base, timeout + 8);
        if sec < 0 || !(0..1_000_000_000).contains(&nsec) {
            return EINVAL;
        }
        until = host::host_now_ms() + sec as f64 * 1000.0 + nsec as f64 / 1e6;
    }
    let (ready, stdin_idx) = ppoll_scan(vm, fds, nfds);
    if ready > 0 {
        return ready;
    }
    if stdin_idx >= 0 && crate::tty::pollin() {
        let pfd = fds + (stdin_idx as u64) * 8;
        mem::write_u16(vm.ram_base, pfd + 6, POLLIN);
        return 1;
    }
    // Not ready. A {0,0} timeout means "poll, don't block".
    if timeout != 0 && until <= host::host_now_ms() {
        return 0;
    }
    // A batch run's stdin is at its end (an empty read returns EOF): readable.
    if stdin_idx >= 0 && !crate::tty::interactive() {
        let pfd = fds + (stdin_idx as u64) * 8;
        mem::write_u16(vm.ram_base, pfd + 6, POLLIN);
        return 1;
    }
    // Wait, as Linux does, until an fd is ready, the timeout passes or a signal
    // arrives: park, and the host retries (vm_io_retry) while other processes
    // run (a pipe's writer is one of them). fd = the stdin entry, or -1.
    PPOLL_UNTIL_MS = until;
    vm.fs_request.syscall_nr = SYS_PPOLL as i32;
    vm.fs_request.fd = stdin_idx as i32;
    vm.fs_request.buf_ptr = fds as u32;
    vm.fs_request.arg1 = nfds as i64;
    vm.status = STATUS_FS_PENDING;
    0
}

/// select's fd_sets: which fds in [0, nfds) are ready, into `out` (read, write,
/// except bitmaps). Returns the count of set bits, or EBADF for a closed fd in
/// a set. The sets in guest memory are left alone (written on completion).
unsafe fn select_scan(vm: &Vm, nfds: usize, sets: [u64; 3], out: &mut [[u64; 16]; 3]) -> i64 {
    let mut count = 0i64;
    let mut fd = 0usize;
    while fd < nfds {
        let (w, bit) = (fd / 64, 1u64 << (fd % 64));
        let mut want = [false; 3];
        for k in 0..3 {
            want[k] = sets[k] != 0 && mem::read_u64(vm.ram_base, sets[k] + (w as u64) * 8) & bit != 0;
        }
        if want.iter().any(|&b| b) {
            if vm.fd_table[fd].fd_type == FD_TYPE_NONE {
                return EBADF;
            }
            let r = fd_readiness(vm, fd as i32);
            // Read: data, EOF / hangup or an error; batch stdin is at its end.
            let readable = r & (EPOLLIN | POLLHUP as u32 | POLLERR as u32) != 0
                || (vm.fd_table[fd].fd_type == FD_TYPE_STDIN && !crate::tty::interactive());
            let ready = [readable, r & (EPOLLOUT | POLLERR as u32) != 0, false];
            for k in 0..3 {
                if want[k] && ready[k] {
                    out[k][w] |= bit;
                    count += 1;
                }
            }
        }
        fd += 1;
    }
    count
}

/// Finish a select: write the result sets over the caller's.
unsafe fn select_finish(vm: &Vm, nfds: usize, sets: [u64; 3], out: &[[u64; 16]; 3]) {
    let words = (nfds + 63) / 64;
    for k in 0..3 {
        if sets[k] != 0 {
            for w in 0..words {
                mem::write_u64(vm.ram_base, sets[k] + (w as u64) * 8, out[k][w]);
            }
        }
    }
}

/// pselect6(nfds, readfds, writefds, exceptfds, timeout, sigmask): the poll
/// readiness model on fd_sets. Blocks like ppoll (parks; the host retries).
unsafe fn sys_pselect6(vm: &mut Vm, nfds: i64, rd: u64, wr: u64, ex: u64, timeout: u64) -> i64 {
    if !(0..=1024).contains(&nfds) {
        return EINVAL;
    }
    let n = nfds as usize;
    let bytes = (((n + 63) / 64) * 8) as u64;
    let sets = [rd, wr, ex];
    if sets.iter().any(|&p| p != 0 && !mem::user_rw(p, bytes)) {
        return EFAULT;
    }
    let mut until = f64::INFINITY;
    if timeout != 0 {
        if !mem::user_readable(timeout, 16) {
            return EFAULT;
        }
        let sec = mem::read_i64(vm.ram_base, timeout);
        let nsec = mem::read_i64(vm.ram_base, timeout + 8);
        if sec < 0 || !(0..1_000_000_000).contains(&nsec) {
            return EINVAL;
        }
        until = host::host_now_ms() + sec as f64 * 1000.0 + nsec as f64 / 1e6;
    }
    let mut out = [[0u64; 16]; 3];
    let r = select_scan(vm, n, sets, &mut out);
    if r != 0 || (timeout != 0 && until <= host::host_now_ms()) {
        if r >= 0 {
            select_finish(vm, n, sets, &out);
        }
        return r;
    }
    // Wait (as ppoll does): fd = 0 when the terminal is in the read set.
    let stdin_wait = rd != 0 && n > 0 && vm.fd_table[0].fd_type == FD_TYPE_STDIN
        && mem::read_u64(vm.ram_base, rd) & 1 != 0;
    PPOLL_UNTIL_MS = until;
    vm.fs_request.syscall_nr = SYS_PSELECT6 as i32;
    vm.fs_request.fd = if stdin_wait { 0 } else { -1 };
    vm.fs_request.buf_len = n as u32;
    vm.fs_request.arg1 = rd as i64;
    vm.fs_request.arg2 = wr as i64;
    vm.fs_request.arg3 = ex as i64;
    vm.status = STATUS_FS_PENDING;
    0
}

/// Re-attempt a parked stdin read/ppoll against the tty ring. Returns 1 when the
/// op completed (a0 + status already set), 0 while it must keep waiting. Called
/// by the host (`vm_io_retry`) each loop iteration while status is FS_PENDING.
/// A parked syscall (FS_PENDING) with a deliverable signal pending: complete
/// it with EINTR, or rewind it to the ecall under SA_RESTART, and deliver the
/// signal (its handler runs, or a default-fatal signal terminates the VM).
/// Returns false, leaving the request parked, when no signal would interrupt
/// it; an ignored signal doesn't (next_signal drops it).
pub unsafe fn interrupt_parked(vm: &mut Vm) -> bool {
    let nr = vm.fs_request.syscall_nr as u64;
    let sig = next_signal(vm);
    if sig == 0 {
        return false;
    }
    // SA_RESTART re-issues a restartable call after the handler instead of
    // failing it with EINTR (sleeps, poll waits and sigsuspend never restart).
    let restart = SIG_HANDLERS[sig as usize] > 1
        && SIG_FLAGS[sig as usize] & SA_RESTART != 0
        && matches!(nr, SYS_READ | SYS_READV | SYS_WRITE | SYS_WAIT4 | SYS_ACCEPT | SYS_ACCEPT4 | SYS_RECVFROM);
    if restart {
        vm.pc = vm.pc.wrapping_sub(4); // back to the ecall; a0..a7 are intact
        vm.status = STATUS_OK;
        deliver_signals(vm);
        return true;
    }
    if (nr == SYS_NANOSLEEP || nr == SYS_CLOCK_NANOSLEEP) && SLEEP_REM != 0 {
        let left = (SLEEP_UNTIL_MS - host::host_now_ms()).max(0.0);
        mem::write_u64(vm.ram_base, SLEEP_REM, (left / 1000.0) as u64);
        mem::write_u64(vm.ram_base, SLEEP_REM + 8, ((left % 1000.0) * 1e6) as u64);
    }
    vm.x[10] = (-4i64) as u64; // a0 = -EINTR
    vm.status = STATUS_OK;
    deliver_signals(vm);
    true
}

pub unsafe fn io_retry(vm: &mut Vm) -> i32 {
    // A pending signal interrupts the blocked stdin op with EINTR, then the
    // signal is delivered (its handler runs, or a default-fatal signal
    // terminates the VM).
    check_timers(vm);
    let nr = vm.fs_request.syscall_nr as u64;
    // rt_sigtimedwait takes a signal in its set without delivering it.
    if nr == SYS_RT_SIGTIMEDWAIT {
        let got = sigwait_take(vm);
        if got != 0 || host::host_now_ms() >= SIGWAIT_UNTIL_MS {
            vm.x[10] = (if got != 0 { got } else { EAGAIN }) as u64;
            vm.status = STATUS_OK;
            return 1;
        }
    }
    if interrupt_parked(vm) {
        return 1;
    }
    match vm.fs_request.syscall_nr as u64 {
        SYS_READ if fd_type_of(vm, vm.fs_request.fd) == FD_TYPE_SOCKET => {
            // A parked blocking socket read: complete it once data or EOF is there.
            let (fd, buf, len) = (vm.fs_request.fd, vm.fs_request.buf_ptr as u64, vm.fs_request.buf_len);
            vm.status = STATUS_OK;
            let r = sock_read(vm, fd, buf, len);
            if vm.status == STATUS_FS_PENDING {
                return 0; // still nothing — sock_read re-parked
            }
            vm.x[10] = r as u64;
            1
        }
        SYS_READ if fd_type_of(vm, vm.fs_request.fd) == FD_TYPE_TIMERFD => {
            let r = timerfd_try_read(vm, vm.fs_request.fd, vm.fs_request.buf_ptr as u64);
            if r == EAGAIN {
                return 0;
            }
            vm.x[10] = r as u64;
            vm.status = STATUS_OK;
            1
        }
        // Still waiting for a signal (the paths above complete these).
        SYS_RT_SIGSUSPEND | SYS_RT_SIGTIMEDWAIT => 0,
        SYS_NANOSLEEP | SYS_CLOCK_NANOSLEEP => {
            if host::host_now_ms() < SLEEP_UNTIL_MS {
                return 0;
            }
            vm.x[10] = 0;
            vm.status = STATUS_OK;
            1
        }
        SYS_READ => {
            let r = crate::tty::try_read(vm, vm.fs_request.buf_ptr as u64, vm.fs_request.buf_len);
            if r == crate::tty::WAIT {
                return 0;
            }
            vm.x[10] = r as u64;
            vm.status = STATUS_OK;
            1
        }
        // A parked pselect6: the sets again, then the deadline.
        SYS_PSELECT6 => {
            let n = vm.fs_request.buf_len as usize;
            let sets = [vm.fs_request.arg1 as u64, vm.fs_request.arg2 as u64, vm.fs_request.arg3 as u64];
            let mut out = [[0u64; 16]; 3];
            let r = select_scan(vm, n, sets, &mut out);
            if r == 0 && host::host_now_ms() < PPOLL_UNTIL_MS {
                return 0;
            }
            if r >= 0 {
                select_finish(vm, n, sets, &out);
            }
            vm.x[10] = r as u64;
            vm.status = STATUS_OK;
            1
        }
        // A parked ppoll: every fd again (another process may have written a
        // pipe), the terminal, then the deadline.
        SYS_PPOLL => {
            let (fds, nfds, stdin_idx) = (vm.fs_request.buf_ptr as u64, vm.fs_request.arg1 as u32, vm.fs_request.fd);
            let (mut ready, _) = ppoll_scan(vm, fds, nfds);
            if ready == 0 && stdin_idx >= 0 && crate::tty::pollin() {
                mem::write_u16(vm.ram_base, fds + (stdin_idx as u64) * 8 + 6, POLLIN);
                ready = 1;
            }
            if ready == 0 && host::host_now_ms() < PPOLL_UNTIL_MS {
                return 0;
            }
            vm.x[10] = ready as u64;
            vm.status = STATUS_OK;
            1
        }
        _ => 1,
    }
}

/// Milliseconds until this blocked process can go on without another process
/// or a host event: its parked request's own deadline (a sleep, a ppoll,
/// pselect6 or sigtimedwait timeout, a timerfd read), the next expiry of a
/// timerfd, or the next timer that raises a signal (alarm/setitimer, POSIX
/// timers); infinity when only an event can wake it (a pipe, a child, a lock,
/// input). Zero or less: it is due now. While every process is blocked, the
/// host sleeps this long instead of retrying them every millisecond.
pub unsafe fn wake_in_ms(vm: &Vm) -> f64 {
    let now = host::host_now_ms();
    let mut at = f64::INFINITY;
    if vm.status == STATUS_FS_PENDING {
        match vm.fs_request.syscall_nr as u64 {
            SYS_NANOSLEEP | SYS_CLOCK_NANOSLEEP => at = SLEEP_UNTIL_MS,
            SYS_PPOLL | SYS_PSELECT6 => at = PPOLL_UNTIL_MS,
            SYS_RT_SIGTIMEDWAIT => at = SIGWAIT_UNTIL_MS,
            SYS_READ => {
                let fd = vm.fs_request.fd;
                if fd >= 0 && (fd as usize) < MAX_FDS && vm.fd_table[fd as usize].fd_type == FD_TYPE_TIMERFD {
                    let slot = vm.fd_table[fd as usize].host_fd as usize;
                    if slot < MAX_TIMERFDS && TIMERFD_EXPIRY_MS[slot] > 0.0 {
                        at = TIMERFD_EXPIRY_MS[slot];
                    }
                }
            }
            _ => {}
        }
    }
    // A timerfd in a ppoll / epoll set makes it ready when it expires. An
    // expired one nobody has read stays expired: it counts for a moment only
    // (the expiry may have passed between the retry and this call).
    let mut i = 0;
    while i < TIMERFD_ALLOC && i < MAX_TIMERFDS {
        let e = TIMERFD_EXPIRY_MS[i];
        if e > 0.0 && e > now - 1.0 && e < at {
            at = e;
        }
        i += 1;
    }
    // Timers fire at the process's next syscall boundary, which for a
    // blocked process is its next retry (check_timers).
    if ITIMER_DEADLINE > 0.0 && ITIMER_DEADLINE < at {
        at = ITIMER_DEADLINE;
    }
    if PTIMERS_LIVE {
        let mut i = 0;
        while i < MAX_PTIMERS {
            let t = PTIMERS[i];
            if t.used && t.armed {
                // In host ms; a CPU-time clock doesn't advance while blocked.
                let d = match t.clock {
                    0 | 5 | 8 | 11 => t.deadline,
                    1 | 4 | 6 | 7 | 9 => t.deadline + BOOT_MS,
                    _ => f64::INFINITY,
                };
                if d < at {
                    at = d;
                }
            }
            i += 1;
        }
    }
    at - now
}

unsafe fn sys_epoll_create1(vm: &mut Vm, flags: i32) -> i64 {
    let n = lowest_free_fd(vm, 0);
    if n >= 0 {
        let fdf = if flags & O_CLOEXEC != 0 { FD_CLOEXEC } else { 0 };
        fd_used(vm, n as usize);
        vm.fd_table[n as usize] = FdEntry { fd_type: FD_TYPE_EPOLL, host_fd: -1, dev: 0, _reserved: 0, flags: 0, fd_flags: fdf };
    }
    n
}

/// Drop epoll interest entries that watch guest fd `fd` (it is being closed —
/// a stale entry would otherwise watch whatever is next allocated at that fd
/// number), and, if `fd` is itself an epoll instance, every entry it owns.
unsafe fn epoll_forget_fd(fd: i32, is_epoll: bool) {
    let mut i = 0;
    while i < EPOLL_COUNT {
        if EPOLL_ENTRIES[i].fd == fd || (is_epoll && EPOLL_ENTRIES[i].epfd == fd) {
            EPOLL_COUNT -= 1;
            EPOLL_ENTRIES[i] = EPOLL_ENTRIES[EPOLL_COUNT];
            EPOLL_ENTRIES[EPOLL_COUNT] = EMPTY_EPOLL;
        } else {
            i += 1;
        }
    }
}

/// Index of the interest entry (epfd, fd), or -1.
unsafe fn epoll_find(epfd: i32, fd: i32) -> i32 {
    let mut i = 0;
    while i < EPOLL_COUNT {
        if EPOLL_ENTRIES[i].epfd == epfd && EPOLL_ENTRIES[i].fd == fd {
            return i as i32;
        }
        i += 1;
    }
    -1
}

unsafe fn sys_epoll_ctl(
    vm: &mut Vm,
    epfd: i32,
    op: i32,
    fd: i32,
    event: u64,
) -> i64 {
    // Read epoll_event from guest memory
    // RISC-V: struct epoll_event is NOT packed (unlike x86_64)
    // Layout: { u32 events; u32 _pad; u64 data; } = 16 bytes
    let events = if event != 0 { mem::read_u32(vm.ram_base, event) } else { 0 };
    let data = if event != 0 { mem::read_u64(vm.ram_base, event + 8) } else { 0 };

    if epfd < 0 || epfd >= MAX_FDS as i32 || fd < 0 || fd >= MAX_FDS as i32 {
        return EBADF;
    }
    if vm.fd_table[epfd as usize].fd_type != FD_TYPE_EPOLL {
        return if vm.fd_table[epfd as usize].fd_type == FD_TYPE_NONE { EBADF } else { EINVAL };
    }
    if vm.fd_table[fd as usize].fd_type == FD_TYPE_NONE {
        return EBADF;
    }
    if fd == epfd {
        return EINVAL;
    }
    let idx = epoll_find(epfd, fd);

    match op {
        1 => {
            // EPOLL_CTL_ADD
            if idx >= 0 {
                return EEXIST;
            }
            if EPOLL_COUNT >= MAX_EPOLL_ENTRIES {
                return ENOSPC;
            }
            EPOLL_ENTRIES[EPOLL_COUNT] = EpollEntry { epfd, fd, events, data };
            EPOLL_COUNT += 1;
            0
        }
        2 => {
            // EPOLL_CTL_DEL
            if idx < 0 {
                return ENOENT;
            }
            let i = idx as usize;
            EPOLL_COUNT -= 1;
            EPOLL_ENTRIES[i] = EPOLL_ENTRIES[EPOLL_COUNT];
            EPOLL_ENTRIES[EPOLL_COUNT] = EMPTY_EPOLL;
            0
        }
        3 => {
            // EPOLL_CTL_MOD
            if idx < 0 {
                return ENOENT;
            }
            EPOLL_ENTRIES[idx as usize].events = events;
            EPOLL_ENTRIES[idx as usize].data = data;
            0
        }
        _ => EINVAL,
    }
}

unsafe fn sys_epoll_pwait(
    vm: &mut Vm,
    epfd: i32,
    events_buf: u64,
    maxevents: i32,
    timeout: i32,
) -> i64 {
    // Check registered FDs for readiness, filtered by epoll instance
    let mut count = 0i32;
    let max = if maxevents > 0 { maxevents } else { 0 };

    let mut i = 0;
    while i < EPOLL_COUNT && count < max {
        // Only check entries belonging to this epoll instance
        if EPOLL_ENTRIES[i].epfd != epfd {
            i += 1;
            continue;
        }
        let fd = EPOLL_ENTRIES[i].fd;
        let wanted = EPOLL_ENTRIES[i].events;
        let data = EPOLL_ENTRIES[i].data;

        if fd >= 0 && fd < MAX_FDS as i32 {
            // EPOLLERR/EPOLLHUP are always reported, whatever was asked for.
            let ready = fd_readiness(vm, fd) & (wanted | EPOLLERR | EPOLLHUP);
            if ready != 0 {
                // RISC-V epoll_event: 16 bytes { u32 events; u32 _pad; u64 data; }
                let off = events_buf + (count as u64) * 16;
                mem::write_u32(vm.ram_base, off, ready);
                mem::write_u32(vm.ram_base, off + 4, 0); // padding
                mem::write_u64(vm.ram_base, off + 8, data);
                count += 1;
            }
        }
        i += 1;
    }

    if count > 0 {
        return count as i64;
    }

    // No events found — context-switch to let other threads run.
    if timeout != 0 {
        let current_slot = vm._tid_extra as usize;
        // Only switch to a thread that can make progress (RUNNABLE or an
        // epoll thread with ready events) — NOT another eventless epoll thread
        // (that just ping-pongs node's two idle event-loop threads at 100% CPU).
        let target = find_runnable(vm, current_slot, false);
        if target >= 0 {
            let target = target as usize;
            log_switch(current_slot, target, 2); // 2=epoll_wait
            save_thread(vm, current_slot);
            let p = tctx_ptr(vm, current_slot);
            if timeout == -1 {
                // Infinite timeout: return -EINTR so libuv retries.
                // libuv's contract: nfds==0 not allowed for timeout==-1.
                let eintr = (-4i64) as u64;
                core::ptr::write_unaligned(p.add(TCTX_X + 80) as *mut u64, eintr);
            } else {
                // Finite timeout: return 0 (timeout expired).
                // This lets the event loop advance to process callbacks/timers.
                core::ptr::write_unaligned(p.add(TCTX_X + 80) as *mut u64, 0u64);
            }
            set_tstate(vm, current_slot, TSTATE_EPOLL_WAIT);
            if timeout > 0 {
                EPOLL_FINITE_TIMEOUT_ACTIVE = true;
            }

            load_thread(vm, target);
            if get_tstate(vm, target) == TSTATE_FUTEX_WAIT {
                vm.x[10] = 0;
            }
            set_tstate(vm, target, TSTATE_UNUSED);
            vm._tid_extra = target as i32;
            return vm.x[10] as i64;
        }
        // No thread can make progress: the whole VM is idle (every other thread
        // is futex-wait or eventless epoll-wait). Yield to the host so it parks
        // and real time advances (libuv timers) or a connection / stdin can wake
        // us. Park for ANY timeout, infinite included — spinning while everything
        // is blocked achieves nothing, and gating on this whole-VM-idle condition
        // is what avoids stalling V8 init: during init some thread is RUNNABLE, so
        // find_runnable returns it above and we switch instead of parking.
        EPOLL_BLOCKED_TIMEOUT_MS = timeout;
        vm.status = STATUS_EPOLL_BLOCKED;
        return 0; // host will set a0 to -EINTR before resuming
    }
    0 // Return 0 events
}

/// Take a slot from a (free-mask, high-water) slot allocator, or -1 if full.
unsafe fn alloc_slot(free: *mut u32, alloc: *mut usize, max: usize) -> i32 {
    if *free != 0 {
        let s = (*free).trailing_zeros();
        *free &= !(1 << s);
        return s as i32;
    }
    if *alloc >= max {
        return -1;
    }
    *alloc += 1;
    (*alloc - 1) as i32
}

unsafe fn sys_eventfd2(vm: &mut Vm, initval: u32, flags: i32) -> i64 {
    // Pick the fd first so a full fd table can't leak a counter slot.
    let fd = lowest_free_fd(vm, 0);
    if fd < 0 {
        return fd;
    }
    let slot = alloc_slot(
        core::ptr::addr_of_mut!(EVENTFD_FREE),
        core::ptr::addr_of_mut!(EVENTFD_ALLOC),
        MAX_EVENTFDS,
    );
    if slot < 0 {
        return EMFILE;
    }
    EVENTFD_COUNTERS[slot as usize] = initval;
    let fdf = if flags & O_CLOEXEC != 0 { FD_CLOEXEC } else { 0 };
    fd_used(vm, fd as usize);
    vm.fd_table[fd as usize] = FdEntry { fd_type: FD_TYPE_EVENTFD, host_fd: slot, dev: 0, _reserved: 0, flags: flags & O_NONBLOCK, fd_flags: fdf };
    fd
}

unsafe fn sys_prlimit64(
    vm: &mut Vm,
    _pid: i32,
    resource: i32,
    _new_limit: u64,
    old_limit: u64,
) -> i64 {
    if old_limit != 0 {
        // Return generous defaults
        match resource {
            7 => {
                // RLIMIT_NOFILE
                mem::write_u64(vm.ram_base, old_limit, 1024);
                mem::write_u64(vm.ram_base, old_limit + 8, 1024);
            }
            3 => {
                // RLIMIT_STACK
                mem::write_u64(vm.ram_base, old_limit, 8 * 1024 * 1024);
                mem::write_u64(vm.ram_base, old_limit + 8, u64::MAX);
            }
            _ => {
                mem::write_u64(vm.ram_base, old_limit, u64::MAX);
                mem::write_u64(vm.ram_base, old_limit + 8, u64::MAX);
            }
        }
    }
    0
}

unsafe fn sys_sysinfo(vm: &mut Vm, info: u64) -> i64 {
    // Zero the struct (112 bytes)
    mem::zero_mem(vm.ram_base, info, 112);
    // uptime
    let ms = host::host_now_ms();
    let uptime = (ms / 1000.0) as u64;
    mem::write_u64(vm.ram_base, info, uptime);
    // totalram - report actual RAM size
    mem::write_u64(vm.ram_base, info + 32, vm.ram_size as u64);
    // freeram - report ~half as free
    mem::write_u64(vm.ram_base, info + 40, (vm.ram_size / 2) as u64);
    // procs
    mem::write_u16(vm.ram_base, info + 86, 1);
    // mem_unit
    mem::write_u32(vm.ram_base, info + 88, 1);
    0
}

unsafe fn sys_timerfd_create(vm: &mut Vm, flags: i32) -> i64 {
    let fd = lowest_free_fd(vm, 0);
    if fd < 0 {
        return fd;
    }
    let slot = alloc_slot(
        core::ptr::addr_of_mut!(TIMERFD_FREE),
        core::ptr::addr_of_mut!(TIMERFD_ALLOC),
        MAX_TIMERFDS,
    );
    if slot < 0 {
        return EMFILE;
    }
    TIMERFD_EXPIRY_MS[slot as usize] = 0.0; // disarmed
    TIMERFD_INTERVAL_MS[slot as usize] = 0.0;
    let fdf = if flags & O_CLOEXEC != 0 { FD_CLOEXEC } else { 0 };
    fd_used(vm, fd as usize);
    vm.fd_table[fd as usize] = FdEntry { fd_type: FD_TYPE_TIMERFD, host_fd: slot, dev: 0, _reserved: 0, flags: flags & O_NONBLOCK, fd_flags: fdf };
    fd
}

unsafe fn sys_timerfd_settime(
    vm: &mut Vm,
    fd: i32,
    flags: i32,
    new_value: u64,
    _old_value: u64,
) -> i64 {
    if fd < 0 || fd >= MAX_FDS as i32 {
        return EINVAL;
    }
    if vm.fd_table[fd as usize].fd_type != FD_TYPE_TIMERFD {
        return EINVAL;
    }
    let tfd_slot = vm.fd_table[fd as usize].host_fd as usize;
    if tfd_slot >= MAX_TIMERFDS {
        return EINVAL;
    }

    // struct itimerspec { struct timespec it_interval; struct timespec it_value; }
    // Each timespec: { i64 tv_sec; i64 tv_nsec; } = 16 bytes
    // it_interval at offset 0, it_value at offset 16
    let interval_sec = mem::read_u64(vm.ram_base, new_value) as i64;
    let interval_nsec = mem::read_u64(vm.ram_base, new_value + 8) as i64;
    let value_sec = mem::read_u64(vm.ram_base, new_value + 16) as i64;
    let value_nsec = mem::read_u64(vm.ram_base, new_value + 24) as i64;

    let interval_ms = (interval_sec as f64) * 1000.0 + (interval_nsec as f64) / 1_000_000.0;
    let value_ms = (value_sec as f64) * 1000.0 + (value_nsec as f64) / 1_000_000.0;

    TIMERFD_INTERVAL_MS[tfd_slot] = interval_ms;

    if value_ms == 0.0 {
        // Disarm
        TIMERFD_EXPIRY_MS[tfd_slot] = 0.0;
    } else if flags & 1 != 0 {
        // TFD_TIMER_ABSTIME: value is absolute (CLOCK_MONOTONIC or CLOCK_REALTIME)
        // Convert seconds since epoch to ms
        TIMERFD_EXPIRY_MS[tfd_slot] = value_ms;
    } else {
        // Relative: expiry = now + value
        let now = host::host_now_ms();
        TIMERFD_EXPIRY_MS[tfd_slot] = now + value_ms;
    }

    0
}

unsafe fn sys_sched_getaffinity(vm: &mut Vm, cpusetsize: u32, mask: u64) -> i64 {
    // Linux: the mask must hold every cpu and be a whole number of longs.
    if cpusetsize < 8 || cpusetsize % 8 != 0 || mask == 0 {
        return EINVAL;
    }
    let size = if cpusetsize > 128 { 128 } else { cpusetsize };
    mem::zero_mem(vm.ram_base, mask, size as usize);
    // Single CPU: set bit 0
    mem::write_u8(vm.ram_base, mask, 1);
    8 // return number of bytes written
}

// ============================================================
// Socket syscall implementations
// ============================================================

unsafe fn find_free_socket() -> i32 {
    let mut i = 0;
    while i < MAX_SOCKETS {
        if SOCKETS[i].state == SOCK_FREE {
            return i as i32;
        }
        i += 1;
    }
    -1
}

unsafe fn find_free_fd(vm: &mut Vm) -> i32 {
    let mut i = 3; // skip stdin/stdout/stderr
    while i < MAX_FDS {
        if vm.fd_table[i].fd_type == FD_TYPE_NONE {
            return i as i32;
        }
        i += 1;
    }
    -24 // EMFILE
}

/// The error for a socket call on an fd that isn't a socket: EBADF if it isn't
/// open at all, ENOTSOCK if it's open but something else.
unsafe fn not_a_socket(vm: &Vm, fd: i32) -> i64 {
    if fd_type_of(vm, fd) == FD_TYPE_NONE { EBADF } else { ENOTSOCK }
}

unsafe fn get_socket_slot(vm: &Vm, fd: i32) -> i32 {
    if fd < 0 || fd >= MAX_FDS as i32 {
        return -1;
    }
    if vm.fd_table[fd as usize].fd_type != FD_TYPE_SOCKET {
        return -1;
    }
    let slot = vm.fd_table[fd as usize].host_fd;
    if slot < 0 || slot >= MAX_SOCKETS as i32 {
        return -1;
    }
    slot
}

/// Check if any socket is in LISTENING state.
unsafe fn has_listening_socket() -> bool {
    let mut i = 0;
    while i < MAX_SOCKETS {
        if SOCKETS[i].state == SOCK_LISTENING {
            return true;
        }
        i += 1;
    }
    false
}



// Socket type / domain live in the slot's spare padding (layout unchanged):
// _pad[1] = SOCK_STREAM(1) / SOCK_DGRAM(2), _pad2 = AF_UNIX(1) / AF_INET(2) / AF_INET6(10).
unsafe fn set_sock_kind(slot: usize, domain: i32, sock_type: i32) {
    SOCKETS[slot]._pad[1] = sock_type as u8;
    SOCKETS[slot]._pad2 = domain as u16;
}
unsafe fn sock_type_of(slot: usize) -> i32 {
    match SOCKETS[slot]._pad[1] { 0 => 1, t => t as i32 }
}
unsafe fn sock_domain_of(slot: usize) -> i32 {
    match SOCKETS[slot]._pad2 { 0 => 2, d => d as i32 }
}

unsafe fn find_listener(port: u16) -> i32 {
    let mut i = 0;
    while i < MAX_SOCKETS {
        if SOCKETS[i].state == SOCK_LISTENING && SOCKETS[i].local_port == port {
            return i as i32;
        }
        i += 1;
    }
    -1
}

unsafe fn sys_socket(vm: &mut Vm, domain: i32, sock_type: i32, _proto: i32) -> i64 {
    // Only support AF_INET (2) and AF_INET6 (10)
    if domain != 2 && domain != 10 {
        return EAFNOSUPPORT;
    }

    let base_type = sock_type & 0xFF;
    let nonblock = (sock_type & 0x800) != 0; // SOCK_NONBLOCK

    // Only support SOCK_STREAM (1) and SOCK_DGRAM (2)
    if base_type != 1 && base_type != 2 {
        return EINVAL;
    }

    let slot = find_free_socket();
    if slot < 0 {
        return ENOMEM;
    }
    let slot = slot as usize;

    let fd = find_free_fd(vm);
    if fd < 0 {
        return fd as i64;
    }

    SOCKETS[slot] = EMPTY_SOCKET;
    SOCKETS[slot].state = SOCK_CREATED;
    SOCKETS[slot].nonblock = if nonblock { 1 } else { 0 };
    SOCKETS[slot].guest_fd = fd;
    set_sock_kind(slot, domain, base_type);

    fd_used(vm, fd as usize);
    vm.fd_table[fd as usize].fd_type = FD_TYPE_SOCKET;
    vm.fd_table[fd as usize].host_fd = slot as i32;
    vm.fd_table[fd as usize].flags = if nonblock { 0x800 } else { 0 }; // O_NONBLOCK
    vm.fd_table[fd as usize].fd_flags = if sock_type & O_CLOEXEC != 0 { FD_CLOEXEC } else { 0 };

    fd as i64
}

/// socketpair(AF_UNIX, SOCK_STREAM[|NONBLOCK|CLOEXEC], 0, sv): two sockets
/// already connected to each other (the loopback machinery's connected pair).
/// Datagram pairs aren't modelled (EOPNOTSUPP); other domains are, as on Linux.
unsafe fn sys_socketpair(vm: &mut Vm, domain: i32, sock_type: i32, proto: i32, sv: u64) -> i64 {
    if domain != 1 {
        return if domain == 2 || domain == 10 { -95 } else { EAFNOSUPPORT }; // EOPNOTSUPP
    }
    let base = sock_type & 0xFF;
    if base != 1 && base != 5 {
        // SOCK_STREAM / SOCK_SEQPACKET (treated as a stream)
        return if base == 2 { -95 } else { EINVAL };
    }
    if proto != 0 {
        return -93; // EPROTONOSUPPORT
    }
    if !mem::user_writable(sv, 8) {
        return EFAULT;
    }
    let nonblock = sock_type & 0x800 != 0;
    let cloexec = sock_type & O_CLOEXEC != 0;
    let a = find_free_socket();
    if a < 0 {
        return ENOMEM;
    }
    SOCKETS[a as usize] = EMPTY_SOCKET;
    SOCKETS[a as usize].state = SOCK_CONNECTED; // reserve before looking for the second
    let b = find_free_socket();
    if b < 0 {
        SOCKETS[a as usize] = EMPTY_SOCKET;
        return ENOMEM;
    }
    let fa = lowest_free_fd(vm, 0);
    if fa < 0 {
        SOCKETS[a as usize] = EMPTY_SOCKET;
        return fa;
    }
    // Mark fa used while looking for the second fd.
    fd_used(vm, fa as usize);
    vm.fd_table[fa as usize].fd_type = FD_TYPE_SOCKET;
    let fb = lowest_free_fd(vm, 0);
    if fb < 0 {
        vm.fd_table[fa as usize].fd_type = FD_TYPE_NONE;
        SOCKETS[a as usize] = EMPTY_SOCKET;
        return fb;
    }
    for (slot, peer, fd) in [(a as usize, b, fa), (b as usize, a, fb)] {
        SOCKETS[slot] = EMPTY_SOCKET;
        SOCKETS[slot].state = SOCK_CONNECTED;
        SOCKETS[slot].nonblock = nonblock as u8;
        SOCKETS[slot].peer_idx = peer;
        SOCKETS[slot].guest_fd = fd as i32;
        set_sock_kind(slot, 1, 1);
        fd_used(vm, fd as usize);
        vm.fd_table[fd as usize] = FdEntry {
            fd_type: FD_TYPE_SOCKET,
            host_fd: slot as i32,
            dev: 0,
            _reserved: 0,
            flags: if nonblock { O_NONBLOCK } else { 0 },
            fd_flags: if cloexec { FD_CLOEXEC } else { 0 },
        };
    }
    mem::write_u32(vm.ram_base, sv, fa as u32);
    mem::write_u32(vm.ram_base, sv + 4, fb as u32);
    0
}

unsafe fn sys_bind(vm: &mut Vm, fd: i32, addr: u64, _addrlen: u32) -> i64 {
    let slot = get_socket_slot(vm, fd);
    if slot < 0 {
        return not_a_socket(vm, fd);
    }
    let slot = slot as usize;

    // Read sockaddr_in: family(2) + port(2, big-endian) + addr(4)
    let port_be = mem::read_u16(vm.ram_base, addr + 2);
    let port = ((port_be >> 8) & 0xFF) | ((port_be & 0xFF) << 8); // swap bytes

    // A port another socket is listening on is taken (SO_REUSEADDR only
    // covers sockets that aren't listening, which this model doesn't keep).
    if port != 0 {
        let other = find_listener(port);
        if other >= 0 && other as usize != slot {
            return -98; // EADDRINUSE
        }
    }
    SOCKETS[slot].local_port = port;
    SOCKETS[slot].state = SOCK_BOUND;
    0
}

unsafe fn sys_listen(vm: &mut Vm, fd: i32, _backlog: i32) -> i64 {
    let slot = get_socket_slot(vm, fd);
    if slot < 0 {
        return not_a_socket(vm, fd);
    }

    SOCKETS[slot as usize].state = SOCK_LISTENING;
    0
}

unsafe fn sys_connect(vm: &mut Vm, fd: i32, addr: u64, _addrlen: u32) -> i64 {
    let slot = get_socket_slot(vm, fd);
    if slot < 0 {
        return not_a_socket(vm, fd);
    }
    let slot = slot as usize;

    // Read target port from sockaddr_in
    let port_be = mem::read_u16(vm.ram_base, addr + 2);
    let port = ((port_be >> 8) & 0xFF) | ((port_be & 0xFF) << 8);

    // Find a listening socket on this port
    let listener = find_listener(port);
    if listener < 0 {
        return ECONNREFUSED;
    }
    let listener = listener as usize;
    // Backlog full: refuse rather than overwrite a pending connection.
    if SOCKETS[listener].accept_tail.wrapping_sub(SOCKETS[listener].accept_head) as usize >= ACCEPT_QUEUE_SIZE {
        return ECONNREFUSED;
    }

    // Create a server-side socket for this connection
    let server_slot = find_free_socket();
    if server_slot < 0 {
        return ENOMEM;
    }
    let server_slot = server_slot as usize;

    // Initialize server-side socket (no guest FD yet — accept4 assigns it)
    SOCKETS[server_slot] = EMPTY_SOCKET;
    SOCKETS[server_slot].state = SOCK_CONNECTED;
    SOCKETS[server_slot].peer_idx = slot as i32;
    SOCKETS[server_slot].local_port = port;
    SOCKETS[server_slot].guest_fd = -1;

    // Connect client to server
    SOCKETS[slot].state = SOCK_CONNECTED;
    SOCKETS[slot].peer_idx = server_slot as i32;

    // Add server-side socket to listener's accept queue
    let tail = SOCKETS[listener].accept_tail as usize;
    SOCKETS[listener].accept_queue[tail % ACCEPT_QUEUE_SIZE] = server_slot as i32;
    SOCKETS[listener].accept_tail += 1;

    // Wake epoll-waiting threads so they can see the new connection
    wake_epoll_threads(vm);

    // Non-blocking: return EINPROGRESS (libuv expects this for async connect)
    if SOCKETS[slot].nonblock != 0 {
        return EINPROGRESS;
    }
    0
}

unsafe fn sys_accept4(vm: &mut Vm, fd: i32, addr: u64, addrlen: u64, flags: i32) -> i64 {
    let slot = get_socket_slot(vm, fd);
    if slot < 0 {
        return not_a_socket(vm, fd);
    }
    let slot = slot as usize;

    if SOCKETS[slot].state != SOCK_LISTENING {
        return EINVAL;
    }

    // Check accept queue
    if SOCKETS[slot].accept_head >= SOCKETS[slot].accept_tail {
        return EAGAIN; // no pending connections
    }

    // Pop from accept queue
    let head = SOCKETS[slot].accept_head as usize;
    let server_sock_idx = SOCKETS[slot].accept_queue[head % ACCEPT_QUEUE_SIZE] as usize;
    SOCKETS[slot].accept_head += 1;

    // Allocate guest FD for the accepted socket
    let new_fd = find_free_fd(vm);
    if new_fd < 0 {
        return new_fd as i64;
    }

    let nonblock = (flags & 0x800) != 0; // SOCK_NONBLOCK
    SOCKETS[server_sock_idx].guest_fd = new_fd;
    SOCKETS[server_sock_idx].nonblock = if nonblock { 1 } else { 0 };

    fd_used(vm, new_fd as usize);
    vm.fd_table[new_fd as usize].fd_type = FD_TYPE_SOCKET;
    vm.fd_table[new_fd as usize].host_fd = server_sock_idx as i32;
    vm.fd_table[new_fd as usize].flags = if nonblock { 0x800 } else { 0 };
    vm.fd_table[new_fd as usize].fd_flags = if flags & O_CLOEXEC != 0 { FD_CLOEXEC } else { 0 };

    // Write peer address if requested
    if addr != 0 {
        mem::write_u16(vm.ram_base, addr, 2); // AF_INET
        let port = SOCKETS[server_sock_idx].local_port;
        let port_be = ((port >> 8) & 0xFF) | ((port & 0xFF) << 8);
        mem::write_u16(vm.ram_base, addr + 2, port_be);
        mem::write_u32(vm.ram_base, addr + 4, 0x0100007Fu32); // 127.0.0.1 in network byte order
        mem::write_u64(vm.ram_base, addr + 8, 0); // sin_zero
        if addrlen != 0 {
            mem::write_u32(vm.ram_base, addrlen, 16);
        }
    }

    new_fd as i64
}

unsafe fn sys_getsockname(vm: &mut Vm, fd: i32, addr: u64, addrlen: u64) -> i64 {
    let slot = get_socket_slot(vm, fd);
    if slot < 0 {
        return not_a_socket(vm, fd);
    }
    let slot = slot as usize;

    if addr != 0 {
        mem::write_u16(vm.ram_base, addr, 2); // AF_INET
        let port = SOCKETS[slot].local_port;
        let port_be = ((port >> 8) & 0xFF) | ((port & 0xFF) << 8);
        mem::write_u16(vm.ram_base, addr + 2, port_be);
        mem::write_u32(vm.ram_base, addr + 4, 0x0100007Fu32); // 127.0.0.1
        mem::write_u64(vm.ram_base, addr + 8, 0);
    }
    if addrlen != 0 {
        mem::write_u32(vm.ram_base, addrlen, 16);
    }
    0
}

unsafe fn sys_getpeername(vm: &mut Vm, fd: i32, addr: u64, addrlen: u64) -> i64 {
    let slot = get_socket_slot(vm, fd);
    if slot < 0 {
        return not_a_socket(vm, fd);
    }
    let slot = slot as usize;

    if SOCKETS[slot].state != SOCK_CONNECTED {
        return ENOTCONN;
    }

    if addr != 0 {
        let peer = SOCKETS[slot].peer_idx as usize;
        let port = if peer < MAX_SOCKETS { SOCKETS[peer].local_port } else { 0 };
        mem::write_u16(vm.ram_base, addr, 2);
        let port_be = ((port >> 8) & 0xFF) | ((port & 0xFF) << 8);
        mem::write_u16(vm.ram_base, addr + 2, port_be);
        mem::write_u32(vm.ram_base, addr + 4, 0x0100007Fu32);
        mem::write_u64(vm.ram_base, addr + 8, 0);
    }
    if addrlen != 0 {
        mem::write_u32(vm.ram_base, addrlen, 16);
    }
    0
}

unsafe fn sys_getsockopt(vm: &mut Vm, fd: i32, level: i32, optname: i32, optval: u64, optlen: u64) -> i64 {
    let slot = get_socket_slot(vm, fd);
    if slot < 0 {
        return not_a_socket(vm, fd);
    }

    let slot = slot as usize;
    // SOL_SOCKET (1) options this model knows; others (and IPPROTO_TCP
    // options such as TCP_NODELAY) report 0, as before.
    let v: u32 = if level == 1 {
        match optname {
            3 => sock_type_of(slot) as u32,                       // SO_TYPE
            4 => 0,                                               // SO_ERROR: connects succeed or fail synchronously
            7 | 8 => SOCK_BUF_SIZE as u32,                        // SO_SNDBUF / SO_RCVBUF
            30 => (SOCKETS[slot].state == SOCK_LISTENING) as u32, // SO_ACCEPTCONN
            38 => match (sock_domain_of(slot), sock_type_of(slot)) {
                (1, _) => 0,
                (_, 2) => 17,                                     // SO_PROTOCOL: UDP
                _ => 6,                                           //              TCP
            },
            39 => sock_domain_of(slot) as u32,                    // SO_DOMAIN
            _ => 0,
        }
    } else {
        0
    };
    if optval != 0 {
        if !mem::user_writable(optval, 4) {
            return EFAULT;
        }
        mem::write_u32(vm.ram_base, optval, v);
    }
    if optlen != 0 {
        mem::write_u32(vm.ram_base, optlen, 4);
    }
    0
}

unsafe fn sys_shutdown(vm: &mut Vm, fd: i32, _how: i32) -> i64 {
    let slot = get_socket_slot(vm, fd);
    if slot < 0 {
        return not_a_socket(vm, fd);
    }
    SOCKETS[slot as usize].state = SOCK_SHUTDOWN;
    // Wake epoll threads so peer sees the shutdown
    wake_epoll_threads(vm);
    0
}

/// sendmsg / recvmsg(fd, msghdr, flags) on a socket: the iovecs in turn, as
/// writev / readv do (a receive stops at a short read). No ancillary data:
/// passing fds (SCM_RIGHTS) isn't supported, EOPNOTSUPP. A receive reports
/// no source address, no control data and no flags.
unsafe fn sys_msg(vm: &mut Vm, fd: i32, msg: u64, send: bool) -> i64 {
    // struct msghdr { name; u32 namelen; iov; u64 iovlen; control; u64 controllen; i32 flags; }
    if !mem::user_readable(msg, 56) {
        return EFAULT;
    }
    if get_socket_slot(vm, fd) < 0 {
        return not_a_socket(vm, fd);
    }
    let iov = mem::read_u64(vm.ram_base, msg + 16);
    let iovlen = mem::read_u64(vm.ram_base, msg + 24);
    if iovlen > IOV_MAX as u64 {
        return -90; // EMSGSIZE
    }
    if !mem::user_readable(iov, iovlen * 16) {
        return EFAULT;
    }
    if send && mem::read_u64(vm.ram_base, msg + 40) != 0 {
        return -95; // EOPNOTSUPP: ancillary data
    }
    if !send {
        // Set up front: a receive that parks completes as a plain read.
        mem::write_u32(vm.ram_base, msg + 8, 0); // msg_namelen
        mem::write_u64(vm.ram_base, msg + 40, 0); // msg_controllen
        mem::write_u32(vm.ram_base, msg + 48, 0); // msg_flags
    }
    let mut total: i64 = 0;
    let mut i = 0u64;
    while i < iovlen {
        let base = mem::read_u64(vm.ram_base, iov + i * 16);
        let len = mem::read_u64(vm.ram_base, iov + i * 16 + 8) as u32;
        // A later buffer is read only if data is there (a wait would lose what we have).
        if !send && total > 0 && fd_readiness(vm, fd) & EPOLLIN == 0 {
            break;
        }
        if len > 0 {
            let r = if send { sock_write(vm, fd, base, len) } else { sock_read(vm, fd, base, len) };
            if r < 0 || vm.status == STATUS_FS_PENDING {
                if total > 0 && r < 0 {
                    break;
                }
                return if r < 0 { r } else { total + r };
            }
            total += r;
            if !send && (r as u32) < len {
                break; // a stream receive returns what's there
            }
        }
        i += 1;
    }
    total
}

unsafe fn sys_sendto(vm: &mut Vm, fd: i32, buf: u64, count: u32, _flags: i32) -> i64 {
    sock_write(vm, fd, buf, count)
}

unsafe fn sys_recvfrom(vm: &mut Vm, fd: i32, buf: u64, count: u32, _flags: i32) -> i64 {
    sock_read(vm, fd, buf, count)
}

/// Read from socket recv buffer
unsafe fn sock_read(vm: &mut Vm, fd: i32, buf: u64, count: u32) -> i64 {
    let slot = get_socket_slot(vm, fd);
    if slot < 0 {
        return not_a_socket(vm, fd);
    }
    let slot = slot as usize;

    if SOCKETS[slot].state != SOCK_CONNECTED && SOCKETS[slot].state != SOCK_SHUTDOWN {
        return ENOTCONN;
    }

    let available = (SOCKETS[slot].recv_tail - SOCKETS[slot].recv_head) as usize;
    if available == 0 {
        // Check if peer has closed
        let peer = SOCKETS[slot].peer_idx;
        if peer < 0 || (peer as usize) >= MAX_SOCKETS
            || SOCKETS[peer as usize].state == SOCK_FREE
            || SOCKETS[peer as usize].state == SOCK_SHUTDOWN
        {
            return 0; // EOF
        }
        if vm.fd_table[fd as usize].flags & 0x800 != 0 {
            return EAGAIN;
        }
        // Blocking socket, peer still open, nothing buffered: park (FS_PENDING)
        // until data or EOF — the host re-attempts via vm_io_retry. It used to
        // return 0, which reads as EOF: a request streamed in chunks was cut
        // at the first one.
        vm.fs_request.syscall_nr = SYS_READ as i32;
        vm.fs_request.fd = fd;
        vm.fs_request.buf_ptr = buf as u32;
        vm.fs_request.buf_len = count;
        vm.status = STATUS_FS_PENDING;
        return 0;
    }

    let to_read = if (count as usize) < available { count as usize } else { available };
    let head = SOCKETS[slot].recv_head as usize;
    let mut i = 0;
    while i < to_read {
        let idx = (head + i) % SOCK_BUF_SIZE;
        mem::write_u8(vm.ram_base, buf + i as u64, SOCKETS[slot].recv_buf[idx]);
        i += 1;
    }
    SOCKETS[slot].recv_head += to_read as u32;
    to_read as i64
}

/// Write to peer's recv buffer
unsafe fn sock_write(vm: &mut Vm, fd: i32, buf: u64, count: u32) -> i64 {
    let slot = get_socket_slot(vm, fd);
    if slot < 0 {
        return not_a_socket(vm, fd);
    }
    let slot = slot as usize;

    if SOCKETS[slot].state != SOCK_CONNECTED {
        return ENOTCONN;
    }

    let peer = SOCKETS[slot].peer_idx;
    if peer < 0 || (peer as usize) >= MAX_SOCKETS {
        return ENOTCONN;
    }
    let peer = peer as usize;

    let used = (SOCKETS[peer].recv_tail - SOCKETS[peer].recv_head) as usize;
    let space = SOCK_BUF_SIZE - used;
    if space == 0 {
        if vm.fd_table[fd as usize].flags & 0x800 != 0 {
            return EAGAIN;
        }
        return EAGAIN; // buffer full
    }

    let to_write = if (count as usize) < space { count as usize } else { space };
    let tail = SOCKETS[peer].recv_tail as usize;
    let mut i = 0;
    while i < to_write {
        let idx = (tail + i) % SOCK_BUF_SIZE;
        SOCKETS[peer].recv_buf[idx] = mem::read_u8(vm.ram_base, buf + i as u64);
        i += 1;
    }
    SOCKETS[peer].recv_tail += to_write as u32;

    // Wake epoll-waiting threads so they can see the new data
    wake_epoll_threads(vm);

    to_write as i64
}

/// capget(header_ptr, data_ptr) — return root capabilities
unsafe fn sys_capget(vm: &mut Vm, header: u64, data: u64) -> i64 {
    // struct __user_cap_header_struct { __u32 version; int pid; }
    // Version 3 (VFS_CAP_REVISION_2): _LINUX_CAPABILITY_VERSION_3 = 0x20080522
    if header != 0 {
        mem::write_u32(vm.ram_base, header, 0x20080522); // version
        // pid stays as-is
    }
    // struct __user_cap_data_struct { __u32 effective; __u32 permitted; __u32 inheritable; }
    // Version 3 has 2 data structs (64-bit capability sets)
    if data != 0 {
        // Grant all capabilities (running as root)
        mem::write_u32(vm.ram_base, data, 0xFFFFFFFF);      // effective[0]
        mem::write_u32(vm.ram_base, data + 4, 0xFFFFFFFF);   // permitted[0]
        mem::write_u32(vm.ram_base, data + 8, 0);             // inheritable[0]
        mem::write_u32(vm.ram_base, data + 12, 0xFFFFFFFF);   // effective[1]
        mem::write_u32(vm.ram_base, data + 16, 0xFFFFFFFF);   // permitted[1]
        mem::write_u32(vm.ram_base, data + 20, 0);             // inheritable[1]
    }
    0
}

// ============================================================
// Virtual Server — inject HTTP connections from JS host
// ============================================================

/// Inject a TCP connection to a listening socket on `port`.
/// `req_ptr` points to raw HTTP request bytes in WASM linear memory.
/// Returns a connection ID (client socket index) for reading the response,
/// or -1 on error.
pub unsafe fn inject_connection(vm: &mut Vm, port: u16, req_ptr: u32, req_len: u32) -> i32 {
    // Find the listening socket on this port
    let mut listen_idx: i32 = -1;
    let mut i = 0;
    while i < MAX_SOCKETS {
        if SOCKETS[i].state == SOCK_LISTENING && SOCKETS[i].local_port == port {
            listen_idx = i as i32;
            break;
        }
        i += 1;
    }
    if listen_idx < 0 {
        return -1; // no server listening on this port
    }
    // A full accept backlog refuses the connection (ECONNREFUSED) instead of
    // overwriting a queued one.
    let lq = listen_idx as usize;
    if SOCKETS[lq].accept_tail.wrapping_sub(SOCKETS[lq].accept_head) as usize >= ACCEPT_QUEUE_SIZE {
        return -3;
    }

    // Allocate server-side socket (what accept() returns to the server)
    let server_idx = find_free_socket();
    if server_idx < 0 {
        return -2; // out of socket slots
    }
    let si = server_idx as usize;

    // Mark as non-FREE so the next find_free_socket() won't return the same slot
    SOCKETS[si].state = SOCK_CONNECTED;

    // Allocate client-side socket (our virtual client, for collecting the response)
    let client_idx = find_free_socket();
    if client_idx < 0 {
        SOCKETS[si].state = SOCK_FREE;
        return -2;
    }
    let ci = client_idx as usize;

    // Set up the connected pair
    SOCKETS[si].state = SOCK_CONNECTED;
    SOCKETS[si].peer_idx = client_idx;
    SOCKETS[si].local_port = port;
    SOCKETS[si].guest_fd = -1; // assigned by accept4

    SOCKETS[ci].state = SOCK_CONNECTED;
    SOCKETS[ci].peer_idx = server_idx;
    SOCKETS[ci].local_port = 0;
    SOCKETS[ci].guest_fd = -1;
    SOCKETS[ci].recv_head = 0;
    SOCKETS[ci].recv_tail = 0;
    SOCKETS[ci]._pad[0] = HOST_CONN;
    SOCKETS[si]._pad[0] = 0;

    // Write the first part of the request into the server-side recv buffer
    // (what the server reads after accept()); the host streams the rest with
    // conn_write as the server drains it.
    let len = if (req_len as usize) < SOCK_BUF_SIZE { req_len as usize } else { SOCK_BUF_SIZE };
    let src = req_ptr as *const u8;
    let mut j = 0;
    while j < len {
        SOCKETS[si].recv_buf[j] = *src.add(j);
        j += 1;
    }
    SOCKETS[si].recv_head = 0;
    SOCKETS[si].recv_tail = len as u32;

    // Push server_idx onto the listening socket's accept queue
    let li = listen_idx as usize;
    let qt = (SOCKETS[li].accept_tail as usize) % ACCEPT_QUEUE_SIZE;
    SOCKETS[li].accept_queue[qt] = server_idx;
    SOCKETS[li].accept_tail += 1;

    // Wake any thread blocked in epoll_pwait so it picks up the new connection
    wake_epoll_threads(vm);

    client_idx // return client socket index as connection ID
}

/// Read response bytes from a virtual connection.
/// `conn_id` is the value returned by `inject_connection`.
/// Copies response data from client-side recv buffer into `dst_ptr` in WASM memory.
/// Returns bytes copied, 0 if nothing yet, -1 if connection closed (response complete).
pub unsafe fn read_response(conn_id: i32, dst_ptr: u32, dst_len: u32) -> i32 {
    if conn_id < 0 || (conn_id as usize) >= MAX_SOCKETS {
        return -1;
    }
    let ci = conn_id as usize;
    if SOCKETS[ci].state == SOCK_FREE {
        return -1;
    }

    let available = (SOCKETS[ci].recv_tail - SOCKETS[ci].recv_head) as usize;
    if available == 0 {
        // Check if server has closed its end (response complete)
        let peer = SOCKETS[ci].peer_idx;
        if peer < 0 || (peer as usize) >= MAX_SOCKETS
            || SOCKETS[peer as usize].state == SOCK_FREE
            || SOCKETS[peer as usize].state == SOCK_SHUTDOWN
        {
            return -1; // done
        }
        return 0; // still waiting
    }

    let to_read = if (dst_len as usize) < available { dst_len as usize } else { available };
    let head = SOCKETS[ci].recv_head as usize;
    let dst = dst_ptr as *mut u8;
    let mut j = 0;
    while j < to_read {
        let idx = (head + j) % SOCK_BUF_SIZE;
        *dst.add(j) = SOCKETS[ci].recv_buf[idx];
        j += 1;
    }
    SOCKETS[ci].recv_head += to_read as u32;
    to_read as i32
}

/// Close the client side of a virtual connection and free both socket slots.
pub unsafe fn close_connection(conn_id: i32) {
    if conn_id < 0 || (conn_id as usize) >= MAX_SOCKETS {
        return;
    }
    let ci = conn_id as usize;
    if SOCKETS[ci].state == SOCK_FREE {
        return;
    }
    let peer = SOCKETS[ci].peer_idx;
    let peer_alive = peer >= 0 && (peer as usize) < MAX_SOCKETS
        && SOCKETS[peer as usize].state != SOCK_FREE
        && SOCKETS[peer as usize].peer_idx == ci as i32;
    if !peer_alive {
        // The guest already closed its side: nothing references this slot.
        free_socket_slot(ci);
        return;
    }
    // The guest's side is still open: it sees EOF/EPOLLHUP; the slot is freed
    // when the guest closes it (drop_fd_local).
    SOCKETS[ci].state = SOCK_SHUTDOWN;
    if SOCKETS[peer as usize].state == SOCK_CONNECTED {
        SOCKETS[peer as usize].state = SOCK_SHUTDOWN;
    }
}

/// Stream more request bytes into an injected connection (the server-side
/// recv ring), as much as fits. Returns bytes accepted (0 = full, try later)
/// or -1 if the connection is gone.
pub unsafe fn conn_write(vm: &mut Vm, conn_id: i32, src_ptr: u32, len: u32) -> i32 {
    if conn_id < 0 || (conn_id as usize) >= MAX_SOCKETS {
        return -1;
    }
    let ci = conn_id as usize;
    let peer = SOCKETS[ci].peer_idx;
    if SOCKETS[ci].state != SOCK_CONNECTED || peer < 0 || (peer as usize) >= MAX_SOCKETS {
        return -1;
    }
    let si = peer as usize;
    if SOCKETS[si].state == SOCK_FREE || SOCKETS[si].peer_idx != ci as i32 {
        return -1;
    }
    let used = SOCKETS[si].recv_tail.wrapping_sub(SOCKETS[si].recv_head) as usize;
    let space = SOCK_BUF_SIZE - used.min(SOCK_BUF_SIZE);
    let n = if (len as usize) < space { len as usize } else { space };
    let tail = SOCKETS[si].recv_tail as usize;
    let src = src_ptr as *const u8;
    let mut j = 0;
    while j < n {
        SOCKETS[si].recv_buf[(tail + j) % SOCK_BUF_SIZE] = *src.add(j);
        j += 1;
    }
    SOCKETS[si].recv_tail = SOCKETS[si].recv_tail.wrapping_add(n as u32);
    if n > 0 {
        wake_epoll_threads(vm);
    }
    n as i32
}
