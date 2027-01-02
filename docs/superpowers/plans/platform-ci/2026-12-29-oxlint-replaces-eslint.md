# Oxlint Replaces ESLint Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Enforce the same two lint rules with Oxlint in one root run, remove ESLint, then remove the leftover `eslint-disable` comments.

**Architecture:** One `.oxlintrc.json` and one root script, `lint:oxlint`, replace eight ESLint configs and the Turbo `lint` task. The custom rule keeps its logic and becomes an Oxlint JS plugin. PR 1 (Tasks 1-3) is the swap; PR 2 (Task 4) only touches comments.

**Tech Stack:** Oxlint 1.99.0, Node 22 test runner, Python `unittest`, pnpm 10.

**Spec:** `docs/superpowers/specs/platform-ci/2026-12-29-oxlint-replaces-eslint-design.md`

## Global Constraints

- Pin `"oxlint": "1.99.0"` exactly. `minimumReleaseAge` is 4320 minutes, so 1.100.0 (published 2026-12-28 10:09 UTC) cannot be installed until 2026-12-31. Both versions passed the same trial. Do not add an age exclusion.
- Only two rules are active: `breeze/no-direct-sqlstate` and `no-restricted-imports` for `@hono/zod-validator`. Turn on nothing else.
- Rule logic and rule test cases do not change.
- Do not wait for PR #15689. Whichever lands second rebases (`ci.yml`, `CONTRIBUTING.md`, `apps/api/package.json`, `pre-pr.py`, lockfile).
- No emoji in the issue or PRs. Show the user the issue text and the #13668 comment before posting.
- Commit trailer: `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`.

## Review Focus

1. **A linted folder is renamed or mistyped.** Oxlint exits 0 for a folder that does not exist (seen in the trial), so linting would stop silently. Expected: a test fails. Task 1.
2. **An Oxlint upgrade stops running the custom rule.** Expected: the planted-violation test fails. Task 1.
3. **An exemption grows or shrinks** (`pgErrors.ts`, `lib/validation.ts`, API test files). Expected: the planted test covers both sides. Task 1.
4. **Lint fails during `pnpm pre-pr`.** Expected: the run exits 1 and the type checks still run. Task 2.
5. **A later CI step relied on the package builds that `turbo run lint` triggered.** Only `pnpm test:dev-scripts` follows it, and its files import no workspace package. Expected: it passes with no `dist` folders. Task 3.

---

### Task 1: Oxlint enforces both rules

**Files:**
- Create: `.oxlintrc.json`, `scripts/oxlint/oxlint-config.test.mjs`
- Move: `scripts/eslint/no-direct-sqlstate.mjs` and `.test.mjs` to `scripts/oxlint/`
- Modify: `package.json`, `pnpm-lock.yaml`, `turbo.json`, `apps/{api,web,m365-graph-read-executor,m365-graph-actions-executor,m365-communications-executor}/package.json`, `ee/workspace/package.json`, and the 11 API files listed by `git grep -l 'eslint-disable-next-line breeze/no-direct-sqlstate' -- apps`
- Delete: `eslint.config.js` in `apps/{api,web,portal,m365-graph-read-executor,m365-graph-actions-executor,m365-communications-executor}`, `packages/shared`, `ee/workspace`

**Interfaces:**
- Produces: root scripts, used by Tasks 2 and 3:
  - `lint:oxlint`: `oxlint apps/api/src apps/web/src apps/portal/src apps/m365-graph-read-executor/src apps/m365-graph-actions-executor/src apps/m365-communications-executor/src packages/shared/src ee/workspace/src`
  - `lint`: `node --test scripts/oxlint/no-direct-sqlstate.test.mjs scripts/oxlint/oxlint-config.test.mjs && pnpm lint:oxlint`

- [ ] **Step 1: Swap the packages.** In root `devDependencies`, remove `eslint` and `@typescript-eslint/parser` and add `"oxlint": "1.99.0"`. Run `pnpm install`. Expected: success, and the lockfile gains `oxlint` and its platform packages.

- [ ] **Step 2: Move the rule and its test** with `git mv`. In the test, replace the `eslint` and `@typescript-eslint/parser` imports with:

```js
import { RuleTester } from 'oxlint/plugins-dev';
// and
new RuleTester({ languageOptions: { parserOptions: { lang: 'ts' } } })
```

- [ ] **Step 3: Write `scripts/oxlint/oxlint-config.test.mjs`.** Use the installed `node_modules/.bin/oxlint` and the real config: copy `.oxlintrc.json` and `scripts/oxlint/*.mjs` into a temporary folder, write the files below at repo-like paths, run Oxlint there with `--format=json`, and remove the folder afterwards.

| Test | File | Expected |
|---|---|---|
| `bans the direct validator import` | `apps/api/src/a.ts` | `no-restricted-imports`, exit 1 |
| `bans direct SQLSTATE reads in every linted folder` | `<folder>/a.ts` for each folder in `lint:oxlint` | one `no-direct-sqlstate` per folder, exit 1 |
| `keeps the exemptions` | import in `apps/api/src/a.test.ts`, `apps/api/src/lib/validation.ts` and `apps/web/src/a.ts`; SQLSTATE read in `packages/shared/src/utils/pgErrors.ts` | no findings, exit 0 |
| `honours a suppression comment` | SQLSTATE read under `// oxlint-disable-next-line breeze/no-direct-sqlstate` | no findings, exit 0 |
| `every linted folder exists` | folders parsed from `lint:oxlint` in the real `package.json` | `existsSync` is true for each, and there are 8 |

Violations to plant:

```ts
import { zValidator } from '@hono/zod-validator'; export const x = zValidator;
export const y = (e: { code?: string }) => e.code === '23505';
```

- [ ] **Step 4: Run** `node --test scripts/oxlint/oxlint-config.test.mjs`. Expected: FAIL, `.oxlintrc.json` does not exist.

- [ ] **Step 5: Export the rule as a plugin.** Keep the named export `noDirectSqlstate` and replace the default export with:

```js
export default { meta: { name: 'breeze' }, rules: { 'no-direct-sqlstate': noDirectSqlstate } };
```

- [ ] **Step 6: Create `.oxlintrc.json`** (this exact file passed the trial):

```json
{
  "$schema": "./node_modules/oxlint/configuration_schema.json",
  "plugins": ["eslint"],
  "categories": { "correctness": "off" },
  "jsPlugins": ["./scripts/oxlint/no-direct-sqlstate.mjs"],
  "rules": { "breeze/no-direct-sqlstate": "error" },
  "overrides": [
    {
      "files": ["packages/shared/src/utils/pgErrors.ts"],
      "rules": { "breeze/no-direct-sqlstate": "off" }
    },
    {
      "files": ["apps/api/src/**/*.ts"],
      "excludeFiles": ["apps/api/src/**/*.test.ts", "apps/api/src/lib/validation.ts"],
      "rules": {
        "no-restricted-imports": ["error", {
          "paths": [{ "name": "@hono/zod-validator", "message": "Import zValidator from src/lib/validation instead." }]
        }]
      }
    }
  ]
}
```

- [ ] **Step 7: Switch the scripts.** Add the two root scripts from Interfaces. Remove the six per-package `"lint": "eslint src"` scripts, the Turbo `lint` task and the eight `eslint.config.js` files.

- [ ] **Step 8: Rename the 15 active comments** in those 11 API files from `eslint-disable-next-line` to `oxlint-disable-next-line`. Keep each reason.

- [ ] **Step 9: Run** `pnpm lint`. Expected: all tests pass, Oxlint prints no findings, exit 0. Then remove one of the 15 comments, confirm `pnpm lint:oxlint` exits 1 on that line, and restore it.

- [ ] **Step 10: Commit** `build: replace ESLint with Oxlint`.

### Task 2: `pnpm pre-pr` runs the full Oxlint check

**Files:**
- Modify: `scripts/dev/pre-pr.py`, `.github/scripts/pre-pr.test.mjs:11`
- Test: `scripts/dev/test_pre_pr.py`

**Interfaces:**
- Consumes: `lint:oxlint` from Task 1.
- Produces: `check("oxlint", ROOT, ["pnpm", "lint:oxlint"])`, called once in every `main()` run, before the contract pool.

- [ ] **Step 1: Update the Python tests.** Delete `test_lint_selection` and `test_lint_batches_cover_large_renames_once`, plus the `TemporaryDirectory` import if unused. Rename `test_changed_file_lint_fails_the_run_without_skipping_typecheck` to `test_lint_failure_does_not_skip_typecheck` and assert:

```python
self.assertEqual(lint.args, ("oxlint", pre_pr.ROOT, ["pnpm", "lint:oxlint"]))
self.assertEqual(types.args[0], "typecheck apps/api")
```

In `test_heap_for_each_typecheck`, expect 4 calls and apply the `NODE_OPTIONS` assertions to `call_args_list[1:]`. In `test_missing_go_lint_reported_after_summary` and `test_long_contracts_run_after_the_pool`, patch `check` to return `True` so neither starts a real lint.

- [ ] **Step 2: Run** `python3 scripts/dev/test_pre_pr.py`. Expected: FAIL in the lint and heap tests.

- [ ] **Step 3: Update `pre-pr.py`.** Delete `lint_files` and the batch loop in `main()`, and add the call from Interfaces. In `CONTRACTS`, replace the `scripts/eslint/` entry with the two `scripts/oxlint/` test files. The module docstring says static checks cover changed packages; say that lint covers the whole repo.

- [ ] **Step 4: Run it again.** Expected: PASS.

- [ ] **Step 5: Run** `node --test .github/scripts/pre-pr.test.mjs`. Expected: FAIL, `unsupported Lint command: oxlint apps/api/src ...`.

- [ ] **Step 6: Replace `'turbo run lint'`** in `nonTestCommands` with the exact `lint:oxlint` command, then rerun. Expected: PASS.

- [ ] **Step 7: Commit** `build: run Oxlint in the pre-PR check`.

### Task 3: CI, docs, and PR 1

**Files:**
- Modify: `.github/workflows/ci.yml:603` and `:1619-1620`, `.github/dependabot.yml:135-142`, `CONTRIBUTING.md:100`, `.claude/skills/pre-release-sweep/SKILL.md:121-124`, `.claude/skills/gh-queue/scripts/pr-threat-screen.sh:112`

- [ ] **Step 1: Update the text.**
  - `ci.yml`: rename the step to `Run Oxlint`. The viewer comment should say that `lint:oxlint` does not list the viewer.
  - `dependabot.yml`: remove `eslint` and `@eslint/*` from `linting`, leaving `prettier`. Add Oxlint to no group, so each upgrade gets its own PR.
  - `CONTRIBUTING.md`: "Oxlint with the root `.oxlintrc.json`. Run `pnpm lint` to check."
  - `SKILL.md`: never add an `oxlint-disable` for a rule that is not in `.oxlintrc.json`; run `pnpm lint:oxlint` instead of eslint on changed files.
  - `pr-threat-screen.sh`: `eslint-disable` becomes `(es|ox)lint-disable`.

- [ ] **Step 2: Check for leftovers.** Run `git grep -nE 'scripts/eslint|eslint\.config|turbo run lint|"eslint"' -- ':!docs/superpowers' ':!scripts/ci-shepherd/fixtures'`. Expected: no output.

- [ ] **Step 3: Verify, in parallel.** `pnpm lint`; `python3 scripts/dev/test_pre_pr.py`; `node --test .github/scripts/pre-pr.test.mjs .github/scripts/classify-pr-paths.test.mjs`; `bash -n .claude/skills/gh-queue/scripts/pr-threat-screen.sh`; `pnpm test:dev-scripts`. Then run `pnpm pre-pr`. Expected: all pass. This worktree may already hold `dist` folders, so Review Focus 5 is only settled by the CI Lint job.

- [ ] **Step 4: Commit** `docs: describe the Oxlint setup`.

- [ ] **Step 5: Draft the issue and the #13668 comment**, show the user both, and post after they agree. The issue leads with the approved timing table, says how it was measured (one busy 24-thread Linux machine; ESLint once, Oxlint twice), and states the alpha plugin risk and the Windows memory reports. The comment is one line linking to the issue.

- [ ] **Step 6: Push to `origin` and open PR 1** against `LanternOps/breeze` `main`, leading with the same table and closing the issue. When the Lint job finishes, add the real `Run Oxlint` time beside today's 153-192 s. Do not promise a much faster Lint job, because most of it is other tests.

### Task 4: Remove the leftover comments (PR 2)

Starts from `main` once PR 1 has merged.

**Files:**
- Modify: every file listed by `git grep -l 'eslint-disable' -- ':!docs' ':!.claude'` (about 95)

- [ ] **Step 1: Remove each comment.** They name rules that no longer run. Where the text after `--` explains something the code does not show, keep it as an ordinary comment; otherwise delete the line. Change no code. Reword prose that mentions `eslint-disable` if it is now wrong.

- [ ] **Step 2: Check the result.** `git grep -n 'eslint-disable' -- ':!docs' ':!.claude'` prints nothing. Read the whole diff and confirm that every changed line is a comment.

- [ ] **Step 3: Verify.** Run `pnpm pre-pr`, which lints and type checks every changed package. In `apps/mobile`, also run its tests for the changed files. Expected: all pass.

- [ ] **Step 4: Commit** `chore: remove unused eslint-disable comments`, push, and open PR 2 linking to PR 1.
