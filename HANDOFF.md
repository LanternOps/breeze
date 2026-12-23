# Handoff: policies, baselines and hardening say what really happens

- PR: #15105, https://github.com/LanternOps/breeze/pull/15105
- Branch: `fix/policies-baselines-results`, base `main`. Not merged, no issue closed.
- All findings still held on fresh `origin/main`. None was left out for that reason.

## Each point

| # | Finding | State | Notes |
|---|---|---|---|
| 1 | `/configuration-policies/[id]` F5 | done | Policy tab and automation form. What runs is unchanged. |
| 2 | F7 | done | |
| 3 | F8 | done | A partner-wide policy gets its own sentence, see below. |
| 4 | F10, F11 | done for the page | A stored notification channel outside of the list has no name: no route reads one channel. `SoftwareCatalogPicker.tsx`, named in the evidence, no longer exists; its successor was changed. |
| 5 | `/audit-baselines` F3, `/audit-baselines/[id]` F5 | done | One component serves both pages. |
| 6 | `/cis-hardening` F3, F5 | done for the page | The server sends no reason when no device is eligible. The page shows one as soon as the answer carries a `reason` text. |

What the server does for a failed step (`apps/api/src/services/automationRuntime.ts`): a step fails when it cannot be started or sent on a device. "Stop" and "Notify" both skip the remaining steps on that device; "Continue" goes on. In a policy, "Notify" writes to the channels of the automation's own Send Notification steps, and to nobody when it has none.

## What a person sees differently

1. The three choices for a failed step say "stop", "continue" and "stop and notify", each with a true explanation.
2. "Minimum GB" saves the 10 it shows. New required software starts without a version choice made for the person: it asks for a version, or for "Any version". An incomplete rule is marked and Save says why it was refused.
3. While the backup destinations are read, or after a failed read, the lock section says that, with Retry. A save that depends on them is refused with that reason. The amber "not supported" text comes only after a successful read. A partner-wide policy says that each organization's default destination decides.
4. Pickers say "first N of M". A stored choice outside of the list is shown by name or as "not in this list", and stays on save.
5. A message after Approve, Reject and Execute. Execute counts asked, left out and failed. It is a warning when a device failed or none was asked. The existing error banner stays.
6. No "queued" when no job was made. The three CIS lists say "Showing N of M rows".

## Release note

- Configuration policies: the choices for a failed automation step now say what happens. "Notify" stops the remaining steps on that device; it always did, but the text said that it continues.
- Compliance rules that could only fail are no longer saved. Disk space rules save the value they show, and required software asks for a version or "Any version".
- The backup tab no longer says that a provider does not support a lock when the destinations could not be read.
- Pickers and CIS hardening lists say when they show only a part. Stored choices are never shown as empty.
- Audit baselines confirm Approve, Reject and Execute, with the number of devices asked, left out and failed.
- A CIS scan says "queued" only when it was queued.

Existing compliance rules that could only fail are not changed by the update. They are marked when the policy is opened, and saved again once completed.

## What the server would have to send

- Policy, script, channel and software lists: search, and "include this id", so that a stored choice always comes with its name.
- A route for one notification channel by its id.
- `POST /cis/scan`: a `reason` when no device is eligible, and `deviceCount` also when a job was queued.
- CIS lists: search and paging on the server, so that the page can offer more than the first 200 rows.
- `POST /audit-baselines/apply`: a command that was cancelled at delivery is listed under `queued` although it carries an error. Until that changes, "asked" can include such a device.

## Review summary

Review run: in-session reviewer subagent. No high finding, four medium, several low. Findings 1 to 3 and 6, and the wording findings, are fixed with tests that were red first; the others are listed here.

- Fixed: partner-wide policy with a lock (false claim, or a Retry that could not work); refusal message that stayed after a successful Retry; a promise that the lock "can be chosen" later; a CIS answer without a job field; stored operator in upper case; "sent" in the Execute message; register in it-IT, one term in tr-TR.
- Changed without a test of its own: a stored disk space value kept as text is no longer called wrong by the page.
- Not changed: `apps/docs/.../features/automations.mdx` still says that "Notify" continues (web only); an alert stored under the older field names `message` and `severity` looks empty (older than this work, not in the brief); the compliance operator "Above" is evaluated as "at least" (server).

## Checks

After the last merge of `main` (the tip of the PR branch), unless noted:

| Check | Result |
|---|---|
| Web suites: `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, `configurationPolicies`, `automations`, `auditBaselines`, `cisHardening` | 250 files, 3949 passed, 1 todo |
| `pnpm pre-pr` (complete, after the last code change) | 57 passed, 0 failed, 0 skipped |
| of it: eslint and typecheck of `@breeze/web` | passed |
| `npx astro check` (before that merge; `pre-pr` repeats it as the web typecheck) | 0 errors, 0 warnings |
| All contract tests, `npx vitest run contract` in `apps/api` (before that merge, which changed nothing under `apps/api` or `packages`) | 284 files, 9467 passed, 3 skipped |

`pre-pr` chose no API typecheck, because nothing under `apps/api` changed.

CI on the pull request, one look shortly after it opened: 39 checks passed, 17 still running, none failed. Its end was not seen. `main` has moved again since the last merge (2 commits); the branch was not merged once more.

### Seen red first

- Group 1: 2 tests (old words). Group 2: 11. Group 3: 6 (the old claim about the provider). Group 4: 22 (stored choice shown as "Select…", no word on a partial list).
- Group 5: 7 (no message at all).
- Group 6: 2 for the scan ("success" instead of "warning"), 2 for the compliance and remediations lists. The baselines list test first failed because of its own mock; with the mock right and the notice taken out it failed for the right reason.
- Review fixes: 6.

## Refused calls

None. The PR and both comments (review summary, `@strix-security review`) were accepted at the first try.

## Not verified

- Nothing was looked at in a browser or against a running server.
- Whole API unit suite, whole web suite, integration suites: left to CI.
- Translations are not read by native speakers.

## Decisions for the owner

- **Docs page.** Should `automations.mdx` (the "Notify & Continue" lines) be corrected in a follow-up? Recommended: yes, it now contradicts the page.
- **Execute without a question.** Execute still runs without a confirmation. The evidence proposes one, the brief does not ask for it.
- **Partner-wide lock.** The page now says that each organization's default destination decides, and saves a stored lock unchecked. A lock that is new on a partner-wide policy can still be chosen only when the destinations of the organization in the header allow it, as before.
- **Refused save with an unread list.** A policy of one organization with a provider lock cannot be saved while its destinations cannot be read, also when only the schedule changed. It was refused before too, with a wrong reason.
