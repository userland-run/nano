// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

/**
 * Boa scripting loader — instantiates `boa.wasm` (the bundled Boa JavaScript
 * engine), manages contexts, marshals values across the host boundary, and
 * exposes the nano VM bridge to sandboxed scripts.
 *
 * This is the "core capability" layer described in specs/nano/scripting-layer.md
 * §8.2. The SDK's `ScriptEngine` sits on top of it.
 *
 * Usage:
 *   import { BoaRuntime } from "@container/boa.mjs";
 *   const boa = await BoaRuntime.load("/boa.wasm");
 *   const result = await boa.script(`1 + 2`);            // one-shot
 *
 *   // Long-lived sandbox driving a NanoVM:
 *   const engine = boa.createEngine({
 *     host,                                  // { fs, run, exec, sh, node }
 *     expose: { fs: "readonly", run: true },
 *     globalName: "nano",
 *   });
 *   await engine.eval(`nano.fs.list("/").map(e => e.name).join(" ")`);
 *
 * Sandbox guarantees (WS-1.16):
 *   - Capabilities are kernel Capabilities (kernel/caps): the bridge is built
 *     from them and every call is checked with the kernel's checkCap — fs mode
 *     + scopes on the normalized path AND its symlink target, spawn on the tier
 *     the kernel router resolves the command to. A host that states its own
 *     caps (`host.caps`) bounds the script's (attenuation).
 *   - Safe default limits: per-frame loop iterations (10M), call depth (400)
 *     and a heap cap for the whole instance (256 MiB, `load(src, {maxHeapBytes})`).
 *   - A trap inside boa.wasm (heap cap, stack exhaustion) never escapes as a
 *     raw RuntimeError: it becomes a ScriptError and the runtime refuses
 *     further use (`trapped`) — reload it.
 *   - A host callback that re-enters the engine gets a JS error, not a trap.
 *   - `timeoutMs`: see createEngine.
 *
 * boa.wasm imports (env): host_random, host_now_millis, host_tz_offset,
 * host_call, host_call_async, host_write. boa.wasm exports the C-style ABI
 * (boa_eval, boa_context_create, ...) — see boa/src/lib.rs.
 */

import { capsSubsetViolation, checkCap, normalizeCaps } from "../../../kernel/caps/caps.mjs";
import { fromExposeConfig } from "../../../kernel/caps/profiles.mjs";
import { OP } from "../../../kernel/bus/opcodes.mjs";
import { KernelError } from "../../../kernel/errno.mjs";
// Node built-ins through a computed specifier: bundlers leave it alone (it
// only runs under Node), so a browser build doesn't try to resolve "node:*".
const nodeImport = (name) => import(/* webpackIgnore: true */ /* @vite-ignore */ "node:" + name);

/** ABI the loader speaks; must match `ABI_VERSION` in boa/src/lib.rs. */
const ABI_VERSION = 1;

const STREAM_STDERR = 2;

const _decoder = new TextDecoder();
const _encoder = new TextEncoder();

/** Best available CSPRNG (browser/Node `globalThis.crypto`). */
const _crypto =
  typeof globalThis !== "undefined" && globalThis.crypto && globalThis.crypto.getRandomValues
    ? globalThis.crypto
    : null;

function errMsg(e) {
  if (e == null) return "error";
  if (typeof e === "string") return e;
  // Kernel errors (capability denials) keep their machine-readable name.
  if (e instanceof KernelError) return `${e.name}: ${e.message}`;
  return e.message ? String(e.message) : String(e);
}

/** Normalize script-supplied file data (Uint8Array | number[] | string) to bytes. */
function toBytes(data) {
  if (data == null) return new Uint8Array(0);
  if (data instanceof Uint8Array) return data;
  if (Array.isArray(data)) return Uint8Array.from(data);
  if (typeof data === "string") return _encoder.encode(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return new Uint8Array(0);
}

/** Resolve a wasm source (bytes | ArrayBuffer | URL/path string) to bytes. */
async function resolveWasmBytes(source) {
  if (source instanceof Uint8Array) return source;
  if (source instanceof ArrayBuffer) return new Uint8Array(source);
  if (typeof source !== "string") {
    throw new TypeError("BoaRuntime: wasm source must be bytes, ArrayBuffer, or URL/path string");
  }
  const isNode =
    typeof process !== "undefined" && process.versions && process.versions.node;
  const isHttp = /^https?:|^file:|^data:/.test(source);
  if (isNode && !isHttp) {
    const { readFile } = await nodeImport("fs/promises");
    return new Uint8Array(await readFile(source));
  }
  const resp = await fetch(source);
  if (!resp.ok) throw new Error(`BoaRuntime: failed to fetch ${source}: ${resp.status}`);
  return new Uint8Array(await resp.arrayBuffer());
}

/** Error thrown when a script throws or rejects. */
export class ScriptError extends Error {
  constructor(message) {
    super(message);
    this.name = "ScriptError";
  }
}

// ---- capabilities (kernel/caps) ----

const FS_MODES = new Set(["none", "readonly", "readwrite"]);
/** Router tiers whose spawn capability lives under another caps.spawn key. */
const TIER_FACET = { "wasm-app": "wasm" };

/** Absolute, normalized form of a script path ("."/".." folded; relative = from "/"). */
function normalizePath(p) {
  if (typeof p !== "string") throw new TypeError("path must be a string");
  if (p.includes("\0")) throw new TypeError("path contains a NUL byte");
  const out = [];
  for (const seg of p.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") out.pop();
    else out.push(seg);
  }
  return "/" + out.join("/");
}

/**
 * The script's capabilities as a kernel Capabilities record (spec §7.3):
 * `caps` if given, else derived from `expose` (+ `expose.scopes`), and never
 * more than the host process holds (`host.caps`).
 */
function scriptCaps(caps, expose, host) {
  let c;
  if (caps) {
    c = normalizeCaps(caps);
  } else {
    c = normalizeCaps(fromExposeConfig({ ...expose, fs: FS_MODES.has(expose.fs) ? expose.fs : "none" }));
    if (Array.isArray(expose.scopes)) c.fs.scopes = expose.scopes.map(normalizePath);
  }
  if (host.caps) {
    const facet = capsSubsetViolation(c, normalizeCaps(host.caps));
    if (facet) throw KernelError.capDenied(facet, `script capabilities exceed the host's (${facet})`);
  }
  return c;
}

/** Where `norm` really lives: symlinks resolved by the host (a missing leaf via its directory). */
function realTarget(fs, norm) {
  if (typeof fs.realpath !== "function") return norm;
  const r = fs.realpath(norm);
  if (typeof r === "string") return normalizePath(r);
  const i = norm.lastIndexOf("/");
  if (i <= 0) return norm;
  const dir = fs.realpath(norm.slice(0, i));
  return typeof dir === "string" ? normalizePath(dir + "/" + norm.slice(i + 1)) : norm;
}

/**
 * Check fs op `opName` for script path `p` with the kernel's checkCap — on the
 * normalized name and on its symlink target — and return the target (the path
 * the host then operates on, so the checked path is the used path).
 */
function fsTarget(caps, fs, opName, p) {
  const norm = normalizePath(p);
  // Whole-file reads/writes by path are opens to the kernel (fs.read/fs.write
  // are fd-addressed there, scoped at open time): check them as such.
  const [op, args] = opName === "fs.read" ? ["fs.open", { flags: O_RDONLY }]
    : opName === "fs.write" ? ["fs.open", { flags: O_WRONLY | O_CREAT | O_TRUNC }]
    : [opName, {}];
  checkCap(OP[op], { ...args, path: norm }, caps);
  const real = realTarget(fs, norm);
  if (real !== norm) checkCap(OP[op], { ...args, path: real }, caps);
  return real;
}

// Linux open(2) flag values, as the kernel VFS speaks them.
const O_RDONLY = 0, O_WRONLY = 1, O_CREAT = 0x40, O_TRUNC = 0x200;

/** proc.spawn check against the tier the host's router resolves `argv` to. */
function spawnCheck(caps, host, argv) {
  const tier = (typeof host.route === "function" && host.route(argv)) || "vm";
  checkCap(OP["proc.spawn"], { tier: TIER_FACET[tier] ?? tier }, caps);
}

/** A `limits` value as the engine config expects it (undefined = engine default). */
function limitValue(n) {
  if (n == null) return undefined;
  if (n === Infinity) return Number.MAX_SAFE_INTEGER;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

const TIMED_OUT = Symbol("timed-out");

/** `p`, or TIMED_OUT once `deadline` (ms epoch) passes first. */
function raceDeadline(p, deadline) {
  if (!Number.isFinite(deadline)) return p;
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => resolve(TIMED_OUT), Math.max(0, deadline - Date.now()));
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

/**
 * Wrap every function export: anything thrown out of boa.wasm — a trap
 * (RuntimeError: heap cap, shadow-stack overflow) or a host stack overflow
 * (RangeError) that unwound through its frames — marks the runtime trapped
 * and surfaces as a ScriptError. (The imports below catch their own errors,
 * so nothing is thrown through wasm on purpose.) A trapped runtime refuses all
 * calls: its Rust state was abandoned mid-update; only a reload is safe.
 */
function guardExports(raw, rt) {
  const out = {};
  for (const [name, v] of Object.entries(raw)) {
    if (typeof v !== "function") {
      out[name] = v;
      continue;
    }
    out[name] = (...args) => {
      if (rt._trapped) throw rt._trapError();
      try {
        return v(...args);
      } catch (e) {
        if (!rt._trapped) rt._trapped = e;
        throw rt._trapError();
      }
    };
  }
  return out;
}

// ============================================================
// BoaRuntime — one wasm instance, many engines/contexts
// ============================================================

/**
 * The Boa JavaScript engine compiled to wasm: `BoaRuntime.load(wasm)` once, then `createEngine()`
 * per sandbox.
 */
export class BoaRuntime {
  /**
   * Compile + instantiate boa.wasm. `source` is bytes, ArrayBuffer, or URL/path.
   * @param {object} [opts]
   * @param {number} [opts.maxHeapBytes] heap cap for the whole instance (all
   *   engines; default 256 MiB). Exceeding it traps the instance (see `trapped`).
   */
  static async load(source, opts = {}) {
    const rt = new BoaRuntime();
    await rt._init(source, opts);
    return rt;
  }

  constructor() {
    /** @type {WebAssembly.Exports} */
    this._exports = null;
    /** Unguarded exports (memory + diagnostics that are safe after a trap). */
    this._raw = null;
    /** Global host-function table (fn_id -> JS callback) shared across engines. */
    this._hostFns = [];
    /** The engine whose context is currently executing (set around every wasm call). */
    this._active = null;
    /** The RuntimeError that trapped this instance, once one has. */
    this._trapped = null;
  }

  /** True once boa.wasm has trapped; the runtime must then be reloaded. */
  get trapped() {
    return !!this._trapped;
  }

  _trapError() {
    const heap = this._raw?.boa_heap_exhausted?.() ? ` — heap limit of ${this._raw.boa_set_heap_limit(0)} bytes exceeded` : "";
    return new ScriptError(
      `boa.wasm trapped (${this._trapped?.message ?? "unknown"}${heap}); this runtime is unusable — reload it with BoaRuntime.load()`,
    );
  }

  /** @param {any} source @param {{ maxHeapBytes?: number }} [opts] */
  async _init(source, { maxHeapBytes } = {}) {
    const bytes = await resolveWasmBytes(source);
    const rt = this;
    const imports = {
      env: {
        host_random(ptr, len) {
          const view = new Uint8Array(rt._raw.memory.buffer, ptr, len);
          // getRandomValues takes at most 64 KiB per call.
          if (_crypto) for (let o = 0; o < len; o += 65536) _crypto.getRandomValues(view.subarray(o, Math.min(len, o + 65536)));
          else for (let i = 0; i < len; i++) view[i] = (Math.random() * 256) | 0;
        },
        host_now_millis() {
          return Date.now();
        },
        host_tz_offset(unixSecs) {
          // getTimezoneOffset is minutes WEST of UTC; we want seconds EAST.
          return -new Date(unixSecs * 1000).getTimezoneOffset() * 60;
        },
        host_write(stream, ptr, len) {
          const text = rt._readStr(ptr, len);
          const eng = rt._active;
          const sink = stream === STREAM_STDERR ? eng && eng._onStderr : eng && eng._onStdout;
          // A JS exception must never unwind through wasm frames (it would
          // skip Rust cleanup and wedge the instance): a throwing sink loses
          // this chunk, nothing more.
          try {
            if (sink) sink(text);
            else if (stream === STREAM_STDERR) (globalThis.process?.stderr?.write?.bind(globalThis.process.stderr) ?? ((t) => console.error(t.replace(/\n$/, ""))))(text);
            else (globalThis.process?.stdout?.write?.bind(globalThis.process.stdout) ?? ((t) => console.log(t.replace(/\n$/, ""))))(text);
          } catch { /* see above */ }
        },
        host_call(fnId, argsPtr, argsLen) {
          const fn = rt._hostFns[fnId];
          const eng = rt._active;
          let reply;
          try {
            if (eng && eng._deadline && Date.now() >= eng._deadline) {
              // Past the watchdog deadline: an uncatchable RuntimeLimit in the engine.
              reply = JSON.stringify({ error: "script timed out", timedOut: true });
            } else {
              const args = rt._parseArgs(argsPtr, argsLen);
              const value = fn ? fn(...args) : null;
              reply = JSON.stringify({ value: value === undefined ? null : value });
            }
          } catch (e) {
            // A nested engine call trapped the instance: keep unwinding.
            if (rt._trapped) throw e;
            reply = JSON.stringify({ error: errMsg(e) });
          }
          // Rust takes ownership of this buffer and frees it.
          const { ptr, len } = rt._alloc(reply);
          return rt._pack(ptr, len);
        },
        host_call_async(fnId, argsPtr, argsLen, promiseId) {
          const eng = rt._active;
          if (!eng) return; // no engine to settle it into
          const fn = rt._hostFns[fnId];
          let args;
          try {
            args = rt._parseArgs(argsPtr, argsLen);
          } catch (e) {
            eng._inflight.set(promiseId, Promise.resolve({ id: promiseId, ok: false, error: errMsg(e) }));
            return;
          }
          const p = Promise.resolve()
            .then(() => (fn ? fn(...args) : null))
            .then((value) => ({ id: promiseId, ok: true, value: value === undefined ? null : value }))
            .catch((e) => ({ id: promiseId, ok: false, error: errMsg(e) }));
          eng._inflight.set(promiseId, p);
        },
      },
    };
    const { instance } = await WebAssembly.instantiate(bytes, imports);
    this._raw = instance.exports;
    this._exports = guardExports(instance.exports, this);

    const v = this.version();
    if (v.abi !== ABI_VERSION) {
      throw new Error(`BoaRuntime: boa.wasm ABI ${v.abi} != loader ABI ${ABI_VERSION}`);
    }
    this._info = v;
    if (maxHeapBytes != null) {
      if (typeof this._exports.boa_set_heap_limit !== "function") {
        throw new Error("BoaRuntime: this boa.wasm has no heap limit (rebuild it: make build-boa)");
      }
      this._exports.boa_set_heap_limit(Math.min(Math.max(1, Math.floor(maxHeapBytes)), 0xffffffff));
    }
  }

  // ---- memory helpers (re-read buffer each time; it detaches on growth) ----

  _readStr(ptr, len) {
    if (!ptr || !len) return "";
    return _decoder.decode(new Uint8Array(this._raw.memory.buffer, ptr, len));
  }

  _parseArgs(ptr, len) {
    const s = this._readStr(ptr, len);
    return s ? JSON.parse(s) : [];
  }

  /** Allocate a wasm buffer and copy `s` in. Returns {ptr,len}. */
  _alloc(s) {
    const bytes = _encoder.encode(s);
    const len = bytes.length;
    if (len === 0) return { ptr: 0, len: 0 };
    const ptr = this._exports.boa_alloc(len);
    if (!ptr) throw new ScriptError(`boa.wasm: out of memory allocating ${len} bytes (heap limit)`);
    new Uint8Array(this._raw.memory.buffer, ptr, len).set(bytes);
    return { ptr, len };
  }

  _free(ptr, len) {
    if (ptr && len) this._exports.boa_free(ptr, len);
  }

  /** Pack a (ptr,len) pair as the i64 the host_call import must return. */
  _pack(ptr, len) {
    return (BigInt(ptr >>> 0) << 32n) | BigInt(len >>> 0);
  }

  /** Read a packed-string export return, free it, and JSON-parse it. */
  _takeJson(packed) {
    const big = BigInt(packed);
    const ptr = Number(big >> 32n);
    const len = Number(big & 0xffffffffn);
    if (!ptr || !len) return {};
    const s = this._readStr(ptr, len);
    this._free(ptr, len);
    return JSON.parse(s);
  }

  /** Run `fn` (which calls a wasm export) with this engine marked active. */
  _withActive(engine, fn) {
    const prev = this._active;
    this._active = engine;
    try {
      return fn();
    } finally {
      this._active = prev;
    }
  }

  // ---- public API ----

  /** `{ engine, wrapper, abi }` reported by boa.wasm. */
  version() {
    return this._takeJson(this._exports.boa_version());
  }

  /**
   * Create a scripting engine (one Boa context).
   *
   * @param {object} [opts]
   * @param {object} [opts.host]        Driver: { fs:{readText,readFile,list,exists,writeFile,realpath?}, run, exec, sh, node, log,
   *                                    caps?, route? }. `host.caps` (kernel Capabilities of the embedding process) bounds the
   *                                    script's; `host.route(argv)` names the tier a command resolves to (default "vm");
   *                                    `run/exec/sh` receive `{ caps }` (the script's) as a second argument.
   * @param {object} [opts.expose]      Capabilities shorthand: { fs:"none"|"readonly"|"readwrite", scopes?: string[], run, node, catalog }
   * @param {object} [opts.caps]        Kernel Capabilities (kernel/caps) — overrides `expose` for fs/run/node
   * @param {string} [opts.globalName]  Bridge global (default "nano")
   * @param {object} [opts.env]         Read-only key/value bag injected as `<global>.env`
   * @param {string[]} [opts.webapis]   boa_runtime globals: console|encoding|url|timers (default ["console"])
   * @param {object} [opts.limits]      { loopIterations (per call frame; default 10_000_000), recursion (call depth;
   *                                    default 400) } — `Infinity` lifts a limit. Exceeding one is a ScriptError the
   *                                    script cannot catch.
   * @param {number} [opts.timeoutMs]   Watchdog per eval/evalModule (0 = none). On expiry the engine is disposed and
   *                                    the call rejects with a ScriptError. The engine runs on the CALLER's thread, so
   *                                    this is cooperative, enforced at these points: the script body of `eval` is
   *                                    preempted between bytecode slices; promise jobs (code after `await`, `.then`
   *                                    callbacks) refuse to start; sync host calls and console output fail; pending
   *                                    async host calls stop being awaited. It can NOT interrupt one synchronous stretch
   *                                    that runs inside a native-invoked callback (e.g. an `Array.prototype.map` /
   *                                    `sort` callback, a getter, a single promise job) or an ES module body: those are
   *                                    bounded only by `limits`.
   * @param {boolean} [opts.syncOnly]   Expose only synchronous bridge members
   */
  createEngine(opts = {}) {
    const {
      host = {},
      expose = {},
      caps,
      globalName = "nano",
      env = {},
      webapis,
      limits = {},
      timeoutMs = 0,
      syncOnly = false,
    } = opts;

    // Resolve capabilities first: an escalation must fail before a context exists.
    const effectiveCaps = scriptCaps(caps, expose, host);

    const cfg = {
      webapis: webapis || ["console"],
      limits: {
        loopIterations: limitValue(limits.loopIterations),
        recursion: limitValue(limits.recursion),
      },
    };
    const { ptr, len } = this._alloc(JSON.stringify(cfg));
    let ctx;
    try {
      ctx = this._exports.boa_context_create(ptr, len);
    } finally {
      this._free(ptr, len);
    }
    if (!ctx) throw new Error("BoaRuntime: boa_context_create failed");

    const engine = new BoaEngine(this, ctx, { timeoutMs, syncOnly });
    try {
      this._installBridge(engine, { host, expose, caps: effectiveCaps, globalName, env, syncOnly });
    } catch (e) {
      engine.dispose();
      throw e;
    }
    return engine;
  }

  /** One-shot: create an engine, evaluate `source`, dispose, return the value. */
  async script(source, opts = {}) {
    const engine = this.createEngine(opts);
    try {
      return await engine.eval(source);
    } finally {
      engine.dispose();
    }
  }

  // ---- bridge assembly ----

  /** Register a host callback, returning the internal global name bound to it. */
  _registerFn(engine, fn, isAsync) {
    const fnId = this._hostFns.push(fn) - 1;
    const name = `__nano_h${fnId}`;
    const { ptr, len } = this._alloc(name);
    try {
      const ok = this._exports.boa_register_host_fn(engine._ctx, ptr, len, fnId, isAsync ? 1 : 0);
      if (!ok) throw new Error(`BoaRuntime: failed to register ${name}`);
    } finally {
      this._free(ptr, len);
    }
    return name;
  }

  /**
   * Build the script-facing bridge global from the script's capabilities, then
   * freeze it. Ungranted members are never registered, so they simply don't
   * exist in the sandbox; granted ones run the kernel's checkCap on every call.
   */
  _installBridge(engine, { host, expose, caps, globalName, env, syncOnly }) {
    const fs = host.fs || {};
    const fsMode = caps.fs.mode;
    const reg = (fn, isAsync) => this._registerFn(engine, fn, isAsync && !syncOnly);
    const at = (op, p) => fsTarget(caps, fs, op, p);

    const members = []; // "key: <expr>" strings assembled into the global

    // Filesystem (synchronous — MemFS is sync).
    if (fsMode === "readonly" || fsMode === "readwrite") {
      const rt = reg((p) => {
        const path = at("fs.read", p);
        return fs.readText ? fs.readText(path) ?? null : null;
      }, false);
      const rf = reg((p) => {
        const path = at("fs.read", p);
        const u = fs.readFile ? fs.readFile(path) : null;
        return u ? Array.from(toBytes(u)) : null;
      }, false);
      const rl = reg((p) => {
        const path = at("fs.readdir", p);
        return fs.list ? fs.list(path) ?? null : null;
      }, false);
      const re = reg((p) => {
        const path = at("fs.stat", p);
        return fs.exists ? !!fs.exists(path) : false;
      }, false);
      const fsParts = [
        `readText: ${rt}`,
        // re-wrap the byte array the host returns as a Uint8Array for the script
        `readFile: (p) => { const a = ${rf}(p); return a == null ? null : new Uint8Array(a); }`,
        `list: ${rl}`,
        `exists: ${re}`,
      ];
      if (fsMode === "readwrite") {
        const rw = reg((p, data) => {
          const path = at("fs.write", p);
          if (fs.writeFile) fs.writeFile(path, toBytes(data));
          return null;
        }, false);
        fsParts.push(`writeFile: (p, d) => ${rw}(p, d instanceof Uint8Array ? Array.from(d) : d)`);
      }
      members.push(`fs: Object.freeze({ ${fsParts.join(", ")} })`);
    }

    // Command execution (asynchronous — steps the VM). Checked against the
    // tier the command resolves to; the host gets the script's caps so a
    // foreign-tier child is attenuated to them.
    if (caps.spawn.vm && !syncOnly) {
      const run = reg((cmd) => {
        spawnCheck(caps, host, String(cmd).trim().split(/\s+/));
        return host.run(cmd, { caps });
      }, true);
      members.push(`run: ${run}`);
      if (host.sh) {
        members.push(`sh: ${reg((line) => {
          spawnCheck(caps, host, ["sh", "-c", String(line)]);
          return host.sh(line, { caps });
        }, true)}`);
      }
      if (host.exec) {
        members.push(`exec: ${reg((argv) => {
          spawnCheck(caps, host, Array.isArray(argv) ? argv.map(String) : [String(argv)]);
          return host.exec(argv, { caps });
        }, true)}`);
      }
    }
    if (caps.spawn.node && host.node && !syncOnly) {
      members.push(`node: ${reg((args) => {
        checkCap(OP["proc.spawn"], { tier: "node" }, caps);
        return host.node(args, { caps });
      }, true)}`);
    }

    // Catalog (asynchronous — fetch + verify + write the VFS). A script can load
    // apps on demand: `await nano.catalog.install("ripgrep"); nano.run("rg ...")`.
    // Gated by expose.catalog; the VM must have a catalog wired (vm.useCatalog).
    if (expose.catalog && host.catalog && !syncOnly) {
      const parts = [`install: ${reg((ref, opts) => host.catalog.install(ref, opts), true)}`];
      if (host.catalog.installBundle) {
        parts.push(`installBundle: ${reg((slug, opts) => host.catalog.installBundle(slug, opts), true)}`);
      }
      members.push(`catalog: Object.freeze({ ${parts.join(", ")} })`);
    }

    // Host-side logging (synchronous).
    const log = reg((...args) => {
      if (host.log) host.log(...args);
      else console.log(...args);
      return null;
    }, false);
    members.push(`log: ${log}`);

    // Injected env bag (read-only data).
    members.push(`env: Object.freeze(${JSON.stringify(env || {})})`);

    const prelude = `globalThis[${JSON.stringify(globalName)}] = Object.freeze({ ${members.join(", ")} });`;
    const res = this._withActive(engine, () => engine._rawEval(prelude));
    if (!res.ok) throw new Error(`BoaRuntime: bridge install failed: ${res.error}`);
  }
}

// ============================================================
// BoaEngine — one Boa context
// ============================================================

/**
 * One sandboxed script context: evaluate code that reaches the host only through the `expose`d
 * capabilities, checked by the kernel.
 */
export class BoaEngine {
  constructor(runtime, ctx, { timeoutMs = 0, syncOnly = false } = {}) {
    this._runtime = runtime;
    this._ctx = ctx;
    this._timeoutMs = timeoutMs;
    this._syncOnly = syncOnly;
    this._disposed = false;
    /** Watchdog deadline of the current eval (ms epoch; 0 = none). */
    this._deadline = 0;
    /** promise_id -> Promise<{id,ok,value|error}> for in-flight async host calls. */
    this._inflight = new Map();
    this._onStdout = null;
    this._onStderr = null;
  }

  /** Route console.log/info output (stdout). */
  onStdout(fn) {
    this._onStdout = fn;
    return this;
  }
  /** Route console.warn/error output (stderr). */
  onStderr(fn) {
    this._onStderr = fn;
    return this;
  }

  /** Evaluate `source`; resolves with the (JSON-marshalled) result value. */
  async eval(source) {
    this._assertLive();
    this._arm();
    const env = this._runtime._withActive(this, () => this._rawEval(source));
    return this._settle(env);
  }

  /** Evaluate `source` as an ES module. Always async (module eval is a promise). */
  async evalModule(source, specifier = "") {
    this._assertLive();
    this._arm();
    const env = this._runtime._withActive(this, () => {
      const s = this._runtime._alloc(source);
      const sp = this._runtime._alloc(specifier);
      try {
        const packed = this._runtime._exports.boa_eval_module(this._ctx, s.ptr, s.len, sp.ptr, sp.len);
        return this._runtime._takeJson(packed);
      } finally {
        this._runtime._free(s.ptr, s.len);
        this._runtime._free(sp.ptr, sp.len);
      }
    });
    return this._settle(env);
  }

  /** Register a host function callable from scripts. Async by default. */
  registerFunction(name, fn, { async: isAsync = true } = {}) {
    this._assertLive();
    const fnId = this._runtime._hostFns.push((...args) => fn(...args)) - 1;
    const a = this._runtime._alloc(name);
    try {
      const ok = this._runtime._exports.boa_register_host_fn(
        this._ctx,
        a.ptr,
        a.len,
        fnId,
        isAsync && !this._syncOnly ? 1 : 0,
      );
      if (!ok) throw new Error(`registerFunction(${name}) failed`);
    } finally {
      this._runtime._free(a.ptr, a.len);
    }
    return this;
  }

  /** Define a plain-data global from a JSON-able value. */
  defineGlobal(name, value) {
    this._assertLive();
    const n = this._runtime._alloc(name);
    const v = this._runtime._alloc(JSON.stringify(value === undefined ? null : value));
    try {
      const ok = this._runtime._exports.boa_define_global(this._ctx, n.ptr, n.len, v.ptr, v.len);
      if (!ok) throw new Error(`defineGlobal(${name}) failed`);
    } finally {
      this._runtime._free(n.ptr, n.len);
      this._runtime._free(v.ptr, v.len);
    }
    return this;
  }

  /** Free the engine and its heap in the runtime; the engine is unusable afterwards. */
  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    if (this._runtime._trapped) return; // the instance is gone; nothing to free
    this._runtime._exports.boa_context_dispose(this._ctx);
  }

  // ---- internals ----

  _assertLive() {
    if (this._disposed) throw new Error("BoaEngine: context disposed");
  }

  /** Arm the watchdog for the eval starting now (engine-side when supported). */
  _arm() {
    this._deadline = this._timeoutMs ? Date.now() + this._timeoutMs : 0;
    const set = this._runtime._exports.boa_set_deadline;
    if (set) set(this._ctx, this._deadline);
  }

  _timedOut() {
    this.dispose();
    return new ScriptError(`script timed out after ${this._timeoutMs}ms`);
  }

  _pastDeadline() {
    return this._deadline > 0 && Date.now() >= this._deadline;
  }

  /** Run a raw eval and return the `{ok, pending, value|error}` envelope. */
  _rawEval(source) {
    const { ptr, len } = this._runtime._alloc(source);
    try {
      const packed = this._runtime._exports.boa_eval(this._ctx, ptr, len);
      return this._runtime._takeJson(packed);
    } finally {
      this._runtime._free(ptr, len);
    }
  }

  /** Resolve a settled-or-pending envelope to the final value, driving async work. */
  async _settle(env) {
    if (env.timedOut) {
      this._disposed = true; // boa.wasm already dropped the stopped context
      throw new ScriptError(`script timed out after ${this._timeoutMs}ms`);
    }
    if (!env.ok) {
      if (this._pastDeadline()) throw this._timedOut();
      throw new ScriptError(env.error || "script error");
    }
    if (!env.pending) return env.value;
    return this._pump();
  }

  /** Async tier: pump the job queue and service async host calls until settled. */
  async _pump() {
    const deadline = this._deadline > 0 ? this._deadline : Infinity;
    for (;;) {
      // Drain microtasks; settles promises whose host calls already resolved and
      // may issue further async host calls (recorded into _inflight).
      this._runtime._withActive(this, () => this._runtime._exports.boa_run_jobs(this._ctx));

      const r = this._runtime._withActive(this, () => this._readResult());
      if (r.ready) {
        if (r.ok) return r.value;
        if (this._pastDeadline()) throw this._timedOut();
        throw new ScriptError(r.error || "script rejected");
      }

      if (Date.now() >= deadline) throw this._timedOut();
      if (this._inflight.size === 0) {
        throw new ScriptError("script did not settle (no pending host work)");
      }

      // Wait for the current batch of async host calls (no longer than the
      // deadline) and feed results back in.
      const batch = [...this._inflight.values()];
      this._inflight.clear();
      const settled = await raceDeadline(Promise.all(batch), deadline);
      if (settled === TIMED_OUT) throw this._timedOut();
      if (this._disposed) throw new Error("BoaEngine: context disposed");
      this._runtime._withActive(this, () => {
        for (const s of settled) {
          if (s.ok) this._resolve(s.id, { value: s.value });
          else this._reject(s.id, { error: s.error });
        }
      });
    }
  }

  _readResult() {
    return this._runtime._takeJson(this._runtime._exports.boa_take_result(this._ctx));
  }

  _resolve(promiseId, payload) {
    const { ptr, len } = this._runtime._alloc(JSON.stringify(payload));
    try {
      this._runtime._exports.boa_resolve(this._ctx, promiseId, ptr, len);
    } finally {
      this._runtime._free(ptr, len);
    }
  }

  _reject(promiseId, payload) {
    const { ptr, len } = this._runtime._alloc(JSON.stringify(payload));
    try {
      this._runtime._exports.boa_reject(this._ctx, promiseId, ptr, len);
    } finally {
      this._runtime._free(ptr, len);
    }
  }
}

/**
 * Offer Boa to the kernel's other runners: NanoVM.scripting() uses the
 * kernel's "scripting" provider instead of importing this module.
 * @param {import("../../../kernel/kernel.mjs").Kernel} kernel
 * @returns {() => void} unregister
 */
export function registerBoaScripting(kernel) {
  return kernel.provide("scripting", BoaRuntime);
}

export default BoaRuntime;
