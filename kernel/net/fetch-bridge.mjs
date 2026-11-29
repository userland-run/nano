// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

// kernel/net/fetch-bridge.mjs — the outbound host-fetch bridge (spec §11.2),
// extracted from container/nanovm.mjs so the VM's /dev/__net__ path and the
// nodert tier's net.fetch_* opcodes share ONE streaming/backpressure
// implementation and one capability chokepoint.
//
// A "net stream" is the plain-object state machine the VM's guest reads
// (and the hub's fetch_read) drain:
//   { chunks: Uint8Array[], pos, ended, error, reader, served,
//     eofDelivered, waker, queued, resume }
// `queued` counts unread bytes; the background pump pauses (`resume` is its
// wake-up) while it is at NET_QUEUE_MAX, so a fast origin and a slow reader
// cost bounded memory.
//
// Policy. Each open() may carry a fetch policy — the calling process's
// capabilities in bridge terms (see fetchPolicyFromCaps):
//   { fetchHosts: "all"|"none"|string[], llm: boolean, corsProxy?: boolean }
// No policy = the trusted embedder/VM path (any host, LLM bridge allowed).
//   - Redirects are followed by the bridge ({redirect:"manual"}), so the
//     allowlist is re-checked on EVERY hop, non-http(s) targets and the
//     internal LLM origin are refused, credentials never cross origins, and
//     hops are bounded. (Browsers hide manual-redirect targets — an
//     "opaqueredirect" response — so there an unrestricted policy lets the
//     browser follow, and a restricted one fails closed on a redirect.)
//   - The internal origin nanoinfer.internal (the in-page LLM bridge) needs
//     the `llm` capability (caps.net.llm).
//   - The CORS proxy is opt-in twice: the embedder must configure one, and a
//     restricted policy must also set corsProxy (its data would otherwise go
//     to a host outside its allowlist). Proxied requests never carry
//     Authorization / Proxy-Authorization / Cookie.
//   - `disabled` refuses every request.

/** The largest request body a guest may send through the bridge, in bytes. */
const NET_BUFFER_MAX = 256 * 1024;
/** Unread bytes a streaming response may queue before its pump pauses. */
const NET_QUEUE_MAX = 4 * NET_BUFFER_MAX;
const MAX_REDIRECTS = 20;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const LLM_HOST = "nanoinfer.internal";
/** Never forwarded to a CORS proxy or across a cross-origin redirect. */
const CREDENTIAL_HEADERS = new Set(["authorization", "proxy-authorization", "cookie"]);
/** Request-body headers dropped when a redirect rewrites the method to GET. */
const BODY_HEADERS = new Set(["content-type", "content-length", "content-encoding", "content-language", "content-location"]);
/** Browser fetch() hides manual-redirect targets (opaqueredirect responses). */
const OPAQUE_REDIRECTS = typeof globalThis.document !== "undefined" || typeof globalThis.WorkerGlobalScope !== "undefined";

/**
 * A Kernel process's capabilities as a bridge fetch policy (spec §7.3):
 * pass it as `open(req, policy)` so redirect hops are checked against the
 * same allowlist net.fetch_open checked the first URL against.
 * @param {import("../types.d.mts").Capabilities} caps
 */
function fetchPolicyFromCaps(caps) {
  return { fetchHosts: caps?.net?.fetchHosts ?? "none", llm: !!caps?.net?.llm };
}

const unrestricted = (policy) => !policy || policy.fetchHosts === undefined || policy.fetchHosts === "all";

function hostAllowed(policy, hostname) {
  if (unrestricted(policy)) return true;
  return Array.isArray(policy.fetchHosts) && policy.fetchHosts.includes(hostname);
}

/** Plain-object copy of request headers (plain object or a Headers-like). */
function headerObject(h) {
  const out = {};
  if (!h) return out;
  if (typeof h.forEach === "function" && typeof h.get === "function") h.forEach((v, k) => { out[k] = v; });
  else Object.assign(out, h);
  return out;
}

function withoutHeaders(headers, names) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) if (!names.has(k.toLowerCase())) out[k] = v;
  return out;
}

function discardBody(resp) {
  try {
    const p = resp?.body?.cancel?.();
    if (p && typeof p.catch === "function") p.catch(() => {});
  } catch { /* already consumed / not a stream */ }
}

/**
 * The guest's outbound HTTP(S): requests from the VM and nodert go through the host's `fetch`,
 * under each process's fetch policy, with the opt-in CORS proxy and the LLM bridge.
 */
class FetchBridge {
  constructor() {
    /** The opt-in CORS proxy URL, or null (no proxy). */
    this.corsProxyUrl = null;
    /** When true, every request is refused. */
    this.disabled = false;
    /** The handler for `nanoinfer.internal` requests (an in-page LLM), or null. */
    this.llmBridge = null;
  }

  /** Set `corsProxyUrl` and `disabled`. */
  configure({ corsProxyUrl = null, disabled = false } = {}) {
    if (corsProxyUrl) {
      let u = null;
      try { u = new URL(corsProxyUrl); } catch { /* reported below */ }
      if (!u || (u.protocol !== "http:" && u.protocol !== "https:")) {
        throw new TypeError(`nano-net: corsProxyUrl must be an absolute http(s) URL (got ${corsProxyUrl})`);
      }
    }
    this.corsProxyUrl = corsProxyUrl || null;
    this.disabled = !!disabled;
  }

  /** Install the handler for requests to `nanoinfer.internal` (null removes it). */
  setLlmBridge(handler) {
    this.llmBridge = handler || null;
  }

  /**
   * VM entry: parse the guest's raw "METHOD URL\nHeader: v\n\nbody" request
   * bytes and open a net stream for the response.
   * @param {Uint8Array} reqBytes
   * @param {{fetchHosts?: "all"|"none"|string[], llm?: boolean, corsProxy?: boolean}} [policy]
   */
  async openFromRawRequest(reqBytes, policy) {
    const { method, url, headers, body } = parseRawRequest(reqBytes);
    if (!url) return this.bufferedStream(this.httpResp(400, "Bad Request", {}, "nano-net: missing URL"));
    return this.open({ method, url, headers, body }, policy);
  }

  /**
   * Structured entry (net.fetch_open): open a net stream for the response.
   * Never rejects — transport failures come back as framed 502 responses,
   * exactly like the VM path; policy refusals as framed 403s. `body` is a
   * string or raw bytes (Uint8Array). `policy` is the caller's fetch policy
   * (fetchPolicyFromCaps); omitted = the trusted embedder/VM path.
   *
   * Only absolute http(s) URLs are accepted (no relative URLs resolved against
   * the embedding page, no data:/blob:/file: schemes), and requests are sent
   * with credentials:"omit" so guest code can never ride the page's cookies or
   * HTTP auth.
   */
  async open({ method = "GET", url, headers = {}, body = "" }, policy) {
    try {
      if (this.disabled) return this.refuse("network disabled");
      let parsed = null;
      try { parsed = new URL(url); } catch { /* relative / malformed */ }
      if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
        return this.bufferedStream(this.httpResp(400, "Bad Request", {}, "nano-net: URL must be an absolute http(s) URL"));
      }
      // Internal origin: route to the in-page LLM bridge instead of fetch().
      if (parsed.hostname === LLM_HOST) {
        if (policy && !policy.llm) return this.refuse(`the llm capability is required for ${LLM_HOST}`);
        if (!this.llmBridge) {
          return this.bufferedStream(this.httpResp(502, "Bad Gateway", {}, "nano-net: no LLM bridge registered"));
        }
        // The bridge contract hands handlers a text body (LLM APIs are JSON).
        const text = typeof body === "string" ? body : new TextDecoder().decode(body);
        const r = await this.llmBridge({ method, url, headers, body: text });
        return await this.llmResultToStream(r);
      }
      if (!hostAllowed(policy, parsed.hostname)) return this.refuse(`${parsed.hostname} is not in the fetch allowlist`);
      const r = await this._fetchFollowingRedirects({ method, url, headers: headerObject(headers), body }, policy);
      if (r.refused) return r.refused;
      return await this.respToStream(r.resp);
    } catch (e) {
      return this.bufferedStream(this.httpResp(502, "Bad Gateway", {}, "nano-net: " + (e?.message || String(e))));
    }
  }

  /** A framed 403 policy refusal. */
  refuse(why) {
    return this.bufferedStream(this.httpResp(403, "Forbidden", {}, "nano-net: " + why));
  }

  /**
   * fetch() one request, following redirects hop by hop under `policy`.
   * @returns {Promise<{resp: any} | {refused: object}>}
   */
  async _fetchFollowingRedirects({ method, url, headers, body }, policy) {
    // In a browser an unrestricted request may let fetch() follow (it hides
    // manual-redirect targets); everywhere else the bridge follows itself.
    const manual = !(OPAQUE_REDIRECTS && unrestricted(policy));
    const mayProxy = !!this.corsProxyUrl && (unrestricted(policy) || policy.corsProxy === true);
    let cur = url;
    for (let hop = 0; ; hop++) {
      const opts = { method, headers, credentials: "omit", redirect: manual ? "manual" : "follow" };
      if (method !== "GET" && method !== "HEAD" && body && body.length) opts.body = body;
      let resp;
      try {
        resp = await fetch(cur, opts);
      } catch (e) {
        // Direct fetch blocked (CORS/network) → retry via the Tier-1.5 proxy
        // if allowed. This only ever runs before the first response byte
        // exists, so the retry can never interleave with streamed output.
        if (!mayProxy) throw e;
        const u = this.corsProxyUrl + (this.corsProxyUrl.includes("?") ? "&" : "?") + "apiurl=" + encodeURIComponent(cur);
        resp = await fetch(u, { ...opts, headers: withoutHeaders(headers, CREDENTIAL_HEADERS) });
      }
      if (resp.type === "opaqueredirect") {
        discardBody(resp);
        return { refused: this.refuse("redirect target is hidden by the browser; it cannot be checked against the fetch allowlist") };
      }
      const location = manual && REDIRECT_STATUSES.has(resp.status) ? resp.headers.get("location") : null;
      if (!location) return { resp }; // final response (a 3xx without Location is final too)
      discardBody(resp);
      if (hop >= MAX_REDIRECTS) {
        return { refused: this.bufferedStream(this.httpResp(502, "Bad Gateway", {}, `nano-net: more than ${MAX_REDIRECTS} redirects`)) };
      }
      let next = null;
      try { next = new URL(location, cur); } catch { /* reported below */ }
      if (!next || (next.protocol !== "http:" && next.protocol !== "https:")) {
        return { refused: this.refuse(`redirect to a non-http(s) URL refused (${location})`) };
      }
      if (next.hostname === LLM_HOST) return { refused: this.refuse(`redirect into ${LLM_HOST} refused`) };
      if (!hostAllowed(policy, next.hostname)) {
        return { refused: this.refuse(`redirect to ${next.hostname} refused: not in the fetch allowlist`) };
      }
      // Fetch-spec method rewrite: 303 → GET (except HEAD); 301/302 POST → GET.
      if ((resp.status === 303 && method !== "HEAD") || ((resp.status === 301 || resp.status === 302) && method === "POST")) {
        method = "GET";
        body = "";
        headers = withoutHeaders(headers, BODY_HEADERS);
      }
      // Credentials the request named for one origin never follow it to another.
      if (next.origin !== new URL(cur).origin) headers = withoutHeaders(headers, CREDENTIAL_HEADERS);
      cur = next.href;
    }
  }

  // Turn a fetch()-style Response into a net stream. Small responses with a
  // known Content-Length keep the legacy fully-buffered framing (byte-identical
  // to the pre-streaming bridge); everything else streams and ends with EOF.
  /**
   * Response framing for the net stream protocol (the hub and the VM net device use it).
   * @internal
   */
  async respToStream(resp) {
    const hdrs = {}; resp.headers.forEach((v, k) => { hdrs[k] = v; });
    const cl = parseInt(resp.headers.get("content-length") ?? "", 10);
    if (!resp.body || (Number.isFinite(cl) && cl <= NET_BUFFER_MAX)) {
      const buf = new Uint8Array(await resp.arrayBuffer());
      return this.bufferedStream(this.httpResp(resp.status, resp.statusText || "", hdrs, buf));
    }
    return this.pumpStream(resp.status, resp.statusText || "", hdrs, resp.body.getReader());
  }

  // Normalize an LLM-bridge handler result into a net stream.
  /**
   * Response framing for the net stream protocol (the hub and the VM net device use it).
   * @internal
   */
  async llmResultToStream(r) {
    if (typeof Response !== "undefined" && r instanceof Response) return this.respToStream(r);
    if (!r) return this.bufferedStream(this.httpResp(502, "Bad Gateway", {}, "nano-net: empty LLM bridge result"));
    const status = r.status ?? 200;
    const statusText = r.statusText ?? "";
    const hdrs = {};
    const rh = r.headers;
    if (rh && typeof rh.forEach === "function" && typeof rh.get === "function") rh.forEach((v, k) => { hdrs[k] = v; });
    else if (rh) Object.assign(hdrs, rh);
    const b = r.body;
    if (b && typeof b.getReader === "function") return this.pumpStream(status, statusText, hdrs, b.getReader());
    const bytes = b == null ? new Uint8Array(0) : (typeof b === "string" ? new TextEncoder().encode(b) : b);
    return this.bufferedStream(this.httpResp(status, statusText, hdrs, bytes));
  }

  // A net stream whose full framed response is already in memory (legacy path).
  /**
   * Response framing for the net stream protocol (the hub and the VM net device use it).
   * @internal
   */
  bufferedStream(bytes) {
    return { chunks: [bytes], pos: 0, ended: true, error: null, reader: null,
             served: false, eofDelivered: false, waker: null, queued: bytes.length, resume: null };
  }

  // Emit the response head immediately (no content-length — the body length is
  // unknown up-front; the reader consumes until EOF), then pump body chunks
  // from `reader` into the queue in the background, waking any parked read.
  // The pump pauses while NET_QUEUE_MAX unread bytes are queued (backpressure
  // reaches the origin through the reader) and resumes as the consumer drains.
  /**
   * Response framing for the net stream protocol (the hub and the VM net device use it).
   * @internal
   */
  pumpStream(status, statusText, headers, reader) {
    const st = { chunks: [], pos: 0, ended: false, error: null, reader,
                 served: false, eofDelivered: false, waker: null, queued: 0, resume: null };
    let head = `HTTP/1.1 ${status} ${statusText}\r\n`;
    for (const [k, v] of Object.entries(headers)) {
      const kl = k.toLowerCase();
      // The streamed body is decoded/reframed by the host, so the origin's
      // length/coding headers no longer describe it — drop them.
      if (kl === "content-length" || kl === "transfer-encoding" || kl === "content-encoding") continue;
      head += `${k}: ${v}\r\n`;
    }
    head += `\r\n`;
    const headBytes = new TextEncoder().encode(head);
    st.chunks.push(headBytes);
    st.queued = headBytes.length;
    (async () => {
      try {
        for (;;) {
          while (st.queued >= NET_QUEUE_MAX && !st.ended) {
            await new Promise((resolve) => { st.resume = resolve; });
          }
          st.resume = null;
          if (st.ended) break; // cancelled by the consumer while paused
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.length) {
            st.chunks.push(value);
            st.queued += value.length;
            if (st.waker) st.waker();
          }
        }
      } catch (e) {
        st.error = e; // surfaced as EIO once the queued chunks are drained
      }
      st.ended = true;
      if (st.waker) st.waker();
    })();
    return st;
  }

  /**
   * Copy up to dest.length queued bytes from the stream. Returns
   * { copied } with copied > 0 for data, { eof: true } / { error } when
   * drained, or { park: true } when the stream is open with nothing queued
   * (the caller parks and retries after `parkStream`).
   */
  readFromStream(st, dest) {
    let copied = 0;
    while (copied < dest.length && st.chunks.length) {
      const c = st.chunks[0];
      const n = Math.min(c.length - st.pos, dest.length - copied);
      dest.set(c.subarray(st.pos, st.pos + n), copied);
      st.pos += n; copied += n;
      if (st.pos >= c.length) { st.chunks.shift(); st.pos = 0; }
    }
    if (copied > 0) {
      st.served = true;
      if (st.queued !== undefined) st.queued -= copied;
      // Room again: let a paused pump read on.
      if (st.resume && st.queued < NET_QUEUE_MAX) { const r = st.resume; st.resume = null; r(); }
      return { copied };
    }
    if (st.error) {
      st.eofDelivered = true;
      return { error: st.error, copied: 0 };
    }
    if (st.ended) {
      st.eofDelivered = true;
      return { eof: true, copied: 0 };
    }
    return { park: true, copied: 0 };
  }

  /** Resolve when the pump delivers data/EOF/error, or after a short fallback. */
  parkStream(st, fallbackMs = 50) {
    if (!st || st.chunks.length || st.ended) return Promise.resolve();
    return new Promise((resolve) => {
      const wake = () => { st.waker = null; clearTimeout(timer); resolve(); };
      const timer = setTimeout(wake, fallbackMs);
      st.waker = wake;
    });
  }

  /** Cancel a still-open host stream (early close by the consumer). */
  cancelStream(st) {
    if (!st) return;
    if (!st.ended && st.reader) { try { st.reader.cancel(); } catch { /* already errored/closed */ } }
    st.ended = true;
    if (st.resume) { const r = st.resume; st.resume = null; r(); } // let a paused pump exit
    if (st.waker) st.waker();
  }

  // Frame a host response as HTTP/1.1 (status line + headers + body).
  /**
   * Response framing for the net stream protocol (the hub and the VM net device use it).
   * @internal
   */
  httpResp(status, statusText, headers, body) {
    const bodyBytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
    let head = `HTTP/1.1 ${status} ${statusText}\r\n`;
    for (const [k, v] of Object.entries(headers)) head += `${k}: ${v}\r\n`;
    head += `content-length: ${bodyBytes.length}\r\n\r\n`;
    const headBytes = new TextEncoder().encode(head);
    const out = new Uint8Array(headBytes.length + bodyBytes.length);
    out.set(headBytes, 0); out.set(bodyBytes, headBytes.length);
    return out;
  }
}

/**
 * Parse the raw "METHOD URL\nHeader: v\n...\n\nbody" request form. Only the
 * head is decoded as text; the body stays raw bytes so binary uploads survive
 * byte-for-byte (a UTF-8 decode/re-encode would mangle any non-UTF-8
 * sequence). Shared with the capability check (net.fetch_open_raw), so the
 * host it vets is the host the bridge fetches.
 * @param {Uint8Array} reqBytes
 * @returns {{ method: string, url: string | undefined, headers: Record<string, string>, body: Uint8Array }}
 */
function parseRawRequest(reqBytes) {
  let sep = -1;
  for (let i = 0; i + 1 < reqBytes.length; i++) {
    if (reqBytes[i] === 0x0a && reqBytes[i + 1] === 0x0a) { sep = i; break; }
  }
  const head = new TextDecoder().decode(sep >= 0 ? reqBytes.subarray(0, sep) : reqBytes);
  const body = sep >= 0 ? reqBytes.slice(sep + 2) : new Uint8Array(0);
  const lines = head.split("\n").map((l) => l.replace(/\r$/, "")).filter(Boolean);
  const first = (lines.shift() || "GET ").trim().split(/\s+/);
  const method = (first[0] || "GET").toUpperCase();
  const url = first[1];
  const headers = {};
  for (const l of lines) { const i = l.indexOf(":"); if (i > 0) headers[l.slice(0, i).trim()] = l.slice(i + 1).trim(); }
  return { method, url, headers, body };
}

export { FetchBridge, NET_BUFFER_MAX, NET_QUEUE_MAX, fetchPolicyFromCaps, parseRawRequest };
