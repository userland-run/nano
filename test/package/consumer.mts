// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// Type test for the published package: compiled with `tsc --noEmit --strict`
// against the packed tarball (tools/check-package.mjs). It fails when an entry
// point, its declarations or a documented signature goes missing.

import { NanoVM, MemFS, serializeSnapshot, deserializeSnapshot } from "@userland-run/nano";
import { Kernel, KernelVfs, KernelError, ERRNO, PROTOCOL_MAJOR, ST, capProfiles } from "@userland-run/nano/kernel";
import { runNode, registerNodertDelegate } from "@userland-run/nano/runners/node";
import { runWasm, registerWasmDelegate, inspectWasm } from "@userland-run/nano/runners/wasm";
import { BoaRuntime, ScriptError } from "@userland-run/nano/boa";
import type { Capabilities, KernelOptions, BusEvent } from "@userland-run/nano/kernel";
import { VM, VM_ABI_VERSION, FS_REQUEST, CWD_SIZE } from "@userland-run/nano/layout";

const kernel = new Kernel({ mounts: { "/": { backend: "mem" } } } satisfies KernelOptions);
const vm: NanoVM = await NanoVM.create({ ramMB: 256, wasm: new Uint8Array(0), kernel });
vm.addFile("/tmp/a.txt", "hello\n", 0o644);
vm.registerLazyFile("/opt/big.bin", { size: 3, mode: "644", resolve: async () => new Uint8Array(3) });
const text: string | null = vm.readFileString("/tmp/a.txt");
const entries = vm.listDir("/tmp");
const firstType: "dir" | "file" | "symlink" | undefined = entries?.[0]?.type;
const r: { exitCode: number; stdout: string } = await vm.run("echo hi", { maxSteps: 1_000_000 });
const bytes = serializeSnapshot(vm.snapshot());
deserializeSnapshot(bytes);

const node = await runNode(kernel, { argv: ["node", "-e", "1"] });
const nodeExit: number = node.exitCode;
const wasm = await runWasm(kernel, { wasmBytes: new Uint8Array(0), argv: ["a.wasm"] });
const wasmOut: string = wasm.stdout;

const boa = await BoaRuntime.load(new Uint8Array(0));
const caps: Capabilities = capProfiles.trustedDev();
const status: number = ST.REQUEST;
const ev: BusEvent = { ev: "wake", token: 1 };
const isErr = (e: unknown) => e instanceof KernelError || e instanceof ScriptError;
const statusOffset: number = VM.status;
const bufLenOffset: number = FS_REQUEST.buf_len;
const cwdBytes: number = CWD_SIZE;
const abi: 2 = VM_ABI_VERSION; // the generated layout pins the ABI as a literal type

void [MemFS, KernelVfs, ERRNO.ENOENT, PROTOCOL_MAJOR, registerNodertDelegate, registerWasmDelegate,
  inspectWasm, text, firstType, r, nodeExit, wasmOut, boa, caps, status, ev, isErr, statusOffset, bufLenOffset, cwdBytes, abi];
