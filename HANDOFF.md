# Handoff, round 2: policies, baselines and hardening say what really happens

- PR: #15105, https://github.com/LanternOps/breeze/pull/15105
- Branch: `fix/policies-baselines-results`, tip `7c2ff066a1`, base `main`. Not merged, no issue closed.
- This file replaces the handoff of round 1.

## Each point

| # | State | Notes |
|---|---|---|
| 1 Rules that saved before | done | `complianceRuleProblems.ts` follows `readString`, `readNumber` and the rule functions of the evaluator. The table of cases is `complianceRuleProblems.test.ts`. The form shows the value the evaluator uses. |
| 2 A refused save leads to the rule | done | Focus also at the second Save and with the set folded again. The banner names the set, a set with a problem has the mark "Incomplete". |
| 3 Stored `null` in the rules | done for the page, **the server cannot save every such set** | The tab opens, skips the entry and sends it back in its place. See "What the server would have to send", first line. |
| 4 "Not saved: Not saved:" | done | Compliance and Backup, 8 locales. |
| 5 Backup refusal disappears | done | It stays until a save or an edit (`onEdit`, a new optional property of `FeatureTabShell`). |
| 6 Words for a failed step | done | See below. |
| 7 Repeated reads | done | `entityReads.tsx`: one list and each stored name once per tab. A failed read is not kept. |
| 8 `automations.mdx` | done | |
| 9 Comment about `featureLinks.ts` | done | Corrected. Unknown types, operators and systems are shown, kept and not refused. |
| 10 Tests for unguarded behaviour | done | Each test was seen failing with its guard taken out. |

**Skipped steps (point 6).** Not a failure on the server: a script or command held back by a maintenance window, software for an unsupported system, software that is already current. A failure on the server: a script or command set to "Skip" when the device is offline. The sentence therefore names the first three and does not say "skipped" in general.

One rare exception is not in the words: when a stalled run is taken up again and a script has failed on the device in the meantime, the server does skip the remaining steps.

## What a person sees differently (round 2)

1. A policy with a disk space rule of 0 GB, or with the value in the older field, can be saved again and shows the value that counts.
2. A refused Save opens the rule set, goes to the field and names the set.
3. A stored rule type or system that the page does not offer is shown as it is stored. Before, the first choice in the list appeared to be selected.
4. The backup message says that nothing was saved until the person saves or edits.
5. One sentence above the three failure choices says what counts as failed.

## Release note

- Configuration policies: the choices for a failed automation step now say what happens. "Notify" stops the remaining steps on that device; it always did, but the text said that it continues. Only a step that cannot be started or sent counts as failed.
- Compliance rules that could only fail are no longer saved; Save names the rule set and goes to the field. Disk space rules save the value they show, and required software asks for a version or "Any version".
- The backup tab no longer says that a provider does not support a lock when the destinations could not be read.
- Pickers and CIS hardening lists say when they show only a part. Stored choices are never shown as empty.
- Audit baselines confirm Approve, Reject and Execute, with the number of devices asked, left out and failed.
- A CIS scan says "queued" only when it was queued.

Existing compliance rules that could only fail are not changed by the update. They are marked when someone presses Save on that tab, and must be completed before the tab can be saved.

(Round 1 said that they are marked when the policy is opened. That was wrong.)

## What the server would have to send

- `apps/api/src/services/configurationPolicy.ts`, `compliance` case: the search for the first script reads `r.remediation` of every entry, so a `null` before the first script rule throws and the save fails (found by reading, not run). The page shows an error and nothing is lost, but the set cannot be saved. `r?.remediation` is enough. The evaluator also counts a `null` entry as an invalid rule, so such a set fails on every device.
- Policy, script, channel and software lists: search, and "include this id", so that a stored choice always comes with its name.
- A route for one notification channel by its id.
- `POST /cis/scan`: a `reason` when no device is eligible, and `deviceCount` also when a job was queued.
- CIS lists: search and paging on the server, so that the page can offer more than the first 200 rows.
- `POST /audit-baselines/apply`: a command that was cancelled at delivery is listed under `queued` although it carries an error. Until that changes, "asked" can include such a device.

## Review summary

Review run: in-session reviewer subagent, on the new commits only. Five findings.

- Fixed, red first: unknown rule type and system looked like the first choice; "a skipped step does not" was false for "Skip" on an offline device; the last visible rule could be deleted when a `null` entry remained.
- Not fixed here, server: the `null` entry above.
- Accepted: the resumed run above.

The fixes had no second review.

## Checks

On the tip of the PR branch, after the merge of `main`:

| Check | Result |
|---|---|
| Web suites: `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, `configurationPolicies`, `automations`, `auditBaselines`, `cisHardening` | first run: 251 of 252 files, 4035 passed, **1 failed**, 1 todo; second run: 252 files, 4036 passed, 1 todo |
| `pnpm pre-pr` | 58 passed, 0 failed, 0 skipped |
| `npx astro check` | 0 errors, 0 warnings |
| `npx vitest run contract` in `apps/api` | 284 files, 9467 passed, 3 skipped |

The one failure: `ConfigPolicyDetailPage.test.tsx`, "with nothing unsaved, a re-read answered 403 shows that answer". The title of the browser tab still had the old text when it was read. The file passed three times alone and in the second run. This PR changes neither the test nor the title code, so it is probably a timing problem of that test; that is not proven.

`pre-pr` chose no API typecheck, because the PR changes nothing under `apps/api`.

CI on this tip, one look: 64 checks passed, 28 skipped, 1 still running, none failed. `main` moved by 2 commits after the merge (the viewer and an e2e test); they are not merged in.

### Seen red first

- 38 tests for points 1 to 7, with the old code; 6 for the findings of the review.
- One more test (a failed read inside one tab) was first red because the shared reads did not exist yet.
- Point 10, by taking the guard out: late answer for an earlier id, earlier name while the new one is read, earlier policy name in the software and peripheral tabs, organization default without a lock, stored provider lock while unread, Execute while a request runs. One test failed each time.

## Refused calls

None.

## Not verified

- Nothing was looked at in a browser or against a running server.
- Whole API unit suite, whole web suite, integration suites: left to CI.
- Translations are not read by native speakers.

## Decisions for the owner

- **The `null` entry on the server.** Recommended: a small API fix as a follow-up; this PR stays web and docs.
- **0 GB.** A typed 0 is accepted, because the server passes it. Only an empty field is refused.
- **Lists are read once per open tab.** A script made in another window appears in the picker after the tab is opened again.
