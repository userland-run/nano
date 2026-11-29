// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

// kernel/index.mjs — public entry for the Kernel (spec UL-SPEC/nodert §4).

export { Kernel } from "./kernel.mjs";
export { FetchBridge, NET_BUFFER_MAX } from "./net/fetch-bridge.mjs";
export { PortTable } from "./net/ports.mjs";
export { ServiceRegistry } from "./services/registry.mjs";
export { CasStore } from "./persist/cas-store.mjs";
export { materializePackages } from "./persist/node-modules.mjs";
export { registerKernelApplets } from "./applets/runner.mjs";
export { NATIVE_APPLETS, flagsSupported } from "./applets/native.mjs";
export {
  registerBuiltinServices,
  createZlibService,
  createTypeStripService,
  createDuckDbService,
  createRspackService,
} from "./services/index.mjs";
export { stripTypes } from "./services/type-strip.mjs";
export { BusClient } from "./bus/client.mjs";
export { SyncCaller, SabChannel, SYNC_WINDOW, SYNC_HEADER, ST } from "./bus/sab-channel.mjs";
export { MemFS, FSNode } from "./vfs/memfs.mjs";
export { KernelVfs } from "./vfs/vfs.mjs";
export { SpawnRouter } from "./proc/router.mjs";
export { normalizeCaps, capsIsSubset, capsSubsetViolation, capsIntersect, checkCap, inScopes, spawnCapFor } from "./caps/caps.mjs";
export * as capProfiles from "./caps/profiles.mjs";
export { isNode, spawnWorker, workerContext, createModuleUrl, supportsBlobUrls, requireSharedMemory } from "./platform.mjs";
export { ERRNO, ERRNO_NAMES, KernelError } from "./errno.mjs";
export {
  PROTOCOL_MAJOR,
  PROTOCOL_MINOR,
  NS,
  OP,
  OP_NAMES,
  opNamespace,
} from "./bus/opcodes.mjs";

// The protocol IDL types (types.d.mts), re-exported for TypeScript consumers.
/** @typedef {import("./types.d.mts").Capabilities} Capabilities */
/** @typedef {import("./types.d.mts").Process} Process */
/** @typedef {import("./types.d.mts").ProcessKind} ProcessKind */
/** @typedef {import("./types.d.mts").ProcessState} ProcessState */
/** @typedef {import("./types.d.mts").KernelOptions} KernelOptions */
/** @typedef {import("./types.d.mts").KernelErrorJSON} KernelErrorJSON */
/** @typedef {import("./types.d.mts").BusHello} BusHello */
/** @typedef {import("./types.d.mts").BusRequest} BusRequest */
/** @typedef {import("./types.d.mts").BusResponse} BusResponse */
/** @typedef {import("./types.d.mts").BusEvent} BusEvent */
/** @typedef {import("./types.d.mts").SyncStatus} SyncStatus */
