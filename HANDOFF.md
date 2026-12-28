# Handoff: #15666 wave 3 (#15669), one group preview

PR: #15722, https://github.com/LanternOps/breeze/pull/15722 (ready, targets `main`)

## Contract

No name, type or text of "The contract" changed. For **wave 8**, which reads `GroupSelectionSummary`:

- New fields: `maxTargets: number`, `overLimit: boolean`, `groups: ReadonlyArray<{ id, name, orgId: string | null, partnerWide }>`.
- `uniqueDevices` and `overLimit` say something only when `status` is `ready`. While loading or after an error they are 0 and false, and the run stays possible.
- `groups` is known in every status, in the order of the ticks. `orgId: null` with `partnerWide: false` means that the list did not say. A chosen id that the loaded list does not hold is left out, so compare the length with the chosen ids before handing over.
- Above the limit the member lists are still read before `ready`.

## What the plan asked for

| Item | State |
|---|---|
| Hook `useScriptRunGroupPreview(groupIds, { enabled })` with `{ status, preview, error, retry }`, about 300 ms wait | done (300 ms) |
| Number, `allSkipped` and cap from the preview | done |
| Member read kept for systems, offline and names, never above `uniqueDevices` | done for the two counts; `deviceLabels` holds every member read |
| `groups` with `orgId` and `partnerWide` | done |
| Line about devices at sites without access, existing text | done, no locale file changed |
| Request of the run unchanged | done |
| The seven named tests | done; the two marked "existing" stay green, assertions unedited |

## Deviations

- `ScriptExecutionModal.orgScope.test.tsx` was changed, which the plan does not list: the request fixture of one test needed the preview address. Assertions unedited.
- The notice in a group's row uses the preview's reason when the verdict request gave none. Otherwise the run button could be off without a reason.
- Retry also clears failed member lists of groups that are no longer ticked. Before, ticking such a group again waited forever.

## Look at in a browser (not done)

1. Scripts, **Run** on a script, **Device groups**, tick two groups that share a device. The number equals the one that **Run script** shows for the same groups on the Device groups page.
2. Tick and untick quickly: "Counting members..." shows, then one number for the last selection.
3. Groups with more than 500 devices together: the message about the limit, and **Execute** is off.
4. As a person limited to some sites, with a group that has devices elsewhere: the line about the sites, light and dark theme.
5. Block the preview request in the browser's tools: "Could not count…" with **Retry**, and **Execute** stays on.

## Release note

The number of devices for a script run on device groups is now the same on every page.

## Review

Review run: in-session reviewer subagent. No important findings, four minor, two test gaps. Fixed: the retry fault above and both test gaps. Kept because they follow the plan: decisions 1 to 3 below. The summary is a comment on the PR, and `@strix-security review` was posted after the last push. Its answer was not awaited.

## Checks

| Check | Result |
|---|---|
| Hook, picker and dialog suites (final tree) | 7 files, 142 passed |
| `src/lib/__tests__ src/lib/i18n` (final tree) | 78 files, 1243 passed, 1 todo |
| i18n, Scripts pages, DeviceScriptHistory, DeviceGroupsPage (before the retry fix) | 54 files, 817 passed |
| `pnpm pre-pr` (final tree, web typecheck included) | 60 passed, 0 failed |

**Seen red:** 6 cases in `GroupTargetPicker.test.tsx` and 2 in `GroupTargetPicker.verdict.test.tsx` on their assertions; the hook suite on the missing module; the retry case on `loading` instead of `ready`. Mutations: without the guards for a late answer, `drops the answer for an earlier selection` failed; without the sort, `asks once for the same groups in another order` failed.

**Never red, so they only pin behaviour:** `shows the last number only after the server answered`, `says nothing about sites when no device is left out for one`, `counts no more offline devices than the run takes`, `reads both again with one press`.

`origin/main` had not moved before the last push, so there was nothing to merge.

## Refused calls

None.

## Not verified

- Nothing was run in a browser or against a running API.
- The full web suite and all API suites are left to CI. CI results were not awaited.
- No API file changed, so the API contract tests were not run. The API typecheck did not run either: `pre-pr` selects only changed packages.

## Decisions for the owner

1. A member list fails while the server's number is known to be above the limit: the dialog says it could not count and leaves **Execute** on; the server then refuses. Taken: as the plan says.
2. For a reviewed group the web does not know which members are admitted. "Offline" is capped at the server's number but can count devices that are not admitted. Taken: the cap. An exact number needs a field in the preview's answer.
3. The preview fails while the group's own notice says it will be skipped: **Execute** stays on and the server refuses. Taken: `allSkipped` from the preview only.
