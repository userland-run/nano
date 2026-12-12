// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

// =====================================================================
// A2: self-modifying-code detection
//
// The guest (V8) emits no `fence.i`, so we watch guest stores instead. Pages the
// interpreter has built a block from carry the CODE bit in PAGE_FLAGS (the page
// table below, so a store's permission and code tests are one load and one
// compare); a store into a marked page unmarks it, queues its page number in DIRTY_PAGES and sets
// CODE_DIRTY, and the exec loop drops just the blocks decoded from the queued
// pages before running the next one (cpu::invalidate_dirty_blocks). More than
// DIRTY_MAX distinct pages between two checks overflow into a full flush.
// Unmarking at the store means later data stores into a page that once held
// code (V8 mixes both) cost nothing until a block is decoded from it again.
// Sized to cover the 2GB max guest address space.
// =====================================================================
const NUM_CODE_PAGES: usize = 1 << 19; // 524288 * 4KB = 2GB
/// PAGE_FLAGS bit: a cached block was decoded from this page.
const CODE: u8 = 16;
/// The pages marked CODE since the last clear lie in [CODE_LO, CODE_HI]
/// (CODE_LO > CODE_HI: none), so a clear walks only that span.
static mut CODE_LO: usize = NUM_CODE_PAGES;
static mut CODE_HI: usize = 0;
static mut CODE_DIRTY: bool = false;
/// Pages queued for invalidation; DIRTY_COUNT > DIRTY_MAX = overflowed.
pub const DIRTY_MAX: usize = 16;
static mut DIRTY_PAGES: [u32; DIRTY_MAX] = [0; DIRTY_MAX];
static mut DIRTY_COUNT: usize = 0;

/// Page index of a guest address in PAGE_FLAGS (and DIRTY_PAGES).
#[inline(always)]
pub fn code_page_of(guest_addr: u64) -> u32 {
    ((guest_addr >> 12) as usize & (NUM_CODE_PAGES - 1)) as u32
}

/// A store hit marked page `pg`: unmark it and queue it for invalidation.
/// Out of line and cold: every guest store inlines only the PAGE_FLAGS test,
/// and keeping that path small keeps exec() fast.
#[cold]
#[inline(never)]
unsafe fn dirty_page(pg: usize) {
    PAGE_FLAGS[pg] &= !CODE;
    CODE_DIRTY = true;
    if DIRTY_COUNT < DIRTY_MAX {
        DIRTY_PAGES[DIRTY_COUNT] = pg as u32;
        DIRTY_COUNT += 1;
    } else {
        DIRTY_COUNT = DIRTY_MAX + 1;
    }
}

/// Mark the 4KB page containing `guest_addr` as holding cached code.
#[inline(always)]
pub unsafe fn mark_code_page(guest_addr: u64) {
    let pg = (guest_addr >> 12) as usize & (NUM_CODE_PAGES - 1);
    PAGE_FLAGS[pg] |= CODE;
    if pg < CODE_LO {
        CODE_LO = pg;
    }
    if pg > CODE_HI {
        CODE_HI = pg;
    }
}

/// Clear PAGE_FLAGS' CODE bit on the pages [lo, hi] (word-wise).
unsafe fn strip_code(lo: usize, hi: usize) {
    let t = core::ptr::addr_of_mut!(PAGE_FLAGS) as *mut u8;
    let mask = !(CODE as u64 * 0x0101_0101_0101_0101);
    let mut w = lo & !7;
    while w <= hi {
        let p = t.add(w) as *mut u64;
        p.write_unaligned(p.read_unaligned() & mask);
        w += 8;
    }
}

/// Drop every CODE mark, keeping the permissions.
pub unsafe fn clear_code_marks() {
    if CODE_LO <= CODE_HI {
        strip_code(CODE_LO, CODE_HI);
    }
    CODE_LO = NUM_CODE_PAGES;
    CODE_HI = 0;
}

/// Note a guest store: flag dirty if it lands in a page that holds cached code.
#[inline(always)]
unsafe fn note_store(guest_addr: u64) {
    let pg = (guest_addr >> 12) as usize & (NUM_CODE_PAGES - 1);
    if PAGE_FLAGS[pg] & CODE != 0 {
        dirty_page(pg);
    }
}

/// Range form of note_store for bulk writes (syscall-side write_bytes /
/// zero_mem / copy_within, and host-side writes reported via
/// vm_note_host_write): flag dirty if ANY page in [addr, addr+len) holds cached
/// code, so a block decoded from bytes the host or a syscall later rewrites
/// (e.g. a file read() into a JIT code buffer) is invalidated.
pub unsafe fn note_store_range(addr: u64, len: u64) {
    if len == 0 {
        return;
    }
    let first = addr >> 12;
    let last = addr.saturating_add(len - 1) >> 12;
    let mut pg = first;
    while pg <= last {
        let i = pg as usize & (NUM_CODE_PAGES - 1);
        if PAGE_FLAGS[i] & CODE != 0 {
            dirty_page(i);
        }
        pg += 1;
    }
}

// =====================================================================
// Guest address bounds
//
// Guest RAM is one bump-allocated region; the Vm struct (and the host's
// scratch buffers, thread structs, …) are allocated right AFTER it, and the
// Rust statics (block cache, socket table, …) sit below it. A raw
// `base + addr as u32` therefore let a guest address >= ram_size (or one that
// wraps in the u32 truncation) read/overwrite host-trusted state. Every guest
// access now goes through `ea()`: an in-range address maps to base+addr as
// before; an out-of-range one is redirected to a small static SINK (loads
// read zeros/garbage, stores are discarded). This is a compare + select per
// access — no branch in the hot path — and vm_create pads RAM by
// RAM_GUARD_PAD bytes so an in-range access straddling the end (e.g. an
// 8-byte load at ram_size-4) stays inside the allocation. Out-of-range
// accesses are silently absorbed rather than raising SIGSEGV (the cheap
// option; a guest doing this was already corrupting the VM).
// =====================================================================

/// Bytes of padding allocated after guest RAM (covers an access of up to 8
/// bytes that starts in range but straddles ram_size).
pub const RAM_GUARD_PAD: u32 = 64;

/// Exclusive upper bound for guest addresses (= ram_size). 0 until a VM
/// exists, which routes every access to the sink.
static mut RAM_LIMIT: u64 = 0;

/// Landing zone for out-of-range guest accesses (>= the widest scalar access).
#[repr(align(16))]
#[allow(dead_code)]
struct Sink([u8; 64]);
static mut SINK: Sink = Sink([0; 64]);

/// Set the guest address limit (called whenever ram_size is established).
pub unsafe fn set_ram_limit(ram_size: u32) {
    RAM_LIMIT = ram_size as u64;
    GUEST_SPAN = (ram_size as u64).saturating_sub(GUEST_FLOOR);
}

/// Whether page 0 is unmapped for the running image (Vm.page0_unmapped;
/// applied by exec() at the start of every step, so a fork parent resuming
/// over its child's different image gets its own setting back).
#[inline(always)]
pub unsafe fn set_page0_unmapped(unmapped: bool) {
    let floor = if unmapped { PAGE0 } else { 0 };
    if floor != GUEST_FLOOR {
        GUEST_FLOOR = floor;
        GUEST_SPAN = RAM_LIMIT.saturating_sub(floor);
    }
}

// =====================================================================
// Guest-instruction accesses (v1.0 WS-3c): loads, stores, AMOs and fetches
// executed by the guest use ea_guest(). Page 0 and anything outside RAM map to
// FAULT_ADDR, past wasm's 2 GiB memory maximum, so the access TRAPS; the host
// turns that trap into SIGSEGV for the guest process (a null-pointer deref or
// wild pointer crashes like on Linux instead of silently reading zeros).
// Still one compare + select. Syscall-side copies keep ea()'s silent sink —
// a bad pointer handed to a syscall is EFAULT there, never a signal.
// =====================================================================

const PAGE0: u64 = 4096;
/// First guest address that may be accessed: PAGE0, or 0 when the image maps page 0.
static mut GUEST_FLOOR: u64 = 0;
/// RAM_LIMIT - GUEST_FLOOR: the size of the accessible guest range.
static mut GUEST_SPAN: u64 = 0;
/// Outside every possible linear memory (max 2 GiB): accessing it traps.
const FAULT_ADDR: u32 = 0xFFFF_FF00;

#[inline(always)]
pub unsafe fn ea_guest(base: u32, addr: u64) -> u32 {
    if addr.wrapping_sub(GUEST_FLOOR) < GUEST_SPAN { base.wrapping_add(addr as u32) } else { FAULT_ADDR }
}

// ---- Page permissions (v1.0 WS-3c) ----
// One byte per 4 KiB guest page (PAGE_FLAGS): the access the page DENIES,
// plus the CODE mark above (bit 4), which every permission test ignores. 0, the default,
// allows everything, so a page no mapping call described stays accessible as
// it always was; pages are restricted only by mprotect, munmap, a shrinking
// brk, ELF segment flags and the range below the image. Only the first byte's
// page is checked (an access straddling into a denied page goes through).
// Syscall-side copies (mem::ea) don't consult it.
//
// A denied (or out-of-range) load, store or fetch doesn't trap. The address is
// a branchless select that yields FAULT_SINK instead (ea_sel), and the
// accessor compares the result with the sink's address, so a fault costs no
// extra memory access on the fast path: ld_* returns None and st_* false
// without touching memory (fetches set `faulted()`). The interpreter ends the
// instruction there, uncommitted, and raises a precise SIGSEGV (si_addr, the
// faulting pc), so a guest handler can run, fix the page and resume
// (cpu::mem_fault, syscall::fault_to_handler).
pub const DENY_R: u8 = 1;
pub const DENY_W: u8 = 2;
pub const DENY_X: u8 = 4;
pub const DENY_ALL: u8 = DENY_R | DENY_W | DENY_X;
/// Nothing is mapped here (munmap, a shrinking brk, below the image), as
/// opposed to a mapped PROT_NONE page: SEGV_MAPERR rather than SEGV_ACCERR.
pub const UNMAPPED: u8 = DENY_ALL | 8;
static mut PAGE_FLAGS: [u8; NUM_CODE_PAGES] = [0; NUM_CODE_PAGES];
/// Whether any page is restricted since the last reset (fork snapshots skip
/// the table otherwise).
static mut PROT_USED: bool = false;

#[inline(always)]
fn page_of(addr: u64) -> usize {
    (addr >> 12) as usize & (NUM_CODE_PAGES - 1)
}

/// The access Linux PROT_* bits (1 read, 2 write, 4 exec) deny.
#[inline(always)]
pub fn deny_of_prot(prot: u64) -> u8 {
    (if prot & 1 == 0 { DENY_R } else { 0 }) | (if prot & 2 == 0 { DENY_W } else { 0 }) | (if prot & 4 == 0 { DENY_X } else { 0 })
}

/// Set what every page overlapping [addr, addr + len) denies. Pages losing
/// execute permission drop their decoded blocks, so running them faults.
pub unsafe fn prot_set(addr: u64, len: u64, deny: u8) {
    // Only guest RAM has pages (past it everything faults anyway); a guest's
    // wild munmap length must not turn into a walk over 2^52 pages.
    let end = addr.saturating_add(len).min(RAM_LIMIT);
    if addr >= end {
        return;
    }
    let len = end - addr;
    let first = addr >> 12;
    let last = (end - 1) >> 12;
    let mut p = first;
    while p <= last {
        let f = &mut PAGE_FLAGS[p as usize & (NUM_CODE_PAGES - 1)];
        *f = (*f & CODE) | deny;
        p += 1;
    }
    if deny != 0 {
        PROT_USED = true;
    }
    if deny & DENY_X != 0 {
        note_store_range(addr, len);
    }
}

/// Lift `allow` (DENY_* bits) on every page overlapping [addr, addr + len):
/// the union of permissions when ELF segments share a page.
pub unsafe fn prot_allow(addr: u64, len: u64, allow: u8) {
    let end = addr.saturating_add(len).min(RAM_LIMIT);
    if addr >= end {
        return;
    }
    let first = addr >> 12;
    let last = (end - 1) >> 12;
    let mut p = first;
    while p <= last {
        PAGE_FLAGS[p as usize & (NUM_CODE_PAGES - 1)] &= !allow;
        p += 1;
    }
}

/// Everything accessible again (a new image).
pub unsafe fn prot_reset() {
    if PROT_USED {
        let pages = ((RAM_LIMIT >> 12) as usize).min(NUM_CODE_PAGES);
        let mut i = 0;
        while i < pages {
            PAGE_FLAGS[i] &= CODE;
            i += 1;
        }
        PROT_USED = false;
    }
}

/// What the page at `addr` denies.
#[inline(always)]
pub unsafe fn page_deny(addr: u64) -> u8 {
    PAGE_FLAGS[page_of(addr)] & !CODE
}

/// The table and how many bytes of it are in use (0: nothing is restricted),
/// for the host's fork snapshot. The bytes carry CODE marks, which
/// prot_restored strips again.
pub unsafe fn prot_table() -> (u32, u32) {
    let used = if PROT_USED { ((RAM_LIMIT >> 12) as usize).min(NUM_CODE_PAGES) as u32 } else { 0 };
    (core::ptr::addr_of!(PAGE_FLAGS) as u32, used)
}

/// After the host restored `len` bytes of the table (0: none were saved).
/// The saved bytes' CODE marks are the saving block cache's: stripped, so the
/// caller re-marks the pages of the blocks cached now (cpu::remark_code_pages).
pub unsafe fn prot_restored(len: u32) {
    if len == 0 {
        prot_reset();
    } else {
        PROT_USED = true;
        strip_code(0, (len as usize).min(NUM_CODE_PAGES) - 1);
        CODE_LO = NUM_CODE_PAGES;
        CODE_HI = 0;
    }
}

static mut MEM_FAULT: bool = false;
static mut MEM_FAULT_ADDR: u64 = 0;
/// The last fault hit an unmapped address (SEGV_MAPERR), not a protected page (SEGV_ACCERR).
static mut MEM_FAULT_MAPERR: bool = false;
/// Where a faulting access lands instead: loads read zeros, stores vanish.
static mut FAULT_SINK: [u64; 2] = [0; 2];

#[cold]
#[inline(never)]
unsafe fn fault_sink(addr: u64) -> u32 {
    MEM_FAULT = true;
    MEM_FAULT_ADDR = addr;
    MEM_FAULT_MAPERR = addr.wrapping_sub(GUEST_FLOOR) >= GUEST_SPAN || PAGE_FLAGS[page_of(addr)] & 8 != 0;
    FAULT_SINK = [0; 2];
    core::ptr::addr_of_mut!(FAULT_SINK) as u32
}

#[inline(always)]
unsafe fn ea_checked(base: u32, addr: u64, deny: u8) -> u32 {
    if addr.wrapping_sub(GUEST_FLOOR) < GUEST_SPAN && PAGE_FLAGS[page_of(addr)] & deny == 0 {
        base.wrapping_add(addr as u32)
    } else {
        fault_sink(addr)
    }
}

#[inline(always)]
unsafe fn access_ok(addr: u64, deny: u8) -> bool {
    addr.wrapping_sub(GUEST_FLOOR) < GUEST_SPAN && PAGE_FLAGS[page_of(addr)] & deny == 0
}

/// Record a denied access (cold); the caller then raises SIGSEGV.
#[cold]
#[inline(never)]
unsafe fn fault_at(addr: u64) {
    MEM_FAULT = true;
    MEM_FAULT_ADDR = addr;
    MEM_FAULT_MAPERR = addr.wrapping_sub(GUEST_FLOOR) >= GUEST_SPAN || PAGE_FLAGS[page_of(addr)] & 8 != 0;
}

// The interpreter's guest loads and stores: the permission test is the only
// branch, and a denied access returns None / false (recorded by fault_at)
// without touching memory, so the instruction ends uncommitted.
/// Branchless: the guest address, or FAULT_SINK when the page denies `deny`.
#[inline(always)]
unsafe fn ea_sel(base: u32, addr: u64, deny: u8) -> u32 {
    let sink = core::ptr::addr_of_mut!(FAULT_SINK) as u32;
    if access_ok(addr, deny) { base.wrapping_add(addr as u32) } else { sink }
}
macro_rules! guest_load {
    ($name:ident, $t:ty) => {
        #[inline(always)]
        pub unsafe fn $name(base: u32, addr: u64) -> Option<$t> {
            let ea = ea_sel(base, addr, DENY_R);
            let v = (ea as *const $t).read_unaligned();
            if ea == core::ptr::addr_of_mut!(FAULT_SINK) as u32 {
                fault_at(addr);
                None
            } else {
                Some(v)
            }
        }
    };
}
// A store's fast path is one PAGE_FLAGS load for both tests: neither denied
// nor a page holding decoded code (store_slow sorts out which).
macro_rules! guest_store {
    ($name:ident, $t:ty) => {
        #[inline(always)]
        pub unsafe fn $name(base: u32, addr: u64, val: $t) -> bool {
            let ea = ea_sel(base, addr, DENY_W | CODE);
            if ea == core::ptr::addr_of_mut!(FAULT_SINK) as u32 {
                return store_slow(base, addr, val);
            }
            (ea as *mut $t).write_unaligned(val);
            true
        }
    };
}

/// A store off the fast path: denied (recorded; the instruction faults) or
/// into a page with decoded code (queued for invalidation; the store goes ahead).
#[cold]
#[inline(never)]
unsafe fn store_slow<T>(base: u32, addr: u64, val: T) -> bool {
    if access_ok(addr, DENY_W) {
        note_store(addr);
        (base.wrapping_add(addr as u32) as *mut T).write_unaligned(val);
        true
    } else {
        fault_at(addr);
        false
    }
}
guest_load!(ld_u8, u8);
guest_load!(ld_u16, u16);
guest_load!(ld_u32, u32);
guest_load!(ld_u64, u64);
guest_load!(ld_i8, i8);
guest_load!(ld_i16, i16);
guest_load!(ld_i32, i32);
guest_store!(st_u8, u8);
guest_store!(st_u16, u16);
guest_store!(st_u32, u32);
guest_store!(st_u64, u64);

/// Whether a guest access since the last take_fault() was denied.
#[inline(always)]
pub unsafe fn faulted() -> bool {
    MEM_FAULT
}

/// Clear the fault flag; returns the faulting address and whether it was unmapped.
pub unsafe fn take_fault() -> (u64, bool) {
    MEM_FAULT = false;
    (MEM_FAULT_ADDR, MEM_FAULT_MAPERR)
}

/// Whether the last fault taken was SEGV_MAPERR (else SEGV_ACCERR).
pub unsafe fn last_fault_maperr() -> bool {
    MEM_FAULT_MAPERR
}

/// An instruction fetch: traps on a page without execute permission.
#[inline(always)]
pub unsafe fn ea_guest_x(base: u32, addr: u64) -> u32 {
    ea_checked(base, addr, DENY_X)
}

/// Whether the page at `addr` may be executed (the block builder stops before
/// one that may not, so only an instruction actually reached faults).
#[inline(always)]
pub unsafe fn exec_ok(addr: u64) -> bool {
    PAGE_FLAGS[page_of(addr)] & DENY_X == 0
}


/// True when the guest may access all of [addr, addr+len) in the ways `deny`
/// names (DENY_R, DENY_W): in RAM, above an unmapped page 0, on no page that
/// denies them. Linux's copy_{from,to}_user fault (EFAULT) where this is
/// false. An empty range is always fine (`read(fd, NULL, 0)` returns 0).
pub unsafe fn user_access(addr: u64, len: u64, deny: u8) -> bool {
    if len == 0 {
        return true;
    }
    if !range_ok(addr, len) || addr < GUEST_FLOOR {
        return false;
    }
    let mut p = addr & !0xfff;
    while p < addr + len {
        if PAGE_FLAGS[page_of(p)] & deny != 0 {
            return false;
        }
        p += 4096;
    }
    true
}

/// A syscall may read [addr, addr+len) from the guest (an input argument).
pub unsafe fn user_readable(addr: u64, len: u64) -> bool {
    user_access(addr, len, DENY_R)
}

/// A syscall may write [addr, addr+len) to the guest (an output argument).
pub unsafe fn user_writable(addr: u64, len: u64) -> bool {
    user_access(addr, len, DENY_W)
}

/// Both: an in/out argument (ppoll's pollfds, select's fd sets).
pub unsafe fn user_rw(addr: u64, len: u64) -> bool {
    user_access(addr, len, DENY_R | DENY_W)
}

/// True when [addr, addr+len) lies entirely inside guest RAM.
#[inline(always)]
pub unsafe fn range_ok(addr: u64, len: u64) -> bool {
    addr <= RAM_LIMIT && len <= RAM_LIMIT - addr
}

/// Effective linear-memory address of a scalar guest access (<= 8 bytes).
#[inline(always)]
pub unsafe fn ea(base: u32, addr: u64) -> u32 {
    let sink = core::ptr::addr_of_mut!(SINK) as u32;
    if addr < RAM_LIMIT { base.wrapping_add(addr as u32) } else { sink }
}

/// Whether a store hit cached code since the last take_dirty_pages (polled at
/// the exec loop top: one load).
#[inline(always)]
pub unsafe fn code_dirty() -> bool {
    CODE_DIRTY
}

/// The queued dirty pages (None = overflowed: flush everything), cleared.
pub unsafe fn take_dirty_pages() -> Option<([u32; DIRTY_MAX], usize)> {
    let n = DIRTY_COUNT;
    CODE_DIRTY = false;
    DIRTY_COUNT = 0;
    if n > DIRTY_MAX { None } else { Some((DIRTY_PAGES, n)) }
}

/// Clear all code-page marks (on program load / snapshot restore).
pub unsafe fn clear_code_pages() {
    clear_code_marks();
    clear_code_dirty();
}

/// Forget pending dirty-code pages (the code-page table itself untouched).
pub unsafe fn clear_code_dirty() {
    CODE_DIRTY = false;
    DIRTY_COUNT = 0;
}

// Opt-in diagnostic (cargo feature `memcheck`, off by default → zero cost):
// log any guest access whose effective address leaves linear memory, or whose
// u64 address truncates in the `addr as u32` cast (silent aliasing). Each hit
// is emitted via debug_log as addr (3 words) + guest pc (2 words) so the host
// can symbolize the faulting guest instruction. Costs a memory_size() per
// access, so it's only compiled into `--features memcheck` debug builds. This
// is how the Intl.Segmenter/NULL-BreakIterator guest fault was root-caused.
#[cfg(feature = "memcheck")]
static mut DBG_PC: u64 = 0;

/// Record the guest pc of the instruction about to execute (memcheck builds).
#[cfg(feature = "memcheck")]
#[inline(always)]
pub unsafe fn set_dbg_pc(pc: u64) {
    DBG_PC = pc;
}

#[cfg(feature = "memcheck")]
#[inline(always)]
unsafe fn dbg_check(base: u32, addr: u64, len: u64) {
    let eff = base as u64 + (addr as u32) as u64;
    let mem = (core::arch::wasm32::memory_size(0) as u64) * 65536;
    if eff + len > mem || addr > u32::MAX as u64 {
        crate::host::debug_log((0x7A000000u32 | ((addr & 0xFFFFFF) as u32)) as i32);
        crate::host::debug_log((0x7B000000u32 | (((addr >> 24) & 0xFFFFFF) as u32)) as i32);
        crate::host::debug_log((0x7C000000u32 | (((addr >> 48) & 0xFFFF) as u32)) as i32);
        crate::host::debug_log((0x7D000000u32 | ((DBG_PC & 0xFFFFFF) as u32)) as i32);
        crate::host::debug_log((0x7E000000u32 | (((DBG_PC >> 24) & 0xFFFFFF) as u32)) as i32);
    }
}
#[cfg(not(feature = "memcheck"))]
#[inline(always)]
unsafe fn dbg_check(_base: u32, _addr: u64, _len: u64) {}

/// Read u8 from guest address
#[inline(always)]
pub unsafe fn read_u8(base: u32, addr: u64) -> u8 {
    dbg_check(base, addr, 1);
    *(ea(base, addr) as *const u8)
}

/// Read u16 LE from guest address (single WASM i32.load16_u)
#[inline(always)]
pub unsafe fn read_u16(base: u32, addr: u64) -> u16 {
    dbg_check(base, addr, 2);
    (ea(base, addr) as *const u16).read_unaligned()
}

/// Read u32 LE from guest address (single WASM i32.load)
#[inline(always)]
pub unsafe fn read_u32(base: u32, addr: u64) -> u32 {
    dbg_check(base, addr, 4);
    (ea(base, addr) as *const u32).read_unaligned()
}

/// Read u64 LE from guest address (single WASM i64.load)
#[inline(always)]
pub unsafe fn read_u64(base: u32, addr: u64) -> u64 {
    dbg_check(base, addr, 8);
    (ea(base, addr) as *const u64).read_unaligned()
}

/// Read i8 from guest address
#[inline(always)]
pub unsafe fn read_i8(base: u32, addr: u64) -> i8 {
    read_u8(base, addr) as i8
}

/// Read i16 from guest address
#[inline(always)]
pub unsafe fn read_i16(base: u32, addr: u64) -> i16 {
    read_u16(base, addr) as i16
}

/// Read i32 from guest address
#[inline(always)]
pub unsafe fn read_i32(base: u32, addr: u64) -> i32 {
    read_u32(base, addr) as i32
}

/// Read i64 from guest address
#[inline(always)]
pub unsafe fn read_i64(base: u32, addr: u64) -> i64 {
    read_u64(base, addr) as i64
}

/// Write u8 to guest address
#[inline(always)]
pub unsafe fn write_u8(base: u32, addr: u64, val: u8) {
    dbg_check(base, addr, 1);
    note_store(addr);
    *(ea(base, addr) as *mut u8) = val;
}

/// Write u16 LE to guest address (single WASM i32.store16)
#[inline(always)]
pub unsafe fn write_u16(base: u32, addr: u64, val: u16) {
    dbg_check(base, addr, 2);
    note_store(addr);
    (ea(base, addr) as *mut u16).write_unaligned(val);
}

/// Write u32 LE to guest address (single WASM i32.store)
#[inline(always)]
pub unsafe fn write_u32(base: u32, addr: u64, val: u32) {
    dbg_check(base, addr, 4);
    note_store(addr);
    (ea(base, addr) as *mut u32).write_unaligned(val);
}

/// Write u64 LE to guest address (single WASM i64.store)
#[inline(always)]
pub unsafe fn write_u64(base: u32, addr: u64, val: u64) {
    dbg_check(base, addr, 8);
    note_store(addr);
    (ea(base, addr) as *mut u64).write_unaligned(val);
}

/// Write a byte slice to guest memory (no-op if the range is out of bounds)
#[inline]
pub unsafe fn write_bytes(base: u32, addr: u64, data: &[u8]) {
    dbg_check(base, addr, data.len() as u64);
    if !range_ok(addr, data.len() as u64) {
        return;
    }
    note_store_range(addr, data.len() as u64);
    let dst = (base + addr as u32) as *mut u8;
    core::ptr::copy_nonoverlapping(data.as_ptr(), dst, data.len());
}

/// Read bytes from guest memory into a slice (zero-filled if out of bounds)
#[inline]
pub unsafe fn read_bytes(base: u32, addr: u64, buf: &mut [u8]) {
    dbg_check(base, addr, buf.len() as u64);
    if !range_ok(addr, buf.len() as u64) {
        buf.fill(0);
        return;
    }
    let src = (base + addr as u32) as *const u8;
    core::ptr::copy_nonoverlapping(src, buf.as_mut_ptr(), buf.len());
}

/// Zero a region of guest memory (no-op if the range is out of bounds)
#[inline]
pub unsafe fn zero_mem(base: u32, addr: u64, len: usize) {
    dbg_check(base, addr, len as u64);
    if !range_ok(addr, len as u64) {
        return;
    }
    note_store_range(addr, len as u64);
    let dst = (base + addr as u32) as *mut u8;
    core::ptr::write_bytes(dst, 0, len);
}

/// Copy a region of guest memory (handles overlapping via memmove; no-op if
/// either range is out of bounds)
#[inline]
pub unsafe fn copy_within(base: u32, src_addr: u64, dst_addr: u64, len: usize) {
    dbg_check(base, src_addr, len as u64);
    dbg_check(base, dst_addr, len as u64);
    if !range_ok(src_addr, len as u64) || !range_ok(dst_addr, len as u64) {
        return;
    }
    note_store_range(dst_addr, len as u64);
    let src = (base + src_addr as u32) as *const u8;
    let dst = (base + dst_addr as u32) as *mut u8;
    core::ptr::copy(src, dst, len); // handles overlap
}

/// Get a raw pointer into guest memory (bounds-guarded like a scalar access)
#[inline(always)]
pub unsafe fn guest_ptr(base: u32, addr: u64) -> *mut u8 {
    ea(base, addr) as *mut u8
}

/// Read a null-terminated string from guest memory (up to buf.len()-1 bytes).
/// Returns the length; stops at the end of guest RAM.
pub unsafe fn read_cstr(base: u32, addr: u64, buf: &mut [u8]) -> usize {
    let max = buf.len() - 1;
    let mut i = 0;
    while i < max {
        let a = addr.wrapping_add(i as u64);
        if a >= RAM_LIMIT {
            break;
        }
        let b = *((base + a as u32) as *const u8);
        if b == 0 {
            break;
        }
        buf[i] = b;
        i += 1;
    }
    buf[i] = 0;
    i
}

/// Copy a NUL-terminated guest string into `dst` (capacity `cap`, including the
/// NUL). Returns the length (excluding the NUL), or a negative errno:
/// -36 ENAMETOOLONG when no NUL fits in `cap`, -14 EFAULT when the string runs
/// off the end of guest RAM. Never truncates silently.
pub unsafe fn copy_cstr(base: u32, addr: u64, dst: *mut u8, cap: usize) -> i64 {
    let mut i = 0usize;
    while i < cap {
        let a = addr.wrapping_add(i as u64);
        if a >= RAM_LIMIT {
            *dst = 0;
            return -14; // EFAULT
        }
        let b = *((base + a as u32) as *const u8);
        *dst.add(i) = b;
        if b == 0 {
            return i as i64;
        }
        i += 1;
    }
    *dst = 0;
    -36 // ENAMETOOLONG
}

/// Get length of null-terminated guest string (stops at the end of guest RAM)
pub unsafe fn strlen_guest(base: u32, addr: u64) -> usize {
    let mut i = 0;
    loop {
        let a = addr.wrapping_add(i as u64);
        if a >= RAM_LIMIT || *((base + a as u32) as *const u8) == 0 {
            return i;
        }
        i += 1;
    }
}
