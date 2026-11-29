// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

extern "C" {
    pub fn debug_log(val: i32);
    pub fn abort_js() -> !;
    /// Fill `len` bytes at wasm address `ptr` from the host CSPRNG
    /// (crypto.getRandomValues). Used for getrandom and AT_RANDOM.
    pub fn host_random_fill(ptr: u32, len: u32);
    /// State of host pipe buffer `id`: bits 0-23 = bytes queued (saturated),
    /// bit 24 = a write-end fd is open, bit 25 = a read-end fd is open (in any
    /// live process). Used for ppoll/epoll readiness.
    pub fn host_pipe_state(id: i32) -> u32;
    pub fn emscripten_date_now() -> f64;
    pub fn console_write(fd: i32, ptr: i32, len: i32);
}
