# AGENTS.md

Repository-level collaboration principles and development and verification commands.
Each project keeps its own domain rules, interfaces, and acceptance details in its own documentation; the principles below are stated in full here.

## Principles

### Documentation

- **Organize by project.** Each package (`packages/<name>/`) and service (`services/<name>/`) is a project.
  Its `README.md` is the entry; topic documents sit beside it, and runtime model instructions sit beside the code that uses them.
  Repository-wide notes live at the root. Read a project's contract before changing it.
- **One source per fact.** State each rule or semantic in one place and link to it elsewhere.
- **Document contracts, not inventories.** Describe rules, boundaries, public interfaces, usage, and acceptance.
  Leave file lists, directory structure, and derivable counts to the repository; keep numbers that are part of a contract, such as versions, limits, encodings, and invariants.
- **Keep foundational contracts implementation-independent.** A foundational contract's documentation defines its public protocol without referencing downstream implementations.
  Downstream projects reference the contract, not the reverse.
- **Describe the current state, positively.** History belongs in commits; use a prohibition only when no positive statement fits.

### Code

- **One current contract.** Each package implements and documents only its current contract, without compatibility branches.
  Breaking changes follow semantic versioning, with migration notes in the release notes.
- **Enforce rules in code.** Constraints live in validation and tests.
- **Collaborate through public entries.** Use only the entries declared in a package's `exports`.

### Process

- **Report evidence.** State which checks actually ran, and separate verified results from assumptions.
- **Review before committing.** Keep each commit to one task; stage hunks separately when a file mixes tasks.
  Review the full staged diff for scope, correctness, edge cases, security, and regressions, then fix and re-check before committing.

## Development and verification

Follow [CONTRIBUTING.md](CONTRIBUTING.md) for setup and verification commands, and extend them with the project-specific acceptance in each project's documentation.
