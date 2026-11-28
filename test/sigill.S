# SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
# A program that crashes: the all-zeros word is the architecturally defined
# illegal instruction. The guest must die with SIGILL (exit status 132 /
# WIFSIGNALED), not exit 0 (v1.0 blocker WS-1.4).
    .section .text
    .global _start
_start:
    .word   0x00000000
    li      a0, 0           # unreachable
    li      a7, 93
    ecall
