# Handoff: three small additions to the contract and the web (#15677)

## Read first: the contract

In `packages/shared/src/types/securityFindings.ts`, all optional; nothing that was there changed:

- `FindingActionFailure { action, at }`, where `action` is any `FindingActionName` but `create_incident`.
- `FindingRow.lastActionFailure?: FindingActionFailure | null` (so `FindingDetail` has it too).
- `IncidentFindingLink.source?: FindingSource`.

`useFindingActions` takes one more optional option, `focusTarget`. No validator was added: the shared validators check requests, and these are fields of answers.

## Pull request

#15819, https://github.com/LanternOps/breeze/pull/15819 (ready, head `e2ff5aecf1`, one push, `origin/main` merged in)

It comes after #15748, #15749 and #15741.

## For the server part

### 1. `lastActionFailure` on every row of `GET /security/findings` and on `GET /security/findings/:kind/:id`

| Field | What to send |
|---|---|
| `lastActionFailure` | An object when the last try of an action on this finding is known to have failed. **`null`** when there was no try, when the last one did not fail, or **when a newer try was accepted and its result is not known yet**. Always send the field: a missing one means "this server does not say", and then the web holds a sent action until the state changes or the page is loaded again. |
| `lastActionFailure.action` | `quarantine`, `remove`, `restore`, `kill` or `rollback`. |
| `lastActionFailure.at` | When it failed, on the server's clock, ISO 8601 in UTC with milliseconds. The same failure must have the same `at` in the list, in the detail and in every read. |

```json
{ "key": "breeze:5b0c6b1e-6f0f-4c39-9f0e-0c1f3a2b4d5e", "status": "detected", "lastActionFailure": { "action": "quarantine", "at": "2026-12-28T10:00:00.000Z" } }
```

By kind:

- **breeze:** `security_threats.details.lastActionFailure` has `action` and `at` already (`readThreatActionFailure` in `services/threatActions.ts`), and a success removes it. Leave its `error` out of the row; the detail has it as `lastActionError`. What is missing: queueing a new action does not remove it, so the "newer try" rule needs either that, or a comparison with the newest command for the threat.
- **s1:** the newest row of `s1_actions` whose `payload.threatId` is the finding's own id. `action` without its `threat_` start; `at` is `completed_at`, else `requested_at` (a failed dispatch has no `completed_at`). Status `failed` gives the object, any other status gives `null`.
  - **Not every `failed` row is a known failure.** A dispatch that got no answer from SentinelOne, and "Action status polling failed", say that nobody knows. Send `null` for those: the object makes the web offer the action again at once, and it could then run twice.
- **huntress, edr:** `null`. Breeze sends them no actions.

Why the "newer try" rule matters: the web compares with the failure it had read when it sent. If a list was read before somebody else's try failed, and the server still shows that older failure after a new try, the web takes it for the failure of the new one and offers the action again.

### 2. `finding.source` in `GET /incidents/:id`

| Field | What to send |
|---|---|
| `finding.source` | The same word as `source` of the finding's row: `breeze`, `sentinelone`, `huntress`, or `edr_detections.provider` (`bitdefender`, `emsisoft`). Leave it out when it is not known. |

`finding` itself stays as it is: `null` when there is none, it is gone, or the viewer may not see it. Then the page still says "an EDR product" for a detection of the framework.

```json
{ "incident": { "sourceType": "edr_detection" }, "finding": { "key": "edr:f0000000-0000-4000-8000-000000000001", "title": "Suspicious script", "source": "bitdefender" } }
```

## What was asked for and where it stands

1. Time of the last failed action, hold ends, words in row and drawer, 8 locales, old rule without the field: done.
2. Source on an incident's finding, old words without it: done.
3. Result outlives the drawer, focus: done. In the list as it is today "Show all" did open after the drawer closed, because the list keeps the drawer's component; what was lost was the focus. A page that takes the drawer away lost the whole result. Both are fixed and tested.
- Nothing in `apps/api`; the list page is not mounted: kept.

## Deviations

- A request without a clear answer is freed by a later failure as well, not only a sent one.
- Only a failure of the same action ends the hold.
- A failure ends the hold as soon as one place on the page has read it. A changed state still has to be read by all of them, as before.
- While the same action is under way again, the older failure is hidden: in the row, and in the drawer.
- The drawer's heading "The last action failed" stays for a server that sends only `lastActionError`.
- On a page without threats, "Show all" of a message that is still open tells the result again as a message without the button.

## Merge with `origin/fix/filter-built-in-condition` (#15816)

`git merge-tree` of the two tips: **no conflict**. `FindingList.tsx` and the 8 `common.json` merge by themselves. In `FindingList.tsx` this branch changes one line, the call of `useFindingActions` (`focusTarget`); keep it if that file is edited by hand. The merged result was not tested.

Merging the parts into this branch gave one conflict, between #15748 and #15749 in `components/devices/pageFilterFieldLabels.test.tsx`: each adds a line (`ruleSetFilterFields`, `edrFilterFields`) in two places. Both lines are kept, in that order.

## Review

Review run: in-session reviewer subagent, one round: no high finding, 2 medium, 2 low.

- Medium: an older failure of somebody else can be taken for the failure of the new try. The web cannot tell them apart from this field; the contract and the server part above now ask for `null` from the moment a newer try is accepted.
- Medium: a hold that had ended came back when another action failed later, while the drawer still knew an old reading. Fixed, with a test.
- Low: closing the result over an open question put the focus behind the question. Fixed; its test was green before the fix too, so it only guards the behaviour.
- Low: "Show all" did nothing on a page without threats. Fixed, with a test.

## Checks

- Web: `components/security/threats`, `ThreatActionDialog`, `ThreatDetail`, the incident pages, `lib/__tests__`, `lib/i18n`: 105 files, 1909 passed, 1 todo.
- `packages/shared`, whole: 432 files, 9989 passed, 1 skipped.
- `pnpm pre-pr`: 62 passed, 1 failed, before the last merge of `origin/main`. Passed: lint of the web app, all contract scripts, and the type checks of `@breeze/web`, `@breeze/shared` and `@breeze/docs`. **Failed: the type check of `@breeze/api` was stopped for lack of memory, so it gave no result and is left to CI.** The type check of the web app was run again after the merge: 0 errors. So were the two suites.
- API contract tests: not run, no API file is changed.

Seen red before the code: 14; for the points of the review: 2.

In a browser with mocked answers, 1280 and 390 px: failure in drawer and list, sent again, drawer closed before the answer, "Show all", Escape, focus in the list, incident page. No sideways scrolling, no page errors.

## Refused calls

None. The tool added its standard footer below `@strix-security review` again, so that line is not the whole comment. If the review does not start, post it by hand.

## Not verified

- A server that sends the new fields; a real device or a real SentinelOne console.
- The whole web and API suites (left to CI). I did not wait for CI.
- The new text in seven languages, by a native speaker.

## Decisions for the owner

1. **A failed SentinelOne action whose outcome nobody knows** (no answer at the dispatch, status polling gave up): I ask the server part to send `null`, so the action stays held until the state changes or the page is loaded again. The other way frees it at once, with the risk that it runs twice. Recommend `null`.

## What a person should look at once the list is mounted and the server sends the fields

1. Quarantine a file that a device cannot move. When the device has answered, read the list again: the row says "Last try failed: Quarantine" with the time, and Quarantine can be pressed again.
2. Press it again: the row says "Quarantine sent", without the old failure, until the next answer.
3. Send from the drawer an action that is refused, close the drawer at once, then press "Show all" in the message. Close it with Escape and press Tab: you are in the list.
4. Open an incident that came from a Bitdefender finding: "Found by Bitdefender GravityZone: …".
5. Do 1 and 3 at 390 px. In the drawer a message covers the first lines until it is closed or goes by itself; that is where every message is shown beside a drawer.

## Release note

None; the list is announced with the switch-on wave.
