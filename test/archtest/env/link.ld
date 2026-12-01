/* riscv-arch-test as a static Linux user program (nano / qemu-riscv64). */
OUTPUT_ARCH("riscv")
ENTRY(rvtest_entry_point)
SECTIONS
{
  . = 0x10000;
  .text.init : { *(.text.init) }
  . = ALIGN(0x1000);
  .text : { *(.text) }
  . = ALIGN(0x1000);
  .data : { *(.data) }
  .data.string : { *(.data.string) }
  .tohost : { *(.tohost) }
  .bss : { *(.bss) }
  _end = .;
}
