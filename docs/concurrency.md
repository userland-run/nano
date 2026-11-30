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
- **fork** copies the parent's used memory into a new instance; the decoded-block cache is
  not copied. **vfork** is handled as fork, with the parent waiting until the child execs or
  exits.
- **The scheduler** gives each process one 100,000-instruction slice in turn. When every
  process is parked, it sleeps 1 ms.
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
- **Memory.** A fork copies only the parent's non-zero 4 KiB pages; a fresh Memory's
  untouched pages cost nothing. A forked shell costs about 12.7 MiB RSS (nine live
  processes: +101 MiB). Copying every used page cost 77.8 MiB each (+623 MiB). That is
  workable on desktop; iOS Safari still needs measuring before this becomes the default.
- **Threads.** CLONE_VM threads are still cooperative inside one instance (Stage C).

## Today: serialized fork

`clone` without `CLONE_VM` snapshots the parent and runs the child in place:

- the Vm struct, the used RAM and a few Rust statics, kept on `_forkStack`
- the child runs on the same wasm instance
- the parent is restored when the child exits

Consequences:

- **Pipelines run one stage at a time.** `seq 100000 | tail -1` works because the writer
  finishes before the reader starts. `yes | head -1` never terminates: `yes` fills the pipe
  before `head` exists.
- **fork+exec costs about 130 ms** (50 iterations of `/bin/true` in a shell loop: 6.5 s).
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

Stage B (instances in Workers) and Stage C (CLONE_VM threads as Workers sharing a memory,
with real LR/SC reservations and futexes on `memory.atomic.wait`) follow Stage A, each gated
the same way.
