// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

// Minimal WASM encoder that emits real wasm32-wasip1 modules for the wasm-tier
// tests, so the suite needs no external toolchain. Not general — just enough
// for the fixtures below (hello, exit-code, file-read, args-echo).

const enc = new TextEncoder();
function uleb(n) { const out = []; do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; out.push(b); } while (n); return out; }
function sleb(n) { const out = []; let more = true; while (more) { let b = n & 0x7f; n >>= 7; if ((n === 0 && (b & 0x40) === 0) || (n === -1 && (b & 0x40))) more = false; else b |= 0x80; out.push(b); } return out; }
function vec(items) { return [...uleb(items.length), ...items.flat()]; }
function section(id, body) { return [id, ...uleb(body.length), ...body]; }
function str(s) { const b = [...enc.encode(s)]; return [...uleb(b.length), ...b]; }

// value types
const I32 = 0x7f;
// import kinds
const KIND_FUNC = 0, KIND_MEM = 2;

/**
 * Build a module.
 * @param {{ imports: Array<{module,name,type}>, funcs: Array<{type,locals?,body}>,
 *           memory: {min}, exports: Array<{name,kind,index}>, data?: Array<{offset,bytes}>,
 *           types: Array<{params:number[],results:number[]}>, start?: number }} spec
 */
function buildModule(spec) {
  const bytes = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]; // magic + version

  // type section (1)
  const typeSec = vec(spec.types.map((t) => [0x60, ...vec(t.params.map((p) => [p])), ...vec(t.results.map((r) => [r]))]));
  bytes.push(...section(1, typeSec));

  // import section (2) — funcs, plus an optional shared memory import.
  if (spec.imports.length || spec.importMemory) {
    const importItems = spec.imports.map((i) => [...str(i.module), ...str(i.name), KIND_FUNC, ...uleb(i.type)]);
    if (spec.importMemory) {
      const m = spec.importMemory;
      // limits flags: 0x03 = has-max + shared
      importItems.push([...str(m.module ?? "env"), ...str(m.name ?? "memory"), KIND_MEM, 0x03, ...uleb(m.min), ...uleb(m.max)]);
    }
    bytes.push(...section(2, vec(importItems)));
  }

  // function section (3)
  const funcSec = vec(spec.funcs.map((f) => uleb(f.type)));
  bytes.push(...section(3, funcSec));

  // memory section (5) — only when the module OWNS its memory (not imported).
  if (spec.memory) bytes.push(...section(5, vec([[0x00, ...uleb(spec.memory.min)]])));

  // export section (7)
  const exportSec = vec(spec.exports.map((e) => [...str(e.name), e.kind, ...uleb(e.index)]));
  bytes.push(...section(7, exportSec));

  // code section (10)
  const codeSec = vec(spec.funcs.map((f) => {
    const localsDecl = f.locals ? vec(f.locals.map((l) => [...uleb(l.count), l.type])) : vec([]);
    const body = [...localsDecl, ...f.body, 0x0b]; // end
    return [...uleb(body.length), ...body];
  }));
  bytes.push(...section(10, codeSec));

  // data section (11)
  if (spec.data && spec.data.length) {
    const dataSec = vec(spec.data.map((d) => [0x00, 0x41, ...sleb(d.offset), 0x0b, ...uleb(d.bytes.length), ...d.bytes]));
    bytes.push(...section(11, dataSec));
  }
  return new Uint8Array(bytes);
}

// opcodes
const I32_CONST = 0x41, I64_CONST = 0x42, CALL = 0x10, DROP = 0x1a, I32_STORE = 0x36, I32_LOAD = 0x28, LOCAL_GET = 0x20, LOCAL_SET = 0x21;
const I64 = 0x7e;

// fd_write(i32,i32,i32,i32)->i32 ; proc_exit(i32)->() ; path_open(9 args)->i32
// fd_read(i32,i32,i32,i32)->i32 ; fd_close(i32)->i32

/** hello: write a string to stdout via fd_write, exit 0. */
function helloModule(text = "hello wasi\n") {
  const strOff = 100, iovOff = 0, nwrittenOff = 200;
  const strBytes = [...enc.encode(text)];
  return buildModule({
    types: [
      { params: [I32, I32, I32, I32], results: [I32] }, // 0: fd_write
      { params: [I32], results: [] },                    // 1: proc_exit
      { params: [], results: [] },                       // 2: _start
    ],
    imports: [
      { module: "wasi_snapshot_preview1", name: "fd_write", type: 0 },
      { module: "wasi_snapshot_preview1", name: "proc_exit", type: 1 },
    ],
    funcs: [{ type: 2, body: [
      // store iovec.buf = strOff, iovec.buf_len = len at iovOff
      I32_CONST, ...sleb(iovOff), I32_CONST, ...sleb(strOff), I32_STORE, 0x02, 0x00,
      I32_CONST, ...sleb(iovOff + 4), I32_CONST, ...sleb(strBytes.length), I32_STORE, 0x02, 0x00,
      // fd_write(1, iovOff, 1, nwrittenOff)
      I32_CONST, 0x01, I32_CONST, ...sleb(iovOff), I32_CONST, 0x01, I32_CONST, ...sleb(nwrittenOff),
      CALL, ...uleb(0), DROP,
    ] }],
    memory: { min: 1 },
    exports: [{ name: "memory", kind: KIND_MEM, index: 0 }, { name: "_start", kind: KIND_FUNC, index: 2 }],
    data: [{ offset: strOff, bytes: strBytes }],
  });
}

/** exit with a given code via proc_exit. */
function exitModule(code) {
  return buildModule({
    types: [{ params: [I32], results: [] }, { params: [], results: [] }],
    imports: [{ module: "wasi_snapshot_preview1", name: "proc_exit", type: 0 }],
    funcs: [{ type: 1, body: [I32_CONST, ...sleb(code), CALL, ...uleb(0)] }],
    memory: { min: 1 },
    exports: [{ name: "memory", kind: KIND_MEM, index: 0 }, { name: "_start", kind: KIND_FUNC, index: 1 }],
  });
}

/**
 * readFile: path_open a file relative to preopen fd 3, read up to 256 bytes,
 * fd_write them to stdout. The path bytes are baked into data. Used for the
 * preopen structural-scope test (reads inside → OK; '..' escape → nonzero).
 */
function readFileModule(relPath) {
  const pathOff = 300, pathBytes = [...enc.encode(relPath)];
  const openedFdOff = 8, iovOff = 16, bufOff = 512, nreadOff = 24, nwrittenOff = 28;
  // locals: 1 i32 for opened fd
  const FD_LOCAL = 0;
  return buildModule({
    types: [
      { params: [I32, I32, I32, I32], results: [I32] },                                        // 0: fd_write / fd_read shape
      { params: [I32], results: [] },                                                          // 1: proc_exit
      { params: [I32, I32, I32, I32, I32, I64, I64, I32, I32], results: [I32] },                // 2: path_open (rights are i64)
      { params: [], results: [] },                                                             // 3: _start
    ],
    imports: [
      { module: "wasi_snapshot_preview1", name: "fd_write", type: 0 },   // func 0
      { module: "wasi_snapshot_preview1", name: "proc_exit", type: 1 },  // func 1
      { module: "wasi_snapshot_preview1", name: "path_open", type: 2 },  // func 2
      { module: "wasi_snapshot_preview1", name: "fd_read", type: 0 },    // func 3
    ],
    funcs: [{ type: 3, locals: [{ count: 1, type: I32 }], body: [
      // path_open(dirfd=3, dirflags=0, path=pathOff, pathLen, oflags=0,
      //           rights_base(i64), rights_inheriting(i64), fdflags=0, openedFdOut)
      I32_CONST, 0x03, I32_CONST, 0x00, I32_CONST, ...sleb(pathOff), I32_CONST, ...sleb(pathBytes.length),
      I32_CONST, 0x00,
      I64_CONST, ...sleb(0x02) /* FD_READ right (bit 1) */, I64_CONST, ...sleb(0),
      I32_CONST, 0x00,
      I32_CONST, ...sleb(openedFdOff),
      CALL, ...uleb(2), DROP,
      // fd = i32.load openedFdOff → local
      I32_CONST, ...sleb(openedFdOff), I32_LOAD, 0x02, 0x00,
      LOCAL_SET, FD_LOCAL,
      // iovec for read: buf=bufOff, len=256
      I32_CONST, ...sleb(iovOff), I32_CONST, ...sleb(bufOff), I32_STORE, 0x02, 0x00,
      I32_CONST, ...sleb(iovOff + 4), I32_CONST, ...sleb(256), I32_STORE, 0x02, 0x00,
      // fd_read(fd, iovOff, 1, nreadOff)
      LOCAL_GET, FD_LOCAL, I32_CONST, ...sleb(iovOff), I32_CONST, 0x01, I32_CONST, ...sleb(nreadOff),
      CALL, ...uleb(3), DROP,
      // iovec for write: buf=bufOff, len=nread (load nread from memory)
      I32_CONST, ...sleb(iovOff), I32_CONST, ...sleb(bufOff), I32_STORE, 0x02, 0x00,
      I32_CONST, ...sleb(iovOff + 4), I32_CONST, ...sleb(nreadOff), I32_LOAD, 0x02, 0x00, I32_STORE, 0x02, 0x00,
      // fd_write(1, iovOff, 1, nwrittenOff)
      I32_CONST, 0x01, I32_CONST, ...sleb(iovOff), I32_CONST, 0x01, I32_CONST, ...sleb(nwrittenOff),
      CALL, ...uleb(0), DROP,
    ] }],
    memory: { min: 1 },
    // _start is the first DEFINED function → index = import count (4).
    exports: [{ name: "memory", kind: KIND_MEM, index: 0 }, { name: "_start", kind: KIND_FUNC, index: 4 }],
    data: [{ offset: pathOff, bytes: pathBytes }],
  });
}

/**
 * stdinEcho: read up to 256 bytes from fd 0 (stdin), then write a fixed prefix
 * followed by those bytes to fd 1 (stdout). Proves a per-invoke WASI FILTER —
 * the shape the WASI service runner drives (request → stdin → wasm → stdout →
 * response). The prefix proves the wasm actually ran (output = const + input).
 */
function stdinEchoModule(prefix = "WASI:") {
  const iovOff = 0, nreadOff = 8, nwrittenOff = 12, bufOff = 64, prefixOff = 300;
  const prefixBytes = [...enc.encode(prefix)];
  const setIov = (buf, lenExpr) => [
    I32_CONST, ...sleb(iovOff), I32_CONST, ...sleb(buf), I32_STORE, 0x02, 0x00,
    I32_CONST, ...sleb(iovOff + 4), ...lenExpr, I32_STORE, 0x02, 0x00,
  ];
  return buildModule({
    types: [
      { params: [I32, I32, I32, I32], results: [I32] }, // 0: fd_write / fd_read
      { params: [], results: [] },                       // 1: _start
    ],
    imports: [
      { module: "wasi_snapshot_preview1", name: "fd_write", type: 0 }, // func 0
      { module: "wasi_snapshot_preview1", name: "fd_read", type: 0 },  // func 1
    ],
    funcs: [{ type: 1, body: [
      // read stdin into bufOff (len 256)
      ...setIov(bufOff, [I32_CONST, ...sleb(256)]),
      I32_CONST, 0x00, I32_CONST, ...sleb(iovOff), I32_CONST, 0x01, I32_CONST, ...sleb(nreadOff), CALL, ...uleb(1), DROP,
      // write the prefix
      ...setIov(prefixOff, [I32_CONST, ...sleb(prefixBytes.length)]),
      I32_CONST, 0x01, I32_CONST, ...sleb(iovOff), I32_CONST, 0x01, I32_CONST, ...sleb(nwrittenOff), CALL, ...uleb(0), DROP,
      // write the bytes read (len = load nreadOff)
      ...setIov(bufOff, [I32_CONST, ...sleb(nreadOff), I32_LOAD, 0x02, 0x00]),
      I32_CONST, 0x01, I32_CONST, ...sleb(iovOff), I32_CONST, 0x01, I32_CONST, ...sleb(nwrittenOff), CALL, ...uleb(0), DROP,
    ] }],
    memory: { min: 1 },
    exports: [{ name: "memory", kind: KIND_MEM, index: 0 }, { name: "_start", kind: KIND_FUNC, index: 2 }],
    data: [{ offset: prefixOff, bytes: prefixBytes }],
  });
}

/**
 * stdinCat: copy stdin to stdout until a read returns 0 (EOF), like `cat`, so a
 * test can tell a stdin that streams from one cut off after its first chunk.
 */
function stdinCatModule() {
  const iovOff = 0, nreadOff = 8, nwrittenOff = 12, bufOff = 64;
  const BLOCK = 0x02, LOOP = 0x03, VOID = 0x40, BR = 0x0c, BR_IF = 0x0d, END = 0x0b, I32_EQZ = 0x45;
  const setIov = (buf, lenExpr) => [
    I32_CONST, ...sleb(iovOff), I32_CONST, ...sleb(buf), I32_STORE, 0x02, 0x00,
    I32_CONST, ...sleb(iovOff + 4), ...lenExpr, I32_STORE, 0x02, 0x00,
  ];
  return buildModule({
    types: [
      { params: [I32, I32, I32, I32], results: [I32] }, // 0: fd_write / fd_read
      { params: [], results: [] },                       // 1: _start
    ],
    imports: [
      { module: "wasi_snapshot_preview1", name: "fd_write", type: 0 }, // func 0
      { module: "wasi_snapshot_preview1", name: "fd_read", type: 0 },  // func 1
    ],
    funcs: [{ type: 1, body: [
      BLOCK, VOID, LOOP, VOID,
      // read up to 256 bytes of stdin
      ...setIov(bufOff, [I32_CONST, ...sleb(256)]),
      I32_CONST, 0x00, I32_CONST, ...sleb(iovOff), I32_CONST, 0x01, I32_CONST, ...sleb(nreadOff), CALL, ...uleb(1), DROP,
      // nothing read: EOF, leave the block
      I32_CONST, ...sleb(nreadOff), I32_LOAD, 0x02, 0x00, I32_EQZ, BR_IF, 0x01,
      // write what was read, then read again
      ...setIov(bufOff, [I32_CONST, ...sleb(nreadOff), I32_LOAD, 0x02, 0x00]),
      I32_CONST, 0x01, I32_CONST, ...sleb(iovOff), I32_CONST, 0x01, I32_CONST, ...sleb(nwrittenOff), CALL, ...uleb(0), DROP,
      BR, 0x00,
      END, END,
    ] }],
    memory: { min: 1 },
    exports: [{ name: "memory", kind: KIND_MEM, index: 0 }, { name: "_start", kind: KIND_FUNC, index: 2 }],
  });
}

/**
 * counterReactor: a wasip1 REACTOR (no _start; pure compute, no WASI imports)
 * that keeps STATE in memory. Exports `increment()` — mem[0] += 1; return it —
 * and `add(a,b)`. A WARM service instantiates this ONCE and reuses it, so
 * successive increment() calls return 1,2,3 (state persists); a cold per-invoke
 * runner would return 1,1,1. Proves persistent/warm services (W-3 tail).
 */
function counterReactorModule() {
  const ADD = 0x6a;
  return buildModule({
    types: [
      { params: [], results: [I32] },        // 0: increment() -> i32
      { params: [I32, I32], results: [I32] }, // 1: add(a,b) -> i32
    ],
    imports: [],
    funcs: [
      // increment: mem[0] = mem[0] + 1; return mem[0]
      { type: 0, body: [
        I32_CONST, 0x00,                       // addr for the store
        I32_CONST, 0x00, I32_LOAD, 0x02, 0x00, // load mem[0]
        I32_CONST, 0x01, ADD,                  // + 1
        I32_STORE, 0x02, 0x00,                 // mem[0] = new
        I32_CONST, 0x00, I32_LOAD, 0x02, 0x00, // load mem[0] to return
      ] },
      // add(a,b): local.get 0 + local.get 1
      { type: 1, body: [LOCAL_GET, 0, LOCAL_GET, 1, ADD] },
    ],
    memory: { min: 1 },
    exports: [
      { name: "memory", kind: KIND_MEM, index: 0 },
      { name: "increment", kind: KIND_FUNC, index: 0 },
      { name: "add", kind: KIND_FUNC, index: 1 },
    ],
  });
}

// wasip1-threads module (minimal, exercises X4): imports a SHARED memory +
// wasi_thread_spawn. _start spawns one thread and spin-waits (atomic load) on a
// flag at addr 0; the thread (wasi_thread_start) atomically stores 1 to that
// flag. Real parallelism via the shared SAB is required for the spin to end.
// The process exits with the flag value → exit code 1 proves the thread ran and
// the write was visible across workers.
function threadsModule() {
  const CALL = 0x10, DROP = 0x1a, LOOP = 0x03, BR_IF = 0x0d, BR = 0x0c, END = 0x0b, BLOCK = 0x02, I32_CONST = 0x41;
  const ATOMIC_LOAD = [0xfe, 0x10]; const ATOMIC_STORE = [0xfe, 0x17]; const MEMARG = [0x02, 0x00]; // align 2, offset 0
  return buildModule({
    types: [
      { params: [I32], results: [I32] },   // 0: thread-spawn (arg)->tid
      { params: [I32], results: [] },       // 1: proc_exit(code)
      { params: [], results: [] },          // 2: _start
      { params: [I32, I32], results: [] },  // 3: wasi_thread_start(tid, arg)
    ],
    importMemory: { module: "env", name: "memory", min: 1, max: 1 },
    imports: [
      { module: "wasi_snapshot_preview1", name: "thread-spawn", type: 0 }, // func 0
      { module: "wasi_snapshot_preview1", name: "proc_exit", type: 1 },    // func 1
    ],
    funcs: [
      // _start (func 2)
      { type: 2, body: [
        I32_CONST, 0x00, CALL, ...uleb(0), DROP,     // wasi_thread_spawn(0)
        BLOCK, 0x40,
          LOOP, 0x40,
            I32_CONST, 0x00, ...ATOMIC_LOAD, ...MEMARG,  // atomic.load(0)
            BR_IF, 0x01,                                 // != 0 → exit block
            BR, 0x00,                                    // else spin
          END,
        END,
        I32_CONST, 0x00, ...ATOMIC_LOAD, ...MEMARG,  // load flag value
        CALL, ...uleb(1),                            // proc_exit(flag)
      ] },
      // wasi_thread_start(tid, arg) (func 3): atomic.store(0, 1)
      { type: 3, body: [ I32_CONST, 0x00, I32_CONST, 0x01, ...ATOMIC_STORE, ...MEMARG ] },
    ],
    exports: [
      { name: "_start", kind: 0, index: 2 },
      { name: "wasi_thread_start", kind: 0, index: 3 },
    ],
  });
}

/**
 * envDump: environ_sizes_get + environ_get, then write the raw environ buffer
 * ("K=V\0K2=V2\0…") to stdout. Proves the env a spawn passed reached the app.
 */
function envDumpModule() {
  const countOff = 0, sizeOff = 4, iovOff = 16, nwrittenOff = 24, ptrsOff = 1024, bufOff = 8192;
  return buildModule({
    types: [
      { params: [I32, I32], results: [I32] },           // 0: environ_sizes_get / environ_get
      { params: [I32, I32, I32, I32], results: [I32] }, // 1: fd_write
      { params: [], results: [] },                      // 2: _start
    ],
    imports: [
      { module: "wasi_snapshot_preview1", name: "environ_sizes_get", type: 0 }, // func 0
      { module: "wasi_snapshot_preview1", name: "environ_get", type: 0 },       // func 1
      { module: "wasi_snapshot_preview1", name: "fd_write", type: 1 },         // func 2
    ],
    funcs: [{ type: 2, body: [
      I32_CONST, ...sleb(countOff), I32_CONST, ...sleb(sizeOff), CALL, ...uleb(0), DROP,
      I32_CONST, ...sleb(ptrsOff), I32_CONST, ...sleb(bufOff), CALL, ...uleb(1), DROP,
      I32_CONST, ...sleb(iovOff), I32_CONST, ...sleb(bufOff), I32_STORE, 0x02, 0x00,
      I32_CONST, ...sleb(iovOff + 4), I32_CONST, ...sleb(sizeOff), I32_LOAD, 0x02, 0x00, I32_STORE, 0x02, 0x00,
      I32_CONST, 0x01, I32_CONST, ...sleb(iovOff), I32_CONST, 0x01, I32_CONST, ...sleb(nwrittenOff), CALL, ...uleb(2), DROP,
    ] }],
    memory: { min: 1 },
    exports: [{ name: "memory", kind: KIND_MEM, index: 0 }, { name: "_start", kind: KIND_FUNC, index: 3 }],
  });
}

export { helloModule, exitModule, readFileModule, threadsModule, stdinEchoModule, stdinCatModule, counterReactorModule, envDumpModule, buildModule };
