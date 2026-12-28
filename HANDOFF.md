# Flows: the record and the page of a run

## Round 3: newest state

New head of `fix/flow-record-and-run-pages`: `cd932a7127b77d5eeb4b332e7e77f4b6636e0f18`

**Merge order: #15644 and #15649 first, then #15648.** It contains the commits of both, and `main`. Not merged.

| Check on this head | Result |
|---|---|
| `components/flows`, `components/shared`, `components/scripts`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, `pageFilterFieldLabels` | 302 files, 5387 passed, 1 todo, 0 failed |
| `pnpm pre-pr` | 61 passed, 0 failed, 0 skipped |

| File | How both sides were kept |
|---|---|
| `shared/ConfirmDialog.tsx` | Both props, `startOnCancel` and `scrollBody` |
| `flows/FlowRunDialog.tsx` | One mechanism, `onSendingChange`, locked until the page of the new run is there. Kept from #15644: the name of the flow, its own organization, the two codes of the monthly limit. Its Cancel button is `aria-disabled` while sending, not `disabled` |
| `flows/flowListActions.tsx` | The run dialog's caller uses `onSendingChange`. `onBusyChange` of `FlowEnableDialog` is unchanged |
| `flows/FlowRunDialog.test.tsx` | All tests of both sides; the one that used `onBusyChange` now uses `onSendingChange` |
| `src/lib/__tests__/baselines/*.txt` | No conflict. The two PRs only take out three lines, and those stay out |
| `pageFilterFieldLabels.test.tsx` | No conflict, same as on `main` |

Not verified: this merged state was not opened in a browser, CI was not waited for, and no new Strix review was asked for.

The sections below are of the earlier rounds.

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | `/flows/runs/[runId]` | F1 approver shown as an id | fixed | By name; "you" for the reader; without a name "another user (name not available)", id on hover |
| 2 | `/flows/runs/[runId]` | F2 approval link opens approvals in general | fixed | `/approvals#intent-<id>`, an address the approvals page already reads |
| 3 | `/flows/runs/[runId]` | F3 Cancel run starts at once | fixed | The question lists steps already over, under way, and not started yet (see Round 2) |
| 4 | `/flows/runs/[runId]` | F4 failed run cannot be started again | fixed | Through the question and route of Run now. The old organization is proposed (Round 2); the old inputs are not filled in |
| 5 | `/flows/runs/[runId]` | F5 devices and scripts only as ids | fixed | Links by name in an opened step, above the raw data; at most 20 devices for each group |
| 6 | `/flows/runs/[runId]` | F6 cost of an AI step | fixed | Reader's number format; "less than $0.01" |
| 7 | `/flows/runs/[runId]` | F7 opened step not in the address | fixed | `#step=<row id>`, several separated by commas |
| 8 | `/flows/[id]` | F3 channel name is plain text | fixed | `/alerts/delivery#channel=<id>`, only where the delivery page opens it (Round 2) |
| 9 | `/flows/[id]` | F8 schedules without words | fixed | Several times a day, several weekdays, several month days, days 29 to 31; the rest stays as cron |
| 10 | `/flows/[id]` | F10 "Created in Breeze AI" opens no chat | needs the API | See below |

Was fixed already: none. All 10 were still open on `main` when the work began.

## Round 2

All six points hold and are fixed. Test files are in `apps/web/src/components/flows/`.

| # | point | result | where | test |
|---|---|---|---|---|
| 1 | Start again can choose the wrong organization | fixed | `FlowRunDialog.tsx` (`earlierOrgId`), `FlowRunAgain.tsx`. The old run's organization is proposed; when it is not available the field is empty, says why, and Start asks for a choice | `FlowRunPage.test.tsx`: "starts again in the organization of the old run", "is not replaced by another one" (suspended, not in reach) |
| 2 | Cancel promises too much | fixed | `FlowRunCancelDialog.tsx`, `FlowRunPage.tsx`, `api.ts`, 8 locales, docs. "Not started yet", one line on what may happen meanwhile, "Cancellation requested" as message and on the page until the run is cancelled | `FlowRunPage.test.tsx`: "Cancel asks first", "is a request, until the run is cancelled"; `api.test.ts`: "announced as a request, not as done" |
| 3 | A second start | fixed | `FlowRunDialog.tsx`: Escape, backdrop and Cancel do nothing while it sends, and it stays locked until the new page is there. `FlowRunAgain.tsx`: the button is locked for as long. Run now uses the same dialog | `FlowRunPage.test.tsx`: "Start, Escape while it is sent, and Start again make one run"; `FlowRunDialog.test.tsx`: "stays open while it sends", "stays locked until the page of the new run is there" |
| 4 | "Sent to" for devices that got nothing | fixed, with one limit | `FlowRunStepRecords.tsx`, `FlowRunTimeline.tsx`. "Left out, maintenance window:"; an empty result reads "None"; the row of one device says its own outcome. Limit: see Needs the API | `FlowRunTimeline.test.tsx`: "that a maintenance window left out", "of a run cancelled in between", "the row of one device", "an empty result of" |
| 5 | A channel link that opens nothing | fixed | `FlowStepList.tsx`, `useFlowStepNames.ts`. The reverse case failed too: a channel of the MSP with one organization chosen. Otherwise the name, with what to choose in the header | `FlowStepList.test.tsx`: "is a name with what to choose" (3 cases), "a channel is a link with" (2 cases) |
| 6 | The question on a short phone screen | fixed | `shared/ConfirmDialog.tsx` (new `scrollBody`, off by default), `FlowRunCancelDialog.tsx`. Measured in Chromium at 390 x 600 with 20 steps: dialog 32 to 568 px, buttons 505 to 543 px; before, dialog -4 to 604 px | `FlowRunPage.test.tsx`: "scrolls in itself". It checks the classes; the measurement was made by hand and is not in CI |
| | A step that starts during the question | held already | The question follows the run as it is read again | `FlowRunPage.test.tsx`: "a step that starts while the question is open"; passed before the change too |

## Pull request

#15648, https://github.com/LanternOps/breeze/pull/15648 (branch `fix/flow-record-and-run-pages`, `Refs #14970, #14905`). Not merged.

## Needs the API

- **F10:** only the owner of a chat can open it, and a chat can be attached to a flow that somebody else made. The answer of the flow would have to say whether the reader can open the chat. Until then the text stays text, as an existing test asks.
- **Cancellation requested after a reload:** the answer of the run does not say that a cancel was asked for, so the text on the page is gone after a reload, and another reader does not see it. The run's answer would have to carry it.
- **Devices left out by a maintenance window:** the output of a script step counts them as succeeded. The page finds them by their own rows and place in the set. In a run that was cancelled in the middle of a step the place is not certain, so the heading reads "Sent to, or left out for a maintenance window:". A list of its own in the output would remove that.
- **F8, next run times:** the answer of the flow holds none, so an expression without words stands alone.

## Decisions for the owner

1. Start again is offered on failed, cancelled and expired runs, not on completed ones. Should completed runs have it too?
2. Start again proposes the old organization and leaves the inputs empty. Should the old inputs be filled in too?
3. Opened steps replace the address and add no step to the history: Back leaves the page.
4. The page of a run keeps its present frame. No finding asked for `RecordPage`, so it was not moved.

## Look at in a browser

- `/flows/runs/[runId]`, running, with steps before and after the present one: Cancel run, its question, and "Cancellation requested" until it stops.
- The same page, waiting for approval: the link opens that request.
- The same page, failed: Start again and its hint; then with the flow disabled, the reason in its place. With a flow of all organizations and another organization in the header, the old one is proposed.
- The same page with an opened `run_script_on_targets` step: script and device links; reload with `#step=...` in the address.
- `/flows/[id]`, Overview, with a notify step (channel link, with all organizations and with one chosen) and schedules such as `0 9,17 * * 1,3` and `0 2 31 * *`.

## Review

One in-session reviewer subagent: 7 findings (1 high, 4 medium, 2 low), all fixed. The main one: devices a script was only sent to were shown as "worked on". Details are in the PR comment.

## Checks

| Check | Result |
|---|---|
| Flows, automations, shared, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, `pageFilterFieldLabels.test.tsx` | 293 files: 5004 passed, 1 todo, 1 failed (rule on translation keys). Line corrected; `src/lib/i18n`, flows and `pageFilterFieldLabels` then passed. The whole set was not run again |
| `npx eslint` on `components/flows` and `ConfirmDialog.tsx` | no errors |
| `pnpm pre-pr`, after the last code change | 61 passed, 0 failed, 0 skipped; includes `astro check` for web and docs |
| Seen red first | 29 tests (page of a run), 23 (record, schedules), 8 (review fixes), 22 (round 2, run against the sources of round 1); all for the missing behaviour |
| First full run | 2 guards failed (hash link, scroll helper); fixed, green after |

Docs: `features/flows.mdx` changed (channel link, schedules, new section on the page of a run).

Refused calls: none on GitHub.

## Not verified

- The pages were not opened in a running app. Only the question before a cancel was measured, as rendered markup with the app's stylesheet, at 390 x 600 and 1280 x 800.
- No Playwright spec was run. None uses a changed control, so none was changed.
- Whole web suite, API unit suite and integration suites: left to CI. CI results were not waited for.
- Translations were not read by native speakers.

## Release note

Flows: the page of a run names who approved a step, links the script and devices, opens the exact approval request, asks before it cancels, and can start a failed run again. More schedules are shown in words.
