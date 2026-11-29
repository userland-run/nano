#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
# Copyright (C) 2026 And The Next GmbH - https://userland.run
# Part of NanoVM; dual-licensed - see LICENSE.md.
#
# Generate test/isa/rvc-golden.bin: for every 16-bit RVC halfword (quadrants
# 0-2, 49152 of them), the 32-bit instruction GNU binutils says it expands to
# under rv64gc, or 0 where binutils decodes none (reserved/illegal). The
# decode::tests::rvc_matches_binutils test checks expand_compressed() against
# it, so CI needs no cross toolchain.
#
# How: assemble every halfword raw (.insn 2, value) into an rv64gc object,
# disassemble it (objdump prints each compressed instruction as its base
# instruction), rewrite PC-relative targets as `.+offset`, and reassemble the
# text with `.option norvc` to get the 32-bit encodings.
#
#   python3 tools/gen-rvc-golden.py            (needs riscv64-elf-as/objdump)
#   python3 tools/gen-rvc-golden.py --diff     show where nano differs instead

import os, re, struct, subprocess, sys, tempfile

PREFIX = os.environ.get("RISCV_PREFIX", "riscv64-elf-")
ROOT = os.path.normpath(os.path.join(os.path.dirname(__file__), ".."))
OUT = os.path.join(ROOT, "test", "isa", "rvc-golden.bin")
HALFWORDS = [h for h in range(0x10000) if h & 3 != 3]


def run(*args, **kw):
    return subprocess.run(args, check=True, capture_output=True, text=True, **kw).stdout


def main():
    tmp = tempfile.mkdtemp(prefix="rvc-golden-")
    src = os.path.join(tmp, "c.s")
    with open(src, "w") as f:
        f.write(".option rvc\n.text\n")
        for h in HALFWORDS:
            f.write(f".insn 2, {h:#06x}\n")  # raw bits, but as an instruction (not data)
    obj = os.path.join(tmp, "c.o")
    run(PREFIX + "as", "-march=rv64gc", "-o", obj, src)
    # The object's arch attribute (rv64gc) limits what objdump decodes.
    dis = run(PREFIX + "objdump", "-d", "-z", obj)
    line_re = re.compile(r"^\s*([0-9a-f]+):\s+([0-9a-f]{4})\s+(\S+)\s*(.*)$")
    text = {}
    hints = {}
    for line in dis.splitlines():
        m = line_re.match(line)
        if not m:
            continue
        addr, hexw, mnem, ops = int(m.group(1), 16), int(m.group(2), 16), m.group(3), m.group(4).strip()
        if mnem.startswith(".") or mnem in ("unimp", "c.unimp"):
            continue  # not an instruction to binutils
        if mnem.startswith("c."):
            hints[hexw] = f"{mnem} {ops}".strip()  # a HINT: binutils has no base form for it
            continue
        ops = re.sub(r"\s*#.*$", "", ops)
        # A PC-relative target prints as an absolute address ("1a <.text+0x1a>").
        t = re.search(r"(?:^|,)\s*(0x)?([0-9a-f]+)\s*<[^>]*>\s*$", ops)
        if t and mnem in ("j", "jal", "beqz", "bnez", "beq", "bne"):
            target = int(t.group(2), 16)
            ops = ops[: t.start(2) - (2 if t.group(1) else 0)] + f".{'+' if target >= addr else ''}{target - addr}"
        # The spec expands C.MV to `add rd, x0, rs2`; the `mv` pseudo-instruction
        # objdump prints would reassemble to `addi rd, rs, 0`.
        if mnem == "mv":
            rd, rs = [x.strip() for x in ops.split(",")]
            mnem, ops = "add", f"{rd},zero,{rs}"
        text[hexw] = f"{mnem} {ops}".strip()
    if len(text) < 20000:
        sys.exit(f"gen-rvc-golden: only {len(text)} instructions decoded; is {PREFIX}objdump an rv64 binutils?")

    order = sorted(text)
    src32 = os.path.join(tmp, "e.s")
    with open(src32, "w") as f:
        f.write(".option norvc\n.text\n")
        for h in order:
            f.write(f"{text[h]}\n")
    obj32 = os.path.join(tmp, "e.o")
    try:
        run(PREFIX + "as", "-march=rv64gc", "-o", obj32, src32)
    except subprocess.CalledProcessError as e:
        sys.exit(f"gen-rvc-golden: reassembly failed:\n{e.stderr[:2000]}")
    binf = os.path.join(tmp, "e.bin")
    run(PREFIX + "objcopy", "-O", "binary", "-j", ".text", obj32, binf)
    words = open(binf, "rb").read()
    if len(words) != 4 * len(order):
        sys.exit(f"gen-rvc-golden: {len(words)} bytes for {len(order)} instructions (something assembled compressed?)")
    expanded = {h: struct.unpack_from("<I", words, 4 * i)[0] for i, h in enumerate(order)}

    # 0: binutils decodes nothing. HINT_MARK: a HINT (see decode.rs's test).
    HINT_MARK = 0xFFFFFFFF
    table = b"".join(struct.pack("<I", expanded.get(h, HINT_MARK if h in hints else 0)) for h in HALFWORDS)
    if "--hints" in sys.argv:
        from collections import Counter
        print(Counter(v.split()[0] for v in hints.values()).most_common())
    if "--diff" in sys.argv:
        print(f"{len(expanded)} decoded, {len(HALFWORDS) - len(expanded)} reserved; see cargo test output")
        return
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, "wb") as f:
        f.write(table)
    print(f"wrote {os.path.relpath(OUT, ROOT)}: {len(HALFWORDS)} halfwords, {len(expanded)} instructions, "
          f"{len(hints)} HINTs, {len(HALFWORDS) - len(expanded) - len(hints)} not decoded")


if __name__ == "__main__":
    main()
