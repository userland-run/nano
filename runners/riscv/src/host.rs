// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

extern "C" {
    /// Diagnostics channel: one tagged i32 per event (the `trace` feature logs
    /// every syscall as 0x0A000000 | nr; the host may ignore it).
    pub fn debug_log(val: i32);
    /// Unrecoverable emulator error (Rust panic): the host throws.
    pub fn abort_js() -> !;
    /// Fill `len` bytes at wasm address `ptr` from the host CSPRNG
    /// (crypto.getRandomValues). Used for getrandom and AT_RANDOM.
    pub fn host_random_fill(ptr: u32, len: u32);
    /// State of host pipe buffer `id`: bits 0-23 = bytes queued (saturated),
    /// bit 24 = a write-end fd is open, bit 25 = a read-end fd is open (in any
    /// live process). Used for ppoll/epoll readiness.
    pub fn host_pipe_state(id: i32) -> u32;
    /// Wall-clock time in milliseconds (Date.now()): clocks, timers, sleeps.
    pub fn host_now_ms() -> f64;
    /// Guest output: `len` bytes at linear-memory address `ptr` written to
    /// guest fd `fd` (1 = stdout, 2 = stderr).
    pub fn console_write(fd: i32, ptr: i32, len: i32);
}
