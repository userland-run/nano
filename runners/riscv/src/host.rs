// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

extern "C" {
    pub fn debug_log(val: i32);
    pub fn abort_js() -> !;
    /// Fill `len` bytes at wasm address `ptr` from the host CSPRNG
    /// (crypto.getRandomValues). Used for getrandom and AT_RANDOM.
    pub fn host_random_fill(ptr: u32, len: u32);
    pub fn emscripten_date_now() -> f64;
    pub fn console_write(fd: i32, ptr: i32, len: i32);
}
