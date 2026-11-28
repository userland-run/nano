# SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
# IEEE 754 semantics the RISC-V F/D extensions require (v1.0 blocker WS-1.1-3):
# static + dynamic rounding modes, fused multiply-add, accumulated fflags,
# canonical NaNs, NaN boxing, fmin/fmax NaN rules. Each CHECK failing exits
# with the check number as the status, so a failure names itself.

    .section .text
    .global _start

# CHECK n, reg, imm: exit(n) unless reg == imm
.macro CHECK n, reg, val
    li      t6, \val
    li      a0, \n
    bne     \reg, t6, fail
.endm

_start:
    # --- 1-5: fcvt.l.d honors the static rounding mode (-1.5) ---
    la      t0, d_m1_5
    fld     fa0, 0(t0)
    fcvt.l.d t1, fa0, rne
    CHECK   1, t1, -2
    fcvt.l.d t1, fa0, rtz
    CHECK   2, t1, -1
    fcvt.l.d t1, fa0, rdn          # node's Math.floor(-1.5)
    CHECK   3, t1, -2
    fcvt.l.d t1, fa0, rup
    CHECK   4, t1, -1
    fcvt.l.d t1, fa0, rmm
    CHECK   5, t1, -2

    # --- 6-7: dynamic rounding via frm (fsrm) ---
    li      t0, 3                  # RUP
    fsrm    t0
    fcvt.l.d t1, fa0               # dyn
    CHECK   6, t1, -1
    frrm    t1
    CHECK   7, t1, 3
    fsrm    zero                   # back to RNE

    # --- 8-9: inexact sets NX; fflags accumulate; fsflags clears ---
    fsflags zero
    fcvt.l.d t1, fa0, rne
    frflags t1
    CHECK   8, t1, 0x01            # NX
    la      t0, d_1
    fld     fa1, 0(t0)
    fcvt.d.l fa2, zero
    fdiv.d  fa3, fa1, fa2          # 1/0
    frflags t1
    CHECK   9, t1, 0x09            # DZ | NX (accumulated)

    # --- 10: invalid sets NV, result is the canonical NaN ---
    fsflags zero
    la      t0, d_inf
    fld     fa1, 0(t0)
    fsub.d  fa3, fa1, fa1          # inf - inf
    fmv.x.d t1, fa3
    CHECK   10, t1, 0x7ff8000000000000
    frflags t1
    CHECK   11, t1, 0x10

    # --- 12: fmadd is fused: (1+e)^2 - (1+2e) == e^2 exactly, no NX ---
    fsflags zero
    la      t0, d_1pe
    fld     fa1, 0(t0)
    la      t0, d_m1p2e
    fld     fa2, 0(t0)
    fmadd.d fa3, fa1, fa1, fa2
    fmv.x.d t1, fa3
    CHECK   12, t1, 0x3970000000000000  # 2^-104
    frflags t1
    CHECK   13, t1, 0

    # --- 14: directed rounding in arithmetic: 1 + 2^-60 under RUP / RDN ---
    la      t0, d_1
    fld     fa1, 0(t0)
    la      t0, d_tiny
    fld     fa2, 0(t0)
    fadd.d  fa3, fa1, fa2, rup
    fmv.x.d t1, fa3
    CHECK   14, t1, 0x3ff0000000000001
    fadd.d  fa3, fa1, fa2, rdn
    fmv.x.d t1, fa3
    CHECK   15, t1, 0x3ff0000000000000

    # --- 16: x - x is -0 under RDN ---
    fsub.d  fa3, fa1, fa1, rdn
    fmv.x.d t1, fa3
    CHECK   16, t1, 0x8000000000000000

    # --- 17-18: float->int saturation and NaN ---
    fcvt.w.d t1, fa1               # 1.0 → 1
    CHECK   17, t1, 1
    la      t0, d_inf
    fld     fa1, 0(t0)
    fcvt.w.d t1, fa1
    CHECK   18, t1, 0x7fffffff
    fcvt.wu.d t1, fa3              # -0 → 0
    CHECK   19, t1, 0

    # --- 20: improperly NaN-boxed single reads as the canonical NaN ---
    li      t1, 0x3f800000         # 1.0f, NOT boxed in an f register
    fmv.d.x fa1, t1
    fclass.s t2, fa1
    CHECK   20, t2, 0x200          # quiet NaN
    fadd.s  fa2, fa1, fa1
    fmv.x.d t2, fa2
    CHECK   21, t2, 0xffffffff7fc00000

    # --- 22: fmin(NaN, x) = x; fmin(-0, +0) = -0 ---
    la      t0, d_1
    fld     fa1, 0(t0)
    li      t1, 0x7ff8000000000000
    fmv.d.x fa2, t1
    fmin.d  fa3, fa2, fa1
    fmv.x.d t1, fa3
    CHECK   22, t1, 0x3ff0000000000000
    li      t1, 0x8000000000000000
    fmv.d.x fa2, t1
    fmv.d.x fa1, zero
    fmin.d  fa3, fa1, fa2
    fmv.x.d t1, fa3
    CHECK   23, t1, 0x8000000000000000

    # --- 24: fcvt.s.d honors rm: 1 + 2^-26 → RUP rounds up in single ---
    la      t0, d_1p2m30
    fld     fa1, 0(t0)
    fcvt.s.d fa2, fa1, rup
    fmv.x.w t1, fa2
    CHECK   24, t1, 0x3f800001
    fcvt.s.d fa2, fa1, rne
    fmv.x.w t1, fa2
    CHECK   25, t1, 0x3f800000

    # All passed
    la      a1, ok_msg
    li      a2, 28             # len(ok_msg)
    li      a0, 1
    li      a7, 64
    ecall
    li      a0, 0
    li      a7, 93
    ecall

fail:
    mv      s0, a0
    la      a1, fail_msg
    li      a2, 13             # len(fail_msg)
    li      a0, 1
    li      a7, 64
    ecall
    mv      a0, s0
    li      a7, 93
    ecall

    .section .rodata
    .balign 8
d_m1_5:   .dword 0xbff8000000000000   # -1.5
d_1:      .dword 0x3ff0000000000000   # 1.0
d_inf:    .dword 0x7ff0000000000000   # +inf
d_1pe:    .dword 0x3ff0000000000001   # 1 + 2^-52
d_m1p2e:  .dword 0xbff0000000000002   # -(1 + 2^-51)
d_tiny:   .dword 0x3c30000000000000   # 2^-60
d_1p2m30: .dword 0x3ff0000004000000   # 1 + 2^-26 (inside one f32 ulp of 1.0)
ok_msg:   .ascii "All 25 fp-ieee tests passed\n"
fail_msg: .ascii "fp-ieee FAIL\n"
