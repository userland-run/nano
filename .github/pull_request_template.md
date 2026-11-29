<!-- See CONTRIBUTING.md. -->

**What and why**

**Checklist**
- [ ] Tests: a bug fix has a test that fails without it; new behavior is covered (docs/testing.md)
- [ ] `bash test/run_tests.sh --strict` passes locally (or explain what you couldn't run)
- [ ] Known divergences from Linux/Node/WASI are registered, not hidden (CONTRIBUTING.md)
- [ ] Generated files regenerated (Vm layout, `docs/host-api.md`, syscall manifest, types)
- [ ] A `Vm` struct / import / export change bumps `VM_ABI_VERSION` (docs/stability.md)
- [ ] `CHANGELOG.md` has an `[Unreleased]` line for anything users or embedders notice
