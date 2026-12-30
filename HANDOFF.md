# Prepared merge for #15648

| Side branch | Head |
|---|---|
| `prep/15648` | `8dc423a7a9a7bdfa2c1e1bd0fad1335d2e9e1607` |

- Starts at the head of #15648 (`cd932a7127b77d5eeb4b332e7e77f4b6636e0f18`), so the pull request branch can be moved forward to it.
- One merge commit, with `origin/main` at `8d72212356183f99a3610667eb61316ce1c7e0d4`.
- #15649 (`4056ae26e40eb124d67d19ff5453bd32b5e3edf5`) was already merged into #15648 before this task, and its branch has not moved. The second merge answered "Already up to date", so it has no commit here.
- Nothing was pushed to a branch with an open pull request.

## Conflicts

All three come from #15644. Its files on `main` are identical to its branch, which #15648 already contained; only the squash made git see two changes. The release work did not change these files.

| File | Solved |
|---|---|
| `flows/FlowRunDialog.tsx` | The version of #15648, which already holds all that `main` added: the name of the flow, its own organization, the two codes of the monthly limit, one start for a double click. One point taken from `main`: the Cancel button is `disabled` while the start is sent, not `aria-disabled` |
| `flows/FlowRunDialog.test.tsx` | All tests of both sides. The test of `main` that used `onBusyChange` uses `onSendingChange` |
| `flows/flowListActions.tsx` | All of `main` (Run now, Edit, View runs); only the prop of the run dialog is `onSendingChange` |

### Where the two sides differ, for you to know

`main` calls the prop `onBusyChange`, and closes the dialog as soon as the start is answered. Here it is `onSendingChange`, and the dialog stays locked until the page of the new run is there. This keeps your decision of round 3 for #15648, not the version of `main`. `onBusyChange` of `FlowEnableDialog` is unchanged.

**Run now and Start again** ask the same question: the list, the record of a flow and the page of a run all open `FlowRunDialog`. Start again adds only the organization of the old run as the proposal.

## Breaks without a conflict mark

None found.

- Locale files: all 320 compared key by key with both sides and the common base; no key lost, doubled or changed by both sides. `flows.json` and `scripts.json` have the same keys in all 8 languages.
- Baselines: against `main` only two lines are gone (`ScriptVersionHistory.tsx`, a file that #15649 deletes).
- Exports and props: covered by the type check.

## Checks on this head

Dependencies were installed again first, because `main` changed the lockfile.

| Check | Result |
|---|---|
| Tests: `components/flows`, `components/scripts`, `components/automations`, `src/lib/__tests__` (guards) | 185 files, 3336 passed, 1 todo, 0 failed |
| Tests: `components/shared`, `src/lib/i18n`, `src/locales`, `cancelScriptExecution`, `palettePages`, `pageFilterFieldLabels` | 157 files, 2668 passed, 0 failed |
| Type check of `apps/web` (`astro check`) | 0 errors, 0 warnings |
| `eslint` on the 43 web files that differ from `main` | no errors |

## Not checked

- Not opened in a browser, no Playwright run.
- `pnpm pre-pr`, the whole web suite and CI were not run.
- `apps/api` has no change of its own here, so it was not type checked or tested.
- The docs site was not type checked again.
- If #15649 changes before it lands, or `main` moves on, this branch needs another merge. After a squash merge of #15649, git may again report conflicts in its files although the content is the same.
