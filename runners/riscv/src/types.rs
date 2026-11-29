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
pub const FD_TYPE_DEVNULL: i32 = 9;
pub const FD_TYPE_SOCKET: i32 = 10;
pub const FD_TYPE_TIMERFD: i32 = 11;

// Page size
pub const PAGE_SIZE: u64 = 4096;
pub const PAGE_MASK: u64 = !(PAGE_SIZE - 1);

// Max file descriptors
/// Version of the host ↔ wasm ABI: the Vm struct layout (generated into
/// runners/riscv/host/vm-layout.generated.mjs), the FS_PENDING protocol, and
/// the import/export set. Bump on any incompatible change; the host refuses a
/// wasm whose `vm_abi_version()` differs from the one it was generated for.
pub const VM_ABI_VERSION: u32 = 1;

pub const MAX_FDS: usize = 64;

// Thread FS request offset within VM struct
pub const THREAD_FS_OFFSET: u32 = 3972;

/// FD_CLOEXEC bit in FdEntry::fd_flags (per-descriptor, not shared by dups).
pub const FD_CLOEXEC: i32 = 1;

/// File descriptor entry (24 bytes)
///
/// For FILE/DIR fds the authoritative file offset and open (status) flags live
/// on the host's shared open-file description (MemFS.openFiles[host_fd]), which
/// dup/dup3/F_DUPFD and fork share — so `cmd >f 2>&1` appends instead of
/// overwriting. `offset` here is unused for those types; `flags` keeps a
/// per-process copy of the status flags for F_GETFL.
#[repr(C)]
#[derive(Copy, Clone)]
pub struct FdEntry {
    pub fd_type: i32,     // 0
    pub host_fd: i32,     // 4
    pub offset: i64,      // 8
    pub flags: i32,       // 16: open/status flags (O_APPEND, O_NONBLOCK, …)
    pub fd_flags: i32,    // 20: descriptor flags (FD_CLOEXEC)
}

/// FS request block (552 bytes)
///
/// `path`/`path2` hold at most 255 bytes and are kept only for older hosts. The
/// full NUL-terminated paths (up to PATH_MAX = 4096) are copied into static
/// buffers exposed via vm_fs_path_ptr()/vm_fs_path2_ptr(); a path that does not
/// fit fails with ENAMETOOLONG instead of being silently truncated.
#[repr(C)]
pub struct FsRequest {
    pub syscall_nr: i32,      // 0
    pub fd: i32,              // 4
    pub arg1: i64,            // 8
    pub arg2: i64,            // 16
    pub arg3: i64,            // 24
    pub buf_ptr: u32,         // 32
    pub buf_len: u32,         // 36
    pub path: [u8; 256],      // 40..296
    pub path2: [u8; 256],     // 296..552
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

/// Main VM struct - 12680 bytes total
/// Offsets match reference nano.wasm binary for JS host compatibility.
///
/// Layout:
///   0..560     CPU state (x, pc, f, fcsr, status, fault info)
///   560..600   brk/stack (brk_start, brk_current, stack_limit)
///   600..2136  fd_table[64] (64 * 24 bytes)
///   2136..2144 fd_count + padding
///   2144..2216 fd_configs (std stream metadata, 3 * 24 bytes)
///   2216..3680 process state (fs_request, fs_response, mmap, signals, tls, misc)
///   3680..3936 cwd[256]
///   3936..3972 run state (tid, run_status, ram_base, ram_size, heap_ptr)
///   3972..12680 thread area (thread FS requests + thread CPU slots)
#[repr(C)]
pub struct Vm {
    // === CPU state (offset 0, 560 bytes) ===
    pub x: [u64; 32],            // 0..256: integer registers (x0 hardwired to 0)
    pub pc: u64,                 // 256..264: program counter
    pub f: [u64; 32],           // 264..520: FP registers (as f64 bits)
    pub fcsr: u32,               // 520..524: FP control/status register
    pub _fp_pad: u32,            // 524..528
    pub status: i32,             // 528..532: VM status code
    pub exit_code: i32,          // 532..536: process exit code
    pub insn_budget: i32,        // 536..540: instructions remaining
    pub _budget_pad: i32,        // 540..544
    pub fault_pc: u64,           // 544..552
    pub fault_addr: u64,         // 552..560

    // === brk/memory (offset 560, 40 bytes) ===
    pub brk_start: u64,          // 560..568 (init: u64::MAX sentinel)
    pub brk_current: u64,        // 568..576 (init: 0)
    pub pid: i32,                // 576..580 (init: 1) — set by the host after fork
    pub ppid: i32,               // 580..584 (init: 0)
    pub _reserved584: u64,       // 584..592
    pub stack_limit: u64,        // 592..600

    // === FD table (offset 600, 1536 bytes) ===
    pub fd_table: [FdEntry; MAX_FDS], // 600..2136 (64 * 24 = 1536)

    // === FD metadata (offset 2136, 8 bytes) ===
    pub fd_count: i32,           // 2136..2140
    pub _fd_pad: i32,            // 2140..2144

    // === Std FD configs (offset 2144, 72 bytes) ===
    pub fd_configs: [FdEntry; 3], // 2144..2216 (stdin/stdout/stderr metadata)

    // === FS request/response (offset 2216) ===
    pub fs_request: FsRequest,   // 2216..2768 (552 bytes)
    pub fs_response: FsResponse, // 2768..2792 (24 bytes)

    // === formerly the (write-only, never read) mmap table; kept as reserved
    // space so every later offset the JS host hardcodes stays put ===
    pub _reserved_mmap: [u8; 516], // 2792..3308
    pub _mmap_pad: i32,          // 3308..3312
    pub mmap_next_addr: u64,     // 3312..3320

    // === Signal state (offset 3320) ===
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

    // === Debug: last 4 PCs ring buffer (offset 3400..3432 = 32 bytes) ===
    pub pc_trace: [u64; 4],      // 3400..3432
    pub pc_trace_idx: u32,       // 3432..3436
    pub _pc_trace_pad: u32,      // 3436..3440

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

    // === Current working directory (offset 3680, 256 bytes) ===
    pub cwd: [u8; 256],          // 3680..3936

    // === Run state (offset 3936) ===
    pub tid: i32,                // 3936..3940 (init: 1)
    pub _tid_extra: i32,         // 3940..3944 (init: 1)
    /// Terminating signal (0 = exited normally). Set with exit_code = 128+sig
    /// when a fault (SIGILL/SIGTRAP/…) or a default-action signal ends the guest.
    pub term_sig: i32,           // 3944..3948 (init: 0)
    pub page0_unmapped: i32,     // 3948..3952: 1 = the image leaves page 0 unmapped (null derefs fault)
    pub run_status: i32,         // 3952..3956 (init: STATUS_RUNNING = 18)
    pub _run_pad: i32,           // 3956..3960

    // === RAM pointers (offset 3960, 12 bytes) ===
    pub ram_base: u32,           // 3960..3964
    pub ram_size: u32,           // 3964..3968
    pub heap_ptr: u32,           // 3968..3972

    // === Thread area (offset 3972, 8704 bytes) ===
    /// Contains per-thread CPU state slots (544 bytes each × 16 slots).
    /// Thread FS request starts at offset 3972 (THREAD_FS_OFFSET).
    /// Initialized to zero by vm_create.
    pub thread_area: [u8; 8708], // 3972..12680 (16 slots × 544 + 4 padding)
}

// Compile-time size verification
const _: () = assert!(core::mem::size_of::<Vm>() == 12680);

#[cfg(test)]
mod tests {
    // The Vm layout is a contract with the JS host (hardcoded offsets). These
    // tests lock the offsets the host boundary depends on so a struct change can
    // never silently drift. test/feature-map.json maps `types::tests::` to
    // the registry feature emulator.types.layout.
    use super::*;
    use core::mem::{offset_of, size_of};

    #[test]
    fn vm_size_is_locked() {
        assert_eq!(size_of::<Vm>(), 12680);
    }

    #[test]
    fn host_shared_offsets_are_stable() {
        assert_eq!(offset_of!(Vm, x), 0);
        assert_eq!(offset_of!(Vm, pc), 256);
        assert_eq!(offset_of!(Vm, status), 528);
        assert_eq!(offset_of!(Vm, fs_request), 2216);
        assert_eq!(offset_of!(Vm, cwd), 3680);
        assert_eq!(offset_of!(Vm, ram_base), 3960);
        // Also hardcoded by the host: fd table, brk/mmap frontier (fork
        // snapshots), and the per-fd descriptor-flags word (FD_CLOEXEC).
        assert_eq!(offset_of!(Vm, fd_table), 600);
        assert_eq!(offset_of!(Vm, brk_current), 568);
        assert_eq!(offset_of!(Vm, mmap_next_addr), 3312);
        assert_eq!(size_of::<FdEntry>(), 24);
        assert_eq!(offset_of!(FdEntry, flags), 16);
        assert_eq!(offset_of!(FdEntry, fd_flags), 20);
    }

    #[test]
    fn a0_and_sp_register_offsets() {
        // a0 = x[10] @ +80, sp = x[2] @ +16 (used by the host to read/write regs)
        assert_eq!(offset_of!(Vm, x) + 10 * 8, 80);
        assert_eq!(offset_of!(Vm, x) + 2 * 8, 16);
    }

    #[test]
    fn fsrequest_path_buffers_are_256() {
        // FsRequest.path @ +40 (256), path2 @ +296 (256) — node_modules paths.
        assert_eq!(offset_of!(FsRequest, path), 40);
        assert_eq!(offset_of!(FsRequest, path2), 296);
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
        self.fd_count = 3;

        // Set up FD config entries (matching reference binary)
        self.fd_configs[0].fd_type = FD_TYPE_STDIN;
        self.fd_configs[1].fd_type = FD_TYPE_STDOUT;
        self.fd_configs[2].fd_type = FD_TYPE_STDERR;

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
        js.push_str(&format!("export const MAX_FDS = {MAX_FDS};\n\n"));
        js.push_str(&table("VM", "Byte offsets of the Vm struct's fields from the Vm pointer (`vm_create()`), and its `size`.", size_of::<Vm>(), fields!(Vm;
            x, pc, f, fcsr, status, exit_code, insn_budget, fault_pc, fault_addr,
            brk_start, brk_current, pid, ppid, stack_limit, fd_table, fd_count, fd_configs,
            fs_request, fs_response, mmap_next_addr, sig_mask, sig_pending,
            sigaltstack_sp, sigaltstack_size, sigaltstack_flags, tls_base, clear_child_tid,
            parent_vm, thread_count, pipe_read_fd, pipe_write_fd, eventfd_val, shared_efd,
            thread_tids, thread_ctids, tty_enabled, ws_row, ws_col, c_iflag, c_oflag, c_cflag,
            c_lflag, c_cc, c_line, cwd, tid, term_sig, page0_unmapped, run_status,
            ram_base, ram_size, heap_ptr, thread_area,
        )));
        js.push('\n');
        js.push_str(&table("FD_ENTRY", "Byte offsets within one `VM.fd_table` entry, and the entry `size`.", size_of::<FdEntry>(), fields!(FdEntry; fd_type, host_fd, offset, flags, fd_flags)));
        js.push('\n');
        js.push_str(&table("FS_REQUEST", "Byte offsets within the FS_PENDING request block (`vm_fs_request_ptr()`), and its `size`.", size_of::<FsRequest>(), fields!(FsRequest; syscall_nr, fd, arg1, arg2, arg3, buf_ptr, buf_len, path, path2)));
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
