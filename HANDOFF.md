# Handoff: UI coherence marks, administration (#14920)

- PR: #15029, https://github.com/LanternOps/breeze/pull/15029, open, not merged, nothing filed.
- Branch: `feature/14905-ui-coherence-page-review/wave-14920`. Only `docs/testing/ui-coherence/administration/` changed: 23 page files and the README.
- 157 findings: 5 A+S, 1 A+M, 2 A+L, 38 B+S, 6 B+M, 1 B+L, 96 C+S, 8 C+M. By place: 132 this area, 20 S1, 3 needs a spec, 1 C1, 1 F4.

## The five findings that matter most

1. Nothing carries out an account deletion. The user is told 30 days, the administrator "Approved and queued for processing", but approving only sets a status (`/account/delete` F1, `/admin/account-deletion-requests/[id]` F1).
2. `/setup` F1: when the organizations cannot be read, the form still offers Save, and Save creates a second organization.
3. `/admin/account-deletion-requests` F1: a page can come back short or empty and say "You're all caught up." while more requests exist.
4. A failed read is drawn as an empty catalog with a total of 0: `/admin/third-party-catalog` F1, `/admin/llm-provider-catalog` F1, `/admin/ai-models` F1.
5. `/admin/trust-queue` F2: after the last loaded partner is approved, the page says the queue is empty while more pages exist.

Close behind: `/admin/llm-provider-catalog` F2 (an empty price is saved as 0) and `/admin/sending-domains` F4 (the mail numbers on a domain's row are those of the whole partner).

## Findings I was unsure about

- "Nothing carries out an approved request" rests on a search of `apps/api/src`. A process outside this repository was not looked for.
- `/admin/ai-models` F2: whether the operator's `ANTHROPIC_MODEL` is always set on self-hosted systems, which changes how often the default is used.
- `/admin/third-party-catalog` F4: that a test never reports back was read in code, not seen.
- `/admin/quarantined` F1 matters only while the old table is still shown.
- `/account/test-approval` F1: cost lowered from A to B in the review, because the line below the heading gives the true number.

One private note for the orchestrator: `apps/api/src/routes/lifecycle.ts`.

## Review

Review run: in-session reviewer subagent. It opened the code of all A and B findings and about 85 C findings: 15 problems, all corrected (one finding removed, one added, the others reworded). Summary in a PR comment.

## Checks

- `pnpm pre-pr`: 55 passed, 0 failed, 0 skipped. It ran before the wording corrections and before the merge of main; both changed no code of this PR.
- Citations opened again: 305, 0 missing, the same after merging main.
- "No page is missing" command: no output. 15 rows in each of the 23 files.
- Seen red: nothing.
- Refused calls: none.
- `@strix-security review` posted after the last push.

## Not verified

- No page was opened in a browser.
- No web, API or integration suite was run; left to CI. The CI result was not waited for.
- The reviewer read about 20 of the C findings not at all.

## Decisions for the owner

1. Ten pages got all fifteen marks. Besides `/account/**` and `/setup` these are `/admin/account-deletion-requests`, its `[id]`, `/admin/connected-apps` and `/admin/users/[id]/devices`, because they work on the users or apps of a partner or an organization. Is that the line OD-R2 means?
2. `/admin/quarantined` got four marks: its only way in is the platform administrator's sidebar.
3. Who removes an account after approval, and by when? Three findings wait for it ("needs a spec").
4. The plan's guard-suite step was left out, because the brief says no web or API suites.
5. The README's note on the state parts says that S1 is on main already, so the 20 S1 findings can start.
