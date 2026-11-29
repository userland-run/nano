// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

// kernel/caps/profiles.mjs — capability profiles (spec §7.3).
// TRUSTED_DEV keeps current behavior for Shell-spawned vm/node processes;
// BOA_DEFAULT mirrors scripting mode's deny-by-default.
//
// `signal` (proc.kill): "descendants" lets a process signal itself and its
// own subtree (child.kill(), worker.terminate()), like a Unix job owner.
// "any" adds unrelated pids, for a process manager the embedder trusts. No
// profile grants "any"; only the root context holds it by default (see
// proc/table.mjs), so an embedder can hand it out explicitly.
//
// `net.llm` gates the in-page LLM bridge (the internal origin
// nanoinfer.internal, see kernel/net/fetch-bridge.mjs); like every facet it is
// deny-by-default, and normalizeCaps carries it through with the rest of `net`.

/**
 * Full access: read-write fs, every network facet, every spawn tier, all services, the inherited
 * env, and signals to its descendants. The default for shell-spawned vm and node processes.
 * @returns {import("../types.d.mts").Capabilities}
 */
function trustedDev() {
  return {
    fs: { mode: "readwrite" },
    net: { fetchHosts: "all", listen: true, loopbackConnect: true, llm: true },
    spawn: { node: true, vm: true, boa: true, wasm: true },
    services: ["*"],
    env: "inherit",
    stdio: "inherit",
    signal: "descendants",
  };
}

/**
 * Deny by default: no fs, network, spawning, services or env, piped stdio. The default for Boa
 * scripts.
 * @returns {import("../types.d.mts").Capabilities}
 */
function boaDefault() {
  return {
    fs: { mode: "none" },
    net: { fetchHosts: "none", listen: false, loopbackConnect: false, llm: false },
    spawn: { node: false, vm: false, boa: false, wasm: false },
    services: [],
    env: "none",
    stdio: "pipe",
    signal: "descendants",
  };
}

/**
 * No capabilities (the same as `boaDefault()`).
 * @returns {import("../types.d.mts").Capabilities}
 */
function none() {
  return boaDefault();
}

/**
 * Map scripting mode's ExposeConfig (sdk/src/types.ts) onto Capabilities so
 * the Boa bridge boundary can be described in caps terms (spec §7.3).
 * @param {{ fs?: "none"|"readonly"|"readwrite", run?: boolean, node?: boolean }} expose
 */
function fromExposeConfig(expose = {}) {
  const caps = boaDefault();
  if (expose.fs) caps.fs.mode = expose.fs;
  caps.spawn.vm = !!expose.run;
  caps.spawn.node = !!expose.node;
  return caps;
}

export { trustedDev, boaDefault, none, fromExposeConfig };
