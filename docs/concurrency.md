# Concurrency (WS-4): design and spike results

Status: Stage A is the default since 0.5.0: every forked process is its own wasm instance,
and they run concurrently. `NanoVM.create({ fork: "serialized" })` (or
`NANO_FORK=serialized`) keeps the old model, one guest process at a time, which needs less
memory. This page records the measurements that gated the change, the design, and what the
implementation does today.

## Stage A today

| | `fork: "serialized"` | instances (default) |
|---|---|---|
| `yes \| head -1` | never terminates | 0.3 s, prints `y` |
| fork+exec ×50 (`/bin/true` in a loop) | 6.5 s | 0.4 s |
| `seq 1 2000 \| grep 7 \| wc -l`, a 1 MB pipe, `cmd &` + `wait`, `kill` of a running child | n/a or serialized | concurrent |
| shipped-host suite | 26/26 | 26/26 |

In CI, `test/test_concurrency.mjs` runs the cases only concurrency can pass, and the
shipped-host suite runs in both modes.

What it does, in the host (`runners/riscv/host/nanovm.mjs`, `fs-dispatch.mjs`):

- **The process table.** A fork creates a process record with its own instance and memory;
  the host switches `_exports` / `_memory` per process.
- **fork** copies into a new instance what the parent can have written: the image and
  heap, the mmap region, MAP_FIXED mappings and the live stack (`vm_fork_ranges`), and the
  Rust statics except the decoded-block cache, the shadow stack and the terminal grid
  (`vm_fork_skip`). The child starts with an empty block cache. fork+exit+wait takes about
  0.3 ms, fork+exec of BusyBox `true` about 1.2 ms (`bench/sys`, Apple M3 Max, Node 24).
  **vfork** is handled as fork, with the parent waiting until the child execs or exits.
- **The scheduler** runs the processes in turn, each for about 2 ms of 100,000-instruction
  slices, or until it blocks. When every process is blocked, the host sleeps until one of
  them can go on: a host event that may unblock one (terminal input or a resize, an
  injected connection, a bridged program's output or exit, an inotify event, a kill through
  the kernel, a Worker slice finishing), or the earliest deadline of a blocked one (a sleep
  or a poll timeout ends, a timer fires: `vm_wake_in_ms`), and after 50 ms at most.
- **Parking.** Reading an empty pipe that still has a writer, writing a full pipe (64 KiB)
  and `wait4` with a live child all park the request (it stays FS_PENDING). The request is
  retried on the process's next turn. A pending signal interrupts it with EINTR, or restarts
  it under SA_RESTART (`vm_interrupt_pending`).
- **Signals.** Pending signals raised by the host (SIGPIPE, SIGCHLD, a `kill` from another
  process) are delivered before the guest runs again, in both modes. A child's exit leaves a
  zombie for its parent and raises SIGCHLD.

Limits, and what the default switch needs:

- **Kernel objects.** A process holding sockets, epoll, eventfd or timerfd fds still forks
  serialized: that state lives in Rust statics, so a copy would split it between parent and
  child. Forking servers (busybox httpd) work this way. Moving the socket table to a shared
  owner removes the fallback.
- **Memory.** A fork copies only the non-zero 4 KiB pages of those ranges; a fresh
  Memory's untouched pages cost nothing. A child costs the memory its parent had written
  plus about 1.4 MiB RSS (eight children of a small program: +11 MiB). Before the copy was
  limited to the ranges above, the block-cache reset and the terminal grid made that about
  12 MiB per child; copying every used page cost 77.8 MiB each. iOS Safari still needs
  measuring.
- **Threads.** CLONE_VM threads are still cooperative inside one instance (Stage C).

## Today: serialized fork

`clone` without `CLONE_VM` snapshots the parent and runs the child in place:

- the Vm struct, the non-zero pages of the ranges an instance fork copies, and a few Rust
  statics, kept on `_forkStack`
- the child runs on the same wasm instance
- the parent is restored when the child exits: the pages the child made non-zero in its
  ranges, the parent's and the stack area are zeroed, then the parent's pages written back

Consequences:

- **Pipelines run one stage at a time.** `seq 100000 | tail -1` works because the writer
  finishes before the reader starts. `yes | head -1` never terminates: `yes` fills the pipe
  before `head` exists.
- **fork+exec costs about 1.2 ms** (fork+exit+wait about 0.6 ms; `bench/sys`).
- **Guest threads** (`CLONE_VM`) are cooperative on one host thread. Four Node.js
  `worker_threads` finish, in 71.8 s.

## The spike: fork as a new instance

A fork made by creating a new shared `WebAssembly.Memory`, copying the parent's used bytes
(Rust statics, heap/mmap, stack, the Vm struct and host buffers after RAM) and instantiating
the already-compiled module on it. Every Rust static (signal tables, fd tables, mmap free
list, sockets) then becomes per-process. Measured with `nano.min.wasm` on an Apple M3 Max,
Node 24, parent = a BusyBox shell after a few commands:

| | |
|---|---|
| allocate the Memory | ~0 ms (virtual; zero pages are lazy) |
| copy the used bytes | ~7 ms (77.5 MiB) |
| instantiate (module compiled once) | 0.1 ms |
| **fork** | **~7 ms** |
| child resumes at the parent's pc and executes | yes |
| RSS per child, naive full copy | 77.6 MiB (8 children: +621 MiB) |
| virtual size per child | the parent's memory (RAM + ~12 MiB) |

The gate "fork+exec ≤ 1.5× today" is met with margin. Memory needs work before this can be
the default, especially on iOS Safari:

- Most of the 77.5 MiB is the heap/mmap high-water mark, much of it pages the parent never
  touched (still zero).
- 8.5 MiB is the decoded-block cache, which the child can rebuild.

Copying only non-zero pages and starting the child with an empty block cache brings a small
process to a few MiB.

## Stage A design

- **Process table in the host.** NanoVM holds one record per guest process: instance
  exports, memory, Vm pointer, RAM pointer, pid/ppid, state. The run loop's "current
  process" is switched before stepping or servicing a request; existing code reads
  `this._exports` / `this._memory` / `this._vmPtr` through it.
- **fork** (`clone` without `CLONE_VM`) creates the child by copy, as in the spike: non-zero
  pages only and an empty block cache. The child sees `clone` return 0 and the parent the
  child's pid. **vfork** is handled as fork with the parent blocked until the child execs or
  exits (musl's `posix_spawn` reports errors through a pipe, not shared memory).
- **Scheduler.** It round-robins `vm_step` over runnable processes with the existing
  instruction budget. A process blocked in a syscall is parked:
  - a read of an empty pipe that still has a writer
  - a write to a full pipe
  - `wait4` with no exited child
  - `ppoll`/`epoll` with nothing ready
  - stdin
  Its request is retried when what it waits on changes.
- **Pipes are bounded and blocking** (64 KiB). The writer parks when the pipe is full; a
  write after the last reader is gone gets EPIPE/SIGPIPE; the pipe is destroyed on last
  close. `yes | head -1` terminates.
- **Sockets.** The socket table lives in Rust statics, so after a fork-by-copy a socket
  shared by parent and child (a forking server) would diverge. Sockets move to a host-side
  owner shared by every process, or are pinned to the instance that created them with I/O
  forwarded. This is the part of Stage A with the most design risk.
- **Rollout.** The mode was opt-in until the full suite passed under it (81/81 in both
  modes), and became the default in 0.5.0. Serialized fork stays available for
  memory-constrained hosts (`fork: "serialized"`).

## Stage B: parallel processes (the default since 0.8)

Forked processes run in Workers, on several cores, as the spike below designed
(`NanoVM.create({ parallel: false })` or `NANO_PARALLEL=0` turns it off). `runners/riscv/host/vm-worker.mjs` drives
one process's `vm_step` slices on that process's shared memory, through its own instance;
`parallel.mjs` dispatches them:
- the process `run()` started stays on the main thread
- every other runnable process gets a slice in a pooled Worker
- the main thread serves whichever process is ready first (a finished slice, the root, or
  a parked request to retry), and when every process is parked it wakes as soon as a slice
  finishes, not after a fixed tick
- console output travels with each slice
- `host_pipe_state` reads a table refreshed before each slice, under a seqlock (a slice in
  another Worker may be reading it); a pipe the table doesn't list yet reads as open with
  nothing buffered, and the main thread's live recheck decides
- `kill` and a child's SIGCHLD to a running parent wait until no slice is in flight
  (`_quiesce`), since they write into another process's memory; nothing else does

With a single process there are no Workers, and so no overhead. It's off while the in-wasm
terminal grid is on, since `term_feed` runs on the main thread's instance, and on a page that
isn't cross-origin isolated (shared memory can't be posted to a Worker there). If a Worker
can't be spawned, attached or kept alive (a bundle without `vm-worker.mjs`, a CSP), the VM
stops using new ones and runs those processes on the main thread, warning once.

| (Node, M3 Max) | instances | parallel |
|---|---:|---:|
| 2 CPU-bound background jobs | 6.1 s | 2.1 s |
| 4 CPU-bound background jobs | 8.5 s | 2.1 s |
| `seq 60000 \| sed \| grep -v \| wc -l` | 4.9 s | 3.2 s |

Rollout: opt-in in 0.7.0. The soak that made it the default (2026-11-30) was the full strict
suite twice, the concurrency suite 10× and the terminal suite 5× under it, all clean. On
typical shell work it is never more than 5% slower than one thread, and up to 4× faster:

| (Node, M3 Max, median of 3) | instances | parallel |
|---|---:|---:|
| 4 CPU-bound background jobs | 9.1 s | 2.2 s |
| `seq 2000 \| sort -r \| head -1` | 258 ms | 94 ms |
| 100× `echo \| cat` (fork-heavy) | 2.06 s | 1.94 s |
| a byte-at-a-time `while read` consumer | 5.89 s | 6.20 s |

That soak also found a ppoll bug in every mode: a poll on a pipe returned 0 at once, so a
`while read` loop stopped whenever it outran its writer. The concurrency suite runs with
and without Workers (`NANO_PARALLEL=0`), and the browser e2e runs on Chromium, Firefox
and WebKit.

## Stage C: threads on several cores (assessed 2026-11-30, deferred past 1.0)

Stage C would run a process's threads (`clone` with `CLONE_VM`) on several cores at once:
several instances executing concurrently on one memory. Stages A and B never run two
instances on one memory at the same time, which is what makes them cheap. Stage C needs:
- **Per-hart CPU state.** Threads now swap their contexts through the one Vm struct. Each
  hart needs its own registers, budget, fault info and FS request / response block, and the
  host dispatcher needs to know which hart a request came from.
- **Per-hart statics.** The fault flag and sink, the LR/SC reservation, the syscall path
  buffers, and the sleep and `sigwait` state need `#[thread_local]`. The build doesn't enable
  TLS today: the module exports no `__wasm_init_tls` / `__tls_size`.
- **A decoded-block cache safe under concurrent builds and self-modifying-code
  invalidation**, or one cache per hart with cross-hart invalidation epochs.
- **Atomics.** Guest AMOs and LR/SC on wasm atomics; they're plain read-modify-write now,
  atomic only because one hart runs at a time.
- **Locks.** A lock around the Rust-side process tables every hart's syscalls touch:
  sockets, epoll, eventfd, timerfd, signal tables, mmap lists.
- **Futexes** on `memory.atomic.wait32` / `notify` across Workers, with timeouts, BITSET
  and REQUEUE.

What it would buy: Node.js in the VM runs six threads (the main one, V8's platform workers,
libuv), all cooperative today. Native Node on an allocation-heavy script is about 1.3-2×
faster with those threads than with `--single-threaded` (concurrent GC), an upper bound for
Node workloads; typical scripts gain less. BusyBox doesn't use threads.

Decision, as the plan's gate allows: Stage C is a rewrite of the interpreter's state model,
weeks of work with a high risk of data races, for at most ~1.3× on the main workload. 1.0
ships Stages A (concurrent processes, the default) and B (parallel processes, opt-in), with
threads cooperative within a process. Stage C is post-1.0 work, starting with TLS in the build
and per-hart CPU state.

## The Stage B spike: processes in Workers (2026-11-30)

Stage B runs the processes of Stage A (one wasm instance each, on its own shared
`WebAssembly.Memory`) on several cores. The design the spike measured: **Workers execute,
the main thread serves.** A process's `vm_step` slices run in a Worker that has its own
instance on the process's memory. When the guest needs the host (FS_PENDING), the Worker
posts the request and waits; the main thread runs the existing dispatcher against that
memory (it's shared) and answers. Every host structure (VFS, pipes, process table, sockets)
stays on the main thread, single-threaded, as today.

Measurements (`node`: Node 24 on an M3 Max, 16 cores; browsers via Playwright):

| | Node | Firefox | WebKit |
|---|---:|---:|---:|
| host-syscall round trip, `postMessage` | 7.5 µs | 18 µs | 20 µs |
| host-syscall round trip, SAB mailbox (`Atomics.wait` / `waitAsync`) | 7.4 µs | hangs | 24 µs |
| a new Worker + instantiate the compiled module | 16.2 ms | 6.5 ms | 2.8 ms |
| instantiate in a pooled Worker | 0.9 ms | 2.2 ms | 1.5 ms |

Four VMs running a CPU-bound BusyBox loop in four Workers took the same wall time as one
(13.5 s against 14.3 s): guest execution scales with cores.

Host syscalls per workload today, and what a ~20 µs browser round trip would add:

| workload | time | host syscalls | added at 20 µs |
|---|---:|---:|---:|
| Node.js in the VM (`node -e`, 1e6 loop) | 3.0 s | 48 | 0.03% |
| a CPU-bound shell loop | 2.9 s | 4 | 0 |
| 3-stage pipeline (`seq \| grep \| sort \| uniq \| wc`) | 2.6 s | 8,743 | 6.6% (before its stages run in parallel) |
| fork+exec ×100 | 1.0 s | 704 | 1.4%, plus 100 pooled instantiates: 1.23× in all |
| 300 appends to a file in a shell loop | 95 ms | 1,356 | 1.3× |

Gate: fork+exec at most 1.5× today. It passes with **pooled Workers** (a cold Worker per fork
would be 2.6× in Node). Decisions for the implementation:
- Wake the main thread with `postMessage`: a SharedArrayBuffer mailbox hangs on Firefox's
  main thread, and isn't faster where it works.
- Keep a pool of warm Workers; a fork takes one.
- Run a process on the main thread while it's the only runnable one (no round trips at
  all), and move processes to Workers when several are runnable. A process can switch
  between threads at any slice boundary, since its instance memory is shared.
- `console_write` output travels with the slice's completion message, so a process's
  output keeps its order relative to the host-served writes.
- `host_pipe_state` (ppoll / epoll readiness) needs the main thread's pipe state
  synchronously from a Worker: a shared table the main thread updates on every pipe change.

Stage B (instances in Workers) followed Stage A, gated the same way. Stage C (CLONE_VM threads
as Workers sharing a memory) was assessed and deferred past 1.0; see above.
