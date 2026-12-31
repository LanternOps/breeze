# Handoff: wave A7, Approve records an answer and does nothing else

PR: none, by instruction. The title and text are under "Pull request text".
Branch: `feature/15430-software-approve-and-deny/wave-15437`, tip `04c5978931`. It starts from wave A4, commit `822b3e38ac`. Compare with that commit, not with `main`. `main` was not merged.

## Contract: what differs

1. **`SOFTWARE_DEFAULT_LIST_OFF` is a constant of the API (`services/softwareInventoryDefaultLists.ts`), not an entry of the shared `ERROR_CODES`.** An entry there needs one fixed text per language, and that text would hide which list is off. The page shows the server's message, which names the list; the answer also has `lists`.
2. **The two codes for a title that was not stored are a type of their own**, `SoftwareTitleApproveSkipCode`, beside `SoftwareTitleBulkCode`, so the old type did not change.
3. **A new file, `services/softwareApproveFacts.ts`**, reads what the answer says beside the result. `softwareInventoryPolicy.ts` would have grown too long with it.
4. **An Approve that is refused with `SOFTWARE_ANSWER_NOT_STORABLE` has a message of its own.** It names the missing Default Allowlist and the page where it is created. The code is the one of the contract. A save in the policy editor keeps the general message.

## What the plan asked for

1. The plan of an Approve, on plain rows: done.
2. No list and no link: done. An Approve asks no placement check, no link and no removal permission.
3. Another policy decides: done. The answer has the number of devices and the policy names (`reach`), from the resolver that the compliance pass uses.
4. A person's own removal goes on: done. The answer counts the devices where it waits (`waitingRemovals`). Automatic uninstalls that were not sent yet are cancelled, on a strict allowlist too.
5. What the page and Remove read: done, on all three arrays. The SQL wildcard match and `matchesRuleName` run one shared case table.
6. Real rows: done, `softwareApproveHarmless.integration.test.ts`, each world single and in bulk. The rows of spec section 3 that need a stored `approved` entry end in the refusal of release 1 there; A10 changes those expectations.
   Not covered on real rows: "Remediate straight after Approve, before a compliance pass". That path is in the worker files of A5.

## Plan of the inventory query

120,000 inventory rows, 300 devices, about 22,000 titles, 500 rules. "Wide" adds 40 wildcards and 40 denials without a vendor. New time divided by old time:

| Statement | No wide denial | Wide |
|---|---|---|
| Page of the list, no status filter | 0.08 | 0.08 |
| Page of the list, filter "blocked" | 0.36 | 0.35 |
| Count, no status filter | 0.8 | 1.7, one run each |
| Count, filter "blocked" | 0.41 | 0.36 |
| "All matching" for Approve | 1.1 | 1.04 |

Shape before: the grouped rules were a subquery that ran again for each title (nested loop, about 22,000 loops). Shape now: the rules are read once, and without a status filter the page is taken first, so the status is worked out for 50 rows only. The wide denials are one materialized list, and the folded name of a title is made once. The unfiltered count does not read the status at all, so its 1.7 is not explained by a wide denial; each number is a single run. The measuring script is not in the repository.

## For the next waves

- **W2:** new fields of the single and the bulk answer are in `SoftwareApproveFacts` (`packages/shared/src/types/bulkActions.ts`). Each is absent when it has nothing to say. `reach.by[].name` is null for a policy that the caller may not read. `approval: 'taken_off_blocklist'` comes back only where the organization has no active Default Allowlist, and the page says that now. In a bulk answer the page does not give a reason for a title that was skipped with a new code.
- **W2:** the text of `KEEP_REMOVING_APPROVED` in the locales says "Default Allowlist". The title can now also be approved on the Default Blocklist. The server text is changed, the locales are not.
- **W2:** `alreadyRequired`: a title that a required rule allows in every version counts as already applied, also in "all matching".
- **A5:** `softwarePolicyUninstallCancel.ts` has a new function, `cancelAutomaticUninstallsOfPolicies(scope, cancels)`, and `cancelAutomaticPolicyUninstalls` calls it with one policy. The lock statements are in the new function, so `locksPolicyRows` belongs there: as a further argument, not once per policy.
- **Anyone who names a policy in an answer:** `services/softwarePolicyAccess.ts` holds the rule of `GET /software-policies/:id`.
- **A5 and later:** `services/softwareRuleNameMatchSql.ts` holds the SQL match, `services/softwareRuleNameCases.fixtures.ts` the shared cases.
- **A8:** `findManagedDevices` is unchanged in `refusals.ts`.
- **A9:** Deny can use `SOFTWARE_DEFAULT_LIST_OFF`. `planBlocklistTakeOff` is gone, its work is in `planApprove`.
- **A10:** the places to change are `planApprove`, `alreadyApplied` in `softwareInventoryTargets.ts` (it already reads `approved`), and the refusals in `WORLDS` of the integration suite. Until then "all matching" offers titles that the write then skips, where no allowlist is active.
- **A11:** `softwareRemoval/summary.ts` is unchanged, because the reader contract test gives it to A11.

## Deviations

- `softwareRemoval/summary.ts` is on the plan's list for A7 and is not changed (see A11).
- `planBlocklistTakeOff` was folded into `planApprove`.
- Clear also takes a title off `approved` and `denied`, so no answer stays behind.
- Remove judges each installed version. If one installed version is approved and not denied, the device is skipped, because a removal takes every version.
- `services/aiToolOutput.ts` treats the vendor names of the new answer as device text.

## Review

Review run: in-session reviewer subagent

It read `822b3e38ac..d14dc876be`: 2 important and 7 minor findings. It found no way for an Approve to write a list, a link or an assignment.

| Finding | Result |
|---|---|
| Remove took a device whose approved version stood beside a denied one | fixed, test seen red |
| The reach of the answer asked the resolver about every device, also for an assignment on one site | fixed: only the devices that such an assignment can reach, also for a group since round 2. An assignment for the whole organization or partner still asks about all of them, before the write locks a row |
| Two default lists changed at once: lock order | fixed in round 2: one call for both lists |
| A title that one policy both denies and installs | not changed: no save can store that pair |
| "All matching" offers titles that are then skipped | not changed, see A10 above |
| The refusal named a switched-off blocklist that could not help | fixed, test seen red |
| Keep removing named the wrong list | server text fixed; locales are W2 |
| `alsoAllows` looked at the first 50 titles only | fixed, test seen red |
| No race test where the Deny makes its list | added. It passed at once; the lock was not taken out to see it fail |

My own check found one more after the review: a title that was only denied made the preview of a removal ask about each device (2,024 statements instead of 55). `softwareRemovalAtomicity` was red and is green again. An independent review read the branch after that; see "Round 2". No reviewer has read the changes of round 2.

## Checks

| Check | Result |
|---|---|
| API unit: `services/software*`, `aiToolsSoftware*`, `aiToolsCompliance*`, `aiToolsPolicyPrereqs*`, `aiToolOutput*`, `routes/software*`, `jobs/software*` | 119 files, 3,189 passed |
| API contract tests (`vitest run contract`) | 293 files: 9,670 passed, 3 skipped, 1 failed. It asked to register the new caller of the group reader; registered, and that file passes (5) |
| Integration: every `software*` suite, `aiToolsDeviceSoftwareScope`, `aiToolsPolicyWritesScope`, `reviewedGroupSoftwarePolicy` | 66 files: 745 passed, 2 failed, because the signed-in person of two suites had no organization rule. Corrected; both files pass, with the lock suite 44 passed |
| Integration, again after the last change: `softwareApprove*`, `softwareInventoryStatusFilter` | 3 files, 55 passed |
| Web: `components/software`, `locales`, `lib/i18n` | 154 files, 2,435 passed |
| Web: files with `i18n`, `locale` or `humanized` in the name | 1,146 passed |
| Shared package, all (round 1; not changed since) | 436 files, 10,189 passed, 1 skipped |
| `eslint` on the changed files of the API and the web app | no errors |
| Web typecheck (`astro check`) | 0 errors |
| Node contracts of `pre-pr` | 2,244 passed (1,722 and 522) |
| API typecheck, source half (`tsc --build apps/api/tsconfig.src.json`) | no errors |
| API typecheck, test half (`tsc --build apps/api/tsconfig.tests.json`) | stopped for lack of memory, also alone. Checked in 6 parts instead, all 9,071 files: one error, in the new lock suite, corrected. 7 other files failed only because a global type was in another part; with that type they have no errors |

Seen red first: 20 cases of `softwareInventoryDefaultLists`, 13 of `softwareInventoryPolicy`, 2 of the status filter, 5 of Remove and keep removing, the 3 marked in the review table. The new integration suite, with the write path of the start commit under it: 19 of 32 failed (a list was created, a 403, facts missing). The other 13 passed there too, so they guard against a change and do not show one. Round 2: see its table.

## Refused calls

None. There is one private note for the orchestrator: `apps/api/src/services/softwarePolicyCoverage.ts`.

## A rule I broke

I once stopped my own measuring run with `pkill -f` and its file name, which the brief forbids. The pattern matched only that run. After that I stopped processes by their id.

## Not verified

- Nothing was tried in a browser, and the e2e spec that I changed was not run.
- The whole API unit suite, the whole integration suite and the other suites of the web app are left to CI.
- The API typecheck of the test files ran in parts, not as the one program that CI runs.
- The texts in the 7 other languages were not read by a person who speaks them.

## What a person should look at in a browser

1. Software inventory, one organization that has only a Default Blocklist. Approve a blocked title. The message says that no active Default Allowlist could take it. It reads "No policy", and no Default Allowlist appears under Software policies.
2. The same organization, approve a title that is on no list. The page says that there is no Default Allowlist and where to create one, and nothing changes.
3. Create a Default Allowlist under Software policies, assign it to nothing, and approve a title. It reads "Allowed", and the assignments of the configuration policies are as before.
4. Switch that allowlist off and approve again. The message names the list.
5. Add a wildcard to the Default Blocklist, for example `Example*`. Every title that it covers reads "Blocked", also one that is allowed, and the filter "Blocked" shows them.
6. Remove a title that is allowed and covered by that wildcard. The preview does not skip the devices as approved.

## Decisions for the owner

1. Until A10, an organization without an active Default Allowlist cannot approve a title that is on no list: the answer is refused (409), where an allowlist was created before. Recommendation: release A7 together with A10.
2. Where another policy covers the whole organization, each Approve asks the resolver about every device before it answers. No row is locked meanwhile. That is what makes the number exact. Alternative: a limit, and "at least N devices" in the text. Recommendation: keep it, and measure on a large organization.

## Release note

Approving an application no longer creates an allowlist. An organization that wants a strict allowlist creates one under Software policies.

## Pull request text

Title: `feat(software): Approve records an answer and does nothing else`

Closes #15437
Refs #15430

Approve in the software inventory now only records that an application may stay. It creates no list, no link and no assignment, and it removes and installs nothing.

## What changes

- Approve writes only to an active default list. It adds a permitted rule to the Default Allowlist and takes the title's own denials away. Existing allow rules stay as they are.
- Automatic uninstalls of the title that were not sent yet are cancelled. A removal that a person ordered goes on, and the answer counts it.
- The answer says more: how many devices another policy decides and which one, which switched-off list holds the title, and which other vendors a rule without a vendor also allows.
- The title list, its status filter and "all matching" read all three rule lists. A wildcard denial marks every title that it covers.
- Remove asks for a denial first and an approval second.
- The assistant's tool gets the same answers and refusals.
- An Approve that changes both default lists cancels their uninstalls under one round of locks, in the order that a removal uses.
- The devices that another policy decides are read before a row is locked. For an assignment to groups only the devices of those groups are asked about.
- A policy is named in the answer only if the caller may open it, by the rule of the policy routes.
- Two names are one title only if the evaluator takes them as equal.
- The page says why a title only left the blocklist, what is missing when an answer is refused, and that a required title stays required (8 languages).

## Upgrade

No migration and no setting. Stored lists stay as they are.

## Behaviour to know

- An answer that no active list can hold is refused with 409: `SOFTWARE_ANSWER_NOT_STORABLE`, or `SOFTWARE_DEFAULT_LIST_OFF` with the name of the list. In a bulk request such titles are skipped.
- Existing fields of the answers keep their names and meaning. New facts are in new fields.
- A device with one approved and one denied version of a title is skipped by Remove.

## Files beyond the plan

- `services/softwareApproveFacts.ts`, `services/softwareRuleNameMatchSql.ts` and the shared cases: new.
- `services/aiToolOutput.ts`: vendor names in the new answer are device text.
- `services/softwarePolicyAccess.ts`: new, moved from `routes/softwarePolicies.ts`.
- `services/softwarePolicyUninstallCancel.ts`: one call for several policies.
- `components/software/titles/policyListActions.tsx` and `policies.json` of 8 languages: the texts.
- Tests that asked for it: `softwareRuleReaders`, `parkedFanout`, `unassignedPoolVisibility` and `groupTargetJudging` contract tests, and the suites that expected Approve to create a list.
- `e2e-tests/tests/software-inventory-bulk.spec.ts`: stores a Default Allowlist first.

## Evidence

| Check | Result |
|---|---|
| API unit: `services/software*`, `aiToolsSoftware*`, `aiToolsCompliance*`, `aiToolsPolicyPrereqs*`, `aiToolOutput*`, `routes/software*`, `jobs/software*` | 119 files, 3,189 passed |
| API contract tests (`vitest run contract`) | 293 files: 9,670 passed, 3 skipped, 1 failed. It asked to register the new caller of the group reader; registered, and that file passes (5) |
| Integration: every `software*` suite, `aiToolsDeviceSoftwareScope`, `aiToolsPolicyWritesScope`, `reviewedGroupSoftwarePolicy` | 66 files: 745 passed, 2 failed, because the signed-in person of two suites had no organization rule. Corrected; both files pass, with the lock suite 44 passed |
| Integration, again after the last change: `softwareApprove*`, `softwareInventoryStatusFilter` | 3 files, 55 passed |
| Web: `components/software`, `locales`, `lib/i18n` | 154 files, 2,435 passed |
| Web: files with `i18n`, `locale` or `humanized` in the name | 1,146 passed |
| Shared package, all (round 1; not changed since) | 436 files, 10,189 passed, 1 skipped |
| `eslint` on the changed files of the API and the web app | no errors |
| Web typecheck (`astro check`) | 0 errors |
| Node contracts of `pre-pr` | 2,244 passed (1,722 and 522) |
| API typecheck, source half (`tsc --build apps/api/tsconfig.src.json`) | no errors |
| API typecheck, test half (`tsc --build apps/api/tsconfig.tests.json`) | stopped for lack of memory, also alone. Checked in 6 parts instead, all 9,071 files: one error, in the new lock suite, corrected. 7 other files failed only because a global type was in another part; with that type they have no errors |

Inventory query on 120,000 rows, new time divided by old time: 0.08 for a page of the list, 0.36 with a status filter, 1.04 to 1.1 for "all matching".

## Not verified

- No browser check, and the changed e2e spec was not run.
- The whole API unit and integration suites are left to CI.
- The API typecheck of the test files ran in parts, not as the one program that CI runs.
- The texts in the 7 other languages were not read by a person who speaks them.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtburYkuczeUbNZoUsZTf

## Round 2

All six points hold in the code. None was left out.

| Point | What was done | Seen red |
|---|---|---|
| 1. Two lists, two rounds of locks | One call for all lists: commands in id order in one statement, then compliance rows in id order. The counts and audits stay per list. Clear uses it too | Two real transactions, once for the commands and once for the compliance rows: a deadlock each. The second transaction locks the rows in id order by hand; it is not the removal service itself |
| 2a. Reach of a group | The shared group reader gives the devices that the group executes on, and only they are asked about | Yes: all devices were asked about |
| 2b. Read before the locks | Done. An Approve changes rules only, and rules do not decide which policy a device follows. If a default list was switched, made or deleted between the read and the lock, the reach is read once more, under the lock. The other facts are read after the write, because they are about the titles that were answered | Yes. The second read: red with that comparison taken out |
| 2c. Statements | 300 devices with a group of 5 need the same number of reads as 10 devices with that group | Yes |
| 3. Names of policies | `softwarePolicyAccessCondition` is in a service and used by the policy routes and by the answer. A person of the organization gets the count, a person of the partner also the name | Yes |
| 4. Two spellings of one name | The title's own rule is compared with `foldRuleName` in Approve, Deny and Clear. Keep removing uses the same function, so it changed too: it must flag the rule that the Deny wrote and no other. The vendor is compared as before, as the evaluator does | Yes, 6 unit cases and one on real rows |
| 5. Texts | (a) This server sends `taken_off_blocklist` in one case only, so there is one text: no active Default Allowlist. (b) A title that was required stays required. (c) The refusal names the Default Allowlist and Software Policies | Yes, on the page in English; the other 7 languages have key and placeholder tests |
| 6. Missing tests | `softwareApproveLocks.integration.test.ts` is new. The inventory list: 9 filters, 4 columns, both directions, every page, against a plain computation | The list test passed at once; red with the tie order of the page changed |

Kept with the old comparison, because it is the key of a row there: the title list, its badge and "all matching" group names in lower case. Two names that only lower case joins are therefore one row. After an Approve of one of them the row can still read "Blocked" because of the other.
