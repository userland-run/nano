// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

use core::sync::atomic::AtomicI32;

// VM status codes
pub const STATUS_OK: i32 = 0;
pub const STATUS_FAULT: i32 = 3;
pub const STATUS_FS_PENDING: i32 = 6;
pub const STATUS_EPOLL_BLOCKED: i32 = 7;
pub const STATUS_RUNNING: i32 = 18;

// FD types
pub const FD_TYPE_NONE: i32 = 0;
pub const FD_TYPE_STDIN: i32 = 1;
pub const FD_TYPE_STDOUT: i32 = 2;
pub const FD_TYPE_STDERR: i32 = 3;
pub const FD_TYPE_FILE: i32 = 4;
pub const FD_TYPE_DIR: i32 = 5;
pub const FD_TYPE_PIPE: i32 = 6;
pub const FD_TYPE_EPOLL: i32 = 7;
pub const FD_TYPE_EVENTFD: i32 = 8;
// 9 is unused (it was a /dev/null type nothing set: /dev/null is a FILE fd
// with FdEntry::dev = FD_DEV_NULL).
pub const FD_TYPE_SOCKET: i32 = 10;
pub const FD_TYPE_TIMERFD: i32 = 11;

// Page size
pub const PAGE_SIZE: u64 = 4096;
pub const PAGE_MASK: u64 = !(PAGE_SIZE - 1);

/// Version of the host ↔ wasm ABI: the Vm struct layout (generated into
/// runners/riscv/host/vm-layout.generated.mjs), the FS_PENDING protocol, and
/// the import/export set. Bump on any incompatible change; the host refuses a
/// wasm whose `vm_abi_version()` differs from the one it was generated for.
pub const VM_ABI_VERSION: u32 = 2;

/// Guest fd slots: the RLIMIT_NOFILE prlimit64 reports (Linux's default soft limit).
pub const MAX_FDS: usize = 1024;

/// Bytes for the NUL-terminated cwd (PATH_MAX).
pub const CWD_SIZE: usize = 4096;

/// FD_CLOEXEC bit in FdEntry::fd_flags (per-descriptor, not shared by dups).
pub const FD_CLOEXEC: i32 = 1;

/// File descriptor entry (24 bytes)
///
/// For FILE/DIR fds the authoritative file offset and open (status) flags live
/// on the host's shared open-file description (MemFS.openFiles[host_fd]), which
/// dup/dup3/F_DUPFD and fork share — so `cmd >f 2>&1` appends instead of
/// overwriting. `flags` keeps a per-process copy of the status flags for
/// F_GETFL. `dev` marks a FILE fd open on a device whose reads and writes are
/// answered here, without the host (FD_DEV_*; the host sets it at open, and
/// dup/fork/exec carry it with the entry); 0 forwards them as for any file.
#[repr(C)]
#[derive(Copy, Clone)]
pub struct FdEntry {
    pub fd_type: i32,     // 0
    pub host_fd: i32,     // 4
    pub dev: i32,         // 8: FD_DEV_* (FILE fds), else 0
    pub _reserved: i32,   // 12
    pub flags: i32,       // 16: open/status flags (O_APPEND, O_NONBLOCK, …)
    pub fd_flags: i32,    // 20: descriptor flags (FD_CLOEXEC)
}

/// FdEntry::dev: /dev/null (reads are EOF, writes are discarded).
pub const FD_DEV_NULL: i32 = 1;
/// FdEntry::dev: /dev/zero (reads fill with zeros, writes are discarded).
pub const FD_DEV_ZERO: i32 = 2;
/// FdEntry::dev: /dev/urandom or /dev/random (reads fill with CSPRNG bytes, writes are discarded).
pub const FD_DEV_RANDOM: i32 = 3;

/// FS request block (40 bytes)
///
/// A request's paths (NUL-terminated, up to PATH_MAX = 4096) are in static
/// buffers exposed via vm_fs_path_ptr()/vm_fs_path2_ptr(); a path that does not
/// fit fails with ENAMETOOLONG instead of being silently truncated. (ABI 1 also
/// kept 255-byte copies here, for hosts that predate those exports.)
#[repr(C)]
pub struct FsRequest {
    pub syscall_nr: i32,      // 0
    pub fd: i32,              // 4
    pub arg1: i64,            // 8
    pub arg2: i64,            // 16
    pub arg3: i64,            // 24
    pub buf_ptr: u32,         // 32
    pub buf_len: u32,         // 36
}

/// FS response block (24 bytes)
#[repr(C)]
pub struct FsResponse {
    pub result: i64,          // 0
    pub error: i32,           // 8
    pub _pad: i32,            // 12
    pub data_len: u32,        // 16
    pub _pad2: u32,           // 20
}

/// The Vm struct (ABI 2): one guest process's CPU and kernel-side state, shared
/// with the JS host. `#[repr(C)]`; the host takes every offset from the
/// generated runners/riscv/host/vm-layout.generated.mjs, never a literal.
///
/// Layout, in order: CPU state (x, pc, f, fcsr, status, exit, budget, fault
/// info); brk / pid / stack; fd_table[MAX_FDS]; the FS request / response
/// blocks; mmap frontier; signals; TLS / thread bookkeeping; tty / termios;
/// cwd[CWD_SIZE]; run state; RAM pointers; the thread area (16 thread CPU
/// slots). ABI 2 grew the fd table (64 → 1024) and the cwd (256 → 4096) and
/// dropped ABI 1's dead fields: the reserved mmap table, the debug pc ring,
/// fd_count / fd_configs and FsRequest's legacy path copies.
#[repr(C)]
pub struct Vm {
    // === CPU state ===
    pub x: [u64; 32],            // integer registers (x0 hardwired to 0)
    pub pc: u64,                 // program counter
    pub f: [u64; 32],            // FP registers (as f64 bits)
    pub fcsr: u32,               // FP control/status register
    pub _fp_pad: u32,
    pub status: i32,             // VM status code
    pub exit_code: i32,          // process exit code
    pub insn_budget: i32,        // budget the last vm_step left unused when it stopped early (a syscall for the host, a fault); 0 when it ran out
    pub _budget_pad: i32,
    pub fault_pc: u64,
    pub fault_addr: u64,

    // === brk / process / stack ===
    pub brk_start: u64,          // init: u64::MAX sentinel
    pub brk_current: u64,        // init: 0
    pub pid: i32,                // init: 1 — set by the host after fork
    pub ppid: i32,               // init: 0
    pub stack_limit: u64,

    // === FD table ===
    pub fd_table: [FdEntry; MAX_FDS],

    // === FS request/response ===
    pub fs_request: FsRequest,
    pub fs_response: FsResponse,

    pub mmap_next_addr: u64,

    // === Signal state ===
    pub sig_mask: u64,           // 3320..3328
    pub sig_pending: u64,        // 3328..3336
    pub sigaltstack_sp: u64,     // 3336..3344
    pub sigaltstack_size: u64,   // 3344..3352
    pub sigaltstack_flags: i32,  // 3352..3356
    pub _sig_pad: i32,           // 3356..3360

    // === TLS (offset 3360) ===
    pub tls_base: u64,           // 3360..3368
    pub clear_child_tid: u64,    // 3368..3376

    // === Thread/pipe/eventfd state (offset 3376) ===
    pub parent_vm: u32,          // 3376..3380
    pub thread_count: i32,       // 3380..3384
    pub pipe_read_fd: i32,       // 3384..3388
    pub pipe_write_fd: i32,      // 3388..3392
    pub eventfd_val: u32,        // 3392..3396
    pub shared_efd: AtomicI32,   // 3396..3400

    // === Per-thread state (offset 3440..3632 = 192 bytes) ===
    pub thread_tids: [i32; 16],   // 3440..3504 - TID per thread slot
    pub thread_ctids: [u64; 16],  // 3504..3632 - clear_child_tid per thread slot

    // === TTY / termios state (offset 3632..3680 = 48 bytes, carved from the
    // pre-CWD pad; opt-in — tty_enabled stays 0 for batch/node runs so isatty
    // remains false). Keeps CWD at 3680. ===
    pub tty_enabled: u8,         // 3632: 0 = not a tty (ioctls return ENOTTY)
    pub _tty_pad0: u8,           // 3633
    pub ws_row: u16,             // 3634: window size — rows
    pub ws_col: u16,             // 3636: window size — cols
    pub _tty_pad1: u16,          // 3638 (align termios flags to 3640)
    pub c_iflag: u32,            // 3640: termios input flags
    pub c_oflag: u32,            // 3644: termios output flags
    pub c_cflag: u32,            // 3648: termios control flags
    pub c_lflag: u32,            // 3652: termios local flags (ICANON/ECHO/ISIG)
    pub c_cc: [u8; 19],          // 3656..3675: control chars (VINTR, VMIN, …)
    pub c_line: u8,              // 3675: line discipline
    pub _pre_cwd_pad: [u8; 4],   // 3676..3680

    // === Current working directory (NUL-terminated) ===
    pub cwd: [u8; CWD_SIZE],

    // === Run state (offset 3936) ===
    pub tid: i32,                // 3936..3940 (init: 1)
    pub _tid_extra: i32,         // 3940..3944 (init: 1)
    /// Terminating signal (0 = exited normally). Set with exit_code = 128+sig
    /// when a fault (SIGILL/SIGTRAP/…) or a default-action signal ends the guest.
    pub term_sig: i32,           // 3944..3948 (init: 0)
    pub page0_unmapped: i32,     // 3948..3952: 1 = the image leaves page 0 unmapped (null derefs fault)
    pub run_status: i32,         // 3952..3956 (init: STATUS_RUNNING = 18)
    /// One past the highest fd this process has ever opened (only raised,
    /// except where the host rewrites the whole table and re-derives it:
    /// _fdHwmRecompute): every fd_table entry at or above it is empty,
    /// so the host's fd-table scans (pipe reader/writer counts, description
    /// refcounts) stop here instead of walking all MAX_FDS entries. Raised by
    /// fd_used() at every Rust site that fills an entry, and by the host's
    /// _fdWrite; copied with the Vm by fork and snapshots. 0 = unknown (an
    /// older build): scan everything.
    pub fd_hwm: i32,             // 3956..3960

    // === RAM pointers (offset 3960, 12 bytes) ===
    pub ram_base: u32,           // 3960..3964
    pub ram_size: u32,           // 3964..3968
    pub heap_ptr: u32,           // 3968..3972

    // === Thread area (offset 3972, 8704 bytes) ===
    /// Contains per-thread CPU state slots (544 bytes each × 16 slots).
    /// Initialized to zero by vm_create.
    pub thread_area: [u8; 8708], // 3972..12680 (16 slots × 544 + 4 padding)
}

// Compile-time size verification
/// sizeof(Vm) in ABI 2 (vm_struct_size(); VM_STRUCT_SIZE in the generated layout).
pub const VM_SIZE: usize = 38400;
const _: () = assert!(core::mem::size_of::<Vm>() == VM_SIZE);

#[cfg(test)]
mod tests {
    // The Vm layout is a contract with the JS host, which takes every offset
    // from the generated vm-layout.generated.mjs (layout_gen below keeps it
    // current). These tests lock ABI 2's shape so a struct change is a
    // deliberate ABI bump, never a silent drift. test/feature-map.json maps
    // `types::tests::` to the registry feature emulator.types.layout.
    use super::*;
    use core::mem::{offset_of, size_of};

    #[test]
    fn vm_size_is_locked() {
        assert_eq!(VM_ABI_VERSION, 2, "a layout change needs an ABI bump (and this test updated)");
        assert_eq!(size_of::<Vm>(), 38400);
    }

    #[test]
    fn abi2_layout() {
        // The CPU head is unchanged from ABI 1.
        assert_eq!(offset_of!(Vm, x), 0);
        assert_eq!(offset_of!(Vm, pc), 256);
        assert_eq!(offset_of!(Vm, status), 528);
        assert_eq!(offset_of!(Vm, brk_current), 568);
        // MAX_FDS (1024) fd slots right after the stack limit, then the FS blocks.
        assert_eq!(offset_of!(Vm, fd_table), 592);
        assert_eq!(offset_of!(Vm, fs_request), 592 + MAX_FDS * 24);
        assert_eq!(size_of::<FdEntry>(), 24);
        assert_eq!(offset_of!(FdEntry, dev), 8);
        assert_eq!(offset_of!(FdEntry, flags), 16);
        assert_eq!(offset_of!(FdEntry, fd_flags), 20);
        assert_eq!(size_of::<FsRequest>(), 40);
        // A PATH_MAX cwd.
        assert_eq!(size_of::<[u8; CWD_SIZE]>(), 4096);
        assert_eq!(offset_of!(Vm, cwd), 25560);
        assert_eq!(offset_of!(Vm, thread_area), 29692);
    }

    #[test]
    fn a0_and_sp_register_offsets() {
        // a0 = x[10] @ +80, sp = x[2] @ +16 (used by the host to read/write regs)
        assert_eq!(offset_of!(Vm, x) + 10 * 8, 80);
        assert_eq!(offset_of!(Vm, x) + 2 * 8, 16);
    }

}

impl Vm {
    /// Initialize a fresh VM
    pub unsafe fn init(&mut self) {
        // Zero everything
        let ptr = self as *mut Vm as *mut u8;
        core::ptr::write_bytes(ptr, 0, core::mem::size_of::<Vm>());

        // brk_start = u64::MAX (sentinel: "not yet initialized")
        self.brk_start = u64::MAX;

        // Stack limit default (1GB)
        self.stack_limit = 1073741824;

        // Set up standard FD table entries
        self.fd_table[0].fd_type = FD_TYPE_STDIN;
        self.fd_table[0].host_fd = 0;
        self.fd_table[1].fd_type = FD_TYPE_STDOUT;
        self.fd_table[1].host_fd = 1;
        self.fd_table[2].fd_type = FD_TYPE_STDERR;
        self.fd_table[2].host_fd = 2;
        self.fd_hwm = 3;

        // CWD = "/"
        self.cwd[0] = b'/';

        // Thread state
        self.tid = 1;
        self._tid_extra = 0;  // active thread slot = 0 (main)
        self.thread_count = 1; // 1 thread (main)
        self.thread_tids[0] = 1; // main thread TID = 1
        self.pid = 1;
        self.ppid = 0;
        self.run_status = STATUS_RUNNING;
    }
}


// --- generated JS layout (v1.0 WS-6) ---------------------------------------
// `cargo test --lib vm_layout` checks runners/riscv/host/vm-layout.generated.mjs
// against these offsets; `NANO_UPDATE_LAYOUT=1 cargo test --lib vm_layout`
// rewrites it. The hosts import every Vm / FsRequest / FdEntry offset from that
// file instead of hard-coding numbers.
#[cfg(test)]
mod layout_gen {
    use super::*;
    use core::mem::{offset_of, size_of};

    macro_rules! fields {
        ($t:ty; $($f:ident),* $(,)?) => { vec![$((stringify!($f), offset_of!($t, $f))),*] };
    }

    fn table(name: &str, doc: &str, size: usize, fields: Vec<(&str, usize)>) -> String {
        let mut out = format!("/** {doc} */\nexport const {name} = Object.freeze({{\n  size: {size},\n");
        for (f, o) in fields {
            out.push_str(&format!("  {f}: {o},\n"));
        }
        out.push_str("});\n");
        out
    }

    pub fn render() -> String {
        let mut js = String::from(
            "// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL\n\
             // GENERATED from runners/riscv/src/types.rs by\n\
             //   NANO_UPDATE_LAYOUT=1 cargo test --lib vm_layout\n\
             // Do not edit; CI fails if it drifts from the Rust layout.\n\n",
        );
        js.push_str("/** The wasm ABI these offsets belong to: a `nano.wasm` whose `vm_abi_version()` differs has another layout. */\n");
        js.push_str(&format!("export const VM_ABI_VERSION = {VM_ABI_VERSION};\n"));
        js.push_str("/** The size of the Vm struct in bytes (`vm_struct_size()`). */\n");
        js.push_str(&format!("export const VM_STRUCT_SIZE = {};\n", size_of::<Vm>()));
        js.push_str("/** The number of guest fd slots in `VM.fd_table`. */\n");
        js.push_str(&format!("export const MAX_FDS = {MAX_FDS};\n"));
        js.push_str("/** Bytes of `VM.cwd`, the NUL-terminated working directory. */\n");
        js.push_str(&format!("export const CWD_SIZE = {CWD_SIZE};\n\n"));
        js.push_str(&table("VM", "Byte offsets of the Vm struct's fields from the Vm pointer (`vm_create()`), and its `size`.", size_of::<Vm>(), fields!(Vm;
            x, pc, f, fcsr, status, exit_code, insn_budget, fault_pc, fault_addr,
            brk_start, brk_current, pid, ppid, stack_limit, fd_table,
            fs_request, fs_response, mmap_next_addr, sig_mask, sig_pending,
            sigaltstack_sp, sigaltstack_size, sigaltstack_flags, tls_base, clear_child_tid,
            parent_vm, thread_count, pipe_read_fd, pipe_write_fd, eventfd_val, shared_efd,
            thread_tids, thread_ctids, tty_enabled, ws_row, ws_col, c_iflag, c_oflag, c_cflag,
            c_lflag, c_cc, c_line, cwd, tid, term_sig, page0_unmapped, run_status, fd_hwm,
            ram_base, ram_size, heap_ptr, thread_area,
        )));
        js.push('\n');
        js.push_str(&table("FD_ENTRY", "Byte offsets within one `VM.fd_table` entry, and the entry `size`.", size_of::<FdEntry>(), fields!(FdEntry; fd_type, host_fd, dev, flags, fd_flags)));
        js.push('\n');
        js.push_str(&table("FS_REQUEST", "Byte offsets within the FS_PENDING request block (`vm_fs_request_ptr()`), and its `size`.", size_of::<FsRequest>(), fields!(FsRequest; syscall_nr, fd, arg1, arg2, arg3, buf_ptr, buf_len)));
        js.push('\n');
        js.push_str(&table("FS_RESPONSE", "Byte offsets within the FS_PENDING response block, and its `size`.", size_of::<FsResponse>(), fields!(FsResponse; result, error, data_len)));
        js
    }

    #[test]
    fn vm_layout_generated_js_is_current() {
        let want = render();
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/runners/riscv/host/vm-layout.generated.mjs");
        if std::env::var_os("NANO_UPDATE_LAYOUT").is_some() {
            std::fs::write(path, &want).expect("write vm-layout.generated.mjs");
        }
        let have = std::fs::read_to_string(path).unwrap_or_default();
        assert!(have == want, "runners/riscv/host/vm-layout.generated.mjs is stale: run NANO_UPDATE_LAYOUT=1 cargo test --lib vm_layout");
    }
}
