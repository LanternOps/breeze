# Handoff: wave A9, Deny is one unit, and asks (#15439, part of #15430)

Work branch: `feature/15430-software-approve-and-deny/wave-15439`, started from `feature/15430-software-approve-and-deny/waves-5-to-11` (`4c0761dfae`).
Tip of the work branch: `714f433b79`, pushed.
PR: none, by instruction. The finished text is under "Pull request text".

**Before these waves go to `main`:** the migration of wave A5, `2027-03-05-160000-software-compliance-in-force.sql`, now sorts before the newest one on `main` (`2027-03-05-160500-policy-predicate-canary-tables-6.sql`). It has to get a later name. This wave did not rename it, because it belongs to A5 and the other waves share it. Until then the pre-push hook refuses every push of a branch that holds it.

## The answers that the web page reads

Checked against the fixture of wave W3 (`873561fb0c`) by one test over all four routes: `every route answers a question in the shape that the page reads`.

`POST /software-inventory/deny`, `/bulk` (`action: "deny"`), `/keep-removing`, and `/remove` with `keepRemoving: true` return the same two questions and take `confirm` beside their body.

**1. Another policy's devices, or stored rules, come into it. 409:**

```json
{
  "error": "\"Default Blocklist\" would decide 13 devices that it does not decide now. Nothing was saved. Reload the page to see what this changes, then confirm it.",
  "code": "SOFTWARE_POLICY_TAKEOVER_UNCONFIRMED",
  "takeover": {
    "displaced": [
      { "name": "Front Office Blocklist", "partnerWide": false, "deviceCount": 12 },
      { "name": null, "partnerWide": true, "deviceCount": 1 }
    ],
    "gainedDeviceCount": 13,
    "futureDevices": false,
    "storedRuleCount": 4,
    "removing": {
      "count": 2,
      "rules": [
        { "name": "Example Toolbar", "vendor": "Example Inc", "waitHours": 24 },
        { "name": "Old*", "vendor": null, "waitHours": 24 }
      ]
    }
  },
  "confirmCode": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
}
```

`removing` also counts the titles of the request where the list uninstalls everything on it by itself. At most 50 rules are named; `count` is the whole number.

**2. The same name from other vendors. 409** (`titleCount` is the whole number; at most 50 rows are in `titles`):

```json
{
  "error": "This also denies \"Zoom\" from \"Zoom Video\" and 1 more, because an entry without a vendor covers every vendor. Nothing was saved. Reload the page to see them, then confirm it.",
  "code": "SOFTWARE_DENY_OTHER_VENDORS",
  "titles": [{ "name": "Zoom", "vendor": "Zoom Video" }, { "name": "Zoom", "vendor": "Other Vendor" }],
  "titleCount": 2,
  "confirmCode": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
}
```

**The yes.** The same request again, with the code of each question that was answered yes:

```json
{ "softwareName": "Zoom", "confirm": { "otherVendors": "bbbb…", "takeover": "aaaa…" } }
```

The questions come one after the other, the vendors first. So the second request carries `otherVendors`, and the third carries both. If something changed in between, the same question comes again with a new code. A code without a question is ignored.

**3. Refusals. 409:**

```json
{ "error": "\"Default Blocklist\" is switched off, so this answer was not saved. Switch the list on under Software policies, then try again.", "code": "SOFTWARE_DEFAULT_LIST_OFF", "lists": ["Default Blocklist"] }
```
```json
{ "error": "The rule \"Zoom*\" on the \"Default Allowlist\" requires this application, so nothing was saved. Remove or narrow that rule under Software policies, then try again.", "code": "SOFTWARE_TITLE_REQUIRED", "titles": [{ "name": "Zoom", "vendor": null }], "rule": { "name": "Zoom*" } }
```
```json
{ "error": "Breeze installs this application on devices of this organization, by the configuration policy \"Security baseline\", so nothing was saved. Change the security agents setting of that policy first.", "code": "SOFTWARE_MANAGED_BY_POLICY", "titles": [{ "name": "Example Agent", "vendor": "Example Corp" }], "configPolicyName": "Security baseline" }
```
(`configPolicyName` is `null`, and the sentence says "a configuration policy", for a person who may not see it.)
```json
{ "error": "This policy changed while you were editing it. Reload and try again.", "code": "SOFTWARE_POLICY_CHANGED" }
```
```json
{ "error": "This organization has more than 500 assignments to single devices that carry a software policy. What \"Default Blocklist\" would take over cannot be worked out for so many, so nothing was saved. Assign those configuration policies to groups or sites, or link \"Default Blocklist\" in \"Default Blocklist Config\" and assign that to the organization, then try again." }
```
(The last one has no code: show the sentence.)

In bulk, `SOFTWARE_TITLE_REQUIRED` and `SOFTWARE_MANAGED_BY_POLICY` skip their title and the others are written: `{ "succeeded": 1, "skipped": 1, "skippedReasons": { "SOFTWARE_TITLE_REQUIRED": 1 }, … }`. If every title is skipped, nothing is written and nothing is asked.

**4. The link could not be written. 503**, nothing is stored:

```json
{ "error": "The organization's default configuration policy could not be linked to the list, so nothing was saved. Try again." }
```

**5. Success** no longer carries `defaultConfigPolicyLink` (the type stays): `200 { "success": true, "policyId": "…" }`, or `201` when the list was created.

## What was asked for, and where it stands

- One unit (rule, link, assignment, enforcement, flag): done, proven on a real database with refused and failed writes.
- The question, its code, judged again after the write: done.
- The lock order in one comment at `takeDefaultListsLock`; two Denies and an Approve at once, in both arrivals: done.
- Refusals (list off, required, managed): done.
- What the rule covers (version limit, catalog limit, `since`, other vendors): done.
- Gained devices start their wait now: done.
- Assistant (facts, approval text, pinned code, a person's approval only): done.
- `software_list_answers` in `SERVER_FEATURES`: done.

## Deviations

0. This handoff branch starts from `main`, not from the tip of the work branch (see "Refused calls").
1. New service file `services/softwareInventoryDenial.ts` (question, locks, waits) and new leaf `services/actionIntents/approvalDenialFacts.ts` (facts for the approval text). The plan names no file for either; `softwareInventoryPolicy.ts` would have grown by 400 lines.
2. Files outside the plan's list, each for one reason: `db/index.ts` (`withDbTransactionAndItsCommitWork`: a rollback of it also drops the audits that were waiting for the commit), `services/softwareRemoval/run.ts` (what ends a removal with keep removing also returns its warning), `services/softwareListTakeover.ts` (the titles of the request count in `removing`), `services/aiToolOutput.ts` (`configPolicyName` is treated as untrusted text), `actionIntents/softwareRemovalImpact.ts` and `approvalOrgName.ts`, `aiAgentSdk.ts` (the chat card), and the entries that contract tests ask for.
3. `confirm` is its own schema, `softwareListConfirmSchema`, in `validators/softwareInventoryBulk.ts`.
4. More than 500 single-device assignments that carry a software policy: refused in words, only when the list would newly come into force.
5. "Keep removing" holds the list more strongly than a Deny. So it does not wait for a row of a configuration policy or a compliance row that somebody else holds: after five tries it answers `SOFTWARE_POLICY_CHANGED` and nothing is stored.
6. `SOFTWARE_TITLE_REQUIRED` also has `rule.name`, and the vendor question `titleCount`. Both are additions.

## What the next waves must know

- **A10/A11**: `denied` is not written anywhere. `planDeny` in `softwareInventoryDefaultLists.ts` is the place where a Deny picks its list. Every new path that puts the list into force has to go through `judgeDenial` and `assertWrittenAsJudged`.
- **Any new write inside a removal with keep removing** has to run inside `undoneWhenHeld`.
- **SERVER_FEATURES** now has an entry, so workers get a name and the scheduler keeps its note in Redis. Another plan adds its line to the same array: keep both lines when merging.
- A2 to A8 are in the base branch. They are not on `main` yet: this wave must not reach `main` before them.

- **The base has one red test**: `offsetPaginationOrdering.test.ts`, about the order of a paged query in `softwarePolicyRemediationPreview.ts` (wave A6). Fix it there before the waves go to `main`.

## To look at in a browser (needs W3)

1. Assign a software policy to an organization through a partner-wide configuration policy. Under Software, Titles, choose Deny on one title. Expected: the question, with "another policy" or the policy's name, and the number of devices. Cancel: no Default Blocklist exists.
2. Deny again and confirm: the list exists, and "Default Blocklist Config" is assigned to the organization. Deny a second title: no question.
3. Deny a row without a vendor whose name has other vendors: the vendor question comes first.
4. Ask the assistant to deny a title in step 1's state: it explains what changes. Agree: the approval names the devices and policies. Approve: saved.

## Release note

Denying an application asks first when it would change which software policy decides a device, or start removals that are already stored. If the denial cannot be put into force, nothing is saved.

Upgrade notes, first line: Update all services together, the worker too. First restart a server that was started while Redis was away. Redis must allow Breeze the commands `CLIENT SETNAME` and `CLIENT LIST`, or these answers stay refused, and the log says why once an hour. After an array was filled, go back no further than release 1.

## Review

Review run: in-session reviewer subagent, once, on the diff from the start commit. Four findings, all fixed, each with a test:
- an undone removal with keep removing left an audit of a command that does not exist, and a queued check;
- keep removing and an edit of the configuration policy could stop each other (deadlock, answered as 500);
- the facts in the approval text are read for a caller who may write the organization's default lists (new test);
- the name of a configuration policy reached the model in a sentence instead of as data.

Two things the reviewer did not check: the web wave, and whether a command-result handler can wait for the organization's export lock while it holds a compliance row that a confirmed Deny waits for.

## Checks

| Check | Result |
|---|---|
| `npx vitest run -c vitest.integration.config.ts` on the software, relay-permit and server-feature suites (real PostgreSQL and Redis) | 26 files, 539 passed |
| of these, `softwareDenyUnit.integration.test.ts` (new) | 52 passed |
| `npx vitest run contract`, in four parts | 293 files, 9675 passed, 3 skipped |
| API unit suites: software, assistant tools, chat SDK, action intents, server features, release worker, `src/db` | 21882 passed, 1 skipped, 1 failed (below) |
| `packages/shared`: `softwareInventoryBulk`, `softwareRemoval` | 37 passed |
| `pnpm pre-pr` (Node contracts, lint, typecheck of API, web and shared) | exit 0 |

The one failure is in the starting commit too: `src/db/offsetPaginationOrdering.test.ts` names `services/softwarePolicyRemediationPreview.ts`. This wave changes neither file.

Seen red first: `softwareDenyUnit` 37 of 45 before the implementation (rule stored without its link, no question, missing codes); the 16 new assistant and server-feature cases against the old sources; the three deadlock cases (`deadlock detected`), the leftover audit (2 instead of 1), the titles of the request in `removing`, and the unfenced policy name. The cases for the planning functions and the shared validators were written after the code.

Refused calls: the pre-push hook refused this handoff branch when it started from the tip of the work branch, because of the migration above. The hook was not bypassed: this branch starts from `main` instead, with the one new file. An undivided run of the contract tests lost one worker to the memory limit; the run in four parts is the one that counts. Nothing was written to GitHub except the two branches.

## Not verified

- No browser, and the web wave was only read.
- The whole API suite, the whole web suite and the other integration suites: left to CI.
- No run with a real model: the assistant was tested through its handler, its approval and the release.
- Two server versions at the same time were not run for this wave.

## Decisions for the owner

1. **500 single-device assignments**: is a refusal right, or should the limit be higher? Taken: 500.
2. **The number of devices where a Deny holds** (spec §4.5 and §5) is not in the success answer: the plan gives it to Approve (A7) and does not list it for A9. Should a later wave add it?
3. **The assistant asks twice**: the first call is approved, then refused with the question, and the confirmed call needs a second approval. The first approval text says that nothing is saved yet. Taken, because only the server may make the code.

## Private

One private note for the orchestrator: look at `apps/api/src/services/actionIntents/orgWideGovernanceTools.ts` and the entry of `manage_software_inventory`.

## Pull request text

**Title:** `feat(software): Deny is one unit with its link, and asks before it takes over devices (#15439)`

````markdown
Closes #15439
Refs #15430

Denying an application, and "keep removing", now store the rule, its link, the assignment, the enforcement and the flag together or not at all. Before the first write they ask when more would change than the one entry.

**Base:** this needs waves A2 to A8 (`feature/15430-software-approve-and-deny/waves-5-to-11`).

### What changes
- **One unit.** A refused or failed link stores no rule. A failed link answers 503, and nothing is saved.
- **Two questions**, each a 409 with its facts and a `confirmCode`: `SOFTWARE_POLICY_TAKEOVER_UNCONFIRMED` (devices change hands, or stored rules come into force) and `SOFTWARE_DENY_OTHER_VENDORS` (an entry without a vendor covers other vendors too). The same request with `confirm` goes on. The state is judged again after the write and before the commit; if it changed, the question comes again.
- **The code is no permission.** Every check runs with and without it, in the same order.
- **Refusals:** a switched-off list, a title that another rule requires, a title that Breeze installs. In bulk the last two skip their title.
- **The wait** before an automatic uninstall starts now on devices that the list gained.
- **Assistant:** it gets the facts. The approval names the policies, devices and rules that would remove software, and pins the code. A code counts only from an approval that a person decided.
- An ordinary Deny that changes nobody's policy asks nothing and works as before.
- This build names the server feature `software_list_answers`.

### Files beyond the plan
`services/softwareInventoryDenial.ts` and `services/actionIntents/approvalDenialFacts.ts` are new. `db/index.ts` gains `withDbTransactionAndItsCommitWork`, which also drops the work that waits for the commit when its savepoint rolls back. Small changes: `softwareRemoval/run.ts`, `softwareListTakeover.ts`, `aiToolOutput.ts`, `aiAgentSdk.ts`, `softwareRemovalImpact.ts`, `approvalOrgName.ts`. Contract tests asked for entries in six files.

### Decisions
- More than 500 assignments to single devices that carry a software policy: refused in words when the list would newly come into force.
- "Keep removing" does not wait for a row that an edit holds; it answers `SOFTWARE_POLICY_CHANGED` and stores nothing.

### Evidence
| Check | Result |
|---|---|
| `npx vitest run -c vitest.integration.config.ts` on the software, relay-permit and server-feature suites (real PostgreSQL and Redis) | 26 files, 539 passed |
| of these, `softwareDenyUnit.integration.test.ts` (new) | 52 passed |
| `npx vitest run contract`, in four parts | 293 files, 9675 passed, 3 skipped |
| API unit suites: software, assistant tools, chat SDK, action intents, server features, release worker, `src/db` | 21882 passed, 1 skipped, 1 failed (below) |
| `packages/shared`: `softwareInventoryBulk`, `softwareRemoval` | 37 passed |
| `pnpm pre-pr` (Node contracts, lint, typecheck of API, web and shared) | exit 0 |

The one failure is in the starting commit too: `src/db/offsetPaginationOrdering.test.ts` names `services/softwarePolicyRemediationPreview.ts`. This wave changes neither file.

Review run: in-session reviewer subagent. Four findings, all fixed with tests.

### Not verified
- No browser. The web half is wave W3.
- The whole API and web suites and the other integration suites are left to CI.
- No run with a real model.

### Release note
Denying an application asks first when it would change which software policy decides a device, or start removals that are already stored. If the denial cannot be put into force, nothing is saved.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtbutRyvPAjGoB6EcY9x1
````
