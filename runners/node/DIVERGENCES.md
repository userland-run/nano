# nodert Divergence Registry

The reference oracle is the real Node v25.4.0 running in NanoVM (spec §16.4, G4).
Any observable difference between `nodert` and the oracle is a `nodert` bug **unless
recorded here**. The differential/ordering harnesses fail on any un-annotated diff.

Format: `id | area | nodert behavior | reference behavior | rationale | spec | tests`.

| id | area | nodert | reference | rationale | spec |
|---|---|---|---|---|---|
| DIV-001 | process.platform/arch | `linux` / `x64` | VM: `linux` / `riscv64` | Max ecosystem compatibility; packages special-case linux/x64 | §8.3 |
| DIV-BUF-M0 | `Buffer` | nodert lean Buffer (host-native primitives) | upstream `lib/buffer.js` | M0 lean bring-up; upgraded to upstream buffer.js in M1 (needs streams/blob closure) | §8 |
| DIV-CONSOLE-M0 | `console` | lean formatter, no color | upstream `lib/internal/console/*` | M0; upgraded when Writable streams land (M1) | §8.6 |
| DIV-FS-M0 | `fs` | nodert bus-backed fs module | upstream `lib/fs.js` | M0 covers sync+promises+callbacks; upstream fs.js + streams in M1 | §8.5 |
| DIV-INSPECT-PROMISE | `util.inspect` of promises/proxies | shows `[object]`/degraded | full introspection | `getPromiseDetails`/`getProxyDetails` are not implementable on the host engine | §8.4 |
| DIV-VM-CONTEXT | `vm` contexts | a sandbox scope on the host engine: the code is a direct eval inside `with (context)`, so assignments to undeclared names land on the context object; a top-level `var` or function declaration stays local to the evaluation | a separate V8 context: top-level declarations become properties of the context object | A Worker has no second realm (no ShadowRealm yet). Neither is a security boundary | §8.9 |
| DIV-SQLITE-DUCKDB | `node:sqlite` | the kernel `duckdb` service: on a Node host, the host's real `node:sqlite` (in-memory, one database per guest path); in the browser, DuckDB-wasm + its sqlite extension when wired, else a mini-SQL smoke evaluator | real embedded SQLite file | User decision; DuckDB dialect/error-code differences in the browser; databases are not persisted to the VFS; transaction-control errors are tolerated because connections to a path share one database | §8.8 |
| DIV-URL-M0 | `require("url")` | host WHATWG URL/URLSearchParams + lean helpers | upstream `lib/url.js` | upstream url needs the ada `url` binding (M2); host URL is WHATWG-standard | §8.4 |
| DIV-RSPACK | `rspack` service | ERR_NODE_HOST_UNSUPPORTED | native bundler | No browser-wasm build of Rspack exists; use the VM or esbuild-wasm | §13 |
| DIV-NET-M0 | `net` | nodert loopback sockets (Kernel pipes) | upstream lib/net.js (tcp_wrap) | M1; loopback-only, upstream net.js needs tcp_wrap/LibuvStreamWrap | §11 |
| DIV-HTTP-M0 | `http`, `https` | lean HTTP/1.1: over the net loopback to a loopback host, through the kernel fetch bridge (the host's fetch) to any other host | upstream lib/http.js (llhttp) over tcp_wrap / TLS | M1; Content-Length bodies, no chunked-request parsing yet. A custom Agent's `createConnection` (npm's agents) isn't used: requests leave through the bridge | §11 |
| DIV-TLS-RAW | `tls` | `tls.connect` to a loopback host is plain net; to any other host it fails with ERR_NODE_HOST_UNSUPPORTED | a TLS socket | no OpenSSL / raw sockets in a worker; https and fetch reach outside hosts through the bridge | §11 |
| DIV-DNS | `dns` | localhost and IP literals resolve locally; other names are ENOTFOUND | the system resolver | no resolver in a worker; the bridge resolves host names host-side | §11 |
| DIV-DGRAM | `dgram` | sockets bind, but a send fails with ERR_NODE_HOST_UNSUPPORTED (callback or `'error'` listener; dropped with neither) | UDP | no UDP egress from a worker | §11 |
| DIV-CRYPTO-M0 | `crypto` | sha256/sha1 + hmac + random | full node:crypto (BoringSSL) | M1 subset; legacy ciphers/DH/scrypt need BoringSSL-wasm | §8.8 |
| WASM-TERM | wasip1 apps | no termios / raw-mode TUI | native TTY | wasip1 has no termios; line-oriented tools only | wasm-tier T3 |
| WASM-SIGNAL | wasip1 apps | kill always terminates | signal delivery | wasip1 has no signals; SIGTERM/SIGKILL both teardown | wasm-tier T4 |
| WASM-SOCK | wasip1 apps | sock_* → ENOTSUP | sockets | wasip1 has no sockets outside wasi-http (W-3) | wasm-tier P3 |
| DIV-ESM-CYCLE | ESM circular imports | multi-node SCC concatenated into one module (shared scope) | separate module records with live bindings | The blob-URL model can't cycle across URLs; concatenation resolves the cycle intra-module — top-level name collisions across cycle members are the caller's responsibility | §9.2 |
| DIV-ESM-DATAURL | ESM module URLs (Node) | data: URLs (headless) | blob: URLs (browser) | Node has no URL.createObjectURL; the browser uses flat blob: URLs. Behavior identical; deep graphs are larger under data: | §9.2 |
| DIV-WT-JSON | worker_threads messaging | JSON-framed over Kernel pipes | V8 structured serialize + SAB transfer | M2; covers plain-data messages. Full structuredClone/SAB transfer is a refinement | §10.3 |
| DIV-SH-LEAN | the "vm" shell delegate (headless, portable) | lean POSIX-ish sh (sequencing, builtins, spawn) | real BusyBox `sh` | M3 headless stand-in with IDENTICAL cross-tier routing. RESOLVED where a live NanoVM is available: `runners/riscv/host/vm-delegate.mjs` runs REAL BusyBox as a cross-tier shell (busybox applets in the emulator, `node …` in nodert) over the shared VFS — the true §12.3 path | §12.3 |

## Upstream modules running VERBATIM (P2 — no reimplementation)

These vendored `lib/*.js` modules execute byte-identical on the host engine over
the nodert bindings (verified in `test/upstream.mjs`): **events** (EventEmitter),
**querystring**, **punycode**, **string_decoder** (native binding, multibyte-safe),
**assert**, **path**. This list grows each milestone as more bindings land; the
lean nodert shims (Buffer/console/fs/url above) are replaced by their upstream
counterparts as their dependency closures (streams, ada) come online in M1/M2.

## Notes

- M0 lean-implementation divergences (DIV-*-M0) are temporary bring-up shims, not
  permanent behavior; each is retired when its upstream lib module runs verbatim.
