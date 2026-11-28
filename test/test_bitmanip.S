# SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
# Zba/Zbb/Zbs/Zicond execute as themselves — not as the base op that shares
# their funct3 (the old decoder ran andn as and, sh1add as add, …) (WS-1.6).
# The body runs twice so every op is checked on the baseline path AND from a
# cached block. A failing CHECK exits with its number.

    .section .text
    .global _start

.macro CHECK n, reg, val
    li      t6, \val
    li      a0, \n
    bne     \reg, t6, fail
.endm

_start:
    li      s1, 2                  # iterations
again:
    li      a1, 0x00000000f0f0ff01
    li      a2, 0x0000000000000003

    andn    t0, a1, a2
    CHECK   1, t0, 0x00000000f0f0ff00
    orn     t0, a2, a1
    CHECK   2, t0, 0xffffffff0f0f00ff
    xnor    t0, a1, a2
    CHECK   3, t0, 0xffffffff0f0f00fd
    sh1add  t0, a2, a1             # (a2 << 1) + a1
    CHECK   4, t0, 0x00000000f0f0ff07
    sh3add  t0, a2, a1
    CHECK   5, t0, 0x00000000f0f0ff19
    li      t1, -1
    add.uw  t0, t1, a2             # zext32(-1) + 3
    CHECK   6, t0, 0x0000000100000002
    slli.uw t0, t1, 4
    CHECK   7, t0, 0x0000000ffffffff0
    clz     t0, a1
    CHECK   8, t0, 32
    ctz     t0, a1
    CHECK   9, t0, 0
    cpop    t0, a1
    CHECK   10, t0, 17
    clzw    t0, a2
    CHECK   11, t0, 30
    li      t1, -5
    max     t0, t1, a2
    CHECK   12, t0, 3
    maxu    t0, t1, a2
    CHECK   13, t0, -5
    min     t0, t1, a2
    CHECK   14, t0, -5
    sext.b  t0, a1                 # 0x01
    CHECK   15, t0, 1
    li      t1, 0x80ff
    sext.h  t0, t1
    CHECK   16, t0, 0xffffffffffff80ff
    zext.h  t0, t1
    CHECK   17, t0, 0x80ff
    rori    t0, a2, 1
    CHECK   18, t0, 0x8000000000000001
    rol     t0, a2, a2             # 3 rotl 3
    CHECK   19, t0, 24
    rev8    t0, a1
    CHECK   20, t0, 0x01fff0f000000000
    orc.b   t0, a1
    CHECK   21, t0, 0x00000000ffffffff
    bset    t0, zero, a2
    CHECK   22, t0, 8
    bclri   t0, a1, 0
    CHECK   23, t0, 0x00000000f0f0ff00
    bexti   t0, a1, 8
    CHECK   24, t0, 1
    binvi   t0, a1, 63
    CHECK   25, t0, 0x80000000f0f0ff01
    czero.eqz t0, a1, zero
    CHECK   26, t0, 0
    czero.nez t0, a1, zero
    CHECK   27, t0, 0x00000000f0f0ff01

    addi    s1, s1, -1
    bnez    s1, again

    la      a1, ok_msg
    li      a2, 29                 # len(ok_msg)
    li      a0, 1
    li      a7, 64
    ecall
    li      a0, 0
    li      a7, 93
    ecall

fail:
    li      a7, 93                 # exit(check number)
    ecall

    .section .rodata
ok_msg: .ascii "All 27 bitmanip tests passed\n"
