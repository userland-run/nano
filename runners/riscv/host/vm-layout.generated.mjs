// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// GENERATED from runners/riscv/src/types.rs by
//   NANO_UPDATE_LAYOUT=1 cargo test --lib vm_layout
// Do not edit; CI fails if it drifts from the Rust layout.

/** The wasm ABI these offsets belong to: a `nano.wasm` whose `vm_abi_version()` differs has another layout. */
export const VM_ABI_VERSION = 1;
/** The size of the Vm struct in bytes (`vm_struct_size()`). */
export const VM_STRUCT_SIZE = 12680;
/** The number of guest fd slots in `VM.fd_table`. */
export const MAX_FDS = 64;

/** Byte offsets of the Vm struct's fields from the Vm pointer (`vm_create()`), and its `size`. */
export const VM = Object.freeze({
  size: 12680,
  x: 0,
  pc: 256,
  f: 264,
  fcsr: 520,
  status: 528,
  exit_code: 532,
  insn_budget: 536,
  fault_pc: 544,
  fault_addr: 552,
  brk_start: 560,
  brk_current: 568,
  pid: 576,
  ppid: 580,
  stack_limit: 592,
  fd_table: 600,
  fd_count: 2136,
  fd_configs: 2144,
  fs_request: 2216,
  fs_response: 2768,
  mmap_next_addr: 3312,
  sig_mask: 3320,
  sig_pending: 3328,
  sigaltstack_sp: 3336,
  sigaltstack_size: 3344,
  sigaltstack_flags: 3352,
  tls_base: 3360,
  clear_child_tid: 3368,
  parent_vm: 3376,
  thread_count: 3380,
  pipe_read_fd: 3384,
  pipe_write_fd: 3388,
  eventfd_val: 3392,
  shared_efd: 3396,
  thread_tids: 3440,
  thread_ctids: 3504,
  tty_enabled: 3632,
  ws_row: 3634,
  ws_col: 3636,
  c_iflag: 3640,
  c_oflag: 3644,
  c_cflag: 3648,
  c_lflag: 3652,
  c_cc: 3656,
  c_line: 3675,
  cwd: 3680,
  tid: 3936,
  term_sig: 3944,
  page0_unmapped: 3948,
  run_status: 3952,
  ram_base: 3960,
  ram_size: 3964,
  heap_ptr: 3968,
  thread_area: 3972,
});

/** Byte offsets within one `VM.fd_table` entry, and the entry `size`. */
export const FD_ENTRY = Object.freeze({
  size: 24,
  fd_type: 0,
  host_fd: 4,
  offset: 8,
  flags: 16,
  fd_flags: 20,
});

/** Byte offsets within the FS_PENDING request block (`vm_fs_request_ptr()`), and its `size`. */
export const FS_REQUEST = Object.freeze({
  size: 552,
  syscall_nr: 0,
  fd: 4,
  arg1: 8,
  arg2: 16,
  arg3: 24,
  buf_ptr: 32,
  buf_len: 36,
  path: 40,
  path2: 296,
});

/** Byte offsets within the FS_PENDING response block, and its `size`. */
export const FS_RESPONSE = Object.freeze({
  size: 24,
  result: 0,
  error: 8,
  data_len: 16,
});
