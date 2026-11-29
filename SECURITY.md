# Security policy

## Reporting a vulnerability

Please report vulnerabilities **privately** through GitHub's private vulnerability reporting:
the **Security** tab of this repository → **Report a vulnerability**. Don't open a public
issue for a security problem.

Include what is affected (tier, API, version or commit), the steps or a minimal program
that reproduces the problem, and the impact you see. You'll get an acknowledgement, and the
fix is coordinated with you before anything is published. Fixed vulnerabilities are listed
under **Security** in the [CHANGELOG](CHANGELOG.md).

## What counts

The guarantees each tier makes, and the ones it explicitly doesn't, are in
[docs/trust-model.md](docs/trust-model.md). A way around a stated guarantee is a
vulnerability. Examples:

- a guest program in the RISC-V emulator that reads or writes memory outside its RAM, or
  crashes the host
- a Boa script, or a wasm32-wasip1 program, that reaches anything its kernel capabilities
  don't grant
- a bus client that escapes its fs scopes, signal reach or network allowlist
- a snapshot, archive or request that corrupts host memory when loaded

Behavior the trust model states as unprotected is not a vulnerability: nodert running
trusted code on the host engine, or a RISC-V guest seeing the whole VFS it was given.

## Supported versions

Security fixes go into the latest release. Before 1.0, that means the newest 0.x minor.
