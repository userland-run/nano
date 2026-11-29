// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.

// Builtins corpus for differential.mjs (v1.0 WS-2d): nodert vs host Node on
// the API surface programs actually use. `hostfs` entries run in a fresh
// working directory on both sides (`D` = its path; cwd = D) so fs programs
// are compared against the host's real filesystem. Outputs are explicit
// strings / JSON — never util.inspect formatting, which drifts across Node
// versions (CI runs 20, 22 and 24).

const fs = (name, src) => ({ name: `fs: ${name}`, hostfs: true, src });
const pure = (name, src, extra = {}) => ({ name, pure: true, src, ...extra });

export const BUILTINS = [
  // ---------------- fs (sync) ----------------
  fs("write/read/append + encodings", `const f=require("fs");
    f.writeFileSync("a.txt","héllo"); f.appendFileSync("a.txt"," wörld");
    console.log(f.readFileSync("a.txt","utf8"), f.readFileSync("a.txt").length, f.readFileSync("a.txt","latin1").length);
    f.writeFileSync("b.bin", Buffer.from([0,1,2,255]));
    console.log(f.readFileSync("b.bin").toString("hex"), f.readFileSync("b.bin","base64"));`),
  fs("stat / exists / sizes", `const f=require("fs"); f.writeFileSync("s.txt","12345"); f.mkdirSync("dir");
    const s=f.statSync("s.txt"), d=f.statSync("dir");
    console.log(s.isFile(), s.isDirectory(), s.size, d.isDirectory(), f.existsSync("s.txt"), f.existsSync("nope"));
    console.log(typeof s.mtimeMs, s.mtime instanceof Date, (s.mode & 0o170000) === 0o100000);`),
  fs("mkdir -p, readdir withFileTypes, rm -r", `const f=require("fs");
    f.mkdirSync("x/y/z",{recursive:true}); f.writeFileSync("x/y/z/f","1"); f.writeFileSync("x/top","2");
    console.log(f.readdirSync("x").sort().join(","));
    console.log(f.readdirSync("x",{withFileTypes:true}).map(e=>e.name+":"+(e.isDirectory()?"d":"f")).sort().join(","));
    console.log(f.mkdirSync("x/y/z",{recursive:true}) === undefined);
    f.rmSync("x",{recursive:true,force:true}); console.log(f.existsSync("x"));`),
  fs("rename, copyFile, unlink, truncate", `const f=require("fs");
    f.writeFileSync("r1","abcdef"); f.renameSync("r1","r2"); f.copyFileSync("r2","r3");
    f.truncateSync("r3",3); console.log(f.existsSync("r1"), f.readFileSync("r2","utf8"), f.readFileSync("r3","utf8"));
    f.unlinkSync("r2"); console.log(f.readdirSync(".").sort().join(","));`),
  fs("symlink / readlink / lstat / realpath", `const f=require("fs"),p=require("path");
    f.writeFileSync("t","x"); f.symlinkSync("t","l");
    console.log(f.readlinkSync("l"), f.lstatSync("l").isSymbolicLink(), f.statSync("l").isFile());
    console.log(p.basename(f.realpathSync("l")));`),
  fs("fd API: open/write/read/fstat/close", `const f=require("fs");
    const fd=f.openSync("fd.txt","w+"); f.writeSync(fd,"hello fd"); const b=Buffer.alloc(5);
    console.log(f.readSync(fd,b,0,5,6), b.toString("utf8",0,2), f.fstatSync(fd).size);
    f.closeSync(fd); try { f.closeSync(fd); } catch (e) { console.log(e.code); }`),
  fs("error codes", `const f=require("fs");
    const code=(fn)=>{ try { fn(); return "ok"; } catch (e) { return e.code; } };
    f.writeFileSync("file",""); f.mkdirSync("d");
    console.log(code(()=>f.readFileSync("missing")), code(()=>f.mkdirSync("d")), code(()=>f.readdirSync("file")),
      code(()=>f.readFileSync("d")), code(()=>f.rmdirSync("missing")));
    try { f.readFileSync("missing"); } catch (e) { console.log(e.syscall, e.errno < 0, e.message.startsWith("ENOENT")); }`),
  fs("chmod / utimes", `const f=require("fs"); f.writeFileSync("m","");
    f.chmodSync("m",0o640); console.log((f.statSync("m").mode & 0o777).toString(8));
    f.utimesSync("m", 1000, 1234567890); console.log(Math.round(f.statSync("m").mtimeMs/1000));`),
  fs("accessSync / constants", `const f=require("fs"); f.writeFileSync("ok","");
    f.accessSync("ok", f.constants.R_OK); try { f.accessSync("no"); } catch (e) { console.log(e.code); }
    console.log(typeof f.constants.O_CREAT, f.constants.F_OK);`),
  fs("promises API", `const f=require("fs/promises");
    (async()=>{ await f.mkdir("p/q",{recursive:true}); await f.writeFile("p/q/v.txt","promised");
      console.log(await f.readFile("p/q/v.txt","utf8"), (await f.stat("p/q/v.txt")).size, (await f.readdir("p")).join(","));
      await f.rm("p",{recursive:true}); try { await f.stat("p"); } catch (e) { console.log(e.code); } })();`),
  fs("callback API", `const f=require("fs");
    f.writeFile("c.txt","cb", (e) => { f.readFile("c.txt","utf8",(e2,d)=>{ console.log(e, e2, d);
      f.stat("nope",(e3)=>console.log(e3.code)); }); });`),
  fs("streams: write then read", `const f=require("fs");
    const w=f.createWriteStream("st.txt"); w.write("line1\\n"); w.end("line2\\n");
    w.on("finish",()=>{ let s=""; f.createReadStream("st.txt",{encoding:"utf8"}).on("data",d=>s+=d).on("end",()=>console.log(JSON.stringify(s))); });`),
  fs("streams: pipe, start/end, events", `const f=require("fs"); f.writeFileSync("src.txt","0123456789".repeat(1000));
    const ev=[]; const r=f.createReadStream("src.txt"), w=f.createWriteStream("dst.txt");
    w.on("open",fd=>ev.push("w-open:"+typeof fd)); w.on("ready",()=>ev.push("w-ready")); w.on("close",()=>{ ev.push("w-close");
      console.log(f.readFileSync("dst.txt","utf8")===f.readFileSync("src.txt","utf8"), w.bytesWritten, ev.join(","));
      let part=""; f.createReadStream("src.txt",{start:5,end:14,encoding:"utf8"}).on("data",d=>part+=d).on("end",()=>console.log(part)); });
    r.pipe(w);`),
  fs("FileHandle: open/write/read/stat/close", `const f=require("fs");
    (async()=>{ const h=await f.promises.open("h.txt","w+"); await h.write("hello filehandle"); const s=await h.stat();
      const b=Buffer.alloc(5); const {bytesRead}=await h.read(b,0,5,6); await h.close();
      console.log(s.size, bytesRead, b.toString(), await f.promises.readFile("h.txt","utf8")); })();`),
  fs("opendir + cpSync -r", `const f=require("fs"); f.mkdirSync("tree/sub",{recursive:true}); f.writeFileSync("tree/a","1"); f.writeFileSync("tree/sub/b","2");
    (async()=>{ const names=[]; for await (const d of await f.promises.opendir("tree")) names.push(d.name+(d.isDirectory()?"/":""));
      f.cpSync("tree","copy",{recursive:true});
      console.log(names.sort().join(","), f.readFileSync("copy/sub/b","utf8"), f.readdirSync("copy").sort().join(",")); })();`),
  fs("mkdtemp prefix", `const f=require("fs"),p=require("path"); const d=f.mkdtempSync("tmp-");
    console.log(p.basename(d).startsWith("tmp-"), p.basename(d).length, f.statSync(d).isDirectory());`),

  // ---------------- Buffer ----------------
  pure("buffer: encodings", `const b=Buffer.from("héllo wörld");
    console.log(b.toString("base64"), b.toString("base64url"), b.toString("hex"), b.toString("latin1").length,
      Buffer.from(b.toString("base64"),"base64").toString(), Buffer.from("aGk","base64url").toString(), Buffer.byteLength("héllo"));`),
  pure("buffer: utf16le / ascii / binary", `console.log(Buffer.from("hi","utf16le").toString("hex"), Buffer.from("hi€","ascii").toString("hex"), Buffer.from([0xe9]).toString("binary"));`),
  pure("buffer: alloc / fill / concat / compare", `const a=Buffer.alloc(4,"ab"), b=Buffer.alloc(3,1);
    console.log(a.toString(), b.toString("hex"), Buffer.concat([a,b]).length, Buffer.compare(a,b), a.equals(Buffer.from("abab")),
      Buffer.alloc(2).fill(0x41).toString(), Buffer.isBuffer(a), Buffer.isBuffer("x"));`),
  pure("buffer: slice / subarray / indexOf / includes", `const b=Buffer.from("abcdefabc");
    console.log(b.subarray(1,3).toString(), b.slice(-3).toString(), b.indexOf("c"), b.lastIndexOf("abc"), b.includes("def"), b.indexOf(Buffer.from("fa")));`),
  pure("buffer: integer read/write", `const b=Buffer.alloc(16);
    b.writeUInt32LE(0xdeadbeef,0); b.writeInt16BE(-2,4); b.writeUInt8(255,6); b.writeBigUInt64LE(2n**63n,8);
    console.log(b.readUInt32LE(0).toString(16), b.readUInt32BE(0).toString(16), b.readInt16BE(4), b.readUInt8(6), b.readBigUInt64LE(8).toString(), b.readInt8(6));`),
  pure("buffer: float read/write", `const b=Buffer.alloc(12); b.writeDoubleLE(Math.PI,0); b.writeFloatBE(1.5,8);
    console.log(b.readDoubleLE(0), b.readFloatBE(8), b.toString("hex"));`),
  pure("buffer: swap / copy / JSON", `const b=Buffer.from([1,2,3,4,5,6,7,8]);
    console.log(Buffer.from(b).swap16().toString("hex"), Buffer.from(b).swap32().toString("hex"), Buffer.from(b).swap64().toString("hex"));
    const t=Buffer.alloc(4); b.copy(t,1,2,5); console.log(t.toString("hex"), JSON.stringify(Buffer.from("hi")));`),
  pure("buffer: from ArrayBuffer view + TypedArray interop", `const ab=new ArrayBuffer(8); new Uint8Array(ab).set([9,8,7,6,5,4,3,2]);
    const v=Buffer.from(ab,2,3); new Uint8Array(ab)[2]=1; console.log(v.toString("hex"), Buffer.from(new Uint16Array([1,256])).toString("hex"), v.buffer===ab);`),
  pure("atob / btoa / TextEncoder", `console.log(btoa("hello"), atob("aGVsbG8="), new TextEncoder().encode("é").join(","), new TextDecoder().decode(new Uint8Array([0xe2,0x82,0xac])));`),

  // ---------------- util / events / path ----------------
  pure("util.format specifiers", `const u=require("util"); console.log(u.format("%s|%d|%i|%f|%j|%%|%s", "a", 42.9, 42.9, "1.5", {k:[1]}, 7n));`),
  pure("util.promisify / callbackify", `const u=require("util");
    const f=(x,cb)=>cb(null,x*2); u.promisify(f)(21).then(v=>{ console.log(v); u.callbackify(async (y)=>y+1)(1,(e,r)=>console.log(e,r)); });`),
  pure("util.isDeepStrictEqual", `const u=require("util"); console.log(u.isDeepStrictEqual({a:[1,{b:2}]},{a:[1,{b:2}]}), u.isDeepStrictEqual([1],["1"]), u.isDeepStrictEqual(new Map([[1,{}]]), new Map([[1,{}]])));`),
  pure("util.types / inherits", `const u=require("util"); function A(){} function B(){} u.inherits(B,A);
    console.log(u.types.isDate(new Date()), u.types.isRegExp(/x/), u.types.isPromise(Promise.resolve()), u.types.isUint8Array(Buffer.alloc(1)), new B() instanceof A, B.super_===A);`),
  pure("events: once / prepend / counts / error", `const E=require("events"); const e=new E(); const log=[];
    e.on("x",()=>log.push(1)); e.prependListener("x",()=>log.push(0)); e.once("x",()=>log.push(2));
    e.emit("x"); e.emit("x"); console.log(log.join(""), e.listenerCount("x"), e.eventNames().join(","));
    try { e.emit("error", new Error("boom")); } catch (err) { console.log(err.message); }
    E.once(e,"y").then(([v])=>console.log("once:",v)); e.emit("y",5); e.removeAllListeners("x"); console.log(e.listenerCount("x"));`),
  pure("path: posix toolbox", `const p=require("path");
    console.log(p.relative("/a/b/c","/a/d"), p.normalize("/a//b/../c/./d"), JSON.stringify(p.parse("/home/u/f.tar.gz")),
      p.format({dir:"/x",name:"y",ext:".z"}), p.extname("a.b.c"), p.isAbsolute("x/y"), p.resolve("/a","b","../c"), p.sep, p.posix===p);`),
  pure("url / URLSearchParams / querystring", `const qs=require("querystring");
    const u=new URL("https://user:pw@ex.com:8080/p/a?x=1&y=2#h"); u.searchParams.append("z","3 4");
    console.log(u.host, u.pathname, u.search, u.hash, u.username, u.href);
    console.log(qs.stringify({a:[1,2],b:"c d"}), JSON.stringify(qs.parse("a=1&a=2&b=c%20d")), new URLSearchParams({q:"a&b"}).toString());`),
  pure("string_decoder across chunk boundary", `const {StringDecoder}=require("string_decoder"); const d=new StringDecoder("utf8");
    const b=Buffer.from("€uro"); console.log(JSON.stringify(d.write(b.subarray(0,1))+d.write(b.subarray(1,2))+d.write(b.subarray(2))+d.end()));`),

  // ---------------- zlib / crypto / timers ----------------
  pure("zlib: sync round trips", `const z=require("zlib"); const s=Buffer.from("hello ".repeat(100));
    console.log(z.gunzipSync(z.gzipSync(s)).equals(s), z.inflateSync(z.deflateSync(s)).toString().length, z.inflateRawSync(z.deflateRawSync(s)).length);`),
  pure("zlib: callback API", `const z=require("zlib"); const s=Buffer.from("hello ".repeat(100));
    z.gzip(s,(e,g)=>z.gunzip(g,(e2,r)=>console.log(e,e2,r.length)));`),
  pure("zlib: promisify, unzip, streams, constants, crc32", `const z=require("zlib"),u=require("util"),{Readable}=require("stream");
    const s=Buffer.from("stream me ".repeat(500));
    (async()=>{ const g=await u.promisify(z.deflate)(s); console.log(z.unzipSync(g).equals(s), z.unzipSync(z.gzipSync(s)).length);
      const out=[]; Readable.from([s.subarray(0,100), s.subarray(100)]).pipe(z.createGzip()).pipe(z.createGunzip()).on("data",c=>out.push(c)).on("end",()=>{
        console.log(Buffer.concat(out).equals(s), z.constants.Z_BEST_COMPRESSION, z.Z_OK, z.crc32("hello"), z.crc32(Buffer.from("world"), 1));
        z.gunzip(Buffer.from("not gzip"), (e)=>console.log(e instanceof Error)); }); })();`),
  pure("crypto: md5/sha1/sha256/sha384/sha512 + HMAC (long key), large inputs", `const c=require("crypto"); const big="x".repeat(200000); const o=[];
    for (const a of ["md5","sha1","sha256","sha384","sha512"]) o.push(c.createHash(a).update("abc").digest("hex"), c.createHash(a).update(big).digest("base64"), c.createHmac(a,"k".repeat(200)).update("m").digest("hex"));
    console.log(o.join(" "), c.getHashes().includes("sha512"));`),
  pure("crypto: randomBytes over 64 KiB, randomInt range", `const c=require("crypto"); console.log(c.randomBytes(100000).length, [...Array(300)].every(()=>{const n=c.randomInt(5,9); return n>=5&&n<9;}), c.randomFillSync(Buffer.alloc(70000)).length);`),
  pure("vm: createContext, runInContext, runInNewContext, Script, isContext", `const vm=require("vm"); const ctx=vm.createContext({x:2,list:[1,2]}); const o=[vm.isContext(ctx), vm.isContext({}), vm.runInContext("x*21",ctx)];
    vm.runInContext("y = x + 1; list.push(3)", ctx); o.push(ctx.y, ctx.list.length, vm.runInNewContext("a+b",{a:1,b:2}));
    new vm.Script("z = typeof Math.max").runInContext(ctx); o.push(ctx.z);
    try { vm.runInContext("throw new Error('boom')", ctx) } catch (e) { o.push(e.message) } console.log(JSON.stringify(o));`),
  pure("zlib: brotli round trip", `const z=require("zlib"); const s=Buffer.from("brotli ".repeat(1000)); const c=z.brotliCompressSync(s); console.log(z.brotliDecompressSync(c).equals(s), c.length < s.length);`),
  pure("child_process: spawnSync / execFileSync input (string and bytes)", `const cp=require("child_process");
    const a=cp.spawnSync("node",["-e","process.stdin.pipe(process.stdout)"],{input:"piped-text"});
    const b=cp.spawnSync("node",["-e","let n=0;process.stdin.on('data',c=>n+=c.length).on('end',()=>console.log(n))"],{input:Buffer.alloc(5000,1)});
    console.log(JSON.stringify([String(a.stdout), String(b.stdout).trim(), String(cp.execFileSync("node",["-e","process.stdin.pipe(process.stdout)"],{input:"x"}))]));`),
  pure("crypto: random shapes", `const c=require("crypto"); console.log(c.randomBytes(16).length, /^[0-9a-f-]{36}$/.test(c.randomUUID()), typeof c.randomInt(10), c.createHash("sha256").update("a").update("b").digest("hex"));`),
  // (setTimeout(0) vs setImmediate order in the main module is unspecified in
  // Node itself; the ordering harness covers the deterministic cases.)
  pure("timers/promises + microtask order", `const t=require("timers/promises"); const log=[];
    setImmediate(()=>log.push("i")); process.nextTick(()=>log.push("n")); Promise.resolve().then(()=>log.push("p"));
    // 100 ms, not 5: a short timer can already be due when the loop first
    // runs timers (before the check phase) on a slow / instrumented host.
    t.setTimeout(100,"v").then((v)=>{ log.push(v); console.log(log.join(",")); });`),
  pure("process: nextTick args, hrtime, exitCode", `process.nextTick((a,b)=>console.log(a+b),2,3);
    console.log(typeof process.hrtime.bigint(), process.hrtime().length, typeof process.uptime(), typeof process.memoryUsage().heapUsed);
    process.exitCode = 3;`, { exit: 3 }),
  pure("JSON / Intl basics", `console.log(JSON.stringify({b:[1,{c:"é"}],a:null}), (1234567.891).toFixed(2), [3,1,2].sort().join(""), "ß".toUpperCase(), encodeURIComponent("a b&é"));`),
];
