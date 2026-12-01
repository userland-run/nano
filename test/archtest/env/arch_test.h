// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// The suite's arch_test.h, with what needs machine mode replaced for a Linux
// user hart: the FPU is on already, so enabling it only clears fcsr.
#include_next "arch_test.h"

#undef RVTEST_FP_ENABLE
#define RVTEST_FP_ENABLE() ;\
 csrwi fcsr, 0
