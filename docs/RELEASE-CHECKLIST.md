# ForgeX release gate

A successful build alone is not a stable release. The package and task-eval workflows are required for the exact release commit.

## Before tagging

- Freeze features; use a release branch and PR. Require all build+typecheck+test, npm tarball smoke, OS sandbox, Rust executor, desktop installer and task-eval checks on main. Configure branch protection in repository Settings; do not bypass failures.
- Treat determinism as a release gate: `build-test` runs `pnpm test:all` (unit parallel + integration serial, retries disabled) on Linux, Windows and macOS. A known flake blocks the release; do not re-run until green or add retries. See [TESTING.md](TESTING.md).
- Confirm root, CLI, CLI version constant, desktop manifest and tag agree. Use Node.js >=22.13.0.
- Check the release version is not already published: `npm view forgex-agent@<version> version --registry=https://registry.npmjs.org/`.
- Review dependency advisories, licenses, secrets and security boundaries. Do not advertise Windows SRT Alpha, macOS local DevOps, SSH as an OS sandbox, or worktree as process isolation.
- Run real-model evaluation against a pinned trusted fixture/repository and record model, commit, repeated success rate, false completions, token usage, and failures. Never use mock-only numbers to claim model quality.
- Perform clean-machine manual desktop acceptance: first launch, configuration, chat, approval/rejection, task cancellation/recovery, SSH host-key confirmation, shutdown, uninstall and reinstall. CI installer startup is not full UI acceptance.
- Update website changelog and release notes with behavior changes, supported platforms, known limitations and upgrade instructions.

## Build and draft

After the PR is merged and the exact main commit passes all gates, create a matching `v<version>` tag. The package workflow runs build/tests, install smoke, sandbox checks, desktop installer and task evaluation for the tag. Only if all succeed does it create a **draft** GitHub Release with the Windows installer, npm tarball and SHA256SUMS.txt. Existing releases are never silently overwritten.

The Rust executor CI builds and tests a native binary for each supported platform and the package workflow attaches the platform tarballs (`forgex-executor-<platform>-<arch>-<version>.tgz`) to the draft release. The main `forgex-agent` npm package declares only executor packages that were staged with the same version as `optionalDependencies`; npm installs only the matching platform. In a partial release, unstaged Linux/macOS packages are not requested, and ForgeX 1.0.5+ uses its bounded Node runner to start the real Bubblewrap/Seatbelt backend when no Rust executor is found. The backend must still pass its real probe; the executor provides resource limits, not OS isolation.

## Explicit publication

Review the draft, confirm checksums and verify the npm tarballs locally. Publish the **same verified tarballs**, not a fresh unverified rebuild, **platform executor packages first and the main package last** (the main package's `optionalDependencies` point at those exact versions):

```sh
for id in linux-x64 linux-arm64 darwin-x64 darwin-arm64 win32-x64; do
  npm publish "./forgex-executor-$id-<version>.tgz" --access public --registry=https://registry.npmjs.org/
done
npm publish ./forgex-agent-<version>.tgz --access public --tag next --registry=https://registry.npmjs.org/
```

If all platform subpackages are staged under `dist-npm-executor/`, `pnpm publish:npm` performs the same ordering. For a partial platform release, use `pnpm publish:npm -- --allow-missing-platforms`; it publishes only matching staged executor packages and then the main package. `--executor-only` publishes only the executor packages.

Use `next` for beta/RC; move `latest` only after verification (or publish with `--tag latest` for an explicitly approved stable release). Configure npm trusted publishing/2FA before automating public publication. Do not put tokens in the repository.

Publish the reviewed GitHub draft with the appropriate pre-release flag, verify downloads and checksums from the website, and smoke-test the published npm version in a clean prefix. If broken, stop promotion, deprecate the affected npm version with a clear explanation, and release a new patch; never overwrite a published version.

## Security

Report vulnerabilities privately using GitHub private vulnerability reporting if enabled, otherwise contact the maintainer privately before opening a public issue. See [SECURITY.md](SECURITY.md). Use environment variables for secrets in high-compliance deployments; local credential files are plaintext. Native Windows SRT is Alpha and remote SSH execution is not isolated by the local sandbox.
