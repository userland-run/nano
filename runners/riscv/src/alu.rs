// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

//! Strict decode + execution of the RV64 integer ALU opcodes (OP, OP-32,
//! OP-IMM, OP-IMM-32) including M, Zba, Zbb, Zbs and Zicond, plus legality
//! checks for loads/stores/AMOs/MISC-MEM/CSRs.
//!
//! Every function returns `None` / `false` for an encoding that is not a
//! defined instruction, so the interpreter raises SIGILL instead of silently
//! executing it as a neighboring op (e.g. `andn` as `and`, `sh1add` as `add`).
//! Pure and host-testable; the interpreter's block builder uses the same
//! predicates, so a cached block can never run an illegal encoding either.

#[inline(always)]
fn sext32(v: u64) -> u64 {
    v as u32 as i32 as i64 as u64
}

/// M extension, 64-bit (funct3 = mul, mulh, mulhsu, mulhu, div, divu, rem, remu).
#[inline(always)]
pub fn mul_div_64(v1: u64, v2: u64, funct3: u32) -> u64 {
    match funct3 {
        0 => v1.wrapping_mul(v2),
        1 => ((v1 as i64 as i128 * v2 as i64 as i128) >> 64) as u64,
        2 => ((v1 as i64 as i128 * v2 as u128 as i128) >> 64) as u64,
        3 => ((v1 as u128 * v2 as u128) >> 64) as u64,
        4 => {
            let (a, b) = (v1 as i64, v2 as i64);
            if b == 0 { u64::MAX } else { a.wrapping_div(b) as u64 } // MIN/-1 = MIN
        }
        5 => if v2 == 0 { u64::MAX } else { v1 / v2 },
        6 => {
            let (a, b) = (v1 as i64, v2 as i64);
            if b == 0 { v1 } else { a.wrapping_rem(b) as u64 } // MIN%-1 = 0
        }
        _ => if v2 == 0 { v1 } else { v1 % v2 },
    }
}

/// M extension, word ops (mulw, divw, divuw, remw, remuw); None for funct3 1-3.
#[inline(always)]
pub fn mul_div_32(v1: u64, v2: u64, funct3: u32) -> Option<u64> {
    let (a, b) = (v1 as i32, v2 as i32);
    let (ua, ub) = (v1 as u32, v2 as u32);
    let r: i32 = match funct3 {
        0 => a.wrapping_mul(b),
        4 => if b == 0 { -1 } else { a.wrapping_div(b) },
        5 => if ub == 0 { -1 } else { (ua / ub) as i32 },
        6 => if b == 0 { a } else { a.wrapping_rem(b) },
        7 => if ub == 0 { a } else { (ua % ub) as i32 },
        _ => return None,
    };
    Some(r as i64 as u64)
}

/// OP (opcode 0x33): base + M + Zba + Zbb + Zbs + Zicond.
#[inline(always)]
pub fn op(insn: u32, v1: u64, v2: u64) -> Option<u64> {
    let f3 = (insn >> 12) & 7;
    let f7 = insn >> 25;
    let sh = (v2 & 63) as u32;
    Some(match (f7, f3) {
        (0x00, 0) => v1.wrapping_add(v2),
        (0x20, 0) => v1.wrapping_sub(v2),
        (0x00, 1) => v1 << sh,
        (0x00, 2) => ((v1 as i64) < (v2 as i64)) as u64,
        (0x00, 3) => (v1 < v2) as u64,
        (0x00, 4) => v1 ^ v2,
        (0x00, 5) => v1 >> sh,
        (0x20, 5) => ((v1 as i64) >> sh) as u64,
        (0x00, 6) => v1 | v2,
        (0x00, 7) => v1 & v2,
        (0x01, f3) => mul_div_64(v1, v2, f3),
        // Zba
        (0x10, 2) => (v1 << 1).wrapping_add(v2), // sh1add
        (0x10, 4) => (v1 << 2).wrapping_add(v2), // sh2add
        (0x10, 6) => (v1 << 3).wrapping_add(v2), // sh3add
        // Zbb
        (0x20, 7) => v1 & !v2, // andn
        (0x20, 6) => v1 | !v2, // orn
        (0x20, 4) => !(v1 ^ v2), // xnor
        (0x05, 4) => if (v1 as i64) < (v2 as i64) { v1 } else { v2 }, // min
        (0x05, 5) => v1.min(v2),                                      // minu
        (0x05, 6) => if (v1 as i64) > (v2 as i64) { v1 } else { v2 }, // max
        (0x05, 7) => v1.max(v2),                                      // maxu
        (0x30, 1) => v1.rotate_left(sh),  // rol
        (0x30, 5) => v1.rotate_right(sh), // ror
        // Zbs
        (0x24, 1) => v1 & !(1u64 << sh), // bclr
        (0x24, 5) => (v1 >> sh) & 1,     // bext
        (0x34, 1) => v1 ^ (1u64 << sh),  // binv
        (0x14, 1) => v1 | (1u64 << sh),  // bset
        // Zicond
        (0x07, 5) => if v2 == 0 { 0 } else { v1 }, // czero.eqz
        (0x07, 7) => if v2 != 0 { 0 } else { v1 }, // czero.nez
        _ => return None,
    })
}

/// OP-32 (opcode 0x3B): base W ops + M W ops + Zba .uw + Zbb W ops.
#[inline(always)]
pub fn op32(insn: u32, v1: u64, v2: u64) -> Option<u64> {
    let f3 = (insn >> 12) & 7;
    let f7 = insn >> 25;
    let rs2 = (insn >> 20) & 0x1f;
    let (a, b) = (v1 as u32, v2 as u32);
    let sh = b & 31;
    let uw = v1 & 0xFFFF_FFFF; // zero-extended low word (Zba *.uw)
    Some(match (f7, f3) {
        (0x00, 0) => sext32(a.wrapping_add(b) as u64),
        (0x20, 0) => sext32(a.wrapping_sub(b) as u64),
        (0x00, 1) => sext32((a << sh) as u64),
        (0x00, 5) => sext32((a >> sh) as u64),
        (0x20, 5) => ((a as i32) >> sh) as i64 as u64,
        (0x01, f3) => return mul_div_32(v1, v2, f3),
        (0x04, 0) => uw.wrapping_add(v2),        // add.uw
        (0x04, 4) if rs2 == 0 => v1 & 0xFFFF,    // zext.h
        (0x10, 2) => (uw << 1).wrapping_add(v2), // sh1add.uw
        (0x10, 4) => (uw << 2).wrapping_add(v2), // sh2add.uw
        (0x10, 6) => (uw << 3).wrapping_add(v2), // sh3add.uw
        (0x30, 1) => sext32(a.rotate_left(sh) as u64),  // rolw
        (0x30, 5) => sext32(a.rotate_right(sh) as u64), // rorw
        _ => return None,
    })
}

#[inline(always)]
fn orc_b(v: u64) -> u64 {
    let mut r = 0u64;
    let mut i = 0;
    while i < 8 {
        if (v >> (i * 8)) & 0xFF != 0 {
            r |= 0xFFu64 << (i * 8);
        }
        i += 1;
    }
    r
}

/// OP-IMM (opcode 0x13): base + Zbb (clz/ctz/cpop/sext/rori/orc.b/rev8) + Zbs immediates.
#[inline(always)]
pub fn op_imm(insn: u32, v1: u64) -> Option<u64> {
    let f3 = (insn >> 12) & 7;
    let imm = ((insn as i32) >> 20) as i64 as u64;
    let imm12 = insn >> 20;
    let f6 = insn >> 26;
    let sh = (insn >> 20) & 63;
    Some(match f3 {
        0 => v1.wrapping_add(imm),
        2 => ((v1 as i64) < (imm as i64)) as u64,
        3 => (v1 < imm) as u64,
        4 => v1 ^ imm,
        6 => v1 | imm,
        7 => v1 & imm,
        1 => match (f6, imm12) {
            (0x00, _) => v1 << sh,                    // slli
            (_, 0x600) => v1.leading_zeros() as u64,  // clz
            (_, 0x601) => v1.trailing_zeros() as u64, // ctz
            (_, 0x602) => v1.count_ones() as u64,     // cpop
            (_, 0x604) => v1 as i8 as i64 as u64,     // sext.b
            (_, 0x605) => v1 as i16 as i64 as u64,    // sext.h
            (0x12, _) => v1 & !(1u64 << sh),          // bclri
            (0x1A, _) => v1 ^ (1u64 << sh),           // binvi
            (0x0A, _) => v1 | (1u64 << sh),           // bseti
            _ => return None,
        },
        _ => match (f6, imm12) {
            // f3 = 5
            (0x00, _) => v1 >> sh,                   // srli
            (0x10, _) => ((v1 as i64) >> sh) as u64, // srai
            (0x18, _) => v1.rotate_right(sh),        // rori
            (0x12, _) => (v1 >> sh) & 1,             // bexti
            (_, 0x287) => orc_b(v1),                 // orc.b
            (_, 0x6B8) => v1.swap_bytes(),           // rev8
            _ => return None,
        },
    })
}

/// OP-IMM-32 (opcode 0x1B): addiw/slliw/srliw/sraiw + slli.uw + clzw/ctzw/cpopw/roriw.
#[inline(always)]
pub fn op_imm32(insn: u32, v1: u64) -> Option<u64> {
    let f3 = (insn >> 12) & 7;
    let f7 = insn >> 25;
    let imm12 = insn >> 20;
    let a = v1 as u32;
    let sh = (insn >> 20) & 31;
    Some(match (f3, f7) {
        (0, _) => sext32(a.wrapping_add((insn as i32 >> 20) as u32) as u64), // addiw
        (1, 0x00) => sext32((a << sh) as u64),                                // slliw
        (1, _) if insn >> 26 == 0x02 => (v1 & 0xFFFF_FFFF) << ((insn >> 20) & 63), // slli.uw
        (1, _) if imm12 == 0x600 => a.leading_zeros() as u64,  // clzw
        (1, _) if imm12 == 0x601 => a.trailing_zeros() as u64, // ctzw
        (1, _) if imm12 == 0x602 => a.count_ones() as u64,     // cpopw
        (5, 0x00) => sext32((a >> sh) as u64),                 // srliw
        (5, 0x20) => ((a as i32) >> sh) as i64 as u64,         // sraiw
        (5, 0x30) => sext32(a.rotate_right(sh) as u64),        // roriw
        _ => return None,
    })
}

/// LOAD funct3 0-6 (lb lh lw ld lbu lhu lwu); 7 is reserved.
#[inline(always)]
pub fn load_legal(f3: u32) -> bool {
    f3 != 7
}

/// STORE funct3 0-3 (sb sh sw sd).
#[inline(always)]
pub fn store_legal(f3: u32) -> bool {
    f3 <= 3
}

/// LOAD-FP / STORE-FP: only flw/fsw (2) and fld/fsd (3); the rest are H/Q/V.
#[inline(always)]
pub fn fp_mem_legal(f3: u32) -> bool {
    f3 == 2 || f3 == 3
}

/// MISC-MEM: FENCE / FENCE.TSO (funct3 0) and FENCE.I (funct3 1).
#[inline(always)]
pub fn misc_mem_legal(insn: u32) -> bool {
    let f3 = (insn >> 12) & 7;
    f3 == 0 || f3 == 1
}

/// AMO (opcode 0x2F): W/D widths, the A-extension funct5 set; LR needs rs2 = 0.
#[inline(always)]
pub fn amo_legal(insn: u32) -> bool {
    let f3 = (insn >> 12) & 7;
    let f5 = insn >> 27;
    let rs2 = (insn >> 20) & 0x1f;
    (f3 == 2 || f3 == 3)
        && match f5 {
            0x02 => rs2 == 0, // lr
            0x00 | 0x01 | 0x03 | 0x04 | 0x08 | 0x0C | 0x10 | 0x14 | 0x18 | 0x1C => true,
            _ => false,
        }
}

/// User-mode CSRs this hart implements: fflags/frm/fcsr (read-write) and the
/// cycle/time/instret counters (read-only). `writes` = the instruction would
/// write the CSR (csrrw/csrrwi always; csrrs/csrrc[i] with a nonzero source).
#[inline(always)]
pub fn csr_legal(csr: u32, writes: bool) -> bool {
    match csr {
        0x001..=0x003 => true,
        0xC00..=0xC02 => !writes,
        _ => false,
    }
}

/// Static legality of any integer-pipeline encoding the block builder may
/// pre-decode (by major opcode); other opcodes are vetted elsewhere.
pub fn int_insn_legal(insn: u32) -> bool {
    let f3 = (insn >> 12) & 7;
    match insn & 0x7f {
        0x03 => load_legal(f3),
        0x23 => store_legal(f3),
        0x07 | 0x27 => fp_mem_legal(f3),
        0x0F => misc_mem_legal(insn),
        0x2F => amo_legal(insn),
        0x13 => op_imm(insn, 0).is_some(),
        0x1B => op_imm32(insn, 0).is_some(),
        0x33 => op(insn, 0, 0).is_some(),
        0x3B => op32(insn, 0, 0).is_some(),
        0x67 => f3 == 0,           // JALR
        0x63 => f3 != 2 && f3 != 3, // BRANCH: funct3 2/3 are reserved
        _ => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// (mnemonic, encoding with rd=a0 rs1=a1 rs2=a2 / imm=5) — produced by
    /// `riscv64-elf-as -march=rv64gc_zba_zbb_zbs_zicond` + objdump, so the
    /// decode tables are checked against the real encodings.
    const ENC: &[(&str, u32)] = &[
        ("sh1add", 0x20c5a533), ("sh2add", 0x20c5c533), ("sh3add", 0x20c5e533),
        ("add.uw", 0x08c5853b), ("sh1add.uw", 0x20c5a53b), ("sh2add.uw", 0x20c5c53b),
        ("sh3add.uw", 0x20c5e53b), ("slli.uw", 0x0855951b), ("andn", 0x40c5f533),
        ("orn", 0x40c5e533), ("xnor", 0x40c5c533), ("clz", 0x60059513), ("clzw", 0x6005951b),
        ("ctz", 0x60159513), ("ctzw", 0x6015951b), ("cpop", 0x60259513), ("cpopw", 0x6025951b),
        ("max", 0x0ac5e533), ("maxu", 0x0ac5f533), ("min", 0x0ac5c533), ("minu", 0x0ac5d533),
        ("sext.b", 0x60459513), ("sext.h", 0x60559513), ("zext.h", 0x0805c53b),
        ("rol", 0x60c59533), ("rolw", 0x60c5953b), ("ror", 0x60c5d533), ("rori", 0x6055d513),
        ("roriw", 0x6055d51b), ("rorw", 0x60c5d53b), ("orc.b", 0x2875d513), ("rev8", 0x6b85d513),
        ("bclr", 0x48c59533), ("bclri", 0x48559513), ("bext", 0x48c5d533), ("bexti", 0x4855d513),
        ("binv", 0x68c59533), ("binvi", 0x68559513), ("bset", 0x28c59533), ("bseti", 0x28559513),
        ("czero.eqz", 0x0ec5d533), ("czero.nez", 0x0ec5f533),
    ];

    /// Independent reference semantics (straight from the spec text).
    fn reference(m: &str, a: u64, b: u64) -> u64 {
        let s = |v: u64| v as u32 as i32 as i64 as u64;
        let sh = b & 63;
        let shw = b & 31;
        let uw = a & 0xFFFF_FFFF;
        match m {
            "sh1add" => b.wrapping_add(a << 1),
            "sh2add" => b.wrapping_add(a << 2),
            "sh3add" => b.wrapping_add(a << 3),
            "add.uw" => b.wrapping_add(uw),
            "sh1add.uw" => b.wrapping_add(uw << 1),
            "sh2add.uw" => b.wrapping_add(uw << 2),
            "sh3add.uw" => b.wrapping_add(uw << 3),
            "slli.uw" => uw << 5,
            "andn" => a & !b,
            "orn" => a | !b,
            "xnor" => !(a ^ b),
            "clz" => (0..64).take_while(|i| a & (1u64 << (63 - i)) == 0).count() as u64,
            "clzw" => (0..32).take_while(|i| a & (1u64 << (31 - i)) == 0).count() as u64,
            "ctz" => (0..64).take_while(|i| a & (1u64 << i) == 0).count() as u64,
            "ctzw" => (0..32).take_while(|i| a & (1u64 << i) == 0).count() as u64,
            "cpop" => (0..64).filter(|i| a & (1u64 << i) != 0).count() as u64,
            "cpopw" => (0..32).filter(|i| a & (1u64 << i) != 0).count() as u64,
            "max" => if (a as i64) >= (b as i64) { a } else { b },
            "maxu" => if a >= b { a } else { b },
            "min" => if (a as i64) <= (b as i64) { a } else { b },
            "minu" => if a <= b { a } else { b },
            "sext.b" => ((a as u8) as i8) as i64 as u64,
            "sext.h" => ((a as u16) as i16) as i64 as u64,
            "zext.h" => a & 0xFFFF,
            "rol" => (a << sh) | if sh == 0 { 0 } else { a >> (64 - sh) },
            "ror" => (a >> sh) | if sh == 0 { 0 } else { a << (64 - sh) },
            "rori" => (a >> 5) | (a << 59),
            "rolw" => { let w = a as u32; s(((w << shw) | if shw == 0 { 0 } else { w >> (32 - shw) }) as u64) }
            "rorw" => { let w = a as u32; s(((w >> shw) | if shw == 0 { 0 } else { w << (32 - shw) }) as u64) }
            "roriw" => { let w = a as u32; s(((w >> 5) | (w << 27)) as u64) }
            "orc.b" => (0..8).fold(0, |r, i| if (a >> (8 * i)) & 0xFF != 0 { r | (0xFF << (8 * i)) } else { r }),
            "rev8" => (0..8).fold(0, |r, i| r | (((a >> (8 * i)) & 0xFF) << (8 * (7 - i)))),
            "bclr" => a & !(1u64 << sh),
            "bclri" => a & !(1u64 << 5),
            "bext" => (a >> sh) & 1,
            "bexti" => (a >> 5) & 1,
            "binv" => a ^ (1u64 << sh),
            "binvi" => a ^ (1u64 << 5),
            "bset" => a | (1u64 << sh),
            "bseti" => a | (1u64 << 5),
            "czero.eqz" => if b == 0 { 0 } else { a },
            "czero.nez" => if b != 0 { 0 } else { a },
            _ => unreachable!("{m}"),
        }
    }

    fn exec(insn: u32, a: u64, b: u64) -> Option<u64> {
        match insn & 0x7f {
            0x33 => op(insn, a, b),
            0x3B => op32(insn, a, b),
            0x13 => op_imm(insn, a),
            0x1B => op_imm32(insn, a),
            _ => None,
        }
    }

    #[test]
    fn bitmanip_matches_reference_on_real_encodings() {
        let mut r = 0x1234_5678_9ABC_DEF0u64;
        let mut next = || { r ^= r << 13; r ^= r >> 7; r ^= r << 17; r };
        for &(m, insn) in ENC {
            assert!(int_insn_legal(insn), "{m} must be legal");
            for i in 0..2000 {
                let (a, b) = match i { 0 => (0, 0), 1 => (u64::MAX, 63), 2 => (1 << 63, 0), 3 => (0x80, 1), _ => (next(), next()) };
                let b = if i % 3 == 0 { b & 63 } else { b };
                assert_eq!(exec(insn, a, b), Some(reference(m, a, b)), "{m} a={a:#x} b={b:#x}");
            }
        }
    }

    #[test]
    fn base_and_m_semantics() {
        // div/rem by zero and overflow per the spec table.
        assert_eq!(mul_div_64(7, 0, 4), u64::MAX);
        assert_eq!(mul_div_64(7, 0, 6), 7);
        assert_eq!(mul_div_64(i64::MIN as u64, -1i64 as u64, 4), i64::MIN as u64);
        assert_eq!(mul_div_64(i64::MIN as u64, -1i64 as u64, 6), 0);
        assert_eq!(mul_div_32(i32::MIN as u64, -1i64 as u64, 4), Some(i32::MIN as i64 as u64));
        assert_eq!(mul_div_32(5, 0, 7), Some(5));
        assert_eq!(mul_div_32(5, 0, 1), None); // no mulhw
        assert_eq!(mul_div_64(u64::MAX, u64::MAX, 3), u64::MAX - 1); // mulhu
        assert_eq!(mul_div_64(-1i64 as u64, u64::MAX, 2), u64::MAX); // mulhsu(-1, 2^64-1)
        // add/sub/sll/sra base encodings (rd=a0 rs1=a1 rs2=a2)
        assert_eq!(op(0x00c58533, 2, 3), Some(5)); // add
        assert_eq!(op(0x40c58533, 2, 3), Some(u64::MAX)); // sub
        assert_eq!(op(0x40c5d533, 1 << 63, 4), Some(0xF800_0000_0000_0000)); // sra
        assert_eq!(op32(0x00c5853b, 0x7FFF_FFFF, 1), Some(0xFFFF_FFFF_8000_0000)); // addw
    }

    /// R-type with rd=a0 rs1=a1 rs2=a2.
    fn r(f7: u32, f3: u32, opc: u32) -> u32 { (f7 << 25) | (12 << 20) | (11 << 15) | (f3 << 12) | (10 << 7) | opc }
    /// I-type with rd=a0 rs1=a1.
    fn i(imm12: u32, f3: u32, opc: u32) -> u32 { (imm12 << 20) | (11 << 15) | (f3 << 12) | (10 << 7) | opc }
    /// AMO with rd=a0 rs1=a1.
    fn amo(f5: u32, rs2: u32, f3: u32) -> u32 { (f5 << 27) | (rs2 << 20) | (11 << 15) | (f3 << 12) | (10 << 7) | 0x2F }

    #[test]
    fn illegal_encodings_are_rejected() {
        // funct7/funct6/imm12 values that alias a base op when only funct3 is
        // decoded (the old interpreter ran all of these as something else).
        for bad in [
            r(0x02, 0, 0x33), // reserved funct7
            r(0x20, 1, 0x33), // "sub-style" sll
            r(0x20, 2, 0x33), // "sub-style" slt
            r(0x08, 0, 0x33), // reserved
            r(0x05, 1, 0x33), // clmul (Zbc, not implemented)
            r(0x01, 1, 0x3B), // no mulhw
            r(0x20, 1, 0x3B), // "sub-style" sllw
            r(0x04, 5, 0x3B), // zext.h slot with f3=5
            r(0x04, 4, 0x3B), // zext.h with rs2 = a2 ≠ 0
            i(0x400 | 5, 1, 0x13), // OP-IMM f3=1 funct6=0x10
            i(0x603, 1, 0x13),     // no such Zbb unary op
            i(0x280 | 5, 5, 0x13), // f3=5 funct6=0x0A
            i(0x020 | 5, 1, 0x1B), // slliw with shamt[5] = 1
            i(0x603, 1, 0x1B),     // no such W unary op
            i(0x605, 1, 0x1B),     // sext.h has no W form
        ] {
            assert!(!int_insn_legal(bad), "{bad:#010x} must be illegal");
            assert_eq!(exec(bad, 1, 2), None, "{bad:#010x}");
        }
        // ...while their legal neighbors decode.
        for good in [r(0x00, 1, 0x33), r(0x20, 0, 0x33), r(0x01, 7, 0x33), r(0x01, 0, 0x3B), i(5, 1, 0x13), i(0x400 | 5, 5, 0x13), i(5, 1, 0x1B), i(0x400 | 5, 5, 0x1B)] {
            assert!(int_insn_legal(good), "{good:#010x} must be legal");
        }
        assert!(!load_legal(7) && load_legal(6));
        assert!(!store_legal(4) && store_legal(3));
        assert!(!fp_mem_legal(0) && !fp_mem_legal(1) && !fp_mem_legal(4) && fp_mem_legal(3));
        assert!(amo_legal(amo(0x02, 0, 2)), "lr.w a0,(a1)");
        assert!(!amo_legal(amo(0x02, 1, 2)), "lr.w with rs2 ≠ 0");
        assert!(!amo_legal(amo(0x05, 2, 2)), "amocas (Zacas, unimplemented)");
        assert!(!amo_legal(amo(0x00, 2, 0)), "amoadd with width funct3 = 0");
        assert!(amo_legal(amo(0x1C, 2, 3)), "amomaxu.d");
        assert!(csr_legal(0x003, true) && csr_legal(0xC01, false));
        assert!(!csr_legal(0xC01, true) && !csr_legal(0x300, false) && !csr_legal(0xC03, false));
    }
}
