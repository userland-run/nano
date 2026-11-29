#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

/**
 * Regression tests for kernel capability bypasses (v1.0 WS-1.13). Each test
 * drives the real dispatch chokepoint (SyscallBusHub.dispatch → checkCap →
 * handler) or the exported helper the bypass lived in:
 *   1. ".." and symlink escapes of fs scopes
 *   2. fs.symlink targets (the WASI preopen escape)
 *   3. global fd table / pipe ownership
 *   4. net.fetch_open_raw skipping net.fetchHosts
 *   5. proc.kill without an ownership check
 *   6. fs.open with write intent classified as a read
 *   7. registerProcess caps inheritance (child ≤ parent)
 *   8. materializePackages writing outside node_modules
 *
 * Usage: node kernel/test/test_caps_bypass.mjs
 */
import { Kernel, KernelError, ERRNO, OP, materializePackages } from "../index.mjs";
import { capsIsSubset, capsSubsetViolation, checkCap, normalizeCaps } from "../caps/caps.mjs";
import { trustedDev } from "../caps/profiles.mjs";

let passed = 0;
let failed = 0;
let current = "";

function assert(condition, msg) {
  if (!condition) {
    console.error(`  FAIL: ${current} - ${msg}`);
    failed++;
    return false;
  }
  return true;
}
function assertEqual(a, b, msg) {
  if (a !== b) {
    console.error(`  FAIL: ${current} - ${msg}: expected ${b}, got ${a}`);
    failed++;
    return false;
  }
  return true;
}
/**
 * Run fn (sync or async) and resolve to what it threw, or null on success. A
 * call still pending after 500ms counts as "not rejected" (a pipe read that
 * was wrongly allowed would otherwise park forever on an empty pipe).
 */
async function outcome(fn) {
  let timer;
  try {
    const pending = Promise.resolve().then(fn);
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve("pending"), 500); });
    const r = await Promise.race([pending, timeout]);
    return r === "pending" ? new Error("call neither returned nor threw (parked)") : null;
  } catch (e) {
    return e;
  } finally {
    clearTimeout(timer);
  }
}
async function assertDenied(fn, capability, msg) {
  const e = await outcome(fn);
  if (!e) return assert(false, `${msg}: expected ERR_CAP_DENIED, call succeeded`);
  if (!(e instanceof KernelError) || e.name !== "ERR_CAP_DENIED") {
    return assert(false, `${msg}: expected ERR_CAP_DENIED, got ${e.name}: ${e.message}`);
  }
  return capability ? assertEqual(e.capability, capability, `${msg}: capability facet`) : true;
}
async function assertErrno(fn, errno, msg) {
  const e = await outcome(fn);
  if (!e) return assert(false, `${msg}: expected errno ${errno}, call succeeded`);
  return assertEqual(e.errno, errno, `${msg}: errno (${e.name}: ${e.message})`);
}
async function assertOk(fn, msg) {
  const e = await outcome(fn);
  return assert(!e, `${msg}: threw ${e?.name}: ${e?.message}`);
}
async function assertRejects(fn, msg) {
  const e = await outcome(fn);
  return assert(e instanceof Error, `${msg}: expected a rejection, call succeeded`);
}
async function test(name, fn) {
  current = name;
  const before = failed;
  try {
    await fn();
    if (failed === before) {
      passed++;
      console.log(`  PASS: ${name}`);
    }
  } catch (e) {
    failed++;
    console.error(`  FAIL: ${name} - threw ${e.stack ?? e.message}`);
  }
}

const O_RDONLY = 0, O_WRONLY = 1, O_RDWR = 2, O_CREAT = 0x40, O_TRUNC = 0x200, O_APPEND = 0x400;
const text = (s) => new TextEncoder().encode(s);
const decode = (buf) => new TextDecoder().decode(new Uint8Array(buf));

/** A Kernel with /proj (the scope), /secret (outside it) and escape symlinks. */
function fixture() {
  const k = new Kernel();
  const mem = k.vfs.rootMem;
  mem.createFile("/proj/a.txt", "proj data");
  mem.createFile("/proj/real/b.txt", "inner");
  mem.createFile("/secret/key", "TOP SECRET");
  mem.createSymlink("/proj/abs", "/secret"); // absolute dir escape
  mem.createSymlink("/proj/rel", "../secret"); // relative dir escape
  mem.createSymlink("/proj/keylink", "/secret/key"); // file escape
  mem.createSymlink("/proj/dangle", "/secret/new"); // dangling → would create outside
  mem.createSymlink("/proj/inner", "real"); // in-scope link
  mem.createSymlink("/alias", "/proj"); // a symlinked scope root
  return k;
}
const scoped = (k, mode, scopes = ["/proj"]) =>
  k.registerProcess({ kind: "wasm", argv: ["t"], caps: normalizeCaps({ fs: { mode, scopes } }) });
const call = (k, p, op, args) => k.hub.dispatch(p, OP[op], args);
const exists = (k, path) => !!k.vfs.rootMem.resolve(path, false);

// ============================================================
// 1. ".." and symlink escapes
// ============================================================

await test("scope check normalizes '..' before matching", async () => {
  const ro = normalizeCaps({ fs: { mode: "readonly", scopes: ["/proj"] } });
  await assertDenied(() => checkCap(OP["fs.open"], { path: "/proj/../secret/key" }, ro), "fs.scopes", "/proj/../secret");
  await assertDenied(() => checkCap(OP["fs.stat"], { path: "/proj/x/../../secret" }, ro), "fs.scopes", "nested ..");
  await assertOk(() => checkCap(OP["fs.stat"], { path: "/proj/x/../a.txt" }, ro), "'..' that stays inside");
  const k = fixture();
  const p = scoped(k, "readonly");
  await assertDenied(() => call(k, p, "fs.open", { path: "/proj/../secret/key", flags: O_RDONLY }), "fs.scopes", "hub open via ..");
});

await test("scope check resolves symlinks (no escape through a link in scope)", async () => {
  const k = fixture();
  const p = scoped(k, "readonly");
  await assertDenied(() => call(k, p, "fs.open", { path: "/proj/abs/key", flags: O_RDONLY }), "fs.scopes", "absolute dir link");
  await assertDenied(() => call(k, p, "fs.open", { path: "/proj/rel/key", flags: O_RDONLY }), "fs.scopes", "relative dir link");
  await assertDenied(() => call(k, p, "fs.open", { path: "/proj/keylink", flags: O_RDONLY }), "fs.scopes", "file link");
  await assertDenied(() => call(k, p, "fs.stat", { path: "/proj/keylink" }), "fs.scopes", "stat follows the link");
  await assertDenied(() => call(k, p, "fs.readdir", { path: "/proj/abs" }), "fs.scopes", "readdir through a link");
  await assertDenied(() => call(k, p, "fs.realpath", { path: "/proj/rel" }), "fs.scopes", "realpath through a link");
  // Ops on the link entry itself stay allowed: the link lives in the scope.
  await assertOk(() => call(k, p, "fs.lstat", { path: "/proj/keylink" }), "lstat the link itself");
  await assertOk(() => call(k, p, "fs.readlink", { path: "/proj/abs" }), "readlink the link itself");
  // In-scope links and a symlinked scope root keep working.
  await assertOk(() => call(k, p, "fs.stat", { path: "/proj/inner/b.txt" }), "in-scope link");
  const viaAlias = scoped(k, "readonly", ["/alias"]);
  await assertOk(() => call(k, viaAlias, "fs.stat", { path: "/alias/a.txt" }), "symlinked scope root");
  await assertDenied(() => call(k, viaAlias, "fs.stat", { path: "/alias/abs/key" }), "fs.scopes", "escape via symlinked root");
});

await test("mutations can't reach outside the scope through links", async () => {
  const k = fixture();
  const p = scoped(k, "readwrite");
  await assertDenied(
    () => call(k, p, "fs.open", { path: "/proj/dangle", flags: O_CREAT | O_WRONLY }),
    "fs.scopes",
    "O_CREAT through a dangling link"
  );
  assert(!exists(k, "/secret/new"), "nothing created outside the scope");
  await assertDenied(() => call(k, p, "fs.mkdir", { path: "/proj/rel/newdir" }), "fs.scopes", "mkdir via link");
  await assertDenied(() => call(k, p, "fs.unlink", { path: "/proj/abs/key" }), "fs.scopes", "unlink via link");
  await assertDenied(
    () => call(k, p, "fs.rename", { path: "/proj/a.txt", path2: "/proj/abs/stolen" }),
    "fs.scopes",
    "rename into an escaped dir"
  );
  await assertDenied(() => call(k, p, "fs.truncate", { path: "/proj/keylink", length: 0 }), "fs.scopes", "truncate via link");
  await assertDenied(() => call(k, p, "fs.utimes", { path: "/proj/keylink", mtime: 1 }), "fs.scopes", "utimes via link");
  assertEqual(k.vfs.stat("/secret/key").size, 10, "secret intact");
  // lutimes (nofollow) touches the link entry itself, which lives in the scope.
  await assertOk(() => call(k, p, "fs.utimes", { path: "/proj/keylink", atime: null, mtime: 7, nofollow: true }), "lutimes a link in scope");
  assertEqual(k.vfs.stat("/proj/keylink", false).mtime, 7, "the link's mtime changed");
  assert(k.vfs.stat("/secret/key").mtime !== 7, "its target's did not");
  // The link entries themselves can still be managed in place.
  await assertOk(() => call(k, p, "fs.rename", { path: "/proj/dangle", path2: "/proj/dangle2" }), "rename a link in scope");
  await assertOk(() => call(k, p, "fs.unlink", { path: "/proj/keylink" }), "unlink a link in scope");
  assert(exists(k, "/secret/key"), "unlinking the link left its target alone");
});

await test("a hardlinked relative symlink can't be re-aimed out of the scope", async () => {
  // MemFS resolves a relative target against the link node's own parent, not
  // the directory it was reached through. Hardlink an in-scope link elsewhere,
  // then move its home dir so the same target climbs out of the scope.
  const k = fixture();
  const p = scoped(k, "readwrite");
  for (const d of ["/proj/a", "/proj/a/b", "/proj/c", "/proj/c/d"]) call(k, p, "fs.mkdir", { path: d });
  // Every step below is one the scoped process is allowed to take.
  await assertOk(() => call(k, p, "fs.symlink", { target: "../../secret/key", path: "/proj/a/b/t" }), "in-scope relative link (→ /proj/secret/key)");
  await assertOk(() => call(k, p, "fs.link", { path: "/proj/a/b/t", path2: "/proj/c/d/t2" }), "hardlink the link");
  await assertOk(() => call(k, p, "fs.rename", { path: "/proj/a/b", path2: "/proj/b" }), "move the link's home dir up");
  // MemFS now resolves t2 against /proj/b: /proj/b/../../secret/key = /secret/key.
  await assertDenied(() => call(k, p, "fs.open", { path: "/proj/c/d/t2", flags: O_RDONLY }), "fs.scopes", "open via the re-aimed alias");
  await assertDenied(() => call(k, p, "fs.open", { path: "/proj/b/t", flags: O_RDONLY }), "fs.scopes", "open via the moved link");
});

// ============================================================
// 2. Symlink creation targets (WASI preopen escape)
// ============================================================

await test("fs.symlink target is scope-checked", async () => {
  const k = fixture();
  const p = scoped(k, "readwrite");
  await assertDenied(() => call(k, p, "fs.symlink", { target: "/secret", path: "/proj/s1" }), "fs.scopes", "absolute target");
  await assertDenied(() => call(k, p, "fs.symlink", { target: "../secret/key", path: "/proj/s2" }), "fs.scopes", "relative target climbs out");
  await assertDenied(() => call(k, p, "fs.symlink", { target: "abs/key", path: "/proj/s3" }), "fs.scopes", "target through an escape link");
  await assertDenied(() => call(k, p, "fs.symlink", { target: "../../secret", path: "/proj/real/s4" }), "fs.scopes", "relative to the link dir");
  for (const s of ["/proj/s1", "/proj/s2", "/proj/s3", "/proj/real/s4"]) assert(!exists(k, s), `${s} not created`);
  // The WASI shim's flow (create the link, then open through it) fails closed
  // even if a link was planted by someone else.
  await assertDenied(() => call(k, p, "fs.open", { path: "/proj/rel/key", flags: O_RDONLY }), "fs.scopes", "open via planted link");
  // In-scope targets keep working (relative ones resolve against the link's dir).
  await assertOk(() => call(k, p, "fs.symlink", { target: "real/b.txt", path: "/proj/ok1" }), "relative in-scope target");
  await assertOk(() => call(k, p, "fs.symlink", { target: "/proj/a.txt", path: "/proj/real/ok2" }), "absolute in-scope target");
  await assertOk(() => call(k, p, "fs.symlink", { target: "../a.txt", path: "/proj/real/ok3" }), "../ that stays inside");
  // Lexical fallback (no VFS handed to checkCap) still checks the target.
  const rw = normalizeCaps({ fs: { mode: "readwrite", scopes: ["/proj"] } });
  await assertDenied(() => checkCap(OP["fs.symlink"], { target: "/etc", path: "/proj/x" }, rw), "fs.scopes", "checkCap target");
});

// ============================================================
// 3. fd tables and pipes are per-process
// ============================================================

await test("fds are per-process (no cross-pid read/write/close)", async () => {
  const k = new Kernel();
  const a = k.registerProcess({ kind: "node", argv: ["a"] });
  const b = k.registerProcess({ kind: "node", argv: ["b"] });
  const { fd } = call(k, a, "fs.open", { path: "/a.txt", flags: O_CREAT | O_RDWR });
  call(k, a, "fs.write", { fd, data: text("mine").buffer, pos: 0 });
  await assertErrno(() => call(k, b, "fs.read", { fd, len: 16, pos: 0 }), ERRNO.EBADF, "B reads A's fd");
  await assertErrno(() => call(k, b, "fs.write", { fd, data: text("evil").buffer, pos: 0 }), ERRNO.EBADF, "B writes A's fd");
  await assertErrno(() => call(k, b, "fs.close", { fd }), ERRNO.EBADF, "B closes A's fd");
  const r = call(k, a, "fs.read", { fd, len: 16, pos: 0 });
  assertEqual(decode(r.data), "mine", "A's fd untouched");
  call(k, a, "fs.close", { fd });
  // A process's fds are released with it (exit / channel teardown).
  const { fd: fd2 } = call(k, a, "fs.open", { path: "/a.txt", flags: O_RDONLY });
  const openBefore = k.vfs.rootMem.openFiles.size;
  k.releaseChannel(a.pid);
  assertEqual(k.vfs.rootMem.openFiles.size, openBefore - 1, "backend description closed on release");
  await assertErrno(() => call(k, a, "fs.read", { fd: fd2, len: 1, pos: 0 }), ERRNO.EBADF, "released fd");
});

await test("pipes are owned: only holders may read/write/close", async () => {
  const k = new Kernel();
  const a = k.registerProcess({ kind: "node", argv: ["a"] });
  const b = k.registerProcess({ kind: "node", argv: ["b"] });
  const { pipeId } = call(k, a, "proc.pipe", {});
  call(k, a, "proc.pipe_write", { pipeId, data: text("hi").buffer });
  await assertErrno(() => call(k, b, "proc.pipe_read", { pipeId, len: 16 }), ERRNO.EBADF, "B reads A's pipe");
  await assertErrno(() => call(k, b, "proc.pipe_write", { pipeId, data: text("x").buffer }), ERRNO.EBADF, "B writes A's pipe");
  await assertErrno(() => call(k, b, "proc.pipe_close", { pipeId }), ERRNO.EBADF, "B closes A's pipe");
  const r = await outcome(async () => {
    const got = await call(k, a, "proc.pipe_read", { pipeId, len: 16 });
    assertEqual(decode(got.data), "hi", "A reads its own pipe");
  });
  assert(!r, `A's read: ${r?.message}`);
});

await test("spawn hands stdio pipes to parent + child only", async () => {
  const k = new Kernel();
  const a = k.registerProcess({ kind: "node", argv: ["a"] });
  const b = k.registerProcess({ kind: "node", argv: ["b"] });
  k.router.registerDelegate("vm", (req) => {
    const stdin = k.pipes.create(), stdout = k.pipes.create(), stderr = k.pipes.create();
    const child = k.registerProcess({ kind: "vm", argv: req.argv, ppid: req.parent.pid, stdio: [stdin.id, stdout.id, stderr.id] });
    stdout.write(text("child out"));
    return { pid: child.pid, stdin: stdin.id, stdout: stdout.id, stderr: stderr.id };
  });
  const res = await call(k, a, "proc.spawn", { argv: ["busybox", "true"] });
  await assertErrno(() => call(k, b, "proc.pipe_read", { pipeId: res.stdout, len: 64 }), ERRNO.EBADF, "sibling reads child stdout");
  await assertErrno(() => call(k, b, "proc.pipe_write", { pipeId: res.stdin, data: text("x").buffer }), ERRNO.EBADF, "sibling feeds child stdin");
  const r = await outcome(async () => {
    const out = await call(k, a, "proc.pipe_read", { pipeId: res.stdout, len: 64 });
    assertEqual(decode(out.data), "child out", "parent drains its child's stdout");
  });
  assert(!r, `parent read: ${r?.message}`);
  const child = k.proc.get(res.pid);
  await assertOk(() => call(k, child, "proc.pipe_write", { pipeId: res.stdout, data: text("more").buffer }), "child writes its stdio pipe");
});

await test("loopback connection pipes belong to the two endpoints", async () => {
  const k = new Kernel();
  const server = k.registerProcess({ kind: "node", argv: ["server"] });
  const client = k.registerProcess({ kind: "node", argv: ["client"] });
  const other = k.registerProcess({ kind: "node", argv: ["other"] });
  const events = [];
  k.hub.setEventSink(server.pid, (ev) => events.push(ev));
  call(k, server, "net.listen", { port: 7000 });
  const conn = call(k, client, "net.connect_loopback", { port: 7000 });
  assertEqual(events.length, 1, "server got the connection event");
  await assertErrno(() => call(k, other, "proc.pipe_write", { pipeId: conn.writePipe, data: text("x").buffer }), ERRNO.EBADF, "bystander injects");
  await assertErrno(() => call(k, other, "proc.pipe_read", { pipeId: events[0]?.writePipe, len: 8 }), ERRNO.EBADF, "bystander sniffs");
  await assertOk(() => call(k, client, "proc.pipe_write", { pipeId: conn.writePipe, data: text("req").buffer }), "client writes");
  const r = await outcome(async () => {
    const got = await call(k, server, "proc.pipe_read", { pipeId: events[0].readPipe, len: 8 });
    assertEqual(decode(got.data), "req", "server reads the request");
  });
  assert(!r, `server read: ${r?.message}`);
});

// ============================================================
// 4. net.fetch_open_raw
// ============================================================

await test("net.fetch_open_raw is gated by net.fetchHosts", async () => {
  const raw = (s) => text(s).buffer;
  const caps = normalizeCaps({ net: { fetchHosts: ["ok.example"] } });
  const op = OP["net.fetch_open_raw"];
  await assertDenied(() => checkCap(op, { data: raw("GET https://evil.example/x\n\n") }, caps), "net.fetchHosts", "blocked host");
  await assertDenied(() => checkCap(op, { data: raw("GET https://ok.example@evil.example/\n\n") }, caps), "net.fetchHosts", "userinfo trick");
  await assertDenied(() => checkCap(op, { data: raw("GET https://ok.example/\n\n") }, normalizeCaps({})), "net.fetchHosts", "deny-by-default");
  await assertOk(() => checkCap(op, { data: raw("POST https://ok.example/api\nContent-Type: text/plain\n\nbody") }, caps), "allowed host");
  await assertOk(() => checkCap(op, { data: raw("GET https://any.example/\n\n") }, trustedDev()), "fetchHosts all");
  // Through the hub: denied before the bridge is ever asked to fetch.
  const k = new Kernel();
  let opened = 0;
  k.fetchBridge.openFromRawRequest = async () => { opened++; return k.fetchBridge.bufferedStream(new Uint8Array(0)); };
  const boa = k.registerProcess({ kind: "boa", argv: ["script"] });
  await assertDenied(() => call(k, boa, "net.fetch_open_raw", { data: raw("GET https://evil.example/\n\n") }), "net.fetchHosts", "hub");
  assertEqual(opened, 0, "bridge never opened");
});

// ============================================================
// 5. proc.kill
// ============================================================

await test("proc.kill: self, descendants, or an explicit signal:'any' cap", async () => {
  const k = new Kernel();
  const a = k.registerProcess({ kind: "node", argv: ["a"] });
  const b = k.registerProcess({ kind: "node", argv: ["b"] });
  const child = k.registerProcess({ kind: "node", argv: ["child"], ppid: a.pid });
  const grandchild = k.registerProcess({ kind: "node", argv: ["gc"], ppid: child.pid });
  await assertDenied(() => call(k, a, "proc.kill", { pid: b.pid, signal: "SIGTERM" }), "signal", "sibling");
  await assertDenied(() => call(k, child, "proc.kill", { pid: a.pid, signal: "SIGTERM" }), "signal", "child → parent");
  await assertDenied(() => call(k, a, "proc.kill", { pid: 1, signal: "SIGTERM" }), "signal", "root");
  await assertOk(() => call(k, a, "proc.kill", { pid: a.pid, signal: "SIGTERM" }), "self");
  await assertOk(() => call(k, a, "proc.kill", { pid: child.pid, signal: "SIGTERM" }), "parent → child");
  await assertOk(() => call(k, a, "proc.kill", { pid: grandchild.pid, signal: "SIGTERM" }), "ancestor → grandchild");
  const admin = k.registerProcess({ kind: "node", argv: ["admin"], caps: { ...trustedDev(), signal: "any" } });
  await assertOk(() => call(k, admin, "proc.kill", { pid: b.pid, signal: "SIGTERM" }), "explicit signal:'any'");
  // A child can't be handed more than its parent holds.
  const sub = k.registerProcess({ kind: "node", argv: ["sub"], ppid: a.pid, caps: { ...trustedDev(), signal: "any" } });
  assertEqual(sub.caps.signal, "descendants", "signal:'any' clamped to the parent's");
  await assertDenied(() => call(k, a, "proc.kill", { pid: b.pid, signal: "SIGKILL" }), "signal", "sibling SIGKILL");
  assertEqual(k.proc.get(b.pid).state, "running", "sibling survived");
});

// ============================================================
// 6. fs.open write intent
// ============================================================

await test("fs.open with write intent needs fs readwrite", async () => {
  const ro = normalizeCaps({ fs: { mode: "readonly", scopes: ["/proj"] } });
  const cases = { O_WRONLY, O_RDWR, O_CREAT, O_TRUNC, O_APPEND };
  for (const [name, flags] of Object.entries(cases)) {
    await assertDenied(() => checkCap(OP["fs.open"], { path: "/proj/a.txt", flags }, ro), "fs.mode", `${name} on readonly`);
  }
  await assertOk(() => checkCap(OP["fs.open"], { path: "/proj/a.txt", flags: O_RDONLY }, ro), "O_RDONLY on readonly");
  const k = fixture();
  const p = scoped(k, "readonly");
  await assertDenied(() => call(k, p, "fs.open", { path: "/proj/a.txt", flags: O_WRONLY | O_TRUNC }), "fs.mode", "hub truncating open");
  assertEqual(k.vfs.stat("/proj/a.txt").size, 9, "file not truncated");
  await assertOk(() => call(k, p, "fs.open", { path: "/proj/a.txt", flags: O_RDONLY }), "read-only open");
});

// ============================================================
// 7. registerProcess caps inheritance
// ============================================================

await test("registerProcess: child caps = requested ∩ parent", async () => {
  const k = new Kernel();
  const parent = k.registerProcess({
    kind: "node",
    argv: ["parent"],
    caps: normalizeCaps({
      fs: { mode: "readonly", scopes: ["/proj"] },
      net: { fetchHosts: ["ok.example"], listen: [3000], loopbackConnect: true },
      spawn: { node: true },
      services: ["swc"],
    }),
  });
  let child = null;
  await assertOk(() => { child = k.registerProcess({ kind: "node", argv: ["c"], ppid: parent.pid }); }, "default-caps child registers");
  if (child) {
    assertEqual(child.caps.fs.mode, "readonly", "fs.mode ≤ parent");
    assertEqual(JSON.stringify(child.caps.fs.scopes), '["/proj"]', "parent scopes apply");
    assertEqual(JSON.stringify(child.caps.net.fetchHosts), '["ok.example"]', "fetchHosts ≤ parent");
    assert(!child.caps.spawn.vm && child.caps.spawn.node, "spawn ≤ parent");
    assert(capsIsSubset(child.caps, parent.caps), "child ⊆ parent");
  }
  let req = null;
  await assertOk(() => {
    req = k.registerProcess({
      kind: "node",
      argv: ["r"],
      ppid: parent.pid,
      caps: normalizeCaps({
        fs: { mode: "readwrite", scopes: ["/proj/sub", "/etc"] },
        net: { fetchHosts: ["ok.example", "evil.example"], listen: true, loopbackConnect: true },
        spawn: { node: true, vm: true, "wasm-app": true },
        services: ["*"],
      }),
    });
  }, "wider explicit request registers (clamped)");
  if (req) {
    assertEqual(req.caps.fs.mode, "readonly", "fs.mode clamped");
    assertEqual(JSON.stringify(req.caps.fs.scopes), '["/proj/sub"]', "scopes intersected");
    assertEqual(JSON.stringify(req.caps.net.fetchHosts), '["ok.example"]', "hosts intersected");
    assertEqual(JSON.stringify(req.caps.net.listen), "[3000]", "listen intersected");
    assert(!req.caps.spawn.vm && !req.caps.spawn["wasm-app"], "extra tiers dropped");
    assertEqual(JSON.stringify(req.caps.services), '["swc"]', "services intersected");
    assert(capsIsSubset(req.caps, parent.caps), "clamped child ⊆ parent");
  }
  // A non-builtin spawn tier can't slip past the subset check either.
  assert(!capsIsSubset(normalizeCaps({ spawn: { "wasm-app": true } }), normalizeCaps({})), "unlisted tier escalation detected");
  // A restricted root still lets the VM register — with the root's caps.
  const k2 = new Kernel({ caps: { fs: { mode: "readonly" } } });
  let vm = null;
  await assertOk(() => { vm = k2.registerProcess({ kind: "vm-init", argv: ["nanovm"] }); }, "vm-init under a restricted root");
  if (vm) assertEqual(vm.caps.fs.mode, "readonly", "vm-init ≤ root");
});

// ============================================================
// 8. materializePackages
// ============================================================

await test("materializePackages rejects paths escaping node_modules", async () => {
  const k = new Kernel();
  k.vfs.mkdir("/etc", 0o755);
  const files = { "index.js": { bytes: text("module.exports = 1;") } };
  await assertRejects(() => materializePackages(k, "/app", { "../../etc": { files } }), "package name with ..");
  assert(!exists(k, "/etc/index.js"), "nothing written via the name");
  await assertRejects(() => materializePackages(k, "/app", { "/etc": { files } }), "absolute package name");
  await assertRejects(
    () => materializePackages(k, "/app", { pkg: { files: { "../../../etc/pwned": { bytes: text("x") } } } }),
    "file path with .."
  );
  assert(!exists(k, "/etc/pwned"), "nothing written via a file path");
  await assertRejects(() => materializePackages(k, "/app", { pkg: { files: { "/abs.js": { bytes: text("x") } } } }), "absolute file path");
  await assertRejects(
    () => materializePackages(k, "/app", { pkg: { files, packageJson: { name: "pkg", bin: { "../../../etc/evil": "index.js" } } } }),
    "bin name with .."
  );
  assert(!exists(k, "/etc/evil"), "no bin link outside .bin");
  await assertRejects(
    () => materializePackages(k, "/app", { pkg: { files, packageJson: { name: "pkg", bin: { tool: "../../../../etc/passwd" } } } }),
    "bin target with .."
  );
  // Legit (scoped) packages still materialize.
  await assertOk(
    () => materializePackages(k, "/app", {
      "@scope/ok": { files: { "lib/index.js": { bytes: text("1") } }, packageJson: { name: "@scope/ok", bin: { okcli: "./lib/index.js" } } },
    }),
    "scoped package"
  );
  assert(exists(k, "/app/node_modules/@scope/ok/lib/index.js"), "scoped package file");
  assert(exists(k, "/app/node_modules/.bin/okcli"), "bin link");
});

// ============================================================
// 9. Integration of the caps engine with the fetch-bridge policy (net.llm,
//    per-hop redirect checks) and malformed caps records
// ============================================================

await test("net.llm is attenuated like every facet (intersect + subset)", async () => {
  const k = new Kernel();
  const parent = k.registerProcess({ kind: "node", argv: ["p"], caps: normalizeCaps({ ...trustedDev(), net: { ...trustedDev().net, llm: false } }) });
  const child = k.registerProcess({ kind: "node", argv: ["c"], ppid: parent.pid, caps: trustedDev() });
  assertEqual(child.caps.net.llm, false, "a child can't regain net.llm its parent lacks");
  assertEqual(capsSubsetViolation({ ...trustedDev() }, normalizeCaps({ ...trustedDev(), net: { ...trustedDev().net, llm: false } })), "net.llm", "subset check names net.llm");
  const keeps = k.registerProcess({ kind: "node", argv: ["d"], caps: trustedDev() });
  assertEqual(keeps.caps.net.llm, true, "trusted-dev keeps net.llm under the root");
});

await test("checkCap fails closed on an opcode the bus doesn't define", async () => {
  await assertDenied(() => checkCap(OP["fs.readFile"], { path: "/etc/passwd" }, normalizeCaps({ fs: { mode: "readonly", scopes: ["/proj"] } })), "op", "undefined opcode");
  await assertDenied(() => checkCap(0x0199, {}, trustedDev()), "op", "unassigned fs opcode");
});

await test("an unknown fs.mode denies instead of passing", async () => {
  const bogus = normalizeCaps({ fs: { mode: "rw" } });
  await assertDenied(() => checkCap(OP["fs.stat"], { path: "/x" }, bogus), "fs.mode", "unknown mode");
});

await test("the hub hands the caller's fetch policy to the bridge (every redirect hop)", async () => {
  const k = new Kernel();
  const seen = [];
  k.fetchBridge.open = async (req, policy) => { seen.push(policy); return k.fetchBridge.bufferedStream(new Uint8Array(0)); };
  k.fetchBridge.openFromRawRequest = async (bytes, policy) => { seen.push(policy); return k.fetchBridge.bufferedStream(new Uint8Array(0)); };
  const p = k.registerProcess({ kind: "node", argv: ["n"], caps: normalizeCaps({ net: { fetchHosts: ["ok.example"] } }) });
  await call(k, p, "net.fetch_open", { url: "https://ok.example/" });
  await call(k, p, "net.fetch_open_raw", { data: text("GET https://ok.example/\n\n").buffer });
  assertEqual(seen.length, 2, "both entry points reached the bridge");
  for (const pol of seen) {
    assert(Array.isArray(pol?.fetchHosts) && pol.fetchHosts.join() === "ok.example", `policy carries fetchHosts (${JSON.stringify(pol)})`);
    assertEqual(pol.llm, false, "policy carries net.llm");
  }
});

// ============================================================
// Summary
// ============================================================

console.log(`\n=== Results: ${passed} passed, ${failed} failed ===`);
if (failed > 0) process.exit(1);
