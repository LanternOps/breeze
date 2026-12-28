# Handoff: #15666 wave 3 (#15669), one group preview

PR: #15722, https://github.com/LanternOps/breeze/pull/15722 (ready, targets `main`)

## Round 2

### `GroupSelectionSummary` changed: wave 8 reads this

| Field | Now |
|---|---|
| `status` | the state of the server's answer alone. A failed member list no longer gives `error` |
| `compatibleDevices`, `offlineCompatible` | `number \| null`, null together. Null: a member list is not read or failed, its number differs from the server's, or a chosen group is a reviewed one |
| `uniqueDevices`, `overLimit`, `maxTargets`, `allSkipped` | from the preview alone, so also there when a member list fails |
| `deviceLabels` | names of the members read so far, in every status |
| `groups` | unchanged |

For wave 8 as well:

- `ScriptExecutionModal.tsx` already uses `overLimit` and `maxTargets` (step 2 of wave 8 is done), and has `noGroupDevice` for a run that would reach no device.
- When the organization changes, the dialog clears the ticked groups and the open question. Ticked devices stay.
- The dialog now reads `stores/orgStore`. A test that replaces `stores/auth` with an object needs `registerOrgIdProvider` and `getAmbientOrgId` in it, also the new `ScriptExecutionModal.schedule.test.tsx`.
- The hook takes one more optional value: `useScriptRunGroupPreview(ids, { enabled, orgId })`.

### The five points

| Point | State |
|---|---|
| 1. Changed organization | done, in the dialog and in the hook's key. The effective organization is the pinned one, else what `fetchWithAuth` adds (new `hooks/useRequestOrgId.ts`) |
| 2. Newest answer | done: the preview's reason when there is one, the verdict's until then |
| 3. Only devices of the run | done, no cutting any more |
| 4. Failed member list | done; the retry reads only what failed |
| 5. Limit of the answer | done, in the check and in the text |

### Choices to know

- Removed devices are left out of "can run this script" too, not only of the offline line, because the run leaves them out.
- When the number of offline devices is not known, the question before the run said that scripts "begin executing immediately". It now says that online devices start right away and offline devices when they come back. New text `confirmDescriptionUnknown`, in 8 locales.
- "Could not count the members" would be wrong beside a number, so a failed member list has a text of its own: `detailsFailed`, in 8 locales.
- A run that would reach 0 devices: **Execute** is off, with the existing text of the Device groups page.
- If the organization changes while a run is being sent or its answer is shown, the form is cleared only when the dialog can start a run again. Until then the answer keeps the names of its devices.
- When the server refuses a run for its size (`TOO_MANY_TARGETS`), the message still names 500, from `lib/scriptExecute.ts`. That file is outside this round.

### Decisions for the owner

1. Devices ticked before the organization changed stay ticked, because "Run again" opens with devices before the organization is known. Taken: keep them, close the question.
2. Decision 1 of round 1 is settled by point 4, decision 2 by point 3. Decision 3 stays: when the preview cannot be read, **Execute** stays on and the server answers.

### Checks

| Check | Result |
|---|---|
| Hook, picker and dialog suites | 8 files, 159 passed |
| `src/lib/__tests__ src/lib/i18n` | 78 files, 1243 passed, 1 todo |
| Scripts pages, DeviceScriptHistory, DeviceGroupsPage | 30 files, 443 passed |
| `pnpm pre-pr` (after the merge of `origin/main`) | 60 passed, 0 failed |

The three suites ran before the merge of `origin/main`, which brought one commit with release tooling only.

**Seen red, all on assertions:** 17 cases: 2 in the hook suite, 2 in the verdict suite, 4 in the picker suite, 4 in `ScriptExecutionModal.groups.test.tsx`, 5 in the new `ScriptExecutionModal.orgChange.test.tsx`. Never red, they only pin behaviour: `keeps the ticks of a pinned organization when only the header changes`, `keeps the names in the answer to a run that was sent`. Two cases of round 1 were rewritten for points 3 and 4.

**Not verified:** nothing of round 2 in a browser. No second review by a subagent was run. The full web suite and all API suites are left to CI.

**In a browser:** open the dialog on **Device groups**, tick a group, choose another organization in the header: no ticks, no number, no question. Then a reviewed group: the server's number alone. Then block one `/device-groups/:id/devices` request: the number stays, with **Retry** below it.

---

# Round 1

What follows is the handoff of round 1. Where it differs, round 2 counts.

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
