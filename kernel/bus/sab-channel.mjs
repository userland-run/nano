// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

// kernel/bus/sab-channel.mjs — the sync Syscall Bus plane (spec §5.1,
// Appendix C as plan-defined). One SharedArrayBuffer per process:
//
//   i32 status  @0   IDLE=0 REQUEST=1 RESPONSE=2 RESPONSE_CHUNK=3 ERROR=4
//                    REQUEST_CHUNK=5
//   u16 op      @4 · u16 flags @6 · u32 seq @8
//   u32 payloadLen @12 (total bytes of json+pad+blob)
//   u32 chunkOff   @16
//   u32 jsonLen    @20 · u32 blobLen @24
//   u32 heartbeat  @28 (Kernel-side progress counter, see below)
//   payload window @64 (default 256 KiB)
//
// Payload = UTF-8 JSON, 8-aligned pad, optional binary blob. Payloads
// larger than the window stream through it in chunks in either direction.
// The client thread blocks in Atomics.wait (workers only); the Kernel
// NEVER blocks — it services via Atomics.waitAsync (§4.2), with a
// re-arm-on-current-value loop that is immune to missed transitions.
//
// One in-flight sync request per process — the semantics of a blocked
// thread — so the per-channel state machine needs no queues.
//
// Hardening:
//   - `seq` is one value per call (all request chunks share it); the Kernel
//     echoes it on every response chunk and the client rejects any other, so
//     a late answer to an abandoned call can never become the answer to the
//     next one.
//   - The header is written by the (untrusted) process: the Kernel validates
//     payloadLen/chunkOff/jsonLen/blobLen against the window and MAX_PAYLOAD
//     and answers a malformed frame with an EINVAL ERROR frame. Nothing a
//     frame contains can throw out of the pump.
//   - While a request is being dispatched the Kernel bumps `heartbeat` every
//     HEARTBEAT_MS. The client's timeout is a liveness window, not a cap: a
//     call that legitimately blocks (spawnSync of a long child, a pipe or
//     stdin read) waits as long as the Kernel keeps working on it; only a
//     window with no progress at all fails with ETIMEDOUT.

import { ERRNO, KernelError } from "../errno.mjs";
import { OP } from "./opcodes.mjs";

const HEADER = 64;
const DEFAULT_WINDOW = 256 * 1024;
/** Largest payload (json+pad+blob) either side will (re)assemble. */
const MAX_PAYLOAD = 256 * 1024 * 1024;
/** Kernel heartbeat period while a request is in dispatch (< any sane client window). */
const HEARTBEAT_MS = 100;

/** Sync-plane status words (the runtime values of `SyncStatus`). */
const ST = Object.freeze({
  IDLE: 0,
  REQUEST: 1,
  RESPONSE: 2,
  RESPONSE_CHUNK: 3,
  ERROR: 4,
  REQUEST_CHUNK: 5,
});

const OFF = { status: 0, op: 4, flags: 6, seq: 8, payloadLen: 12, chunkOff: 16, jsonLen: 20, blobLen: 24, heartbeat: 28 };

const enc = new TextEncoder();
const dec = new TextDecoder();

const align8 = (n) => (n + 7) & ~7;

/**
 * Atomics.waitAsync, or — on an engine without it — a polling stand-in with
 * the same result shape: resolves "ok" once the value changes, re-checking at
 * a short, backing-off interval (1 → 16 ms). The pump stays correct either way
 * (it re-reads the status after every wake).
 */
const waitAsync = typeof Atomics.waitAsync === "function"
  ? (ta, i, v) => Atomics.waitAsync(ta, i, v)
  : (ta, i, v) => {
      if (Atomics.load(ta, i) !== v) return { async: false, value: "not-equal" };
      return {
        async: true,
        value: new Promise((resolve) => {
          let delay = 1;
          const tick = () => {
            if (Atomics.load(ta, i) !== v) return resolve("ok");
            delay = Math.min(delay * 2, 16);
            setTimeout(tick, delay);
          };
          setTimeout(tick, delay);
        }),
      };
    };

/** Serialize {json, blob} → one payload buffer + header lengths. */
function encodePayload(obj, blob) {
  const jsonBytes = enc.encode(JSON.stringify(obj ?? {}));
  const blobLen = blob ? blob.byteLength : 0;
  const total = align8(jsonBytes.length) + blobLen;
  const buf = new Uint8Array(total);
  buf.set(jsonBytes, 0);
  if (blob) buf.set(new Uint8Array(blob.buffer ?? blob, blob.byteOffset ?? 0, blobLen), align8(jsonBytes.length));
  return { buf, jsonLen: jsonBytes.length, blobLen };
}

function decodePayload(buf, jsonLen, blobLen) {
  const obj = jsonLen ? JSON.parse(dec.decode(buf.subarray(0, jsonLen))) : {};
  const blob = blobLen ? buf.slice(align8(jsonLen), align8(jsonLen) + blobLen) : null;
  return { obj, blob };
}

/**
 * Validate one frame's length fields (read once from the shared header).
 * @returns {string|null} why the frame is malformed, or null if it is sound
 */
function frameError({ payloadLen, chunkOff, jsonLen, blobLen }, windowLen) {
  if (payloadLen > MAX_PAYLOAD) return `payload ${payloadLen} exceeds ${MAX_PAYLOAD}`;
  if (chunkOff > payloadLen) return `chunk offset ${chunkOff} past payload ${payloadLen}`;
  if (chunkOff % windowLen !== 0) return `chunk offset ${chunkOff} not window-aligned`;
  if (jsonLen > payloadLen || blobLen > payloadLen || align8(jsonLen) + blobLen !== payloadLen) {
    return `json ${jsonLen} + blob ${blobLen} inconsistent with payload ${payloadLen}`;
  }
  return null;
}

class SabViews {
  constructor(sab) {
    this.i32 = new Int32Array(sab, 0, HEADER / 4);
    this.u16 = new Uint16Array(sab, 0, HEADER / 2);
    this.u32 = new Uint32Array(sab, 0, HEADER / 4);
    this.window = new Uint8Array(sab, HEADER);
  }

  /** Snapshot the frame header (the client may rewrite it at any time). */
  frame() {
    const u32 = this.u32;
    return {
      op: this.u16[OFF.op / 2],
      seq: u32[OFF.seq / 4],
      payloadLen: u32[OFF.payloadLen / 4],
      chunkOff: u32[OFF.chunkOff / 4],
      jsonLen: u32[OFF.jsonLen / 4],
      blobLen: u32[OFF.blobLen / 4],
    };
  }
}

// One shared ticker bumps the heartbeat of every channel with a request in
// dispatch; it stops itself on the first tick with nothing in flight.
const busyChannels = new Set();
let heartbeatTimer = null;
function heartbeatTick() {
  if (busyChannels.size === 0) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
    return;
  }
  for (const ch of busyChannels) Atomics.add(ch.v.u32, OFF.heartbeat / 4, 1);
}
function beginDispatch(ch) {
  Atomics.add(ch.v.u32, OFF.heartbeat / 4, 1); // picked up: progress
  busyChannels.add(ch);
  if (!heartbeatTimer) {
    heartbeatTimer = setInterval(heartbeatTick, HEARTBEAT_MS);
    if (heartbeatTimer.unref) heartbeatTimer.unref();
  }
}
function endDispatch(ch) {
  busyChannels.delete(ch);
}

// ============================================================
// Kernel side — non-blocking servicing
// ============================================================

/**
 * The sync plane of the bus: a SharedArrayBuffer request/response window the kernel serves for a
 * worker that blocks on Atomics.wait.
 * @internal
 */
class SabChannel {
  /**
   * @param {import("./hub.mjs").SyscallBusHub} hub
   * @param {import("../types.d.mts").Process} proc
   * @param {SharedArrayBuffer} sab
   * @param {() => boolean} [isReady] gate (async-plane hello completed)
   */
  constructor(hub, proc, sab, isReady) {
    this.hub = hub;
    this.proc = proc;
    this.v = new SabViews(sab);
    this.isReady = isReady ?? (() => true);
    this._closed = false;
    // In-progress transfers:
    this._rx = null; // { buf, got, seq } accumulating a chunked request
    this._tx = null; // { buf, off, jsonLen, blobLen, isError, seq } chunked response
    // Last line of defence: the loop below catches per frame, so this only
    // fires on a bug — and must never surface as an unhandled rejection.
    this._pump().catch(() => {});
  }

  close() {
    this._closed = true;
    endDispatch(this);
    // Wake the pump so its waitAsync loop can observe _closed and exit.
    Atomics.notify(this.v.i32, 0);
  }

  async _pump() {
    const status = this.v.i32;
    while (!this._closed) {
      try {
        const cur = Atomics.load(status, 0);
        if (this._tx && cur === ST.REQUEST) {
          // Chunk ack from the client: send the next response chunk.
          this._sendTxChunk();
          continue;
        }
        if (!this._tx && (cur === ST.REQUEST || cur === ST.REQUEST_CHUNK)) {
          await this._handle(cur);
          continue;
        }
        const w = waitAsync(status, 0, cur);
        if (w.async) await w.value;
        // Loop re-reads the current value — immune to missed transitions.
      } catch (e) {
        // A frame must never take the pump (or, unobserved, the host) down:
        // drop the transfer state and answer with an error frame.
        this._rx = null;
        this._tx = null;
        endDispatch(this);
        if (this._closed) break;
        try {
          this._sendError(new KernelError(ERRNO.EIO, undefined, `sync-plane: ${e?.message ?? e}`), this.v.u32[OFF.seq / 4]);
        } catch { /* nothing more to do for this frame */ }
      }
    }
  }

  async _handle(kind) {
    const { window } = this.v;
    const f = this.v.frame();
    const bad = frameError(f, window.length);
    if (bad) {
      this._rx = null;
      this._sendError(new KernelError(ERRNO.EINVAL, undefined, `sync-plane: malformed frame (${bad})`), f.seq);
      return;
    }
    const chunkLen = Math.min(window.length, f.payloadLen - f.chunkOff);
    const chunked = kind === ST.REQUEST_CHUNK || f.chunkOff > 0 || f.payloadLen > window.length;

    let payload;
    if (chunked) {
      // Accumulate a chunked request. Offset 0 always starts a fresh transfer
      // (discarding one the client abandoned); any other chunk must continue
      // the current transfer exactly.
      if (f.chunkOff === 0) {
        this._rx = { buf: new Uint8Array(f.payloadLen), got: 0, seq: f.seq };
      } else if (!this._rx || this._rx.seq !== f.seq || this._rx.buf.length !== f.payloadLen || this._rx.got !== f.chunkOff) {
        this._rx = null;
        this._sendError(new KernelError(ERRNO.EINVAL, undefined, "sync-plane: malformed frame (chunk out of sequence)"), f.seq);
        return;
      }
      this._rx.buf.set(window.subarray(0, chunkLen), f.chunkOff);
      this._rx.got = f.chunkOff + chunkLen;
      if (kind === ST.REQUEST_CHUNK) {
        // Ack the chunk: back to IDLE so the client writes the next one.
        Atomics.store(this.v.i32, 0, ST.IDLE);
        Atomics.notify(this.v.i32, 0);
        return;
      }
      if (this._rx.got !== f.payloadLen) {
        this._rx = null;
        this._sendError(new KernelError(ERRNO.EINVAL, undefined, "sync-plane: malformed frame (truncated request)"), f.seq);
        return;
      }
      payload = this._rx.buf;
      this._rx = null;
    } else {
      // Unchunked request: never mix in a stale partial transfer.
      this._rx = null;
      payload = window.slice(0, f.payloadLen);
    }

    let responseObj;
    let responseBlob = null;
    let isError = false;
    beginDispatch(this);
    try {
      if (!this.isReady()) throw new KernelError(ERRNO.EACCES, "ERR_NO_HELLO");
      const { obj, blob } = decodePayload(payload, f.jsonLen, f.blobLen);
      // The blob is the request's single binary argument by convention.
      if (blob) obj.data = blob.buffer;
      const result = await this.hub.dispatch(this.proc, f.op, obj);
      responseObj = { ...result };
      if (responseObj.data instanceof ArrayBuffer) {
        responseBlob = new Uint8Array(responseObj.data);
        delete responseObj.data;
      }
    } catch (e) {
      isError = true;
      responseObj = (e instanceof KernelError ? e : new KernelError(ERRNO.EIO, undefined, String(e?.message ?? e))).toJSON();
    } finally {
      endDispatch(this);
    }

    let encoded;
    try {
      encoded = encodePayload(responseObj, responseBlob);
    } catch (e) {
      // e.g. a BigInt or cyclic result: report it instead of dying.
      isError = true;
      encoded = encodePayload(new KernelError(ERRNO.EIO, undefined, `sync-plane: unencodable result (${e?.message ?? e})`).toJSON(), null);
    }
    if (encoded.buf.length > MAX_PAYLOAD) {
      isError = true;
      encoded = encodePayload(new KernelError(ERRNO.E2BIG, undefined, `sync-plane: result exceeds ${MAX_PAYLOAD} bytes`).toJSON(), null);
    }
    this._tx = { ...encoded, off: 0, isError, seq: f.seq };
    this._sendTxChunk();
  }

  /** Answer the current frame with an ERROR frame carrying `err`. */
  _sendError(err, seq) {
    this._tx = { ...encodePayload(err.toJSON(), null), off: 0, isError: true, seq: seq >>> 0 };
    this._sendTxChunk();
  }

  _sendTxChunk() {
    const { i32, u32, window } = this.v;
    const tx = this._tx;
    const chunkLen = Math.min(window.length, tx.buf.length - tx.off);
    window.set(tx.buf.subarray(tx.off, tx.off + chunkLen), 0);
    u32[OFF.seq / 4] = tx.seq;
    u32[OFF.payloadLen / 4] = tx.buf.length;
    u32[OFF.chunkOff / 4] = tx.off;
    u32[OFF.jsonLen / 4] = tx.jsonLen;
    u32[OFF.blobLen / 4] = tx.blobLen;
    tx.off += chunkLen;
    const done = tx.off >= tx.buf.length;
    const st = done ? (tx.isError ? ST.ERROR : ST.RESPONSE) : ST.RESPONSE_CHUNK;
    if (done) this._tx = null;
    // Status is stored last; the pump loop picks up the client's chunk ack.
    Atomics.store(i32, 0, st);
    Atomics.notify(i32, 0);
  }
}

// ============================================================
// Client side — blocks the calling thread (workers only)
// ============================================================

/**
 * A worker's side of SabChannel: blocking calls into the kernel.
 * @internal
 */
class SyncCaller {
  /**
   * @param {SharedArrayBuffer} sab
   * @param {{ timeoutMs?: number }} [opts] `timeoutMs` is the liveness window:
   *   a call fails with ETIMEDOUT only after a whole window in which the Kernel
   *   made no progress on it (default 30 s). A call the Kernel is still
   *   working on — e.g. a spawnSync child — waits for as long as it runs.
   */
  constructor(sab, opts = {}) {
    this.v = new SabViews(sab);
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this._seq = 0;
    // True while a call is between its first request write and the consumed
    // response — i.e. after a timeout the Kernel may still answer it late.
    this._inflight = false;
  }

  /**
   * Blocking call. `args.data` (ArrayBuffer/TypedArray) rides as the binary
   * blob; a binary result comes back as `result.data` (ArrayBuffer).
   * @throws {KernelError}
   */
  callSync(opName, args = {}) {
    const op = OP[opName];
    if (op === undefined) throw new Error(`unknown opcode ${opName}`);
    const { i32, u16, u32, window } = this.v;

    let blob = null;
    let obj = args;
    if (args.data !== undefined) {
      const d = args.data;
      blob = d instanceof ArrayBuffer ? new Uint8Array(d) : new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
      obj = { ...args };
      delete obj.data;
    }
    const { buf, jsonLen, blobLen } = encodePayload(obj, blob);

    // A previous call that timed out may still be answered: wait that out (or
    // discard its late response) before reusing the window.
    if (this._inflight) this._settleStale();

    // One seq per call (never 0), echoed by the Kernel on every response chunk.
    this._seq = (this._seq + 1) >>> 0 || 1;
    const seq = this._seq;
    this._inflight = true;

    // --- send (chunked if needed) ---
    let off = 0;
    while (true) {
      const chunkLen = Math.min(window.length, buf.length - off);
      window.set(buf.subarray(off, off + chunkLen), 0);
      u16[OFF.op / 2] = op;
      u32[OFF.seq / 4] = seq;
      u32[OFF.payloadLen / 4] = buf.length;
      u32[OFF.chunkOff / 4] = off;
      u32[OFF.jsonLen / 4] = jsonLen;
      u32[OFF.blobLen / 4] = blobLen;
      off += chunkLen;
      const last = off >= buf.length;
      Atomics.store(i32, 0, last ? ST.REQUEST : ST.REQUEST_CHUNK);
      Atomics.notify(i32, 0);
      if (last) break;
      // Wait for the kernel to drain this chunk (status back to IDLE).
      this._wait(ST.REQUEST_CHUNK);
      const st = Atomics.load(i32, 0);
      if (st === ST.ERROR) return this._receive(seq); // the Kernel refused the frame
      if (st !== ST.IDLE) {
        throw new KernelError(ERRNO.EIO, undefined, "sync-plane protocol error (send)");
      }
    }

    // --- receive (chunked if needed) ---
    this._wait(ST.REQUEST);
    return this._receive(seq);
  }

  /** Read the (possibly chunked) response to call `seq`; status is not REQUEST. */
  _receive(seq) {
    const { i32, u32, window } = this.v;
    let rx = null;
    while (true) {
      const st = Atomics.load(i32, 0);
      const f = this.v.frame();
      if (st === ST.RESPONSE || st === ST.ERROR || st === ST.RESPONSE_CHUNK) {
        if (f.seq !== seq) {
          throw new KernelError(ERRNO.EIO, undefined, `sync-plane protocol error (response seq ${f.seq}, expected ${seq})`);
        }
        const final = st !== ST.RESPONSE_CHUNK;
        const bad = frameError(f, window.length)
          ?? (rx && rx.length !== f.payloadLen ? "payload length changed mid-response" : null)
          ?? (!rx && f.chunkOff !== 0 ? "response chunk out of sequence" : null)
          ?? (final && f.chunkOff + window.length < f.payloadLen ? "truncated response" : null);
        if (bad) throw new KernelError(ERRNO.EIO, undefined, `sync-plane protocol error (${bad})`);
      }
      const chunkLen = Math.min(window.length, f.payloadLen - f.chunkOff);
      if (st === ST.RESPONSE || st === ST.ERROR) {
        let payload;
        if (rx) {
          rx.set(window.subarray(0, chunkLen), f.chunkOff);
          payload = rx;
        } else {
          payload = window.slice(0, chunkLen);
        }
        Atomics.store(i32, 0, ST.IDLE);
        this._inflight = false;
        const { obj: resultObj, blob: resultBlob } = decodePayload(payload, f.jsonLen, f.blobLen);
        if (st === ST.ERROR) throw KernelError.fromJSON(resultObj);
        if (resultBlob) resultObj.data = resultBlob.buffer;
        return resultObj;
      }
      if (st === ST.RESPONSE_CHUNK) {
        if (!rx) rx = new Uint8Array(f.payloadLen);
        rx.set(window.subarray(0, chunkLen), f.chunkOff);
        Atomics.store(i32, 0, ST.REQUEST); // ack: next chunk please
        Atomics.notify(i32, 0);
        this._wait(ST.REQUEST);
        continue;
      }
      throw new KernelError(ERRNO.EIO, undefined, `sync-plane protocol error (status ${st})`);
    }
  }

  /**
   * The previous call was abandoned mid-flight (timeout/protocol error): let
   * the Kernel finish it and discard its response, so it can never be read as
   * the answer to the next call. Throws ETIMEDOUT if the Kernel is gone.
   */
  _settleStale() {
    const { i32 } = this.v;
    for (;;) {
      const st = Atomics.load(i32, 0);
      if (st === ST.IDLE) break;
      if (st === ST.REQUEST || st === ST.REQUEST_CHUNK) {
        this._wait(st); // Kernel still on it
        continue;
      }
      if (st === ST.RESPONSE_CHUNK) {
        Atomics.store(i32, 0, ST.REQUEST); // ack and drop the rest of it
        Atomics.notify(i32, 0);
        this._wait(ST.REQUEST);
        continue;
      }
      // RESPONSE / ERROR (or garbage): the late answer — discard it.
      Atomics.store(i32, 0, ST.IDLE);
      break;
    }
    this._inflight = false;
  }

  /**
   * Block while status === whileValue. A window of `timeoutMs` without a
   * status change is fine as long as the Kernel's heartbeat moved (it is still
   * dispatching this call); a silent window means it is gone → ETIMEDOUT.
   */
  _wait(whileValue) {
    const { i32, u32 } = this.v;
    let hb = Atomics.load(u32, OFF.heartbeat / 4);
    for (;;) {
      const r = Atomics.wait(i32, 0, whileValue, this.timeoutMs);
      if (r !== "timed-out") return;
      const now = Atomics.load(u32, OFF.heartbeat / 4);
      if (now === hb) throw new KernelError(ERRNO.ETIMEDOUT, undefined, "sync call timed out");
      hb = now;
    }
  }
}

/**
 * The sync window size in bytes.
 * @internal
 */
const SYNC_WINDOW = DEFAULT_WINDOW;
/**
 * The sync window header layout (byte offsets).
 * @internal
 */
const SYNC_HEADER = HEADER;

export { SabChannel, SyncCaller, SYNC_WINDOW, SYNC_HEADER, ST };
