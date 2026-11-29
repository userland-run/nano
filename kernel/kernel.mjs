// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

// kernel/kernel.mjs — the tier-agnostic OS layer (spec UL-SPEC/nodert §4).
//
// The Kernel owns all cross-process state: VFS, Syscall Bus hub, process
// table, port table, capability engine, signal router, service registry.
// It is a plain class instantiated in whatever thread hosts the VM
// (terminal: main thread; SDK: the nano worker) — "the Kernel runs
// wherever the VM runs". The dedicated Kernel Worker topology is a
// transport change only (§4.2).
//
// K0 scaffold: subsystems land phase by phase (K2 vfs, K3 proc/caps,
// K4/K5 bus, K6 net, K7 pipes/signals/router).

import { requireSharedMemory } from "./platform.mjs";
import { PROTOCOL_MAJOR, PROTOCOL_MINOR } from "./bus/opcodes.mjs";
import { SyscallBusHub } from "./bus/hub.mjs";
import { PortChannel } from "./bus/port-channel.mjs";
import { SabChannel, SYNC_HEADER, SYNC_WINDOW } from "./bus/sab-channel.mjs";
import { KernelVfs } from "./vfs/vfs.mjs";
import { PortTable } from "./net/ports.mjs";
import { FetchBridge } from "./net/fetch-bridge.mjs";
import { ProcessTable } from "./proc/table.mjs";
import { PipeRegistry } from "./proc/pipes.mjs";
import { SignalRouter } from "./proc/signals.mjs";
import { SpawnRouter } from "./proc/router.mjs";
import { ServiceRegistry } from "./services/registry.mjs";
import { CasStore } from "./persist/cas-store.mjs";
import * as caps from "./caps/caps.mjs";
import * as profiles from "./caps/profiles.mjs";

/**
 * The shared OS layer every runner uses: processes and capabilities, the VFS, pipes, signals, the
 * spawn router, the syscall bus, the network bridge and services.
 */
class Kernel {
  /** @param {import("./types.d.mts").KernelOptions} [opts] */
  constructor(opts = {}) {
    /** The options this kernel was created with. */
    this.opts = opts;
    /** The bus protocol version this kernel speaks: `{ major, minor }`. */
    this.protocol = { major: PROTOCOL_MAJOR, minor: PROTOCOL_MINOR };

    /** The virtual filesystem (mount table over MemFS) every tier shares. */
    this.vfs = new KernelVfs(opts.mounts);
    /** The process table: pids, parents, states and capabilities. */
    this.proc = new ProcessTable(opts.caps);
    /** The capability helpers (kernel/caps/caps.mjs): intersect, subset checks, path scopes. */
    this.caps = caps;
    /** The capability profiles (trustedDev, boaDefault, …). */
    this.profiles = profiles;
    /** The syscall bus hub: dispatches bus requests from every process to the kernel. */
    this.hub = new SyscallBusHub(this);
    /** @type {Map<number, PortChannel>} pid → kernel-side channel */
    this._channels = new Map();
    /** Loopback network ports processes listen on. */
    this.ports = new PortTable();
    /** The outbound HTTP bridge (the host's fetch, under the fetch policy). */
    this.fetchBridge = new FetchBridge();
    /** The kernel pipe registry (stdio between processes and tiers). */
    this.pipes = new PipeRegistry();
    /** Cross-tier signal routing (kill, SIGKILL settling runs). */
    this.signals = new SignalRouter(this);
    /** The spawn router: which tier runs a command, and its delegates. */
    this.router = new SpawnRouter(opts.routing);
    /** The kernel service registry (zlib, swc type-strip, duckdb, …). */
    this.services = new ServiceRegistry();
    // Content-addressable store for package artifacts (spec §6.4); node_modules
    // is hardlink-materialized from it (pnpm model). Opt-in so a bare Kernel
    // doesn't seed the /.cas tree unless used.
    this._cas = null;
  }

  /** Lazily-created content-addressable store (spec §6.4). */
  get cas() {
    if (!this._cas) this._cas = new CasStore(this.vfs, this.opts.cas);
    return this._cas;
  }

  /**
   * Register an execution context as a Kernel process (spec §7.1).
   * Requested caps default by kind: vm-init/vm/node → trusted-dev (current
   * behavior unchanged), boa → deny-by-default. The child gets the requested
   * caps INTERSECTED with its parent's, so it never holds more than the
   * parent (a restricted parent's default-caps child inherits the
   * restrictions instead of asking for trusted-dev). The table re-verifies.
   * Stdio pipe ids in `spec.stdio` are handed to the new process.
   * @returns {import("./types.d.mts").Process}
   */
  registerProcess(spec) {
    const requested =
      spec.caps ??
      (spec.kind === "boa" ? this.profiles.boaDefault() : this.profiles.trustedDev());
    const parent = this.proc.get(spec.ppid ?? 1);
    const caps = parent ? this.caps.capsIntersect(requested, parent.caps) : requested;
    const proc = this.proc.register({ ...spec, caps });
    for (const id of proc.stdio) if (typeof id === "number") this.pipes.grant(id, proc.pid);
    return proc;
  }

  /**
   * Runner-provided facilities other runners use through the kernel instead of
   * importing each other (the dependency rule): e.g. "scripting", the Boa
   * runtime (runners/boa/host/boa.mjs registerBoaScripting). Returns an
   * unregister fn.
   */
  provide(name, impl) {
    (this._providers ??= new Map()).set(name, impl);
    return () => { if (this._providers.get(name) === impl) this._providers.delete(name); };
  }

  /** The facility a runner provided under `name`, or null. */
  provider(name) {
    return this._providers?.get(name) ?? null;
  }

  /**
   * Allocate a Syscall Bus channel for a process (spec §5.1). Returns the
   * client's half: transfer `port` into the process's Worker and hand
   * `{pid, token, port}` to its BusClient. The kernel side stays attached
   * here. (The sync SAB half of the channel lands in K5.)
   */
  allocChannel(pid, opts = {}) {
    const proc = this.proc.get(pid);
    if (!proc) throw new Error(`allocChannel: unknown pid ${pid}`);
    const token = randomToken();
    const { port1, port2 } = new MessageChannel();
    const portChannel = new PortChannel(this.hub, proc, port1, token);
    // Sync plane: one SAB per process, serviced without blocking (§4.2),
    // gated on the async-plane hello so unauthenticated clients can't call.
    requireSharedMemory("A kernel process channel (nodert, wasm tier, Boa)");
    const sab = new SharedArrayBuffer(SYNC_HEADER + (opts.window ?? SYNC_WINDOW));
    const sabChannel = new SabChannel(this.hub, proc, sab, () => portChannel._helloDone);
    this._channels.set(pid, { portChannel, sabChannel });
    // Deliver SIGCHLD-equivalent child-exit events to this process (§7.2) as
    // async-plane events, so child_process/worker handles fire 'exit'.
    this.proc.onChildExit(pid, (info) =>
      this.hub.sendEvent(pid, { ev: "child-exit", pid: info.pid, exitCode: info.exitCode, signal: info.signal })
    );
    return { pid, token, port: port2, sab };
  }

  /** Tear down a process's channels (exit/kill path). */
  releaseChannel(pid) {
    const channel = this._channels.get(pid);
    if (channel) {
      channel.portChannel.close();
      channel.sabChannel.close();
      this._channels.delete(pid);
    }
    this.hub.releaseProcess(pid);
  }
}

function randomToken() {
  const buf = new Uint8Array(16);
  globalThis.crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export { Kernel };
