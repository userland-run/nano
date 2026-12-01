// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

// nodert/src/platform.mjs — the thin seam between the browser (Web Worker)
// and Node (worker_threads, used for headless tests). The nodert guest and
// the host runtime import only from here so the same code runs in both.
//
// In the browser this module is replaced at build time by a Web Worker
// implementation; the API surface is identical.

/**
 * True under Node.js.
 * @internal
 */
const isNode = typeof process !== "undefined" && process.versions?.node;

let nodeWorker = null;
let _node = null;
// Node built-ins, synchronously (process.getBuiltinModule, Node ≥ 20.16):
// there is no import for a bundler (Vite, webpack, esbuild) to resolve in a
// browser build, and no top-level await, which a worker bundled as a classic
// script (Vite's default IIFE) or an es2020 build target can't express.
const nodeBuiltin = (name) => process.getBuiltinModule(`node:${name}`);
if (isNode) {
  nodeWorker = nodeBuiltin("worker_threads");
  _node = { fs: nodeBuiltin("fs"), url: nodeBuiltin("url"), tmpdir: nodeBuiltin("os").tmpdir() };
}
let _tmpSeq = 0;

/**
 * Spawn a worker running `entryUrl` (a data: or file: URL). Returns a handle
 * whose { postMessage, onMessage, terminate } is the same in both worlds.
 * `workerData` is passed to the worker at construction (transferables move).
 */
function spawnWorker(entryUrl, workerData, transfer = [], browserWorker = null) {
  if (isNode) {
    const w = new nodeWorker.Worker(new URL(entryUrl), { workerData, transferList: transfer });
    return {
      postMessage: (msg, t) => w.postMessage(msg, t),
      onMessage: (fn) => w.on("message", fn),
      onError: (fn) => w.on("error", fn),
      // The worker thread ended (Node only; a browser Worker has no such event).
      onExit: (fn) => w.on("exit", fn),
      terminate: () => w.terminate(),
      // Whether an idle worker keeps the Node process alive (no-ops in a browser).
      ref: () => w.ref(),
      unref: () => w.unref(),
    };
  }
  // `browserWorker` is the caller's literal `new Worker(new URL("…", import.meta.url),
  // { type: "module" })`: the form bundlers recognise, so the worker entry is
  // bundled with the app (a URL built elsewhere and passed in isn't).
  const w = browserWorker ? browserWorker() : new Worker(entryUrl, { type: "module" });
  w.postMessage({ __workerData: workerData }, transfer);
  return {
    postMessage: (msg, t) => w.postMessage(msg, t ? { transfer: t } : undefined),
    onMessage: (fn) => w.addEventListener("message", (e) => fn(e.data)),
    onError: (fn) => w.addEventListener("error", fn),
    onExit: () => {},
    terminate: () => w.terminate(),
    ref: () => {},
    unref: () => {},
  };
}

/** Inside a worker: get the workerData and the parent message port. */
async function workerContext() {
  if (isNode) {
    const { workerData, parentPort } = nodeWorker;
    return {
      workerData,
      post: (msg, t) => parentPort.postMessage(msg, t),
      onMessage: (fn) => parentPort.on("message", fn),
    };
  }
  // Browser: workerData arrives as the first { __workerData } message.
  return await new Promise((resolve) => {
    self.addEventListener(
      "message",
      (e) => {
        resolve({
          workerData: e.data.__workerData,
          post: (msg, t) => self.postMessage(msg, t ? { transfer: t } : undefined),
          onMessage: (fn) => self.addEventListener("message", (ev) => fn(ev.data)),
        });
      },
      { once: true }
    );
  });
}

// Create a JS module URL for `source` that host import() can evaluate. The
// browser uses blob: URLs (flat, short references); Node has no
// URL.createObjectURL, so it uses data: URLs (imports must be inlined
// bottom-up by the caller). Returns { url, revoke }.
/**
 * A URL `import()` can load `source` from: a blob: URL in a browser, a data: or temp-file URL under
 * Node. Returns `{ url, revoke }`.
 * @internal
 */
function createModuleUrl(source) {
  if (!isNode && typeof URL !== "undefined" && URL.createObjectURL) {
    const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
    return { url, revoke: () => URL.revokeObjectURL(url) };
  }
  // Node: data: URLs are simplest but blow up for large modules (a 16MB bundle
  // → a ~48MB URL the ESM loader rejects). Spill big sources to a temp .mjs and
  // import via a file: URL; small ones stay on fast data: URLs. (The browser
  // uses blob: URLs above, which have no such size limit.)
  if (isNode && _node && source.length > 128 * 1024) {
    const p = `${_node.tmpdir}/nodert-${process.pid}-${_tmpSeq++}.mjs`;
    _node.fs.writeFileSync(p, source);
    return { url: _node.url.pathToFileURL(p).href, revoke: () => { try { _node.fs.unlinkSync(p); } catch {} } };
  }
  const url = "data:text/javascript;charset=utf-8," + encodeURIComponent(source);
  return { url, revoke: () => {} };
}

/**
 * Whether this host can make blob: URLs.
 * @internal
 */
const supportsBlobUrls = () => !isNode && typeof URL !== "undefined" && !!URL.createObjectURL;

/**
 * Throw an actionable error when SharedArrayBuffer is unavailable — in a
 * browser that means the page is not cross-origin isolated. Every worker tier
 * (nodert, wasm apps, Boa) needs it for its sync bus channel.
 */
function requireSharedMemory(what = "this runtime") {
  if (typeof SharedArrayBuffer === "function") return;
  throw new Error(
    `${what} needs SharedArrayBuffer, which browsers only expose to cross-origin isolated pages: ` +
    "serve the page with `Cross-Origin-Opener-Policy: same-origin` and " +
    "`Cross-Origin-Embedder-Policy: require-corp` (see docs/browser-support.md in the nano repo)");
}

export { isNode, spawnWorker, workerContext, createModuleUrl, supportsBlobUrls, requireSharedMemory };
