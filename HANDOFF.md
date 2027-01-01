# Handoff: wave A11, "Keep removing" beside an allowlist (#15444)

No pull request was opened, as asked. Branch: `feature/15430-software-approve-and-deny/wave-15444`, built on `714ee60abd`, and then **merged with the final base `ef4049f796`**.
**It may reach `main` only after wave A10.** Tip of the work branch: `56fadc67ab`. Every item of the brief is done, except what "NOT verified" and "Decisions for the owner" say.

## The merge of the base (`ef4049f796`)

Merged without a conflict. What it meant for this wave:

1. **Not ready with two sites:** "keep removing" goes through the same write and gets the same refusal. Nothing to change. New cases: one site follows an open Default Allowlist,
   the other the Default Blocklist, ready, not ready, and not ready only at the second check, for both routes. Where the allowlist *permits* the title, the answer is
   `KEEP_REMOVING_APPROVED` in all three states, as today, and nothing is stored.
2. **The second check right before the first write:** nothing of this wave stands between them. The flag and enforcement are written after the Deny.
3. **`alsoAllows`:** not used here.
4. **The vendor question:** it named the Blocklist whenever that list got a denial too. For "keep removing" it now names the list that gets the **flag**. It still names one list, as the base does; a Deny is unchanged.

## For the other waves, first

### 1. New optional fields: the name of the list (W5)

The contract names no field for the list that holds the flag. Each field below is **absent when it is the Default Blocklist alone**, so
every answer of today is unchanged, and an older server never sends one.

| Field | In | Holds |
|---|---|---|
| `lists?: string[]` | `/keep-removing`, `/stop-removing`, `keepRemoving` of `/remove` | keep: the list with the flag. Stop: the lists that changed, or whose uninstalls were cancelled |
| `autoUninstallLists?: string[]` | `/stop-removing` | the lists that `autoUninstallAlreadyOn` is about |
| `lists?: string[]` | `keepRemovingCoverage` of `/remove/preview` | the list that would get the flag |
| `keepRemovingLists?: string[]` | `/removals/summary`, per title | the lists that keep removing the title |

`governedByDefaultBlocklist` keeps its name and now counts the devices of **the list that gets the flag**. The page shows the checkbox
when it is above 0, so the checkbox now also appears where the allowlist decides.

### 2. Every answer that can name the Default Allowlist

`POST /software-inventory/keep-removing`, 200 (and `keepRemoving` in the answer of `/remove`):

```json
{ "policyId": "<allowlist id>", "lists": ["Default Allowlist"], "created": false,
  "titles": [{ "name": "Example Toolbar", "vendor": "Example Corp", "outcome": "changed" }],
  "enforcementTurnedOn": true, "autoUninstallAlreadyOn": false }
```

The refusal, 409, before anything is written. `titles` (at most 20) names the other denials and what would be installed. It is absent
when the only reason is unnamed applications:

```json
{ "error": "Enforcement is off on the Default Allowlist. Turning on keep removing would turn it on, and the list would then also uninstall other applications that it denies. Edit the list in the policy editor instead.",
  "code": "KEEP_REMOVING_WOULD_ARM_LIST", "titles": [{ "name": "Example Miner", "vendor": "Example Corp" }] }
```

The words after "would then also" are one or more of these, joined with ", and ":
- `uninstall every application that it does not name`
- `uninstall other applications that it denies`
- `install the applications that it requires, or restart their services`

The vendor question, 409: as in A10's handoff, with `"policyName": "Default Allowlist"`. With two lists it names the one that gets the flag. It is also asked when the title is denied there
already and gets the flag only now.

`POST /software-inventory/stop-removing`, 200, with a flag on both lists:

```json
{ "policyId": "<blocklist id>", "lists": ["Default Allowlist", "Default Blocklist"], "created": false,
  "titles": [{ "name": "Example Toolbar", "vendor": "Example Corp", "outcome": "changed" }],
  "autoUninstallAlreadyOn": false, "cancelled": 2 }
```

`keepRemovingCoverage` where the allowlist decides, then where the blocklist gets the flag beside an active allowlist:

```json
{ "governedByDefaultBlocklist": 1, "otherPolicies": [], "autoUninstallAlreadyOn": false, "lists": ["Default Allowlist"] }
{ "governedByDefaultBlocklist": 1, "otherPolicies": [{ "id": "<allowlist id>", "name": "Default Allowlist", "devices": 1 }], "autoUninstallAlreadyOn": false }
```

`POST /software-inventory/removals/summary`, one title (extract):

```json
{ "keepRemoving": true, "keepRemovingInactive": false, "keepRemovingEnforced": true, "keepRemovingGaveUp": 1, "keepRemovingLists": ["Default Allowlist"] }
```

The assistant, `keep_removing_off`: `lists` as above, and a rule in `stillKeepsRemoving` / `keepRemovingNotEnforced` on the allowlist has
`"policyName": "Default Allowlist"`. Its messages name the list.

Approval card of `remove` with `keepRemoving`: "… the application is added to the organization's Default Allowlist as denied and is uninstalled
from every device that list governs whenever it is found again, while enforcement is on. Enforcement is turned on for that list. It is refused
if that would also install an application, or uninstall any other one." (The last two sentences only while enforcement is off.)

### 3. Places that still say "blocklist" in a fixed text (W5)

**First, because it sends a person to the wrong list:** `apps/web/src/locales/en/errors.json` line 36 (`KEEP_REMOVING_WOULD_ARM_LIST`) replaces the
server's `error`, and `SoftwareRemovalDialog.tsx` adds the names of `titles` to it. Show the server's text when it concerns the allowlist.
**The plan's file list of W5 has `titles/` and the locales, not `components/software/removal/`. It needs that folder too.**

- `apps/web/src/locales/en/policies.json`: 3033 `keepConfirmMessage`, 3038 `enforcementTurnedOn`, 3039 `autoUninstallAlreadyOn`, 3064 `listInactive`,
  3071 `keepRemovingInactive`, 3141 `defaultBlocklist`, 3220 `keepRemovingHelp`, 3221/3222 `keepRemovingPartial_one/_other`, 3224 `keepRemovingAlreadyOn`,
  3226 `keepRemovingListChanged`, 3228 `cappedKeepRemoving`, 2881 `addedToBlocklist`, 2916 `denyMeaning`, 2799 `takenOffBlocklist`, 2893/2898 bulk. And the other languages.
- `components/software/removal/`: `keepRemovingResult.ts` (`showKeepRemovingOn` notes `DEFAULT_BLOCKLIST`), `SoftwareRemovalDialog.tsx`, `titleRemovalActions.tsx`, `TitleRemovalStatus.tsx`.
- `components/software/titles/`: `policyListActions.tsx`, `ListTakeoverDialog.tsx`, `defaultListNotes.ts`, `columns.tsx`.
- Documentation: `apps/docs/src/content/docs/features/software-inventory.mdx` (from about 551, mainly 576 to 583), `ai.mdx` 703.
- API texts outside this wave's files: the approval card of `keep_removing_off` ("The application is not taken off the Default Blocklist.", `softwareRemovalImpact.ts`;
  an existing test pins it, so it stays), `aiToolExposure.ts` 263, and comments in `aiGuardrails.ts`, `aiToolSchemasSoftware.ts`, `packages/shared` (`errorCodes.ts`, `validators/softwareRemoval.ts`).

## What was asked for, and where it stands

| Asked | State |
|---|---|
| The flag on the title's own rule in `denied`, and enforcement on, in the transaction of the Deny | done |
| Refused when enforcement would do anything else, before anything is written, for both routes | done; 5 kinds of list with a real database. Each list is then enforced by hand, and the real compliance pass and uninstall job do what was refused |
| A list that is enforced already needs no refusal | done |
| Judged again after the write | done: what the list does by itself on the row that the update returns, and which devices it decides |
| Same permission and MFA, same order | done: the same answers on both lists |
| `deferFinish`, the undo, the order of the locks | kept; both lists FOR UPDATE, Allowlist before Blocklist |
| Two lists | done: the flag on the one that decides, a plain entry on the other |
| "Stop removing" with a flag on both | takes it off every default list, switched off or not, and cancels for each. `policyId` is the Blocklist when that one changed; `cancelled` is the sum; one audit per list |
| Not ready | refused before anything where `denied` would be filled; the blocklist path as before |
| Status line, coverage, run, Clear (all matching) | read either list |
| `softwareRuleReaders.contract.test.ts` | the two waiting entries are replaced; `softwareRemoval/preview.ts` is new there |
| A device that gave up starts again; the wait of a new denial | done |
| Approval card | done for `remove`; `keep_removing_off` see above |

## Deviations

1. **`jobs/softwareRemediationWorker.ts` is changed, which the plan does not give to this wave.** The install job now takes the policy `FOR KEY SHARE`
   before the device, in the order of the uninstall job. An allowlist can install, and a removal run now holds it FOR UPDATE and then waits for its
   devices, so without this the two could wait for each other.
2. The new fields of section 1.
3. The integration cases are in a new suite, `softwareKeepRemovingAllowlist.integration.test.ts`, and not in the two suites the plan names. It needs the readiness check and the queues replaced.
4. A **permitted** title with a catalog item counts as "installs" while automatic install is on: it is not installed, but its services would be restarted. This can refuse a list where nothing would start.
5. Three 500 answers that should not occur say "The default list was not written" and no longer name the Blocklist.
6. `packages/shared/src/types/softwareRemoval.ts` and `actionIntents/softwareRemovalImpact.ts` are changed for the fields and the card.

### Existing tests that changed

- `softwareSideBySide.integration.test.ts`, `"keep removing" is refused where the allowlist decides`: that is now allowed. The case is kept for where **neither** list decides.
- `softwareInventoryDefaultLists.test.ts`, `is refused for "keep removing" before anything is written`: removed with the parameter `blocklistOnly` it tested.
- No test of the "keep removing" suites themselves changed.

## Look at it in a browser

One organization with two devices, every server on this version.

1. A "Default Allowlist" that decides the devices, open to unlisted software, enforcement off. Software, a title, Remove with "Keep removing". The policy then has the title under denied, enforcement is on, and no blocklist was made.
   **Known until W5:** the page still speaks of the blocklist.
2. Install the title again on a device: after the next compliance check it is uninstalled. An unlisted title stays.
3. The same with a second denied title that is set to be removed, or with a strict list and automatic uninstall on: refused, nothing changed. **Known until W5:** the text names the blocklist.
4. "Stop removing": the title stays denied and is not uninstalled again.
5. A blocklist for the organization and an allowlist for one site: the preview counts the devices of the blocklist and names the allowlist for the others.

## For the next waves

- `defaultListsByMode()` and `listForKeepRemoving()` (`softwareInventoryDefaultLists.ts`) say which rows can hold the flag and which one gets it.
- `startedByEnforcement()` (`softwareKeepRemoving.ts`) says what an allowlist starts by itself once it is enforced.
- `blocklistOnly` is gone from `placeDenial`, `previewDefaultListChange` and `applyDefaultListChange`.

## Decisions for the owner

1. Deviation 4: refuse for restarted services too (chosen, because the brief says "anything beyond the title"), or only for installs?
2. **A rare lock cycle that the blocklist already had now also covers the allowlist.** A removal run with "keep removing" holds the list and then waits for the compliance rows of its devices;
   the result of another uninstall on such a device updates its row and then writes an audit that refers to the list. Postgres ends one of the two. Traced in the code
   (`settleAutomaticAttempts` in `softwareRemoval/run.ts`, `handleSoftwareRemediationCommandResult` in `routes/agents/helpers.ts`), not reproduced, and not changed here. Worth an issue of its own.

## Review

Review run: in-session reviewer subagent. It read the code and ran nothing. Seven findings:

| Finding | Result |
|---|---|
| Lock cycle with the install job | fixed, with a test that was red first |
| Lock cycle with an uninstall result | not changed, decision 2 |
| The assistant named the Blocklist for an allowlist's automatic uninstall | fixed, red first |
| Fixed texts of the page | W5, section 3 |
| Other API texts | W5, section 3 |
| A rule for the chosen title itself was called an install, so the reason was wrong | fixed, red first |
| A permitted title with a catalog item refuses | kept, decision 1 |

It also asked for the "judged again" cases on a list that is enforced already: added.

## Checks (on the merged branch, unless said)

- `vitest run --config vitest.integration.config.ts`, 47 software suites (keep removing, side by side, deny, approve, takeover, removal, inventory, policies, remediation): 897 passed, 1 failed. The failure is the setup check of `softwareRemovalWait.integration.test.ts` ("the fixture: against the id order"). It also fails now and then on the base without this change (1 of 8 runs). That group passed 3 of 3 times when run alone.
- New suite `softwareKeepRemovingAllowlist.integration.test.ts`: 48 passed
- Unit suites of the software services, routes and jobs: 1039 passed (40 files)
- Unit suites of the assistant and the approvals (before the merge of the base): 11854 passed
- `vitest run contract`: 9706 passed, 3 skipped (295 files)
- `pnpm pre-pr`: 64 passed, 0 failed, with the typecheck of `@breeze/api`, `@breeze/web` and `@breeze/shared`

The flaky setup check is not from this wave and was not changed: it needs three updated rows to lie in the table in one given order, and gives up after 20 tries. A second run of that suite beside the new one failed on the same group too; the message of that run was not kept.

Refused calls: none. The pushes of the work branch went through its hook.

## Seen red first

- Unit: 13 of 46 cases failed before the change (no `denied`, no `startedByEnforcement`, the card named the Blocklist).
- The new integration suite: 28 of 31 failed, because "keep removing" was refused or the flag in `denied` was not read. The 3 others describe what must stay.
- Written after the code: "judged again after the write" (6), the held configuration policy, and the `deferFinish` undo. For the first, both re-checks were switched off and all 6 failed.
  For the second, the code was made to wait, and the test hung instead of ending. The `deferFinish` undo was never seen red.

## NOT verified

- Nothing was looked at in a browser, and no real agent uninstalled anything.
- The two lock cycles were traced in the code. The test for the install job proves the order of its locks, not a deadlock.
- The suites of the assistant and the approvals were not run again after the merge, apart from `approvalCardDetail` and `aiToolsSoftware*`.
- The whole API and web unit suites, and the integration suites not named above: left to CI.

## Release note

(The plan puts it in W5; the line for it.) **Keep removing** now also works for organizations whose devices follow the Default Allowlist: the application is denied on that list and uninstalled whenever it is found again. It is refused when turning on enforcement would also install or uninstall anything else.

## Pull request text

Title: `feat(software): keep removing beside an allowlist`

````markdown
**May reach `main` only after wave A10 (#15443).** See "Releases and compatibility" in the plan.

## What changes

"Keep removing" now works where the Default Allowlist decides the devices.

- The flag goes on the title's own rule in `denied` of that list, and enforcement is turned on for it, in the transaction that stores the Deny. Where the Default Blocklist decides, nothing changes.
- Turning enforcement on for an allowlist can install what it requires and uninstall what it does not name. So the request is refused with `KEEP_REMOVING_WOULD_ARM_LIST`, before anything is written, when it would do anything beyond the chosen title. A list that is enforced already needs no such refusal.
- After the write it is judged again: what the list does by itself, and which devices it decides. If that differs, nothing is stored.
- With both lists, only the one that decides gets the flag. The preview counts the devices of that list and names the allowlist for the others.
- "Stop removing" takes the flag off every default list of the organization and cancels for each.
- The status line, the coverage, the count of Clear, the assistant and the approval card read either list and name it. New optional fields: `lists`, `keepRemovingLists`, `autoUninstallLists`. They are absent when it is the Default Blocklist alone.
- Permissions and the second factor are the same as on a blocklist.

## Files outside the wave's list

- `jobs/softwareRemediationWorker.ts`: the install job takes the policy before the device, as the uninstall job does. A removal run now holds an allowlist and then waits for its devices, so both need the same order.
- `services/softwareInventoryPolicy.ts`, `softwareInventoryDenial.ts`, `softwareInventoryDefaultLists.ts`: `blocklistOnly` is gone, and the question names the list that gets the flag.
- `services/actionIntents/softwareRemovalImpact.ts` and `packages/shared/src/types/softwareRemoval.ts`: the card and the optional fields.
- `softwareRuleReaders.contract.test.ts`: the two entries that waited for this wave.

## Existing tests that changed

- `softwareSideBySide.integration.test.ts`: "keep removing" is refused where *neither* list decides. Before, it was refused where the allowlist decides.
- `softwareInventoryDefaultLists.test.ts`: the case of the removed parameter `blocklistOnly`.
- No test of the "keep removing" suites changed.

## Evidence

- `vitest run --config vitest.integration.config.ts`, 47 software suites (keep removing, side by side, deny, approve, takeover, removal, inventory, policies, remediation): 897 passed, 1 failed. The failure is the setup check of `softwareRemovalWait.integration.test.ts` ("the fixture: against the id order"). It also fails now and then on the base without this change (1 of 8 runs). That group passed 3 of 3 times when run alone.
- New suite `softwareKeepRemovingAllowlist.integration.test.ts`: 48 passed
- Unit suites of the software services, routes and jobs: 1039 passed (40 files)
- Unit suites of the assistant and the approvals (before the merge of the base): 11854 passed
- `vitest run contract`: 9706 passed, 3 skipped (295 files)
- `pnpm pre-pr`: 64 passed, 0 failed, with the typecheck of `@breeze/api`, `@breeze/web` and `@breeze/shared`

Each refused kind of list is then enforced by hand in the test, and the real compliance pass and uninstall job do what was refused.

Review run: in-session reviewer subagent

## Not verified

- No browser, and no real agent.
- The web page still says "blocklist" in fixed texts, also for this refusal (wave W5).
- The whole API and web unit suites, and the integration suites not named above, are left to CI.

Closes #15444
Refs #15430

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MjuNYKEYo7H5sayK8N
````

## Round 2

Tip of the work branch now: `4cf945e903` (one commit on `56fadc67ab`; no branch merged, no pull request). Where this section and the text above differ, this section is right.

### What changed

1. **The servers are asked for a flag in `denied` too.** A title that the Default Allowlist denies already, and that would get the flag, or whose list would get enforcement, now needs the same two answers as a new entry:
   before the lock (`checkKeepRemovingListAnswers`), and under the lock as the last step before the update in `denyAndArm`. The refusal is the same 409 `SOFTWARE_LIST_ANSWERS_NOT_READY`.
   A refusal at the second check also undoes the Deny, so an entry for the Default Blocklist is not stored either. Not asked: a flag on the Default Blocklist, and a title whose flag is set on a list that is enforced already.
   With a **new** entry in `denied`, the second check now runs twice under the lock: before the Deny, and before the flag.
2. **The approval names the second list.** New optional fact `alsoDeniedOn: { name, uninstalls? }` of `readDenialFacts`, so the stored summary and the chat card say the same:
   "The application is also denied on the Default Allowlist." and, when that list is enforced with automatic uninstall on:
   "The application is also denied on the Default Allowlist, which is enforced with automatic uninstall on, so it is uninstalled from the devices that list decides as well."
   The same with the Default Blocklist as the second list. Nothing is said when the second list denies every version of the title already, or is switched off.
   **`describeDenyImpact` had the same gap** and now has the same sentence. Where it applies and the Blocklist decides, the general words ", and to the Default Allowlist as denied if the organization uses one" are left out, so that the list is named once.
3. **The written row is read.** The update also returns `enforceMode`. A row that is not enforced, or a title whose own denial does not have the flag, is `PolicyChangedDuringWriteError` (409 `SOFTWARE_POLICY_CHANGED`, nothing stored). This is checked on both lists.

Files: `softwareKeepRemoving.ts`, `softwareInventoryPolicy.ts`, `softwareInventoryDefaultLists.ts` (new `keepsRemovingAlready`), `softwareInventoryDenial.ts`, `actionIntents/softwareRemovalImpact.ts`, a comment in `softwareListAnswersReady.ts`, and two test files.
No existing test was changed. Decisions 1 and 2 above are answered and stay as they are.

### Seen red first

20 new cases in `softwareKeepRemovingAllowlist.integration.test.ts`; 18 failed before the change. The other 2 describe what must stay (flag set and enforced: nothing asked or written; a flag on the Blocklist asks nothing).

- Point 1: 5 cases. The flag was stored although a server was not ready, at the first or at the second check.
- Point 2: 5 cases, and 1 unit case in `approvalCardDetail.test.ts`. The sentence was missing.
- Point 3: 8 cases, with a database trigger that changes the row during the write. The request was answered as done.

### Numbers (at `4cf945e903`)

| Checks | Files | Result |
|---|---|---|
| Integration: every `softwareKeepRemoving*`, `softwareSideBySide*`, `softwareDeny*`, `softwareApprove*`, `softwareRemoval*` suite | 15 of 15 (of 74 `software*` suites) | 521 passed, 1 failed, see below |
| of these, the new suite | 1 of 1 | 68 passed |
| Integration: `services/actionIntents` suites that need the database | 3 of 3 | all passed |
| Unit: software services, routes, jobs | 92 of 92 | 2662 passed |
| Unit: `services/actionIntents`, `approvalCardDetail`, `aiToolsSoftware*` | 89 of 89 | 2831 passed |
| `vitest run contract` | 295 of 295 | 9706 passed, 3 skipped |
| `pnpm pre-pr` | | 64 passed, 0 failed, with the typecheck of api, web and shared |

**The one failure** is the setup check of `softwareRemovalWait.integration.test.ts`, case "remediate now" ("the fixture: against the id order"). It failed in both runs beside other suites in this round.
The whole suite alone then passed 3 of 3 times on this branch and 3 of 3 on the base `ef4049f796` (65 cases each), and its group alone 5 of 5 on each.
The check (`helpers/complianceRowOrder.ts`) looks at the order of three rows on disk, before the tested code is called, and this branch does not change it. So it is not a result of this wave, but **it can turn CI red** and is worth a fix of its own.
It was not run beside other suites on the base in this round.

Not run in this round: the other 59 `software*` integration suites, which Round 1 ran in part; the whole API and web unit suites; a browser.

### Pull request text: what is no longer true

- "After the write it is judged again: what the list does by itself, and which devices it decides." Replace by: "After the write it is judged again: that the list is enforced and the title has the flag, what the list does by itself, and which devices it decides."
- "the approval card read either list and name it": add "The approval of a Deny or of Keep removing also names a second default list that gets the denial, and says when that list uninstalls by itself."
- Add under "What changes": "While a server of an older version runs, a flag or enforcement for a title in `denied` is refused like a new entry, with `SOFTWARE_LIST_ANSWERS_NOT_READY`."
- "Files outside the wave's list", `softwareInventoryPolicy.ts` and the two beside it: add "and the check of the running servers covers the flag".
- "Evidence": replace the numbers by the table above. The 47 suites with 897 passed and the 11854 passed are results of `56fadc67ab` and earlier.

Also no longer complete in the text above: the row "Not ready" in "What was asked for", and the example of the approval card in section 2, which now ends with the sentence on the second list where there is one.
