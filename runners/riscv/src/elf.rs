// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

use crate::mem;
use crate::types::*;

// ELF64 constants
const EI_MAG: [u8; 4] = [0x7F, b'E', b'L', b'F'];
const ELFCLASS64: u8 = 2;
const ELFDATA2LSB: u8 = 1;
const EM_RISCV: u16 = 0xF3;
const PT_LOAD: u32 = 1;
const PT_TLS: u32 = 7;

// Auxiliary vector types
const AT_NULL: u64 = 0;
const AT_PHDR: u64 = 3;
const AT_PHENT: u64 = 4;
const AT_PHNUM: u64 = 5;
const AT_PAGESZ: u64 = 6;
const AT_ENTRY: u64 = 9;
const AT_BASE: u64 = 7;
const AT_HWCAP: u64 = 16;
const AT_CLKTCK: u64 = 17;
const AT_RANDOM: u64 = 25;

/// Result of ELF loading
pub struct ElfLoadResult {
    pub entry: u64,
    pub phdr_addr: u64,
    pub phentsize: u64,
    pub phnum: u64,
}

/// Load an ELF64 RISC-V binary into guest memory.
/// Returns ElfLoadResult with entry point and phdr info, or entry=0 on failure.
/// Load address of a position-independent (ET_DYN) program; ET_EXEC images
/// load at their own vaddrs.
pub const PIE_BASE: u64 = 0x10000;

/// Load the program image staged at elf_addr (sets brk, the mmap base, TLS
/// and the page-0 policy).
pub unsafe fn load(vm: &mut Vm, elf_addr: u64, elf_size: u32) -> ElfLoadResult {
    load_image(vm, elf_addr, elf_size, None)
}

/// Load a program interpreter (PT_INTERP, e.g. ld-musl) staged at elf_addr
/// -- an ET_DYN image -- at `base`, after the program is in place. The mmap
/// region continues above it. Returns its (biased) entry, 0 on failure.
pub unsafe fn load_interp(vm: &mut Vm, elf_addr: u64, elf_size: u32, base: u64) -> u64 {
    load_image(vm, elf_addr, elf_size, Some(base)).entry
}

unsafe fn load_image(vm: &mut Vm, elf_addr: u64, elf_size: u32, interp_base: Option<u64>) -> ElfLoadResult {
    let fail = ElfLoadResult { entry: 0, phdr_addr: 0, phentsize: 0, phnum: 0 };
    // Validate ELF header
    if elf_size < 64 {
        return fail;
    }

    // Check magic
    for i in 0..4 {
        if mem::read_u8(vm.ram_base, elf_addr + i as u64) != EI_MAG[i] {
            return fail;
        }
    }

    // Check class (64-bit) and endianness (little)
    if mem::read_u8(vm.ram_base, elf_addr + 4) != ELFCLASS64 {
        return fail;
    }
    if mem::read_u8(vm.ram_base, elf_addr + 5) != ELFDATA2LSB {
        return fail;
    }

    // Check machine type
    let e_machine = mem::read_u16(vm.ram_base, elf_addr + 18);
    if e_machine != EM_RISCV {
        return fail;
    }

    // ET_EXEC loads at its vaddrs; ET_DYN (a PIE program, or an
    // interpreter) at a load bias added to every vaddr.
    let e_type = mem::read_u16(vm.ram_base, elf_addr + 16);
    if e_type != 2 && e_type != 3 {
        return fail;
    }
    let is_main = interp_base.is_none();
    if !is_main && e_type != 3 {
        return fail; // an interpreter must be position-independent
    }
    let bias = match interp_base {
        Some(b) => b,
        None => if e_type == 3 { PIE_BASE } else { 0 },
    };
    let e_entry = mem::read_u64(vm.ram_base, elf_addr + 24).wrapping_add(bias);
    let e_phoff = mem::read_u64(vm.ram_base, elf_addr + 32);
    let e_phentsize = mem::read_u16(vm.ram_base, elf_addr + 54) as u64;
    let e_phnum = mem::read_u16(vm.ram_base, elf_addr + 56) as u64;

    let mut highest_addr: u64 = 0;
    let mut phdr_guest_addr: u64 = 0;
    let mut tls_addr: u64 = 0;
    let mut tls_memsz: u64 = 0;
    let mut tls_filesz: u64 = 0;
    let mut tls_align: u64 = 0;

    // Two-pass ELF loading to handle overlapping ELF source and segment destinations.
    // When the ELF file is at guest offset 0, loading segment 0 to a higher VA
    // can overwrite the source data needed for later segments.
    //
    let mut maps_page0 = false;
    // Pass 1: Collect PT_LOAD info and metadata (TLS, phdr addr, highest_addr).
    // Pass 2: Load segments from highest file offset to lowest, so later segments'
    //         source data is read before being overwritten by earlier segments.

    // Max 8 PT_LOAD segments (typical ELFs have 2-4)
    let mut loads: [(u64, u64, u64, u64); 8] = [(0, 0, 0, 0); 8]; // (p_offset, p_vaddr, p_filesz, p_memsz)
    let mut load_flags = [0u32; 8]; // p_flags: PF_X 1, PF_W 2, PF_R 4
    let mut n_loads: usize = 0;

    // Pass 1: Scan headers
    let mut i: u64 = 0;
    while i < e_phnum {
        let ph_off = elf_addr + e_phoff + i * e_phentsize;

        let p_type = mem::read_u32(vm.ram_base, ph_off);
        let p_flags = mem::read_u32(vm.ram_base, ph_off + 4);
        let p_offset = mem::read_u64(vm.ram_base, ph_off + 8);
        let p_vaddr = mem::read_u64(vm.ram_base, ph_off + 16).wrapping_add(bias);
        let p_filesz = mem::read_u64(vm.ram_base, ph_off + 32);
        let p_memsz = mem::read_u64(vm.ram_base, ph_off + 40);
        let _p_align = mem::read_u64(vm.ram_base, ph_off + 48);

        if p_type == PT_LOAD {
            if p_vaddr < 4096 && p_memsz > 0 {
                maps_page0 = true;
            }
            if n_loads < 8 {
                loads[n_loads] = (p_offset, p_vaddr, p_filesz, p_memsz);
                load_flags[n_loads] = p_flags;
                n_loads += 1;
            }

            let seg_end = p_vaddr + p_memsz;
            if seg_end > highest_addr {
                highest_addr = seg_end;
            }

            // Track where phdr is loaded for AT_PHDR
            if p_offset <= e_phoff && e_phoff < p_offset + p_filesz {
                phdr_guest_addr = p_vaddr + (e_phoff - p_offset);
            }
        } else if p_type == PT_TLS {
            tls_addr = p_vaddr;
            tls_memsz = p_memsz;
            tls_filesz = p_filesz;
            tls_align = _p_align;
        }

        i += 1;
    }

    // Pass 2: Load segments from highest file offset to lowest
    // Simple selection sort by p_offset descending
    // Page 0 faults (SIGSEGV on a null deref) unless the image maps it —
    // a binary linked at address 0 (e.g. this busybox) runs code there.
    if is_main {
        vm.page0_unmapped = if maps_page0 { 0 } else { 1 };
    }

    let mut loaded = [false; 8];
    let mut pass: usize = 0;
    while pass < n_loads {
        // Find unloaded segment with highest p_offset
        let mut best: usize = 0;
        let mut best_off: u64 = 0;
        let mut found = false;
        let mut k: usize = 0;
        while k < n_loads {
            if !loaded[k] && (!found || loads[k].0 > best_off) {
                best = k;
                best_off = loads[k].0;
                found = true;
            }
            k += 1;
        }
        loaded[best] = true;

        let (p_offset, p_vaddr, p_filesz, p_memsz) = loads[best];

        // The image is guest-supplied (execve of any VFS file): a segment whose
        // source or destination leaves guest RAM would let the raw copy below
        // overwrite host state (the Vm struct sits right after RAM). Refuse it.
        let span = if p_memsz > p_filesz { p_memsz } else { p_filesz };
        let src_ok = match elf_addr.checked_add(p_offset) {
            Some(a) => mem::range_ok(a, p_filesz),
            None => false,
        };
        if !src_ok || !mem::range_ok(p_vaddr, span) {
            return fail;
        }

        // Copy file data using physical pointers (memmove-safe)
        if p_filesz > 0 {
            let src_phys = (vm.ram_base as u64 + elf_addr + p_offset) as *const u8;
            let dst_phys = (vm.ram_base as u64 + p_vaddr) as *mut u8;
            core::ptr::copy(src_phys, dst_phys, p_filesz as usize);
        }
        // Zero BSS (memsz > filesz)
        if p_memsz > p_filesz {
            mem::zero_mem(vm.ram_base, p_vaddr + p_filesz, (p_memsz - p_filesz) as usize);
        }

        pass += 1;
    }

    // Page permissions (WS-3c): each segment's pages get its p_flags, the
    // union where segments share a page. A new program starts from a clean
    // table, and the pages below its first segment are unmapped.
    if is_main {
        mem::prot_reset();
    }
    let mut lowest = u64::MAX;
    let mut k = 0;
    while k < n_loads {
        let (_, v, _, msz) = loads[k];
        mem::prot_set(v, msz, mem::DENY_ALL);
        if msz > 0 && v < lowest {
            lowest = v;
        }
        k += 1;
    }
    k = 0;
    while k < n_loads {
        let (_, v, _, msz) = loads[k];
        let f = load_flags[k];
        let allow = (if f & 4 != 0 { mem::DENY_R } else { 0 }) | (if f & 2 != 0 { mem::DENY_W } else { 0 }) | (if f & 1 != 0 { mem::DENY_X } else { 0 });
        mem::prot_allow(v, msz, allow);
        k += 1;
    }
    if is_main && lowest != u64::MAX && lowest >= PAGE_SIZE {
        mem::prot_set(0, lowest & PAGE_MASK, mem::UNMAPPED);
    }

    // Set up brk at page-aligned boundary above highest segment
    let brk_start = (highest_addr + PAGE_SIZE - 1) & PAGE_MASK;
    if !is_main {
        // The interpreter's staging copy (well away from its destination)
        // and its last page's tail must not surface as fresh memory; the
        // program's mmap region continues above it.
        mem::zero_mem(vm.ram_base, elf_addr, elf_size as usize);
        if brk_start > highest_addr {
            mem::zero_mem(vm.ram_base, highest_addr, (brk_start - highest_addr) as usize);
        }
        vm.mmap_next_addr = brk_start;
        return ElfLoadResult { entry: e_entry, phdr_addr: phdr_guest_addr, phentsize: e_phentsize, phnum: e_phnum };
    }
    vm.brk_start = brk_start;
    vm.brk_current = brk_start;

    // The host staged the whole file at elf_addr; only the segments were
    // copied into place. Every staged byte the image doesn't cover — symbol
    // tables past the last segment, the pages below the first — plus the
    // last page's tail would otherwise surface as "fresh" heap/mmap memory
    // (the allocators treat never-used memory as zero). Zero them.
    let mut order = [0usize; 8];
    let mut i = 0;
    while i < n_loads {
        order[i] = i;
        i += 1;
    }
    // insertion sort by vaddr (n ≤ 8)
    let mut a = 1;
    while a < n_loads {
        let mut b = a;
        while b > 0 && loads[order[b - 1]].1 > loads[order[b]].1 {
            order.swap(b - 1, b);
            b -= 1;
        }
        a += 1;
    }
    let staged_end = elf_addr + elf_size as u64;
    let mut cursor = elf_addr;
    let mut k = 0;
    while k < n_loads {
        let (_, v, _, msz) = loads[order[k]];
        if v > cursor {
            let stop = if v < staged_end { v } else { staged_end };
            if stop > cursor {
                mem::zero_mem(vm.ram_base, cursor, (stop - cursor) as usize);
            }
        }
        if v + msz > cursor {
            cursor = v + msz;
        }
        k += 1;
    }
    if staged_end > cursor {
        mem::zero_mem(vm.ram_base, cursor, (staged_end - cursor) as usize);
    }
    if brk_start > highest_addr {
        mem::zero_mem(vm.ram_base, highest_addr, (brk_start - highest_addr) as usize);
    }

    // mmap region starts above the brk span
    vm.mmap_next_addr = brk_start + crate::syscall::BRK_SPAN;
    // New program image → drop any munmap free-list entries from a prior run so
    // stale address ranges are never handed back to the fresh program.
    crate::syscall::reset_mmap_free();

    // Store TLS info
    if tls_memsz > 0 {
        vm.tls_base = tls_addr;
    }

    // Return entry point and phdr info
    ElfLoadResult {
        entry: e_entry,
        phdr_addr: phdr_guest_addr,
        phentsize: e_phentsize,
        phnum: e_phnum,
    }
}

/// Set up the initial user stack with argc, argv, envp, and auxvec.
/// Returns the final stack pointer.
pub unsafe fn setup_stack(
    vm: &mut Vm,
    sp: u64,
    entry: u64,
    argc: i32,
    argv_ptrs: &[u64],
    envp_ptrs: &[u64],
    phdr_addr: u64,
    phent: u64,
    phnum: u64,
    interp_base: u64,
) -> u64 {
    // Stack grows downward. Layout:
    // [random bytes (16)] [padding] [auxvec] [envp NULL] [envp ptrs] [argv NULL] [argv ptrs] [argc]

    let mut sp = sp;

    // 16 bytes for AT_RANDOM from the host CSPRNG (libc seeds its stack
    // canary and pointer guard from these).
    sp -= 16;
    let random_addr = sp;
    crate::host::host_random_fill(mem::ea(vm.ram_base, sp), 16);

    // Align to 16 bytes
    sp &= !0xF;

    // Auxiliary vector (grows downward, will be reversed)
    // We build auxvec as pairs (type, value) going downward
    // AT_HWCAP for rv64gc: I(8) M(12) A(0) F(5) D(3) C(2) = 0x112D
    let auxvec: [(u64, u64); 10] = [
        (AT_NULL, 0),
        (AT_RANDOM, random_addr),
        (AT_CLKTCK, 100),
        (AT_HWCAP, 0x112D),
        (AT_PAGESZ, 4096),
        (AT_ENTRY, entry),
        (AT_PHNUM, phnum),
        (AT_PHENT, phent),
        (AT_PHDR, phdr_addr),
        (AT_BASE, interp_base),
    ];

    // Calculate total size needed on stack
    let auxvec_size = auxvec.len() * 16; // 7 pairs * 16 bytes
    let envp_size = (envp_ptrs.len() + 1) * 8; // envp[] + NULL
    let argv_size = (argv_ptrs.len() + 1) * 8; // argv[] + NULL
    let argc_size = 8;
    let total = argc_size + argv_size + envp_size + auxvec_size;

    sp -= total as u64;
    sp &= !0xF; // 16-byte align

    let mut pos = sp;

    // argc
    mem::write_u64(vm.ram_base, pos, argc as u64);
    pos += 8;

    // argv pointers
    for ptr in argv_ptrs {
        mem::write_u64(vm.ram_base, pos, *ptr);
        pos += 8;
    }
    mem::write_u64(vm.ram_base, pos, 0); // NULL terminator
    pos += 8;

    // envp pointers
    for ptr in envp_ptrs {
        mem::write_u64(vm.ram_base, pos, *ptr);
        pos += 8;
    }
    mem::write_u64(vm.ram_base, pos, 0); // NULL terminator
    pos += 8;

    // auxvec (AT_PHDR first, AT_NULL last)
    for i in (0..auxvec.len()).rev() {
        mem::write_u64(vm.ram_base, pos, auxvec[i].0);
        pos += 8;
        mem::write_u64(vm.ram_base, pos, auxvec[i].1);
        pos += 8;
    }

    sp
}
