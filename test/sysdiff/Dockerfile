# SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
# The syscall-differential oracle: real Linux syscalls via qemu-user, plus a
# riscv64 cross toolchain so CI can rebuild the corpus without riscv64-elf-gcc.
#   docker build -t nano-sysdiff test/sysdiff
FROM debian:trixie-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends qemu-user gcc-riscv64-linux-gnu make ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /work
