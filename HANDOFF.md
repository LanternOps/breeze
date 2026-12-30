# Handoff: the "schedule a script" chain on the current `main`

All six side branches are pushed and contain `main` at `8d72212356183f99a3610667eb61316ce1c7e0d4`. No pull request branch was pushed and no pull request opened. Each side branch starts at the head of its pull request branch, so that branch can be fast-forwarded to it.

| Side branch | Pull request | Started from | Head |
|---|---|---|---|
| `prep/15767` | #15767 | `2ee89c3271` | `0a8c8dbec9ccbf7ccbc4aaf6b105ad1437b685d4` |
| `prep/15781` | #15781 | `d8e5553e7c` | `0ce57024ac83836e2c2830b32a40c2134ccde875` |
| `prep/15793` | #15793 | `657ddcc6a2` | `f018331513c7a51992a2b8bb52a0e19f2e37f90a` |
| `prep/15795` | #15795 | `2f8c31fbe5` | `1595f23c78a6a6d83518da4b44bbe40301cb8f4e` |
| `prep/15803` | #15803 | `c3e0aac82a` | `a5deb7bbdd3c9d9e64947e3e5f47d6918e33ec56` |
| `prep/15813` | #15813 | `acf0fede24` | `3dfbb0fca25b459ccb8a0338c7db3836ab5a4e6c` |

Because of the order you gave, each branch now holds all the ones before it. #15793 did not contain the work of #15781 before, and #15803 did not contain that of #15781 and #15795. Merge them in this order, or their diffs show the others' work too.

## The conflicts

All conflicts were in `prep/15767`. The other five merges had none.

**Cause:** `main` has the squashed copy of #15644. The branch already had the single commits of #15644, with later work on top. At #15644, all files of that pull request are byte for byte the same on `main` as in its last commit (`f89fe38abb`). `main` did not change the five conflicting files after that. A three-way merge with `f89fe38abb` as the base has no conflict in any of the five files and gives exactly the version of the branch. So nothing of `main` is lost by taking that version.

| File in `apps/web/src/components/flows/` | Solved by |
|---|---|
| `FlowRunDialog.tsx` | Version of the branch: what `main` has, plus the start of a run again and the lock until the page of the new run is there. |
| `FlowRunDialog.test.tsx` | Version of the branch: `main`'s test of the open dialog with the new name of the prop, plus two more tests. |
| `flowListActions.tsx` | Version of the branch. Only the name of one prop differs. |
| `editor/FlowEditorPage.tsx` | Version of the branch: refused parameter names, `PageHeader` and `OverflowTabs` of `main`, plus the filled-in editor. |
| `editor/FlowFormView.tsx` | Version of the branch: the props of `main`, plus which lists could not be read. |

## Where the two sides differ

I did not count these as contradictions, because the branch changed them on purpose on top of the same code. If you want `main`'s form, they are small changes:

1. The prop `onBusyChange` of `FlowRunDialog` is called `onSendingChange`. All users of it are changed.
2. After a start, the dialog closes when the page of the new run is there. On `main` it closes before the page opens.
3. While it sends, Cancel is `aria-disabled` and does nothing. On `main` it is `disabled`.

## A break without a conflict mark

`devices/useScriptRun.schedule.test.tsx`, "hands over the values of the parameter step and an identity that is not the saved one", failed from `prep/15793` on. `main` is not the cause: **the head of #15813 (`acf0fede24`) fails it too.** #15781 brought the rule that another identity needs `scripts:write`, which the API asks for as well. The test came with #15793, and its user does not have that right. I gave the user of this one test the right, in `prep/15793`, and merged that forward. No product code changed.

Also looked at, nothing found:

- Locale keys: `flows`, `scripts`, `scriptSchedule`, `pages`, `devices`, `common`, `security`, `ai` and `toolSources` have the same keys in all 8 languages, without duplicates, on all six branches.
- Keys of `main` that are gone (17 of `scripts`, 1 of `flows`) belong to parts the branches removed. No code uses them.
- `prep/15813` differs from `main` only in the work of the chain. `prep/15803` and `prep/15813` differ only in the four files of wave 6.
- Baselines: the guard tests pass.

## Checks

| Check | `prep/15767` | `prep/15813` |
|---|---|---|
| Tests: flows, scripts, automations | 2551 passed | 2752 passed |
| Tests: `src/lib` (with the guard tests), `src/locales`, `src/hooks` | 5943 passed, 1 todo | 5967 passed, 1 todo |
| Tests: `components/shared`, `src/pages`, `src/__tests__` | 1574 passed | 2936 passed, with `partner` and `software` |
| Tests: `components/devices` | not run, see below | 7084 passed, 1 failed: the test above |
| The same after the fix: `useScriptRun*`, `ScriptPicker*` | - | 119 passed |
| Tests: `packages/shared`, flows and validators | 5494 passed | 5494 passed |
| Type check `apps/web` | 0 errors | 0 errors |
| Type check `packages/shared`, `apps/docs` | passed | passed |
| Type check `apps/api`, source files | not run | passed |
| ESLint on the web files that differ from `main` | passed | passed |
| The 58 script contracts of `pnpm pre-pr` | passed | passed |

On `prep/15813` the first three rows ran before the fix of that one test. Nothing else changed after them.

The four between them: `components/flows`, `components/scripts`, `components/shared/list`, `useScriptRun*` and `ScriptPicker*`, on the heads above.

| `prep/15781` | `prep/15793` | `prep/15795` | `prep/15803` |
|---|---|---|---|
| 2561 passed | 2584 passed | 2678 passed | 2709 passed |

## Not checked

- `pnpm pre-pr` as one command. Its parts ran one by one, except the type check of the API's test files, which needs more memory than there was in the last round. `apps/api` is the same as on `main` in all six branches.
- `components/devices` on `prep/15767`: that branch changes nothing there.
- API and integration tests, and the rest of the web suite.
- The e2e tests, and their type check: the packages of `e2e-tests` are not installed here. The merge changed only `package.json` and the lockfile there.
- The pages in a browser.
- Type check and lint on the four branches in between.
