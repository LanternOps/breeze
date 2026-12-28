# Handoff: wave 2, unknown start kinds

PR: #15725, https://github.com/LanternOps/breeze/pull/15725 (ready, to `main`, not merged)
Branch: `feature/15666-schedule-script-from-run-dialog/wave-15668`, tip `b18c857f44`

**The contract:** no name, type or text changed. New export of `packages/shared`: `FlowTriggerView`, as the plan names it.

## What the plan asked for

| Item | State |
|---|---|
| `flowTriggerViews` gives `{ type: 'unknown', kind }` | done, for version 1 and version 2 documents |
| A known kind beside an unknown one keeps its line | done |
| `TriggerSummary` says that this version does not know the start | done, on the flow page and the chat card |
| The enable step opens, is not taken for a webhook flow, shows the refusal | done |
| `trigger.unknown` in 8 locales | done, inside the existing `trigger` block |
| `recognizeFlowForm` answers `invalid_document`, pinned | done, in `packages/shared/src/flows/form/triggers.test.ts` |
| Accepted kinds and `components/flows/editor/` not touched | kept; the refusal on save is pinned with a test |

## Deviations

1. **The Flows list does not share the part.** The plan says that list, record and chat card do. `FlowsPage.tsx` has its own column and shows the kind's own name ("once"). It does not fail. Not changed, because no wave is given that file.
2. `FlowEnableDialog.tsx` is in the plan's list but needed no edit; the new view is enough. Its tests grew by 2.
3. `flowWebhookTriggerOf` (same file as `flowTriggerViews`) now answers `null` for a version 1 document with an unknown kind. The flow page failed there. Found in the review.
4. One test was added to `FlowDetailPage.record.test.tsx`, which the plan does not name: such a flow opens and can be stopped.

## Seen red first

- `flowsV2.test.ts`: 2 tests, `undefined` in the list; later 1 more, "Cannot read properties of undefined (reading 'find')"
- `TriggerSummary` 1, `FlowDraftCard` 1, `FlowEnableDialog` 2, `FlowDetailPage.record` 1: "Cannot read properties of undefined (reading 'type')"
- Never red, by design: the refusal on save, and the read-only form. They pin what was already so.

## Checks

| Check | Result |
|---|---|
| `packages/shared`, whole suite | 430 files, 9885 passed, 1 skipped (before the last commit) |
| `apps/web`: `src/components/flows src/lib/i18n src/lib/__tests__` | 119 files, 2059 passed, 1 todo (before the last commit) |
| After the last commit, `packages/shared`: `src/validators/flows src/flows` | 13 files, 344 passed |
| After the last commit, `apps/web`: flow detail, webhook panel, trigger summary, enable dialog, chat card | 7 files, 157 passed |
| `pnpm pre-pr` | exit 1: 61 passed, 1 failed. The typecheck of `apps/api` was killed for lack of memory, so it gave no result. Typechecks of `apps/web` and `packages/shared` and the lint of `apps/web` passed |
| `origin/main` before the last push | had not moved, nothing to merge |

## Review

Review run: in-session reviewer subagent. One low finding, fixed (deviation 3). The reviewer read the first commit, not the fix.

## In a browser

Nothing was opened in a browser. To look at:
1. Open the Flows list and one flow each with a schedule, an event, a webhook and no start. The start lines read as before.
2. Press **Enable** on a schedule flow and on a webhook-only flow. Only the second says that every run asks for approval.
3. Optional, on a local test database only: change the `kind` of a stored trigger to `once` in a flow's definition and open the flow. It says "A start this version does not know", and **Disable** works when the flow is enabled.

## Not verified

- The typecheck of `apps/api`, the whole API unit suite, the rest of the web suite, and the contract and integration suites: left to CI, whose result was not awaited.
- That the API sends and stops a stored flow with an unknown kind. The web tests answer in its place; the API was only read in part.
- The translations were not read by native speakers.

## Refused calls

None.

## Decisions for the owner

- **Should the Flows list also say "A start this version does not know"?** It would be one line in `FlowsPage.tsx` (the fallback text of the start column). Recommended before stage 2, in the same release as this wave. Left out here because the file is not given to this wave.

## Release note

None (no visible change). This wave must be in a release before stage 2 writes the first "once" start.
