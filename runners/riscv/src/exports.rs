// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

use crate::alloc;
use crate::cpu;
use crate::elf;
use crate::host;
use crate::mem;
use crate::types::*;

// ---------- VM lifecycle ----------

/// Create a new VM instance. Takes RAM size as parameter.
/// Allocates both the VM struct and the RAM region.
#[no_mangle]
pub extern "C" fn vm_create(ram_size: i32) -> i32 {
    let struct_size = core::mem::size_of::<Vm>() as u32;

    // Allocate RAM (+ a small guard pad: see mem::ea — an in-range access that
    // straddles ram_size lands in the pad, never in the Vm struct after it)
    let ram_ptr = alloc::malloc(ram_size as u32 + mem::RAM_GUARD_PAD);
    if ram_ptr == 0 {
        return 0;
    }

    // Zero the RAM
    unsafe {
        crate::syscall::BOOT_MS = crate::host::host_now_ms(); // CLOCK_MONOTONIC's zero
        core::ptr::write_bytes(ram_ptr as *mut u8, 0, ram_size as usize + mem::RAM_GUARD_PAD as usize);
        mem::set_ram_limit(ram_size as u32);
    }

    // Allocate VM struct (tracked via global offset, not malloc)
    let vm_ptr = alloc::malloc(struct_size);
    if vm_ptr == 0 {
        return 0;
    }

    unsafe {
        let vm = &mut *(vm_ptr as *mut Vm);
        vm.init();
        vm.ram_base = ram_ptr;
        vm.ram_size = ram_size as u32;
        vm.heap_ptr = ram_ptr;
        // Stack at top of guest RAM
        vm.stack_limit = ram_size as u64;

        // Log creation for debug (also prevents debug_log from being DCE'd)
        host::debug_log(vm_ptr as i32);
    }

    vm_ptr as i32
}


/// Execute instructions. Returns remaining budget (0 = budget exhausted, <0 = trap/syscall).
#[no_mangle]
pub unsafe extern "C" fn vm_step(vm_ptr: u32, budget: i32) -> i32 {
    let vm = &mut *(vm_ptr as *mut Vm);
    if vm.status != STATUS_OK && vm.status != STATUS_RUNNING {
        return -1;
    }
    vm.status = STATUS_RUNNING;
    // Signals raised while the guest was out of exec — by the host during a
    // syscall (SIGPIPE on a broken pipe, SIGCHLD, another process's kill) —
    // are delivered before it runs again, as Linux does on the return to user
    // mode; otherwise the guest would run a whole budget slice first.
    if crate::syscall::signal_deliverable(vm) {
        crate::syscall::deliver_signals(vm);
        if vm.status != STATUS_RUNNING {
            return budget; // terminated by the signal: nothing executed
        }
    }
    let t0 = crate::host::host_now_ms();
    let result = cpu::exec(vm, budget);
    crate::syscall::CPU_MS += crate::host::host_now_ms() - t0; // this process's CPU time
    // An illegal instruction / breakpoint with a handler installed runs it.
    if vm.status == STATUS_FAULT {
        crate::syscall::fault_to_handler(vm);
    }
    // Budget boundary: due timers fire and pending signals are delivered here
    // too — a guest spinning without syscalls still gets its Ctrl-C / SIGALRM.
    if vm.status == STATUS_RUNNING {
        crate::syscall::check_timers(vm);
        if crate::syscall::signal_deliverable(vm) {
            crate::syscall::deliver_signals(vm);
        }
    }
    if vm.status == STATUS_RUNNING {
        vm.status = STATUS_OK;
    }
    result
}


/// The epoll_pwait timeout (ms; -1 = infinite) of the wait that yielded the
/// current STATUS_EPOLL_BLOCKED. The host reads this to park an idle listening
/// server for the right duration instead of busy-polling the event loop.
#[no_mangle]
pub unsafe extern "C" fn vm_epoll_timeout_ms() -> i32 {
    crate::syscall::epoll_blocked_timeout_ms()
}

/// Load an ELF binary from guest memory
#[no_mangle]
pub unsafe extern "C" fn vm_load_elf(vm_ptr: u32, elf_offset: u32, elf_size: u32) -> i32 {
    let vm = &mut *(vm_ptr as *mut Vm);
    let result = elf::load(vm, elf_offset as u64, elf_size);
    if result.entry == 0 {
        return -1;
    }
    initial_stack(vm, &result, 0);
    vm.pc = result.entry;
    0
}

/// The placeholder initial stack (argv0 + auxv) the host rebuilds with the
/// real argv/envp in _setupArgv (it copies this auxv).
unsafe fn initial_stack(vm: &mut Vm, prog: &elf::ElfLoadResult, interp_base: u64) {
    let stack_top = vm.stack_limit;
    let sp = stack_top - 4096; // Leave some space at top
    let argv0_addr = sp - 64;
    mem::write_bytes(vm.ram_base, argv0_addr, b"busybox\0");
    let argv = [argv0_addr];
    let envp: [u64; 0] = [];
    let final_sp = elf::setup_stack(
        vm,
        sp - 128,
        prog.entry,
        1,
        &argv,
        &envp,
        prog.phdr_addr,
        prog.phentsize,
        prog.phnum,
        interp_base,
    );
    vm.x[2] = final_sp; // sp = x2
}

/// Load a dynamically linked program: the program image staged at guest
/// `main_off`, and its PT_INTERP interpreter (e.g. ld-musl) staged at
/// `interp_off` (away from where either lands). The interpreter goes at the
/// start of the mmap region; execution starts at its entry, with AT_BASE = its
/// base and AT_PHDR/AT_ENTRY describing the program, as Linux does.
#[no_mangle]
pub unsafe extern "C" fn vm_load_elf_interp(vm_ptr: u32, main_off: u32, main_size: u32, interp_off: u32, interp_size: u32) -> i32 {
    let vm = &mut *(vm_ptr as *mut Vm);
    let prog = elf::load(vm, main_off as u64, main_size);
    if prog.entry == 0 {
        return -1;
    }
    let base = (vm.mmap_next_addr + 0xFFFF) & !0xFFFF;
    let entry = elf::load_interp(vm, interp_off as u64, interp_size, base);
    if entry == 0 {
        return -1;
    }
    initial_stack(vm, &prog, base);
    vm.pc = entry;
    0
}




// ---------- FS protocol pointers ----------

#[no_mangle]
pub unsafe extern "C" fn vm_fs_request_ptr(vm_ptr: u32) -> u32 {
    let vm = &*(vm_ptr as *const Vm);
    &vm.fs_request as *const _ as u32
}

#[no_mangle]
pub unsafe extern "C" fn vm_fs_response_ptr(vm_ptr: u32) -> u32 {
    let vm = &*(vm_ptr as *const Vm);
    &vm.fs_response as *const _ as u32
}



/// Linear-memory address of the full (up to PATH_MAX) first FS request path.
/// Supersedes the 256-byte FsRequest.path for hosts that know about it.
#[no_mangle]
pub unsafe extern "C" fn vm_fs_path_ptr() -> u32 {
    crate::syscall::fs_path_ptr()
}

/// Linear-memory address of the full second FS request path (rename target).
#[no_mangle]
pub unsafe extern "C" fn vm_fs_path2_ptr() -> u32 {
    crate::syscall::fs_path2_ptr()
}

/// Capacity of each vm_fs_path*_ptr buffer, including the NUL.
#[no_mangle]
pub extern "C" fn vm_fs_path_cap() -> u32 {
    crate::syscall::PATH_CAP as u32
}

/// The host wrote [guest_addr, guest_addr+len) of guest RAM directly (a file
/// read(), stat buffer, getdents, mmap populate, …). Flags the self-modifying-
/// code check if that range overlaps a page cached blocks were decoded from, so
/// the next exec() drops them instead of running stale code.
#[no_mangle]
pub unsafe extern "C" fn vm_note_host_write(guest_addr: u32, len: u32) {
    mem::note_store_range(guest_addr as u64, len as u64);
}

// ---------- Memory info ----------

#[no_mangle]
pub unsafe extern "C" fn vm_ram_ptr(vm_ptr: u32) -> u32 {
    let vm = &*(vm_ptr as *const Vm);
    vm.ram_base
}

#[no_mangle]
pub unsafe extern "C" fn vm_ram_size(vm_ptr: u32) -> u32 {
    let vm = &*(vm_ptr as *const Vm);
    vm.ram_size
}

// ---------- TTY (Console) ----------

/// Enable or disable tty mode for this VM and set the initial window size.
/// When enabled, the std-stream fds report as a terminal (isatty() == true)
/// with cooked-mode termios defaults; when disabled (the default), the tty
/// ioctls return ENOTTY exactly as before. The host (terminal front-end) calls
/// this; batch/node runs leave it off so the V8 init path is unaffected.
#[no_mangle]
pub unsafe extern "C" fn vm_tty_enable(vm_ptr: u32, on: i32, cols: u32, rows: u32) {
    let vm = &mut *(vm_ptr as *mut Vm);
    if on != 0 {
        vm.tty_enabled = 1;
        vm.ws_col = cols as u16;
        vm.ws_row = rows as u16;
        crate::syscall::tty_init_termios(vm);
    } else {
        vm.tty_enabled = 0;
    }
}

/// Update the terminal window size (on resize / font zoom). SIGWINCH delivery
/// is wired in the signal-delivery step.
#[no_mangle]
pub unsafe extern "C" fn vm_tty_set_size(vm_ptr: u32, cols: u32, rows: u32) {
    let vm = &mut *(vm_ptr as *mut Vm);
    vm.ws_col = cols as u16;
    vm.ws_row = rows as u16;
}

// ---------- stdin (in-VM tty ring) ----------

/// Push `len` host input bytes (at linear-memory `ptr`) into the stdin ring,
/// applying the line discipline (cooked echo/erase or raw passthrough).
#[no_mangle]
pub unsafe extern "C" fn vm_stdin_push(vm_ptr: u32, ptr: u32, len: u32) {
    let vm = &mut *(vm_ptr as *mut Vm);
    let bytes = core::slice::from_raw_parts(ptr as *const u8, len as usize);
    crate::tty::stdin_push(vm, bytes);
}

/// The signal the tty line discipline generated (^C → SIGINT, ^\ → SIGQUIT),
/// for the host to send to the foreground process group; 0 if none. Taking it
/// clears it.
#[no_mangle]
pub unsafe extern "C" fn vm_tty_take_isig() -> u32 {
    crate::tty::take_isig()
}

/// Move up to `cap` readable stdin bytes out of this instance's tty ring into
/// linear memory at `ptr` (the host hands them to a reader in another
/// instance). Returns the count, or -1 for an end-of-file mark and no bytes.
#[no_mangle]
pub unsafe extern "C" fn vm_stdin_take(ptr: u32, cap: u32) -> i32 {
    crate::tty::take(ptr as *mut u8, cap as usize)
}

/// Put `len` already line-disciplined bytes (at `ptr`) into this instance's
/// tty ring, for its next stdin read.
#[no_mangle]
pub unsafe extern "C" fn vm_stdin_deliver(ptr: u32, len: u32) {
    crate::tty::deliver(core::slice::from_raw_parts(ptr as *const u8, len as usize));
}

/// Readable bytes in this instance's tty ring.
#[no_mangle]
pub unsafe extern "C" fn vm_stdin_avail() -> u32 {
    crate::tty::avail()
}

/// Empty this instance's tty ring, edit line and end-of-file mark (a forked
/// instance: pending input stays with the terminal, not duplicated).
#[no_mangle]
pub unsafe extern "C" fn vm_stdin_reset() {
    crate::tty::reset();
}

/// Discard this instance's pending tty input (TCSETSF / TCFLSH).
#[no_mangle]
pub unsafe extern "C" fn vm_stdin_flush() {
    crate::tty::flush_input();
}

/// The MAP_SHARED file mappings: address of a table of (start, end) u64 pairs.
#[no_mangle]
pub unsafe extern "C" fn vm_shared_maps_ptr() -> u32 {
    crate::syscall::shared_maps().0
}

/// How many entries the MAP_SHARED mapping table holds.
#[no_mangle]
pub unsafe extern "C" fn vm_shared_maps_count() -> u32 {
    crate::syscall::shared_maps().1
}

/// The host wrote [start, end) back after a munmap: it's no longer a shared mapping.
#[no_mangle]
pub unsafe extern "C" fn vm_shared_unmap(start: u32, end: u32) {
    crate::syscall::shared_unmap(start as u64, end as u64);
}

/// This instance is a forked child: it has no timers and no CPU time yet.
#[no_mangle]
pub unsafe extern "C" fn vm_fork_child() {
    crate::syscall::fork_child_reset();
}

/// Raise a signal on the VM from the host (e.g. SIGWINCH on resize, SIGTERM).
#[no_mangle]
pub unsafe extern "C" fn vm_signal(vm_ptr: u32, signum: u32) {
    crate::syscall::raise_signal(&mut *(vm_ptr as *mut Vm), signum);
}

/// Mark interactive stdin: when true, an empty read parks (blocks) instead of
/// returning EOF. Batch runs leave this false to preserve EOF-on-empty.
#[no_mangle]
pub unsafe extern "C" fn vm_stdin_set_interactive(_vm_ptr: u32, on: i32) {
    crate::tty::set_interactive(on != 0);
}

/// Signal end-of-input on stdin (e.g. host closed the input / Ctrl-D).
#[no_mangle]
pub unsafe extern "C" fn vm_stdin_eof(_vm_ptr: u32) {
    crate::tty::set_eof();
}

/// A syscall the HOST parked (a blocking pipe read or write, wait4: the
/// request stays FS_PENDING while the host waits on another process): if a
/// deliverable signal is pending, complete it with EINTR (or restart it under
/// SA_RESTART) and deliver the signal. Returns 1 if it did, 0 to keep waiting.
#[no_mangle]
pub unsafe extern "C" fn vm_interrupt_pending(vm_ptr: u32) -> i32 {
    let vm = &mut *(vm_ptr as *mut Vm);
    if vm.status != STATUS_FS_PENDING {
        return 0;
    }
    crate::syscall::check_timers(vm);
    crate::syscall::interrupt_parked(vm) as i32
}

/// Re-attempt a parked stdin read/ppoll. Returns 1 if completed (a0 + status
/// set), 0 if it must keep waiting for input.
#[no_mangle]
pub unsafe extern "C" fn vm_io_retry(vm_ptr: u32) -> i32 {
    crate::syscall::io_retry(&mut *(vm_ptr as *mut Vm))
}

/// Milliseconds until a blocked process can go on by itself (its sleep or
/// timeout ends, a timer fires); infinity when only another process or a host
/// event can wake it, zero or less when it is due now. The host sleeps this
/// long while every process is blocked.
#[no_mangle]
pub unsafe extern "C" fn vm_wake_in_ms(vm_ptr: u32) -> f64 {
    crate::syscall::wake_in_ms(&*(vm_ptr as *const Vm))
}

/// Set the process identity after a fork (or across execve): pid, ppid, and the
/// running thread's tid (a process's main thread has tid == pid).
#[no_mangle]
pub unsafe extern "C" fn vm_set_pid(vm_ptr: u32, pid: i32, ppid: i32) {
    let vm = &mut *(vm_ptr as *mut Vm);
    vm.pid = pid;
    vm.ppid = ppid;
    // A forked instance starts with a copy of its parent's pipe-id counter, so
    // both would hand out the same ids; the host keys pipe buffers by id. Each
    // pid allocates from its own range instead (kept across execve).
    crate::syscall::pipe_ids_for_pid(pid);
    let slot = vm._tid_extra as usize;
    if slot < vm.thread_tids.len() {
        vm.thread_tids[slot] = pid;
    }
}

/// Queue signal `sig` with the siginfo its handler sees: si_code, si_pid and
/// (SIGCHLD) si_status — the host's SIGCHLD on a child exit, and signals
/// another process sent to this one while it was suspended.
#[no_mangle]
pub unsafe extern "C" fn vm_raise_signal_info(vm_ptr: u32, sig: u32, code: i32, pid: i32, status: i32) {
    if (1..=64).contains(&sig) {
        let info = crate::syscall::SigInfo { code, pid, status, addr: 0 };
        crate::syscall::raise_signal_info(&mut *(vm_ptr as *mut Vm), sig, info);
    }
}

/// Queue signal `sig` (1..=64) for the guest, delivered at its next syscall
/// boundary — the host raises SIGPIPE this way on a write to a reader-less pipe.
#[no_mangle]
pub unsafe extern "C" fn vm_raise_signal(vm_ptr: u32, sig: u32) {
    if (1..=64).contains(&sig) {
        crate::syscall::raise_signal(&mut *(vm_ptr as *mut Vm), sig);
    }
}


#[no_mangle]
pub extern "C" fn vm_abi_version() -> u32 {
    crate::types::VM_ABI_VERSION
}

/// The build's version string (Cargo package version), for diagnostics and
/// the host's compatibility message: pointer + length into the data section.
static NANO_VERSION: &str = env!("CARGO_PKG_VERSION");
#[no_mangle]
pub extern "C" fn vm_version_ptr() -> u32 {
    NANO_VERSION.as_ptr() as u32
}
#[no_mangle]
pub extern "C" fn vm_version_len() -> u32 {
    NANO_VERSION.len() as u32
}

#[no_mangle]
pub extern "C" fn vm_struct_size() -> i32 {
    core::mem::size_of::<Vm>() as i32
}

#[no_mangle]
pub unsafe extern "C" fn vm_exit_code(vm_ptr: u32) -> i32 {
    let vm = &*(vm_ptr as *const Vm);
    vm.exit_code
}

/// The signal that terminated the guest (0 = it exited normally). When
/// nonzero, vm_exit_code() is 128 + this signal.
#[no_mangle]
pub unsafe extern "C" fn vm_term_sig(vm_ptr: u32) -> i32 {
    let vm = &*(vm_ptr as *const Vm);
    vm.term_sig
}


// ---------- Bundled binaries ----------
// RISC-V ELF binaries embedded into WASM data section via include_bytes!.
// Each has a feature gate; when disabled, returns ptr=0 size=0.

// BusyBox (~1MB static RISC-V ELF)
#[cfg(feature = "busybox")]
static BUSYBOX_DATA: &[u8] = include_bytes!("../../../build/busybox.gz");

#[cfg(not(feature = "busybox"))]
static BUSYBOX_DATA: &[u8] = &[];

#[no_mangle]
pub extern "C" fn vm_bundled_busybox_ptr() -> i32 {
    BUSYBOX_DATA.as_ptr() as i32
}

#[no_mangle]
pub extern "C" fn vm_bundled_busybox_size() -> i32 {
    BUSYBOX_DATA.len() as i32
}

// Node.js (~52MB static RISC-V ELF)
#[cfg(feature = "node")]
static NODE_DATA: &[u8] = include_bytes!("../../../build/node.gz");

#[cfg(not(feature = "node"))]
static NODE_DATA: &[u8] = &[];

#[no_mangle]
pub extern "C" fn vm_bundled_node_ptr() -> i32 {
    NODE_DATA.as_ptr() as i32
}

#[no_mangle]
pub extern "C" fn vm_bundled_node_size() -> i32 {
    NODE_DATA.len() as i32
}

// ---------- Bundled devenv ----------
// Complete JS dev environment (Node+npm, esbuild, TS, ESLint, Prettier, etc.)
// embedded as a compressed tarball. Only included with `--features devenv`.

#[cfg(feature = "devenv")]
static DEVENV_DATA: &[u8] = include_bytes!("../../../build/devenv.tar.gz");

#[cfg(not(feature = "devenv"))]
static DEVENV_DATA: &[u8] = &[];

#[no_mangle]
pub extern "C" fn vm_bundled_devenv_ptr() -> i32 {
    DEVENV_DATA.as_ptr() as i32
}

#[no_mangle]
pub extern "C" fn vm_bundled_devenv_size() -> i32 {
    DEVENV_DATA.len() as i32
}

// ---------- Debug ----------
// Names match reference: debug_pc, debug_reg, debug_status, debug_read_guest,
// debug_fault_pc, debug_fault_addr (no "_get_" prefix)

#[no_mangle]
pub unsafe extern "C" fn debug_pc(vm_ptr: u32) -> u64 {
    let vm = &*(vm_ptr as *const Vm);
    vm.pc
}

#[no_mangle]
pub unsafe extern "C" fn debug_reg(vm_ptr: u32, reg: u32) -> u64 {
    let vm = &*(vm_ptr as *const Vm);
    if reg < 32 {
        vm.x[reg as usize]
    } else {
        0
    }
}

#[no_mangle]
pub unsafe extern "C" fn debug_status(vm_ptr: u32) -> i32 {
    vm_status(vm_ptr)
}

/// The VM's run status (STATUS_*): the canonical name; `debug_status` is a
/// deprecated alias kept until the SDK / catalog tools move to it.
#[no_mangle]
pub unsafe extern "C" fn vm_status(vm_ptr: u32) -> i32 {
    let vm = &*(vm_ptr as *const Vm);
    vm.status
}

#[no_mangle]
pub unsafe extern "C" fn debug_read_guest(vm_ptr: u32, addr: u64) -> u32 {
    let vm = &*(vm_ptr as *const Vm);
    mem::read_u32(vm.ram_base, addr)
}

#[no_mangle]
pub unsafe extern "C" fn debug_fault_pc(vm_ptr: u32) -> u64 {
    let vm = &*(vm_ptr as *const Vm);
    vm.fault_pc
}

#[no_mangle]
pub unsafe extern "C" fn debug_fault_addr(vm_ptr: u32) -> u64 {
    let vm = &*(vm_ptr as *const Vm);
    vm.fault_addr
}

// ---------- C1: block-cache instrumentation ----------
// Counters are global (not per-VM) and reset on block-cache reset. Hits,
// builds and the instruction counts are kept by a `trace` build only (0 else).

#[no_mangle]
pub extern "C" fn debug_block_hits() -> u64 {
    cpu::stat_block_hits()
}

#[no_mangle]
pub extern "C" fn debug_block_builds() -> u64 {
    cpu::stat_block_builds()
}

#[no_mangle]
pub extern "C" fn debug_block_insns() -> u64 {
    cpu::stat_block_insns()
}

#[no_mangle]
pub extern "C" fn debug_baseline_insns() -> u64 {
    cpu::stat_baseline_insns()
}

/// Full block-cache flushes caused by guest writes to code (more than 16
/// dirtied pages between two checks).
#[no_mangle]
pub extern "C" fn debug_block_full_flushes() -> u64 {
    cpu::stat_dirty_flushes()
}

/// Per-page block invalidations caused by guest writes to code.
#[no_mangle]
pub extern "C" fn debug_block_page_flushes() -> u64 {
    cpu::stat_dirty_page_flushes()
}

// ---------- Virtual Server ----------
// JS host injects HTTP connections into the VM's socket layer.

/// Inject an HTTP connection to a listening server on `port`.
/// `req_ptr`/`req_len` point to raw HTTP request bytes in WASM linear memory.
/// Returns connection ID (>= 0) for polling the response, or < 0 on error.
#[no_mangle]
pub unsafe extern "C" fn vm_inject_connection(
    vm_ptr: u32,
    port: u32,
    req_ptr: u32,
    req_len: u32,
) -> i32 {
    let vm = &mut *(vm_ptr as *mut Vm);
    crate::syscall::inject_connection(vm, port as u16, req_ptr, req_len)
}

/// Read response bytes from a virtual connection into `dst_ptr`.
/// Returns: >0 bytes copied, 0 = still waiting, -1 = response complete.
#[no_mangle]
pub unsafe extern "C" fn vm_read_response(
    _vm_ptr: u32,
    conn_id: i32,
    dst_ptr: u32,
    dst_len: u32,
) -> i32 {
    crate::syscall::read_response(conn_id, dst_ptr, dst_len)
}

/// Stream more request bytes (at `src_ptr` in wasm memory) into injected
/// connection `conn_id`. Returns bytes accepted (0 = buffer full), -1 = gone.
#[no_mangle]
pub unsafe extern "C" fn vm_conn_write(vm_ptr: u32, conn_id: i32, src_ptr: u32, len: u32) -> i32 {
    let vm = &mut *(vm_ptr as *mut Vm);
    crate::syscall::conn_write(vm, conn_id, src_ptr, len)
}

/// Close a virtual connection (both sides).
#[no_mangle]
pub unsafe extern "C" fn vm_close_connection(_vm_ptr: u32, conn_id: i32) {
    crate::syscall::close_connection(conn_id);
}

// ---------- Console ----------

/// Clear the block cache (call on ELF load or self-modifying code)
#[no_mangle]
pub extern "C" fn vm_reset_blocks() {
    cpu::reset_blocks();
}

extern "C" {
    // Defined by wasm-ld: the shadow (Rust) stack's bounds.
    static __stack_low: u8;
    static __stack_high: u8;
}

/// vm_fork_skip's result: [count, start0, end0, …] (u32 addresses).
static mut FORK_SKIP: [u32; 1 + 2 * 8] = [0; 1 + 2 * 8];

/// The statics below guest RAM a fork (fork: "instances") doesn't copy into
/// the child's fresh memory, as [count, start, end, …] u32 addresses at the
/// returned address: the shadow stack (no frame is live between calls), the
/// decoded-block cache (the child starts with an empty cache:
/// vm_fork_child_blocks), the terminal grid (the owner's alone).
#[no_mangle]
pub unsafe extern "C" fn vm_fork_skip() -> u32 {
    let t = &mut *core::ptr::addr_of_mut!(FORK_SKIP);
    let blocks = (cpu::blocks_ptr(), cpu::blocks_ptr() + cpu::blocks_bytes());
    let stack = (core::ptr::addr_of!(__stack_low) as u32, core::ptr::addr_of!(__stack_high) as u32);
    let mut n = 0;
    for (a, b) in [stack, blocks].into_iter().chain(crate::term::state_ranges()) {
        if a < b && n < 8 {
            t[1 + 2 * n] = a;
            t[2 + 2 * n] = b;
            n += 1;
        }
    }
    t[0] = n as u32;
    t.as_ptr() as u32
}

/// A forked child's empty block cache, on a fresh memory the host didn't copy
/// the cache into (vm_fork_skip): bookkeeping, and the parent's CODE marks
/// off the copied page table.
#[no_mangle]
pub extern "C" fn vm_fork_child_blocks() {
    cpu::reset_blocks_fresh();
}

/// Reset all cached state for snapshot restore (block cache + syscall statics)
#[no_mangle]
pub unsafe extern "C" fn vm_snapshot_restore_reset() {
    cpu::reset_blocks();
    crate::syscall::reset_statics();
}


// ---------- Signal handler preservation across a serialized fork ----------

/// Copy the process-global signal handler/flag tables into a scratch buffer and
/// return its address; the host reads it into the parent's fork snapshot so a
/// child's execve() reset can't wipe the parent shell's SIGINT handler.
#[no_mangle]
pub unsafe extern "C" fn vm_signals_dump() -> u32 {
    crate::syscall::signals_dump()
}

/// Byte length of the vm_signals_dump() buffer.
#[no_mangle]
pub extern "C" fn vm_signals_dump_len() -> u32 {
    crate::syscall::signals_dump_len()
}

/// Restore the signal handler/flag tables from the scratch buffer (host wrote the
/// parent's saved tables back before this call). Paired with vm_signals_dump().
#[no_mangle]
pub unsafe extern "C" fn vm_signals_load() {
    crate::syscall::signals_load();
}

// The host saves the live free-list entries alongside the parent's mmap
// frontier in the Vm struct, then restores both when the child exits.
#[no_mangle]
pub extern "C" fn vm_mmap_free_ptr() -> u32 {
    crate::syscall::mmap_free_ptr()
}

#[no_mangle]
pub unsafe extern "C" fn vm_mmap_free_size() -> u32 {
    crate::syscall::mmap_free_size()
}

#[no_mangle]
pub unsafe extern "C" fn vm_mmap_free_set_size(size: u32) {
    crate::syscall::mmap_free_set_size(size);
}

/// The page-permission table (WS-3c, one byte per page: the access it denies,
/// plus a code-page mark vm_prot_restored strips) and how many bytes of it
/// are in use, 0 while nothing is restricted. The host saves it with the
/// parent at a serialized fork, since the child's execve resets it.
#[no_mangle]
pub unsafe extern "C" fn vm_prot_ptr() -> u32 {
    crate::mem::prot_table().0
}

#[no_mangle]
pub unsafe extern "C" fn vm_prot_len() -> u32 {
    crate::mem::prot_table().1
}

/// After the host wrote `len` saved bytes back to vm_prot_ptr() (0: the
/// parent had nothing restricted, so the table is cleared). The saved bytes'
/// code marks were the saving cache's: they go, and the pages of the blocks
/// cached now are marked again.
#[no_mangle]
pub unsafe extern "C" fn vm_prot_restored(len: u32) {
    crate::mem::prot_restored(len);
    if len != 0 {
        cpu::remark_if_live();
    }
}

/// Serialized fork: record the parent's fd table so a child closing an
/// inherited socket / eventfd / timerfd / epoll fd doesn't free the parent's
/// object. Called by the host when it snapshots the parent at clone(). Returns
/// 0, or -1 if fork nesting is too deep (then skip vm_fork_exit for it).
#[no_mangle]
pub unsafe extern "C" fn vm_fork_hold(vm_ptr: u32) -> i32 {
    let vm = &*(vm_ptr as *const Vm);
    crate::syscall::fork_hold(vm)
}

/// The guest ranges a fork copies into the child (fork: "instances") or saves
/// for the parent (serialized), as [count, start, end, …] u64 guest addresses
/// at the returned address (syscall::fork_ranges). Valid until the next call.
#[no_mangle]
pub unsafe extern "C" fn vm_fork_ranges(vm_ptr: u32) -> u32 {
    let vm = &*(vm_ptr as *const Vm);
    crate::syscall::fork_ranges(vm)
}

/// Address of the MAP_FIXED span (two u64s, [lo, hi)), which a serialized
/// fork saves with the parent and restores when the child is done.
#[no_mangle]
pub extern "C" fn vm_fixed_span_ptr() -> u32 {
    crate::syscall::fixed_span_ptr()
}

/// The forked child exited: release its VM-local fds and pop the parent's
/// recorded table. Called before the host restores the parent's Vm struct.
#[no_mangle]
pub unsafe extern "C" fn vm_fork_exit(vm_ptr: u32) {
    let vm = &mut *(vm_ptr as *mut Vm);
    crate::syscall::fork_exit(vm);
}

/// Address + byte size of the in-memory socket table. The host copies these bytes
/// into snapshot() and writes them back in restoreAndRun() (after the restore
/// reset) so a warm-restored server keeps its listening/connected sockets.
#[no_mangle]
pub unsafe extern "C" fn vm_sockets_ptr() -> u32 {
    crate::syscall::sockets_ptr()
}
#[no_mangle]
pub unsafe extern "C" fn vm_sockets_size() -> u32 {
    crate::syscall::sockets_bytes()
}

/// Event-loop statics (epoll interest list, eventfd/timerfd tables + counters)
/// that reset_statics() clears. dump copies them into a scratch buffer and
/// returns its address; the host reads it into snapshot() and writes it back
/// before load() in restoreAndRun() — so a warm-restored server's libuv loop
/// keeps its fd watches. Paired with vm_sockets_ptr/size.
#[no_mangle]
pub unsafe extern "C" fn vm_evloop_size() -> u32 {
    crate::syscall::evloop_size()
}
#[no_mangle]
pub unsafe extern "C" fn vm_evloop_dump() -> u32 {
    crate::syscall::evloop_dump()
}
#[no_mangle]
pub unsafe extern "C" fn vm_evloop_load() {
    crate::syscall::evloop_load();
}

/// Address + byte size of the decoded-block cache. The host snapshots it with
/// guest RAM and writes it back after the restore reset, so a warm-restored VM
/// keeps its warm blocks instead of re-decoding everything cold (the dominant
/// cost of a serve warm-restore).
#[no_mangle]
pub unsafe extern "C" fn vm_blocks_ptr() -> u32 {
    crate::cpu::blocks_ptr()
}
#[no_mangle]
pub unsafe extern "C" fn vm_blocks_size() -> u32 {
    crate::cpu::blocks_bytes()
}

/// After writing a saved block cache back (vm_blocks_ptr): re-mark the code
/// pages its blocks come from, which the restore reset cleared, so a later
/// guest write to that code still invalidates the blocks.
#[no_mangle]
pub unsafe extern "C" fn vm_blocks_remark() {
    crate::cpu::remark_code_pages()
}
