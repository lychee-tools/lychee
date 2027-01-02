# Contributing to Lychee

This document is the single source for developing and verifying the repository.

## Setup

Use Node.js 24 (see `.node-version`) and npm. The repository is an npm workspace (`packages/*`, `services/*`). From the repository root, install dependencies:

```bash
npm ci --include=dev
```

`--include=dev` installs devDependencies even when the environment sets `NODE_ENV=production` or `omit=dev`.

Runner's `fs-ext` dependency compiles a native binding at install time, so install needs Python and a C++ compiler. npm 12 runs a dependency's install script only when `allowScripts` in the root `package.json` approves it. The root approves `fs-ext` by name rather than by version: `allowScripts` accepts only exact versions or a bare name, and Dependabot bumps `fs-ext` without editing the field. The approval covers only that package's install script.

The root explicitly denies `protobufjs`'s postinstall script. It only warns about dependency version ranges; it does not prepare any runtime files.

## Verify

From the repository root, run:

```bash
npm run build
npm run check:legal
npm run check:peers
npm run check:release
npm test
npm run typecheck
npm run lint
npm run test:examples
```

- Run `npm run build` first: workspaces resolve one another through their built `dist` output, and packing includes it.
- `build` and `test` run the matching script in every workspace that defines it; add `--workspace <name>` to target one project, for example `npm test --workspace @lychee-tools/contract`.
- `typecheck` checks workspace sources, tests, and the [examples](examples/README.md) through the root `tsconfig.json`. Each workspace's own `tsconfig.json` builds its sources only.
- The root `LICENSE` and `NOTICE` are the only committed copies. Each publishable workspace copies them in `prepack` and removes them in `postpack` with `scripts/legal-files.mjs`; `check:legal` packs every publishable workspace and verifies that the tarball carries both files unchanged and that no copies remain. `node scripts/legal-files.mjs check <directory>` applies the tarball check to every `.tgz` under a directory; the release `pack` job runs it on the tarballs it will publish.
- `check:peers` verifies that each workspace declares its peers as devDependencies for testing. A ranged devDependency must match the peer range; an exact devDependency `1.2.3` requires peer range `^1.2.3`. This checks declarations, not which version npm installs. A peer belongs to a shared protocol or host; TypeBox can be installed as an internal implementation dependency, not a peer.
- `check:release` runs the locked release tooling offline in temporary workspaces to verify the [internal dependency range policy](#internal-dependency-ranges).
- `lint` runs ESLint on every TypeScript source. In `packages/runner` it also enforces that imports stay inside the package, npm packages, or Node built-ins, and that identities are named by kind (`runId`, not `id`).
- `test:examples` builds and packs every publishable workspace at its checked-out version. It runs the standalone example in a fresh project with only the Contract tarball. In a separate fresh consumer it installs all tarballs with strict peer checking, builds the native `fs-ext` binding, and typechecks the examples and every published entry's declarations with strict TypeScript (`NodeNext`, `skipLibCheck: false`). It verifies that no TypeBox declarations are needed and no packed package declares a TypeBox peer, then runs the Runner examples and validates their records against Runner's packed JSON Schemas. On the Version Packages pull request this same check exercises the new versions and peer ranges. See the [examples README](examples/README.md) for what the examples cover.
- CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs the same commands on pushes to `main` and on pull requests.

Extend these checks with the project-specific acceptance described in each project's documentation.

## Dependency updates

[`.github/dependabot.yml`](.github/dependabot.yml) opens weekly pull requests: one for the minor and patch updates of npm dependencies, one for those of GitHub Actions, and one for each major update. `versioning-strategy: increase` raises each declared range to the new release, so the lockfile and the range floors move together. The config's comments give the reason for each ignored dependency.

Dependabot does not read `peerDependencies`, so it never moves a peer floor. `check:peers` fails a pull request in which the tested devDependency and the peer floor differ; a maintainer then raises the peer range to match, on the Dependabot branch.

Release policy for these pull requests:

- Updates of devDependencies, of the lockfile alone, and of GitHub Actions change nothing consumers install and need no changeset.
- An update that changes a published package's `dependencies` or `peerDependencies` changes what consumers install, so a maintainer adds a changeset to the Dependabot branch before merging. Use `patch` for a raised dependency floor and `minor` for a raised peer floor, with the migration note described in [Add a changeset](#add-a-changeset).

## Release

Packages are versioned with [Changesets](https://changesets.dev) and published to npm by [`.github/workflows/release.yml`](.github/workflows/release.yml). Configuration is in [`.changeset/config.json`](.changeset/config.json).

### Add a changeset

A pull request that changes a published package's behavior, types, or documentation adds a changeset. From the repository root, run:

```bash
npx changeset
```

Select the changed packages, choose the bump (`patch`, `minor`, or `major`, following semantic versioning), and write a summary for the changelog. Commit the generated `.changeset/*.md` file with the pull request. A pull request that releases nothing, such as one that changes only tests, CI, or repository documentation, needs no changeset.

Before 1.0.0, breaking changes use a minor version bump and must include explicit migration notes.

`npx changeset status` lists the pending changesets and the resulting bumps.

A change that adds a peer dependency or raises its floor is a `minor` or `major` change with migration notes in the changeset text.

### Internal dependency ranges

When workspaces release together, Changesets keeps internal peer ranges that still admit the new version. For other internal ranges (`dependencies`, `devDependencies`, and `optionalDependencies`), Changesets keeps the range for a compatible patch but can raise the floor on a minor or major release. An in-range dependency release doesn't by itself release the dependent.

When the new version falls outside a declared range, Changesets rewrites it. By default, an out-of-range published dependency triggers a dependent patch if the dependent has no changeset; a dev-only dependency can update without publishing the dependent. When planning an internal release that will raise a peer floor, add a changeset for each affected dependent with the appropriate minor or major bump and migration notes rather than relying on that automatic patch.

If a dependent starts requiring a higher minimum that is still inside its current peer range, release the dependency first. Then raise the dependent's peer and matching dev range explicitly, refresh `package-lock.json`, and add its changeset. This lets CI install the required version before it runs the version command.

Keeping compatible peer ranges relies on an experimental Changesets option that may change even in a patch release. Run `npm run check:release` when upgrading Changesets and review the generated ranges: for example, an in-range minor can raise a matching dev range while leaving the peer unchanged, which `check:peers` will flag.

### How a release happens

1. After a pull request with changesets merges into `main`, the workflow opens or updates a **Version Packages** pull request as the release bot account (see [Release token](#release-token)). It applies the version bumps and [internal dependency range policy](#internal-dependency-ranges), updates `CHANGELOG.md`, deletes the consumed changesets, and refreshes `package-lock.json`. The workflow runs `npm run version`.
2. Merging the Version Packages pull request into `main` (it needs the same approval and `verify` check as any pull request) makes the workflow build and pack the packages whose version is not yet on npm, verify that each tarball carries `LICENSE` and `NOTICE`, publish them publicly, push a `<name>@<version>` tag (for example `@lychee-tools/contract@0.1.1`), and create a GitHub Release for each.

A package listed in `ignore` in [`.changeset/config.json`](.changeset/config.json) is neither versioned nor published; its dependency ranges on other workspaces still follow their bumps.

Publishing uses [npm trusted publishing](https://docs.npmjs.com/trusted-publishers) through OIDC with provenance; the repository holds no npm token. Each published package lists this repository and `release.yml` as its trusted publisher on npmjs.com, and only the `publish` job holds `id-token: write`.

### Publish a new package for the first time

npm accepts a trusted publisher only for a package that already exists, so a new package's first version is published by hand. Until then, `release.yml` would try to publish it and fail, so the package waits in `ignore`:

1. Add the package at its first version (for example `0.1.0`) and list its name in `ignore` in `.changeset/config.json`. Its pull requests need no changeset.
2. From a clean checkout of `main`, run `npm ci --include=dev`, `npm run build`, then `npm publish --workspace <name> --access public`. This needs an npm login with two-factor authentication. `prepack` adds `LICENSE` and `NOTICE`.
3. On npmjs.com, add the trusted publisher for the package: repository `lychee-tools/lychee`, workflow `release.yml`, no environment.
4. Tag the published commit `<name>@<version>` and create the matching GitHub Release.
5. Open a pull request that removes the name from `ignore`. Later releases follow [How a release happens](#how-a-release-happens).

### Release token

The `version` job authenticates with the repository secret `RELEASE_BOT_TOKEN` instead of `GITHUB_TOKEN`: a pull request or branch pushed with `GITHUB_TOKEN` does not trigger other workflows, so the required `verify` check would never run on the Version Packages pull request. The workflow fails without the secret. The secret holds a [fine-grained personal access token](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens#creating-a-fine-grained-personal-access-token) of a dedicated bot account with:

- Resource owner `lychee-tools` and repository access limited to `lychee-tools/lychee`.
- Repository permissions **Contents: read and write** (commits and the `changeset-release/*` branch) and **Pull requests: read and write** (the Version Packages pull request). Metadata read access is added automatically.
- An expiration date; rotate the secret before it expires.

The bot account is separate from the maintainers' accounts, so a maintainer can approve the pull requests it opens. It needs write access to the repository, and the organization must allow fine-grained tokens (and approve this one if it requires approval). Every other job uses a `GITHUB_TOKEN` with the least permissions it needs.

## Collaboration

[AGENTS.md](AGENTS.md) states the repository's documentation, code, and review principles. They apply to human and agent contributors alike.

Report a vulnerability privately, as the [organization security policy](https://github.com/lychee-tools/.github/blob/main/SECURITY.md) describes, and not in a public issue.

## License

By contributing, you agree that your contributions are licensed under the [Apache License 2.0](LICENSE).
