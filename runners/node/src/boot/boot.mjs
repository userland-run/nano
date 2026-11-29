// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

// nodert/src/boot/boot.mjs — the nodert boot orchestrator (spec §8.2). This is
// the nodert-owned "loader shim" (allowed below/around internalBinding, P2).
// It builds primordials from the vendored per_context scripts verbatim, wires
// the internalBinding registry, brings up process/Buffer/console/timers/fs,
// and runs the user program on the host engine over the Syscall Bus.
//
// M0 scope: process identity, Buffer, console, timers, fs (sync+promises),
// CJS require of upstream pure modules (path, punycode, querystring, events,
// string_decoder) + a bus-backed fs. Streams + upstream fs.js/console are M1.

import { ensureInit, sourceOf, hasModule, builtinIds } from "./lib-bundle.mjs";
import { createBindings } from "../bindings/index.mjs";
import { EventLoop } from "../uv/loop.mjs";
import { makeBuffer } from "./buffer.mjs";
import { makeConsole } from "./console.mjs";
import { makeFsModule } from "./fs.mjs";
import { makeCrypto } from "./crypto.mjs";
import { makeNet } from "./net.mjs";
import { makeHttp } from "./http.mjs";
import { createEsmLoader } from "../loader/esm.mjs";
import { makeWorkerThreads } from "./worker_threads.mjs";

// Upstream lib modules we run VERBATIM in M0 (pure or near-pure — their
// dependency closure is satisfied by the bindings + primordials).
const REAL_UPSTREAM = new Set([
  "path", "punycode", "querystring", "events", "string_decoder",
  "internal/util/types", "internal/errors",
]);

/**
 * @param {{ init: object, sync: (op: string, args?: object) => object,
 *           async: import("../../../../kernel/bus/client.mjs").BusClient,
 *           fixtures: object }} ctx
 */
async function boot(ctx) {
  const { init, sync, async: busAsync, fixtures } = ctx;
  await ensureInit(init);

  // 1. primordials from per_context (verbatim, R2).
  const primordials = { __proto__: null };
  const privateSymbols = new Proxy({ __proto__: null }, {
    get(t, p) { if (typeof p !== "string") return undefined; if (!(p in t)) t[p] = Symbol(p); return t[p]; },
  });
  for (const id of ["internal/per_context/primordials", "internal/per_context/domexception", "internal/per_context/messageport"]) {
    const src = sourceOf(id);
    if (!src) continue;
    try { new Function("exports", "primordials", "privateSymbols", src)({}, primordials, privateSymbols); }
    catch { /* messageport/domexception may reference host globals — non-fatal in M0 */ }
  }

  // Web-platform globals Node exposes that the vendored lib relies on. The
  // per_context/domexception install is best-effort (§8.2); ensure the global
  // exists for internal/abort_controller etc.
  if (typeof globalThis.DOMException !== "function") {
    globalThis.DOMException = class DOMException extends Error {
      constructor(message = "", name = "Error") { super(message); this.name = name; this.code = 0; }
    };
  }

  // 2. host state feeding the process_methods/timers bindings + the loop.
  const loop = new EventLoop({ now: () => performance.now() });
  let exitCode = 0;
  let exited = false;
  const hostState = {
    pid: init.pid,
    tickInfo: new Uint8Array(2),
    immediateInfo: new Uint32Array(3),
    timeoutInfo: new Int32Array(1),
    uvNow: () => Math.floor(performance.now()),
    hrtimeBigInt: () => BigInt(Math.round(performance.now() * 1e6)),
    cwd: () => process.cwd(),
    chdir: (d) => { proc.cwd = d; try { sync("proc.chdir", { path: d }); } catch {} },
    env: () => proc.env,
    kill: () => 0,
    exit: (code) => doExit(code ?? 0),
    scheduleTimer: () => {}, toggleTimerRef: () => {}, toggleImmediateRef: () => {},
  };

  const internalBinding = createBindings({ fixtures, syncCall: sync, privateSymbols, hostState });

  // 3. CJS loader over the bundle (upstream) + nodert shims.
  const moduleCache = new Map();
  const shimCache = new Map();
  globalThis.__nodert_require = requireModule; // used by util.defineLazyProperties
  // Require a user CJS module by absolute path (ESM→CJS interop in the loader).
  globalThis.__nodert_require_path = (path) => compileUser(path);

  function requireModule(id, fromDir = "/") {
    const norm = id.replace(/^node:/, "");
    if (shimCache.has(norm)) return shimCache.get(norm);

    // nodert-provided modules (the M0 bring-up set).
    const shim = shimFactory(norm);
    if (shim) { const ex = shim(); shimCache.set(norm, ex); return ex; }

    // Relative / absolute / bare user modules resolve over the VFS.
    if (/^\.\.?\//.test(id) || id.startsWith("/") || (!hasModule(norm) && !isNodeBuiltinName(norm))) {
      const resolved = resolveUserModule(id, fromDir);
      if (resolved) return compileUser(resolved);
    }

    if (moduleCache.has(norm)) return moduleCache.get(norm).exports;
    // upstream lib modules run verbatim (builtins + internals).
    if (hasModule(norm)) return compileUpstream(norm);
    throw makeError("MODULE_NOT_FOUND", `Cannot find module '${id}'`);
  }

  function isNodeBuiltinName(n) {
    return ["fs", "path", "os", "util", "events", "stream", "crypto", "net", "http", "https", "url", "querystring", "punycode", "string_decoder", "assert", "buffer", "zlib", "child_process", "process", "worker_threads", "sqlite"].includes(n);
  }

  // Resolve a user module path over the VFS (relative, absolute, or a
  // node_modules walk for bare specifiers). Returns a realpath or null.
  function resolveUserModule(id, fromDir) {
    const exists = (p) => { try { sync("fs.access", { path: p }); return true; } catch { return false; } };
    const isDir = (p) => { try { return sync("fs.stat", { path: p }).isDir; } catch { return false; } };
    const tryFile = (p) => {
      for (const e of ["", ".js", ".cjs", ".mjs", ".json", ".ts"]) if (exists(p + e) && !isDir(p + e)) return p + e;
      if (isDir(p)) {
        if (exists(p + "/package.json")) {
          try { const main = JSON.parse(sync_readFile(p + "/package.json")).main ?? "index.js"; const m = tryFile(joinPath(p, main)); if (m) return m; } catch {}
        }
        for (const idx of ["/index.js", "/index.cjs", "/index.json"]) if (exists(p + idx)) return p + idx;
      }
      return null;
    };
    if (id.startsWith("/")) return tryFile(id);
    if (/^\.\.?\//.test(id)) return tryFile(joinPath(fromDir, id));
    // bare: walk node_modules upward
    let dir = fromDir;
    for (;;) {
      const hit = tryFile(joinPath(dir, "node_modules/" + id));
      if (hit) return hit;
      if (dir === "/" || dir === "") break;
      dir = dir.slice(0, dir.lastIndexOf("/")) || "/";
    }
    return null;
  }

  function compileUser(path) {
    if (moduleCache.has(path)) return moduleCache.get(path).exports;
    const raw = sync_readFile(path);
    if (path.endsWith(".json")) { const ex = JSON.parse(raw); moduleCache.set(path, { exports: ex, loaded: true }); return ex; }
    let src = stripShebang(raw);
    if (/\.ts$/.test(path)) { try { src = sync("svc.invoke", { service: "swc", method: "transform", payload: { code: src } }).result.code; } catch {} }
    const dir = path.slice(0, path.lastIndexOf("/")) || "/";
    const mod = { exports: {}, id: path, filename: path, loaded: false, paths: [] };
    moduleCache.set(path, mod);
    const req = (spec) => requireModule(spec, dir);
    req.resolve = (spec) => resolveUserModule(spec, dir) ?? spec;
    req.cache = {};
    // Node's real CJS wrapper params only (see CJS_WRAPPER_NOTE in runMain).
    const fn = new Function("exports", "require", "module", "__filename", "__dirname",
      `${src}\n//# sourceURL=${path}`);
    fn.call(mod.exports, mod.exports, req, mod, path, dir);
    mod.loaded = true;
    return mod.exports;
  }

  function joinPath(a, b) {
    if (b.startsWith("/")) b = b.slice(1), a = "/";
    const parts = (a + "/" + b).split("/"); const out = [];
    for (const s of parts) { if (s === "" || s === ".") continue; if (s === "..") out.pop(); else out.push(s); }
    return "/" + out.join("/");
  }

  function compileUpstream(norm) {
    const src = sourceOf(norm);
    const mod = { exports: {}, id: norm, loaded: false };
    moduleCache.set(norm, mod);
    const fn = new Function(
      "exports", "require", "module", "process", "internalBinding", "primordials",
      `${src}\n//# sourceURL=node:${norm}`
    );
    fn.call(mod.exports, mod.exports, requireModule, mod, process, internalBinding, primordials);
    mod.loaded = true;
    return mod.exports;
  }

  // 4. Buffer + process (identity from fixtures/spec §8.3).
  const Buffer = makeBuffer(internalBinding);
  globalThis.Buffer = Buffer;

  const proc = makeProcess();
  globalThis.process = proc;

  // process.stdout/stderr as REAL upstream Writable streams (M1) backed by the
  // stdio pipes over the bus. Falls back to lean writers if `stream` can't load.
  let consoleObj;
  try {
    const { Writable } = requireModule("stream");
    proc.stdout = makeStdioStream(Writable, 1, init.stdio?.isTTY?.[1]);
    proc.stderr = makeStdioStream(Writable, 2, init.stdio?.isTTY?.[2]);
    proc.stdin = makeStdinStream(requireModule("stream").Readable, init.stdio?.isTTY?.[0], init.stdinPipe);
    consoleObj = makeUpstreamConsole(proc.stdout, proc.stderr);
  } catch {
    proc.stdout = makeStdioWriter(writeStdout, init.stdio?.isTTY?.[1]);
    proc.stderr = makeStdioWriter(writeStderr, init.stdio?.isTTY?.[2]);
    proc.stdin = { isTTY: !!init.stdio?.isTTY?.[0], read: () => null, on: () => proc.stdin, resume: () => {}, pause: () => {}, setEncoding: () => proc.stdin };
  }
  if (!consoleObj) consoleObj = makeConsole({ write: writeStdout, writeErr: writeStderr, Buffer });
  globalThis.console = consoleObj;
  // As in Node, require("console") IS the global console (with .Console). The
  // upstream module's own global console is never bound to our stdio streams.
  try { if (!consoleObj.Console) Object.defineProperty(consoleObj, "Console", { value: requireModule("console").Console, writable: true, configurable: true }); } catch {}
  shimCache.set("console", consoleObj);

  // Timers wired to the loop.
  installTimers();
  installFetch();

  // Loop-handle ref API for long-lived async readers (sockets, worker ports,
  // watchers) so they keep the process alive like a libuv handle (§10.4).
  globalThis.__nodert_ref = () => loop.refHandle();
  globalThis.__nodert_unref = () => loop.unrefHandle();

  // child_process.fork IPC child side: process.send / process.on('message').
  if (init.ipcRead != null && !init.isWorker) {
    let sendBuf = "";
    proc.send = (message) => {
      if (init.ipcWrite == null) return false;
      const line = JSON.stringify({ v: message }) + "\n";
      sync("proc.pipe_write", { pipeId: init.ipcWrite, data: new TextEncoder().encode(line).buffer });
      return true;
    };
    proc.connected = true;
    proc.disconnect = () => { proc.connected = false; if (init.ipcWrite != null) { try { sync("proc.pipe_close", { pipeId: init.ipcWrite }); } catch {} } };
    loop.refHandle();
    (async () => {
      try {
        for (;;) {
          const r = await busAsync.call("proc.pipe_read", { pipeId: init.ipcRead });
          if (r.eof) break;
          sendBuf += new TextDecoder().decode(new Uint8Array(r.data));
          let nl;
          while ((nl = sendBuf.indexOf("\n")) >= 0) { const line = sendBuf.slice(0, nl); sendBuf = sendBuf.slice(nl + 1); if (line) try { proc.emit("message", JSON.parse(line).v); } catch {} }
        }
      } catch {} finally { loop.unrefHandle(); proc.connected = false; proc.emit("disconnect"); }
    })();
  }

  // Exit-promise plumbing (declared before the run so a synchronous program
  // that exits during runMain still resolves).
  let resolveExit;
  const exitP = new Promise((r) => { resolveExit = r; });
  loop._onExit = (code) => { try { sync("proc.exit", { code }); } catch {} resolveExit(code); };
  // Running out of work exits with process.exitCode (an explicit exit(code) wins).
  loop.naturalExitCode = () => (globalThis.process?.exitCode ?? 0) | 0;

  // 4b. Initialize the upstream internal modules that the full bootstrap/node.js
  // normally sets up (we run a lean boot, so do the load-bearing ones here).
  initUpstreamInternals();

  // 5. run the entry program.
  loop.onUncaught = (e) => {
    writeStderr(formatUncaught(e));
    doExit(1);
  };
  if (typeof addEventListener === "function") {
    addEventListener?.("unhandledrejection", (ev) => { writeStderr(formatUncaught(ev.reason)); doExit(1); });
  }

  const entrySource = init.source ?? (init.entryPath ? sync_readFile(init.entryPath) : "");
  const entryPath = init.entryPath ?? "[eval]";
  if (isEsmEntry(entryPath, entrySource)) {
    // ESM entries run through the blob-URL loader (async); errors surface as
    // uncaught → exit 1. The loop still runs for any pending async work.
    // The pending import()/evaluation is invisible to the loop's liveness
    // check, so hold a request open until it settles — otherwise an idle loop
    // can exit 0 before the module body has run (observed on Node 20).
    loop.refReq();
    runMainEsm(entrySource, entryPath)
      .catch((e) => { writeStderr(formatUncaught(e)); doExit(1); })
      .finally(() => loop.unrefReq());
    loop.start();
    return waitExit();
  }
  try {
    runMain(entrySource, entryPath);
  } catch (e) {
    writeStderr(formatUncaught(e));
    doExit(1);
    return waitExit();
  }
  // Drain the nextTick queue SYNCHRONOUSLY before yielding, so nextTicks
  // registered by the main script run before any promise microtask (Node's
  // nextTick > microtask priority, §10.1).
  loop._drainTicks();
  loop.start();
  return waitExit();

  // ---- helpers ----
  function isEsmEntry(path, source) {
    if (init.inputType === "module") return true;
    if (init.inputType === "commonjs") return false;
    if (/\.mjs$|\.mts$/.test(path)) return true;
    if (/\.cjs$/.test(path)) return false;
    // -e / .js / .ts: ESM if it uses top-level import/export syntax.
    return /(^|\n)\s*(import\s[\s\S]*?from\s|import\s*[{*'"]|export\s(default|const|let|var|function|class|\{|\*))/.test(source);
  }

  function esmLoaderHost() {
    return {
      cwd: proc.cwd(),
      readFile: (p) => sync_readFile(p),
      exists: (p) => { try { sync("fs.access", { path: p }); return true; } catch { return false; } },
      isDir: (p) => { try { return sync("fs.stat", { path: p }).isDir; } catch { return false; } },
      realpath: (p) => { try { return sync("fs.realpath", { path: p }).path; } catch { return p; } },
      mtime: (p) => { try { return sync("fs.stat", { path: p }).mtime; } catch { return 0; } },
      stripTypes: (code) => {
        try { return sync("svc.invoke", { service: "swc", method: "transform", payload: { code } }).result.code; }
        catch { return code; }
      },
    };
  }

  async function runMainEsm(source, filename) {
    // Make the CJS require reachable to ESM builtin facades.
    globalThis.__nodert_require = requireModule;
    const loader = createEsmLoader(esmLoaderHost());
    if (source != null && filename === "[eval]") {
      await loader.evalModule(source, "/[eval].mjs");
    } else if (init.source != null && init.entryPath == null) {
      await loader.evalModule(source, "/[eval].mjs");
    } else {
      await loader.run(filename);
    }
  }

  function initUpstreamInternals() {
    // debuglog: bootstrap/node.js calls initializeDebugEnv(NODE_DEBUG).
    try { requireModule("internal/util/debuglog").initializeDebugEnv(proc.env.NODE_DEBUG ?? ""); } catch {}
  }

  function computeArgv() {
    // Match Node's argv rules: `-e <code>` → ["node"] (the code is not in
    // argv); a script file → ["node", <path>, ...extraArgs].
    const a = init.argv ?? ["node"];
    const eIdx = a.indexOf("-e");
    if (init.source != null || eIdx >= 0) {
      // eval mode: keep only args AFTER the code (a[eIdx+2] onward).
      const rest = eIdx >= 0 ? a.slice(eIdx + 2) : [];
      return ["node", ...rest];
    }
    if (init.entryPath) return ["node", init.entryPath, ...a.slice(a.indexOf(init.entryPath) + 1 || a.length)];
    return ["node", ...a.slice(1)];
  }

  function makeProcess() {
    const emitter = {};
    const listeners = new Map();
    const p = {
      version: init.nodeLibVersion ?? "v25.4.0",
      versions: { node: (init.nodeLibVersion ?? "v25.4.0").slice(1), v8: "0.0", uv: "1.0", nodert: "0.0.1" },
      platform: "linux", // spec §8.3, DIV-001 (VM is riscv64)
      arch: "x64",
      argv: computeArgv(),
      argv0: "node",
      execArgv: [],
      execPath: "/usr/bin/node",
      pid: init.pid,
      ppid: 0,
      env: { ...init.env },
      cwd: init.cwd ?? "/",
      exitCode: undefined,
      _cwd: init.cwd ?? "/",
      cwd() { return p._cwd; },
      chdir(d) { p._cwd = d; hostState.chdir(d); },
      nextTick: (cb, ...a) => loop.nextTick(cb, ...a),
      hrtime: makeHrtime(),
      uptime: () => performance.now() / 1000,
      // The host engine owns the heap; report what it exposes (or plausible zeros).
      memoryUsage: Object.assign(() => {
        const m = globalThis.performance?.memory;
        const heapUsed = m?.usedJSHeapSize ?? 0, heapTotal = m?.totalJSHeapSize ?? heapUsed;
        return { rss: heapTotal, heapTotal, heapUsed, external: 0, arrayBuffers: 0 };
      }, { rss: () => globalThis.performance?.memory?.totalJSHeapSize ?? 0 }),
      exit(code) { doExit(code ?? p.exitCode ?? 0); },
      on(ev, fn) { (listeners.get(ev) ?? listeners.set(ev, []).get(ev)).push(fn); return p; },
      once(ev, fn) { const w = (...a) => { p.off(ev, w); fn(...a); }; return p.on(ev, w); },
      off(ev, fn) { const l = listeners.get(ev); if (l) { const i = l.indexOf(fn); if (i >= 0) l.splice(i, 1); } return p; },
      removeListener(ev, fn) { return p.off(ev, fn); },
      emit(ev, ...a) { const l = listeners.get(ev); if (l) for (const fn of [...l]) fn(...a); return !!l?.length; },
      listeners: (ev) => [...(listeners.get(ev) ?? [])],
      _listeners: listeners,
      binding: (n) => internalBinding(n),
      _rawDebug: (...a) => writeStderr(a.join(" ") + "\n"),
      emitWarning: () => {},
      stdout: null, stderr: null, stdin: null,
      config: { target_defaults: {}, variables: {} },
      features: { inspector: false, cached_builtins: false },
      release: { name: "node" },
      allowedNodeEnvironmentFlags: new Set(),
      title: "node",
      moduleLoadList: [],
      report: { getReport: () => "{}" },
    };
    return p;
  }

  function makeHrtime() {
    const origin = performance.now();
    const hr = (prev) => {
      const nowNs = BigInt(Math.round((performance.now() - 0) * 1e6));
      const sec = nowNs / 1000000000n;
      const nsec = nowNs % 1000000000n;
      if (prev) {
        let s = sec - BigInt(prev[0]); let n = nsec - BigInt(prev[1]);
        if (n < 0n) { s -= 1n; n += 1000000000n; }
        return [Number(s), Number(n)];
      }
      return [Number(sec), Number(nsec)];
    };
    hr.bigint = () => BigInt(Math.round(performance.now() * 1e6));
    return hr;
  }

  function installTimers() {
    globalThis.setTimeout = (cb, ms, ...a) => wrapTimer(loop.setTimer(a.length ? () => cb(...a) : cb, ms || 0, false));
    globalThis.setInterval = (cb, ms, ...a) => wrapTimer(loop.setTimer(a.length ? () => cb(...a) : cb, ms || 0, true));
    globalThis.clearTimeout = (t) => t?.__timer && loop.clearTimer(t.__timer);
    globalThis.clearInterval = (t) => t?.__timer && loop.clearTimer(t.__timer);
    globalThis.setImmediate = (cb, ...a) => wrapImmediate(loop.setImmediate(a.length ? () => cb(...a) : cb));
    globalThis.clearImmediate = (t) => t?.__imm && loop.clearImmediate(t.__imm);
    globalThis.queueMicrotask = globalThis.queueMicrotask ?? ((cb) => Promise.resolve().then(cb));
  }

  // Route the guest's global fetch() through the Kernel fetch bridge (async
  // plane), the way the browser tab's egress is brokered: real URLs go via the
  // host fetch/CORS proxy, and nanoinfer.internal is handed to the in-page LLM
  // bridge. So an app (opencode's AI SDK) points straight at nanoinfer.internal
  // — no loopback proxy needed — and its outbound fetch reaches the model.
  // Streaming-capable: the Response body is a ReadableStream fed from the bridge
  // (SSE token streaming works). ref/unref keeps the loop alive across the call.
  /** The kernel fetch bridge, for http(s).request to outside hosts. */
  function fetchBridgeClient() {
    return {
      open: (args) => busAsync.call("net.fetch_open", args),
      read: (streamId) => busAsync.call("net.fetch_read", { streamId, len: 1 << 16 }),
    };
  }

  function installFetch() {
    const enc = new TextEncoder(), dec = new TextDecoder();
    globalThis.fetch = async (input, init = {}) => {
      const url = typeof input === "string" ? input : (input?.url ?? String(input));
      const method = (init.method ?? (typeof input === "object" ? input?.method : "GET") ?? "GET").toUpperCase();
      const headers = {};
      const h = init.headers ?? (typeof input === "object" ? input?.headers : null);
      if (h) { if (typeof h.forEach === "function") h.forEach((v, k) => { headers[k] = v; }); else if (Array.isArray(h)) for (const [k, v] of h) headers[k] = v; else Object.assign(headers, h); }
      let body = init.body ?? "";
      if (body && typeof body !== "string") body = body instanceof Uint8Array ? dec.decode(body) : (body.buffer ? dec.decode(new Uint8Array(body.buffer)) : String(body));
      globalThis.__nodert_ref?.();
      let streamId;
      try { ({ streamId } = await busAsync.call("net.fetch_open", { method, url, headers, body })); }
      finally { globalThis.__nodert_unref?.(); }
      // Read the framed response head, then stream the body from the bridge.
      let buf = new Uint8Array(0), headEnd = -1;
      const pull1 = async () => { globalThis.__nodert_ref?.(); try { return await busAsync.call("net.fetch_read", { streamId, len: 1 << 16 }); } finally { globalThis.__nodert_unref?.(); } };
      while (headEnd < 0) { const r = await pull1(); if (r.eof) break; const chunk = new Uint8Array(r.data); const nb = new Uint8Array(buf.length + chunk.length); nb.set(buf); nb.set(chunk, buf.length); buf = nb; headEnd = indexOfCRLF2(buf); }
      const headText = dec.decode(buf.subarray(0, headEnd < 0 ? buf.length : headEnd));
      const lines = headText.split("\r\n");
      const m = /^HTTP\/\d\.\d\s+(\d+)\s*(.*)$/.exec(lines[0] ?? "") ?? [null, "502", "Bad Gateway"];
      const status = Number(m[1]) || 502, statusText = m[2] || "";
      const resHeaders = new Headers();
      for (let i = 1; i < lines.length; i++) { const c = lines[i].indexOf(":"); if (c > 0) try { resHeaders.set(lines[i].slice(0, c).trim(), lines[i].slice(c + 1).trim()); } catch {} }
      const rest = headEnd < 0 ? new Uint8Array(0) : buf.subarray(headEnd + 4);
      const stream = new ReadableStream({
        start(c) { if (rest.length) c.enqueue(rest); },
        async pull(c) { const r = await pull1(); if (r.eof || !r.bytes) { c.close(); return; } c.enqueue(new Uint8Array(r.data)); },
      });
      return new Response(status === 204 || status === 304 ? null : stream, { status, statusText, headers: resHeaders });
    };
  }
  function indexOfCRLF2(u8) { for (let i = 0; i + 3 < u8.length; i++) if (u8[i] === 13 && u8[i + 1] === 10 && u8[i + 2] === 13 && u8[i + 3] === 10) return i; return -1; }
  function wrapTimer(timer) {
    const h = { __timer: timer, ref() { loop.refTimer(timer); return h; }, unref() { loop.unrefTimer(timer); return h; }, hasRef: () => timer.ref, refresh() { timer.due = loop.now() + timer.ms; return h; }, [Symbol.toPrimitive]: () => timer.__id ?? (timer.__id = ++wrapTimer._n) };
    return h;
  }
  wrapTimer._n = 0;
  function wrapImmediate(imm) {
    return { __imm: imm, ref() { return this; }, unref() { loop.clearImmediate; return this; }, hasRef: () => imm.ref };
  }

  function runMain(source, filename) {
    const mod = { exports: {}, id: ".", filename, loaded: false };
    const dirname = filename.includes("/") ? (filename.slice(0, filename.lastIndexOf("/")) || "/") : proc.cwd();
    const req = (spec) => requireModule(spec, dirname);
    req.resolve = (spec) => resolveUserModule(spec, dirname) ?? spec;
    req.cache = {};
    // CJS_WRAPPER_NOTE: exactly Node's wrapper params. process/Buffer/console
    // are globals (installed on globalThis above), NOT params — as params, a
    // top-level `const process = require("node:process")` (commander 12) is a
    // SyntaxError (lexical redeclaration of a parameter).
    const fn = new Function(
      "exports", "require", "module", "__filename", "__dirname",
      `${stripShebang(source)}\n//# sourceURL=${filename}`
    );
    fn.call(mod.exports, mod.exports, req, mod, filename, dirname);
  }

  // A real upstream Writable whose _write pushes bytes to the Kernel stdio pipe.
  function makeStdioStream(Writable, fd, isTTY) {
    const enc = new TextEncoder();
    const s = new Writable({
      write(chunk, encoding, cb) {
        const bytes = typeof chunk === "string" ? enc.encode(chunk) : new Uint8Array(chunk.buffer ?? chunk, chunk.byteOffset ?? 0, chunk.byteLength ?? chunk.length);
        try { sync("proc.stdio_write", { fd, data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) }); cb(); } catch (e) { cb(e); }
      },
      decodeStrings: false,
    });
    s.fd = fd;
    s.isTTY = !!isTTY;
    if (isTTY) { s.columns = 80; s.rows = 24; s.clearLine = () => true; s.cursorTo = () => true; s.moveCursor = () => true; }
    s._type = isTTY ? "tty" : "pipe";
    return s;
  }
  function makeStdinStream(Readable, isTTY, pipeId) {
    // fd 0 is the process's stdin pipe (proc.pipe_read). It's pumped only once
    // something reads, so a program that never touches stdin doesn't keep the
    // event loop alive waiting on it.
    let pumping = false;
    const s = new Readable({
      read() {
        if (pumping) return;
        if (pipeId == null) { s.push(null); return; }
        pumping = true;
        loop.refHandle();
        (async () => {
          try {
            for (;;) {
              const r = await busAsync.call("proc.pipe_read", { pipeId });
              if (r.eof) break;
              s.push(Buffer.from(new Uint8Array(r.data)));
            }
          } catch {} finally { s.push(null); loop.unrefHandle(); }
        })();
      },
    });
    s.isTTY = !!isTTY;
    s.fd = 0;
    s.setRawMode = () => s;
    return s;
  }
  function makeUpstreamConsole(stdout, stderr) {
    try {
      const { Console } = requireModule("console");
      return new Console({ stdout, stderr, colorMode: false });
    } catch {
      return makeConsole({ write: (s) => stdout.write(s), writeErr: (s) => stderr.write(s), Buffer });
    }
  }

  function makeStdioWriter(write, isTTY) {
    const w = {
      isTTY: !!isTTY,
      writable: true,
      write(chunk, encOrCb, cb) {
        const s = typeof chunk === "string" ? chunk : (globalThis.Buffer?.isBuffer?.(chunk) ? chunk.toString() : new TextDecoder().decode(chunk));
        write(s);
        const callback = typeof encOrCb === "function" ? encOrCb : cb;
        if (callback) queueMicrotask(callback);
        return true;
      },
      end(chunk) { if (chunk != null) w.write(chunk); return w; },
      on() { return w; }, once() { return w; }, emit() { return false; },
      cork() {}, uncork() {}, setDefaultEncoding() { return w; },
      columns: isTTY ? 80 : undefined, rows: isTTY ? 24 : undefined,
    };
    return w;
  }

  function writeStdout(str) {
    const bytes = new TextEncoder().encode(str);
    sync("proc.stdio_write", { fd: 1, data: bytes });
  }
  function writeStderr(str) {
    const bytes = new TextEncoder().encode(str);
    try { sync("proc.stdio_write", { fd: 2, data: bytes }); } catch {}
  }
  function sync_readFile(path) {
    const fd = sync("fs.open", { path, flags: 0 }).fd;
    try {
      const st = sync("fs.stat", { path });
      const r = sync("fs.read", { fd, len: st.size, pos: 0 });
      return new TextDecoder().decode(new Uint8Array(r.data));
    } finally { sync("fs.close", { fd }); }
  }

  function doExit(code) {
    if (exited) return;
    exited = true;
    globalThis.__nodertExited = true; // async I/O still in flight must stay quiet (no JS runs after exit)
    exitCode = code | 0;
    try { proc.emit("exit", exitCode); } catch {}
    loop.stop(exitCode);
  }

  function waitExit() {
    return exitP;
  }

  function makeError(code, message) {
    const e = new Error(message); e.code = code; return e;
  }
  function formatUncaught(e) {
    if (e && e.stack) return `${e.stack}\n`;
    return `Uncaught ${String(e)}\n`;
  }

  // nodert-provided module shims (the M0 bring-up set). Hoisted function so
  // requireModule can reach it before the closure vars below are declared;
  // the factories only run at require-time, after everything is initialized.
  function shimFactory(norm) {
    switch (norm) {
      case "fs": return () => makeFsModule({ internalBinding, sync, busAsync, Buffer, EventEmitter: requireModule("events"), cwd: () => globalThis.process?.cwd?.() ?? init.cwd ?? "/", requireStream: () => requireModule("stream") });
      // fs/promises → the lean fs shim's promise API (avoids the upstream
      // internal/fs/watchers chain, which needs an fs_event_wrap binding).
      case "fs/promises": case "node:fs/promises": return () => requireModule("fs").promises;
      // timers/promises over the host timers (real apps: setTimeout awaits).
      case "timers/promises": case "node:timers/promises": return () => ({
        setTimeout: (ms, val) => new Promise((r) => globalThis.setTimeout(() => r(val), ms)),
        setImmediate: (val) => new Promise((r) => globalThis.setImmediate(() => r(val))),
        setInterval: async function* (ms, val) { while (true) { await new Promise((r) => globalThis.setTimeout(r, ms)); yield val; } },
      });
      case "os": return () => makeOs();
      case "buffer": return () => ({ Buffer, kMaxLength: 4294967296, kStringMaxLength: (1 << 29) - 24, constants: { MAX_LENGTH: 4294967296, MAX_STRING_LENGTH: (1 << 29) - 24 }, atob: (s) => globalThis.atob(s), btoa: (s) => globalThis.btoa(s), Blob: globalThis.Blob });
      // util: prefer upstream lib/util.js (inspect/format now run verbatim);
      // fall back to the lean shim if its dependency closure fails to load.
      case "util": return () => { try { return compileUpstream("util"); } catch { return makeUtil(); } };
      case "assert": return () => makeAssert();
      case "process": return () => proc;
      case "zlib": case "node:zlib": return () => makeZlib();
      case "node:sqlite": case "sqlite": return () => makeSqlite();
      case "child_process": case "node:child_process": return () => makeChildProcess();
      case "crypto": case "node:crypto": return () => makeCrypto(Buffer);
      case "net": case "node:net": return () => makeNet({ sync, busAsync, Buffer, EventEmitter: requireModule("events"), setImmediate: globalThis.setImmediate });
      case "http": case "node:http": return () => makeHttp({ net: requireModule("net"), EventEmitter: requireModule("events"), Buffer, bridge: fetchBridgeClient() });
      // tls: the upstream node:tls throws assertCrypto() without an OpenSSL
      // build. Locally, a server listens plain HTTP and real outbound TLS is
      // done host-side (the /dev/__net__ / fetch bridge), so treat TLS as net
      // and stub the rest — enough to LOAD and start a server.
      case "tls": case "node:tls": return () => {
        const net = requireModule("net");
        // A loopback peer is a guest server (plain); an outside host needs a
        // real TLS socket, which nodert doesn't have: say so instead of
        // reaching the kernel loopback and getting ECONNREFUSED.
        const connect = (...a) => {
          const o = typeof a[0] === "object" && a[0] ? a[0] : { port: a[0], host: typeof a[1] === "string" ? a[1] : undefined };
          const host = String(o.host ?? o.servername ?? "localhost");
          if (/^(localhost|127(?:\.\d{1,3}){3}|::1|0\.0\.0\.0)$/i.test(host)) return net.connect(...a);
          const EE = requireModule("events");
          const sock = new EE();
          sock.destroy = () => sock; sock.end = () => sock; sock.write = () => false; sock.setTimeout = () => sock;
          sock.setNoDelay = () => sock; sock.setKeepAlive = () => sock; sock.ref = () => sock; sock.unref = () => sock;
          queueMicrotask(() => sock.emit("error", Object.assign(new Error(`tls.connect to ${host}: raw TLS sockets aren't available on nodert; https.request and fetch reach outside hosts through the host's fetch bridge`), { code: "ERR_NODE_HOST_UNSUPPORTED" })));
          return sock;
        };
        return {
          connect,
          createServer: (opts, listener) => net.createServer(typeof opts === "function" ? opts : listener),
          TLSSocket: net.Socket, Server: net.Server,
          createSecureContext: () => ({}), createSecurePair: () => ({}),
          checkServerIdentity: () => undefined, getCiphers: () => [],
          rootCertificates: [], DEFAULT_ECDH_CURVE: "auto",
          DEFAULT_MIN_VERSION: "TLSv1.2", DEFAULT_MAX_VERSION: "TLSv1.3",
          constants: {},
        };
      };
      // https: the local server is HTTP; outbound HTTPS is host-side. Delegate
      // to the lean http module + no-op TLS.
      case "https": case "node:https": return () => {
        const https = makeHttp({ net: requireModule("net"), EventEmitter: requireModule("events"), Buffer, bridge: fetchBridgeClient(), defaultProtocol: "https:" });
        return { ...https, createServer: (opts, l) => https.createServer(typeof opts === "function" ? opts : l), Agent: https.Agent ?? class {}, globalAgent: {} };
      };
      // http2: not supported (no binding); present-but-throws-on-use so servers
      // that probe/import it fall back to HTTP/1.1 rather than fail at load
      // (the upstream node:http2 calls assertCrypto()).
      case "http2": case "node:http2": return () => {
        const nope = () => { throw Object.assign(new Error("http2 is not supported on nodert; use HTTP/1.1"), { code: "ERR_NODE_HOST_UNSUPPORTED" }); };
        return { constants: {}, createServer: nope, createSecureServer: nope, connect: nope, getDefaultSettings: () => ({}), getPackedSettings: () => Buffer.alloc(0), getUnpackedSettings: () => ({}), sensitiveHeaders: Symbol.for("nodejs.http2.sensitiveHeaders") };
      };
      // dns: no cares_wrap binding, and no resolver: outbound host names are
      // resolved host-side, at the fetch bridge. localhost and IP literals
      // answer locally; any other name is ENOTFOUND (it used to be echoed back
      // as its own "address").
      case "dns": case "node:dns": return () => {
        const ipFamily = (h) => (/^\d{1,3}(\.\d{1,3}){3}$/.test(h) ? 4 : /^[0-9a-f:]+$/i.test(h) && h.includes(":") ? 6 : 0);
        const notFound = (syscall, h) => Object.assign(new Error(`${syscall} ENOTFOUND ${h} (nodert has no DNS resolver; http(s) and fetch to a host name resolve it host-side)`), { code: "ENOTFOUND", errno: -3008, syscall, hostname: h });
        const lookup = (hostname, options, cb) => {
          const callback = typeof options === "function" ? options : cb;
          const opts = typeof options === "object" && options ? options : {};
          const h = String(hostname);
          const addr = h === "localhost" ? "127.0.0.1" : ipFamily(h) ? h : null;
          queueMicrotask(() => {
            if (!addr) return callback?.(notFound("getaddrinfo", h));
            const family = ipFamily(addr);
            if (opts.all) callback?.(null, [{ address: addr, family }]);
            else callback?.(null, addr, family);
          });
        };
        const resolveCb = (syscall) => (h, t, cb) => {
          const callback = typeof t === "function" ? t : cb;
          queueMicrotask(() => (ipFamily(String(h)) ? callback?.(null, [String(h)]) : callback?.(notFound(syscall, String(h)))));
        };
        const resolveP = (syscall) => async (h) => { if (ipFamily(String(h))) return [String(h)]; throw notFound(syscall, String(h)); };
        const promises = {
          lookup: (h, o) => new Promise((res, rej) => lookup(h, o, (e, address, family) => e ? rej(e) : res(Array.isArray(address) ? address : { address, family }))),
          resolve: resolveP("queryA"), resolve4: resolveP("queryA"), resolve6: resolveP("queryAaaa"),
          getServers: () => [], setServers: () => {}, reverse: async (ip) => { throw notFound("getHostByAddr", ip); },
        };
        return {
          lookup, promises,
          lookupService: (a, p, cb) => queueMicrotask(() => cb?.(null, a, p)),
          resolve: resolveCb("queryA"),
          resolve4: resolveCb("queryA"),
          resolve6: resolveCb("queryAaaa"),
          reverse: (ip, cb) => queueMicrotask(() => cb?.(notFound("getHostByAddr", ip))),
          getServers: () => [], setServers: () => {}, setDefaultResultOrder: () => {}, getDefaultResultOrder: () => "verbatim",
          Resolver: class { constructor() {} setServers() {} resolve() {} },
          ADDRCONFIG: 0, V4MAPPED: 0, ALL: 0,
        };
      };
      // dgram (UDP): no udp_wrap binding — and no UDP egress in-guest. Stub it so
      // modules load (mDNS discovery just no-ops); the upstream node:dgram
      // Object.defineProperty's an undefined binding otherwise.
      case "dgram": case "node:dgram": return () => {
        const EE = requireModule("events");
        class Socket extends EE {
          bind(...a) { const cb = a.find((x) => typeof x === "function"); queueMicrotask(() => { this.emit("listening"); cb?.(); }); return this; }
          // No UDP egress: a send fails, through its callback or an 'error'
          // listener. With neither the datagram is dropped, as UDP may, instead
          // of crashing the process on an unhandled 'error'.
          send(...a) {
            const cb = a.find((x) => typeof x === "function");
            const err = Object.assign(new Error("dgram: UDP isn't available on nodert"), { code: "ERR_NODE_HOST_UNSUPPORTED" });
            queueMicrotask(() => { if (cb) cb(err); else if (this.listenerCount("error")) this.emit("error", err); });
            return this;
          }
          close(cb) { queueMicrotask(() => { this.emit("close"); cb?.(); }); return this; }
          address() { return { address: "0.0.0.0", family: "IPv4", port: 0 }; }
          setBroadcast() {} setMulticastTTL() {} setMulticastLoopback() {} setMulticastInterface() {}
          addMembership() {} dropMembership() {} addSourceSpecificMembership() {} dropSourceSpecificMembership() {}
          setTTL() {} setRecvBufferSize() {} setSendBufferSize() {} ref() { return this; } unref() { return this; }
        }
        return { Socket, createSocket: (opts, cb) => { const s = new Socket(); if (typeof cb === "function") s.on("message", cb); return s; } };
      };
      case "worker_threads": case "node:worker_threads": return () => makeWorkerThreads({ sync, busAsync, Buffer, EventEmitter: requireModule("events"), init });
      // url: the upstream module needs the ada `url` binding (M2). The host
      // URL/URLSearchParams are WHATWG-standard and present in the worker, so
      // expose them plus the file-URL helpers. DIV-URL-M0.
      case "url": case "node:url": return () => ({
        URL: globalThis.URL, URLSearchParams: globalThis.URLSearchParams,
        fileURLToPath: (u) => { const s = String(u).replace(/^file:\/\//, ""); return decodeURIComponent(s) || "/"; },
        pathToFileURL: (p) => new globalThis.URL("file://" + (p.startsWith("/") ? p : "/" + p)),
        parse: (s) => { try { const u = new globalThis.URL(s); return { href: u.href, protocol: u.protocol, host: u.host, hostname: u.hostname, port: u.port, pathname: u.pathname, search: u.search, hash: u.hash, query: u.search.slice(1) }; } catch { return { href: s, pathname: s }; } },
        format: (u) => (u instanceof globalThis.URL ? u.href : String(u)),
        domainToASCII: (d) => d, domainToUnicode: (d) => d,
      });
      // node:module — createRequire (real apps bridge to CJS with it) + the
      // builtin-module metadata. createRequire(path) returns a require bound to
      // that file's dir, backed by the CJS loader.
      case "module": case "node:module": return () => {
        const createRequire = (filename) => {
          const dir = String(filename).replace(/^file:\/\//, "").replace(/\/[^/]*$/, "") || "/";
          const req = (spec) => requireModule(spec, dir);
          req.resolve = (spec) => resolveUserModule(spec, dir) ?? spec;
          req.cache = {};
          req.main = undefined;
          return req;
        };
        const ids = builtinIds();
        function Module() {}
        Module.createRequire = createRequire;
        Module.builtinModules = ids;
        Module.isBuiltin = (id) => { const n = String(id).replace(/^node:/, ""); return hasModule(n) || isNodeBuiltinName(n); };
        Module._nodeModulePaths = () => [];
        Module.syncBuiltinESMExports = () => {};
        Module.register = () => {};
        Module.enableCompileCache = () => ({ status: 0 });
        Module.getCompileCacheDir = () => null;
        Module.flushCompileCache = () => {};
        Module.wrap = (s) => `(function (exports, require, module, __filename, __dirname) { ${s}\n});`;
        return { createRequire, Module, default: Module, builtinModules: ids, isBuiltin: Module.isBuiltin, register: Module.register, enableCompileCache: Module.enableCompileCache, SourceMap: class {}, findSourceMap: () => undefined };
      };
      // The bootstrap spine is not a requirable module (it declares
      // internalBinding and would clash with the wrapper param). Upstream
      // modules require it only for BuiltinModule metadata — a minimal shim.
      case "internal/bootstrap/realm": return () => ({
        BuiltinModule: {
          map: new Map(),
          exists: (id) => hasModule(id),
          normalizeRequirableId: (id) => id.replace(/^node:/, ""),
          canBeRequiredByUsers: () => true,
          canBeRequiredWithoutScheme: () => true,
          getSchemeOnlyModuleNames: () => [],
        },
      });
      default: return null;
    }
  }

  // node:zlib mapped onto the zlib Kernel Service (spec §8.8). M0: the *Sync
  // methods over the bus; streaming variants land in M1.
  function makeZlib() {
    const call = (method, buf) => {
      const data = typeof buf === "string" ? new TextEncoder().encode(buf) : (buf instanceof Uint8Array ? buf : new Uint8Array(buf));
      // Binary at top-level `data` — the sync plane's transferable blob slot;
      // the binary result comes back in `data` too.
      const r = sync("svc.invoke", { service: "zlib", method, data: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) });
      return Buffer.from(r.data ?? r.result);
    };
    const mk = (m) => (buf) => call(m, buf);
    // unzip: gzip or zlib-wrapped deflate, by header.
    const unzipSync = (buf) => {
      const b = typeof buf === "string" ? Buffer.from(buf) : buf;
      return b[0] === 0x1f && b[1] === 0x8b ? call("gunzip", b) : call("inflate", b);
    };
    const syncOps = {
      gzip: mk("gzip"), gunzip: mk("gunzip"), deflate: mk("deflate"), inflate: mk("inflate"),
      deflateRaw: mk("deflateRaw"), inflateRaw: mk("inflateRaw"), unzip: unzipSync,
      brotliCompress: mk("brotliCompress"), brotliDecompress: mk("brotliDecompress"),
    };
    // Callback forms (v1.0 WS-5: DIV-ZLIB-ASYNC) complete asynchronously like
    // Node's (a macrotask), errors as the callback's first argument;
    // util.promisify works on them. Streams buffer their input and transform it
    // on flush (the kernel service works on whole buffers).
    const later = globalThis.setImmediate ?? ((f) => queueMicrotask(f));
    const cbOp = (fn) => (buf, opts, cb) => {
      const callback = typeof opts === "function" ? opts : cb;
      if (typeof callback !== "function") throw new TypeError('The "callback" argument must be of type function');
      later(() => { let r; try { r = fn(buf); } catch (e) { callback(e); return; } callback(null, r); });
    };
    const streamOp = (fn) => (opts) => {
      const { Transform } = requireModule("stream");
      const chunks = [];
      return new Transform({
        ...(opts && typeof opts.highWaterMark === "number" ? { highWaterMark: opts.highWaterMark } : {}),
        transform(chunk, enc, done) { chunks.push(typeof chunk === "string" ? Buffer.from(chunk, enc) : chunk); done(); },
        flush(done) { try { done(null, fn(Buffer.concat(chunks))); } catch (e) { done(e); } },
      });
    };
    const constants = {
      Z_NO_FLUSH: 0, Z_PARTIAL_FLUSH: 1, Z_SYNC_FLUSH: 2, Z_FULL_FLUSH: 3, Z_FINISH: 4, Z_BLOCK: 5,
      Z_OK: 0, Z_STREAM_END: 1, Z_NEED_DICT: 2, Z_ERRNO: -1, Z_STREAM_ERROR: -2, Z_DATA_ERROR: -3,
      Z_MEM_ERROR: -4, Z_BUF_ERROR: -5, Z_VERSION_ERROR: -6,
      Z_NO_COMPRESSION: 0, Z_BEST_SPEED: 1, Z_BEST_COMPRESSION: 9, Z_DEFAULT_COMPRESSION: -1,
      Z_FILTERED: 1, Z_HUFFMAN_ONLY: 2, Z_RLE: 3, Z_FIXED: 4, Z_DEFAULT_STRATEGY: 0,
      DEFLATE: 1, INFLATE: 2, GZIP: 3, GUNZIP: 4, DEFLATERAW: 5, INFLATERAW: 6, UNZIP: 7,
      BROTLI_DECODE: 8, BROTLI_ENCODE: 9,
      Z_MIN_WINDOWBITS: 8, Z_MAX_WINDOWBITS: 15, Z_DEFAULT_WINDOWBITS: 15,
      Z_MIN_CHUNK: 64, Z_MAX_CHUNK: Infinity, Z_DEFAULT_CHUNK: 16384,
      Z_MIN_MEMLEVEL: 1, Z_MAX_MEMLEVEL: 9, Z_DEFAULT_MEMLEVEL: 8,
      Z_MIN_LEVEL: -1, Z_MAX_LEVEL: 9, Z_DEFAULT_LEVEL: -1,
      BROTLI_OPERATION_PROCESS: 0, BROTLI_OPERATION_FLUSH: 1, BROTLI_OPERATION_FINISH: 2,
      BROTLI_PARAM_MODE: 0, BROTLI_MODE_GENERIC: 0, BROTLI_MODE_TEXT: 1, BROTLI_MODE_FONT: 2,
      BROTLI_PARAM_QUALITY: 1, BROTLI_MIN_QUALITY: 0, BROTLI_MAX_QUALITY: 11, BROTLI_DEFAULT_QUALITY: 11,
      BROTLI_PARAM_LGWIN: 2, BROTLI_MIN_WINDOW_BITS: 10, BROTLI_MAX_WINDOW_BITS: 24, BROTLI_DEFAULT_WINDOW: 22,
      BROTLI_PARAM_SIZE_HINT: 5,
    };
    let crcTable = null;
    const crc32 = (data, value = 0) => {
      if (!crcTable) {
        crcTable = new Uint32Array(256);
        for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcTable[n] = c >>> 0; }
      }
      const b = typeof data === "string" ? Buffer.from(data) : data;
      let c = (value ^ 0xffffffff) >>> 0;
      for (let i = 0; i < b.length; i++) c = crcTable[(c ^ b[i]) & 0xff] ^ (c >>> 8);
      return (c ^ 0xffffffff) >>> 0;
    };
    const api = { constants, crc32 };
    const cap = (n) => n[0].toUpperCase() + n.slice(1);
    for (const [name, fn] of Object.entries(syncOps)) {
      api[name + "Sync"] = fn;
      api[name] = cbOp(fn);
      api["create" + cap(name)] = streamOp(fn);
    }
    // Node also exposes the zlib codes on the module itself.
    for (const k of Object.keys(constants)) if (k.startsWith("Z_")) api[k] = constants[k];
    return api;
  }

  // node:sqlite mapped onto the DuckDB Kernel Service + sqlite core extension.
  // Dialect/error differences are DIV-SQLITE-DUCKDB.
  function makeSqlite() {
    class DatabaseSync {
      constructor(path) { this._session = sync("svc.open_session", { service: "duckdb", config: { path: path ?? ":memory:" } }).sessionId; this._open = true; }
      exec(sql) { sync("svc.invoke", { service: "duckdb", sessionId: this._session, method: "exec", payload: { sql } }); }
      prepare(sql) {
        const session = this._session;
        const query = (params) => sync("svc.invoke", { service: "duckdb", sessionId: session, method: "query", payload: { sql, params } }).result.rows ?? [];
        // node:sqlite's setReturnArrays(true) makes all()/get() return each row as
        // a positional array (column order) instead of an object. Real drivers
        // (Drizzle's node:sqlite driver) rely on this and map by index — so a
        // no-op returning objects makes them read row[0] → undefined → a bogus
        // JSON.parse(undefined). The backend hands us objects with keys in
        // column order (JSON preserves it), so Object.values gives the array.
        let returnArrays = false;
        const shape = (rows) => returnArrays ? rows.map((r) => (r && typeof r === "object" && !Array.isArray(r) ? Object.values(r) : r)) : rows;
        const stmt = {
          all: (...params) => shape(query(params)),
          get: (...params) => shape(query(params))[0] ?? undefined,
          run: (...params) => { sync("svc.invoke", { service: "duckdb", sessionId: session, method: "exec", payload: { sql, params } }); return { changes: 0, lastInsertRowid: 0 }; },
          iterate: function* (...params) { yield* shape(query(params)); },
          [Symbol.iterator]: function* () { yield* shape(query([])); },
          setReturnArrays: (v = true) => { returnArrays = v !== false; return stmt; },
          // Other node:sqlite Statement config setters (no-ops) — chainable.
          setReadBigInts: () => stmt, setAllowBareNamedParameters: () => stmt, setAllowUnknownNamedParameters: () => stmt,
          finalize: () => {}, columns: () => [],
          get sourceSQL() { return sql; }, get expandedSQL() { return sql; },
        };
        return stmt;
      }
      // node:sqlite extras real apps touch — no-ops on the lean backend.
      function() { return this; }
      aggregate() { return this; }
      createSession() { return { changeset: () => new Uint8Array(0), patchset: () => new Uint8Array(0), close: () => {} }; }
      applyChangeset() { return true; }
      loadExtension() {} enableLoadExtension() {}
      get isOpen() { return this._open; }
      close() { if (this._open) { sync("svc.close_session", { sessionId: this._session }); this._open = false; } }
    }
    return { DatabaseSync, constants: { SQLITE_CHANGESET_OMIT: 0, SQLITE_CHANGESET_REPLACE: 1, SQLITE_CHANGESET_ABORT: 2 }, backup: async () => {} };
  }

  // child_process over proc.spawn + Kernel pipes (spec §12). execSync/spawnSync
  // block the parent on the sync plane while the Kernel runs the child (§12.2);
  // spawn is async. Cross-tier: argv[0]==="node" routes to a fresh nodert
  // worker; "sh"/busybox routes to the VM (once its delegate is registered).
  function makeChildProcess() {
    const normArgs = (cmd, args) => (Array.isArray(args) ? [cmd, ...args] : [cmd]);
    const spawnSync = (cmd, args, options = {}) => {
      const opts = Array.isArray(args) ? options : (args ?? {});
      const argv = Array.isArray(args) ? [cmd, ...args] : [cmd];
      // `input` becomes the child's stdin (a string, or bytes as base64).
      const input = opts.input == null ? undefined : typeof opts.input === "string" ? opts.input : undefined;
      const inputB64 = opts.input != null && typeof opts.input !== "string"
        ? Buffer.from(opts.input.buffer ?? opts.input, opts.input.byteOffset ?? 0, opts.input.byteLength ?? opts.input.length).toString("base64")
        : undefined;
      const r = sync("proc.spawn", {
        argv, cwd: opts.cwd ?? proc.cwd(), env: opts.env ?? proc.env,
        wait: true, timeoutMs: opts.timeout, input, inputB64,
      });
      const res = r.result ?? r;
      const enc = (s) => (opts.encoding && opts.encoding !== "buffer" ? s : Buffer.from(s));
      return {
        pid: res.pid ?? 0, status: res.exitCode ?? 0, signal: res.signal ?? null,
        stdout: enc(res.stdout ?? ""), stderr: enc(res.stderr ?? ""),
        output: [null, enc(res.stdout ?? ""), enc(res.stderr ?? "")],
      };
    };
    const execSync = (command, options = {}) => {
      // Route the whole command line through `sh -c` (the VM), matching Node.
      const r = spawnSync("sh", ["-c", command], options);
      if (r.status !== 0) {
        const e = new Error(`Command failed: ${command}\n${r.stderr}`);
        e.status = r.status; e.stdout = r.stdout; e.stderr = r.stderr;
        throw e;
      }
      return options.encoding && options.encoding !== "buffer" ? r.stdout.toString() : r.stdout;
    };
    const execFileSync = (file, args, options) => {
      const r = spawnSync(file, Array.isArray(args) ? args : [], Array.isArray(args) ? options : args);
      if (r.status !== 0) { const e = new Error(`Command failed: ${file}`); e.status = r.status; e.stderr = r.stderr; throw e; }
      return options?.encoding && options.encoding !== "buffer" ? r.stdout.toString() : r.stdout;
    };
    const spawn = (cmd, args, options = {}) => {
      const opts = Array.isArray(args) ? options : (args ?? {});
      const argv = Array.isArray(args) ? [cmd, ...args] : [cmd];
      const ipc = Array.isArray(opts.stdio) ? opts.stdio.includes("ipc") : !!opts.ipc;
      const r = sync("proc.spawn", { argv, cwd: opts.cwd ?? proc.cwd(), env: opts.env ?? proc.env, wait: false, ipc });
      const res = r.result ?? r;
      return makeChildHandle(res, ipc);
    };
    return {
      spawnSync, execSync, execFileSync, spawn,
      exec: (command, options, callback) => {
        const cb = typeof options === "function" ? options : callback;
        queueMicrotask(() => { try { const out = execSync(command, typeof options === "object" ? options : {}); cb?.(null, out.toString(), ""); } catch (e) { cb?.(e, e.stdout?.toString() ?? "", e.stderr ?? ""); } });
        return makeChildHandle({ pid: 0 });
      },
      // execFile(file, args?, options?, callback) — async form of execFileSync.
      execFile: (file, args, options, callback) => {
        const a = Array.isArray(args) ? args : [];
        const cb = typeof args === "function" ? args : (typeof options === "function" ? options : callback);
        const opts = typeof options === "object" ? options : (typeof args === "object" && !Array.isArray(args) ? args : {});
        queueMicrotask(() => { try { const out = execFileSync(file, a, opts); cb?.(null, out.toString?.() ?? out, ""); } catch (e) { cb?.(e, e.stdout?.toString?.() ?? "", e.stderr ?? ""); } });
        return makeChildHandle({ pid: 0 });
      },
      // fork() → a node child with an IPC channel (process.send / 'message').
      fork: (modulePath, args = [], options = {}) => spawn("node", [modulePath, ...(Array.isArray(args) ? args : [])], { ...(Array.isArray(args) ? options : args), ipc: true }),
    };
  }

  function makeChildHandle(res, ipc) {
    const listeners = new Map();
    const emit = (ev, ...a) => (listeners.get(ev) ?? []).forEach((fn) => fn(...a));
    // Track every stdout/stderr drain so 'close' can wait for them (below):
    // a tool's final chunk is often written in the same turn it exits, so the
    // child-exit event and the last pipe bytes race — gating 'close' on the
    // drains reaching EOF is what keeps that trailing chunk from being dropped.
    const drains = [];
    const track = (p) => { if (p) drains.push(p); return p; };
    const readable = (pipeId) => ({
      on(ev, fn) { if (ev === "data" && pipeId != null) track(drainPipe(pipeId, (b) => fn(Buffer.from(b)))); return this; },
      pipe(dest) { if (pipeId != null) track(drainPipe(pipeId, (b) => dest.write?.(Buffer.from(b)))); return dest; },
      setEncoding() { return this; },
    });
    // IPC (fork): JSON-framed messages over the crossed IPC pipe pair.
    let ipcBuf = "";
    const child = {
      pid: res.pid ?? 0,
      connected: !!ipc,
      stdout: readable(res.stdout), stderr: readable(res.stderr),
      stdin: { write: (d) => { if (res.stdin != null) sync("proc.pipe_write", { pipeId: res.stdin, data: typeof d === "string" ? new TextEncoder().encode(d) : d }); }, end: () => { if (res.stdin != null) sync("proc.pipe_close", { pipeId: res.stdin }); } },
      on(ev, fn) { (listeners.get(ev) ?? listeners.set(ev, []).get(ev)).push(fn); return child; },
      once(ev, fn) { const w = (...a) => { child.off?.(ev, w); fn(...a); }; return child.on(ev, w); },
      off(ev, fn) { const l = listeners.get(ev); if (l) { const i = l.indexOf(fn); if (i >= 0) l.splice(i, 1); } return child; },
      send(message) { if (res.ipcWrite != null) { globalThis.__nodert_ref?.(); const line = JSON.stringify({ v: message }) + "\n"; sync("proc.pipe_write", { pipeId: res.ipcWrite, data: new TextEncoder().encode(line).buffer }); globalThis.__nodert_unref?.(); } return true; },
      disconnect() { child.connected = false; if (res.ipcWrite != null) { try { sync("proc.pipe_close", { pipeId: res.ipcWrite }); } catch {} } },
      kill: (sig) => { if (res.pid) sync("proc.kill", { pid: res.pid, signal: sig ?? "SIGTERM" }); },
    };
    // fork() default (silent:false): the child's stdout/stderr flow to the
    // parent's (Node's inherit-ish behavior).
    if (ipc) {
      if (res.stdout != null) track(drainPipe(res.stdout, (b) => proc.stdout.write(Buffer.from(b))));
      if (res.stderr != null) track(drainPipe(res.stderr, (b) => proc.stderr.write(Buffer.from(b))));
    }
    if (ipc && res.ipcRead != null) {
      globalThis.__nodert_ref?.();
      (async () => {
        try {
          for (;;) {
            const r = await busAsync.call("proc.pipe_read", { pipeId: res.ipcRead });
            if (r.eof) break;
            ipcBuf += new TextDecoder().decode(new Uint8Array(r.data));
            let nl;
            while ((nl = ipcBuf.indexOf("\n")) >= 0) { const line = ipcBuf.slice(0, nl); ipcBuf = ipcBuf.slice(nl + 1); if (line) try { emit("message", JSON.parse(line).v); } catch {} }
          }
        } catch {} finally { globalThis.__nodert_unref?.(); child.connected = false; emit("disconnect"); }
      })();
    }
    // Bridge child-exit events (async plane) to 'exit'/'close'. Node fires
    // 'exit' when the process ends but 'close' only once every stdio stream has
    // ended; mirror that so a consumer reading stdout to completion (opencode's
    // `rg --files`, any piped tool) sees the FULL output before 'close' — the
    // last chunk written just before exit is still in flight on the drains.
    busAsync?.onEvent?.((msg) => {
      if (msg.ev !== "child-exit" || msg.pid !== res.pid) return;
      emit("exit", msg.exitCode, msg.signal);
      Promise.all(drains.slice()).then(() => emit("close", msg.exitCode, msg.signal));
    });
    return child;
  }

  // Reads a pipe to EOF, delivering each chunk to onData. Returns a promise that
  // resolves once EOF is seen, so callers (child 'close') can await full drain.
  function drainPipe(pipeId, onData) {
    globalThis.__nodert_ref?.();
    return (async () => {
      try {
        for (;;) {
          const r = await busAsync.call("proc.pipe_read", { pipeId });
          if (r.eof) break;
          if (r.bytes > 0) onData(new Uint8Array(r.data));
        }
      } catch {} finally { globalThis.__nodert_unref?.(); }
    })();
  }

  function makeOs() {
    return {
      platform: () => "linux", arch: () => "x64", type: () => "Linux", release: () => "0.0.0",
      hostname: () => "nodert", tmpdir: () => "/tmp", homedir: () => proc.env.HOME ?? "/root",
      EOL: "\n", cpus: () => Array.from({ length: navigator?.hardwareConcurrency ?? 4 }, () => ({ model: "nodert", speed: 0, times: {} })),
      totalmem: () => 1 << 30, freemem: () => 1 << 29, uptime: () => performance.now() / 1000,
      endianness: () => "LE", loadavg: () => [0, 0, 0], networkInterfaces: () => ({}),
      userInfo: () => ({ uid: 0, gid: 0, username: "root", homedir: "/root", shell: "/bin/sh" }),
      constants: { signals: {}, errno: {} },
    };
  }
  function makeUtil() {
    const inspect = (v, opts) => leanInspect(v);
    const u = {
      inspect,
      format: (...args) => leanFormat(args),
      formatWithOptions: (opts, ...args) => leanFormat(args),
      inherits: (ctor, superCtor) => { ctor.super_ = superCtor; Object.setPrototypeOf(ctor.prototype, superCtor.prototype); },
      promisify: (fn) => (...args) => new Promise((res, rej) => fn(...args, (err, v) => err ? rej(err) : res(v))),
      callbackify: (fn) => (...args) => { const cb = args.pop(); fn(...args).then((v) => cb(null, v), cb); },
      deprecate: (fn) => fn,
      types: makeTypesModule(),
      TextEncoder, TextDecoder,
      isDeepStrictEqual: (a, b) => JSON.stringify(a) === JSON.stringify(b),
      debuglog: () => (() => {}),
    };
    inspect.custom = Symbol.for("nodejs.util.inspect.custom");
    return u;
  }
  function makeTypesModule() {
    const t = internalBinding("types");
    return { ...t };
  }
  function makeAssert() {
    const assert = (v, msg) => { if (!v) throw new AssertionError(msg ?? "assertion failed"); };
    class AssertionError extends Error { constructor(m) { super(m); this.name = "AssertionError"; this.code = "ERR_ASSERTION"; } }
    assert.ok = assert;
    assert.equal = (a, b, m) => { if (a != b) throw new AssertionError(m ?? `${a} == ${b}`); };
    assert.strictEqual = (a, b, m) => { if (!Object.is(a, b)) throw new AssertionError(m ?? `${leanInspect(a)} === ${leanInspect(b)}`); };
    assert.deepStrictEqual = (a, b, m) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new AssertionError(m ?? "deepStrictEqual"); };
    assert.notStrictEqual = (a, b, m) => { if (Object.is(a, b)) throw new AssertionError(m ?? "notStrictEqual"); };
    assert.throws = (fn, m) => { try { fn(); } catch { return; } throw new AssertionError(m ?? "missing expected exception"); };
    assert.fail = (m) => { throw new AssertionError(m ?? "Failed"); };
    assert.AssertionError = AssertionError;
    return assert;
  }
}

// ---- lean inspect/format shared by console + util (M0; upstream in M1) ----
function leanInspect(v, seen = new Set(), depth = 0) {
  if (typeof v === "string") return depth === 0 ? v : `'${v}'`;
  if (typeof v === "bigint") return `${v}n`;
  if (typeof v === "function") return `[Function: ${v.name || "anonymous"}]`;
  if (typeof v === "symbol") return v.toString();
  if (v === null) return "null";
  if (v === undefined) return "undefined";
  if (typeof v !== "object") return String(v);
  if (seen.has(v)) return "[Circular *1]";
  if (v instanceof Error) return v.stack ?? String(v);
  seen.add(v);
  try {
    if (Array.isArray(v)) return `[ ${v.map((x) => leanInspect(x, seen, depth + 1)).join(", ")} ]`;
    if (v instanceof Map) return `Map(${v.size}) { ${[...v].map(([k, val]) => `${leanInspect(k, seen, depth + 1)} => ${leanInspect(val, seen, depth + 1)}`).join(", ")} }`;
    if (v instanceof Set) return `Set(${v.size}) { ${[...v].map((x) => leanInspect(x, seen, depth + 1)).join(", ")} }`;
    if (ArrayBuffer.isView(v)) return `${v.constructor.name}(${v.length}) [ ${[...v].join(", ")} ]`;
    const entries = Object.entries(v).map(([k, val]) => `${/^[A-Za-z_$][\w$]*$/.test(k) ? k : `'${k}'`}: ${leanInspect(val, seen, depth + 1)}`);
    const ctor = v.constructor && v.constructor.name !== "Object" ? v.constructor.name + " " : "";
    return entries.length ? `${ctor}{ ${entries.join(", ")} }` : `${ctor}{}`;
  } finally { seen.delete(v); }
}

function leanFormat(args) {
  if (args.length === 0) return "";
  let i = 0;
  let out = "";
  if (typeof args[0] === "string" && /%[sdifjoOc%]/.test(args[0])) {
    i = 1;
    out = args[0].replace(/%[sdifjoOc%]/g, (m) => {
      if (m === "%%") return "%";
      if (i >= args.length) return m;
      const a = args[i++];
      switch (m) {
        case "%s": return typeof a === "bigint" ? a + "n" : typeof a === "object" && a !== null ? leanInspect(a) : String(a);
        case "%d": case "%i": return typeof a === "bigint" ? a + "n" : String(parseInt(a, 10));
        case "%f": return String(parseFloat(a));
        case "%j": return JSON.stringify(a);
        case "%o": case "%O": return leanInspect(a);
        case "%c": return "";
        default: return m;
      }
    });
  }
  for (; i < args.length; i++) {
    out += (out ? " " : "") + (typeof args[i] === "string" ? args[i] : leanInspect(args[i]));
  }
  return out;
}

// Strip a leading `#!...` shebang line before compiling (Node does this for
// CJS/main modules). Keeps the newline so line numbers are preserved. Real
// tool entrypoints (npm-cli.js, tsc bins, .bin/* scripts) start with one.
function stripShebang(src) {
  return typeof src === "string" && src.charCodeAt(0) === 0x23 && src.charCodeAt(1) === 0x21
    ? src.slice(src.indexOf("\n") === -1 ? src.length : src.indexOf("\n"))
    : src;
}

export { boot, leanInspect, leanFormat };
