// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// GENERATED from runners/riscv/src/types.rs by
//   NANO_UPDATE_LAYOUT=1 cargo test --lib vm_layout
// Do not edit; CI fails if it drifts from the Rust layout.

/** The wasm ABI these offsets belong to: a `nano.wasm` whose `vm_abi_version()` differs has another layout. */
export const VM_ABI_VERSION = 2;
/** The size of the Vm struct in bytes (`vm_struct_size()`). */
export const VM_STRUCT_SIZE = 38400;
/** The number of guest fd slots in `VM.fd_table`. */
export const MAX_FDS = 1024;
/** Bytes of `VM.cwd`, the NUL-terminated working directory. */
export const CWD_SIZE = 4096;

/** Byte offsets of the Vm struct's fields from the Vm pointer (`vm_create()`), and its `size`. */
export const VM = Object.freeze({
  size: 38400,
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
  stack_limit: 584,
  fd_table: 592,
  fs_request: 25168,
  fs_response: 25208,
  mmap_next_addr: 25232,
  sig_mask: 25240,
  sig_pending: 25248,
  sigaltstack_sp: 25256,
  sigaltstack_size: 25264,
  sigaltstack_flags: 25272,
  tls_base: 25280,
  clear_child_tid: 25288,
  parent_vm: 25296,
  thread_count: 25300,
  pipe_read_fd: 25304,
  pipe_write_fd: 25308,
  eventfd_val: 25312,
  shared_efd: 25316,
  thread_tids: 25320,
  thread_ctids: 25384,
  tty_enabled: 25512,
  ws_row: 25514,
  ws_col: 25516,
  c_iflag: 25520,
  c_oflag: 25524,
  c_cflag: 25528,
  c_lflag: 25532,
  c_cc: 25536,
  c_line: 25555,
  cwd: 25560,
  tid: 29656,
  term_sig: 29664,
  page0_unmapped: 29668,
  run_status: 29672,
  fd_hwm: 29676,
  ram_base: 29680,
  ram_size: 29684,
  heap_ptr: 29688,
  thread_area: 29692,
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
  size: 40,
  syscall_nr: 0,
  fd: 4,
  arg1: 8,
  arg2: 16,
  arg3: 24,
  buf_ptr: 32,
  buf_len: 36,
});

/** Byte offsets within the FS_PENDING response block, and its `size`. */
export const FS_RESPONSE = Object.freeze({
  size: 24,
  result: 0,
  error: 8,
  data_len: 16,
});
