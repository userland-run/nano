// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// riscv-arch-test's model hooks for a Linux user hart (nano, or qemu-riscv64
// as the reference): no boot code, no machine mode. At the end a test writes
// its signature (begin_signature .. end_signature) to stdout as 32-bit hex
// words, one per line (the reference-model signature format), and exits 0.
#ifndef _COMPLIANCE_MODEL_H
#define _COMPLIANCE_MODEL_H

#define RVMODEL_BOOT

#define RVMODEL_HALT                     \
  la s0, begin_signature;                \
  la s1, end_signature;                  \
9090:                                    \
  bgeu s0, s1, 9093f;                    \
  lwu t0, 0(s0);                         \
  la t1, rvmodel_hex;                    \
  li t2, 28;                             \
9091:                                    \
  srl t3, t0, t2;                        \
  andi t3, t3, 15;                       \
  li t4, 10;                             \
  blt t3, t4, 9092f;                     \
  addi t3, t3, 39;                       \
9092:                                    \
  addi t3, t3, 48;                       \
  sb t3, 0(t1);                          \
  addi t1, t1, 1;                        \
  addi t2, t2, -4;                       \
  bgez t2, 9091b;                        \
  li t3, 10;                             \
  sb t3, 0(t1);                          \
  li a0, 1;                              \
  la a1, rvmodel_hex;                    \
  li a2, 9;                              \
  li a7, 64;                             \
  ecall;                                 \
  addi s0, s0, 4;                        \
  j 9090b;                               \
9093:                                    \
  li a0, 0;                              \
  li a7, 93;                             \
  ecall;

#define RVMODEL_DATA_BEGIN               \
  .align 4;                              \
  .global begin_signature; begin_signature:

#define RVMODEL_DATA_END                 \
  .align 4;                              \
  .global end_signature; end_signature:  \
  rvmodel_hex: .fill 16, 1, 0;

#define RVMODEL_IO_INIT
#define RVMODEL_IO_WRITE_STR(_R, _STR)
#define RVMODEL_IO_CHECK()
#define RVMODEL_IO_ASSERT_GPR_EQ(_S, _R, _I)
#define RVMODEL_IO_ASSERT_SFPR_EQ(_F, _R, _I)
#define RVMODEL_IO_ASSERT_DFPR_EQ(_D, _R, _I)
#define RVMODEL_SET_MSW_INT
#define RVMODEL_CLEAR_MSW_INT
#define RVMODEL_CLEAR_MTIMER_INT
#define RVMODEL_CLEAR_MEXT_INT

#endif
