# Host API Reference

> This is the **RISC-V runner's** WASM ↔ JS boundary — one of NanoVM's four execution tiers.
> See [Architecture](architecture.md) for how the runners fit together.

The RISC-V runner communicates with the browser through a minimal set of WASM imports and exports.

## ABI version and layout

The boundary is versioned. `vm_abi_version()` returns `VM_ABI_VERSION`
(`runners/riscv/src/types.rs`), and `vm_version_ptr/len` the build's version
string. The host refuses a wasm that speaks another ABI or whose
`vm_struct_size()` differs from its layout (a pre-handshake wasm without
`vm_abi_version` is accepted with a warning).

Every Vm / FsRequest / FdEntry offset the hosts use comes from
[`runners/riscv/host/vm-layout.generated.mjs`](../runners/riscv/host/vm-layout.generated.mjs),
generated from `types.rs` with `offset_of!` (`NANO_UPDATE_LAYOUT=1 cargo test --lib vm_layout`;
CI's `cargo test` fails when it drifts). Read offsets from there, not from this page.

## WASM Imports (JS → WASM)

Provided by the JS host when instantiating the module (generated from `host.rs`):

<!-- GENERATED:imports -->
| Import | Signature | Purpose |
|---|---|---|
| `memory` | `WebAssembly.Memory` | The shared linear memory (`shared: true`) |
| `debug_log` | `(val: i32)` | Diagnostics channel: one tagged i32 per event (the `trace` feature logs every syscall as 0x0A000000 \| nr; the host may ignore it). |
| `abort_js` | `() -> !` | Unrecoverable emulator error (Rust panic): the host throws. |
| `host_random_fill` | `(ptr: u32, len: u32)` | Fill `len` bytes at wasm address `ptr` from the host CSPRNG (crypto.getRandomValues). Used for getrandom and AT_RANDOM. |
| `host_pipe_state` | `(id: i32) -> u32` | State of host pipe buffer `id`: bits 0-23 = bytes queued (saturated), bit 24 = a write-end fd is open, bit 25 = a read-end fd is open (in any live process). Used for ppoll/epoll readiness. |
| `host_now_ms` | `() -> f64` | Wall-clock time in milliseconds (Date.now()): clocks, timers, sleeps. |
| `console_write` | `(fd: i32, ptr: i32, len: i32)` | Guest output: `len` bytes at linear-memory address `ptr` written to guest fd `fd` (1 = stdout, 2 = stderr). |
<!-- /GENERATED:imports -->

## WASM Exports (WASM → JS)

Generated from the `#[no_mangle]` functions (`node tools/gen-host-api.mjs`; `--check` in CI):

<!-- GENERATED:exports -->
99 exports, from `runners/riscv/src/*.rs`.

### Core (`vm_*`)

| Export | Signature | Purpose |
|---|---|---|
| `vm_abi_version` | `() -> u32` | — |
| `vm_blocks_ptr` | `() -> u32` | Address + byte size of the decoded-block cache. The host snapshots it with guest RAM and writes it back after the restore reset, so a warm-restored VM keeps its warm blocks instead of re-decoding everything cold (the dominant cost of a serve warm-restore). |
| `vm_blocks_remark` | `()` | After writing a saved block cache back (vm_blocks_ptr): re-mark the code pages its blocks come from, which the restore reset cleared, so a later guest write to that code still invalidates the blocks. |
| `vm_blocks_size` | `() -> u32` | — |
| `vm_bundled_busybox_ptr` | `() -> i32` | — |
| `vm_bundled_busybox_size` | `() -> i32` | — |
| `vm_bundled_devenv_ptr` | `() -> i32` | — |
| `vm_bundled_devenv_size` | `() -> i32` | — |
| `vm_bundled_node_ptr` | `() -> i32` | — |
| `vm_bundled_node_size` | `() -> i32` | — |
| `vm_close_connection` | `(_vm_ptr: u32, conn_id: i32)` | Close a virtual connection (both sides). |
| `vm_conn_write` | `(vm_ptr: u32, conn_id: i32, src_ptr: u32, len: u32) -> i32` | Stream more request bytes (at `src_ptr` in wasm memory) into injected connection `conn_id`. Returns bytes accepted (0 = buffer full), -1 = gone. |
| `vm_create` | `(ram_size: i32) -> i32` | Create a new VM instance. Takes RAM size as parameter. Allocates both the VM struct and the RAM region. |
| `vm_epoll_timeout_ms` | `() -> i32` | The epoll_pwait timeout (ms; -1 = infinite) of the wait that yielded the current STATUS_EPOLL_BLOCKED. The host reads this to park an idle listening server for the right duration instead of busy-polling the event loop. |
| `vm_evloop_dump` | `() -> u32` | — |
| `vm_evloop_load` | `()` | — |
| `vm_evloop_size` | `() -> u32` | Event-loop statics (epoll interest list, eventfd/timerfd tables + counters) that reset_statics() clears. dump copies them into a scratch buffer and returns its address; the host reads it into snapshot() and writes it back before load() in restoreAndRun() — so a warm-restored server's libuv loop keeps its fd watches. Paired with vm_sockets_ptr/size. |
| `vm_exit_code` | `(vm_ptr: u32) -> i32` | — |
| `vm_fixed_span_ptr` | `() -> u32` | Address of the MAP_FIXED span (two u64s, [lo, hi)), which a serialized fork saves with the parent and restores when the child is done. |
| `vm_fork_child` | `()` | This instance is a forked child: it has no timers and no CPU time yet. |
| `vm_fork_child_blocks` | `()` | A forked child's empty block cache, on a fresh memory the host didn't copy the cache into (vm_fork_skip): bookkeeping, and the parent's CODE marks off the copied page table. |
| `vm_fork_exit` | `(vm_ptr: u32)` | The forked child exited: release its VM-local fds and pop the parent's recorded table. Called before the host restores the parent's Vm struct. |
| `vm_fork_hold` | `(vm_ptr: u32) -> i32` | Serialized fork: record the parent's fd table so a child closing an inherited socket / eventfd / timerfd / epoll fd doesn't free the parent's object. Called by the host when it snapshots the parent at clone(). Returns 0, or -1 if fork nesting is too deep (then skip vm_fork_exit for it). |
| `vm_fork_ranges` | `(vm_ptr: u32) -> u32` | The guest ranges a fork copies into the child (fork: "instances") or saves for the parent (serialized), as [count, start, end, …] u64 guest addresses at the returned address (syscall::fork_ranges). Valid until the next call. |
| `vm_fork_skip` | `() -> u32` | The statics below guest RAM a fork (fork: "instances") doesn't copy into the child's fresh memory, as [count, start, end, …] u32 addresses at the returned address: the shadow stack (no frame is live between calls), the decoded-block cache (the child starts with an empty cache: vm_fork_child_blocks), the terminal grid (the owner's alone). |
| `vm_fs_path_cap` | `() -> u32` | Capacity of each vm_fs_path*_ptr buffer, including the NUL. |
| `vm_fs_path_ptr` | `() -> u32` | Linear-memory address of the full (up to PATH_MAX) first FS request path. Supersedes the 256-byte FsRequest.path for hosts that know about it. |
| `vm_fs_path2_ptr` | `() -> u32` | Linear-memory address of the full second FS request path (rename target). |
| `vm_fs_request_ptr` | `(vm_ptr: u32) -> u32` | — |
| `vm_fs_response_ptr` | `(vm_ptr: u32) -> u32` | — |
| `vm_interrupt_pending` | `(vm_ptr: u32) -> i32` | A syscall the HOST parked (a blocking pipe read or write, wait4: the request stays FS_PENDING while the host waits on another process): if a deliverable signal is pending, complete it with EINTR (or restart it under SA_RESTART) and deliver the signal. Returns 1 if it did, 0 to keep waiting. |
| `vm_io_retry` | `(vm_ptr: u32) -> i32` | Re-attempt a parked stdin read/ppoll. Returns 1 if completed (a0 + status set), 0 if it must keep waiting for input. |
| `vm_load_elf` | `(vm_ptr: u32, elf_offset: u32, elf_size: u32) -> i32` | Load an ELF binary from guest memory |
| `vm_load_elf_interp` | `(vm_ptr: u32, main_off: u32, main_size: u32, interp_off: u32, interp_size: u32) -> i32` | Load a dynamically linked program: the program image staged at guest `main_off`, and its PT_INTERP interpreter (e.g. ld-musl) staged at `interp_off` (away from where either lands). The interpreter goes at the start of the mmap region; execution starts at its entry, with AT_BASE = its base and AT_PHDR/AT_ENTRY describing the program, as Linux does. |
| `vm_mmap_free_ptr` | `() -> u32` | — |
| `vm_mmap_free_set_size` | `(size: u32)` | — |
| `vm_mmap_free_size` | `() -> u32` | — |
| `vm_note_host_write` | `(guest_addr: u32, len: u32)` | The host wrote [guest_addr, guest_addr+len) of guest RAM directly (a file read(), stat buffer, getdents, mmap populate, …). Flags the self-modifying- code check if that range overlaps a page cached blocks were decoded from, so the next exec() drops them instead of running stale code. |
| `vm_prot_len` | `() -> u32` | — |
| `vm_prot_ptr` | `() -> u32` | The page-permission table (WS-3c, one byte per page: the access it denies, plus a code-page mark vm_prot_restored strips) and how many bytes of it are in use, 0 while nothing is restricted. The host saves it with the parent at a serialized fork, since the child's execve resets it. |
| `vm_prot_restored` | `(len: u32)` | After the host wrote `len` saved bytes back to vm_prot_ptr() (0: the parent had nothing restricted, so the table is cleared). The saved bytes' code marks were the saving cache's: they go, and the pages of the blocks cached now are marked again. |
| `vm_raise_signal` | `(vm_ptr: u32, sig: u32)` | Queue signal `sig` (1..=64) for the guest, delivered at its next syscall boundary — the host raises SIGPIPE this way on a write to a reader-less pipe. |
| `vm_raise_signal_info` | `(vm_ptr: u32, sig: u32, code: i32, pid: i32, status: i32)` | Queue signal `sig` with the siginfo its handler sees: si_code, si_pid and (SIGCHLD) si_status — the host's SIGCHLD on a child exit, and signals another process sent to this one while it was suspended. |
| `vm_ram_ptr` | `(vm_ptr: u32) -> u32` | — |
| `vm_ram_size` | `(vm_ptr: u32) -> u32` | — |
| `vm_reset_blocks` | `()` | Clear the block cache (call on ELF load or self-modifying code) |
| `vm_set_pid` | `(vm_ptr: u32, pid: i32, ppid: i32)` | Set the process identity after a fork (or across execve): pid, ppid, and the running thread's tid (a process's main thread has tid == pid). |
| `vm_shared_maps_count` | `() -> u32` | How many entries the MAP_SHARED mapping table holds. |
| `vm_shared_maps_ptr` | `() -> u32` | The MAP_SHARED file mappings: address of a table of (start, end) u64 pairs. |
| `vm_shared_unmap` | `(start: u32, end: u32)` | The host wrote [start, end) back after a munmap: it's no longer a shared mapping. |
| `vm_signal` | `(vm_ptr: u32, signum: u32)` | Raise a signal on the VM from the host (e.g. SIGWINCH on resize, SIGTERM). |
| `vm_signals_dump` | `() -> u32` | Copy the process-global signal handler/flag tables into a scratch buffer and return its address; the host reads it into the parent's fork snapshot so a child's execve() reset can't wipe the parent shell's SIGINT handler. |
| `vm_signals_dump_len` | `() -> u32` | Byte length of the vm_signals_dump() buffer. |
| `vm_signals_load` | `()` | Restore the signal handler/flag tables from the scratch buffer (host wrote the parent's saved tables back before this call). Paired with vm_signals_dump(). |
| `vm_snapshot_restore_reset` | `()` | Reset all cached state for snapshot restore (block cache + syscall statics) |
| `vm_sockets_ptr` | `() -> u32` | Address + byte size of the in-memory socket table. The host copies these bytes into snapshot() and writes them back in restoreAndRun() (after the restore reset) so a warm-restored server keeps its listening/connected sockets. |
| `vm_sockets_size` | `() -> u32` | — |
| `vm_status` | `(vm_ptr: u32) -> i32` | The VM's run status (STATUS_*): the canonical name; `debug_status` is a deprecated alias kept until the SDK / catalog tools move to it. |
| `vm_stdin_avail` | `() -> u32` | Readable bytes in this instance's tty ring. |
| `vm_stdin_deliver` | `(ptr: u32, len: u32)` | Put `len` already line-disciplined bytes (at `ptr`) into this instance's tty ring, for its next stdin read. |
| `vm_stdin_eof` | `(_vm_ptr: u32)` | Signal end-of-input on stdin (e.g. host closed the input / Ctrl-D). |
| `vm_stdin_flush` | `()` | Discard this instance's pending tty input (TCSETSF / TCFLSH). |
| `vm_stdin_push` | `(vm_ptr: u32, ptr: u32, len: u32)` | Push `len` host input bytes (at linear-memory `ptr`) into the stdin ring, applying the line discipline (cooked echo/erase or raw passthrough). |
| `vm_stdin_reset` | `()` | Empty this instance's tty ring, edit line and end-of-file mark (a forked instance: pending input stays with the terminal, not duplicated). |
| `vm_stdin_set_interactive` | `(_vm_ptr: u32, on: i32)` | Mark interactive stdin: when true, an empty read parks (blocks) instead of returning EOF. Batch runs leave this false to preserve EOF-on-empty. |
| `vm_stdin_take` | `(ptr: u32, cap: u32) -> i32` | Move up to `cap` readable stdin bytes out of this instance's tty ring into linear memory at `ptr` (the host hands them to a reader in another instance). Returns the count, or -1 for an end-of-file mark and no bytes. |
| `vm_step` | `(vm_ptr: u32, budget: i32) -> i32` | Execute instructions. Returns remaining budget (0 = budget exhausted, <0 = trap/syscall). |
| `vm_struct_size` | `() -> i32` | — |
| `vm_term_sig` | `(vm_ptr: u32) -> i32` | The signal that terminated the guest (0 = it exited normally). When nonzero, vm_exit_code() is 128 + this signal. |
| `vm_tty_enable` | `(vm_ptr: u32, on: i32, cols: u32, rows: u32)` | Enable or disable tty mode for this VM and set the initial window size. When enabled, the std-stream fds report as a terminal (isatty() == true) with cooked-mode termios defaults; when disabled (the default), the tty ioctls return ENOTTY exactly as before. The host (terminal front-end) calls this; batch/node runs leave it off so the V8 init path is unaffected. |
| `vm_tty_set_size` | `(vm_ptr: u32, cols: u32, rows: u32)` | Update the terminal window size (on resize / font zoom). SIGWINCH delivery is wired in the signal-delivery step. |
| `vm_tty_take_isig` | `() -> u32` | The signal the tty line discipline generated (^C → SIGINT, ^\ → SIGQUIT), for the host to send to the foreground process group; 0 if none. Taking it clears it. |
| `vm_version_len` | `() -> u32` | — |
| `vm_version_ptr` | `() -> u32` | — |
| `vm_wake_in_ms` | `(vm_ptr: u32) -> f64` | Milliseconds until a blocked process can go on by itself (its sleep or timeout ends, a timer fires); infinity when only another process or a host event can wake it, zero or less when it is due now. The host sleeps this long while every process is blocked. |

### Terminal (`term_*`)

| Export | Signature | Purpose |
|---|---|---|
| `term_cells_ptr` | `() -> u32` | Pointer to the contiguous cell array (row-major, stride = `term_cols()`, 8 bytes/cell). Valid for `term_cols() * term_rows()` cells. |
| `term_cols` | `() -> u32` | — |
| `term_compose` | `(offset: u32)` | Compose the viewport for scroll `offset` into the `VIEW` buffer. Call before reading `term_view_ptr()`; `offset` is clamped to `term_scroll_max()`. |
| `term_cursor_col` | `() -> u32` | — |
| `term_cursor_row` | `() -> u32` | — |
| `term_feed` | `(ptr: u32, len: u32)` | Feed `len` bytes of guest stdout (at linear-memory address `ptr`) through the parser into the grid. `ptr`/`len` are exactly the values nano passes to the `console_write` host import, so the JS tap forwards them here with no copy. |
| `term_reset` | `(cols: u32, rows: u32)` | (Re)initialise the terminal grid to `cols`×`rows` and clear it. Call once before feeding, and again on resize. |
| `term_rows` | `() -> u32` | — |
| `term_scroll_max` | `() -> u32` | Maximum scroll offset (number of scrollback lines available above the live top). |
| `term_view_ptr` | `() -> u32` | Pointer to the composed viewport (row-major, stride = `term_cols()`, 8 bytes/ cell). Valid for `term_cols() * term_rows()` cells after `term_compose`. |

### Diagnostics (`debug_*`)

| Export | Signature | Purpose |
|---|---|---|
| `debug_baseline_insns` | `() -> u64` | — |
| `debug_block_builds` | `() -> u64` | — |
| `debug_block_full_flushes` | `() -> u64` | Full block-cache flushes caused by guest writes to code (more than 16 dirtied pages between two checks). |
| `debug_block_hits` | `() -> u64` | — |
| `debug_block_insns` | `() -> u64` | — |
| `debug_block_page_flushes` | `() -> u64` | Per-page block invalidations caused by guest writes to code. |
| `debug_fault_addr` | `(vm_ptr: u32) -> u64` | — |
| `debug_fault_pc` | `(vm_ptr: u32) -> u64` | — |
| `debug_pc` | `(vm_ptr: u32) -> u64` | — |
| `debug_read_guest` | `(vm_ptr: u32, addr: u64) -> u32` | — |
| `debug_reg` | `(vm_ptr: u32, reg: u32) -> u64` | — |
| `debug_status` | `(vm_ptr: u32) -> i32` | — |

### Allocator

| Export | Signature | Purpose |
|---|---|---|
| `free` | `(_ptr: u32)` | Free is a no-op for bump allocator |
| `malloc` | `(size: u32) -> u32` | Simple bump allocator - allocates `size` bytes aligned to 8 |
<!-- /GENERATED:exports -->

## FS_PENDING Protocol

When the VM needs filesystem I/O it cannot handle internally:

1. Rust fills the `FsRequest` struct at `vm_fs_request_ptr(vm_ptr)` (offsets:
   `FS_REQUEST` in the generated layout): syscall_nr, fd (the dirfd for `*at`
   calls), arg1–arg3, buf_ptr/buf_len (a guest buffer), and the paths — in full
   (PATH_MAX) at `vm_fs_path_ptr()` / `vm_fs_path2_ptr()`; the 256-byte
   `path`/`path2` fields are legacy copies for pre-ABI-1 hosts.

2. Sets `vm.status = 6` (STATUS_FS_PENDING)

3. JS host reads the request, processes it via MemFS, then:
   - Writes the result to the `a0` register (`VM.x + 10 * 8`)
   - Resets `VM.status` to 0 (STATUS_OK)

4. JS calls `vm_step()` again to resume execution

## Status Codes

| Value | Name | Meaning |
|-------|------|---------|
| 0 | STATUS_OK | Ready to execute |
| 3 | STATUS_FAULT | Process exited or trapped |
| 6 | STATUS_FS_PENDING | Waiting for JS to handle filesystem request |
| 7 | STATUS_EPOLL_BLOCKED | Event loop has no runnable thread; host sets `a0 = -EINTR` (and lets real time / virtual-server connections advance) before resuming |
| 18 | STATUS_RUNNING | Currently executing |

When `vm_step` returns with `status == 7` (STATUS_EPOLL_BLOCKED), the host writes `-EINTR` (`-4`) to `a0`, resets status to `0`, and calls `vm_step` again — this is how `epoll_pwait` yields to the host so timers fire and injected HTTP connections get accepted.
