// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// riscv-tests environment for a Linux *user-mode* hart (NanoVM / qemu-user):
// no M-mode CSRs, no trap vectors. PASS exits 0; FAIL exits with
// (TESTNUM << 1) | 1, so the failing test number is exit_code >> 1.
#pragma once

#define TESTNUM gp

#define RVTEST_RV64U .macro init; .endm
#define RVTEST_RV64UF .macro init; csrwi fcsr, 0; .endm
#define RVTEST_RV64UV RVTEST_RV64UF
#define RVTEST_RV32U RVTEST_RV64U
#define RVTEST_RV32UF RVTEST_RV64UF

#define RVTEST_CODE_BEGIN \
  .text;                  \
  .align 2;               \
  .globl _start;          \
_start:                   \
  li TESTNUM, 0;          \
  init;

#define RVTEST_CODE_END unimp

#define RVTEST_PASS \
  fence;            \
  li a0, 0;         \
  li a7, 93;        \
  ecall

#define RVTEST_FAIL      \
  fence;                 \
  slli a0, TESTNUM, 1;   \
  ori a0, a0, 1;         \
  li a7, 93;             \
  ecall

#define RVTEST_DATA_BEGIN \
  .data;                  \
  .align 4;               \
  .global begin_signature; \
begin_signature:

#define RVTEST_DATA_END \
  .align 4;             \
  .global end_signature; \
end_signature:
