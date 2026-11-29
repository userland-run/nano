// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// NanoVM's guest network device (/dev/__net__): outbound fetches through the
// kernel's FetchBridge, streamed back to the guest, and guest listeners in
// the kernel port table.
// Mixed into NanoVM.prototype by nanovm.mjs, so `this` is the VM.

import { VM } from "./vm-layout.generated.mjs";
import { FetchBridge, ERRNO } from "../../../kernel/index.mjs";
import { STATUS_OK, SERVER_IDLE_HEARTBEAT_MS } from "./vm-constants.mjs";

class NetDeviceMethods {
  // Register a sniffed guest listener in the Kernel port table (spec §11.4)
  // so the ServeBridge can resolve the owning injector uniformly. Best-effort:
  // a stale sniff must never break the serve path.
  _registerVmPort(port) {
    if (!this._kernel || !port) return;
    try {
      if (!this._kernel.ports.lookup(port)) {
        this._kernel.ports.listen(this._process ? this._process.pid : 1, port, {
          kind: "vm",
          inject: (rawHTTP) => this.virtualServer.injectConnection(port, rawHTTP),
        });
      }
    } catch { /* EADDRINUSE from a stale sniff — injection still works */ }
  }

  // The outbound bridge lives in the Kernel (kernel/net/fetch-bridge.mjs) so
  // the VM path and nodert's net.fetch_* share one implementation. A bare
  // NanoVM (unit tests construct without _init) gets a private instance.
  get _netBridge() {
    if (this._kernel) return this._kernel.fetchBridge;
    if (!this.__localNetBridge) this.__localNetBridge = new FetchBridge();
    return this.__localNetBridge;
  }

  // Concatenate the accumulated request bytes, do the host fetch, and expose
  // the HTTP-like response as an incremental chunk stream for the guest's
  // reads. Resolves as soon as the response HEAD is available (the body may
  // still be arriving via the background pump).
  async _netFetch() {
    const parts = this._netReq || []; this._netReq = [];
    let total = 0; for (const p of parts) total += p.length;
    const reqBytes = new Uint8Array(total); let o = 0;
    for (const p of parts) { reqBytes.set(p, o); o += p.length; }
    this._netStream = await this._doNetFetch(reqBytes);
  }

  async _doNetFetch(reqBytes) {
    return this._netBridge.openFromRawRequest(reqBytes);
  }

  // Turn a fetch()-style Response into a net stream. Small responses with a
  // known Content-Length keep the legacy fully-buffered framing (byte-identical
  // to the pre-streaming bridge); everything else streams and ends with EOF.
  async _respToNetStream(resp) {
    return this._netBridge.respToStream(resp);
  }

  // Normalize a setLlmBridge() handler result into a net stream.
  async _llmResultToStream(r) {
    return this._netBridge.llmResultToStream(r);
  }

  // A net stream whose full framed response is already in memory (legacy path).
  _bufferedNetStream(bytes) {
    return this._netBridge.bufferedStream(bytes);
  }

  // Emit the response head immediately (no content-length — the body length is
  // unknown up-front; the guest reads until EOF), then pump body chunks from
  // `reader` into the queue in the background, waking any parked guest read.
  _pumpNetStream(status, statusText, headers, reader) {
    return this._netBridge.pumpStream(status, statusText, headers, reader);
  }

  // Copy the next chunk(s) of the response stream into the guest read buffer
  // and complete the read (a0 = bytes copied; 0 = EOF; -EIO on a mid-stream
  // reader error once queued data is drained). If the queue is empty but the
  // stream is still open, leave the syscall FS_PENDING and park the run loop
  // (mirrors the blocked-stdin park); the read is re-attempted on wake.
  _serveNetRead(bufPtr, bufLen) {
    const dv = new DataView(this._memory.buffer);
    const st = this._netStream;
    if (!st || bufLen === 0) {
      this._setA0(dv, 0);
      dv.setInt32(this._vmPtr + VM.status, STATUS_OK, true);
      return;
    }
    const dest = new Uint8Array(this._memory.buffer, this._ramPtr + bufPtr, bufLen);
    const r = this._netBridge.readFromStream(st, dest);
    if (r.park) {
      // Stream open, no data yet: park (status stays FS_PENDING; the run loop
      // sleeps in _parkNet and then re-enters this read via _processFsRequest).
      this._blockedOnNet = true;
      return;
    }
    if (!r.error && r.copied > 0) this._noteWrite(bufPtr, r.copied);
    this._setA0(dv, r.error ? -ERRNO.EIO : r.copied);
    dv.setInt32(this._vmPtr + VM.status, STATUS_OK, true);
  }

  // Guest closed the /dev/__net__ fd. If it read from this response, the cycle
  // is over: cancel a still-open host stream (early close) and drop the stream
  // so the next request starts clean. A close with served=false is the
  // "printf > dev; cat dev" pattern — keep the response for the follow-up
  // open+read.
  _netOnClose() {
    const st = this._netStream;
    if (st && st.served) {
      this._netBridge.cancelStream(st);
      this._netStream = null;
    }
  }

  /**
   * Park the run loop while a guest net read waits for the next response
   * chunk: resolve as soon as the stream pump delivers data / EOF / an error,
   * otherwise re-check after a short fallback. Mirror of {@link _parkStdin}.
   */
  _parkNet() {
    return this._netBridge.parkStream(this._netStream);
  }

  /**
   * Park the run loop while a guest server sits in epoll_pwait with nothing
   * ready. Resolves as soon as {@link VirtualServer#injectConnection} delivers a
   * connection (or writeStdin supplies input), otherwise after the guest's own
   * epoll timeout — libuv's next-timer deadline — so timers still fire on time.
   * `timeoutMs < 0` means the guest asked for an infinite wait (idle listening
   * server, no near timer); we back that with a heartbeat and rely on the
   * connection wake for real responsiveness. Replaces the _adaptiveYield poll
   * that busy-re-entered the event loop and pinned an idle server at 100% CPU.
   * Mirror of {@link _parkStdin} / {@link _parkNet}.
   * @param {number} timeoutMs
   */
  _parkServer(timeoutMs) {
    // A connection is already queued (or arrived while we weren't parked) →
    // re-enter the guest immediately so it can accept it.
    if (this._pendingConnections.length > 0 || this._serverWakePending) {
      this._serverWakePending = false;
      return Promise.resolve();
    }
    const ms = timeoutMs < 0 ? SERVER_IDLE_HEARTBEAT_MS : Math.max(1, timeoutMs);
    return new Promise((resolve) => {
      const wake = () => { this._serverWake = null; clearTimeout(timer); resolve(); };
      const timer = setTimeout(wake, ms);
      this._serverWake = wake;
    });
  }

  // Frame a host response as HTTP/1.1 (status line + headers + body) for the guest.
  _httpResp(status, statusText, headers, body) {
    return this._netBridge.httpResp(status, statusText, headers, body);
  }
}

export const netDeviceMethods = NetDeviceMethods.prototype;
