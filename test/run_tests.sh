#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
# Copyright (C) 2026 And The Next GmbH - https://userland.run
# Part of NanoVM; dual-licensed - see LICENSE.md.
# NanoVM comprehensive test runner
# Runs all available test suites and reports results.
#
# Usage: bash test/run_tests.sh [--build] [--verbose] [--devenv] [--strict]
#   --build   Build test ELFs before running (requires cross-compiler)
#   --verbose Pass --verbose to ELF runner for instruction tracing
#   --devenv  Include devenv tool tests (requires bundled WASM from 'make build')
#   --strict  CI mode: a SKIP whose name doesn't match $NANO_ALLOW_SKIP (an ERE
#             over suite names) fails the run, so a suite can't silently stop
#             running because an input (LFS image, wasm build) went missing.
#
# Suite contract: exit 0 = PASS, exit 77 = SKIP (the automake convention; the
# suite prints a "SKIP: <reason>" line), anything else = FAIL. A suite's stdout
# streams through; its stderr is captured and printed only when it fails.

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
# Every harness honours NANOVM_WASM; default to the `make build-minimal` output.
WASM="${NANOVM_WASM:-$PROJECT_ROOT/wasm/nano.wasm}"
export NANOVM_WASM="$WASM"
RUNNER="$SCRIPT_DIR/run.mjs"

BUILD=0
VERBOSE=""
DEVENV=0
STRICT=0
for arg in "$@"; do
    case "$arg" in
        --build)   BUILD=1 ;;
        --verbose) VERBOSE="--verbose" ;;
        --devenv)  DEVENV=1 ;;
        --strict)  STRICT=1 ;;
        *) echo "unknown option: $arg" >&2; exit 2 ;;
    esac
done

EXIT_SKIP=77
SUITE_TIMEOUT="${SUITE_TIMEOUT:-600}"   # seconds per suite; a hang is a FAIL, not a stuck CI job
# Per-program hang guards for the ELF / BusyBox phases (generous: slow CI
# runners and coverage instrumentation; a passing program takes ~1 s).
ELF_TIMEOUT="${ELF_TIMEOUT:-60}"
LOGDIR="$(mktemp -d "${TMPDIR:-/tmp}/nano-tests.XXXXXX")"
trap 'rm -rf "$LOGDIR"' EXIT

# GNU timeout (Linux) or gtimeout (macOS coreutils); without either, suites run unbounded.
if command -v timeout >/dev/null 2>&1; then TIMEOUT_BIN=timeout
elif command -v gtimeout >/dev/null 2>&1; then TIMEOUT_BIN=gtimeout
else TIMEOUT_BIN=""; fi
with_timeout() { local secs="$1"; shift; if [ -n "$TIMEOUT_BIN" ]; then "$TIMEOUT_BIN" "$secs" "$@"; else "$@"; fi; }

PASS=0
FAIL=0
SKIP=0

# For bundled builds (--devenv), the WASM data section is ~137MB.
# Reduce RAM to avoid exceeding the 2GB WASM memory limit.
if [ "$DEVENV" -eq 1 ]; then
    export NANOVM_RAM_MB=1800
fi

GREEN='\033[0;32m'
RED='\033[0;31m'
YELLOW='\033[0;33m'
NC='\033[0m' # No Color

# When RESULTS_NDJSON is set, append one JSON line per assertion so
# tools/harness-ledger-to-results.mjs can map it to a registry feature and
# publish a `node-harness` suite to the userland.run status hub.
json_str() { local v="${1//\\/\\\\}"; printf '%s' "${v//\"/\\\"}"; }
record() { [ -n "${RESULTS_NDJSON:-}" ] && printf '{"name":"%s","status":"%s"}\n' "$(json_str "$1")" "$2" >> "$RESULTS_NDJSON"; return 0; }
SKIPPED_NAMES=()
ok()   { echo -e "  ${GREEN}PASS${NC}: $1"; PASS=$((PASS + 1)); record "$1" passed; }
# fail <name> [detail] — the ledger records <name> only, so feature mapping is stable.
fail() { echo -e "  ${RED}FAIL${NC}: $1${2:+ ($2)}"; FAIL=$((FAIL + 1)); record "$1" failed; }
skip() { echo -e "  ${YELLOW}SKIP${NC}: $1 ($2)"; SKIP=$((SKIP + 1)); SKIPPED_NAMES+=("$1"); record "$1" skipped; }

# show_log <file> [lines] — print the tail of a failed suite's captured stderr.
show_log() {
    local f="$1" n="${2:-40}"
    [ -s "$f" ] || { echo "    (no stderr)"; return 0; }
    echo "    --- stderr (last $n lines) ---"
    tail -n "$n" "$f" | sed 's/^/    | /'
}

# elf_state <path> — "ok" for a real ELF, else why not (a Git LFS checkout
# without `git lfs pull` leaves ~130-byte pointer files in place of the images).
elf_state() {
    local f="$1"
    if [ ! -f "$f" ]; then echo "missing"; return; fi
    if [ "$(head -c 4 "$f" | od -An -tx1 | tr -d ' \n')" = "7f454c46" ]; then echo "ok"; return; fi
    if head -c 40 "$f" | grep -q "git-lfs"; then echo "is a Git LFS pointer (run 'git lfs pull')"; return; fi
    echo "is not an ELF"
}

# run_suite <name> <cmd...> — run one suite under the contract above.
run_suite() {
    local name="$1"; shift
    local out="$LOGDIR/suite.out" err="$LOGDIR/suite.err"
    with_timeout "$SUITE_TIMEOUT" "$@" 2>"$err" | tee "$out"
    local rc=${PIPESTATUS[0]}
    case "$rc" in
        0) ok "$name" ;;
        "$EXIT_SKIP")
            local why
            why="$(grep -m1 -oE 'SKIP[^:]*: .*' "$out" | sed -E 's/^SKIP[^:]*: //')"
            skip "$name" "${why:-suite self-skipped}" ;;
        124) fail "$name" "TIMEOUT ${SUITE_TIMEOUT}s"; show_log "$err" ;;
        *) fail "$name" "exit $rc"; show_log "$err" ;;
    esac
}

# ============================================================
# Phase 0: Prerequisites
# ============================================================

echo "============================================"
echo "  NanoVM Test Suite"
echo "============================================"
echo ""

# The pure-JS phases (MemFS, kernel, nodert, wasm tier, Boa) don't need the
# emulator; without wasm/nano.wasm only the emulator phases SKIP.
HAVE_WASM=0
if [ -f "$WASM" ]; then
    HAVE_WASM=1
    echo "WASM: $WASM ($(wc -c < "$WASM" | tr -d ' ') bytes)"
else
    echo "WASM: $WASM not found - emulator phases will SKIP (run 'make build-minimal')"
fi
echo ""

# ============================================================
# Phase 1: Build test ELFs (optional)
# ============================================================

if [ "$BUILD" -eq 1 ]; then
    echo "--- Building test ELFs ---"
    bash "$SCRIPT_DIR/build_tests.sh"
    echo ""
fi

# ============================================================
# Phase 2: MemFS unit tests (pure JS, no WASM needed)
# ============================================================

echo "--- MemFS Unit Tests ---"
run_suite "MemFS unit tests" node "$SCRIPT_DIR/test_memfs.mjs"
echo ""

# ============================================================
# Phase 2b: Net bridge streaming unit tests (pure JS, no WASM needed)
# ============================================================

echo "--- Net Bridge Unit Tests ---"
run_suite "Net bridge streaming unit tests" node "$SCRIPT_DIR/test_net.mjs"
echo ""

# ============================================================
# Phase 2c: Kernel unit tests (pure JS, no WASM needed)
# ============================================================

echo "--- Dependency rule ---"
# Runners import only kernel/; the kernel imports no runner (cross-tier tests: integration/).
run_suite "dependency rule" node "$PROJECT_ROOT/tools/check-deps.mjs"
echo ""

echo "--- Kernel Unit Tests ---"
for kt in "$PROJECT_ROOT"/kernel/test/test_*.mjs; do
    [ -f "$kt" ] || continue
    kt_name="kernel/$(basename "$kt" .mjs)"
    run_suite "$kt_name" node "$kt"
done
echo ""

# ============================================================
# Phase 2d: nodert host-engine tier (worker + Kernel bus; no VM needed)
# ============================================================

echo "--- nodert Tier (host engine) ---"
NODERT_DIR="$PROJECT_ROOT/runners/node"
if [ -f "$NODERT_DIR/vendor/node-lib/index.json" ]; then
    run_suite "nodert smoke" node "$NODERT_DIR/test/smoke.mjs"
    # Differential vs host Node (pure-JS fidelity); --vm mode is @heavy (needs runners/riscv/images/node)
    run_suite "nodert differential" node "$NODERT_DIR/test/differential.mjs"
    # Event-loop ordering harness (§16.2): phase/callback interleave, byte-exact vs oracle
    run_suite "nodert ordering harness" node "$NODERT_DIR/test/ordering.mjs"
    # Engine selector (§14): vm/nodert/auto policy + ERR_NODERT_UNSUPPORTED fallback + pins
    run_suite "nodert engine selector" node "$NODERT_DIR/test/engine.mjs"
    # K9-browser: host loads the node-lib bundle (disk/brotli + gzip/fetch) → boot from bytes
    run_suite "nodert lib-loader" node "$NODERT_DIR/test/lib-loader.mjs"
    # Cross-tier spawn (nodert → nodert child_process, §12)
    run_suite "nodert cross-tier spawn" node "$NODERT_DIR/test/cross-tier.mjs"
    # Real-tool proof: the actual TypeScript compiler on the host engine.
    # Self-skips if a typescript checkout isn't reachable (heaviest nodert phase).
    run_suite "nodert real-tool: tsc" node "$NODERT_DIR/test/tsc.mjs"
    # Real-app proof: the actual opencode agent CLI (16MB minified ESM) on the
    # host engine. Self-skips if the opencode assets aren't present (terminal/).
    run_suite "nodert real-app: opencode" node "$NODERT_DIR/test/opencode.mjs"
    # Upstream lib/*.js run verbatim (P2 fidelity)
    run_suite "nodert upstream-verbatim" node "$NODERT_DIR/test/upstream.mjs"
    # M1 net loopback + http server/client (§11)
    run_suite "nodert net+http" node "$NODERT_DIR/test/net-http.mjs"
    # Outbound http(s) through the kernel fetch bridge (stubbed host fetch); honest tls/dns/dgram
    run_suite "nodert outbound" node "$NODERT_DIR/test/outbound.mjs"
    run_suite "nodert SIGKILL across tiers" node "$PROJECT_ROOT/integration/signals-across-tiers.mjs"
    run_suite "node → wasm cross-tier" node "$PROJECT_ROOT/integration/node-spawns-wasm.mjs"
    run_suite "CAS ↔ nodert" node "$PROJECT_ROOT/integration/cas-nodert.mjs"
    # /dev/__net__ outbound device → Kernel fetch bridge → LLM bridge (nanoinfer)
    run_suite "nodert LLM bridge" node "$NODERT_DIR/test/llm-bridge.mjs"
    # WASM tier W-1: wasip1 apps as Kernel processes (runners/wasm, UL-SPEC/wasm-tier)
    run_suite "wasm tier" node "$PROJECT_ROOT/runners/wasm/test/wasm.mjs"
    # WASM tier W-3: WASI service runner (wasm module as a svc.* Kernel Service)
    run_suite "WASI service runner" node "$PROJECT_ROOT/runners/wasm/test/wasi-service.mjs"
    # First apps/core artifact: rg --files on wasm32-wasip1 (fd_readdir + wasm-app runner)
    run_suite "wasm-app runner (rg)" node "$PROJECT_ROOT/runners/wasm/test/wasm-app.mjs"
    # WASI p1 surface: pread/pwrite/rename/rmdir/readlink/…, open flags, "/" + cwd preopens
    run_suite "WASI shim syscalls" node "$PROJECT_ROOT/runners/wasm/test/wasi-syscalls.mjs"
    # Seeded fuzz smoke of the untrusted-input parsers (nightly CI: 50x, new seed).
    run_suite "fuzz smoke (JS parsers)" node "$PROJECT_ROOT/test/fuzz/fuzz-smoke.mjs"
    # The emulator itself under random code / ELFs / syscall arguments (needs the wasm).
    run_suite "fuzz smoke (emulator)" node "$PROJECT_ROOT/test/fuzz/vm-fuzz.mjs"
    # Real BusyBox sh exec()s a wasm-app: blocking, bridged stdio (pipes/redirects), exit status
    run_suite "shell → wasm-app execve bridge" node "$PROJECT_ROOT/integration/execve-bridge.mjs"
    # apps/core image + metadata tools on wasm32-wasip1 (catalog wasm-apps)
    run_suite "wasm-app: photon" node "$PROJECT_ROOT/runners/wasm/test/photon.mjs"
    run_suite "wasm-app: exifstrip" node "$PROJECT_ROOT/runners/wasm/test/exifstrip.mjs"
    # The official WebAssembly/wasi-testsuite (wasip1); fetch it with
    # runners/wasm/test/wasi-testsuite-fetch.sh. Known gaps: wasi-testsuite.known
    run_suite "wasi-testsuite (wasip1)" node "$PROJECT_ROOT/runners/wasm/test/wasi-testsuite.mjs"
    # M2 ESM blob-URL loader (§9.2)
    run_suite "nodert ESM loader" node "$NODERT_DIR/test/esm.mjs"
    # M2 worker_threads + fs.watch (§10.3, §6.1)
    run_suite "nodert worker_threads + fs.watch" node "$NODERT_DIR/test/worker-watch.mjs"
    # M3 cross-tier chain (node → sh → node; npm lifecycle showcase §12.3)
    run_suite "nodert cross-tier chain" node "$NODERT_DIR/test/cross-tier-chain.mjs"
    # The REAL §12.3 showcase: live NanoVM (BusyBox) as the vm tier + nodert +
    # shared VFS. Needs wasm/nano.wasm + runners/riscv/images/busybox (skips otherwise).
    BB_IMG_STATE="$(elf_state "$PROJECT_ROOT/runners/riscv/images/busybox")"
    if [ "$HAVE_WASM" -eq 0 ]; then
        skip "real-VM cross-tier + applet difftest" "wasm/nano.wasm not built"
    elif [ "$BB_IMG_STATE" != "ok" ]; then
        skip "real-VM cross-tier + applet difftest" "runners/riscv/images/busybox $BB_IMG_STATE"
    else
        run_suite "nodert ↔ real BusyBox cross-tier" node "$PROJECT_ROOT/integration/vm-cross-tier.mjs"
        # Kernel-native applets difftested byte-for-byte vs BusyBox (UL-SPEC/applets)
        run_suite "kernel-native applets difftest" node "$PROJECT_ROOT/integration/applets-difftest.mjs"
    fi
else
    skip "nodert tier" "vendored node-lib bundle missing - run 'node runners/node/tools/vendor-node-lib.mjs'"
fi
echo ""

# ============================================================
# Phase 3: ELF execution tests
# ============================================================

echo "--- ELF Execution Tests ---"

# run_elf_test <name> <expected stdout substring>
run_elf_test() {
    local name="$1" expected="$2"
    local elf="$SCRIPT_DIR/${name}.elf"
    local err="$LOGDIR/elf.err"

    if [ "$HAVE_WASM" -eq 0 ]; then
        skip "$name" "wasm/nano.wasm not built"
        return
    fi
    if [ ! -f "$elf" ]; then
        skip "$name" "ELF not found - run with --build"
        return
    fi

    local output exit_code
    output=$(with_timeout "$ELF_TIMEOUT" node "$RUNNER" "$elf" $VERBOSE 2>"$err")
    exit_code=$?

    if echo "$output" | grep -q "$expected"; then
        ok "$name"
    elif [ $exit_code -eq 124 ]; then
        fail "$name" "TIMEOUT"
        show_log "$err" 20
    else
        fail "$name" "exit $exit_code, expected: '$expected'"
        echo "$output" | head -5 | sed 's/^/    /'
        show_log "$err" 20
    fi
}

run_elf_test hello           "Hello from NanoVM"
run_elf_test test_suite      "All 10 tests passed"
run_elf_test test_rvc        "All 13 RVC tests passed"
run_elf_test test_memory     "All 12 memory tests passed"
run_elf_test test_syscalls   "All 15 syscall tests passed"
run_elf_test test_float      "All 14 float tests passed"
run_elf_test test_fp_ieee    "All 25 fp-ieee tests passed"
run_elf_test test_bitmanip   "All 27 bitmanip tests passed"

# The official riscv-tests user-level suites (rv64ui/um/ua/uf/ud/uc + Zba/Zbb/
# Zbs/Zicond), built for a Linux user hart; known failures in test/isa/KNOWN_FAILURES.
run_suite "ISA conformance (riscv-tests)" node "$SCRIPT_DIR/isa/run.mjs"
# riscv-arch-test (RV64 IMAFDC, Zba/Zbb/Zbs, Zicond, Zifencei): every signature
# must equal Linux's (test/archtest/expected, from qemu-riscv64).
run_suite "ISA conformance (riscv-arch-test)" node "$SCRIPT_DIR/archtest/run.mjs"

echo ""

# ============================================================
# Phase 4: BusyBox smoke tests (if busybox binary exists)
# ============================================================

echo "--- BusyBox Smoke Tests ---"
BUSYBOX="$PROJECT_ROOT/runners/riscv/images/busybox"
BB_STATE="$(elf_state "$BUSYBOX")"

if [ "$HAVE_WASM" -eq 0 ]; then
    skip "BusyBox smoke tests" "wasm/nano.wasm not built"
elif [ "$BB_STATE" != "ok" ]; then
    skip "BusyBox smoke tests" "runners/riscv/images/busybox $BB_STATE"
else
    run_bb_test() {
        local name="$1" expected="$2" check="$3"
        shift 3
        # remaining args are the command
        local err="$LOGDIR/bb.err"

        local output exit_code
        output=$(with_timeout "$ELF_TIMEOUT" node "$RUNNER" "$BUSYBOX" --cmd "$@" 2>"$err")
        exit_code=$?

        if [ $exit_code -eq 124 ]; then
            fail "busybox $name" "TIMEOUT"; show_log "$err" 20
        elif [ "$check" = "exit0" ]; then
            if [ $exit_code -eq 0 ]; then ok "busybox $name"; else fail "busybox $name" "exit $exit_code"; show_log "$err" 20; fi
        elif [ "$check" = "exitnon0" ]; then
            if [ $exit_code -ne 0 ]; then ok "busybox $name"; else fail "busybox $name" "expected non-zero exit"; fi
        elif echo "$output" | grep -q "$expected"; then
            ok "busybox $name"
        else
            fail "busybox $name" "exit $exit_code, expected: '$expected'"
            echo "$output" | head -5 | sed 's/^/    /'
            show_log "$err" 20
        fi
    }

    # Simple applets (no pipes needed)
    run_bb_test echo       "Hello"       grep   echo Hello
    run_bb_test true       ""            exit0  true
    run_bb_test false      ""            exitnon0 false
    run_bb_test uname      "Linux"       grep   uname -a
    run_bb_test basename   "bar.txt"     grep   basename /foo/bar.txt
    run_bb_test dirname    "/foo"        grep   dirname /foo/bar.txt
    run_bb_test cat        "Hello from"  grep   cat /test/hello.txt
    run_bb_test head       "1"           grep   head -1 /test/nums.txt
    run_bb_test tail       "5"           grep   tail -1 /test/nums.txt
    run_bb_test sort       "1"           grep   sort /test/nums.txt
    run_bb_test id         "uid="        grep   id
    run_bb_test pwd        "/"           grep   pwd
    run_bb_test env        "PATH="       grep   env
    run_bb_test whoami     "root"        grep   whoami
    run_bb_test hostname   "nanovm"      grep   hostname
    run_bb_test printf     "42"          grep   printf '%d\n' 42
    run_bb_test seq        "1"           grep   seq 1 3
    run_bb_test ls         "nums.txt"    grep   ls -la /test
fi

echo ""

# ============================================================
# Phase 4b: Shipped-host tests — real BusyBox through runners/riscv/host/nanovm.mjs
# (fork/exec, pipes, shared fd offsets, path resolution), not the run.mjs harness
# ============================================================

echo "--- Shipped Host (nanovm.mjs) Tests ---"
if [ "$HAVE_WASM" -eq 0 ]; then
    skip "shipped host" "wasm/nano.wasm not built"
elif [ "$BB_STATE" != "ok" ]; then
    skip "shipped host" "runners/riscv/images/busybox $BB_STATE"
else
    run_suite "shipped host" env NANOVM_WASM="$WASM" node "$SCRIPT_DIR/test_nanovm_host.mjs"
    # The same suite with serialized fork (the pre-0.5 default, still an option:
    # docs/concurrency.md), and the cases only concurrent processes can pass.
    run_suite "shipped host (fork: serialized)" env NANOVM_WASM="$WASM" NANO_FORK=serialized node "$SCRIPT_DIR/test_nanovm_host.mjs"
    run_suite "concurrent processes (fork: instances)" env NANOVM_WASM="$WASM" NANO_PARALLEL=0 node "$SCRIPT_DIR/test_concurrency.mjs"
    # The same cases with forked processes in Workers, on several cores (Stage B, the default).
    run_suite "parallel processes (Workers)" env NANOVM_WASM="$WASM" NANO_PARALLEL=1 node "$SCRIPT_DIR/test_concurrency.mjs"
    # The terminal as one device for every process (runners/riscv/host/tty-device.mjs).
    run_suite "terminal (tty)" env NANOVM_WASM="$WASM" node "$SCRIPT_DIR/test_tty.mjs"
    run_suite "terminal (tty, fork: serialized)" env NANOVM_WASM="$WASM" NANO_FORK=serialized node "$SCRIPT_DIR/test_tty.mjs"
    # The VM on a kernel with a second mount (runners/riscv/host/mounted-fs.mjs).
    run_suite "VM sees kernel mounts" env NANOVM_WASM="$WASM" node "$SCRIPT_DIR/test_vm_mounts.mjs"
    # Dynamically linked programs: Alpine's musl userland (test/alpine/fetch.sh).
    run_suite "Alpine (dynamic musl)" node "$SCRIPT_DIR/test_alpine.mjs"
    # Snapshot/restore: RAM + registers + VFS round-trip, warm restore resumes
    run_suite "snapshot/restore" node "$SCRIPT_DIR/test_snapshot.mjs" --vm
    # Syscall differential: freestanding programs on nano vs their real-Linux
    # (qemu-user) transcripts; known gaps are registered in runners/riscv/DIVERGENCES.md
    run_suite "syscall differential vs Linux" node "$SCRIPT_DIR/sysdiff/run.mjs"
fi

echo ""

# ============================================================
# Phase 5: Devenv tool tests (requires bundled WASM + node binary)
# ============================================================

echo "--- Devenv Tool Tests ---"
NODE_BIN="$PROJECT_ROOT/runners/riscv/images/node"

# Devenv tests need: bundled WASM (>1MB) + node binary + --devenv flag
WASM_SIZE=0
[ "$HAVE_WASM" -eq 1 ] && WASM_SIZE=$(wc -c < "$WASM" | tr -d ' ')
HAS_BUNDLED=0
if [ "$DEVENV" -eq 1 ] && [ "$WASM_SIZE" -gt 1000000 ]; then
    HAS_BUNDLED=1
fi

if [ "$HAS_BUNDLED" -eq 0 ]; then
    skip "Devenv tool tests" "no bundled WASM - run 'make build' then use --devenv"
elif [ "$(elf_state "$NODE_BIN")" != "ok" ]; then
    skip "Devenv tool tests" "runners/riscv/images/node $(elf_state "$NODE_BIN")"
else
    # run_devenv <name> <expected ERE> <timeout> <node args...>
    run_devenv() {
        local name="$1" expected="$2" timeout_secs="$3"
        shift 3
        local err="$LOGDIR/devenv.err"

        local output exit_code
        output=$(NANOVM_WASM="$WASM" NANOVM_RAM_MB=1800 with_timeout "$timeout_secs" node "$RUNNER" "$NODE_BIN" --cmd node "$@" 2>"$err")
        exit_code=$?

        if [ $exit_code -eq 124 ]; then
            fail "devenv $name" "TIMEOUT ${timeout_secs}s"
        elif echo "$output" | grep -qE "$expected"; then
            ok "devenv $name"
        else
            fail "devenv $name" "exit $exit_code"
            echo "$output" | tail -3 | sed 's/^/    /'
            show_log "$err" 20
        fi
    }

    # Tier 0: Node.js runtime
    run_devenv "node --version" "^v[0-9]+" 60 --version

    # Tier 1: Tools with direct JS entry points (use lib/ paths, not bin/ shell wrappers)
    run_devenv tsc "Version"    120 /usr/local/lib/node_modules/typescript/lib/tsc.js --version
    run_devenv npm "^[0-9]+\."  180 /usr/local/lib/node_modules/npm/bin/npm-cli.js --version

    # Tier 2: Tools loaded via node -e with absolute paths
    run_devenv "tsc (version)" "^[0-9]+\." 120 \
        -e "const ts=require('/usr/local/lib/node_modules/typescript/lib/typescript.js');console.log(ts.version)"
    run_devenv "eslint (version)" "^[0-9]+\." 180 \
        -e "const e=require('/usr/local/lib/node_modules/eslint');console.log(e.Linter.version)"
    run_devenv "prettier (version)" "^[0-9]+\." 180 \
        -e "const p=require('/usr/local/lib/node_modules/prettier');console.log(p.version)"
fi

echo ""

# ============================================================
# Phase 6: Scripting layer (Boa / boa.wasm)
# ============================================================

echo "--- Scripting Layer (Boa) ---"
BOA_WASM="$PROJECT_ROOT/wasm/boa.wasm"
if [ ! -f "$BOA_WASM" ]; then
    skip "scripting" "wasm/boa.wasm not found (run 'make build-boa')"
else
    run_suite "scripting" node "$PROJECT_ROOT/runners/boa/test/test_boa.mjs" "$BOA_WASM"
    # A Boa script driving the real emulator (fs bridge, nano.run → busybox, caps)
    if [ "$HAVE_WASM" -eq 1 ] && [ "$BB_STATE" = "ok" ]; then
        run_suite "scripting ↔ VM" env BOA_WASM="$BOA_WASM" node "$PROJECT_ROOT/integration/boa-vm.mjs"
    else
        skip "scripting ↔ VM" "needs wasm/nano.wasm + runners/riscv/images/busybox"
    fi
fi

# ============================================================
# Phase 7: Build-feature gate (trace vs plain runtime)
# ============================================================

echo ""
echo "--- Trace Feature Gate ---"
# nano.trace.wasm must report syscalls and nano.min.wasm must not (the release
# artifacts the catalog's conformance gate consumes). Built by build-min/-trace.
run_suite "trace feature gate (min vs trace)" node "$SCRIPT_DIR/test_trace.mjs"

echo ""

# ============================================================
# Summary
# ============================================================

TOTAL=$((PASS + FAIL + SKIP))
echo "============================================"
echo "  Results: $PASS passed, $FAIL failed, $SKIP skipped (${TOTAL} total)"
echo "============================================"

# --strict: every SKIP must be expected (matched by $NANO_ALLOW_SKIP).
UNEXPECTED=0
if [ "$STRICT" -eq 1 ]; then
    for n in ${SKIPPED_NAMES[@]+"${SKIPPED_NAMES[@]}"}; do
        if [ -z "${NANO_ALLOW_SKIP:-}" ] || ! [[ "$n" =~ $NANO_ALLOW_SKIP ]]; then
            echo -e "  ${RED}UNEXPECTED SKIP${NC}: $n"
            UNEXPECTED=$((UNEXPECTED + 1))
        fi
    done
    [ "$UNEXPECTED" -gt 0 ] && echo "  (--strict: allow with NANO_ALLOW_SKIP='<ERE over suite names>')"
fi

if [ $FAIL -gt 0 ] || [ $UNEXPECTED -gt 0 ]; then
    exit 1
fi
