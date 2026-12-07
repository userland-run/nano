# Embedding NanoVM

How to run NanoVM inside your own project, in a browser page or in Node.js. You don't need
the devenv image (the old all-in-one bundle) for this. Programs beyond BusyBox (Node.js,
TypeScript, other tools) come from the [catalog](https://github.com/userland-run/catalog), or
you install them into the VFS yourself.

## What you need

| Piece | Where it comes from |
|---|---|
| the host (JS) | the npm package `@userland-run/nano` (each release attaches the tarball) |
| the emulator | `wasm/nano.wasm` in the package (the bare emulator), or `wasm/nano.busybox.wasm`, which has BusyBox built in (also a release asset) |
| a guest userland | BusyBox: built into `nano.busybox.wasm`, or add the ELF yourself |
| in a browser | a cross-origin-isolated page (COOP/COEP headers): [browser-support.md](browser-support.md) |

```bash
npm install https://github.com/userland-run/nano/releases/download/v0.4.0/userland-run-nano-0.4.0.tgz
```

## The smallest program

With `nano.busybox.wasm` (in the package, and attached to each
[release](https://github.com/userland-run/nano/releases)), the guest has a shell and the BusyBox
applets right away:

```js
import { readFileSync } from "node:fs";
import { NanoVM } from "@userland-run/nano";

const vm = await NanoVM.create({ ramMB: 256, wasm: readFileSync("nano.busybox.wasm") });
console.log((await vm.run("echo hello from busybox")).stdout); // "hello from busybox\n"

vm.addFile("/work/in.txt", "b\na\nc\n");
console.log((await vm.run("sort /work/in.txt")).stdout);       // "a\nb\nc\n"
```

In a browser, pass the URL instead: `NanoVM.create({ wasm: "/nano.busybox.wasm" })`. With the
bare `nano.wasm` from the package, add a BusyBox ELF first:
`vm.addFile("/bin/busybox", bytes, 0o755)`.

Every forked process is its own wasm instance, and processes run concurrently: `yes | head -1`
terminates, and background jobs run beside the shell ([concurrency.md](concurrency.md)).
`NanoVM.create({ fork: "serialized" })` runs one process at a time instead, with less memory.
Forked processes run in Workers, on several cores (`parallel: false` keeps them on the main
thread). A bundler must emit `runners/riscv/host/vm-worker.mjs`, which the package loads with
`new Worker(new URL("./vm-worker.mjs", import.meta.url), { type: "module" })`; if it can't be
loaded, processes run on the main thread and NanoVM warns once. A library that inlines nano into
its own bundles (esbuild/tsup) must build `vm-worker.mjs` as a separate entry and place it at
`./vm-worker.mjs` relative to every bundle that contains nano: the URL stays verbatim, and Vite
fails a consumer's build when it doesn't resolve (the SDK's `scripts/place-vm-worker.mjs` does this).

`run(command)` splits `command` on whitespace, with no shell quoting. For anything with
quotes, pipes or redirections, write a script and run it:

```js
vm.addFile("/work/job.sh", "cd /work && ls | wc -l\n", 0o755);
await vm.run("sh /work/job.sh");
```

## Files

The VFS is in memory. These methods are synchronous and safe while a program runs:

- `addFile(path, content, mode)` creates a file and any missing parent directories
- `readFileString(path)` returns null if the path isn't a file
- `listDir(path)` returns `{ name, type, size }` entries
- `makeDir(path)`, `removePath(path)`, `renamePath(from, to)`
- `loadTarGz(bytes)` extracts an archive into the VFS
- `registerLazyFile(path, { size, mode, resolve })` makes a file fetch its bytes on first
  access, for large files you may never need
- `await persist(path)` keeps a directory across reloads, in the browser's Origin Private
  File System ([persistence.md](persistence.md))

## Output and input

- Output: `run(cmd, { onStdout })` streams output; the result has the full `stdout` and the
  `exitCode`. A program killed by a signal reports `128 + signal`.
- Input: `setInteractiveStdin(true)` makes a read on an empty stdin wait for
  `writeStdin(bytes)`, until `closeStdin()` (EOF).
- Terminal: `termInit(cols, rows)`, `setTty(true)` and `termSnapshot()` drive the built-in
  terminal grid. The [`<nano-terminal>`](https://github.com/userland-run/terminal) web
  component is built on these.
- Steps: `maxSteps` bounds a run in guest instructions; `cancelRun()` stops one. A stopped
  run's servers stop with it: an injected connection in flight settles with what the server
  sent so far, and new ones are refused (`no server on port`).

## Other tiers

The VM is one of four runners on a shared kernel; see [architecture.md](architecture.md) for
what each is and [trust-model.md](trust-model.md) for what each one isolates. Every export
of every entry point is listed in [js-api.md](js-api.md).

```js
import { Kernel } from "@userland-run/nano/kernel";
import { runNode, registerNodertDelegate } from "@userland-run/nano/runners/node";
import { runWasm } from "@userland-run/nano/runners/wasm";
import { BoaRuntime } from "@userland-run/nano/boa";

const kernel = new Kernel();
registerNodertDelegate(kernel);
const vm = await NanoVM.create({ wasm, kernel }); // the VM and the other tiers share one VFS
await runNode(kernel, { argv: ["node", "-e", "console.log(1)"], source: "console.log(1)" });
```

- **Boa scripting** (sandboxed JavaScript) needs two things. Register Boa with the kernel
  (`registerBoaScripting(kernel)` from `@userland-run/nano/boa`, then
  `NanoVM.create({ kernel, … })`), and supply `boa.wasm` (`wasm/boa.wasm` in the package),
  either to `NanoVM.create({ boaWasm })` or per call as `{ wasm }`.
  `vm.script(source, { expose })` runs a script once, and `vm.scripting(opts)` gives a
  long-lived engine. The script reaches the VM only
  through `expose` (fs scopes, `run`, `node`), checked against kernel capabilities.
- **Mounts**: `new Kernel({ mounts: { "/scratch": { backend: "mem" } } })` adds an in-memory
  filesystem at `/scratch`, separate from the root. The guest sees it like every other tier
  does: it is listed in `/proc/mounts` and by `df`, it has its own `st_dev`, and, as on Linux,
  a rename or hard link across it fails with EXDEV (so `mv` copies). A snapshot holds the
  root mount only.
- **The catalog**: `vm.useCatalog(catalog)` and then `vm.installApp(ref)` install packaged
  apps (Node.js, TypeScript, …) into the VFS.

## Network

The guest's outbound HTTP(S) goes through the host's `fetch`. Use `setNetwork({ disabled:
true })` to turn it off, or `setNetwork({ corsProxyUrl })` to route through an opt-in proxy
(it strips credentials). A server in the guest is reachable from the page through
`vm.virtualServer` ([virtual-server.md](virtual-server.md)).

## Snapshots

`snapshot()` captures the VM (RAM, registers, VFS, sockets). `serializeSnapshot(snap)` turns
it into bytes you can store, and `deserializeSnapshot(bytes)` reads them back for
`restoreAndRun`. Snapshots record the ABI and build that wrote them, and are refused by an
incompatible `nano.wasm` (see [stability.md](stability.md)).

## Loading the core from a CDN

The package's wasm files (`wasm/nano.wasm`, `wasm/nano.busybox.wasm`, `wasm/boa.wasm`) are the
core every page needs; programs beyond BusyBox come from the catalog, fetched when a page asks for
them. A page doesn't have to host copies of the core: once a version is on npm, jsDelivr serves
it immutably, with `Access-Control-Allow-Origin: *` and `Cross-Origin-Resource-Policy:
cross-origin`, so a cross-origin-isolated page (COEP `require-corp`) can load it:

```js
import { NanoVM } from "@userland-run/nano";
import pkg from "@userland-run/nano/package.json" with { type: "json" };

// The wasm must come from the same release as the host (see Versions).
const core = `https://cdn.jsdelivr.net/npm/@userland-run/nano@${pkg.version}/wasm/`;
const vm = await NanoVM.create({ wasm: core + "nano.busybox.wasm" });
```

Pin the exact version, never a range or `latest`: the host refuses a wasm with another ABI.
Each release's `SHA256SUMS` lists the same files (`nano.min.wasm` is the package's
`wasm/nano.wasm`). The JavaScript, and `vm-worker.mjs` in particular, stays in your bundle:
browsers start Workers only from the page's own origin.

## Versions

Use the host and the wasm from the same release. The host checks `vm_abi_version()` at
startup and refuses a mismatched `nano.wasm`. If you drive `nano.wasm` without the host,
import the struct offsets from `@userland-run/nano/layout` (or the release asset
`vm-layout.mjs`); don't hard-code them.
