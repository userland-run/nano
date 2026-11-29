// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// kernel/types.d.mts — shared protocol IDL for the Kernel (spec UL-SPEC/nodert,
// Appendix A). Consumed by kernel/*.mjs via JSDoc, by the SDK vendor mirror,
// and by nano/nodert (TypeScript) as the single source of interface truth.

/** Process kinds (§7.1). */
export type ProcessKind = "vm-init" | "vm" | "node" | "boa" | "service" | "wasm";

/** A process's lifecycle state: running, exited but not yet waited for (zombie), or reaped. */
export type ProcessState = "running" | "zombie" | "reaped";

/** Capability record (§7.3). A child's caps MUST be a subset of its parent's. */
export interface Capabilities {
  fs: {
    mode: "none" | "readonly" | "readwrite";
    /** Path prefixes the fs mode applies to; absent = whole tree. */
    scopes?: string[];
  };
  net: {
    /** Outbound via host-fetch bridge. */
    fetchHosts: "none" | "all" | string[];
    /** Loopback listen: any port (true), none (false), or a whitelist. */
    listen: boolean | number[];
    loopbackConnect: boolean;
    /** May reach the in-page LLM bridge (nanoinfer.internal). Default false. */
    llm?: boolean;
  };
  spawn: { node: boolean; vm: boolean; boa: boolean; wasm: boolean };
  /** Kernel Service ids, e.g. ["swc", "duckdb"]. */
  services: string[];
  env: "none" | "inherit" | Record<string, string>;
  stdio: "inherit" | "pipe";
  /**
   * proc.kill reach: "descendants" (default) = self + own subtree; "any" =
   * also unrelated pids. Absent = "descendants".
   */
  signal?: "descendants" | "any";
}

/** A Kernel-registered execution context (§7.1). */
export interface Process {
  pid: number;
  kind: ProcessKind;
  ppid: number;
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  caps: Capabilities;
  /** Pipe ids, or "tty" for the interactive terminal. */
  stdio: [number | "tty", number | "tty", number | "tty"];
  state: ProcessState;
  exitCode?: number;
  signal?: string;
}

/** Wire form of a Kernel error (§5.3). */
export interface KernelErrorJSON {
  /** Positive Linux errno. */
  errno: number;
  /** Symbolic name, or machine-readable override like "ERR_CAP_DENIED". */
  name: string;
  message?: string;
  /** Set on capability denials: the capability facet that denied. */
  capability?: string;
}

/** Version handshake sent as a bus client's first async-plane message (§5.2). */
export interface BusHello {
  hello: {
    major: number;
    minor: number;
    pid: number;
    /** Per-spawn nonce; prevents a worker claiming another pid. */
    token: string;
  };
}

/** Async-plane request/response framing. */
export interface BusRequest {
  id: number;
  op: number;
  args: unknown;
}
/** The kernel's answer to a BusRequest with the same id: a result (`ok`) or an error (`err`). */
export type BusResponse =
  | { id: number; ok: unknown }
  | { id: number; err: KernelErrorJSON };

/** Unsolicited async-plane events. */
export type BusEvent =
  | { ev: "signal"; signal: string }
  | { ev: "watch"; path: string; kind: "rename" | "change" }
  | { ev: "child-exit"; pid: number; exitCode: number | null; signal: string | null }
  | { ev: "sock-data"; sock: number; data: ArrayBuffer }
  | { ev: "listening"; pid: number; port: number }
  /** A loopback client connected to a port the process listens on. */
  | { ev: "connection"; port: number; readPipe: number; writePipe: number; remotePort: number }
  | { ev: "wake"; token: number };

/** Sync-plane SAB channel status word (the runtime value is `ST`, exported by
 *  kernel/bus/sab-channel.mjs and the kernel index; spec Appendix C). Header:
 *  i32 status @0 · u16 op @4 · u16 flags @6 · u32 seq @8 · u32 payloadLen @12 ·
 *  u32 chunkOff @16 · u32 jsonLen @20 · u32 blobLen @24 · u32 heartbeat @28 ·
 *  payload window @64 (SYNC_HEADER). */
export interface SyncStatus {
  IDLE: 0;
  REQUEST: 1;
  RESPONSE: 2;
  RESPONSE_CHUNK: 3;
  ERROR: 4;
  REQUEST_CHUNK: 5;
}

/** Options for `new Kernel()`: the mount table, the root capability profile, routing and the CAS. */
export interface KernelOptions {
  /**
   * Mount table; default single { "/": { backend: "mem" } }. For a persistent
   * directory use `await kernel.vfs.persist(path)` (docs/persistence.md).
   */
  mounts?: Record<string, { backend: "mem"; key?: string }>;
  /** Root capability profile for the embedder context. */
  caps?: Partial<Capabilities>;
  /** Command basename → tier pins for the spawn router (§12.1). */
  routing?: Record<string, string>;
  /** Options for the content-addressed package store (persist/cas-store.mjs). */
  cas?: Record<string, unknown>;
  /** Sync-plane payload window in bytes per channel (default SYNC_WINDOW, 256 KiB). */
  window?: number;
}
