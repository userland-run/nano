# Browser support

NanoVM runs unbundled in the browser (ES modules, module workers, WebAssembly
with shared memory). Two things are required of the page:

1. **Cross-origin isolation.** The guest's memory is a `SharedArrayBuffer`
   shared with workers (nodert, wasm-tier apps, Boa), which browsers only
   allow in cross-origin isolated pages. Serve the page (and its workers)
   with:

   ```
   Cross-Origin-Opener-Policy: same-origin
   Cross-Origin-Embedder-Policy: require-corp
   ```

   Every cross-origin subresource then needs `Cross-Origin-Resource-Policy`
   (or CORS). `test/browser/server.mjs` is a minimal server that sets them.

   Without isolation: Chromium still allows shared *wasm* memory, so the
   RISC-V emulator runs (NanoVM logs a one-time warning), but the worker tiers
   — nodert, wasm apps, Boa scripting — throw an error naming these headers
   when they start. Browsers that refuse shared wasm memory make
   `NanoVM.create()` throw the same actionable error.

2. **Module workers + `Atomics.wait`/`waitAsync`.** Workers are started as
   module workers; the sync bus parks on `Atomics.wait` inside workers.

| Browser | Status |
|---|---|
| Chromium / Chrome | tested in CI (`test/browser/e2e.mjs`, Playwright) |
| Firefox | tested in CI |
| Safari (WebKit) | tested in CI (Playwright WebKit) |
| iOS Safari | not in CI; memory-constrained: keep `ramMB` small |

**Persistence** (`vm.persist()` / `kernel.vfs.persist()`, [persistence.md](persistence.md))
uses the Origin Private File System, which every engine above has in a normal window. Safari
refuses it in Private Browsing, and so does WebKit in an ephemeral (Playwright) context;
`persist()` then fails with ENOSYS and the VFS stays in memory.

Run the e2e locally with `make test-browser` (set `PLAYWRIGHT` to a
`playwright/index.mjs` and `BROWSERS="chromium firefox webkit"` as needed).

Content-Security-Policy: workers are created from module URLs (and `blob:`
URLs for generated modules) — allow `worker-src 'self' blob:`.

**Bundlers.** Every entry point bundles for the browser (checked in CI by
`tools/check-browser-bundle.sh` with esbuild): Node built-ins are only ever
imported through computed specifiers under Node, and workers are created as
`new Worker(new URL("…", import.meta.url), { type: "module" })`, the form
Vite, webpack and esbuild recognise and bundle.

**Without `Atomics.waitAsync`** the kernel's sync bus falls back to polling
(1 → 16 ms back-off): correct, somewhat higher latency per sync call.
