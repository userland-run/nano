#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
# Copyright (C) 2026 And The Next GmbH - https://userland.run
# Part of NanoVM; dual-licensed - see LICENSE.md.
# Test: tsx --version (Tier 2: needs esbuild child process via posix_spawn)
exec /usr/local/bin/node /usr/local/lib/node_modules/tsx/dist/cli.mjs --version
