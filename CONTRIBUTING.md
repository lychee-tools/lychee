# Contributing to Lychee

This document is the single source for developing and verifying the repository.

## Setup

Use Node.js 24 (see `.node-version`) and npm. The repository is an npm workspace (`packages/*`, `services/*`). From the repository root, install dependencies:

```bash
npm ci --include=dev
```

`--include=dev` installs devDependencies even when the environment sets `NODE_ENV=production` or `omit=dev`.

## Verify

From the repository root, run:

```bash
npm run build
npm run check:legal
npm test
npm run typecheck
```

- Run `npm run build` first: workspaces resolve one another through their built `dist` output, and packing includes it.
- `build` and `test` run the matching script in every workspace that defines it; add `--workspace <name>` to target one project, for example `npm test --workspace @lychee-tools/contract`.
- `typecheck` checks every workspace's sources and tests in one pass through the root `tsconfig.json`, with Node.js types. Each workspace's own `tsconfig.json` builds its sources only.
- The root `LICENSE` and `NOTICE` are the only committed copies. Each publishable workspace copies them in `prepack` and removes them in `postpack` with `scripts/legal-files.mjs`; `check:legal` packs every publishable workspace and verifies that the tarball carries both files unchanged and that no copies remain. `node scripts/legal-files.mjs check <directory>` applies the tarball check to every `.tgz` under a directory; the release `pack` job runs it on the tarballs it will publish.
- CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs the same commands on pushes to `main` and on pull requests.

Extend these checks with the project-specific acceptance described in each project's documentation.

## Release

Packages are versioned with [Changesets](https://changesets.dev) and published to npm by [`.github/workflows/release.yml`](.github/workflows/release.yml). Configuration is in [`.changeset/config.json`](.changeset/config.json).

### Add a changeset

A pull request that changes a published package's behavior, types, or documentation adds a changeset. From the repository root, run:

```bash
npx changeset
```

Select the changed packages, choose the bump (`patch`, `minor`, or `major`, following semantic versioning), and write a summary for the changelog. Commit the generated `.changeset/*.md` file with the pull request. A pull request that releases nothing, such as one that changes only tests, CI, or repository documentation, needs no changeset.

`npx changeset status` lists the pending changesets and the resulting bumps.

### How a release happens

1. After a pull request with changesets merges into `main`, the workflow opens or updates a **Version Packages** pull request as the release bot account (see [Release token](#release-token)). It bumps each package version, bumps internal dependents of a bumped package, updates `CHANGELOG.md`, deletes the consumed changesets, and refreshes `package-lock.json` so it records the new versions. The workflow runs `npm run version` (`changeset version`, then `npm install --package-lock-only`).
2. Merging the Version Packages pull request into `main` (it needs the same approval and `verify` check as any pull request) makes the workflow build and pack the packages whose version is not yet on npm, verify that each tarball carries `LICENSE` and `NOTICE`, publish them publicly, push a `<name>@<version>` tag (for example `@lychee-tools/contract@0.1.1`), and create a GitHub Release for each.

Publishing uses [npm trusted publishing](https://docs.npmjs.com/trusted-publishers) through OIDC with provenance; the repository holds no npm token. Each published package lists this repository and `release.yml` as its trusted publisher on npmjs.com, and only the `publish` job holds `id-token: write`.

### Release token

The `version` job authenticates with the repository secret `RELEASE_BOT_TOKEN` instead of `GITHUB_TOKEN`: a pull request or branch pushed with `GITHUB_TOKEN` does not trigger other workflows, so the required `verify` check would never run on the Version Packages pull request. The workflow fails without the secret. The secret holds a [fine-grained personal access token](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens#creating-a-fine-grained-personal-access-token) of a dedicated bot account with:

- Resource owner `lychee-tools` and repository access limited to `lychee-tools/lychee`.
- Repository permissions **Contents: read and write** (commits and the `changeset-release/*` branch) and **Pull requests: read and write** (the Version Packages pull request). Metadata read access is added automatically.
- An expiration date; rotate the secret before it expires.

The bot account is separate from the maintainers' accounts, so a maintainer can approve the pull requests it opens. It needs write access to the repository, and the organization must allow fine-grained tokens (and approve this one if it requires approval). Every other job uses a `GITHUB_TOKEN` with the least permissions it needs.

## Collaboration

[AGENTS.md](AGENTS.md) states the repository's documentation, code, and review principles. They apply to human and agent contributors alike.

## License

By contributing, you agree that your contributions are licensed under the [Apache License 2.0](LICENSE).
