// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

//! RISC-V F/D floating point with full IEEE 754 semantics: every rounding mode
//! (static `rm` and dynamic `frm`), accumulated exception flags (`fflags`),
//! canonical NaNs, NaN-boxing, a correctly rounded fused multiply-add, and
//! saturating float→int conversions.
//!
//! Pure and host-testable (no wasm imports beyond the sqrt builtins), so the
//! interpreter's FP semantics are unit-tested by `cargo test` against
//! independent oracles. Two layers:
//!
//! * **soft** — a small integer soft-float (`round_pack` + u128 significands).
//!   The reference for every op, and the path for non-RNE rounding modes, fma,
//!   conversions and edge ranges (overflow, subnormal/tiny results).
//! * **fast** — round-to-nearest-even (the overwhelmingly common mode) on the
//!   native wasm op, with `NX` from a cheap exactness test (TwoSum for add,
//!   odd-significand arithmetic for mul/div/sqrt). Anything near an edge falls
//!   back to soft, so fast == soft bit-for-bit, flags included (tested).
//!
//! Tininess is detected after rounding, as RISC-V specifies.

/// fflags bits.
pub const NX: u32 = 0x01;
pub const UF: u32 = 0x02;
pub const OF: u32 = 0x04;
pub const DZ: u32 = 0x08;
pub const NV: u32 = 0x10;

/// Rounding modes (the `rm` field / `frm`).
pub const RNE: u32 = 0;
pub const RTZ: u32 = 1;
pub const RDN: u32 = 2;
pub const RUP: u32 = 3;
pub const RMM: u32 = 4;
const DYN: u32 = 7;

#[cfg(target_arch = "wasm32")]
extern "C" {
    // Compiler builtins: lower to the f64.sqrt / f32.sqrt wasm opcodes.
    fn sqrt(x: f64) -> f64;
    fn sqrtf(x: f32) -> f32;
}
#[cfg(target_arch = "wasm32")]
#[inline(always)]
fn nsqrt_d(x: f64) -> f64 { unsafe { sqrt(x) } }
#[cfg(target_arch = "wasm32")]
#[inline(always)]
fn nsqrt_s(x: f32) -> f32 { unsafe { sqrtf(x) } }
#[cfg(not(target_arch = "wasm32"))]
#[inline(always)]
fn nsqrt_d(x: f64) -> f64 { x.sqrt() }
#[cfg(not(target_arch = "wasm32"))]
#[inline(always)]
fn nsqrt_s(x: f32) -> f32 { x.sqrt() }

/// Effective rounding mode for an instruction's `rm` field; `None` for the
/// reserved encodings (static 5/6, or DYN with frm >= 5) → illegal instruction.
#[inline(always)]
pub fn resolve_rm(rm_field: u32, fcsr: u32) -> Option<u32> {
    let rm = if rm_field == DYN { (fcsr >> 5) & 7 } else { rm_field };
    if rm <= RMM { Some(rm) } else { None }
}

// =====================================================================
// Formats
// =====================================================================

/// An IEEE binary format; values are carried as raw bits in a u64 (binary32
/// in the low 32 bits, already un-NaN-boxed).
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Fmt {
    mbits: u32,
    ebits: u32,
}
pub const S: Fmt = Fmt { mbits: 23, ebits: 8 };
pub const D: Fmt = Fmt { mbits: 52, ebits: 11 };

impl Fmt {
    #[inline(always)] const fn prec(self) -> u32 { self.mbits + 1 }
    #[inline(always)] const fn bias(self) -> i32 { (1 << (self.ebits - 1)) - 1 }
    #[inline(always)] const fn emax(self) -> u64 { (1u64 << self.ebits) - 1 }
    #[inline(always)] const fn sign_bit(self) -> u64 { 1u64 << (self.mbits + self.ebits) }
    #[inline(always)] const fn fmask(self) -> u64 { (1u64 << self.mbits) - 1 }
    #[inline(always)] const fn quiet(self) -> u64 { 1u64 << (self.mbits - 1) }
    #[inline(always)] const fn sgn(self, s: bool) -> u64 { if s { self.sign_bit() } else { 0 } }
    /// The canonical NaN (positive, quiet, zero payload).
    #[inline(always)] pub const fn cnan(self) -> u64 { (self.emax() << self.mbits) | self.quiet() }
    #[inline(always)] const fn inf(self, s: bool) -> u64 { self.sgn(s) | (self.emax() << self.mbits) }
    #[inline(always)] const fn zero(self, s: bool) -> u64 { self.sgn(s) }
    #[inline(always)] const fn max_finite(self, s: bool) -> u64 {
        self.sgn(s) | ((self.emax() - 1) << self.mbits) | self.fmask()
    }
    /// Exponent of a subnormal's unit (LSB): 2^(1 - bias - mbits).
    #[inline(always)] const fn emin_unit(self) -> i32 { 1 - self.bias() - self.mbits as i32 }
    #[inline(always)] fn efield(self, b: u64) -> u64 { (b >> self.mbits) & self.emax() }
    #[inline(always)] fn is_nan(self, b: u64) -> bool { self.efield(b) == self.emax() && b & self.fmask() != 0 }
    #[inline(always)] fn is_snan(self, b: u64) -> bool { self.is_nan(b) && b & self.quiet() == 0 }
    #[inline(always)] fn neg(self, b: u64) -> bool { b & self.sign_bit() != 0 }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum K {
    Zero,
    Fin,
    Inf,
    NaN,
}

#[inline(always)]
fn kind(fm: Fmt, b: u64) -> K {
    let e = fm.efield(b);
    if e == fm.emax() {
        if b & fm.fmask() != 0 { K::NaN } else { K::Inf }
    } else if e == 0 && b & fm.fmask() == 0 {
        K::Zero
    } else {
        K::Fin
    }
}

/// A finite nonzero value as (sign, exp, sig) with value = sig * 2^exp.
#[inline(always)]
fn unpack(fm: Fmt, b: u64) -> (bool, i32, u64) {
    let s = fm.neg(b);
    let e = fm.efield(b) as i32;
    let m = b & fm.fmask();
    if e == 0 {
        (s, fm.emin_unit(), m)
    } else {
        (s, e - fm.bias() - fm.mbits as i32, m | (1u64 << fm.mbits))
    }
}

#[inline(always)]
fn bitlen(v: u128) -> i32 { 128 - v.leading_zeros() as i32 }

/// Shift right by `sh`, returning (kept, round bit, sticky of the rest).
#[inline(always)]
fn shr_round(v: u128, sh: u32) -> (u128, bool, bool) {
    if sh == 0 {
        (v, false, false)
    } else if sh < 128 {
        (v >> sh, (v >> (sh - 1)) & 1 != 0, v & ((1u128 << (sh - 1)) - 1) != 0)
    } else if sh == 128 {
        (0, v >> 127 != 0, v & (u128::MAX >> 1) != 0)
    } else {
        (0, false, v != 0)
    }
}

#[inline(always)]
fn round_inc(rm: u32, sign: bool, kept: u128, rb: bool, st: bool) -> bool {
    match rm {
        RTZ => false,
        RDN => sign && (rb || st),
        RUP => !sign && (rb || st),
        RMM => rb,
        _ => rb && (st || kept & 1 != 0), // RNE
    }
}

/// Round (-1)^sign * (sig + δ) * 2^exp to `fm` under `rm`, where `sticky`
/// means 0 < δ < 1 (the true value is strictly above sig by less than one unit
/// of sig's LSB). Requires sig != 0. Returns (bits, flags).
#[cold]
#[inline(never)]
fn round_pack(fm: Fmt, sign: bool, exp: i32, sig: u128, sticky: bool, rm: u32) -> (u64, u32) {
    let p = fm.prec() as i32;
    let nb = bitlen(sig);
    let msb = exp + nb - 1; // exponent of the leading bit
    let emin = 1 - fm.bias(); // exponent of the smallest normal
    let mut ue = msb - (p - 1); // exponent of the result's LSB
    if ue < fm.emin_unit() {
        ue = fm.emin_unit();
    }
    let sh = ue - exp;
    let (mut kept, rb, st) = if sh <= 0 {
        (sig << ((-sh) as u32), false, false)
    } else {
        shr_round(sig, sh as u32)
    };
    let st = st || sticky;
    let inexact = rb || st;
    if round_inc(rm, sign, kept, rb, st) {
        kept += 1;
        if kept == 1u128 << p {
            kept >>= 1;
            ue += 1;
        }
    }
    let mut flags = if inexact { NX } else { 0 };

    // Overflow: a normal result whose biased exponent reaches all-ones.
    if kept >> (p - 1) != 0 && ue + fm.mbits as i32 + fm.bias() >= fm.emax() as i32 {
        let to_inf = match rm {
            RTZ => false,
            RDN => sign,
            RUP => !sign,
            _ => true,
        };
        let r = if to_inf { fm.inf(sign) } else { fm.max_finite(sign) };
        return (r, OF | NX);
    }

    // Underflow: tiny (after rounding, with unbounded exponent) and inexact.
    if inexact && msb < emin {
        let tiny = if msb < emin - 1 {
            true
        } else {
            // msb == emin - 1: tiny unless p-bit rounding carries up to 2^emin.
            let fsh = nb - p;
            let (k, rb2, st2) = if fsh <= 0 { (sig << ((-fsh) as u32), false, false) } else { shr_round(sig, fsh as u32) };
            let st2 = st2 || sticky;
            let k = k + round_inc(rm, sign, k, rb2, st2) as u128;
            k != 1u128 << p
        };
        if tiny {
            flags |= UF;
        }
    }

    // Pack: for a subnormal, ue = emin_unit makes the exponent term 0 and the
    // implicit bit (if rounding produced one) carries into the exponent field.
    let e_minus1 = (ue + fm.mbits as i32 + fm.bias() - 1) as u64;
    (fm.sgn(sign) | ((e_minus1 << fm.mbits) + kept as u64), flags)
}

#[inline(always)]
fn nan_result(fm: Fmt, signaling: bool) -> (u64, u32) {
    (fm.cnan(), if signaling { NV } else { 0 })
}

// =====================================================================
// Soft-float reference operations
// =====================================================================

/// Exactly add two finite nonzero values (sig ≤ 106 bits) and round once.
#[cold]
#[inline(never)]
fn add_exact_round(fm: Fmt, s1: bool, e1: i32, m1: u128, s2: bool, e2: i32, m2: u128, rm: u32) -> (u64, u32) {
    // Normalize both to MSB at bit 125 (2 bits of headroom for the sum). Inputs
    // are ≤ 106 bits, so the low 19+ bits are zero and a shift by ≤ 19 is exact.
    let l1 = m1.leading_zeros() - 2;
    let l2 = m2.leading_zeros() - 2;
    let (m1, e1) = (m1 << l1, e1 - l1 as i32);
    let (m2, e2) = (m2 << l2, e2 - l2 as i32);
    let first_big = e1 > e2 || (e1 == e2 && m1 >= m2);
    let (sb, eb, mb, ss, es, ms) = if first_big { (s1, e1, m1, s2, e2, m2) } else { (s2, e2, m2, s1, e1, m1) };
    let d = (eb - es) as u32;
    let (msm, sticky) = if d == 0 {
        (ms, false)
    } else if d < 128 {
        (ms >> d, ms & ((1u128 << d) - 1) != 0)
    } else {
        (0, true)
    };
    if sb == ss {
        round_pack(fm, sb, eb, mb + msm, sticky, rm)
    } else {
        // The true small operand is msm + δ (0 < δ < 1 when sticky).
        let diff = mb - msm - sticky as u128;
        if diff == 0 && !sticky {
            return (fm.zero(rm == RDN), 0); // exact cancellation
        }
        round_pack(fm, sb, eb, diff, sticky, rm)
    }
}

#[cold]
#[inline(never)]
pub fn add_soft(fm: Fmt, a: u64, b: u64, rm: u32) -> (u64, u32) {
    let (ka, kb) = (kind(fm, a), kind(fm, b));
    if ka == K::NaN || kb == K::NaN {
        return nan_result(fm, fm.is_snan(a) || fm.is_snan(b));
    }
    if ka == K::Inf || kb == K::Inf {
        if ka == K::Inf && kb == K::Inf && fm.neg(a) != fm.neg(b) {
            return (fm.cnan(), NV);
        }
        return (if ka == K::Inf { a } else { b }, 0);
    }
    if ka == K::Zero && kb == K::Zero {
        let s = if fm.neg(a) == fm.neg(b) { fm.neg(a) } else { rm == RDN };
        return (fm.zero(s), 0);
    }
    if ka == K::Zero {
        return (b, 0);
    }
    if kb == K::Zero {
        return (a, 0);
    }
    let (s1, e1, m1) = unpack(fm, a);
    let (s2, e2, m2) = unpack(fm, b);
    add_exact_round(fm, s1, e1, m1 as u128, s2, e2, m2 as u128, rm)
}

#[inline(always)]
pub fn sub_soft(fm: Fmt, a: u64, b: u64, rm: u32) -> (u64, u32) {
    add_soft(fm, a, b ^ fm.sign_bit(), rm)
}

#[cold]
#[inline(never)]
pub fn mul_soft(fm: Fmt, a: u64, b: u64, rm: u32) -> (u64, u32) {
    let (ka, kb) = (kind(fm, a), kind(fm, b));
    if ka == K::NaN || kb == K::NaN {
        return nan_result(fm, fm.is_snan(a) || fm.is_snan(b));
    }
    let ps = fm.neg(a) != fm.neg(b);
    if ka == K::Inf || kb == K::Inf {
        if ka == K::Zero || kb == K::Zero {
            return (fm.cnan(), NV);
        }
        return (fm.inf(ps), 0);
    }
    if ka == K::Zero || kb == K::Zero {
        return (fm.zero(ps), 0);
    }
    let (_, ea, ma) = unpack(fm, a);
    let (_, eb, mb) = unpack(fm, b);
    round_pack(fm, ps, ea + eb, ma as u128 * mb as u128, false, rm)
}

#[cold]
#[inline(never)]
pub fn div_soft(fm: Fmt, a: u64, b: u64, rm: u32) -> (u64, u32) {
    let (ka, kb) = (kind(fm, a), kind(fm, b));
    if ka == K::NaN || kb == K::NaN {
        return nan_result(fm, fm.is_snan(a) || fm.is_snan(b));
    }
    let ps = fm.neg(a) != fm.neg(b);
    match (ka, kb) {
        (K::Inf, K::Inf) | (K::Zero, K::Zero) => return (fm.cnan(), NV),
        (K::Inf, _) => return (fm.inf(ps), 0),
        (_, K::Inf) | (K::Zero, _) => return (fm.zero(ps), 0),
        (_, K::Zero) => return (fm.inf(ps), DZ),
        _ => {}
    }
    let (_, ea, ma) = unpack(fm, a);
    let (_, eb, mb) = unpack(fm, b);
    let sh = 126 - bitlen(ma as u128); // numerator MSB at bit 125: ≥ 73 quotient bits
    let num = (ma as u128) << sh;
    let q = num / mb as u128;
    let r = num % mb as u128;
    round_pack(fm, ps, ea - eb - sh, q, r != 0, rm)
}

/// floor(sqrt(n)) and whether n was not a perfect square.
fn isqrt(n: u128) -> (u128, bool) {
    let mut rem = n;
    let mut res = 0u128;
    let mut bit = 1u128 << 126;
    while bit > rem {
        bit >>= 2;
    }
    while bit != 0 {
        if rem >= res + bit {
            rem -= res + bit;
            res = (res >> 1) + bit;
        } else {
            res >>= 1;
        }
        bit >>= 2;
    }
    (res, rem != 0)
}

#[cold]
#[inline(never)]
pub fn sqrt_soft(fm: Fmt, a: u64, rm: u32) -> (u64, u32) {
    match kind(fm, a) {
        K::NaN => return nan_result(fm, fm.is_snan(a)),
        K::Zero => return (a, 0),
        _ if fm.neg(a) => return (fm.cnan(), NV),
        K::Inf => return (a, 0),
        K::Fin => {}
    }
    let (_, e, m) = unpack(fm, a);
    let mut k = 124 - bitlen(m as u128);
    if (e - k) & 1 != 0 {
        k += 1;
    }
    let (s, inexact) = isqrt((m as u128) << k);
    round_pack(fm, false, (e - k) / 2, s, inexact, rm)
}

/// (±a × b) ± c with a single rounding. RISC-V: ∞ × 0 raises NV even when c
/// is a quiet NaN.
#[cold]
#[inline(never)]
pub fn fma_soft(fm: Fmt, a: u64, b: u64, c: u64, neg_prod: bool, neg_c: bool, rm: u32) -> (u64, u32) {
    let a = if neg_prod { a ^ fm.sign_bit() } else { a };
    let c = if neg_c { c ^ fm.sign_bit() } else { c };
    let (ka, kb, kc) = (kind(fm, a), kind(fm, b), kind(fm, c));
    let inf_x_zero = (ka == K::Inf && kb == K::Zero) || (ka == K::Zero && kb == K::Inf);
    if ka == K::NaN || kb == K::NaN || kc == K::NaN {
        let nv = fm.is_snan(a) || fm.is_snan(b) || fm.is_snan(c) || inf_x_zero;
        return nan_result(fm, nv);
    }
    if inf_x_zero {
        return (fm.cnan(), NV);
    }
    let ps = fm.neg(a) != fm.neg(b);
    if ka == K::Inf || kb == K::Inf {
        if kc == K::Inf && fm.neg(c) != ps {
            return (fm.cnan(), NV);
        }
        return (fm.inf(ps), 0);
    }
    if kc == K::Inf {
        return (c, 0);
    }
    if ka == K::Zero || kb == K::Zero {
        if kc == K::Zero {
            let s = if ps == fm.neg(c) { ps } else { rm == RDN };
            return (fm.zero(s), 0);
        }
        return (c, 0);
    }
    let (_, ea, ma) = unpack(fm, a);
    let (_, eb, mb) = unpack(fm, b);
    let pm = ma as u128 * mb as u128;
    if kc == K::Zero {
        return round_pack(fm, ps, ea + eb, pm, false, rm);
    }
    let (sc, ec, mc) = unpack(fm, c);
    add_exact_round(fm, ps, ea + eb, pm, sc, ec, mc as u128, rm)
}

/// Convert between S and D.
#[cold]
#[inline(never)]
pub fn cvt_soft(from: Fmt, to: Fmt, a: u64, rm: u32) -> (u64, u32) {
    match kind(from, a) {
        K::NaN => nan_result(to, from.is_snan(a)),
        K::Inf => (to.inf(from.neg(a)), 0),
        K::Zero => (to.zero(from.neg(a)), 0),
        K::Fin => {
            let (s, e, m) = unpack(from, a);
            round_pack(to, s, e, m as u128, false, rm)
        }
    }
}

/// Integer destination of FCVT.{W,WU,L,LU}.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum IntTy {
    W,
    WU,
    L,
    LU,
}

/// Float → integer with RISC-V saturation: NaN → max, ±overflow → max/min,
/// NV for invalid; NX for an in-range inexact result. 32-bit results come
/// back sign-extended to 64 bits (as written to an x register).
#[cold]
#[inline(never)]
pub fn f_to_int(fm: Fmt, a: u64, ty: IntTy, rm: u32) -> (u64, u32) {
    let (maxv, minv): (u64, u64) = match ty {
        IntTy::W => (i32::MAX as i64 as u64, i32::MIN as i64 as u64),
        IntTy::WU => (u64::MAX, 0), // 0xFFFF_FFFF sign-extended
        IntTy::L => (i64::MAX as u64, i64::MIN as u64),
        IntTy::LU => (u64::MAX, 0),
    };
    let k = kind(fm, a);
    if k == K::NaN {
        return (maxv, NV);
    }
    let s = fm.neg(a);
    if k == K::Inf {
        return (if s { minv } else { maxv }, NV);
    }
    if k == K::Zero {
        return (0, 0);
    }
    let (_, e, m) = unpack(fm, a);
    let (mag, inexact): (u128, bool) = if e >= 0 {
        if e > 64 {
            return (if s { minv } else { maxv }, NV);
        }
        ((m as u128) << e, false)
    } else {
        let (kept, rb, st) = shr_round(m as u128, (-e) as u32);
        (kept + round_inc(rm, s, kept, rb, st) as u128, rb || st)
    };
    let (lim_pos, lim_neg): (u128, u128) = match ty {
        IntTy::W => (i32::MAX as u128, 1u128 << 31),
        IntTy::WU => (u32::MAX as u128, 0),
        IntTy::L => (i64::MAX as u128, 1u128 << 63),
        IntTy::LU => (u64::MAX as u128, 0),
    };
    let fl = if inexact { NX } else { 0 };
    if s {
        if mag > lim_neg {
            return (minv, NV);
        }
        let v = (mag as u64).wrapping_neg();
        let v = match ty {
            IntTy::W | IntTy::WU => v as u32 as i32 as i64 as u64,
            _ => v,
        };
        (v, fl)
    } else {
        if mag > lim_pos {
            return (maxv, NV);
        }
        let v = mag as u64;
        let v = match ty {
            IntTy::W | IntTy::WU => v as u32 as i32 as i64 as u64,
            _ => v,
        };
        (v, fl)
    }
}

/// Float → integer fast path for |a| < 2^52 (every mode): truncate natively,
/// then adjust by the exact fractional part (a − trunc(a) is exact here).
/// NaN/∞/huge inputs defer to the soft conversion.
#[inline(always)]
pub fn f_to_int_fast(fm: Fmt, a: u64, ty: IntTy, rm: u32) -> (u64, u32) {
    let v = if fm == D { f64::from_bits(a) } else { f32::from_bits(a as u32) as f64 };
    let ef = (v.to_bits() >> 52) & 0x7FF;
    if ef >= 1023 + 52 {
        return f_to_int(fm, a, ty, rm); // |v| ≥ 2^52, ∞, NaN
    }
    let t = v as i64; // toward zero; exact for |v| < 2^52
    let frac = v - t as f64;
    let r = if frac == 0.0 {
        t
    } else {
        let af = frac.to_bits() & !(1u64 << 63); // |frac| bits: ordered like values
        let half = 0.5f64.to_bits();
        let away = if frac < 0.0 { t - 1 } else { t + 1 };
        match rm {
            RTZ => t,
            RDN => if frac < 0.0 { t - 1 } else { t },
            RUP => if frac > 0.0 { t + 1 } else { t },
            RMM => if af >= half { away } else { t },
            _ => if af > half || (af == half && t & 1 != 0) { away } else { t }, // RNE
        }
    };
    let fl = if frac != 0.0 { NX } else { 0 };
    match ty {
        IntTy::W => {
            if r < i32::MIN as i64 { (i32::MIN as i64 as u64, NV) }
            else if r > i32::MAX as i64 { (i32::MAX as i64 as u64, NV) }
            else { (r as u64, fl) }
        }
        IntTy::WU => {
            if r < 0 { (0, NV) }
            else if r > u32::MAX as i64 { (u64::MAX, NV) }
            else { (r as u32 as i32 as i64 as u64, fl) }
        }
        IntTy::L => (r as u64, fl),
        IntTy::LU => if r < 0 { (0, NV) } else { (r as u64, fl) },
    }
}

/// Integer (from an x register) → float.
#[cold]
#[inline(never)]
pub fn int_to_f(fm: Fmt, v: u64, ty: IntTy, rm: u32) -> (u64, u32) {
    let (neg, mag): (bool, u64) = match ty {
        IntTy::W => {
            let w = v as i32;
            (w < 0, w.unsigned_abs() as u64)
        }
        IntTy::WU => (false, v as u32 as u64),
        IntTy::L => {
            let l = v as i64;
            (l < 0, l.unsigned_abs())
        }
        IntTy::LU => (false, v),
    };
    if mag == 0 {
        return (fm.zero(false), 0);
    }
    round_pack(fm, neg, 0, mag as u128, false, rm)
}

// =====================================================================
// Fast paths (RNE): native op + exactness test; edges defer to soft.
// =====================================================================

/// The odd part of a significand and its bit length.
#[inline(always)]
fn odd(m: u64) -> (u64, u32) {
    let o = m >> m.trailing_zeros();
    (o, 64 - o.leading_zeros())
}

#[inline(always)]
fn add_rne(fm: Fmt, a: u64, b: u64, nx_set: bool) -> (u64, u32) {
    // TwoSum is error-free unless an intermediate overflows: keep operands
    // out of the top binade and results finite.
    if fm.efield(a) >= fm.emax() - 1 || fm.efield(b) >= fm.emax() - 1 {
        return add_soft(fm, a, b, RNE);
    }
    if fm == D {
        let (x, y) = (f64::from_bits(a), f64::from_bits(b));
        let s = x + y;
        if !s.is_finite() {
            return add_soft(fm, a, b, RNE);
        }
        if nx_set {
            return (s.to_bits(), 0);
        }
        let bb = s - x;
        let err = (x - (s - bb)) + (y - bb);
        (s.to_bits(), if err != 0.0 { NX } else { 0 })
    } else {
        let (x, y) = (f32::from_bits(a as u32), f32::from_bits(b as u32));
        let s = x + y;
        if !s.is_finite() {
            return add_soft(fm, a, b, RNE);
        }
        if nx_set {
            return (s.to_bits() as u64, 0);
        }
        let bb = s - x;
        let err = (x - (s - bb)) + (y - bb);
        (s.to_bits() as u64, if err != 0.0 { NX } else { 0 })
    }
}

#[inline(always)]
fn mul_rne(fm: Fmt, a: u64, b: u64, nx_set: bool) -> (u64, u32) {
    let r = if fm == D {
        (f64::from_bits(a) * f64::from_bits(b)).to_bits()
    } else {
        (f32::from_bits(a as u32) * f32::from_bits(b as u32)).to_bits() as u64
    };
    let er = fm.efield(r);
    // NaN/∞/overflow, zero/underflow, and the smallest binade (tininess
    // after rounding) take the exact path; otherwise both inputs are finite
    // nonzero and the result is safely normal.
    if er == fm.emax() || er <= 1 {
        return mul_soft(fm, a, b, RNE);
    }
    if nx_set {
        return (r, 0); // fflags are sticky: NX is already raised
    }
    let (oa, la) = odd(unpack(fm, a).2);
    let (ob, lb) = odd(unpack(fm, b).2);
    let p = fm.prec();
    let exact = if la + lb <= p {
        true
    } else if la + lb > p + 1 {
        false
    } else {
        oa * ob < 1u64 << p // < 2^(p+1) ≤ 2^54: no overflow
    };
    (r, if exact { 0 } else { NX })
}

#[inline(always)]
fn div_rne(fm: Fmt, a: u64, b: u64, nx_set: bool) -> (u64, u32) {
    let r = if fm == D {
        (f64::from_bits(a) / f64::from_bits(b)).to_bits()
    } else {
        (f32::from_bits(a as u32) / f32::from_bits(b as u32)).to_bits() as u64
    };
    let er = fm.efield(r);
    if er == fm.emax() || er <= 1 {
        return div_soft(fm, a, b, RNE); // NaN, ∞, ÷0, overflow, zero, tiny
    }
    if nx_set {
        return (r, 0);
    }
    // a/b = (oa/ob)·2^k: exact iff the odd part of b divides that of a.
    let (oa, _) = odd(unpack(fm, a).2);
    let (ob, _) = odd(unpack(fm, b).2);
    (r, if oa % ob == 0 { 0 } else { NX })
}

#[inline(always)]
fn sqrt_rne(fm: Fmt, a: u64, nx_set: bool) -> (u64, u32) {
    if kind(fm, a) != K::Fin || fm.neg(a) {
        return sqrt_soft(fm, a, RNE);
    }
    let r = if fm == D {
        nsqrt_d(f64::from_bits(a)).to_bits()
    } else {
        nsqrt_s(f32::from_bits(a as u32)).to_bits() as u64
    };
    if nx_set {
        return (r, 0);
    }
    // Exact iff r² == a, i.e. the odd parts satisfy or² == oa.
    let (oa, _) = odd(unpack(fm, a).2);
    let (or, lr) = odd(unpack(fm, r).2);
    let exact = lr <= (fm.prec() + 1) / 2 + 1 && or * or == oa;
    (r, if exact { 0 } else { NX })
}

/// binary32 fma via binary64: the product is exact in f64, so only the final
/// f64→f32 rounding can double-round, and only when the f64 sum lands exactly
/// on an f32 midpoint; TwoSum's error says which neighbor is right.
#[inline(always)]
fn fma_s_rne(a: u64, b: u64, c: u64, neg_prod: bool, neg_c: bool) -> (u64, u32) {
    if kind(S, a) != K::Fin || kind(S, b) != K::Fin || kind(S, c) != K::Fin {
        return fma_soft(S, a, b, c, neg_prod, neg_c, RNE);
    }
    let x = f32::from_bits(a as u32) as f64;
    let y = f32::from_bits(b as u32) as f64;
    let z = f32::from_bits(c as u32) as f64;
    let p = if neg_prod { -(x * y) } else { x * y };
    let z = if neg_c { -z } else { z };
    let s = p + z;
    let bb = s - p;
    let err = (p - (s - bb)) + (z - bb);
    let sb = s.to_bits();
    let es = (sb >> 52) & 0x7FF;
    // Keep to results whose f32 rounding is in the normal range (es is the
    // f64 biased exponent; f32 normals span 2^-126..2^128).
    if s == 0.0 || es < 1023 - 125 || es > 1023 + 126 {
        return fma_soft(S, a, b, c, neg_prod, neg_c, RNE);
    }
    let mut r = s as f32;
    if err != 0.0 && sb & 0x1FFF_FFFF == 0x1000_0000 {
        // s is an f32 midpoint and the exact sum is off it: round toward err.
        let h = f64::from_bits((es - 24) << 52); // half an f32 ulp at s
        r = (if err > 0.0 { s + h } else { s - h }) as f32;
    }
    let inexact = err != 0.0 || r as f64 != s;
    (r.to_bits() as u64, if inexact { NX } else { 0 })
}

/// Dekker/Veltkamp TwoProduct: x·y = p + e exactly, without an fma, given no
/// overflow in the split and no underflow in e (callers keep a safe window).
#[inline(always)]
fn two_prod(x: f64, y: f64) -> (f64, f64) {
    const SPLIT: f64 = 134_217_729.0; // 2^27 + 1
    let p = x * y;
    let cx = SPLIT * x;
    let xh = cx - (cx - x);
    let xl = x - xh;
    let cy = SPLIT * y;
    let yh = cy - (cy - y);
    let yl = y - yh;
    (p, ((xh * yh - p) + xh * yl + xl * yh) + xl * yl)
}

/// Knuth TwoSum: a + b = s + e exactly (RNE, no overflow).
#[inline(always)]
fn two_sum(a: f64, b: f64) -> (f64, f64) {
    let s = a + b;
    let bb = s - a;
    (s, (a - (s - bb)) + (b - bb))
}

#[inline(always)]
fn fabs(v: f64) -> f64 {
    f64::from_bits(v.to_bits() & !(1u64 << 63))
}

/// binary64 fma from error-free transforms: x·y + z = r + re + we exactly,
/// with r = RN(s + w). r is the correctly rounded answer whenever
/// |re| + |we| is below half the gap to r's nearer neighbor; otherwise (a
/// near-tie, ~2^-50 of inputs) or near any range edge, take the soft path.
#[inline(always)]
fn fma_d_rne(a: u64, b: u64, c: u64, neg_prod: bool, neg_c: bool) -> (u64, u32) {
    let (ea, eb, ec) = (D.efield(a), D.efield(b), D.efield(c));
    // x, y within 2^±450 (split can't overflow, the product error can't
    // underflow); z any finite nonzero (TwoSum is exact, even subnormal).
    let win = |e: u64| e >= 1023 - 450 && e <= 1023 + 450;
    if !win(ea) || !win(eb) || ec == 0 || ec == 0x7FF {
        return fma_soft(D, a, b, c, neg_prod, neg_c, RNE);
    }
    let x = f64::from_bits(if neg_prod { a ^ (1u64 << 63) } else { a });
    let y = f64::from_bits(b);
    let z = f64::from_bits(if neg_c { c ^ (1u64 << 63) } else { c });
    let (p, pe) = two_prod(x, y);
    if pe == 0.0 {
        return add_rne(D, p.to_bits(), z.to_bits(), false); // exact product: one rounding
    }
    let (s, se) = two_sum(p, z);
    let (w, we) = two_sum(se, pe);
    let (r, re) = two_sum(s, w);
    let rb = r.to_bits();
    let er = D.efield(rb);
    if r == 0.0 || er < 1023 - 1000 || er > 1023 + 1000 {
        return fma_soft(D, a, b, c, neg_prod, neg_c, RNE);
    }
    // Half of ulp(r) — a power of two, so a computed sum below it is truly
    // below it; quartered when r is a power of two (the lower gap is narrower).
    let mut hgap = f64::from_bits((er - 53) << 52);
    if rb & D.fmask() == 0 {
        hgap *= 0.5;
    }
    if fabs(re) + fabs(we) < hgap {
        return (rb, if re == -we { 0 } else { NX });
    }
    fma_soft(D, a, b, c, neg_prod, neg_c, RNE)
}

#[inline(always)]
fn int_to_f_rne(fm: Fmt, v: u64, ty: IntTy) -> (u64, u32) {
    // Native conversions round to nearest-even; exactness by a saturating
    // round-trip (one wasm trunc_sat each), excluding the one value that
    // saturates: the rounded-up bound 2^63 / 2^64 itself.
    const P63: f64 = 9_223_372_036_854_775_808.0;
    const P64: f64 = 18_446_744_073_709_551_616.0;
    let (bits, exact) = match (fm == D, ty) {
        (true, IntTy::W) => ((v as i32 as f64).to_bits(), true),
        (true, IntTy::WU) => ((v as u32 as f64).to_bits(), true),
        (true, IntTy::L) => {
            let r = v as i64 as f64;
            (r.to_bits(), r != P63 && r as i64 == v as i64)
        }
        (true, IntTy::LU) => {
            let r = v as f64;
            (r.to_bits(), r != P64 && r as u64 == v)
        }
        (false, IntTy::W) => {
            let r = v as i32 as f32;
            (r.to_bits() as u64, r as i64 == v as i32 as i64)
        }
        (false, IntTy::WU) => {
            let r = v as u32 as f32;
            (r.to_bits() as u64, r as u64 == v as u32 as u64)
        }
        (false, IntTy::L) => {
            let r = v as i64 as f32;
            (r.to_bits() as u64, (r as f64) != P63 && r as i64 == v as i64)
        }
        (false, IntTy::LU) => {
            let r = v as f32;
            (r.to_bits() as u64, (r as f64) != P64 && r as u64 == v)
        }
    };
    (bits, if exact { 0 } else { NX })
}

// =====================================================================
// Dispatch helpers used by the interpreter
// =====================================================================

/// Binary arithmetic: op 0=add 1=sub 2=mul 3=div. `nx_set` = NX is already
/// raised in fflags, so the fast path may skip its exactness test (the flags
/// it returns are then only the ones not yet known; OR-ing them in is exact).
#[inline(always)]
pub fn arith(fm: Fmt, op: u32, a: u64, b: u64, rm: u32, nx_set: bool) -> (u64, u32) {
    if rm == RNE {
        match op {
            0 => add_rne(fm, a, b, nx_set),
            1 => add_rne(fm, a, b ^ fm.sign_bit(), nx_set),
            2 => mul_rne(fm, a, b, nx_set),
            _ => div_rne(fm, a, b, nx_set),
        }
    } else {
        match op {
            0 => add_soft(fm, a, b, rm),
            1 => sub_soft(fm, a, b, rm),
            2 => mul_soft(fm, a, b, rm),
            _ => div_soft(fm, a, b, rm),
        }
    }
}

#[inline(always)]
pub fn fsqrt(fm: Fmt, a: u64, rm: u32, nx_set: bool) -> (u64, u32) {
    if rm == RNE { sqrt_rne(fm, a, nx_set) } else { sqrt_soft(fm, a, rm) }
}

#[inline(always)]
pub fn fma(fm: Fmt, a: u64, b: u64, c: u64, neg_prod: bool, neg_c: bool, rm: u32) -> (u64, u32) {
    if rm == RNE {
        if fm == S { fma_s_rne(a, b, c, neg_prod, neg_c) } else { fma_d_rne(a, b, c, neg_prod, neg_c) }
    } else {
        fma_soft(fm, a, b, c, neg_prod, neg_c, rm)
    }
}

/// FEQ (quiet: NV only for signaling NaNs), FLT/FLE (signaling: NV for any NaN).
#[inline(always)]
pub fn compare(fm: Fmt, a: u64, b: u64, f3: u32) -> (bool, u32) {
    if fm.is_nan(a) || fm.is_nan(b) {
        let nv = f3 != 2 || fm.is_snan(a) || fm.is_snan(b);
        return (false, if nv { NV } else { 0 });
    }
    let r = if fm == D {
        let (x, y) = (f64::from_bits(a), f64::from_bits(b));
        match f3 { 0 => x <= y, 1 => x < y, _ => x == y }
    } else {
        let (x, y) = (f32::from_bits(a as u32), f32::from_bits(b as u32));
        match f3 { 0 => x <= y, 1 => x < y, _ => x == y }
    };
    (r, 0)
}

/// FMIN/FMAX (IEEE 754-2019 minimumNumber/maximumNumber): a NaN operand
/// yields the other; two NaNs yield the canonical NaN; -0 < +0.
#[inline(always)]
pub fn minmax(fm: Fmt, a: u64, b: u64, is_max: bool) -> (u64, u32) {
    let fl = if fm.is_snan(a) || fm.is_snan(b) { NV } else { 0 };
    let (na, nb) = (fm.is_nan(a), fm.is_nan(b));
    if na && nb {
        return (fm.cnan(), fl);
    }
    if na {
        return (b, fl);
    }
    if nb {
        return (a, fl);
    }
    let a_lt_b = if fm == D {
        let (x, y) = (f64::from_bits(a), f64::from_bits(b));
        x < y || (x == y && fm.neg(a) && !fm.neg(b))
    } else {
        let (x, y) = (f32::from_bits(a as u32), f32::from_bits(b as u32));
        x < y || (x == y && fm.neg(a) && !fm.neg(b))
    };
    (if a_lt_b != is_max { a } else { b }, fl)
}

pub fn fclass(fm: Fmt, a: u64) -> u64 {
    let s = fm.neg(a);
    let e = fm.efield(a);
    let m = a & fm.fmask();
    let bit = if e == fm.emax() {
        if m == 0 { if s { 0 } else { 7 } } else if m & fm.quiet() != 0 { 9 } else { 8 }
    } else if e == 0 {
        if m == 0 { if s { 3 } else { 4 } } else if s { 2 } else { 5 }
    } else if s {
        1
    } else {
        6
    };
    1u64 << bit
}

/// NaN-unbox a binary32 operand: an improperly boxed value reads as the
/// canonical NaN (spec §"NaN Boxing of Narrower Values").
#[inline(always)]
pub fn unbox_s(v: u64) -> u64 {
    if v >> 32 == 0xFFFF_FFFF { v & 0xFFFF_FFFF } else { S.cnan() }
}

#[inline(always)]
pub fn box_s(b: u64) -> u64 {
    0xFFFF_FFFF_0000_0000 | (b & 0xFFFF_FFFF)
}

#[inline(always)]
fn int_ty(rs2: usize) -> Option<IntTy> {
    match rs2 {
        0 => Some(IntTy::W),
        1 => Some(IntTy::WU),
        2 => Some(IntTy::L),
        3 => Some(IntTy::LU),
        _ => None,
    }
}

/// Static legality of an OP-FP (opcode 0x53) or FMA-group instruction: the
/// encoding exists in RV64FD. Reserved *static* rounding modes count as
/// illegal; a dynamic `frm` is only known at execution.
pub fn fp_insn_legal(insn: u32) -> bool {
    let opc5 = (insn >> 2) & 0x1f;
    let fmt = (insn >> 25) & 3;
    let rm = (insn >> 12) & 7;
    let rs2 = (insn >> 20) & 0x1f;
    if fmt > 1 {
        return false; // H/Q not implemented
    }
    let rm_ok = rm <= RMM || rm == DYN;
    if (0x10..=0x13).contains(&opc5) {
        return rm_ok;
    }
    if opc5 != 0x14 {
        return false;
    }
    match insn >> 27 {
        0x00..=0x03 => rm_ok,                          // add/sub/mul/div
        0x0B => rs2 == 0 && rm_ok,                     // sqrt
        0x04 => rm <= 2,                               // sgnj/sgnjn/sgnjx
        0x05 => rm <= 1,                               // min/max
        0x08 => rm_ok && rs2 == (if fmt == 0 { 1 } else { 0 }), // fcvt.s.d / fcvt.d.s
        0x14 => rm <= 2,                               // fle/flt/feq
        0x18 | 0x1A => rs2 <= 3 && rm_ok,              // fcvt int<->fp
        0x1C => rs2 == 0 && rm <= 1,                   // fmv.x.* / fclass
        0x1E => rs2 == 0 && rm == 0,                   // fmv.*.x
        _ => false,
    }
}

/// Execute an FMA-group instruction (FMADD/FMSUB/FNMSUB/FNMADD).
/// Returns false for an illegal encoding (incl. a reserved rounding mode).
#[inline(never)]
pub fn exec_fma(insn: u32, f: &mut [u64; 32], fcsr: &mut u32, neg_c: bool, neg_prod: bool) -> bool {
    let rd = ((insn >> 7) & 0x1f) as usize;
    let rs1 = ((insn >> 15) & 0x1f) as usize;
    let rs2 = ((insn >> 20) & 0x1f) as usize;
    let rs3 = ((insn >> 27) & 0x1f) as usize;
    let rm = match resolve_rm((insn >> 12) & 7, *fcsr) {
        Some(rm) => rm,
        None => return false,
    };
    match (insn >> 25) & 3 {
        0 => {
            let (r, fl) = fma(S, unbox_s(f[rs1]), unbox_s(f[rs2]), unbox_s(f[rs3]), neg_prod, neg_c, rm);
            f[rd] = box_s(r);
            *fcsr |= fl;
        }
        1 => {
            let (r, fl) = fma(D, f[rs1], f[rs2], f[rs3], neg_prod, neg_c, rm);
            f[rd] = r;
            *fcsr |= fl;
        }
        _ => return false,
    }
    true
}

/// Execute an OP-FP instruction. Returns false for an illegal encoding.
/// Out of line: keeps the FP semantics from bloating the interpreter's
/// integer hot loop; the per-format body is monomorphized (`DBL` constant).
#[inline(never)]
pub fn exec_op_fp(insn: u32, x: &mut [u64; 32], f: &mut [u64; 32], fcsr: &mut u32) -> bool {
    match (insn >> 25) & 3 {
        0 => op_fp_fmt::<false>(insn, x, f, fcsr),
        1 => op_fp_fmt::<true>(insn, x, f, fcsr),
        _ => false, // H/Q
    }
}

#[inline(always)]
fn op_fp_fmt<const DBL: bool>(insn: u32, x: &mut [u64; 32], f: &mut [u64; 32], fcsr: &mut u32) -> bool {
    let rd = ((insn >> 7) & 0x1f) as usize;
    let f3 = (insn >> 12) & 7;
    let rs1 = ((insn >> 15) & 0x1f) as usize;
    let rs2 = ((insn >> 20) & 0x1f) as usize;
    let dbl = DBL;
    let fm = if dbl { D } else { S };
    let (a, b) = if dbl { (f[rs1], f[rs2]) } else { (unbox_s(f[rs1]), unbox_s(f[rs2])) };
    let wr = |v: u64| if dbl { v } else { box_s(v) };
    macro_rules! rm {
        () => {
            match resolve_rm(f3, *fcsr) {
                Some(rm) => rm,
                None => return false,
            }
        };
    }
    match insn >> 27 {
        op @ 0x00..=0x03 => {
            let rm = rm!();
            let (r, fl) = arith(fm, op, a, b, rm, *fcsr & NX != 0);
            f[rd] = wr(r);
            *fcsr |= fl;
        }
        0x0B => {
            if rs2 != 0 {
                return false;
            }
            let rm = rm!();
            let (r, fl) = fsqrt(fm, a, rm, *fcsr & NX != 0);
            f[rd] = wr(r);
            *fcsr |= fl;
        }
        0x04 => {
            let sb = fm.sign_bit();
            let s = match f3 {
                0 => b & sb,
                1 => !b & sb,
                2 => (a ^ b) & sb,
                _ => return false,
            };
            f[rd] = wr((a & !sb) | s);
        }
        0x05 => {
            if f3 > 1 {
                return false;
            }
            let (r, fl) = minmax(fm, a, b, f3 == 1);
            f[rd] = wr(r);
            *fcsr |= fl;
        }
        0x08 => {
            // FCVT.S.D (fmt=S, rs2=1) / FCVT.D.S (fmt=D, rs2=0)
            if rs2 != (if dbl { 0 } else { 1 }) {
                return false;
            }
            let rm = rm!();
            if dbl {
                // FCVT.D.S is exact; only NaNs need care (canonical, NV on sNaN).
                let src = unbox_s(f[rs1]);
                let (r, fl) = if kind(S, src) == K::NaN {
                    cvt_soft(S, D, src, rm)
                } else {
                    ((f32::from_bits(src as u32) as f64).to_bits(), 0)
                };
                f[rd] = r;
                *fcsr |= fl;
            } else {
                let src = f[rs1];
                let (r, fl) = if rm == RNE && kind(D, src) == K::Fin {
                    let r = (f64::from_bits(src) as f32).to_bits() as u64;
                    let er = S.efield(r);
                    if er == S.emax() || er <= 1 {
                        cvt_soft(D, S, src, rm)
                    } else {
                        let back = f32::from_bits(r as u32) as f64;
                        (r, if back.to_bits() == src { 0 } else { NX })
                    }
                } else {
                    cvt_soft(D, S, src, rm)
                };
                f[rd] = box_s(r);
                *fcsr |= fl;
            }
        }
        0x14 => {
            if f3 > 2 {
                return false;
            }
            let (r, fl) = compare(fm, a, b, f3);
            if rd != 0 {
                x[rd] = r as u64;
            }
            *fcsr |= fl;
        }
        0x18 => {
            let ty = match int_ty(rs2) {
                Some(t) => t,
                None => return false,
            };
            let rm = rm!();
            let (r, fl) = f_to_int_fast(fm, a, ty, rm);
            if rd != 0 {
                x[rd] = r;
            }
            *fcsr |= fl;
        }
        0x1A => {
            let ty = match int_ty(rs2) {
                Some(t) => t,
                None => return false,
            };
            let rm = rm!();
            let (r, fl) = if rm == RNE { int_to_f_rne(fm, x[rs1], ty) } else { int_to_f(fm, x[rs1], ty, rm) };
            f[rd] = wr(r);
            *fcsr |= fl;
        }
        0x1C => {
            if rs2 != 0 {
                return false;
            }
            let v = match f3 {
                // FMV.X.W / FMV.X.D: raw bit transfer (no unboxing).
                0 => if dbl { f[rs1] } else { f[rs1] as u32 as i32 as i64 as u64 },
                1 => fclass(fm, a),
                _ => return false,
            };
            if rd != 0 {
                x[rd] = v;
            }
        }
        0x1E => {
            if rs2 != 0 || f3 != 0 {
                return false;
            }
            f[rd] = if dbl { x[rs1] } else { box_s(x[rs1]) };
        }
        _ => return false,
    }
    true
}

// =====================================================================
// Tests — independent oracles (host std math, exact f64 arithmetic for
// binary32, and fast-vs-soft agreement).
// =====================================================================

#[cfg(test)]
mod tests {
    use super::*;

    struct Rng(u64);
    impl Rng {
        fn next(&mut self) -> u64 {
            // xorshift64*
            self.0 ^= self.0 >> 12;
            self.0 ^= self.0 << 25;
            self.0 ^= self.0 >> 27;
            self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
        }
        /// Random bits biased toward interesting values: specials, subnormals,
        /// near-overflow, short significands (exact results), ±1-ish exponents.
        fn val(&mut self, fm: Fmt) -> u64 {
            let r = self.next();
            let s = fm.sgn(r & 1 == 1);
            let m = self.next() & fm.fmask();
            let e = match (r >> 1) % 16 {
                0 => 0,                                     // zero/subnormal
                1 => fm.emax(),                             // inf/nan
                2 => fm.emax() - 1,                         // top binade
                3 => 1,                                     // smallest binade
                4 => (r >> 8) % 4,                          // tiny
                5..=9 => fm.bias() as u64 + (r >> 8) % 8 - 4, // near 1.0
                _ => (r >> 8) % fm.emax(),                  // anywhere finite
            };
            let m = match (r >> 5) % 6 {
                0 => m & !(fm.fmask() >> 3),  // few significant bits
                1 => m & !((1 << (fm.mbits / 2)) - 1),
                _ => m,
            };
            s | (e << fm.mbits) | m
        }
    }

    fn same(fm: Fmt, x: u64, y: u64) -> bool {
        x == y || (fm.is_nan(x) && fm.is_nan(y))
    }

    const MODES: [u32; 5] = [RNE, RTZ, RDN, RUP, RMM];
    const N: usize = 400_000;

    // ---------- soft RNE == host IEEE (validates the soft core) ----------

    #[test]
    fn soft_rne_matches_host_f64() {
        let mut g = Rng(0x9E37_79B9_7F4A_7C15);
        for _ in 0..N {
            let (a, b) = (g.val(D), g.val(D));
            let (x, y) = (f64::from_bits(a), f64::from_bits(b));
            assert!(same(D, add_soft(D, a, b, RNE).0, (x + y).to_bits()), "add {x:e} {y:e}");
            assert!(same(D, sub_soft(D, a, b, RNE).0, (x - y).to_bits()), "sub {x:e} {y:e}");
            assert!(same(D, mul_soft(D, a, b, RNE).0, (x * y).to_bits()), "mul {x:e} {y:e}");
            assert!(same(D, div_soft(D, a, b, RNE).0, (x / y).to_bits()), "div {x:e} {y:e}");
            assert!(same(D, sqrt_soft(D, a, RNE).0, x.sqrt().to_bits()), "sqrt {x:e}");
            let c = g.val(D);
            let z = f64::from_bits(c);
            assert!(same(D, fma_soft(D, a, b, c, false, false, RNE).0, x.mul_add(y, z).to_bits()), "fma {x:e} {y:e} {z:e}");
        }
    }

    #[test]
    fn soft_rne_matches_host_f32() {
        let mut g = Rng(0xD1B5_4A32_D192_ED03);
        for _ in 0..N {
            let (a, b, c) = (g.val(S), g.val(S), g.val(S));
            let (x, y, z) = (f32::from_bits(a as u32), f32::from_bits(b as u32), f32::from_bits(c as u32));
            let h = |v: f32| v.to_bits() as u64;
            assert!(same(S, add_soft(S, a, b, RNE).0, h(x + y)));
            assert!(same(S, mul_soft(S, a, b, RNE).0, h(x * y)));
            assert!(same(S, div_soft(S, a, b, RNE).0, h(x / y)));
            assert!(same(S, sqrt_soft(S, a, RNE).0, h(x.sqrt())));
            assert!(same(S, fma_soft(S, a, b, c, false, false, RNE).0, h(x.mul_add(y, z))), "fmaf {x:e} {y:e} {z:e}");
            let d = g.val(D);
            assert!(same(S, cvt_soft(D, S, d, RNE).0, h(f64::from_bits(d) as f32)), "cvt.s.d {d:#x}");
        }
    }

    // ---------- fast == soft, bits and flags ----------

    #[test]
    fn fast_paths_match_soft_exactly() {
        let mut g = Rng(0x1234_5678_9ABC_DEF1);
        for fm in [S, D] {
            for _ in 0..N {
                let (a, b, c) = (g.val(fm), g.val(fm), g.val(fm));
                for op in 0..4 {
                    let soft = match op { 0 => add_soft(fm, a, b, RNE), 1 => sub_soft(fm, a, b, RNE), 2 => mul_soft(fm, a, b, RNE), _ => div_soft(fm, a, b, RNE) };
                    let fast = arith(fm, op, a, b, RNE, false);
                    assert_eq!(fast.1, soft.1, "{fm:?} op{op} flags a={a:#x} b={b:#x}");
                    assert!(same(fm, fast.0, soft.0), "{fm:?} op{op} a={a:#x} b={b:#x}");
                    // With NX already raised, the accumulated flags are identical.
                    let lazy = arith(fm, op, a, b, RNE, true);
                    assert_eq!(lazy.1 | NX, soft.1 | NX, "{fm:?} op{op} lazy flags a={a:#x} b={b:#x}");
                    assert!(same(fm, lazy.0, soft.0));
                }
                let (fs, ss) = (fsqrt(fm, a, RNE, false), sqrt_soft(fm, a, RNE));
                let lz = fsqrt(fm, a, RNE, true);
                assert_eq!((lz.0, lz.1 | NX), (fs.0, fs.1 | NX), "{fm:?} lazy sqrt {a:#x}");
                assert_eq!(fs.1, ss.1, "{fm:?} sqrt flags {a:#x}");
                assert!(same(fm, fs.0, ss.0));
                for (np, nc) in [(false, false), (true, false), (false, true), (true, true)] {
                    let (ff, sf) = (fma(fm, a, b, c, np, nc, RNE), fma_soft(fm, a, b, c, np, nc, RNE));
                    assert_eq!(ff.1, sf.1, "{fm:?} fma flags {a:#x} {b:#x} {c:#x}");
                    assert!(same(fm, ff.0, sf.0), "{fm:?} fma {a:#x} {b:#x} {c:#x}");
                }
            }
        }
    }

    // ---------- binary32 directed rounding vs an exact-f64 oracle ----------

    /// Round an exactly known f64 value to f32 under rm (normal range only).
    fn round_to_f32(v: f64, rm: u32) -> (u32, bool) {
        let r = v as f32; // RNE
        if r as f64 == v {
            return (r.to_bits(), false);
        }
        let (lo, hi) = if (r as f64) < v { (r, f32::from_bits(next_up32(r.to_bits()))) } else { (f32::from_bits(next_down32(r.to_bits())), r) };
        let pick = match rm {
            RNE => r,
            RTZ => if v > 0.0 { lo } else { hi },
            RDN => lo,
            RUP => hi,
            _ => {
                let (dl, dh) = (v - lo as f64, hi as f64 - v);
                if dl < dh { lo } else if dh < dl { hi } else if v > 0.0 { hi } else { lo }
            }
        };
        (pick.to_bits(), true)
    }
    fn next_up32(b: u32) -> u32 { if b >> 31 == 0 { b + 1 } else if b == 0x8000_0000 { 1 } else { b - 1 } }
    fn next_down32(b: u32) -> u32 { if b >> 31 == 1 { b + 1 } else if b == 0 { 0x8000_0001 } else { b - 1 } }

    fn normal_f32(g: &mut Rng, emin: u64, emax: u64) -> u64 {
        let e = emin + g.next() % (emax - emin);
        let m = g.next() & S.fmask();
        let m = if g.next() % 3 == 0 { m & !0xFFF } else { m };
        S.sgn(g.next() & 1 == 1) | (e << 23) | m
    }

    #[test]
    fn f32_directed_rounding_vs_exact_oracle() {
        let mut g = Rng(42);
        for _ in 0..N {
            // Exponents near each other so a+b, a*b and a*b+c are exact in f64
            // and the results stay in the normal range.
            let base = 100 + g.next() % 50;
            let (a, b, c) = (normal_f32(&mut g, base, base + 8), normal_f32(&mut g, 120, 134), normal_f32(&mut g, base, base + 8));
            let (x, y, z) = (f32::from_bits(a as u32) as f64, f32::from_bits(b as u32) as f64, f32::from_bits(c as u32) as f64);
            for rm in MODES {
                let (want, inexact) = round_to_f32(x + z, rm);
                let (got, fl) = add_soft(S, a, c, rm);
                assert_eq!(got as u32, want, "add rm{rm} {x:e}+{z:e}");
                assert_eq!(fl, if inexact { NX } else { 0 });
                let (want, inexact) = round_to_f32(x * y, rm);
                let (got, fl) = mul_soft(S, a, b, rm);
                assert_eq!(got as u32, want, "mul rm{rm}");
                assert_eq!(fl, if inexact { NX } else { 0 });
                // x*y is exact in f64 (48 bits); keep cases where + z is too.
                let p = x * y;
                let e = p + z;
                let bb = e - p;
                if e != 0.0 && (p - (e - bb)) + (z - bb) == 0.0 {
                    let (want, inexact) = round_to_f32(e, rm);
                    let (got, fl) = fma_soft(S, a, b, c, false, false, rm);
                    assert_eq!(got as u32, want, "fma rm{rm} {x:e}*{y:e}+{z:e}");
                    assert_eq!(fl & NX, if inexact { NX } else { 0 });
                }
                // f64 → f32 with every mode
                let d = (x * 1.000_000_123_456_789).to_bits();
                let (want, inexact) = round_to_f32(f64::from_bits(d), rm);
                let (got, fl) = cvt_soft(D, S, d, rm);
                assert_eq!(got as u32, want, "cvt.s.d rm{rm}");
                assert_eq!(fl, if inexact { NX } else { 0 });
            }
        }
    }

    // ---------- binary64 directed rounding bracketed by host fma ----------

    fn next_up(b: u64) -> u64 { if b >> 63 == 0 { b + 1 } else if b == 1 << 63 { 1 } else { b - 1 } }
    fn next_down(b: u64) -> u64 { if b >> 63 == 1 { b + 1 } else if b == 0 { (1 << 63) | 1 } else { b - 1 } }

    /// Given the RNE result r and the sign of (exact - r), the directed results.
    fn directed(r: f64, err_sign: f64, rm: u32) -> u64 {
        let rb = r.to_bits();
        if err_sign == 0.0 {
            return rb;
        }
        let (lo, hi) = if err_sign > 0.0 { (rb, next_up(rb)) } else { (next_down(rb), rb) };
        match rm {
            RDN => lo,
            RUP => hi,
            RTZ => if r > 0.0 || (r == 0.0 && err_sign > 0.0) { lo } else { hi },
            _ => rb,
        }
    }

    #[test]
    fn f64_directed_rounding_vs_host_fma_residuals() {
        let mut g = Rng(7);
        let normal = |g: &mut Rng| -> u64 {
            let e = 600 + g.next() % 800;
            let m = g.next() & D.fmask();
            let m = if g.next() % 3 == 0 { m & !0xFFFF_FFFF } else { m };
            D.sgn(g.next() & 1 == 1) | (e << 52) | m
        };
        for _ in 0..N {
            let (a, b) = (normal(&mut g), normal(&mut g));
            let (x, y) = (f64::from_bits(a), f64::from_bits(b));
            let p = x * y;
            let pe = x.mul_add(y, -p);
            let q = x / y;
            let qe = (-q).mul_add(y, x) * y.signum();
            let s = x.abs().sqrt();
            let se = (-s).mul_add(s, x.abs());
            let t = x + y;
            let bb = t - x;
            let te = (x - (t - bb)) + (y - bb);
            for rm in [RTZ, RDN, RUP] {
                assert_eq!(mul_soft(D, a, b, rm).0, directed(p, pe, rm), "mul rm{rm} {x:e}*{y:e}");
                assert_eq!(div_soft(D, a, b, rm).0, directed(q, qe, rm), "div rm{rm} {x:e}/{y:e}");
                assert_eq!(sqrt_soft(D, a & !D.sign_bit(), rm).0, directed(s, se, rm), "sqrt rm{rm}");
                assert_eq!(add_soft(D, a, b, rm).0, directed(t, te, rm), "add rm{rm} {x:e}+{y:e}");
            }
        }
    }

    // ---------- conversions vs host rounding functions ----------

    #[test]
    fn f_to_int_all_modes() {
        let mut g = Rng(99);
        let round = |v: f64, rm: u32| match rm {
            RNE => v.round_ties_even(),
            RTZ => v.trunc(),
            RDN => v.floor(),
            RUP => v.ceil(),
            _ => v.round(),
        };
        let specials = [0.5, 1.5, 2.5, -0.5, -1.5, -2.5, -0.4, 0.4, 2147483647.5, -2147483648.5, 4294967295.5, -1.0, 9.3e18, 1.8e19, -9.3e18];
        for i in 0..N {
            let v = if i < specials.len() { specials[i] } else {
                let e = 1023 - 3 + g.next() % 70;
                f64::from_bits(D.sgn(g.next() & 1 == 1) | (e << 52) | (g.next() & D.fmask()))
            };
            for rm in MODES {
                let r = round(v, rm);
                // [lo, hi) — powers of two, exact in f64; -0.0 >= 0.0 holds.
                for (ty, lo, hi) in [(IntTy::W, -2147483648.0, 2147483648.0), (IntTy::WU, 0.0, 4294967296.0), (IntTy::L, -9223372036854775808.0, 9223372036854775808.0), (IntTy::LU, 0.0, 18446744073709551616.0)] {
                    let (got, fl) = f_to_int(D, v.to_bits(), ty, rm);
                    if !(r >= lo && r < hi) {
                        assert_eq!(fl, NV, "{v} {ty:?} rm{rm} must be invalid");
                    } else {
                        let want: u64 = match ty {
                            IntTy::W => r as i32 as i64 as u64,
                            IntTy::WU => r as u32 as i32 as i64 as u64,
                            IntTy::L => r as i64 as u64,
                            IntTy::LU => r as u64,
                        };
                        assert_eq!(got, want, "{v} {ty:?} rm{rm}");
                        assert_eq!(fl, if r != v { NX } else { 0 }, "{v} {ty:?} rm{rm} flags");
                    }
                }
            }
        }
        // Saturation and NaN per the spec table.
        assert_eq!(f_to_int(D, f64::NAN.to_bits(), IntTy::W, RNE), (i32::MAX as u64, NV));
        assert_eq!(f_to_int(D, f64::NEG_INFINITY.to_bits(), IntTy::L, RNE), (i64::MIN as u64, NV));
        assert_eq!(f_to_int(D, f64::INFINITY.to_bits(), IntTy::WU, RNE), (u64::MAX, NV));
        assert_eq!(f_to_int(D, (-3.0f64).to_bits(), IntTy::LU, RNE), (0, NV));
        assert_eq!(f_to_int(D, (-0.25f64).to_bits(), IntTy::LU, RNE), (0, NX));
        assert_eq!(f_to_int(S, (-1.5f32).to_bits() as u64, IntTy::L, RDN), ((-2i64) as u64, NX));
    }

    #[test]
    fn f_to_int_fast_matches_soft() {
        let mut g = Rng(31337);
        for fm in [S, D] {
            for _ in 0..N {
                let mut a = g.val(fm);
                if g.next() % 2 == 0 {
                    // Bias toward |v| in [2^-2, 2^40]: halves, near-integers.
                    let e = fm.bias() as u64 - 2 + g.next() % 42;
                    let m = g.next() & fm.fmask();
                    let m = match g.next() % 3 { 0 => m & !(fm.fmask() >> 4), 1 => m | 1, _ => m };
                    a = fm.sgn(g.next() & 1 == 1) | (e << fm.mbits) | m;
                }
                for rm in MODES {
                    for ty in [IntTy::W, IntTy::WU, IntTy::L, IntTy::LU] {
                        assert_eq!(f_to_int_fast(fm, a, ty, rm), f_to_int(fm, a, ty, rm), "{fm:?} {a:#x} {ty:?} rm{rm}");
                    }
                }
            }
        }
    }

    #[test]
    fn int_to_f_all_modes() {
        let mut g = Rng(1234);
        for _ in 0..N {
            let v = g.next() >> (g.next() % 64);
            let v = if g.next() & 1 == 1 { v.wrapping_neg() } else { v };
            for rm in MODES {
                for ty in [IntTy::W, IntTy::WU, IntTy::L, IntTy::LU] {
                    let exact: i128 = match ty { IntTy::W => v as i32 as i128, IntTy::WU => v as u32 as i128, IntTy::L => v as i64 as i128, IntTy::LU => v as i128 };
                    for fm in [S, D] {
                        let (got, fl) = int_to_f(fm, v, ty, rm);
                        let gv = if fm == D { f64::from_bits(got) } else { f32::from_bits(got as u32) as f64 };
                        let gi = gv as i128;
                        // Bracket: the result is the right neighbor of `exact`.
                        let up = if fm == D { f64::from_bits(next_up(got)) } else { f32::from_bits(next_up32(got as u32)) as f64 };
                        let dn = if fm == D { f64::from_bits(next_down(got)) } else { f32::from_bits(next_down32(got as u32)) as f64 };
                        match rm {
                            RDN => assert!(gi <= exact && (up as i128) > exact || gi == exact),
                            RUP => assert!(gi >= exact && (dn as i128) < exact || gi == exact),
                            RTZ => assert!(gi.abs() <= exact.abs()),
                            _ => {}
                        }
                        assert_eq!(fl, if gi != exact { NX } else { 0 }, "{v:#x} {ty:?} rm{rm} {fm:?}");
                        if rm == RNE {
                            assert_eq!((got, fl), int_to_f_rne(fm, v, ty), "rne fast {v:#x} {ty:?} {fm:?}");
                        }
                    }
                }
            }
        }
    }

    // ---------- instruction-level semantics ----------

    fn enc_op_fp(funct5: u32, fmt: u32, rs2: u32, rs1: u32, rm: u32, rd: u32) -> u32 {
        (funct5 << 27) | (fmt << 25) | (rs2 << 20) | (rs1 << 15) | (rm << 12) | (rd << 7) | 0x53
    }

    #[test]
    fn fcvt_l_d_honors_static_and_dynamic_rm() {
        // node's Math.floor(-1.5) is fcvt.l.d rd, fs, rdn on riscv64.
        let mut x = [0u64; 32];
        let mut f = [0u64; 32];
        let mut fcsr = 0u32;
        f[1] = (-1.5f64).to_bits();
        for (rm, want) in [(RNE, -2i64), (RTZ, -1), (RDN, -2), (RUP, -1), (RMM, -2)] {
            fcsr = 0;
            assert!(exec_op_fp(enc_op_fp(0x18, 1, 2, 1, rm, 5), &mut x, &mut f, &mut fcsr));
            assert_eq!(x[5] as i64, want, "rm{rm}");
            assert_eq!(fcsr, NX);
        }
        // DYN uses frm (fcsr[7:5]); a reserved frm is illegal.
        fcsr = RUP << 5;
        assert!(exec_op_fp(enc_op_fp(0x18, 1, 2, 1, DYN, 5), &mut x, &mut f, &mut fcsr));
        assert_eq!(x[5] as i64, -1);
        fcsr = 5 << 5;
        assert!(!exec_op_fp(enc_op_fp(0x18, 1, 2, 1, DYN, 5), &mut x, &mut f, &mut fcsr));
        assert!(!exec_op_fp(enc_op_fp(0x18, 1, 2, 1, 5, 5), &mut x, &mut f, &mut fcsr));
        assert!(!fp_insn_legal(enc_op_fp(0x18, 1, 2, 1, 6, 5)));
        assert!(fp_insn_legal(enc_op_fp(0x18, 1, 2, 1, DYN, 5)));
    }

    #[test]
    fn fadd_with_rdn_and_flags_accumulate() {
        let mut x = [0u64; 32];
        let mut f = [0u64; 32];
        let mut fcsr = 0u32;
        f[1] = 1.0f64.to_bits();
        f[2] = 1e-30f64.to_bits();
        assert!(exec_op_fp(enc_op_fp(0x00, 1, 2, 1, RUP, 3), &mut x, &mut f, &mut fcsr));
        assert_eq!(f[3], next_up(1.0f64.to_bits()));
        assert!(exec_op_fp(enc_op_fp(0x00, 1, 2, 1, RDN, 3), &mut x, &mut f, &mut fcsr));
        assert_eq!(f[3], 1.0f64.to_bits());
        assert_eq!(fcsr, NX);
        f[2] = 0.0f64.to_bits();
        assert!(exec_op_fp(enc_op_fp(0x03, 1, 2, 1, RNE, 3), &mut x, &mut f, &mut fcsr)); // 1/0
        assert_eq!(f[3], f64::INFINITY.to_bits());
        assert_eq!(fcsr, NX | DZ);
    }

    #[test]
    fn fma_is_fused() {
        // a*b+c where the unfused product rounds away the answer.
        let a = 1.0f64 + f64::EPSILON;
        let c = -(1.0f64 + 2.0 * f64::EPSILON);
        let (r, fl) = fma(D, a.to_bits(), a.to_bits(), c.to_bits(), false, false, RNE);
        assert_eq!(f64::from_bits(r), f64::EPSILON * f64::EPSILON);
        assert_eq!(fl, 0);
        // inf * 0 + qNaN raises NV
        assert_eq!(fma_soft(D, f64::INFINITY.to_bits(), 0, D.cnan(), false, false, RNE), (D.cnan(), NV));
    }

    #[test]
    fn fma_d_fast_path_under_cancellation_and_near_ties() {
        let mut g = Rng(0xF00D);
        let mut fast_taken = 0u32;
        for i in 0..N {
            let e = 1023 - 40 + g.next() % 80;
            let x = f64::from_bits(D.sgn(g.next() & 1 == 1) | (e << 52) | (g.next() & D.fmask()));
            let y = f64::from_bits((1023 - 20 + g.next() % 40) << 52 | (g.next() & D.fmask()));
            let p = x * y;
            let z = match i % 4 {
                0 => -p,                                            // massive cancellation
                1 => -f64::from_bits(p.to_bits() ^ (g.next() & 0xFF)), // partial cancellation
                2 => f64::from_bits((p * f64::EPSILON).to_bits() ^ (g.next() & 0xF)), // nudges near a tie
                _ => f64::from_bits(g.next() >> 2),
            };
            if !z.is_finite() || z == 0.0 { continue; }
            let want = x.mul_add(y, z);
            for (np, nc) in [(false, false), (true, true)] {
                let (xx, zz) = (if np { -x } else { x }, if nc { -z } else { z });
                let w = if np || nc { xx.mul_add(y, zz) } else { want };
                let (got, fl) = fma(D, x.to_bits(), y.to_bits(), z.to_bits(), np, nc, RNE);
                let soft = fma_soft(D, x.to_bits(), y.to_bits(), z.to_bits(), np, nc, RNE);
                assert!(same(D, got, w.to_bits()), "fma {x:e} {y:e} {z:e}");
                assert_eq!((got, fl), soft, "fast vs soft {x:e} {y:e} {z:e}");
            }
            let (ea, eb) = (D.efield(x.to_bits()), D.efield(y.to_bits()));
            if ea >= 573 && ea <= 1473 && eb >= 573 && eb <= 1473 { fast_taken += 1; }
        }
        assert!(fast_taken > (N as u32) / 2, "fast window should cover most inputs");
    }

    #[test]
    fn nan_boxing_and_canonical_nans() {
        let mut x = [0u64; 32];
        let mut f = [0u64; 32];
        let mut fcsr = 0u32;
        f[1] = 1.0f32.to_bits() as u64; // NOT boxed → canonical NaN
        f[2] = box_s(2.0f32.to_bits() as u64);
        assert!(exec_op_fp(enc_op_fp(0x00, 0, 2, 1, RNE, 3), &mut x, &mut f, &mut fcsr));
        assert_eq!(f[3], box_s(S.cnan()));
        // fclass of an unboxed value reports a quiet NaN
        assert!(exec_op_fp(enc_op_fp(0x1C, 0, 0, 1, 1, 4), &mut x, &mut f, &mut fcsr));
        assert_eq!(x[4], 1 << 9);
        // fmv.x.w moves the raw low 32 bits, sign-extended
        f[1] = 0xFFFF_FFFF_8000_0001;
        assert!(exec_op_fp(enc_op_fp(0x1C, 0, 0, 1, 0, 4), &mut x, &mut f, &mut fcsr));
        assert_eq!(x[4], 0xFFFF_FFFF_8000_0001);
        // arithmetic NaN results are canonical
        f[1] = f64::INFINITY.to_bits();
        f[2] = f64::NEG_INFINITY.to_bits();
        fcsr = 0;
        assert!(exec_op_fp(enc_op_fp(0x00, 1, 2, 1, RNE, 3), &mut x, &mut f, &mut fcsr));
        assert_eq!((f[3], fcsr), (D.cnan(), NV));
    }

    #[test]
    fn min_max_and_compare_flags() {
        let snan = 0x7FF0_0000_0000_0001u64;
        assert_eq!(minmax(D, snan, 1.0f64.to_bits(), false), (1.0f64.to_bits(), NV));
        assert_eq!(minmax(D, D.cnan(), D.cnan() | 5, true), (D.cnan(), 0));
        assert_eq!(minmax(D, (-0.0f64).to_bits(), 0, false).0, (-0.0f64).to_bits());
        assert_eq!(minmax(D, (-0.0f64).to_bits(), 0, true).0, 0);
        assert_eq!(compare(D, D.cnan(), 0, 2), (false, 0)); // feq quiet
        assert_eq!(compare(D, D.cnan(), 0, 1), (false, NV)); // flt signaling
        assert_eq!(compare(D, snan, 0, 2), (false, NV));
        assert_eq!(compare(D, (-0.0f64).to_bits(), 0, 2), (true, 0));
    }

    #[test]
    fn exact_zero_sign_follows_rounding_mode() {
        // x - x is +0 except under RDN, where it is -0 (IEEE 754 §6.3).
        let one = 1.5f64.to_bits();
        for fm in [S, D] {
            let o = if fm == S { 1.5f32.to_bits() as u64 } else { one };
            for rm in MODES {
                let want = fm.zero(rm == RDN);
                assert_eq!(sub_soft(fm, o, o, rm), (want, 0), "{fm:?} rm{rm}");
                assert_eq!(arith(fm, 1, o, o, rm, false), (want, 0), "{fm:?} rm{rm} dispatch");
                // +0 + -0 likewise; -0 + -0 is always -0.
                assert_eq!(add_soft(fm, 0, fm.sign_bit(), rm), (want, 0));
                assert_eq!(add_soft(fm, fm.sign_bit(), fm.sign_bit(), rm), (fm.sign_bit(), 0));
                // fma cancellation: 1.5*1 - 1.5
                let unit = if fm == S { 1.0f32.to_bits() as u64 } else { 1.0f64.to_bits() };
                assert_eq!(fma_soft(fm, o, unit, o, false, true, rm), (want, 0), "{fm:?} fma rm{rm}");
                assert_eq!(fma(fm, o, unit, o, false, true, rm), (want, 0), "{fm:?} fma dispatch rm{rm}");
            }
        }
    }

    #[test]
    fn underflow_is_detected_after_rounding() {
        // Smallest normal f64 = 2^-1022. (2^-1022)(1 - 2^-54) rounds up to
        // 2^-1022 at subnormal precision, but at 53-bit precision with an
        // unbounded exponent it is still below 2^-1022 → tiny → UF.
        let min_n = f64::MIN_POSITIVE;
        let a = (1.0f64 - f64::EPSILON / 2.0).to_bits(); // 1 - 2^-53
        let (r, fl) = mul_soft(D, a, min_n.to_bits(), RNE);
        assert_eq!(r, min_n.to_bits());
        assert_eq!(fl, NX | UF);
        // Exact subnormal result: no flags.
        let (_, fl) = mul_soft(D, 0.5f64.to_bits(), min_n.to_bits(), RNE);
        assert_eq!(fl, 0);
        // Overflow per rounding mode.
        assert_eq!(mul_soft(D, f64::MAX.to_bits(), 2.0f64.to_bits(), RTZ), (f64::MAX.to_bits(), OF | NX));
        assert_eq!(mul_soft(D, f64::MAX.to_bits(), 2.0f64.to_bits(), RNE), (f64::INFINITY.to_bits(), OF | NX));
        assert_eq!(mul_soft(D, f64::MAX.to_bits(), (-2.0f64).to_bits(), RUP), ((-f64::MAX).to_bits(), OF | NX));
    }
}
