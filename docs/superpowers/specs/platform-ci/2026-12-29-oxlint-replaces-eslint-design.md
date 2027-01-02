# Oxlint replaces ESLint

Status: approved 2026-12-29.

## Why

Linting is one of the larger compute costs in local agent work and CI, yet ESLint enforces only two rules here.

| | ESLint | Oxlint 1.100.0, same rules |
|---|---|---|
| `apps/api` | 135.5 s, 252 CPU-s | 3.7-3.8 s, 9 CPU-s |
| `apps/web` | 44.0 s, 84 CPU-s | 1.4-1.5 s, about 3.5 CPU-s |

Measured on one busy 24-thread Linux machine: one ESLint run, two Oxlint runs. The CI step takes 153-192 s (8 recent runs).

## Goals

- Enforce the same two rules with far less compute: `breeze/no-direct-sqlstate`, and the `@hono/zod-validator` import ban in `apps/api`.
- Remove ESLint, `@typescript-eslint/parser` and every ESLint suppression comment.
- Start linting `apps/portal` and `packages/shared`. Both have a config but no `lint` script, so neither is linted today.

## Non-goals

- New lint rules. Oxlint's default rules are turned off.
- Replacing `astro check`, or removing TypeScript 5. Those are separate projects.
- A faster Lint job overall. Most of its 14-17 minutes is shell and contract tests.

This must not end with a green lint run that checks nothing.

## Approaches

- **A. One root config, one root run (chosen).** Least configuration, and it covers portal and shared. It gives up per-package `lint` scripts and Turbo caching, which matter little at these speeds.
- **B. A config and script per package.** Closest to today, but keeps 8 configs.
- **C. Oxlint for the import ban only, with our own script for the SQLSTATE rule.** Avoids the alpha plugin API, but we would maintain file discovery, suppression comments and reporting.

## Design

### PR 1: the swap

- **Config:** a root `.oxlintrc.json` replaces the 8 `eslint.config.js` files. It turns off default rules, loads the custom rule as a JS plugin, and keeps today's exemptions: `packages/shared/src/utils/pgErrors.ts` for the SQLSTATE rule; API test files and `apps/api/src/lib/validation.ts` for the import ban.
- **Command:** a root `lint:oxlint` script runs Oxlint once over the 8 `src` folders: api, web, portal, the three m365 executors, `packages/shared` and `ee/workspace`. `pnpm lint` runs the rule tests, then that script. The per-package `lint` scripts and the Turbo `lint` task go.
- **Rule:** `no-direct-sqlstate.mjs` and its test move from `scripts/eslint/` to `scripts/oxlint/`. The rule logic does not change. Its default export becomes an Oxlint plugin object, and the test uses `RuleTester` from `oxlint/plugins-dev`.
- **Planted-violation test:** runs the real Oxlint binary with the real config on temporary files laid out like the repo. Both rules must fail on a violation, and the exemptions and a suppression comment must pass. This catches a plugin that silently stops loading.
- **`scripts/dev/pre-pr.py`:** runs `lint:oxlint` in full. This replaces the changed-file selection, which only recognises the exact script `eslint src` and would otherwise skip linting without saying so.
- **`.github/scripts/pre-pr.test.mjs`:** accepts the exact Oxlint command in place of `turbo run lint`.
- **Suppressions:** the 15 active `eslint-disable-next-line breeze/no-direct-sqlstate` comments, in 11 API files, become `oxlint-disable-next-line`.
- **Dependencies:** Oxlint is pinned to an exact version. ESLint and its parser are removed, and the ESLint entries leave Dependabot's `linting` group. Oxlint stays out of every group, so each upgrade gets its own PR.
- **Text:** `CONTRIBUTING.md`, the CI step name and `.claude/skills/pre-release-sweep` say Oxlint. The suppression search in `gh-queue`'s `pr-threat-screen.sh` also matches `oxlint-disable`.

### PR 2: the leftover comments

About 115 other `eslint-disable` matches, in about 95 files, name rules that are not enabled, so they suppress nothing. Remove them, and keep any stated reason that still helps a reader as an ordinary comment. This is separate so that PR 1 stays easy to review and revert.

## Risks

- **Oxlint's JS plugin API is alpha and outside semver.** The exact pin, separate upgrade PRs and planted-violation test contain this. The PR description says so plainly.
  JS plugins were previewed on 2025-10-09 and have been [alpha since 2026-03-11](https://oxc.rs/blog/2026-03-11-oxlint-js-plugins-alpha.html), with no published date for a stable release. Oxlint reports passing all 33,006 of ESLint's built-in rule tests. In a trial on 1.100.0 our rule passed the current code and caught the planted violations.
- **Windows contributors may run out of memory.** Oxlint [lists this as unfinished work](https://github.com/oxc-project/oxc/issues/19918) for JS plugins. CI lints on Linux, so it is not affected.
- **Portal and shared may have violations.** A text search found no obvious ones. If more than a few appear, stop and ask before widening the PR.
- **#15689 edits some of the same files** (`apps/api/package.json`, `ci.yml`, `CONTRIBUTING.md`, `pre-pr.py`, the lockfile). Neither PR needs the other; whichever lands second rebases.

## Proposal and rollout

Open a new issue for this change, referencing #13668, and link it from there. The issue and PR lead with the timings above, state how they were measured, and name the alpha risk. The user sees the text before it is posted. Work starts without waiting for a maintainer's reply. Both PRs are undone by reverting them.

## Verification

- `pnpm lint` passes on the current code, and the planted-violation test fails if the plugin is removed from the config.
- `scripts/dev/test_pre_pr.py`, `.github/scripts/pre-pr.test.mjs` and `pnpm pre-pr` pass.
- No ESLint package remains in the root dependencies. After PR 2, no `eslint-disable` comments remain in source.
- Before and after timings go in the PR.

## Left to the builder

- Test layout and the exact config syntax.
- Whether CI's changed-path rules already send a change to `.oxlintrc.json` through the Lint job; add it if not.
