# BusyBox guest image

`runners/riscv/images/busybox` is BusyBox 1.36.1, built from source by `build.sh`. The
build is a static riscv64 executable linked against musl. It is the guest that
`nano.busybox.wasm` embeds and that the tests run.

BusyBox is licensed under GPL-2.0-only. This directory is its complete corresponding
source, together with the upstream tarball. Every release attaches it as
`busybox-1.36.1-source.tar.gz`, containing:

| File | Role |
|---|---|
| `busybox-1.36.1.tar.bz2` | the unmodified upstream release, sha256 `b8cc24c9574d809e7279c3be349795c5d5ceb6fdf19ca709f80cde50e47de314` |
| `busybox.config` | the build configuration: `make defconfig` with `CONFIG_STATIC=y` (402 applets) |
| `build.sh` | the build: Alpine 3.21 (pinned by digest) on riscv64, `make oldconfig && make busybox`, `SOURCE_DATE_EPOCH=1684454400` |

To rebuild, you need Docker with riscv64 emulation (Docker Desktop, or QEMU binfmt on
Linux):

```bash
bash build/busybox/build.sh                 # → runners/riscv/images/busybox (+ toolchain.txt)
bash build/busybox/build.sh --source dist   # → dist/busybox-1.36.1-source.tar.gz
```

`toolchain.txt` records the Alpine package versions (gcc, binutils, musl) the committed image
was built with.
