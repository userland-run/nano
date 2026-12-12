// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

use crate::decode;
use crate::mem;
use crate::syscall;
use crate::types::*;


// =====================================================================
// Basic Block Cache — pre-decoded instruction sequences for hot loops
// =====================================================================

const MAX_BLOCK_OPS: usize = 64;
const BLOCK_CACHE_SIZE: usize = 16384; // direct-mapped, power-of-2 (C2: 4x to cut aliasing)

// Op IDs — dense u8 identifiers for pre-decoded instructions
const OP_LD: u8 = 0;
const OP_LW: u8 = 1;
const OP_LWU: u8 = 2;
const OP_LOAD_OTHER: u8 = 3; // LB/LBU/LH/LHU — dispatch by f3
const OP_SD: u8 = 4;
const OP_SW: u8 = 5;
const OP_STORE_OTHER: u8 = 6; // SB/SH — dispatch by f3
const OP_ADDI: u8 = 7;
const OP_ANDI: u8 = 8;
const OP_ORI: u8 = 9;
const OP_XORI: u8 = 10;
const OP_SLTI: u8 = 11; // SLTI/SLTIU by f3
const OP_SLLI: u8 = 12;
const OP_SRLI: u8 = 13;
const OP_SRAI: u8 = 14;
const OP_ADDIW: u8 = 15;
const OP_IMM32_SHIFT: u8 = 16; // SLLIW/SRLIW/SRAIW
const OP_ADD: u8 = 17;
const OP_SUB: u8 = 18;
const OP_OP_BITWISE: u8 = 19; // AND/OR/XOR by f3
const OP_OP_SHIFT: u8 = 20; // SLL/SRL/SRA by f3+f7b5
const OP_OP_CMP: u8 = 21; // SLT/SLTU by f3
const OP_MUL: u8 = 22; // MUL/MULH/MULHSU/MULHU by f3
const OP_DIV: u8 = 23; // DIV/DIVU/REM/REMU by f3
const OP_ADDW: u8 = 24;
const OP_SUBW: u8 = 25;
const OP_OP32_SHIFT: u8 = 26; // SLLW/SRLW/SRAW
const OP_OP32_MULDIV: u8 = 27; // MULW/DIVW/REMW
const OP_LUI: u8 = 28;
const OP_AUIPC: u8 = 29;
const OP_JAL: u8 = 30; // terminator
const OP_JALR: u8 = 31; // terminator
const OP_BEQ: u8 = 32; // terminator
const OP_BNE: u8 = 33; // terminator
const OP_BRANCH_OTHER: u8 = 34; // BLT/BGE/BLTU/BGEU — terminator
const OP_ECALL: u8 = 35; // terminator
const OP_FENCE: u8 = 36;
const OP_FENCE_I: u8 = 43; // terminator: code written before it runs after it
const OP_CSR: u8 = 37;
const OP_FP_LOAD: u8 = 38; // FLD/FLW
const OP_FP_STORE: u8 = 39; // FSD/FSW
const OP_FP_OP: u8 = 40; // all FP ops — imm = raw insn
const OP_AMO: u8 = 41; // all AMO — imm = raw insn
const OP_ALU_EXT: u8 = 42; // Zba/Zbb/Zbs/Zicond (+ any non-base ALU encoding) — imm = raw insn
const OP_UNKNOWN: u8 = 63; // fallback — terminates block

// Packed instruction: single u64 per op
// Upper 32 bits: op_id:8 | rd:5 | rs1:5 | rs2:5 | f3:3 | f7b5:1 | step4:1 | reserved:4
// Lower 32 bits: pre-extracted immediate (as u32, interpret as i32)
//
// step4: 0 = step is 2 (RVC origin), 1 = step is 4 (32-bit)

#[repr(C)]
#[derive(Clone, Copy)]
struct BlockEntry {
    start_pc: u64,                      // tag (0 = empty slot)
    packed: [u64; MAX_BLOCK_OPS],       // packed op+imm (1 load per insn)
    len: u16,                           // number of ops
    total_budget: u16,                  // instruction count (for budget)
    _pad: u32,
}

const EMPTY_BLOCK: BlockEntry = BlockEntry {
    start_pc: 0,
    packed: [0; MAX_BLOCK_OPS],
    len: 0,
    total_budget: 0,
    _pad: 0,
};

static mut BLOCKS: [BlockEntry; BLOCK_CACHE_SIZE] = [EMPTY_BLOCK; BLOCK_CACHE_SIZE];

// === C1 instrumentation: block-cache hit-rate / dispatch coverage ===
// Cheap u64 counters (no atomics — single cooperative thread runs exec at a time).
// Read out via debug_block_* exports; reset on block-cache reset. The hot-path
// ones count only in a `trace` build (stat!): test/run.mjs's [blockstats] and
// the fuzzer read them there; elsewhere they stay 0.
static mut BLOCK_HITS: u64 = 0;       // exec_block invocations (block dispatches)
static mut BLOCK_BUILDS: u64 = 0;     // blocks built (cache misses)
static mut BLOCK_INSNS: u64 = 0;      // instructions executed inside blocks
static mut BASELINE_INSNS: u64 = 0;   // instructions executed in the baseline loop

/// A C1 counter update, compiled into `trace` builds only.
macro_rules! stat {
    ($($t:tt)*) => {
        #[cfg(feature = "trace")]
        {
            $($t)*;
        }
    };
}
// A2: self-modifying-code invalidations.
static mut DIRTY_FLUSHES: u64 = 0;      // full block-cache flushes (dirty-page overflow)
static mut DIRTY_PAGE_FLUSHES: u64 = 0; // per-page invalidations

#[inline(always)]
pub fn stat_block_hits() -> u64 { unsafe { BLOCK_HITS } }
#[inline(always)]
pub fn stat_block_builds() -> u64 { unsafe { BLOCK_BUILDS } }
#[inline(always)]
pub fn stat_block_insns() -> u64 { unsafe { BLOCK_INSNS } }
#[inline(always)]
pub fn stat_baseline_insns() -> u64 { unsafe { BASELINE_INSNS } }
#[inline(always)]
pub fn stat_dirty_flushes() -> u64 { unsafe { DIRTY_FLUSHES } }
#[inline(always)]
pub fn stat_dirty_page_flushes() -> u64 { unsafe { DIRTY_PAGE_FLUSHES } }

/// Reset instrumentation counters.
pub fn reset_stats() {
    unsafe {
        BLOCK_HITS = 0;
        BLOCK_BUILDS = 0;
        BLOCK_INSNS = 0;
        BASELINE_INSNS = 0;
        DIRTY_FLUSHES = 0;
        DIRTY_PAGE_FLUSHES = 0;
    }
}

/// Zero all block tags — cheap invalidation that leaves stats and code-page marks alone.
#[inline(always)]
unsafe fn clear_block_tags() {
    for i in 0..BLOCK_CACHE_SIZE {
        BLOCKS[i].start_pc = 0;
    }
    BLOCKS_LIVE = false;
}

/// Whether the cache may hold a block (one was built or restored since the
/// last clear): a restored page table then needs the CODE marks re-made.
static mut BLOCKS_LIVE: bool = false;

/// A block decoded at `start_pc` may extend into the next page (blocks are at
/// most MAX_BLOCK_OPS 4-byte instructions; build_block marks both pages).
#[inline(always)]
fn block_may_cross(start_pc: u64) -> bool {
    (start_pc & 0xfff) > 0x1000 - (MAX_BLOCK_OPS as u64 * 4)
}

/// A2: drop the blocks decoded from pages a store has dirtied since the last
/// check: one scan of the cache instead of a full flush, so the hot blocks of
/// untouched pages survive a JIT writing its code buffers. Overflow (more than
/// mem::DIRTY_MAX pages) falls back to the full flush.
#[cold]
unsafe fn invalidate_dirty_blocks() {
    let Some((pages, n)) = mem::take_dirty_pages() else {
        clear_block_tags();
        DIRTY_FLUSHES += 1;
        return;
    };
    for i in 0..BLOCK_CACHE_SIZE {
        let s = BLOCKS[i].start_pc;
        if s == 0 {
            continue;
        }
        let p0 = mem::code_page_of(s);
        let cross = block_may_cross(s);
        for &d in &pages[..n] {
            if d == p0 || (cross && d == p0.wrapping_add(1)) {
                BLOCKS[i].start_pc = 0;
                break;
            }
        }
    }
    DIRTY_PAGE_FLUSHES += 1;
}

/// Re-mark the code pages of every cached block (after the host writes a saved
/// block cache back, whose page marks the restore reset cleared; or after a
/// restored page table, whose saved marks were stripped): a guest
/// write to restored code must still invalidate it.
pub unsafe fn remark_code_pages() {
    BLOCKS_LIVE = true;
    for i in 0..BLOCK_CACHE_SIZE {
        let s = BLOCKS[i].start_pc;
        if s != 0 {
            mem::mark_code_page(s);
            if block_may_cross(s) {
                mem::mark_code_page(s + 0x1000);
            }
        }
    }
}

/// Re-mark the code pages after a page-table restore if any block is cached.
pub unsafe fn remark_if_live() {
    if BLOCKS_LIVE {
        remark_code_pages();
    }
}

/// Clear the block cache (call on program load or snapshot restore)
pub fn reset_blocks() {
    unsafe {
        clear_block_tags();
        mem::clear_code_pages();
    }
    reset_stats();
}

/// reset_blocks for a forked child on a fresh memory, into which the host
/// didn't copy the block cache: it is zero already, so only the bookkeeping
/// and the page table's CODE marks (copied with the parent's statics; only
/// their span is walked) are reset. Writing the 16384 tags (528 bytes apart)
/// would commit the whole 8 MiB cache in every child.
pub fn reset_blocks_fresh() {
    unsafe {
        // The page table came over with the parent's statics: its permissions
        // stand, its CODE marks (the parent's cache) go.
        mem::clear_code_marks();
        mem::clear_code_dirty();
        BLOCKS_LIVE = false;
    }
    reset_stats();
}

/// Address + byte size of the direct-mapped block cache. The host snapshots it
/// alongside guest RAM so a warm-restored VM keeps its decoded-instruction blocks
/// (BlockEntry is pure value data — tag + packed ops, no host pointers — and the
/// dirty-code-page tracking invalidates any block whose guest code V8 later
/// re-JITs). Without this, a restored guest re-decodes every block cold — the
/// dominant cost of a serve warm-restore (host RAM memcpy is only ~250ms).
pub unsafe fn blocks_ptr() -> u32 {
    core::ptr::addr_of!(BLOCKS) as u32
}
pub unsafe fn blocks_bytes() -> u32 {
    (BLOCK_CACHE_SIZE * core::mem::size_of::<BlockEntry>()) as u32
}

/// Classify a 32-bit instruction into (op_id, immediate)
#[inline(always)]
fn classify_insn(insn: u32) -> (u8, i32) {
    let opcode = insn & 0x7f;
    let opcode_5 = (opcode >> 2) & 0x1f;
    let funct3 = (insn >> 12) & 0x7;
    let funct7 = (insn >> 25) & 0x7f;
    // Reserved encodings end the block; the baseline path then raises SIGILL.
    // Fast block ops below only ever see exact base encodings.
    if !crate::alu::int_insn_legal(insn) {
        return (OP_UNKNOWN, 0);
    }

    match opcode_5 {
        // LOAD
        0x00 => {
            let imm = imm_i(insn);
            match funct3 {
                3 => (OP_LD, imm),
                2 => (OP_LW, imm),
                6 => (OP_LWU, imm),
                _ => (OP_LOAD_OTHER, imm),
            }
        }
        // LOAD-FP — store raw insn so exec_block can re-decode (A0)
        0x01 => (OP_FP_LOAD, insn as i32),
        // FENCE; FENCE.I (funct3 1) ends the block, so stores to code made
        // before it are seen by the instructions after it (Zifencei).
        0x03 => (if funct3 == 1 { OP_FENCE_I } else { OP_FENCE }, 0),
        // OP-IMM
        0x04 => {
            let imm = imm_i(insn);
            match funct3 {
                0 => (OP_ADDI, imm),
                7 => (OP_ANDI, imm),
                6 => (OP_ORI, imm),
                4 => (OP_XORI, imm),
                2 | 3 => (OP_SLTI, imm),
                1 => if insn >> 26 == 0 { (OP_SLLI, imm) } else { (OP_ALU_EXT, insn as i32) },
                5 => match insn >> 26 {
                    0x00 => (OP_SRLI, imm),
                    0x10 => (OP_SRAI, imm),
                    _ => (OP_ALU_EXT, insn as i32), // rori/bexti/orc.b/rev8
                },
                _ => (OP_UNKNOWN, 0),
            }
        }
        // AUIPC
        0x05 => (OP_AUIPC, (insn & 0xFFFFF000) as i32),
        // OP-IMM-32
        0x06 => {
            let imm = imm_i(insn);
            match funct3 {
                0 => (OP_ADDIW, imm),
                1 if funct7 == 0 => (OP_IMM32_SHIFT, imm),
                5 if funct7 == 0 || funct7 == 0x20 => (OP_IMM32_SHIFT, imm),
                1 | 5 => (OP_ALU_EXT, insn as i32), // slli.uw/clzw/ctzw/cpopw/roriw
                _ => (OP_UNKNOWN, 0),
            }
        }
        // STORE
        0x08 => {
            let imm = imm_s(insn);
            match funct3 {
                3 => (OP_SD, imm),
                2 => (OP_SW, imm),
                _ => (OP_STORE_OTHER, imm),
            }
        }
        // STORE-FP — store raw insn so exec_block can re-decode (A0)
        0x09 => (OP_FP_STORE, insn as i32),
        // AMO
        0x0B => (OP_AMO, insn as i32),
        // OP
        0x0C => {
            match (funct7, funct3) {
                (0x01, _) => if funct3 < 4 { (OP_MUL, 0) } else { (OP_DIV, 0) },
                (0x00, 0) => (OP_ADD, 0),
                (0x20, 0) => (OP_SUB, 0),
                (0x00, 4 | 6 | 7) => (OP_OP_BITWISE, 0),
                (0x00, 1 | 5) | (0x20, 5) => (OP_OP_SHIFT, 0),
                (0x00, 2 | 3) => (OP_OP_CMP, 0),
                _ => (OP_ALU_EXT, insn as i32), // Zba/Zbb/Zbs/Zicond
            }
        }
        // LUI
        0x0D => (OP_LUI, (insn & 0xFFFFF000) as i32),
        // OP-32
        0x0E => {
            match (funct7, funct3) {
                (0x01, _) => (OP_OP32_MULDIV, 0),
                (0x00, 0) => (OP_ADDW, 0),
                (0x20, 0) => (OP_SUBW, 0),
                (0x00, 1 | 5) | (0x20, 5) => (OP_OP32_SHIFT, 0),
                _ => (OP_ALU_EXT, insn as i32), // add.uw/shNadd.uw/zext.h/rolw/rorw
            }
        }
        // FMADD/FMSUB/FNMSUB/FNMADD/OP-FP
        0x10 | 0x11 | 0x12 | 0x13 | 0x14 => {
            if crate::fpu::fp_insn_legal(insn) { (OP_FP_OP, insn as i32) } else { (OP_UNKNOWN, 0) }
        }
        // BRANCH
        0x18 => {
            let imm = imm_b(insn);
            match funct3 {
                0 => (OP_BEQ, imm),
                1 => (OP_BNE, imm),
                _ => (OP_BRANCH_OTHER, imm),
            }
        }
        // JALR
        0x19 => (OP_JALR, (insn as i32) >> 20),
        // JAL
        0x1B => (OP_JAL, imm_j(insn)),
        // SYSTEM
        0x1C => {
            if funct3 == 0 {
                if insn == 0x00000073 { (OP_ECALL, 0) }
                else { (OP_UNKNOWN, 0) }
            } else {
                (OP_CSR, insn as i32)
            }
        }
        _ => (OP_UNKNOWN, 0),
    }
}

// =====================================================================
// Block builder — pre-decode instructions into packed op arrays
// =====================================================================

#[inline(never)] // cold path, don't bloat exec()
unsafe fn build_block(blk: &mut BlockEntry, start_pc: u64, base: u32) {
    stat!(BLOCK_BUILDS += 1); // C1: count cache misses (blocks built)
    blk.start_pc = start_pc;
    let mut pc = start_pc;
    let mut count = 0u16;
    let mut total = 0u16;

    while (count as usize) < MAX_BLOCK_OPS {
        // The block's first instruction is about to run: a page without execute
        // permission faults (SIGSEGV). Decoding ahead stops before one instead,
        // since execution may never get there.
        if total > 0 && !mem::exec_ok(pc) {
            break;
        }
        let raw = (mem::ea_guest_x(base, pc) as *const u32).read_unaligned();
        if mem::faulted() {
            // Not executable: an empty block, so the baseline path fetches it
            // again and raises the fault at the right point.
            mem::take_fault();
            break;
        }
        let (insn, step): (u32, u8) = if raw & 3 != 3 {
            let expanded = decode::expand_compressed(raw as u16);
            if expanded == 0 { break; }
            (expanded, 2)
        } else {
            (raw, 4)
        };

        let (op_id, imm) = classify_insn(insn);
        if op_id == OP_UNKNOWN { break; }

        // A0: FP/AMO are now executed inside blocks (see exec_block arms).
        // Only CSR still falls back to the baseline interpreter.
        match op_id {
            OP_CSR => break,
            _ => {}
        }

        let rd = ((insn >> 7) & 0x1f) as u32;
        let rs1 = ((insn >> 15) & 0x1f) as u32;
        let rs2 = ((insn >> 20) & 0x1f) as u32;
        let f3 = ((insn >> 12) & 0x7) as u32;
        let f7_bit5 = ((insn >> 30) & 1) as u32;

        let step4 = if step == 4 { 1u32 } else { 0u32 };
        let op_word = op_id as u32
            | (rd << 8)
            | (rs1 << 13)
            | (rs2 << 18)
            | (f3 << 23)
            | (f7_bit5 << 26)
            | (step4 << 27);

        let idx = count as usize;
        blk.packed[idx] = ((op_word as u64) << 32) | (imm as u32 as u64);
        count += 1;
        total += step as u16;
        pc = pc.wrapping_add(step as u64);

        // Stop at terminators (included in block — exec_block has handlers).
        // B3 superblocks: forward conditional branches stay IN the block as internal
        // multi-exit points — exec_block returns the target when the branch is taken
        // and falls through to the next op when not. Only backward/self conditional
        // branches (loop back-edges) end the block, so loop_back detection and the
        // per-block budget stay correct. Unconditional control flow still terminates.
        match op_id {
            OP_JAL | OP_JALR | OP_ECALL | OP_FENCE_I => break,
            OP_BEQ | OP_BNE | OP_BRANCH_OTHER => {
                if imm <= 0 { break; } // backward / self → loop back-edge, end block
            }
            _ => {}
        }
    }

    blk.len = count;
    blk.total_budget = count; // match main loop: 1 budget per instruction
    // A2: mark the page(s) this block was decoded from for self-modifying-code detection
    if count > 0 {
        BLOCKS_LIVE = true;
        mem::mark_code_page(start_pc);
        if total > 1 {
            mem::mark_code_page(start_pc + (total as u64) - 1);
        }
    }
}

// =====================================================================
// Block runner — execute pre-decoded blocks with minimal dispatch
// =====================================================================

#[inline(always)]
unsafe fn exec_block(blk: &BlockEntry, base: u32, f: &mut [u64; 32], fcsr: &mut u32, vm: &mut Vm, remaining: &mut i32) -> u64 {
    // The integer registers are the Vm's own, used in place (a field borrow:
    // an arm that hands `vm` on returns right after); see exec.
    let x = &mut vm.x;
    stat!(BLOCK_HITS += 1); // C1: count block dispatches
    let mut pc = blk.start_pc;

    loop {
        // Budget check once per block iteration. Run if ANY budget remains (may dip
        // slightly negative); the outer loop breaks on remaining <= 0. This guarantees
        // forward progress when dispatched from the loop top with low remaining budget.
        if *remaining <= 0 {
            break;
        }
        *remaining -= blk.total_budget as i32;
        stat!(BLOCK_INSNS += blk.total_budget as u64); // C1: instructions executed in blocks

        pc = blk.start_pc;
        let mut i = 0usize;
        let len = blk.len as usize;
        let mut loop_back = false;

        while i < len {
            #[cfg(feature = "memcheck")]
            {
                crate::mem::set_dbg_pc(pc);
            }
            let p = blk.packed[i];
            let op = (p >> 32) as u32;
            let imm = p as u32 as i32;
            let step: u64 = if op & (1 << 27) != 0 { 4 } else { 2 };
            let op_id = (op & 0xFF) as u8;
            let rd = ((op >> 8) & 0x1f) as usize;
            let rs1 = ((op >> 13) & 0x1f) as usize;
            let rs2 = ((op >> 18) & 0x1f) as usize;
            let f3 = (op >> 23) & 0x7;
            let f7b5 = (op >> 26) & 1;

            // Integer-only block dispatch — no FP/AMO/CSR handlers
            // (blocks are terminated before those ops in build_block)
            match op_id {
                // A load or store whose page denies it (mem::faulted) ends the
                // block at this instruction, before it writes rd or memory, with
                // a precise SIGSEGV (mem_fault).
                OP_LD => {
                    let addr = x[rs1].wrapping_add(imm as i64 as u64);
                    let Some(v) = mem::ld_u64(base, addr) else { mem_fault(vm, pc); return pc; };
                    if rd != 0 { x[rd] = v; }
                    pc = pc.wrapping_add(step);
                }
                OP_LW => {
                    let addr = x[rs1].wrapping_add(imm as i64 as u64);
                    let Some(v) = mem::ld_i32(base, addr) else { mem_fault(vm, pc); return pc; };
                    let v = v as i64 as u64;
                    if rd != 0 { x[rd] = v; }
                    pc = pc.wrapping_add(step);
                }
                OP_LWU => {
                    let addr = x[rs1].wrapping_add(imm as i64 as u64);
                    let Some(v) = mem::ld_u32(base, addr) else { mem_fault(vm, pc); return pc; };
                    let v = v as u64;
                    if rd != 0 { x[rd] = v; }
                    pc = pc.wrapping_add(step);
                }
                OP_LOAD_OTHER => {
                    let addr = x[rs1].wrapping_add(imm as i64 as u64);
                    let v = match f3 {
                        0 => mem::ld_i8(base, addr).map(|b| b as i64 as u64),
                        1 => mem::ld_i16(base, addr).map(|h| h as i64 as u64),
                        4 => mem::ld_u8(base, addr).map(|b| b as u64),
                        5 => mem::ld_u16(base, addr).map(|h| h as u64),
                        _ => Some(0),
                    };
                    let Some(v) = v else { mem_fault(vm, pc); return pc; };
                    if rd != 0 { x[rd] = v; }
                    pc = pc.wrapping_add(step);
                }
                OP_SD => {
                    let addr = x[rs1].wrapping_add(imm as i64 as u64);
                    if !mem::st_u64(base, addr, x[rs2]) { mem_fault(vm, pc); return pc; }
                    pc = pc.wrapping_add(step);
                }
                OP_SW => {
                    let addr = x[rs1].wrapping_add(imm as i64 as u64);
                    if !mem::st_u32(base, addr, x[rs2] as u32) { mem_fault(vm, pc); return pc; }
                    pc = pc.wrapping_add(step);
                }
                OP_STORE_OTHER => {
                    let addr = x[rs1].wrapping_add(imm as i64 as u64);
                    let ok = match f3 {
                        0 => mem::st_u8(base, addr, x[rs2] as u8),
                        1 => mem::st_u16(base, addr, x[rs2] as u16),
                        _ => true,
                    };
                    if !ok { mem_fault(vm, pc); return pc; }
                    pc = pc.wrapping_add(step);
                }
                OP_ADDI => {
                    if rd != 0 { x[rd] = x[rs1].wrapping_add(imm as i64 as u64); }
                    pc = pc.wrapping_add(step);
                }
                OP_ANDI => {
                    if rd != 0 { x[rd] = x[rs1] & (imm as i64 as u64); }
                    pc = pc.wrapping_add(step);
                }
                OP_ORI => {
                    if rd != 0 { x[rd] = x[rs1] | (imm as i64 as u64); }
                    pc = pc.wrapping_add(step);
                }
                OP_XORI => {
                    if rd != 0 { x[rd] = x[rs1] ^ (imm as i64 as u64); }
                    pc = pc.wrapping_add(step);
                }
                OP_SLTI => {
                    if rd != 0 {
                        x[rd] = if f3 == 2 {
                            if (x[rs1] as i64) < (imm as i64) { 1 } else { 0 }
                        } else {
                            if x[rs1] < (imm as i64 as u64) { 1 } else { 0 }
                        };
                    }
                    pc = pc.wrapping_add(step);
                }
                OP_SLLI => {
                    if rd != 0 {
                        let shamt = (imm as u32) & 0x3f;
                        x[rd] = x[rs1] << shamt;
                    }
                    pc = pc.wrapping_add(step);
                }
                OP_SRLI => {
                    if rd != 0 {
                        let shamt = (imm as u32) & 0x3f;
                        x[rd] = x[rs1] >> shamt;
                    }
                    pc = pc.wrapping_add(step);
                }
                OP_SRAI => {
                    if rd != 0 {
                        let shamt = (imm as u32) & 0x3f;
                        x[rd] = ((x[rs1] as i64) >> shamt) as u64;
                    }
                    pc = pc.wrapping_add(step);
                }
                OP_ADDIW => {
                    if rd != 0 {
                        x[rd] = (x[rs1] as i32).wrapping_add(imm as i32) as i64 as u64;
                    }
                    pc = pc.wrapping_add(step);
                }
                OP_IMM32_SHIFT => {
                    if rd != 0 {
                        let v = x[rs1] as i32;
                        let shamt = (imm as u32) & 0x1f;
                        x[rd] = (match f3 {
                            1 => v << shamt,                                    // SLLIW
                            5 => if f7b5 != 0 { v >> shamt }                  // SRAIW
                                 else { ((v as u32) >> shamt) as i32 },        // SRLIW
                            _ => v,
                        }) as i64 as u64;
                    }
                    pc = pc.wrapping_add(step);
                }
                OP_ADD => {
                    if rd != 0 { x[rd] = x[rs1].wrapping_add(x[rs2]); }
                    pc = pc.wrapping_add(step);
                }
                OP_SUB => {
                    if rd != 0 { x[rd] = x[rs1].wrapping_sub(x[rs2]); }
                    pc = pc.wrapping_add(step);
                }
                OP_OP_BITWISE => {
                    if rd != 0 {
                        x[rd] = match f3 {
                            4 => x[rs1] ^ x[rs2],
                            6 => x[rs1] | x[rs2],
                            7 => x[rs1] & x[rs2],
                            _ => x[rs1],
                        };
                    }
                    pc = pc.wrapping_add(step);
                }
                OP_OP_SHIFT => {
                    if rd != 0 {
                        let shamt = (x[rs2] & 0x3f) as u32;
                        x[rd] = match f3 {
                            1 => x[rs1] << shamt,
                            5 => if f7b5 != 0 { ((x[rs1] as i64) >> shamt) as u64 }
                                 else { x[rs1] >> shamt },
                            _ => x[rs1],
                        };
                    }
                    pc = pc.wrapping_add(step);
                }
                OP_OP_CMP => {
                    if rd != 0 {
                        x[rd] = match f3 {
                            2 => if (x[rs1] as i64) < (x[rs2] as i64) { 1 } else { 0 },
                            3 => if x[rs1] < x[rs2] { 1 } else { 0 },
                            _ => 0,
                        };
                    }
                    pc = pc.wrapping_add(step);
                }
                OP_MUL => {
                    if rd != 0 { x[rd] = exec_mul_div_64(x[rs1], x[rs2], f3); }
                    pc = pc.wrapping_add(step);
                }
                OP_DIV => {
                    if rd != 0 { x[rd] = exec_mul_div_64(x[rs1], x[rs2], f3); }
                    pc = pc.wrapping_add(step);
                }
                OP_ADDW => {
                    if rd != 0 { x[rd] = (x[rs1] as i32).wrapping_add(x[rs2] as i32) as i64 as u64; }
                    pc = pc.wrapping_add(step);
                }
                OP_SUBW => {
                    if rd != 0 { x[rd] = (x[rs1] as i32).wrapping_sub(x[rs2] as i32) as i64 as u64; }
                    pc = pc.wrapping_add(step);
                }
                OP_OP32_SHIFT => {
                    if rd != 0 {
                        let v = x[rs1] as i32;
                        let shamt = (x[rs2] & 0x1f) as u32;
                        x[rd] = (match f3 {
                            1 => v << shamt,
                            5 => if f7b5 != 0 { v >> shamt } else { ((v as u32) >> shamt) as i32 },
                            _ => v,
                        }) as i64 as u64;
                    }
                    pc = pc.wrapping_add(step);
                }
                OP_OP32_MULDIV => {
                    if rd != 0 { x[rd] = exec_mul_div_32(x[rs1] as i32, x[rs2] as i32, f3); }
                    pc = pc.wrapping_add(step);
                }
                OP_LUI => {
                    if rd != 0 { x[rd] = imm as i64 as u64; }
                    pc = pc.wrapping_add(step);
                }
                OP_AUIPC => {
                    if rd != 0 { x[rd] = pc.wrapping_add(imm as i64 as u64); }
                    pc = pc.wrapping_add(step);
                }
                OP_ALU_EXT => {
                    let insn = imm as u32;
                    let v = match insn & 0x7f {
                        0x33 => crate::alu::op(insn, x[rs1], x[rs2]),
                        0x3B => crate::alu::op32(insn, x[rs1], x[rs2]),
                        0x13 => crate::alu::op_imm(insn, x[rs1]),
                        _ => crate::alu::op_imm32(insn, x[rs1]),
                    };
                    // classify_insn admitted only legal encodings (v is Some).
                    if rd != 0 { if let Some(v) = v { x[rd] = v; } }
                    pc = pc.wrapping_add(step);
                }
                OP_FENCE => {
                    pc = pc.wrapping_add(step);
                }
                // Back to dispatch, which drops blocks over code stores first.
                OP_FENCE_I => {
                    x[0] = 0;
                    return pc.wrapping_add(step);
                }
                // === Terminators ===
                OP_JAL => {
                    if rd != 0 { x[rd] = pc.wrapping_add(step); }
                    let target = pc.wrapping_add(imm as i64 as u64);
                    if target == blk.start_pc {
                        loop_back = true;
                        break;
                    }
                    x[0] = 0;
                    return target;
                }
                OP_JALR => {
                    let target = x[rs1].wrapping_add(imm as i64 as u64) & !1;
                    if rd != 0 { x[rd] = pc.wrapping_add(step); }
                    x[0] = 0;
                    return target;
                }
                OP_BEQ => {
                    if x[rs1] == x[rs2] {
                        let target = pc.wrapping_add(imm as i64 as u64);
                        if target == blk.start_pc { loop_back = true; break; }
                        x[0] = 0;
                        return target;
                    }
                    pc = pc.wrapping_add(step);
                }
                OP_BNE => {
                    if x[rs1] != x[rs2] {
                        let target = pc.wrapping_add(imm as i64 as u64);
                        if target == blk.start_pc { loop_back = true; break; }
                        x[0] = 0;
                        return target;
                    }
                    pc = pc.wrapping_add(step);
                }
                OP_BRANCH_OTHER => {
                    let taken = match f3 {
                        4 => (x[rs1] as i64) < (x[rs2] as i64),
                        5 => (x[rs1] as i64) >= (x[rs2] as i64),
                        6 => x[rs1] < x[rs2],
                        7 => x[rs1] >= x[rs2],
                        _ => false,
                    };
                    if taken {
                        let target = pc.wrapping_add(imm as i64 as u64);
                        if target == blk.start_pc { loop_back = true; break; }
                        x[0] = 0;
                        return target;
                    }
                    pc = pc.wrapping_add(step);
                }
                OP_ECALL => {
                    // The handler reads and writes x in place; f goes through vm.f.
                    vm.f = *f;
                    vm.fcsr = *fcsr;
                    vm.pc = pc.wrapping_add(step);
                    clear_reservation();
                    syscall::handle(vm);
                    // Deliver a pending signal at the syscall boundary (unless the
                    // syscall parked or faulted — a parked stdin op is interrupted
                    // via vm_io_retry instead).
                    if vm.status == STATUS_RUNNING || vm.status == STATUS_OK {
                        syscall::deliver_signals(vm);
                    }
                    vm.x[0] = 0; // a sigreturn restores x0 from the frame
                    *f = vm.f;
                    *fcsr = vm.fcsr;
                    return vm.pc;
                }
                // A0: FP / AMO executed inline (raw insn carried in the imm slot).
                // rd/f3/rs1/rs2 come from the packed word (same decode as the raw insn);
                // funct7/rs3/fmt are recovered from the raw insn by the helpers.
                // A denied FP access ends the block like an integer one: precise
                // SIGSEGV at this instruction, nothing written.
                OP_FP_LOAD => {
                    let insn = imm as u32;
                    if !exec_load_fp(base, f, x, &mut pc, step, insn, rd, f3, rs1) { mem_fault(vm, pc); return pc; }
                }
                OP_FP_STORE => {
                    let insn = imm as u32;
                    if !exec_store_fp(base, f, x, &mut pc, step, insn, f3, rs1, rs2) { mem_fault(vm, pc); return pc; }
                }
                OP_FP_OP => {
                    let insn = imm as u32;
                    let ok = match (insn >> 2) & 0x1f {
                        0x10 => exec_fma(insn, f, fcsr, false, false),
                        0x11 => exec_fma(insn, f, fcsr, true, false),
                        0x12 => exec_fma(insn, f, fcsr, false, true),
                        0x13 => exec_fma(insn, f, fcsr, true, true),
                        _ => exec_op_fp(insn, x, f, fcsr),
                    };
                    if !ok {
                        // Only a dynamic rm with a reserved frm gets here (static
                        // encodings are vetted in classify_insn): illegal insn.
                        fatal_signal(vm, SIGILL, pc);
                        return pc;
                    }
                    pc = pc.wrapping_add(step);
                }
                OP_AMO => {
                    let insn = imm as u32;
                    let funct7 = (insn >> 25) & 0x7f;
                    if !exec_amo(base, x, &mut pc, step, insn, rd, f3, rs1, rs2, funct7) { mem_fault(vm, pc); return pc; }
                }
                _ => {
                    pc = pc.wrapping_add(step);
                }
            }
            i += 1;
        }
        if !loop_back {
            break;
        }
        // loop_back: branch went to start_pc, re-check budget and re-execute
    }
    x[0] = 0;
    pc
}

// =====================================================================
// Monolithic RV64GC interpreter
// =====================================================================

/// Monolithic RV64GC interpreter.
/// The integer registers are used in place (vm.x): a syscall, a signal and
/// the host see them without a copy (512 bytes of memory.copy per ecall
/// before, ~12 ns of a 46 ns getppid). The FP registers stay a local copy
/// (f, fcsr), synced at an ecall and on exit: in place, they made integer
/// loops 6-24% slower (measured, bench/sys/cpu.elf). The pc is a local.
/// Compiles to a single large WASM function via #[inline(always)] + fat LTO.
pub unsafe fn exec(vm: &mut Vm, budget: i32) -> i32 {
    mem::set_page0_unmapped(vm.page0_unmapped != 0);
    let mut pc = vm.pc;
    let mut remaining = budget;
    // The budget a stop leaves unused (0 when it runs out): the host's
    // scheduler tells a process that keeps stopping for the host from one
    // that computes (parallel.mjs).
    vm.insn_budget = 0;

    // ram_base as local — avoids repeated struct access in mem functions
    let base = vm.ram_base;
    let mut f_regs = vm.f;
    let mut fcsr_reg = vm.fcsr;

    loop {
        if remaining <= 0 {
            break;
        }

        // === A2: invalidate stale blocks if guest code was written since last check ===
        if mem::code_dirty() {
            invalidate_dirty_blocks();
        }

        // === A1: block dispatch at the top of the loop ===
        // Every control transfer (branch/jal/jalr) lands here; run a cached block at
        // `pc` if present, building one lazily (evicting on collision) otherwise.
        // exec_block returns the next pc, so consecutive blocks chain back-to-back
        // through this point with only a cache lookup between them.
        let bidx = (pc >> 1) as usize & (BLOCK_CACHE_SIZE - 1);
        if BLOCKS[bidx].start_pc != pc {
            build_block(&mut BLOCKS[bidx], pc, base);
        }
        if BLOCKS[bidx].len > 0 {
            pc = exec_block(&mut BLOCKS[bidx], base, &mut f_regs, &mut fcsr_reg, vm, &mut remaining);
            if vm.status != STATUS_OK && vm.status != STATUS_RUNNING {
                vm.insn_budget = remaining.max(0);
                remaining = 0;
                break;
            }
            continue;
        }

        // === baseline single-step (block head not cacheable here, e.g. CSR/illegal) ===
        remaining -= 1;
        stat!(BASELINE_INSNS += 1); // C1: instructions executed in the baseline loop

        // Single 32-bit fetch (1 WASM i32.load instruction); a page without
        // execute permission faults.
        let raw = (mem::ea_guest_x(base, pc) as *const u32).read_unaligned();
        if mem::faulted() {
            mem_fault(vm, pc);
            break;
        }

        let (insn, step): (u32, u64);

        if raw & 0x3 != 0x3 {
            // 16-bit compressed instruction: expand to its 32-bit equivalent
            // (one RVC implementation, shared with the block builder).
            insn = decode::expand_compressed(raw as u16);
            if insn == 0 {
                fatal_signal(vm, SIGILL, pc);
                break;
            }
            step = 2;
        } else {
            insn = raw;
            step = 4;
        }

        // Decode fields
        let opcode = insn & 0x7f;
        let rd = ((insn >> 7) & 0x1f) as usize;
        let funct3 = (insn >> 12) & 0x7;
        let rs1 = ((insn >> 15) & 0x1f) as usize;
        let rs2 = ((insn >> 20) & 0x1f) as usize;
        let funct7 = (insn >> 25) & 0x7f;
        let opcode_5 = (opcode >> 2) & 0x1f;

        // Reserved encodings raise SIGILL instead of running as a neighbor op.
        if !crate::alu::int_insn_legal(insn) {
            fatal_signal(vm, SIGILL, pc);
            break;
        }

        let (x, f, fcsr) = (&mut vm.x, &mut f_regs, &mut fcsr_reg);
        // Single dispatch point — all decoded fields are locals
        match opcode_5 {
            // LOAD
            0x00 => {
                if !exec_load(base, x, &mut pc, step, insn, rd, funct3, rs1) {
                    mem_fault(vm, pc); // the helper left pc on the faulting instruction
                    break;
                }
            }
            // LOAD-FP
            0x01 => {
                if !exec_load_fp(base, f, x, &mut pc, step, insn, rd, funct3, rs1) {
                    mem_fault(vm, pc); // the helper left pc on the faulting instruction
                    break;
                }
            }
            // MISC-MEM (FENCE)
            0x03 => {
                pc = pc.wrapping_add(step);
            }
            // OP-IMM
            0x04 => {
                exec_op_imm(insn, x, rd, funct3, rs1, rs2, funct7);
                pc = pc.wrapping_add(step);
            }
            // AUIPC
            0x05 => {
                let imm = (insn & 0xFFFFF000) as i32;
                if rd != 0 {
                    x[rd] = pc.wrapping_add(imm as i64 as u64);
                }
                pc = pc.wrapping_add(step);
            }
            // OP-IMM-32
            0x06 => {
                exec_op_imm_32(insn, x, rd, funct3, rs1, funct7);
                pc = pc.wrapping_add(step);
            }
            // STORE
            0x08 => {
                if !exec_store(base, x, &mut pc, step, insn, funct3, rs1, rs2) {
                    mem_fault(vm, pc); // the helper left pc on the faulting instruction
                    break;
                }
            }
            // STORE-FP
            0x09 => {
                if !exec_store_fp(base, f, x, &mut pc, step, insn, funct3, rs1, rs2) {
                    mem_fault(vm, pc); // the helper left pc on the faulting instruction
                    break;
                }
            }
            // AMO
            0x0B => {
                if !exec_amo(base, x, &mut pc, step, insn, rd, funct3, rs1, rs2, funct7) {
                    mem_fault(vm, pc); // the helper left pc on the faulting instruction
                    break;
                }
            }
            // OP
            0x0C => {
                exec_op(insn, x, rd, funct3, rs1, rs2, funct7);
                pc = pc.wrapping_add(step);
            }
            // LUI
            0x0D => {
                let imm = (insn & 0xFFFFF000) as i32;
                if rd != 0 {
                    x[rd] = imm as i64 as u64;
                }
                pc = pc.wrapping_add(step);
            }
            // OP-32
            0x0E => {
                exec_op_32(insn, x, rd, funct3, rs1, rs2, funct7);
                pc = pc.wrapping_add(step);
            }
            // FMADD
            0x10 => {
                if !exec_fma(insn, f, fcsr, false, false) {
                    fatal_signal(vm, SIGILL, pc);
                    break;
                }
                pc = pc.wrapping_add(step);
            }
            // FMSUB
            0x11 => {
                if !exec_fma(insn, f, fcsr, true, false) {
                    fatal_signal(vm, SIGILL, pc);
                    break;
                }
                pc = pc.wrapping_add(step);
            }
            // FNMSUB
            0x12 => {
                if !exec_fma(insn, f, fcsr, false, true) {
                    fatal_signal(vm, SIGILL, pc);
                    break;
                }
                pc = pc.wrapping_add(step);
            }
            // FNMADD
            0x13 => {
                if !exec_fma(insn, f, fcsr, true, true) {
                    fatal_signal(vm, SIGILL, pc);
                    break;
                }
                pc = pc.wrapping_add(step);
            }
            // OP-FP
            0x14 => {
                if !exec_op_fp(insn, x, f, fcsr) {
                    fatal_signal(vm, SIGILL, pc);
                    break;
                }
                pc = pc.wrapping_add(step);
            }
            // BRANCH — block dispatch at the loop top runs the block at the target
            0x18 => {
                if exec_branch(x, funct3, rs1, rs2) {
                    pc = pc.wrapping_add(imm_b(insn) as i64 as u64);
                } else {
                    pc = pc.wrapping_add(step);
                }
            }
            // JALR
            0x19 => {
                let imm = (insn as i32) >> 20;
                let target = x[rs1].wrapping_add(imm as i64 as u64) & !1;
                if rd != 0 {
                    x[rd] = pc.wrapping_add(step);
                }
                pc = target;
            }
            // JAL
            0x1B => {
                if rd != 0 {
                    x[rd] = pc.wrapping_add(step);
                }
                pc = pc.wrapping_add(imm_j(insn) as i64 as u64);
            }
            // SYSTEM
            0x1C => {
                if funct3 == 0 {
                    if insn == 0x00000073 {
                        // ECALL (x in place; f through vm.f, as in exec_block)
                        vm.f = f_regs;
                        vm.fcsr = fcsr_reg;
                        vm.pc = pc.wrapping_add(step);
                        clear_reservation();
                        syscall::handle(vm);
                        f_regs = vm.f;
                        fcsr_reg = vm.fcsr;
                        pc = vm.pc;
                        if vm.status != STATUS_OK && vm.status != STATUS_RUNNING {
                            vm.insn_budget = remaining.max(0);
                            remaining = 0;
                            break;
                        }
                        vm.x[0] = 0;
                        continue;
                    } else if insn == 0x00100073 {
                        fatal_signal(vm, SIGTRAP, pc); // EBREAK
                        break;
                    } else {
                        // WFI/MRET/SRET/SFENCE.VMA/…: privileged → SIGILL in U-mode.
                        fatal_signal(vm, SIGILL, pc);
                        break;
                    }
                } else {
                    if !exec_csr(x, fcsr, rd, funct3, rs1, insn) {
                        fatal_signal(vm, SIGILL, pc);
                        break;
                    }
                    pc = pc.wrapping_add(step);
                }
            }
            _ => {
                fatal_signal(vm, SIGILL, pc);
                break;
            }
        }

    }

    vm.x[0] = 0;
    vm.pc = pc;
    vm.f = f_regs;
    vm.fcsr = fcsr_reg;

    remaining
}

// --- Fatal synchronous faults ---

pub const SIGILL: i32 = 4;
pub const SIGTRAP: i32 = 5;
pub const SIGSEGV: i32 = 11;

/// A guest load, store or fetch at `pc` hit a page that denies it (or an
/// address outside guest RAM): end the instruction there, uncommitted, with
/// SIGSEGV; fault_addr is the address it touched. vm_step then runs the
/// guest's SIGSEGV handler if one is installed (syscall::fault_to_handler),
/// else the process dies of it.
#[cold]
#[inline(never)]
unsafe fn mem_fault(vm: &mut Vm, pc: u64) {
    let (addr, _) = mem::take_fault();
    fatal_signal(vm, SIGSEGV, pc);
    vm.fault_addr = addr;
}

/// End the guest with a fatal signal (illegal instruction, breakpoint, …):
/// exit status 128+sig and `term_sig` set, so the host reports a signal
/// termination (a shell's `$?` reads 132 for SIGILL) instead of exit 0.
/// Handler delivery for synchronous signals needs a real ucontext (WS-3b).
#[cold]
#[inline(never)]
fn fatal_signal(vm: &mut Vm, sig: i32, pc: u64) {
    vm.status = STATUS_FAULT;
    vm.fault_pc = pc;
    vm.fault_addr = pc;
    vm.exit_code = 128 + sig;
    vm.term_sig = sig;
}

// --- Immediate extractors ---

#[inline(always)]
fn imm_i(insn: u32) -> i32 {
    (insn as i32) >> 20
}

#[inline(always)]
fn imm_s(insn: u32) -> i32 {
    let lo = (insn >> 7) & 0x1f;
    let hi = (insn >> 25) & 0x7f;
    let val = lo | (hi << 5);
    ((val as i32) << 20) >> 20
}

#[inline(always)]
fn imm_b(insn: u32) -> i32 {
    let b11 = (insn >> 7) & 1;
    let b4_1 = (insn >> 8) & 0xf;
    let b10_5 = (insn >> 25) & 0x3f;
    let b12 = (insn >> 31) & 1;
    let val = (b4_1 << 1) | (b10_5 << 5) | (b11 << 11) | (b12 << 12);
    ((val as i32) << 19) >> 19
}

#[inline(always)]
fn imm_j(insn: u32) -> i32 {
    let b19_12 = (insn >> 12) & 0xff;
    let b11 = (insn >> 20) & 1;
    let b10_1 = (insn >> 21) & 0x3ff;
    let b20 = (insn >> 31) & 1;
    let val = (b10_1 << 1) | (b11 << 11) | (b19_12 << 12) | (b20 << 20);
    ((val as i32) << 11) >> 11
}

// --- Page functions: each #[inline(always)] so LTO fuses them into exec() ---

/// LOAD: lb, lh, lw, ld, lbu, lhu, lwu
#[inline(always)]
unsafe fn exec_load(
    base: u32,
    x: &mut [u64; 32],
    pc: &mut u64,
    step: u64,
    insn: u32,
    rd: usize,
    funct3: u32,
    rs1: usize,
) -> bool {
    let imm = imm_i(insn);
    let addr = x[rs1].wrapping_add(imm as i64 as u64);

    let val: Option<u64> = match funct3 {
        0 => mem::ld_i8(base, addr).map(|v| v as i64 as u64),  // LB
        1 => mem::ld_i16(base, addr).map(|v| v as i64 as u64), // LH
        2 => mem::ld_i32(base, addr).map(|v| v as i64 as u64), // LW
        3 => mem::ld_u64(base, addr),                          // LD
        4 => mem::ld_u8(base, addr).map(|v| v as u64),         // LBU
        5 => mem::ld_u16(base, addr).map(|v| v as u64),        // LHU
        6 => mem::ld_u32(base, addr).map(|v| v as u64),        // LWU
        _ => Some(0),
    };
    // A denied load: nothing committed, pc stays on it (the caller raises SIGSEGV).
    let Some(val) = val else { return false };
    if rd != 0 {
        x[rd] = val;
    }
    *pc = pc.wrapping_add(step);
    true
}

/// LOAD-FP: flw, fld
#[inline(always)]
unsafe fn exec_load_fp(
    base: u32,
    f: &mut [u64; 32],
    x: &mut [u64; 32],
    pc: &mut u64,
    step: u64,
    insn: u32,
    rd: usize,
    funct3: u32,
    rs1: usize,
) -> bool {
    let imm = imm_i(insn);
    let addr = x[rs1].wrapping_add(imm as i64 as u64);

    match funct3 {
        2 => {
            // FLW - load 32-bit float, NaN-box it
            let Some(bits) = mem::ld_u32(base, addr) else { return false };
            f[rd] = 0xFFFFFFFF00000000 | bits as u64;
        }
        3 => {
            // FLD - load 64-bit double
            let Some(bits) = mem::ld_u64(base, addr) else { return false };
            f[rd] = bits;
        }
        _ => {}
    }
    *pc = pc.wrapping_add(step);
    true
}

/// STORE: sb, sh, sw, sd
#[inline(always)]
unsafe fn exec_store(
    base: u32,
    x: &[u64; 32],
    pc: &mut u64,
    step: u64,
    insn: u32,
    funct3: u32,
    rs1: usize,
    rs2: usize,
) -> bool {
    let imm = imm_s(insn);
    let addr = x[rs1].wrapping_add(imm as i64 as u64);
    let val = x[rs2];

    let ok = match funct3 {
        0 => mem::st_u8(base, addr, val as u8),   // SB
        1 => mem::st_u16(base, addr, val as u16), // SH
        2 => mem::st_u32(base, addr, val as u32), // SW
        3 => mem::st_u64(base, addr, val),        // SD
        _ => true,
    };
    if !ok {
        return false;
    }
    *pc = pc.wrapping_add(step);
    true
}

/// STORE-FP: fsw, fsd
#[inline(always)]
unsafe fn exec_store_fp(
    base: u32,
    f: &[u64; 32],
    x: &[u64; 32],
    pc: &mut u64,
    step: u64,
    insn: u32,
    funct3: u32,
    rs1: usize,
    rs2: usize,
) -> bool {
    let imm = imm_s(insn);
    let addr = x[rs1].wrapping_add(imm as i64 as u64);

    let ok = match funct3 {
        2 => mem::st_u32(base, addr, f[rs2] as u32), // FSW
        3 => mem::st_u64(base, addr, f[rs2]),        // FSD
        _ => true,
    };
    if !ok {
        return false;
    }
    *pc = pc.wrapping_add(step);
    true
}

/// OP-IMM (base + Zbb/Zbs immediates); the caller has vetted the encoding.
#[inline(always)]
fn exec_op_imm(insn: u32, x: &mut [u64; 32], rd: usize, _funct3: u32, rs1: usize, _rs2: usize, _funct7: u32) {
    if rd != 0 {
        if let Some(v) = crate::alu::op_imm(insn, x[rs1]) { x[rd] = v; }
    }
}

/// OP-IMM-32 (base + slli.uw/clzw/ctzw/cpopw/roriw); encoding pre-vetted.
#[inline(always)]
fn exec_op_imm_32(insn: u32, x: &mut [u64; 32], rd: usize, _funct3: u32, rs1: usize, _funct7: u32) {
    if rd != 0 {
        if let Some(v) = crate::alu::op_imm32(insn, x[rs1]) { x[rd] = v; }
    }
}

/// OP (base + M + Zba/Zbb/Zbs/Zicond); encoding pre-vetted.
#[inline(always)]
fn exec_op(insn: u32, x: &mut [u64; 32], rd: usize, _funct3: u32, rs1: usize, rs2: usize, _funct7: u32) {
    if rd != 0 {
        if let Some(v) = crate::alu::op(insn, x[rs1], x[rs2]) { x[rd] = v; }
    }
}

/// OP-32 (base W + M W + Zba .uw + Zbb W); encoding pre-vetted.
#[inline(always)]
fn exec_op_32(insn: u32, x: &mut [u64; 32], rd: usize, _funct3: u32, rs1: usize, rs2: usize, _funct7: u32) {
    if rd != 0 {
        if let Some(v) = crate::alu::op32(insn, x[rs1], x[rs2]) { x[rd] = v; }
    }
}

/// M-extension 64-bit (block fast path); one implementation, in `alu`.
#[inline(always)]
fn exec_mul_div_64(v1: u64, v2: u64, funct3: u32) -> u64 {
    crate::alu::mul_div_64(v1, v2, funct3)
}

/// M-extension W ops (block fast path); classify admits only legal funct3.
#[inline(always)]
fn exec_mul_div_32(v1: i32, v2: i32, funct3: u32) -> u64 {
    crate::alu::mul_div_32(v1 as i64 as u64, v2 as i64 as u64, funct3).unwrap_or(0)
}

/// BRANCH: beq, bne, blt, bge, bltu, bgeu
#[inline(always)]
fn exec_branch(x: &[u64; 32], funct3: u32, rs1: usize, rs2: usize) -> bool {
    let v1 = x[rs1];
    let v2 = x[rs2];

    match funct3 {
        0 => v1 == v2,                          // BEQ
        1 => v1 != v2,                          // BNE
        4 => (v1 as i64) < (v2 as i64),        // BLT
        5 => (v1 as i64) >= (v2 as i64),       // BGE
        6 => v1 < v2,                           // BLTU
        7 => v1 >= v2,                          // BGEU
        _ => false,
    }
}

/// AMO: atomic memory operations (A-extension)
// LR/SC reservation (RV64A). LR records the address it loaded; an SC succeeds
// only on that address while the reservation stands, and every SC (success or
// failure) consumes it. Every ecall clears it too, as Linux's trap return does:
// guest threads are switched (cooperatively) and signals delivered only across
// syscalls, so another thread's store can't land between an LR and its SC
// without clearing it.
const NO_RESERVATION: u64 = u64::MAX;
static mut RESERVATION: u64 = NO_RESERVATION;

/// Drop the LR reservation (on every ecall).
#[inline(always)]
pub fn clear_reservation() {
    unsafe { RESERVATION = NO_RESERVATION; }
}

#[inline(always)]
unsafe fn exec_amo(
    base: u32,
    x: &mut [u64; 32],
    pc: &mut u64,
    step: u64,
    _insn: u32,
    rd: usize,
    funct3: u32,
    rs1: usize,
    rs2: usize,
    funct7: u32,
) -> bool {
    let addr = x[rs1];
    let amo_op = funct7 >> 2;

    match funct3 {
        2 => {
            match amo_op {
                0x02 => {
                    let Some(val) = mem::ld_i32(base, addr) else { return false };
                    RESERVATION = addr;
                    if rd != 0 { x[rd] = val as i64 as u64; }
                }
                0x03 => {
                    let ok = RESERVATION == addr;
                    RESERVATION = NO_RESERVATION;
                    if ok && !mem::st_u32(base, addr, x[rs2] as u32) { return false; }
                    if rd != 0 { x[rd] = (!ok) as u64; }
                }
                _ => {
                    let Some(old) = mem::ld_i32(base, addr) else { return false };
                    let src = x[rs2] as i32;
                    let new_val = amo_op_32(amo_op, old, src);
                    if !mem::st_u32(base, addr, new_val as u32) { return false; }
                    if rd != 0 { x[rd] = old as i64 as u64; }
                }
            }
        }
        3 => {
            match amo_op {
                0x02 => {
                    let Some(val) = mem::ld_u64(base, addr) else { return false };
                    RESERVATION = addr;
                    if rd != 0 { x[rd] = val; }
                }
                0x03 => {
                    let ok = RESERVATION == addr;
                    RESERVATION = NO_RESERVATION;
                    if ok && !mem::st_u64(base, addr, x[rs2]) { return false; }
                    if rd != 0 { x[rd] = (!ok) as u64; }
                }
                _ => {
                    let Some(old) = mem::ld_u64(base, addr) else { return false };
                    let src = x[rs2];
                    let new_val = amo_op_64(amo_op, old, src);
                    if !mem::st_u64(base, addr, new_val) { return false; }
                    if rd != 0 { x[rd] = old; }
                }
            }
        }
        _ => {}
    }
    *pc = pc.wrapping_add(step);
    true
}

#[inline(always)]
fn amo_op_32(op: u32, old: i32, src: i32) -> i32 {
    match op {
        0x01 => src,
        0x00 => old.wrapping_add(src),
        0x04 => old ^ src,
        0x0C => old & src,
        0x08 => old | src,
        0x10 => if old < src { old } else { src },
        0x14 => if old > src { old } else { src },
        0x18 => if (old as u32) < (src as u32) { old } else { src },
        0x1C => if (old as u32) > (src as u32) { old } else { src },
        _ => old,
    }
}

#[inline(always)]
fn amo_op_64(op: u32, old: u64, src: u64) -> u64 {
    match op {
        0x01 => src,
        0x00 => old.wrapping_add(src),
        0x04 => old ^ src,
        0x0C => old & src,
        0x08 => old | src,
        0x10 => if (old as i64) < (src as i64) { old } else { src },
        0x14 => if (old as i64) > (src as i64) { old } else { src },
        0x18 => if old < src { old } else { src },
        0x1C => if old > src { old } else { src },
        _ => old,
    }
}

/// CSR instructions: csrrw, csrrs, csrrc, csrrwi, csrrsi, csrrci
#[inline(always)]
fn exec_csr(
    x: &mut [u64; 32],
    fcsr: &mut u32,
    rd: usize,
    funct3: u32,
    rs1: usize,
    insn: u32,
) -> bool {
    let csr = (insn >> 20) & 0xFFF;
    let uimm = rs1 as u32;
    // csrrw[i] always write; csrrs/csrrc[i] write only with a nonzero source.
    let writes = match funct3 {
        1 | 5 => true,
        2 | 3 => rs1 != 0,
        6 | 7 => uimm != 0,
        _ => return false, // funct3 4: reserved
    };
    // Unknown CSRs, and writes to the read-only counters, are illegal.
    if !crate::alu::csr_legal(csr, writes) {
        return false;
    }

    let old: u64 = match csr {
        0x001 => (*fcsr & 0x1F) as u64,
        0x002 => ((*fcsr >> 5) & 0x7) as u64,
        0x003 => (*fcsr & 0xFF) as u64,
        0xC00 => 0,
        0xC01 => unsafe { (crate::syscall::mono_ms() * 10_000.0) as u64 }, // time: 10 MHz since boot
        0xC02 => 0,
        _ => 0,
    };

    let src = match funct3 {
        1 | 5 => {
            if funct3 == 5 { uimm as u64 } else { x[rs1] }
        }
        2 | 6 => {
            let s = if funct3 == 6 { uimm as u64 } else { x[rs1] };
            old as u64 | s
        }
        3 | 7 => {
            let c = if funct3 == 7 { uimm as u64 } else { x[rs1] };
            old as u64 & !c
        }
        _ => old as u64,
    };

    let do_write = match funct3 {
        1 | 5 => true,
        2 | 3 => rs1 != 0,
        6 | 7 => uimm != 0,
        _ => false,
    };

    if do_write {
        match csr {
            0x001 => *fcsr = (*fcsr & !0x1F) | (src as u32 & 0x1F),
            0x002 => *fcsr = (*fcsr & !0xE0) | ((src as u32 & 0x7) << 5),
            0x003 => *fcsr = src as u32 & 0xFF,
            _ => {}
        }
    }

    if rd != 0 {
        x[rd] = old as u64;
    }
    true
}

// --- Floating-point operations ---
// Semantics (rounding modes, fflags, NaN boxing/canonical NaNs, fused fma,
// saturating conversions) live in `fpu`, which is unit-tested on the host.
// Each returns false for an illegal encoding (incl. a reserved rounding mode).

#[inline(always)]
fn exec_fma(insn: u32, f: &mut [u64; 32], fcsr: &mut u32, negate_c: bool, negate_product: bool) -> bool {
    crate::fpu::exec_fma(insn, f, fcsr, negate_c, negate_product)
}

#[inline(always)]
fn exec_op_fp(insn: u32, x: &mut [u64; 32], f: &mut [u64; 32], fcsr: &mut u32) -> bool {
    crate::fpu::exec_op_fp(insn, x, f, fcsr)
}
