# Trust model

NanoVM runs programs on four engines with very different isolation, and choosing the tier
for a program is a security decision. This page states what each tier enforces and what it
doesn't. It describes the code as it is; where a guarantee is missing, the page says so.

## Shared ground

- Everything runs inside the embedding page's origin, or the embedding Node process. The
  host page trusts NanoVM's own JS, as with any library it loads.
- The **kernel** (`kernel/`) owns processes, the VFS, pipes, ports and services.
  - Bus clients (nodert, the wasm tier, Boa's bridge) reach it through the syscall bus, and
    every request is checked against the calling process's **capabilities**
    (`kernel/caps/`).
  - Capabilities cover:
    - fs: mode plus path scopes, resolved through `..` and symlinks before the check
    - net: fetch host allowlist, loopback listen and connect, the LLM bridge
    - spawn, per tier
    - kernel services
    - env
    - signal reach
  - A child's capabilities are always a subset of its parent's.
- **Outbound network** goes through the kernel fetch bridge.
  - A bus client's request is checked against its `net.fetchHosts`, again on every redirect
    hop.
  - The CORS proxy is opt-in and strips credentials.
  - `NanoVM.setNetwork({ disabled: true })` turns the VM's network off.

## Per tier

### `riscv`: the RV64 emulator (BusyBox, Linux ELFs)

**Isolated from the host, not capability-scoped inside the kernel.**

- The guest is confined to its RAM inside the wasm instance.
  - Every guest load, store and fetch is bounds-mapped: page 0 and anything past RAM trap
    and become SIGSEGV.
  - Syscall-side copies go through a range-checked path (EFAULT). A guest can't reach the
    `Vm` struct, Rust statics or the host's JS.
- Its only way out is the syscall interface, which the host serves:
  - files, in the kernel's root VFS
  - the network sentinel `/dev/__net__`, into the fetch bridge
  - the virtual server, for loopback HTTP
  - signals to other kernel processes
- **Kernel capabilities are not applied to VM syscalls.**
  - The VM is registered as the trusted `vm-init` process. Its file syscalls act directly
    on the kernel's root MemFS, so a guest can read and change everything in it.
  - It reaches the network the embedder allows, which is any host unless the embedder
    restricts or disables it.
  - Put data a guest must not see in another kernel, not in the same VFS.
- It's CPU-bounded per `run()` call by an instruction budget (`maxSteps`). Memory is
  bounded by `ramMB`.
- `NanoVM.scripting()` (Boa) and commands the kernel routes to other tiers run with the
  capabilities they are given, bounded by the VM process's.

### `node`: nodert, Node.js on the host JS engine

**Not a sandbox. Run only code you would run in the page or the Node process itself.**

- Guest JS runs in a Worker on the host engine. Node builtins (`fs`, `net`, `child_process`,
  …) are implemented over the bus, so those calls are capability-checked.
- The guest still shares the engine and the Worker's own globals:
  - In a browser, that means `XMLHttpRequest`, `WebSocket` and `indexedDB`, with the
    origin's credentials. `fetch` is replaced with the kernel bridge, but the other globals
    are not removed.
  - Under Node, it means `import("node:fs")` and the rest of the host's modules.
- What it is for: speed. It runs the real TypeScript compiler, bundlers and servers far
  faster than emulation. SIGKILL terminates the Worker.

### `wasm`: wasm32-wasip1 programs

**Capability-scoped.**

- A module gets only the imports the WASI shim provides (`wasi_snapshot_preview1`,
  `wasi_unstable`); the wasm sandbox makes those its entire reach.
- File access goes through preopens derived from the process's fs scopes, and every
  operation through the bus with capability checks. Per-fd WASI rights are enforced on
  top.
- There are no sockets (`sock_*` returns ENOTSOCK).
- Memory is the module's own linear memory. `runWasm` takes a `timeoutMs` (exit 124); a
  wasm-app run defaults to 15 minutes. SIGKILL terminates the worker.
- Gap: when a host directory is mounted as the guest's "/" with no fs scopes, a symlink can
  be redirected outside the preopen after it was created. Real deployments use the "/"
  preopen or fs scopes, where the kernel's scope check covers this.

### `boa`: sandboxed JavaScript

**Sandboxed: the tier for untrusted scripts.**

- Scripts run in the Boa interpreter inside its own wasm instance, with no host globals.
  The only way out is the `expose` bridge, which checks the script's kernel capabilities
  on every call (`fs: "readonly"` included).
- Default limits:
  - 10,000,000 loop iterations per call frame
  - a call depth of 400
  - a 256 MiB heap cap per instance
  - Exceeding a limit is a ScriptError the script can't catch.
  - A trap (heap, stack) disposes the runtime; it never escapes into the host.
- `timeoutMs` (a watchdog per eval) **defaults to 0 (off)**. Set it for untrusted code.

## Choosing a tier

| You need to run | Use |
|---|---|
| untrusted JavaScript (plugins, user scripts) | `boa` |
| untrusted native code compiled to WASI | `wasm` |
| real Linux programs (shell, coreutils, ELF tools) in a VFS you're willing to expose | `riscv` |
| your own trusted Node.js tooling, fast | `node` |

Report a weakness in any of these guarantees as described in [SECURITY.md](../SECURITY.md).
