// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

// kernel/bus/hub.mjs — the Syscall Bus hub (spec §5): decodes requests,
// enforces capabilities at dispatch (P4), and routes to Kernel subsystems.
// Transport-neutral: the same dispatch() serves the local (in-thread) path,
// the async MessagePort plane (port-channel.mjs), and the sync SAB plane
// (sab-channel.mjs). Every opcode has identical request/response schemas on
// all transports.

import { fetchPolicyFromCaps } from "../net/fetch-bridge.mjs";
import { ERRNO, KernelError } from "../errno.mjs";
import { OP, OP_NAMES } from "./opcodes.mjs";
import { checkCap, spawnCapFor } from "../caps/caps.mjs";

class SyscallBusHub {
  /** @param {import("../kernel.mjs").Kernel} kernel */
  constructor(kernel) {
    this.kernel = kernel;
    /** @type {Map<number, { pid: number, registryId: number }>} watchId → owner */
    this._watches = new Map();
    this._nextWatchId = 1;
    /** @type {Map<number, (ev: object, transfers?: any[]) => void>} pid → event sink */
    this._eventSinks = new Map();
    /** @type {Map<number, { pid: number, st: object }>} fetch streamId → owner+stream */
    this._netStreams = new Map();
    this._nextStreamId = 1;
    this._handlers = buildHandlers(this);
  }

  /** Attach the unsolicited-event sink for a process (async plane only). */
  setEventSink(pid, sink) {
    if (sink) this._eventSinks.set(pid, sink);
    else this._eventSinks.delete(pid);
  }

  sendEvent(pid, ev, transfers) {
    // A loopback connection hands its crossed pipes to the listener (also
    // when a host-side embedder injects the connection directly).
    if (ev?.ev === "connection") {
      this.kernel.pipes.grant(ev.readPipe, pid);
      this.kernel.pipes.grant(ev.writePipe, pid);
    }
    const sink = this._eventSinks.get(pid);
    if (sink) sink(ev, transfers);
  }

  /** Drop all state owned by an exited/disconnected process. */
  releaseProcess(pid) {
    this._eventSinks.delete(pid);
    this.kernel.vfs.closeAllFor(pid);
    for (const [watchId, w] of this._watches) {
      if (w.pid === pid) {
        this.kernel.vfs.watch.unwatch(w.registryId);
        this._watches.delete(watchId);
      }
    }
    for (const [streamId, e] of this._netStreams) {
      if (e.pid === pid) {
        this.kernel.fetchBridge.cancelStream(e.st);
        this._netStreams.delete(streamId);
      }
    }
    this.kernel.ports?.closeAllFor(pid);
    this.kernel.services?.closeAllFor(pid);
  }

  /**
   * The single dispatch chokepoint (P4): capability check, then handler.
   * @param {import("../types.d.mts").Process} proc
   * @param {number} op numeric opcode
   * @param {any} args request per the opcode schema
   * @returns {any | Promise<any>} result object (never undefined)
   * @throws {KernelError}
   */
  dispatch(proc, op, args) {
    if (!proc || proc.state !== "running") {
      throw new KernelError(ERRNO.ESRCH, undefined, `pid not running`);
    }
    const handler = this._handlers.get(op);
    if (!handler) {
      throw new KernelError(ERRNO.ENOSYS, undefined, `${OP_NAMES[op] ?? op} not implemented`);
    }
    // The VFS lets fs scope checks see symlink-resolved paths.
    checkCap(op, args, proc.caps, this.kernel.vfs);
    return handler(proc, args ?? {});
  }
}

/** Pipe `id` if `proc` holds it (handed to it at create/spawn/connect), else EBADF. */
function heldPipe(hub, proc, id) {
  const pipe = hub.kernel.pipes.getFor(id, proc.pid);
  if (!pipe) throw new KernelError(ERRNO.EBADF, undefined, "pipe not held by caller");
  return pipe;
}

function buildHandlers(hub) {
  const vfs = () => hub.kernel.vfs;
  /** @type {Map<number, (proc: any, args: any) => any>} */
  const h = new Map();

  // --- fs.* ---
  // fds live in the caller's own table (vfs.mjs): another pid's fd is EBADF.
  h.set(OP["fs.open"], (p, a) => ({ fd: vfs().open(a.path, a.flags ?? 0, a.mode ?? 0o644, p.pid) }));
  h.set(OP["fs.close"], (p, a) => (vfs().close(a.fd, p.pid), {}));
  h.set(OP["fs.read"], (p, a) => {
    const buf = new Uint8Array(a.len);
    const bytes = vfs().read(a.fd, buf, 0, a.len, a.pos ?? 0, p.pid);
    // Transfer just the filled prefix; the plane transfers the buffer.
    return { bytes, data: buf.buffer.slice(0, bytes) };
  });
  h.set(OP["fs.write"], (p, a) => ({
    bytes: vfs().write(a.fd, new Uint8Array(a.data), a.pos ?? 0, p.pid),
  }));
  h.set(OP["fs.stat"], (p, a) => vfs().stat(a.path, true));
  h.set(OP["fs.fstat"], (p, a) => vfs().fstat(a.fd, p.pid));
  h.set(OP["fs.copyfile"], (p, a) => (vfs().copyFile(a.path, a.path2, a.flags ?? 0), {}));
  h.set(OP["fs.lstat"], (p, a) => vfs().stat(a.path, false));
  h.set(OP["fs.readdir"], (p, a) => {
    // `types: true` adds per-entry types + inodes in the same call (WASI fd_readdir).
    if (a.types) {
      const ents = vfs().readdirEntries(a.path);
      return { names: ents.map((e) => e.name), types: ents.map((e) => e.type), inos: ents.map((e) => e.ino) };
    }
    return { names: vfs().readdir(a.path) };
  });
  h.set(OP["fs.mkdir"], (p, a) => (vfs().mkdir(a.path, a.mode ?? 0o755), {}));
  h.set(OP["fs.unlink"], (p, a) => (vfs().unlink(a.path, a.flags ?? 0), {}));
  h.set(OP["fs.rename"], (p, a) => (vfs().rename(a.path, a.path2), {}));
  h.set(OP["fs.link"], (p, a) => (vfs().link(a.path, a.path2), {}));
  h.set(OP["fs.symlink"], (p, a) => (vfs().symlink(a.target, a.path), {}));
  h.set(OP["fs.readlink"], (p, a) => ({ target: vfs().readlinkString(a.path) }));
  h.set(OP["fs.realpath"], (p, a) => ({ path: vfs().realpath(a.path) }));
  h.set(OP["fs.truncate"], (p, a) => (vfs().truncate(a.path, a.length ?? 0), {}));
  h.set(OP["fs.chmod"], (p, a) => (vfs().chmod(a.path, a.mode), {}));
  // { path, mtime } (seconds) sets the mtime. utimensat semantics when the
  // request names more: `atime` / `mtime` null = leave unchanged, `atimeNsec` /
  // `mtimeNsec` the sub-second parts, `nofollow` acts on a final symlink itself.
  h.set(OP["fs.utimes"], (p, a) => {
    if (a.atime === undefined && a.mtimeNsec === undefined && a.atimeNsec === undefined && !a.nofollow) {
      vfs().utimes(a.path, a.mtime);
      return {};
    }
    const t = (sec, nsec) => (sec == null ? null : nsec === undefined ? sec : { sec, nsec });
    vfs().utimens(a.path, t(a.atime, a.atimeNsec), t(a.mtime, a.mtimeNsec), !a.nofollow);
    return {};
  });
  h.set(OP["fs.access"], (p, a) => {
    vfs().stat(a.path, true); // throws ENOENT if absent
    return {};
  });
  h.set(OP["fs.watch"], (p, a) => {
    const watchId = hub._nextWatchId++;
    const registryId = vfs().watch.watch(a.path, (ev) => {
      hub.sendEvent(p.pid, { ev: "watch", watchId, path: ev.path, kind: ev.kind, filename: ev.filename });
    });
    hub._watches.set(watchId, { pid: p.pid, registryId });
    return { watchId };
  });
  h.set(OP["fs.unwatch"], (p, a) => {
    const w = hub._watches.get(a.watchId);
    if (!w || w.pid !== p.pid) throw new KernelError(ERRNO.EINVAL, undefined, "unknown watch");
    vfs().watch.unwatch(w.registryId);
    hub._watches.delete(a.watchId);
    return {};
  });

  // --- net.* (K6: listen registration + host-fetch; socket data flow is M1) ---
  h.set(OP["net.listen"], (p, a) => ({
    port: hub.kernel.ports.listen(p.pid, a.port ?? 0, a.acceptor ?? { kind: p.kind }),
  }));
  h.set(OP["net.close_listener"], (p, a) => (hub.kernel.ports.close(p.pid, a.port), {}));
  // Loopback connect (§11.1): pair the connector with the port's listener via
  // two crossed Kernel pipes and notify the listener with a 'connection' event.
  // A nodert client can hit a VM server and vice versa — both just read/write
  // their pipe ids (proc.pipe_read/write).
  h.set(OP["net.connect_loopback"], (p, a) => {
    const listener = hub.kernel.ports.lookup(a.port);
    if (!listener) throw new KernelError(ERRNO.ECONNREFUSED, undefined, `no listener on ${a.port}`);
    const c2s = hub.kernel.pipes.create(); // connector → server
    const s2c = hub.kernel.pipes.create(); // server → connector
    hub.kernel.pipes.grant(c2s.id, p.pid);
    hub.kernel.pipes.grant(s2c.id, p.pid);
    // Tell the listener a connection arrived (server side reads c2s, writes s2c);
    // sendEvent hands both pipes to the listener.
    hub.sendEvent(listener.ownerPid, {
      ev: "connection", port: a.port, readPipe: c2s.id, writePipe: s2c.id, remotePort: 0,
    });
    // If a VM acceptor is registered (K6), also hand it the raw injector path.
    return { readPipe: s2c.id, writePipe: c2s.id, localPort: a.port };
  });
  h.set(OP["net.fetch_open"], async (p, a) => {
    // The caller's caps bound every redirect hop and the LLM origin, not just the first URL.
    const st = await hub.kernel.fetchBridge.open(a, fetchPolicyFromCaps(p.caps));
    const streamId = hub._nextStreamId++;
    hub._netStreams.set(streamId, { pid: p.pid, st });
    return { streamId };
  });
  // Raw /dev/__net__ wire form ("METHOD url\nHeaders\n\nbody") — the same the VM
  // device speaks, so a nodert /dev/__net__ device + the nano-net-proxy work
  // unchanged (incl. nanoinfer.internal → the LLM bridge).
  h.set(OP["net.fetch_open_raw"], async (p, a) => {
    const st = await hub.kernel.fetchBridge.openFromRawRequest(new Uint8Array(a.data), fetchPolicyFromCaps(p.caps));
    const streamId = hub._nextStreamId++;
    hub._netStreams.set(streamId, { pid: p.pid, st });
    return { streamId };
  });
  h.set(OP["net.fetch_read"], async (p, a) => {
    const e = hub._netStreams.get(a.streamId);
    if (!e || e.pid !== p.pid) throw new KernelError(ERRNO.EBADF, undefined, "unknown stream");
    const dest = new Uint8Array(Math.min(a.len ?? 65536, 1 << 20));
    for (;;) {
      const r = hub.kernel.fetchBridge.readFromStream(e.st, dest);
      if (r.copied > 0) return { bytes: r.copied, data: dest.buffer.slice(0, r.copied), eof: false };
      if (r.eof) {
        hub._netStreams.delete(a.streamId);
        return { bytes: 0, eof: true };
      }
      if (r.error) {
        hub._netStreams.delete(a.streamId);
        throw new KernelError(ERRNO.EIO, undefined, String(r.error?.message ?? r.error));
      }
      await hub.kernel.fetchBridge.parkStream(e.st);
    }
  });
  h.set(OP["net.fetch_abort"], (p, a) => {
    const e = hub._netStreams.get(a.streamId);
    if (e && e.pid === p.pid) {
      hub.kernel.fetchBridge.cancelStream(e.st);
      hub._netStreams.delete(a.streamId);
    }
    return {};
  });

  // --- proc.* (K4 subset; spawn/kill/pipes land in K7) ---
  h.set(OP["proc.list"], () => ({ procs: hub.kernel.proc.list() }));
  h.set(OP["proc.getcwd"], (p) => ({ cwd: p.cwd }));
  h.set(OP["proc.chdir"], (p, a) => {
    const st = vfs().stat(a.path, true);
    if (!st.isDir) throw new KernelError(ERRNO.ENOTDIR, undefined, a.path);
    p.cwd = a.path;
    return {};
  });
  h.set(OP["proc.exit"], (p, a) => {
    hub.kernel.proc.exit(p.pid, a.code ?? 0);
    hub.releaseProcess(p.pid);
    return {};
  });
  h.set(OP["proc.waitpid"], async (p, a) => hub.kernel.proc.waitpid(a.pid, p.pid));
  // kill(2) permission (spec §7.3/§7.4): a process may signal itself and its
  // own subtree (descendants, e.g. child.kill() / worker.terminate()), the way
  // a Unix job owner can. Unrelated pids (siblings, ancestors, other
  // sessions) need the explicit `signal: "any"` capability, which no profile
  // grants by default (caps/profiles.mjs). A pid that isn't running stays
  // ESRCH, as before.
  h.set(OP["proc.kill"], (p, a) => {
    const target = hub.kernel.proc.get(a.pid);
    if (target && target.state === "running" && p.caps.signal !== "any" &&
        !hub.kernel.proc.isSelfOrDescendant(a.pid, p.pid)) {
      throw KernelError.capDenied("signal", `pid ${a.pid} is not the caller or its descendant`);
    }
    hub.kernel.signals.kill(a.pid, a.signal ?? "SIGTERM");
    return {};
  });
  h.set(OP["proc.pipe"], (p) => {
    const pipe = hub.kernel.pipes.create();
    hub.kernel.pipes.grant(pipe.id, p.pid);
    return { pipeId: pipe.id };
  });

  // stdio: fd 0/1/2 → the process's stdio pipe ids (wired at spawn).
  h.set(OP["proc.stdio_write"], (p, a) => {
    const pipeId = p.stdio?.[a.fd];
    if (typeof pipeId !== "number") throw new KernelError(ERRNO.EBADF, undefined, `stdio ${a.fd} not a pipe`);
    const pipe = hub.kernel.pipes.get(pipeId);
    if (!pipe) throw new KernelError(ERRNO.EBADF, undefined, "stdio pipe gone");
    const bytes = new Uint8Array(a.data);
    pipe.write(bytes);
    return { bytes: bytes.length };
  });
  h.set(OP["proc.stdio_read"], async (p, a) => {
    const pipeId = p.stdio?.[a.fd];
    if (typeof pipeId !== "number") throw new KernelError(ERRNO.EBADF, undefined, `stdio ${a.fd} not a pipe`);
    const pipe = hub.kernel.pipes.get(pipeId);
    if (!pipe) throw new KernelError(ERRNO.EBADF, undefined, "stdio pipe gone");
    for (;;) {
      const r = pipe.read(a.len ?? 65536);
      if (r === "eof") return { bytes: 0, eof: true };
      if (r) return { bytes: r.length, data: r.buffer, eof: false };
      await pipe.waitReadable();
    }
  });
  // Pipe ids are guessable small integers: only a holder may use one.
  h.set(OP["proc.pipe_write"], (p, a) => {
    const pipe = heldPipe(hub, p, a.pipeId);
    const bytes = new Uint8Array(a.data);
    pipe.write(bytes);
    return { bytes: bytes.length };
  });
  h.set(OP["proc.pipe_read"], async (p, a) => {
    const pipe = heldPipe(hub, p, a.pipeId);
    for (;;) {
      const r = pipe.read(a.len ?? 65536);
      if (r === "eof") return { bytes: 0, eof: true };
      if (r) return { bytes: r.length, data: r.buffer, eof: false };
      await pipe.waitReadable();
    }
  });
  h.set(OP["proc.pipe_close"], (p, a) => {
    // Closing an already-destroyed pipe stays a no-op; someone else's is EBADF.
    if (hub.kernel.pipes.get(a.pipeId)) heldPipe(hub, p, a.pipeId).closeWrite();
    return {};
  });
  h.set(OP["proc.spawn"], async (p, a) => {
    // The tier comes from the routing table, not the caller — re-check the
    // spawn capability against the RESOLVED tier (the generic checkCap saw
    // only the caller-declared default).
    const { tier, command } = hub.kernel.router.route(a.argv ?? [], a.hints ?? {});
    const cap = spawnCapFor(tier);
    if (!p.caps.spawn[cap]) throw KernelError.capDenied(`spawn.${cap}`, command);
    const delegate = hub.kernel.router.delegateFor(tier);
    if (!delegate) {
      throw new KernelError(ERRNO.ENOSYS, undefined, `no ${tier} spawn delegate registered`);
    }
    // spawnSync's `input`: a stdin pipe holding it, closed for writing.
    let stdinPipe;
    if (a.wait && (a.input != null || a.inputB64 != null)) {
      const pipe = hub.kernel.pipes.create();
      const bytes = a.inputB64 != null
        ? Uint8Array.from(globalThis.atob(a.inputB64), (c) => c.charCodeAt(0))
        : new TextEncoder().encode(String(a.input));
      if (bytes.length) pipe.write(bytes);
      pipe.closeWrite();
      stdinPipe = pipe.id;
    }
    const res = await delegate({
      parent: p,
      stdinPipe,
      argv: a.argv ?? [],
      cwd: a.cwd ?? p.cwd,
      env: a.env ?? p.env,
      caps: a.caps,
      stdio: a.stdio,
      wait: !!a.wait, // execSync/spawnSync: run to completion, capture output (§12.2)
      timeoutMs: a.timeoutMs,
      // worker_threads / child_process.fork extras.
      ipc: !!a.ipc,
      isWorker: !!a.isWorker,
      workerData: a.workerData,
    });
    // Hand the child's stdio + IPC pipes to the parent (it drains / feeds
    // them) and to the child (the IPC pair is the same two pipes, crossed).
    if (res && typeof res.pid === "number") {
      for (const id of [res.stdin, res.stdout, res.stderr, res.ipcWrite, res.ipcRead]) {
        if (typeof id !== "number") continue;
        hub.kernel.pipes.grant(id, p.pid);
        hub.kernel.pipes.grant(id, res.pid);
      }
    }
    return res;
  });

  // --- svc.* (spec §13) ---
  h.set(OP["svc.list"], () => ({ services: hub.kernel.services?.list() ?? [] }));
  h.set(OP["svc.invoke"], async (p, a) => {
    if (!hub.kernel.services) throw new KernelError(ERRNO.ENOSYS, undefined, "no service registry");
    // Binary rides at top-level `data` on the sync plane (one blob slot); merge
    // it into the service payload so callers can pass { payload, data }.
    const payload = a.data !== undefined ? { ...(a.payload ?? {}), data: a.data } : a.payload;
    // A sessionId routes to the stateful session (spec §13); otherwise one-shot.
    const result = a.sessionId != null
      ? await hub.kernel.services.sessionCall(a.sessionId, a.method, payload, p.pid)
      : await hub.kernel.services.invoke(a.service, a.method, payload);
    // A binary result rides the transferable/blob `data` slot; JSON results
    // ride `result`. (zlib returns bytes; duckdb/swc return objects.)
    if (result instanceof ArrayBuffer) return { data: result };
    return { result };
  });
  h.set(OP["svc.open_session"], (p, a) => {
    if (!hub.kernel.services) throw new KernelError(ERRNO.ENOSYS, undefined, "no service registry");
    return { sessionId: hub.kernel.services.openSession(a.service, a.config, p.pid) };
  });
  h.set(OP["svc.close_session"], (p, a) => {
    hub.kernel.services?.closeSession(a.sessionId, p.pid);
    return {};
  });

  // --- env.* ---
  h.set(OP["env.get_all"], (p) => ({ env: { ...p.env } }));
  h.set(OP["env.get"], (p, a) => ({ value: p.env[a.key] ?? null }));
  h.set(OP["env.set"], (p, a) => {
    p.env[a.key] = a.value; // scoped to the process (spec §5.2)
    return {};
  });

  // --- sys.* ---
  h.set(OP["sys.clock"], () => ({ ms: Date.now() }));
  h.set(OP["sys.hrtime"], () => {
    const ms = (globalThis.performance ?? { now: () => Date.now() }).now();
    return { sec: Math.floor(ms / 1000), nsec: Math.round((ms % 1000) * 1e6) };
  });
  h.set(OP["sys.random"], (p, a) => {
    const len = Math.min(a.len ?? 32, 65536);
    const buf = new Uint8Array(len);
    globalThis.crypto.getRandomValues(buf);
    return { data: buf.buffer };
  });
  h.set(OP["sys.log"], (p, a) => {
    console.log(`[pid ${p.pid}]`, a.msg);
    return {};
  });
  h.set(OP["sys.caps_query"], (p) => ({
    caps: structuredClone(p.caps),
    protocol: hub.kernel.protocol,
  }));

  return h;
}

export { SyscallBusHub };
