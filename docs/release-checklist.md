# Release checklist

Releases are cut from `main` by pushing a semver tag. `.github/workflows/release.yml` does
the rest:

1. It runs the full test matrix on the tagged commit.
2. It builds and checks the assets, attests their provenance and creates the GitHub
   Release.
3. It publishes the npm package.

## Before the tag

- [ ] `main` is green in CI, and the nightly fuzz has found no new crash.
- [ ] `CHANGELOG.md`'s `## [Unreleased]` section describes the release. Breaking changes
      come first, as [docs/stability.md](stability.md) defines them.
- [ ] A changed `Vm` struct layout, import or export means `VM_ABI_VERSION` was bumped and
      the deprecations table in docs/stability.md is current.
- [ ] Optional dry run: **Actions → release → Run workflow** on `main` runs the tests and
      builds `dist/` without publishing.

## Cut it

```bash
node tools/version.mjs set 0.4.0              # Cargo.toml, Cargo.lock, package.json,
                                              # package-lock.json; CHANGELOG [Unreleased] → [0.4.0]
git commit -am "Release 0.4.0"
git tag -s v0.4.0 -m "NanoVM 0.4.0"            # a signed, annotated tag
git push origin main v0.4.0
```

A prerelease (`0.4.0-rc.1`) works the same way. It's marked as a prerelease on GitHub and
published under npm's `next` dist-tag.

## What the workflow checks and ships

- The tag equals `v<version>`. Every version source agrees, and CHANGELOG.md has the
  version's section (`node tools/version.mjs check --tag`).
- Assets:
  - `nano.min.wasm`, `nano.trace.wasm`, `nano.busybox.wasm`, `boa.wasm`
  - `nano-syscalls.json`, and `vm-layout.mjs` (the Vm struct offsets, for tools that drive
    `nano.wasm` directly, such as the catalog's conformance runner)
  - the npm tarball `userland-run-nano-<v>.tgz`
  - CycloneDX SBOMs (`nano.cdx.json`, `boa.cdx.json`, `npm.cdx.json`)
  - `busybox-1.36.1-source.tar.gz`: the GPL corresponding source of the embedded BusyBox
    (`build/busybox/`)
  - `SHA256SUMS`
- A build provenance attestation for every asset, Sigstore-signed. Nothing is uploaded to
  a release that already exists.
- npm: `npm publish --provenance`, when the `NPM_TOKEN` secret is set.

## After

- [ ] Verify an asset: `gh attestation verify nano.min.wasm -R userland-run/nano` and
      `sha256sum --check SHA256SUMS`.
- [ ] Bump the dependents (catalog `NANO_VERSION`, sdk, terminal, website) and watch their
      CI on the new version.

## One-time setup

These are repository settings, made once by a maintainer:

- an `NPM_TOKEN` secret, an npm automation token for the `@userland-run` scope, or npm
  trusted publishing configured for this repository
- the `release` environment, with any protection rules wanted (for example a required
  reviewer)
- private vulnerability reporting enabled (Settings → Security), which
  [SECURITY.md](../SECURITY.md) points reporters to
