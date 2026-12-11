// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// The virtual server: bridges Service Worker HTTP requests into the guest's
// listening sockets (docs/virtual-server.md).

import { INJECT_BACKLOG_FULL, CONN_CHUNK } from "./vm-constants.mjs";

// ============================================================
// VirtualServer — bridges Service Worker HTTP to VM sockets
// ============================================================

export class VirtualServer {
  constructor(vm) {
    this._vm = vm;
  }

  /**
   * Inject an HTTP connection into the VM's socket layer.
   * Called by sw-bridge when the Service Worker intercepts a request
   * from the preview iframe.
   *
   * @param {number} port - Target port (e.g. 8080)
   * @param {string} httpRequest - Raw HTTP request string (e.g. "GET / HTTP/1.1\r\n...")
   * @returns {Promise<Uint8Array>} Raw HTTP response bytes
   */
  async injectConnection(port, httpRequest) {
    const vm = this._vm;
    const X = vm._exports;

    if (!X.vm_inject_connection) {
      throw new Error("WASM missing vm_inject_connection export");
    }

    // The raw HTTP request: a string, or bytes (binary-safe bodies from a
    // service worker).
    const requestBytes = typeof httpRequest === "string" ? new TextEncoder().encode(httpRequest) : new Uint8Array(httpRequest);

    if (!vm._scratchPtr) {
      throw new Error("Scratch buffer not allocated");
    }
    // No live run (it ended or was cancelled): nothing will accept the
    // connection, so it's refused like one to a port nobody listens on.
    if (!vm._liveRunId) {
      throw new Error(`inject_connection failed: -1 (no server on port ${port}?)`);
    }

    // Inject with the first chunk only — it must fit the 32 KB scratch buffer
    // and the socket's 16 KB receive ring (a bigger request used to be copied
    // whole into scratch, overwriting the wasm heap, then cut at 16 KB).
    // _pollConnections streams the rest as the server drains its buffer.
    const first = Math.min(requestBytes.length, CONN_CHUNK);
    new Uint8Array(vm._memory.buffer).set(requestBytes.subarray(0, first), vm._scratchPtr);
    const connId = X.vm_inject_connection(vm._vmPtr, port, vm._scratchPtr, first);

    if (connId === INJECT_BACKLOG_FULL) {
      throw new Error(`inject_connection failed: ECONNREFUSED (accept backlog on port ${port} is full)`);
    }
    if (connId < 0) {
      throw new Error(`inject_connection failed: ${connId} (no server on port ${port}?)`);
    }
    let pendingReq = requestBytes.subarray(first);
    if (pendingReq.length && !X.vm_conn_write) {
      console.warn(`[nanovm] request truncated to ${first} bytes: this wasm build has no vm_conn_write`);
      pendingReq = null;
    }

    // Return a promise that resolves when the response is complete
    return new Promise((resolve) => {
      vm._pendingConnections.push({
        connId,
        resolve,
        responseChunks: [],
        pendingReq: pendingReq && pendingReq.length ? pendingReq : null,
      });
      // Wake a run loop parked on an idle server so it accepts this connection
      // now instead of after the heartbeat. If it isn't parked yet, latch the
      // wake so the next _parkServer() returns immediately.
      vm._serverWakePending = true;
      if (vm._serverWake) vm._serverWake();
      vm._wake?.();
    });
  }
}
