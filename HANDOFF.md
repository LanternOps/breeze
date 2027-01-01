# Handoff: wave A10, Approve and Deny fill the lists (#15443)

No pull request was opened, as asked. Branch: `feature/15430-software-approve-and-deny/wave-15443`, built on `031f34668e`.
**It may reach `main` only after a release that carries wave A9 is tagged.**

## For the other waves, first

### 1. New optional field `policyName` on the vendor question (W3, W5)

A Deny of a title without a vendor can now concern the Default Allowlist. The body of `SOFTWARE_DENY_OTHER_VENDORS` carries the name
of the list(s) that will hold the denial. Older servers leave the field out: then it is the Default Blocklist.

```json
{
  "error": "<text>",
  "code": "SOFTWARE_DENY_OTHER_VENDORS",
  "confirmCode": "<64 hex characters>",
  "titles": [{ "name": "Example Toolbar", "vendor": "Vendor B" }],
  "titleCount": 1,
  "policyName": "Default Allowlist"
}
```

`SOFTWARE_POLICY_TAKEOVER_UNCONFIRMED` has no such field: only the Default Blocklist is ever linked, so that question is always about it.

### 2. The three answers that the policy form shows (W4)

Some server is older, or no answer came (409; the same for POST and PATCH, and for Approve and Deny):

```json
{ "error": "Some servers are still being updated. Try again in a few minutes.", "code": "SOFTWARE_LIST_ANSWERS_NOT_READY" }
```

A change of mode without every list the policy has (400):

```json
{ "error": "The stored lists were made for blocklist mode. To change to allowlist mode, read the policy and send every list it has in the same request (an empty list clears one). Missing: software, approved.", "code": "SOFTWARE_LIST_REQUIRED_FOR_MODE" }
```

One title is required and denied in the same policy (409; `titles` and `rule` are new in this wave, `error` is unchanged):

```json
{ "error": "The rule \"Example Toolbar\" denies software that the rule \"Example*\" requires. Remove or narrow one of the two.", "code": "SOFTWARE_TITLE_REQUIRED", "titles": [{ "name": "Example Toolbar", "vendor": "Example Corp" }], "rule": { "name": "Example*" } }
```

Order of the refusals of a save: a list or key that the mode does not have, then required and denied, then not ready.
A save is refused as not ready only when it **adds** an entry to `approved` or `denied`. Sending them again as they are, or taking one out, always works.

### 3. Nothing else of the contract changed

`approval` of an Approve is now always `allowed` (bulk: `{ "allowed": n, "takenOffBlocklist": 0 }`). The type still has `taken_off_blocklist`
and `TAKEN_OFF_BLOCKLIST`, because the page and older servers use them; no server of this version sends them.

## What was asked for, and where it stands

| Asked | State |
|---|---|
| Approve fills `approved` of the Default Blocklist, and makes that list (linked to nothing) where there is none | done |
| Deny fills `denied` of the Default Allowlist, and goes there alone where that list decides the devices | done |
| Every new path through `judgeDenial` and `assertWrittenAsJudged` | done: the allowlist path runs both; where the Deny goes and which devices the list decides are compared again after the write |
| Same questions and permissions | done: vendor question, `devices.execute` and MFA. No takeover question: nothing is linked there |
| Both checks of readiness, the second within one second | done, in the inventory writes and in the three saves |
| A silent Redis inside the transaction | proved with real Postgres and a paused real Redis: refused after about a second, same rows, no lock |
| Not ready never weakens an answer | done, as a table of 13 states x 3 (ready, not ready, not ready at the second check) |
| "All matching" agrees with the write | done for 7 states x 3 actions; one difference in a count, see "Deviations" |
| Approve and Deny at the same time, both arrivals | done on three kinds of lists: the later answer holds, never both |
| "Keep removing" refused where the Deny would go to `denied` | done, before anything is written (`SOFTWARE_POLICY_WOULD_NOT_APPLY`) |
| The assistant's approval card | done for Approve and Deny |
| Nothing under `apps/web` | kept |

### Every place that answered `SOFTWARE_ANSWER_NOT_STORABLE`

| Place | Now |
|---|---|
| `softwareInventoryDefaultLists.ts` (`planApprove`, `approveRefusal`) | stores the answer. Left: `SOFTWARE_DEFAULT_LIST_OFF` when every default list is switched off, and not ready |
| `softwarePolicyRuleLists.ts` (`ruleListSaveRefusal`: POST, PATCH and both assistant tools) | stores the entry, or `SOFTWARE_LIST_ANSWERS_NOT_READY` |
| `aiToolsSoftwareInventory.ts` (codes passed to the model) | replaced by `SOFTWARE_LIST_ANSWERS_NOT_READY`, with the advice to wait |
| `packages/shared` (`errorCodes.ts`, `bulkActions.ts`) | the code and type stay: the page's locales use them |

## Deviations

1. **The question got one field** (`policyName`, above), although the plan says not to touch the question. It now also covers two lists in one Deny.
2. **The save's refusal of a required and denied title got `titles` and `rule`**, so that the form can show it at the row.
3. `impactSummaryCoverage.contract.test.ts`: `approve` left its baseline, because its card now says what it does.
4. **Not ready and a Deny on the blocklist:** stored without `denied` on a second, active allowlist (whose permission is still taken off). The next Deny of the title fills it.
5. **Count only:** a title that is denied everywhere already *and* required by a wildcard (or managed by Breeze) is "already applied" in the "all matching" count, and "skipped" if it is sent by hand. The page never sends it.
6. If the lists change between the first check and the lock so that an array is needed only then, the second check alone decides.
7. Not ready is answered before a missing `devices.execute`. Nothing is stored in either case.
8. The audit detail of a title that changes several lists has a new key `alsoChanged: [{ id, name, mode }]`.
9. `softwareListAnswersReady.ts` is a new file. It was written before its own unit test, so that test was never seen red.

## Look at it in a browser

An organization with two devices, every server on this version, a few minutes after the start.

1. Software, one organization, no software policy. Approve a title. Software Policies shows a "Default Blocklist" with that title under approved, and it applies to no device.
2. Deny another title there. The same list now applies to the devices; the first title is still approved.
3. An organization whose "Default Allowlist" decides its devices: Deny a title. It is under denied of that list, and no blocklist is made.
   **Known until W5:** the page still says "added to the blocklist" there.
4. The same with a title without a vendor that another vendor also has: the question appears. Until the page reads `policyName` it names the "Default Blocklist".
5. In that organization, "Keep removing": refused with a reason, nothing changed.
6. "Select all matching" with Approve, twice: the second time everything is already applied.
7. With one server of the version before running: an Approve says "Some servers are still being updated…", and a Deny on a blocklist still works.

## For the next waves

- **A11:** `denial: 'keep_removing'` sets `blocklistOnly` in `applyDefaultListChange` (softwareInventoryPolicy.ts). Take it out there, and in `checkKeepRemovingListAnswers` (`firstCheck`). Keep removing already fills `denied` of a second, active allowlist without `autoRemove`.
- **W3/W5:** read `policyName`. `readDenialFacts` has `deniedOn?: string` for the approval card. The toast of a Deny needs the name of the list; the answer has `policyId` only.
- **W5:** the comments of `packages/shared/src/types/bulkActions.ts` on `TAKEN_OFF_BLOCKLIST` still describe the version before.
- **Integration tests have no workers, so the real check says "not ready".** A suite that approves or denies next to a default list mocks `serverFeatureReady`.
- **Saves:** a new caller asks `saveListAnswersNotReady` before its lock and `saveListAnswersNotReadyUnderLock` before its write.

## Decisions for the owner

1. Deviation 4: store a blocklist Deny in part while an older server runs (chosen, as the brief asks), or refuse it?
2. Approve with an allowlist *and* a blocklist is refused whole while an older server runs, although the allowlist could take it. Chosen as the plan says.
3. The first Approve without any list makes a "Default Blocklist" that applies to nothing. The plan asks for it; the name may surprise.

## Review

Review run: in-session reviewer subagent, one round over the whole change. No defect in the production code. Its points and what was done:

- Cases in five integration suites still expected the old answer: changed.
- The MFA half of the new armed-allowlist test was answered by the route before the service: it now calls the service. The assistant half now names the exact refusal and has a successful Deny beside it.
- "All matching" had no case for two lists of one name, a switched-off list, limited versions or rules without a vendor: added, all agree.
- Kept and written down: deviations 5, 6 and 7. The comments in `packages/shared` and the page's toast are left to W5.

## Checks

| Check | Result |
|---|---|
| `softwareSideBySide.integration.test.ts` (new, real Postgres and Redis) | 90 passed |
| all `software*` integration suites, `serverFeatures`, `aiToolsDeviceSoftwareScope`, `auditFallbackOrg`, `portalSoftwareInventory` | 77 files, 1,070 cases: 1,065 passed in one run; the 5 others expected the old answer, were changed on purpose and passed in a second run of their files |
| unit: `services/software*`, `routes/software*`, the assistant's software and policy tools, approval card, `serverFeatures` | 105 files, 2,833 cases: 2,832 passed in one run; 1 wrong expectation in a new case corrected, passed after it |
| unit: inventory routes, `actionIntents` (software, approval, intent, impact) | 30 files, 1,105 passed |
| `npx vitest run contract` | 295 files, 9,706 passed, 3 skipped |
| `pnpm pre-pr` | lint, `tsc` for api, web and shared, and the repository scripts pass. In its one full run two checks failed (the new suite was missing in `integration-suites.txt`, and two types in a test fixture); both were fixed and those two checks run again: 26 passed, and `tsc` of the api exits 0 |

Seen red: the rewritten `softwareInventoryDefaultLists.test.ts` before the implementation (29 of 86 failed, for the missing behaviour). `softwareSideBySide.integration.test.ts` was written after it, so six faults were put into the code one at a time, and each made the cases meant for it fail: no second check (10 cases), no one-second limit (2), no comparison after the write (1), no removal permission (1), "keep removing" allowed on the allowlist (1), "all matching" without `approved` (4).

In the unit suites of the saves, the assistant and the routes the cases were changed after the code. They failed on the old expectations first.

Not verified:

- No browser, and no stack with two real server versions: the older one is simulated by its answer and by rules without the arrays.
- The real check with real workers of this version answering "ready" is covered by wave A1's own suite, not by a write of this wave. The "not ready" of the real check is covered here.
- The whole API unit suite, the web suites and the other integration suites: left to CI.

Refused calls: none. No GitHub write was made except the pushes. Nothing was left running.

Private notes for the orchestrator: none.

## Release note

You can approve some applications and deny others in the same organization. A denial wins. Right after an update these answers can take a few minutes to become available.

## Pull request text

Title: `feat(software): Approve and Deny fill the approved and denied lists (#15443)`

````markdown
**Merge only after a release that carries wave A9 (#15439) is tagged. Tag: `v_____`**

## Summary

- An Approve in the software inventory is recorded in `approved` of the Default Blocklist, beside the denied titles, and a Deny in `denied` of the Default Allowlist. An organization can approve some applications and deny others, whatever list it uses. A denial wins.
- A Deny goes to `denied` of the Default Allowlist alone where that list decides the devices. It asks the same questions and needs the same permissions as a Deny on the blocklist. "Keep removing" stays refused there (wave A11 opens it).
- Nothing is added to the two arrays while a server of an older version may run: `SOFTWARE_LIST_ANSWERS_NOT_READY`, checked before any lock and again inside the transaction, there for at most one second. Taking an entry out always works.

Details:

- The first Approve of an organization without a default list makes a "Default Blocklist" for the record. It is linked to nothing and decides no device.
- Not ready never makes an answer weaker: an Approve that needs an array is refused whole; a Deny that the blocklist can hold is stored there.
- The policy editor's saves and both assistant tools store new entries under the same two checks. `SOFTWARE_ANSWER_NOT_STORABLE` is no longer sent.
- "All matching" counts a title as applied only when every active default list holds the answer.
- The approval card of the assistant says that a title goes on the allowlist as denied, or is recorded as approved beside a blocklist.
- The vendor question names its list in the new optional field `policyName`. The refusal of a title that is required and denied carries `titles` and `rule`.

The approval card's text is in `actionIntents/` (`softwareRemovalImpact.ts`, `intentService.ts`, `approvalOrgName.ts`) and `approvalCardDetail.ts`. Changed because a test of the repository asks for it: `impactSummaryCoverage.contract.test.ts` (Approve has an impact line now). `.github/scripts/integration-suites.txt` names the assistant's inventory tool for the software suites. Suites that approve or deny next to a default list answer the check of the servers with "ready".

## Linked Issues

Closes #15443
Refs #15430

## Merge Danger

**Door:** two-way while `approved` and `denied` are only read by versions from wave A9 on; an older version than that drops the arrays when it saves a policy, hence the first line.

**Blast radius:** software policies: a Deny can start automatic uninstalls on the devices of one organization.

## Type of Change

- [x] New feature

## Testing

- [x] Added new tests

Evidence (from `apps/api`):

| Check | Result |
|---|---|
| `softwareSideBySide.integration.test.ts` (new, real Postgres and Redis) | 90 passed |
| all `software*` integration suites, `serverFeatures`, `aiToolsDeviceSoftwareScope`, `auditFallbackOrg`, `portalSoftwareInventory` | 77 files, 1,070 cases: 1,065 passed in one run; the 5 others expected the old answer, were changed on purpose and passed in a second run of their files |
| unit: `services/software*`, `routes/software*`, the assistant's software and policy tools, approval card, `serverFeatures` | 105 files, 2,833 cases: 2,832 passed in one run; 1 wrong expectation in a new case corrected, passed after it |
| unit: inventory routes, `actionIntents` (software, approval, intent, impact) | 30 files, 1,105 passed |
| `npx vitest run contract` | 295 files, 9,706 passed, 3 skipped |
| `pnpm pre-pr` | lint, `tsc` for api, web and shared, and the repository scripts pass. In its one full run two checks failed (the new suite was missing in `integration-suites.txt`, and two types in a test fixture); both were fixed and those two checks run again: 26 passed, and `tsc` of the api exits 0 |

Seen red: the rewritten `softwareInventoryDefaultLists.test.ts` before the implementation (29 of 86 failed, for the missing behaviour). `softwareSideBySide.integration.test.ts` was written after it, so six faults were put into the code one at a time, and each made the cases meant for it fail: no second check (10 cases), no one-second limit (2), no comparison after the write (1), no removal permission (1), "keep removing" allowed on the allowlist (1), "all matching" without `approved` (4).

**Not verified**

- No browser and no running stack of two real server versions. The older version is simulated: its answer to the check, and the stored rules without the two arrays.
- The whole API unit suite, the web suites and the other integration suites are left to CI.

Review run: in-session reviewer subagent

## Checklist

- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXFLkrRfK4Q9wUHZfGF
````

---

# Round 2

Four points of the review, all fixed on `feature/15430-software-approve-and-deny/wave-15443`, commit `ef4049f796`. **Where this section differs from the text above, this section holds**: deviation 4 and decision 1 are settled, and the pull request text below replaces the one above.

| Point | What changed |
|---|---|
| 1. Not ready, and the allowlist decides some devices | `applyDefaultListChange`: a Deny on the Blocklist that the first check refused is refused whole when an active Default Allowlist that would get a new entry in `denied` decides at least one device (`devicesDecidedBy`). Before anything is written, and before the questions. An allowlist that decides none, or that denies the title already, does not stop it |
| 2. The second check | Stands behind `onLocked`, `onChange` and `beforeWrite`, immediately before the first statement that writes. Not ready there refuses the request, also a Deny on the Blocklist. Still at most two questions per request. The comment of `applyDefaultListChange` says so |
| 3. `alsoAllows` | `readAlsoAllowed` reads the default lists after the write and leaves out each vendor for which `blocklistRulesStillCovering` finds a denial. It does so before the limit of 50 names |
| 4. Approval card of an Approve | "and recorded as approved on the Default Blocklist if there is one, beside the denied applications" |

What follows from them:

- "Keep removing" uses the same write, so it is refused as not ready in the state of point 1 too. Its other answers are unchanged.
- In the table of states, "both, the blocklist decides" has two different results now: not ready at the first check is stored on the Blocklist, not ready only at the check before the write is refused.
- A person can now answer a question (other vendors, takeover) and then get "not ready", if an older server starts in between. Nothing is stored, and the same request works later.
- Point 3 follows `blocklistRulesStillCovering`, which looks at no version: a vendor whose denial covers only some versions is left out too.
- Browser, step 7 above: with an older server running, a Deny on a blocklist works unless the Default Allowlist decides some devices. Then it says "Some servers are still being updated…".

## Seen red

Every new or changed case ran before the change and failed for the missing behaviour:

- Point 1, real database: the new row "each decides a site, and the allowlist permits it" (2 cases); bulk, "keep removing" and a removal with "keep removing" (3, run again without the change after the cases were corrected). In each the lists were written instead of refused.
- Point 2, real database: a server of the older version starts while a Deny waits for the locked configuration policy, on the Blocklist and on the Allowlist (2 cases: answered 200 instead of 409); not ready only before the write, beside an allowlist that decides nothing (2 rows). Unit: the order of the steps (1).
- Point 3, real database: a vendor that the Blocklist, and one that the Allowlist, still denies (2).
- Point 4, unit: the text of the card (1).

Green from the start, as it should be: the allowlist that denies the title already (3 cases), and the allowlist without a device when the first check says not ready.

## Checks

| Check | Result |
|---|---|
| `softwareSideBySide.integration.test.ts` (new, real Postgres and Redis) | 104 passed |
| all `software*` integration suites, `serverFeatures`, `aiToolsDeviceSoftwareScope`, `auditFallbackOrg`, `portalSoftwareInventory` | 77 files, 1,086 passed |
| unit: `services/software*`, `routes/software*`, the assistant's software and policy tools, approval card, `serverFeatures`, `actionIntents` (software, approval, intent, impact) | 125 files, 3,735 passed |
| `npx vitest run contract` | 295 files, 9,706 passed, 3 skipped |
| `pnpm pre-pr` | exit 0, 64 checks passed: lint, `tsc` for api, web and shared, and the repository scripts |

Files changed in this round: `softwareInventoryDefaultLists.ts`, `softwareApproveFacts.ts`, `actionIntents/softwareRemovalImpact.ts` and four test files.

Not verified: as in round 1 (no browser, no two real server versions, the whole API and web suites are left to CI). No second reviewer ran in this session. Refused calls: none. Nothing was left running. Private notes for the orchestrator: none.

## Pull request text (corrected)

Title: `feat(software): Approve and Deny fill the approved and denied lists (#15443)`

````markdown
**Merge only after a release that carries wave A9 (#15439) is tagged. Tag: `v_____`**

## Summary

- An Approve in the software inventory is recorded in `approved` of the Default Blocklist, beside the denied titles, and a Deny in `denied` of the Default Allowlist. An organization can approve some applications and deny others, whatever list it uses. A denial wins.
- A Deny goes to `denied` of the Default Allowlist alone where that list decides the devices. It asks the same questions and needs the same permissions as a Deny on the blocklist. "Keep removing" stays refused there (wave A11 opens it).
- Nothing is added to the two arrays while a server of an older version may run: `SOFTWARE_LIST_ANSWERS_NOT_READY`, checked before any lock and again inside the transaction, immediately before the first write and after every step that can wait, there for at most one second. Taking an entry out always works.

Details:

- The first Approve of an organization without a default list makes a "Default Blocklist" for the record. It is linked to nothing and decides no device.
- Not ready never makes an answer weaker: an Approve that needs an array is refused whole. A Deny on the blocklist is refused whole too when a Default Allowlist that would need the entry decides at least one device; beside an allowlist that decides none it is stored on the blocklist. Not ready at the check before the write refuses every request that fills an array.
- The policy editor's saves and both assistant tools store new entries under the same two checks. `SOFTWARE_ANSWER_NOT_STORABLE` is no longer sent.
- "All matching" counts a title as applied only when every active default list holds the answer.
- The approval card of the assistant says that a title goes on the allowlist as denied, or is recorded as approved on the Default Blocklist if there is one.
- An Approve without a vendor names the other vendors that it also allows, without those that a denial of an active default list still covers.
- The vendor question names its list in the new optional field `policyName`. The refusal of a title that is required and denied carries `titles` and `rule`.

The approval card's text is in `actionIntents/` (`softwareRemovalImpact.ts`, `intentService.ts`, `approvalOrgName.ts`) and `approvalCardDetail.ts`. Changed because a test of the repository asks for it: `impactSummaryCoverage.contract.test.ts` (Approve has an impact line now). `.github/scripts/integration-suites.txt` names the assistant's inventory tool for the software suites. Suites that approve or deny next to a default list answer the check of the servers with "ready".

## Linked Issues

Closes #15443
Refs #15430

## Merge Danger

**Door:** two-way while `approved` and `denied` are only read by versions from wave A9 on; an older version than that drops the arrays when it saves a policy, hence the first line.

**Blast radius:** software policies: a Deny can start automatic uninstalls on the devices of one organization.

## Type of Change

- [x] New feature

## Testing

- [x] Added new tests

Evidence (from `apps/api`):

| Check | Result |
|---|---|
| `softwareSideBySide.integration.test.ts` (new, real Postgres and Redis) | 104 passed |
| all `software*` integration suites, `serverFeatures`, `aiToolsDeviceSoftwareScope`, `auditFallbackOrg`, `portalSoftwareInventory` | 77 files, 1,086 passed |
| unit: `services/software*`, `routes/software*`, the assistant's software and policy tools, approval card, `serverFeatures`, `actionIntents` (software, approval, intent, impact) | 125 files, 3,735 passed |
| `npx vitest run contract` | 295 files, 9,706 passed, 3 skipped |
| `pnpm pre-pr` | exit 0, 64 checks passed: lint, `tsc` for api, web and shared, and the repository scripts |

Seen red: the rewritten `softwareInventoryDefaultLists.test.ts` before the implementation (29 of 86 failed, for the missing behaviour). `softwareSideBySide.integration.test.ts` was written after it, so six faults were put into the code one at a time, and each made the cases meant for it fail: no second check (10 cases), no one-second limit (2), no comparison after the write (1), no removal permission (1), "keep removing" allowed on the allowlist (1), "all matching" without `approved` (4). After that, each change of behaviour had its test first: the refusal where the allowlist decides a site, the place of the check before the write, the vendors that stay denied, and the text of the card.

**Not verified**

- No browser and no running stack of two real server versions. The older version is simulated: its answer to the check, and the stored rules without the two arrays.
- The whole API unit suite, the web suites and the other integration suites are left to CI.

Review run: in-session reviewer subagent

## Checklist

- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXFLkrRfK4Q9wUHZfGF
````
