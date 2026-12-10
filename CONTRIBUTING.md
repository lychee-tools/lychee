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
- The root `LICENSE` and `NOTICE` are the only committed copies. Each publishable workspace copies them in `prepack` and removes them in `postpack` with `scripts/legal-files.mjs`; `check:legal` packs every publishable workspace and verifies that the tarball carries both files unchanged and that no copies remain.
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

1. After a pull request with changesets merges into `main`, the workflow opens or updates a **Version Packages** pull request. It bumps each package version, bumps internal dependents of a bumped package, updates `CHANGELOG.md`, and deletes the consumed changesets.
2. Merging the Version Packages pull request into `main` makes the workflow build and pack the packages whose version is not yet on npm, publish them publicly, push a `<name>@<version>` tag (for example `@lychee-tools/contract@0.1.1`), and create a GitHub Release for each.

Publishing uses [npm trusted publishing](https://docs.npmjs.com/trusted-publishers) through OIDC with provenance; the repository holds no npm token. Each published package lists this repository and `release.yml` as its trusted publisher on npmjs.com, and only the `publish` job holds `id-token: write`.

## Collaboration

[AGENTS.md](AGENTS.md) states the repository's documentation, code, and review principles. They apply to human and agent contributors alike.

## License

By contributing, you agree that your contributions are licensed under the [Apache License 2.0](LICENSE).
