// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

// kernel/caps/caps.mjs — the capability engine (spec §7.3).
// Enforcement point is the Syscall Bus dispatch (P4): checkCap() runs in the
// Kernel before any subsystem handler. Attenuation runs at registration: a
// child's capabilities are the requested caps intersected with its parent's
// (capsIntersect), and the table re-verifies the subset (capsIsSubset).

import { KernelError } from "../errno.mjs";
import { NS, opNamespace, OP, OP_NAMES } from "../bus/opcodes.mjs";
import { KernelVfs } from "../vfs/vfs.mjs";
import { parseRawRequest } from "../net/fetch-bridge.mjs";
import { boaDefault } from "./profiles.mjs";

const FS_MODE_RANK = { none: 0, readonly: 1, readwrite: 2 };
const FS_MODES = ["none", "readonly", "readwrite"];

/** Fill a partial Capabilities record with deny-by-default values. */
function normalizeCaps(partial) {
  const base = boaDefault();
  if (!partial) return base;
  return {
    fs: { ...base.fs, ...partial.fs },
    net: { ...base.net, ...partial.net },
    spawn: { ...base.spawn, ...partial.spawn },
    services: partial.services ?? base.services,
    env: partial.env ?? base.env,
    stdio: partial.stdio ?? base.stdio,
    signal: partial.signal ?? base.signal,
  };
}

/** Is `path` inside one of `scopes` (path prefixes)? Absent scopes = whole tree. */
function inScopes(scopes, path) {
  if (!scopes) return true;
  return scopes.some((s) => path === s || path.startsWith(s.endsWith("/") ? s : s + "/"));
}

function scopesCover(parentScopes, childScopes) {
  if (!parentScopes) return true; // parent covers the whole tree
  if (!childScopes) return false; // child asks for the whole tree, parent is scoped
  return childScopes.every((c) => inScopes(parentScopes, c));
}

function listenCovers(parent, child) {
  if (parent === true) return true;
  if (child === false) return true;
  if (parent === false) return false;
  if (child === true) return false; // child wants any port, parent has a whitelist
  return child.every((p) => parent.includes(p));
}

function fetchHostsCover(parent, child) {
  if (parent === "all") return true;
  if (child === "none") return true;
  if (parent === "none") return false;
  if (child === "all") return false;
  return child.every((h) => parent.includes(h));
}

function servicesCover(parent, child) {
  if (parent.includes("*")) return true;
  return child.every((s) => s !== "*" && parent.includes(s));
}

function envCovers(parent, child) {
  if (child === "none") return true;
  if (parent === "none") return false;
  return true; // inherit/explicit records under an inherit/record parent
}

/**
 * The first capability facet in which `child` exceeds `parent`, or null when child ⊆ parent.
 * @param {import("../types.d.mts").Capabilities} child
 * @param {import("../types.d.mts").Capabilities} parent
 * @returns {string | null} the violated facet, or null if child ⊆ parent
 */
function capsSubsetViolation(child, parent) {
  if (FS_MODE_RANK[child.fs.mode] > FS_MODE_RANK[parent.fs.mode]) return "fs.mode";
  if (child.fs.mode !== "none" && !scopesCover(parent.fs.scopes, child.fs.scopes)) return "fs.scopes";
  if (!fetchHostsCover(parent.net.fetchHosts, child.net.fetchHosts)) return "net.fetchHosts";
  if (!listenCovers(parent.net.listen, child.net.listen)) return "net.listen";
  if (child.net.loopbackConnect && !parent.net.loopbackConnect) return "net.loopbackConnect";
  if (child.net.llm && !parent.net.llm) return "net.llm";
  // Every tier the child names, not just the built-in four ("wasm-app", …).
  for (const tier of Object.keys(child.spawn)) {
    if (child.spawn[tier] && !parent.spawn[tier]) return `spawn.${tier}`;
  }
  if (!servicesCover(parent.services, child.services)) return "services";
  if (!envCovers(parent.env, child.env)) return "env";
  if (child.signal === "any" && parent.signal !== "any") return "signal";
  return null;
}

/** Whether `child` grants nothing `parent` doesn't. */
const capsIsSubset = (child, parent) => capsSubsetViolation(child, parent) === null;

function intersectScopes(a, b) {
  if (!a) return b ? [...b] : undefined; // undefined = whole tree
  if (!b) return [...a];
  // ∪ subtree(a_i) ∩ ∪ subtree(b_j): for each pair, the deeper root (if nested).
  return [...new Set([...a.filter((s) => inScopes(b, s)), ...b.filter((s) => inScopes(a, s))])];
}

function intersectHosts(a, b) {
  if (a === "none" || b === "none") return "none";
  if (a === "all") return b === "all" ? "all" : [...b];
  if (b === "all") return [...a];
  return a.filter((h) => b.includes(h));
}

function intersectListen(a, b) {
  if (a === false || b === false) return false;
  if (a === true) return b === true ? true : [...b];
  if (b === true) return [...a];
  return a.filter((p) => b.includes(p));
}

function intersectServices(a, b) {
  if (b.includes("*")) return [...a];
  if (a.includes("*")) return [...b];
  return a.filter((s) => b.includes(s));
}

/**
 * The capabilities a child actually gets: what it requested (or its kind's
 * default) attenuated facet-by-facet to what its parent holds (spec §7.3).
 * The result always satisfies capsIsSubset(result, parent).
 * @param {Partial<import("../types.d.mts").Capabilities>} requested
 * @param {import("../types.d.mts").Capabilities} parent
 * @returns {import("../types.d.mts").Capabilities}
 */
function capsIntersect(requested, parent) {
  const req = normalizeCaps(requested);
  const par = normalizeCaps(parent);
  const fs = { ...req.fs, mode: FS_MODES[Math.min(FS_MODE_RANK[req.fs.mode] ?? 0, FS_MODE_RANK[par.fs.mode] ?? 0)] };
  const scopes = intersectScopes(req.fs.scopes, par.fs.scopes);
  if (scopes) fs.scopes = scopes;
  else delete fs.scopes;
  const spawn = {};
  for (const tier of new Set([...Object.keys(req.spawn), ...Object.keys(par.spawn)])) {
    spawn[tier] = !!(req.spawn[tier] && par.spawn[tier]);
  }
  return {
    fs,
    net: {
      fetchHosts: intersectHosts(req.net.fetchHosts, par.net.fetchHosts),
      listen: intersectListen(req.net.listen, par.net.listen),
      loopbackConnect: !!(req.net.loopbackConnect && par.net.loopbackConnect),
      llm: !!(req.net.llm && par.net.llm),
    },
    spawn,
    services: intersectServices(req.services, par.services),
    env: par.env === "none" ? "none" : req.env,
    stdio: req.stdio,
    signal: req.signal === "any" && par.signal === "any" ? "any" : "descendants",
  };
}

// fs opcodes that mutate (need readwrite; the rest need readonly).
const FS_WRITE_OPS = new Set(
  ["fs.write", "fs.mkdir", "fs.unlink", "fs.rename", "fs.symlink", "fs.link",
   "fs.truncate", "fs.chmod", "fs.utimes", "fs.copyfile"].map((n) => OP[n])
);

// fs.open is a write when its flags say so (Linux open(2) values, as the VFS
// speaks them): any access mode but O_RDONLY, or O_CREAT / O_TRUNC / O_APPEND.
const O_ACCMODE = 3, O_CREAT = 0x40, O_TRUNC = 0x200, O_APPEND = 0x400;
const openWrites = (flags) => ((flags | 0) & O_ACCMODE) !== 0 || ((flags | 0) & (O_CREAT | O_TRUNC | O_APPEND)) !== 0;

// fs opcodes addressed by fd, not path (scoped at open time).
const FS_FD_OPS = new Set(["fs.read", "fs.write", "fs.close", "fs.fstat", "fs.unwatch"].map((n) => OP[n]));
// fs opcodes taking a second path (path2).
const FS_TWO_PATH_OPS = new Set(["fs.rename", "fs.link", "fs.copyfile"].map((n) => OP[n]));
// fs opcodes that act on the final entry itself, so a symlink there is not
// followed for the scope check (lstat/readlink/unlink/rename a link in scope).
const FS_NOFOLLOW_OPS = new Set(
  ["fs.lstat", "fs.readlink", "fs.unlink", "fs.rename", "fs.link", "fs.symlink", "fs.mkdir"].map((n) => OP[n])
);

// Path resolver used when checkCap gets no VFS (unit callers): lexical only.
const LEXICAL = {
  canonicalize: (p) => KernelVfs.normalize(p),
  canonicalizeLinkTarget: (link, target) => {
    const t = String(target);
    const dir = KernelVfs.normalize(link).replace(/\/[^/]*$/, "") || "/";
    return KernelVfs.normalize(t.startsWith("/") ? t : dir + "/" + t);
  },
};

/**
 * fs.scopes check on the paths an op ACTUALLY touches: each path is
 * normalized ("." / "..") and its symlinks resolved first, so "/proj/../etc"
 * or a link inside /proj pointing at /etc is outside /proj. A symlink's
 * target is checked too (relative to the link's directory): an in-scope link
 * to an out-of-scope target is the WASI preopen escape. Scope roots match as
 * written and as resolved, so a symlinked scope root still covers its target.
 */
function checkFsScopes(opcode, args, scopes, vfs) {
  const roots = new Set();
  for (const s of scopes) {
    roots.add(KernelVfs.normalize(s));
    const real = vfs.canonicalize(s, true);
    if (real !== null) roots.add(real);
  }
  const allowed = [...roots];
  // null = the resolver could not pin the path down: fail closed.
  const inside = (p) => p !== null && inScopes(allowed, p);
  // fs.utimes with `nofollow` (lutimes) touches a final symlink itself.
  const follow = !FS_NOFOLLOW_OPS.has(opcode) && !(opcode === OP["fs.utimes"] && args?.nofollow);
  // A missing path is checked too: the handler would act on "/undefined".
  const paths = FS_TWO_PATH_OPS.has(opcode) ? [args?.path, args?.path2] : [args?.path];
  for (const p of paths) {
    if (!inside(vfs.canonicalize(String(p), follow))) {
      throw KernelError.capDenied("fs.scopes", `${p} outside fs scopes`);
    }
  }
  if (opcode === OP["fs.symlink"]) {
    if (!inside(vfs.canonicalizeLinkTarget(String(args?.path), String(args?.target)))) {
      throw KernelError.capDenied("fs.scopes", `symlink target ${args?.target} outside fs scopes`);
    }
  }
}

/** net.fetchHosts check for an outbound URL (structured or raw request form). */
function checkFetchHost(url, hosts) {
  if (hosts === "all") return;
  let host = "";
  try {
    host = new URL(url).hostname;
  } catch {
    throw KernelError.capDenied("net.fetchHosts", `bad url ${url}`);
  }
  if (hosts === "none" || !hosts.includes(host)) {
    throw KernelError.capDenied("net.fetchHosts", host);
  }
}

/**
 * Check one bus request against a process's capabilities (spec P4).
 * @param {number} opcode
 * @param {any} args decoded request args (path/url/port/tier/service fields)
 * @param {import("../types.d.mts").Capabilities} caps
 * @param {{ canonicalize(path: string, followLast?: boolean): string,
 *           canonicalizeLinkTarget(linkPath: string, target: string): string }} [vfs]
 *   the KernelVfs, so fs scope checks see symlink-resolved paths. Without it
 *   paths are only normalized lexically.
 * @throws {KernelError} EACCES/ERR_CAP_DENIED with the capability facet
 */
function checkCap(opcode, args, caps, vfs) {
  // Fail closed: an opcode the bus doesn't define (e.g. OP["fs.typo"] →
  // undefined) must not fall through to the always-allowed namespaces.
  if (!Number.isInteger(opcode) || OP_NAMES[opcode] === undefined) {
    throw KernelError.capDenied("op", `unknown opcode ${opcode}`);
  }
  const ns = opNamespace(opcode);
  switch (ns) {
    case NS.fs: {
      const writes = FS_WRITE_OPS.has(opcode) || (opcode === OP["fs.open"] && openWrites(args?.flags));
      const need = writes ? "readwrite" : "readonly";
      // An unknown mode string ranks as "none" (deny), not as undefined (allow).
      if ((FS_MODE_RANK[caps.fs.mode] ?? 0) < FS_MODE_RANK[need]) {
        throw KernelError.capDenied("fs.mode", `fs requires ${need}`);
      }
      if (caps.fs.scopes && !FS_FD_OPS.has(opcode)) checkFsScopes(opcode, args, caps.fs.scopes, vfs ?? LEXICAL);
      return;
    }
    case NS.net: {
      if (opcode === OP["net.listen"]) {
        const l = caps.net.listen;
        const ok = l === true || (Array.isArray(l) && l.includes(args?.port));
        if (!ok) throw KernelError.capDenied("net.listen", `port ${args?.port}`);
        return;
      }
      if (opcode === OP["net.connect_loopback"]) {
        if (!caps.net.loopbackConnect) throw KernelError.capDenied("net.loopbackConnect");
        return;
      }
      if (opcode === OP["net.fetch_open"]) {
        checkFetchHost(args?.url, caps.net.fetchHosts);
        return;
      }
      if (opcode === OP["net.fetch_open_raw"]) {
        // Same gate as fetch_open, on the URL the bridge will parse out of the
        // raw "METHOD url\n…" request.
        if (caps.net.fetchHosts !== "all") {
          checkFetchHost(parseRawRequest(new Uint8Array(args?.data ?? 0)).url, caps.net.fetchHosts);
        }
        return;
      }
      return; // reads on established sockets/streams were checked at open
    }
    case NS.proc: {
      if (opcode === OP["proc.spawn"]) {
        const cap = spawnCapFor(args?.tier ?? "vm");
        if (!caps.spawn[cap]) throw KernelError.capDenied(`spawn.${cap}`);
      }
      return;
    }
    case NS.svc: {
      if (opcode === OP["svc.invoke"] || opcode === OP["svc.open_session"]) {
        if (!servicesCover(caps.services, [args?.service])) {
          throw KernelError.capDenied("services", args?.service);
        }
      }
      return;
    }
    default:
      return; // env.* / sys.* are always allowed
  }
}

/**
 * The spawn capability a tier needs. The tiers without a capability of
 * their own reuse their engine's: kernel-native applets stand in for BusyBox
 * applets (and fall back to the VM), so they need spawn.vm; a wasm-app is a
 * wasm32-wasip1 program, so it needs spawn.wasm.
 */
function spawnCapFor(tier) {
  return tier === "kernel" ? "vm" : tier === "wasm-app" ? "wasm" : tier;
}

export { normalizeCaps, capsIsSubset, capsSubsetViolation, capsIntersect, checkCap, inScopes, spawnCapFor };
