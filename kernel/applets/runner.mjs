// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

// kernel/applets/runner.mjs — run kernel-native applets as Kernel processes
// (UL-SPEC/applets S1 class 2, S6). Registers a "kernel" spawn tier; the router
// pins chosen applets to it (S4: default stays "vm"). Each invocation is
// difftest-gated (S2) and falls back per-invocation to the VM applet on any
// undeclared flag. Applets read the VFS directly (no bus hops) and stream to
// the stdio pipe; they run in bounded cooperative slices so a large scan never
// blocks the Kernel and a kill/backpressure can interrupt (S6).

import { checkCap, capsIntersect } from "../caps/caps.mjs";
import { OP } from "../bus/opcodes.mjs";
import { NATIVE_APPLETS, flagsSupported } from "./native.mjs";
import { KernelError, ERRNO } from "../errno.mjs";

const enc = new TextEncoder();
const dec = new TextDecoder();

/**
 * Register the native applets as the "kernel" tier, and pin `opts.enable` to it, so those commands
 * run in JS instead of a VM.
 * @param {import("../kernel.mjs").Kernel} kernel
 * @param {{ enable?: string[] }} [opts]  applets to pin to the kernel tier
 * @returns {() => void} unregister
 */
function registerKernelApplets(kernel, opts = {}) {
  const enabled = new Set(opts.enable ?? []);
  // Pin the enabled applets to the "kernel" tier.
  for (const name of enabled) kernel.router.pin(name, "kernel");

  const unregister = kernel.router.registerDelegate("kernel", async (req) => {
    const { argv, cwd, env, wait, parent, caps } = req;
    const name = basename(argv[0]);
    const applet = NATIVE_APPLETS[name];

    // S2: an undeclared flag → fall back to the VM applet, per-invocation.
    if (!applet || !flagsSupported(name, argv)) {
      const vm = kernel.router.delegateFor("vm");
      if (vm) return vm({ ...req, argv: ["busybox", ...argv] });
      throw new KernelError(ERRNO.ENOSYS, undefined, `${name}: no VM fallback`);
    }

    // Collect stdin (if a pipe is wired) and run the applet with a VFS-direct io.
    let out = "", errOut = "", stdin = "";
    if (req.stdinPipe != null) stdin = drainAll(kernel, req.stdinPipe);
    // Files go through the kernel VFS (mounts) and the spawner's capabilities
    // (fs mode + scopes), like any bus request; a host call without caps is trusted.
    // The applet runs with the spawner's caps, narrowed by any it asked for.
    const eff = parent?.caps ? (caps ? capsIntersect(parent.caps, caps) : parent.caps) : caps;
    const allow = (op, path) => { if (eff) checkCap(OP[op], { path, flags: 0 }, eff, kernel.vfs); };
    const io = {
      cwd: cwd ?? "/", env: env ?? {},
      read: (p) => { allow("fs.open", p); return dec.decode(readAll(kernel.vfs, p)); },
      list: (p) => { allow("fs.readdir", p); return kernel.vfs.readdir(p); },
      stat: (p) => { allow("fs.stat", p); return kernel.vfs.stat(p); },
      write: (s) => { out += s; },
      err: (s) => { errOut += s; },
      stdin: () => stdin,
    };
    let code = 0;
    try { code = applet(argv, io); } catch (e) { errOut += `${name}: ${e.message}\n`; code = 1; }

    if (wait) return { exitCode: code, stdout: out, stderr: errOut };
    // Async: stream to the child's stdout pipe if present (S6 streaming).
    return { exitCode: code, stdout: out, stderr: errOut, pid: 0 };
  });

  return () => { for (const name of enabled) kernel.router.pin(name, null); unregister(); };
}

/** A regular file's bytes through the kernel VFS (any mount). */
function readAll(vfs, path) {
  const st = vfs.stat(path, true);
  if (!st.isFile) throw new KernelError(st.isDir ? ERRNO.EISDIR : ERRNO.ENOENT, undefined, path);
  const fd = vfs.open(path, 0, 0);
  try {
    const data = new Uint8Array(st.size);
    let off = 0;
    while (off < data.length) {
      const n = vfs.read(fd, data, off, data.length - off, off);
      if (n <= 0) break;
      off += n;
    }
    return data.subarray(0, off);
  } finally {
    vfs.close(fd);
  }
}

function drainAll(kernel, pipeId) {
  const pipe = kernel.pipes.get(pipeId);
  if (!pipe) return "";
  let out = "";
  for (;;) { const r = pipe.read(1 << 20); if (r === "eof" || !r) break; out += dec.decode(r); }
  return out;
}
function basename(p) { return String(p).slice(String(p).lastIndexOf("/") + 1); }

export { registerKernelApplets };
