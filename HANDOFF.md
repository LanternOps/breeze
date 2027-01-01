# Handoff: wave W4, both lists in the policy editor

- **Pull request:** none. The brief says to open none; the finished text is below.
- **Branch:** `feature/15430-software-approve-and-deny/wave-15445`, tip `af135ebaa4`, started from `031f34668e`.
- **It may reach `main` only after a release that carries wave A9 is tagged.**
- **Contract:** no name, type or text of "The contract" was changed.
- Nothing under `apps/api` was changed.

## What was asked for, and where it stands

| Asked | State |
|---|---|
| A blocklist shows "Approved titles", an allowlist "Denied titles", audit neither | done |
| Rows added, changed, taken out | done |
| "Uninstall when found" on a denial, with the permission to turn it on | done |
| A change of mode sends every list in one save | done |
| Refusals at the row, with the focus, the other fields kept | done |
| A strict list says that every unnamed title is a violation and points to "Allow unknown software" | done |
| An armed denial on an allowlist counts as something the policy uninstalls by itself | done |
| The configuration policy tab lists approved and denied titles | done: the first 5 of each, then "and N more" |
| An unedited list is not sent; `since` is shown as "Denied since" and never sent | done |
| 300 entries, hidden fields and all three lists survive an edit of one row | done, in tests and in a browser with made-up answers |
| Texts in 8 locales, one block | done: `software.oppositeRules` in `policies.json`. No native speaker read the translations |
| 390 px, keyboard | done for the editor; the configuration policy tab was not looked at in a browser |

## Deviations

1. **More files than the plan names.** New: `PolicyRuleRow.tsx` (the one row that all three lists use) and `policyRuleRows.ts` (what a save sends; it replaces W1's `softwareRulesToSend`). Changed: `softwarePolicies.ts` (types of the two lists) and `SwitchOnPolicyDialog.tsx` (says the new facts of `softwarePolicyChanges`).
2. **W1's prop `keptRules` is gone.** `approved` and `denied` are now values of the form. `policy-mode-fixed-note` is gone too: every mode can be chosen. `policy-approved-rules-note` and `policy-denied-rules-note` stay only for a stored list that the policy's own mode cannot hold.
3. **W1's test file `PolicyForm.keptRules.test.tsx` was deleted.** Its cases that still apply are in `PolicyOppositeRules.test.tsx`; the cases about a fixed mode have no subject any more. One case is covered only in part: Auto-uninstall on an open allowlist without denied titles is checked as enabled, not in every combination of permission.
4. **A change of mode keeps the software rules, with the meaning of the new mode**, as before this wave. Titles that the new mode cannot hold are counted in a note, and the save asks first. Choosing the earlier mode again brings everything back, "Permitted, not required" included.
5. **"Save anyway" over somebody else's version that has another mode sends every list** once a list or "Allow unknown software" was edited here. The dialog already says that the other version's rules are replaced. An edit of only the name still leaves the other version's mode and rules alone.
6. **A server that stores the policy without the titles** is noticed in the answer of the save. The page warns and keeps the form open. A new policy goes on as the editor of the stored one, so it is not created twice.
7. **A refusal shows as a message and at the row**, as the page already does for Auto-uninstall.
8. **The list of software rules still draws all its rows**, as before. The new list has pages of 25, and a search from 11 titles on.

## Look at this in a browser

Checked here with the real component and made-up answers, never with a real server. With a real server, a filled `approved` or `denied` is refused until wave A10 is there, so the steps marked (A10) need it.

1. Blocklist with one rule, no approvals. Open it: "Approved titles (0)". Add a title, save. Before A10 the refusal stands at the row; (A10) it is saved and is there after opening again.
2. (A10) Allowlist with two rules and two denials, one with "Uninstall when found". Open it: "Denied since" with a date on both. Change a reason, save, open again: the date is the same.
3. The same allowlist as a person without `devices.execute`: "Uninstall when found" can be turned off, not on.
4. (A10) The same allowlist, which requires "Torrent Pro". Deny `Torrent*` and save: the refusal stands at the new row, which has the focus.
5. (A10) The same allowlist: choose Audit Only. The note counts the denials. Choose Allowlist again: nothing is missing. Choose Audit Only and save: it asks, and Cancel keeps everything.
6. (A10) Blocklist to allowlist with a first denial, in one save. Then create one policy of each mode.
7. (A10) A blocklist with 300 approvals: search, turn pages, edit one on the last page, save, and compare the count.
8. (A10) Two browsers, one policy. The second turns the blocklist into an allowlist. The first adds an approval and presses "Save anyway": the policy is the first person's blocklist, with only that person's rules.
9. (A10) A configuration policy linked to an allowlist with more than 5 denials: the tab names 5 and says how many more.
10. Steps 1, 5 and 7 at 390 px, in light and dark, and with the keyboard only.

## What the next waves must know

- **A10:** the page finds the row of `SOFTWARE_TITLE_REQUIRED` by the start of the server's text: `The rule "<name>" denies `. Keep that start, or send the rule's index and change `refusedRow` in `policyRuleRows.ts`. When no row is found, only the message shows. The text is the server's English sentence in every language.
- **A10:** `SOFTWARE_LIST_ANSWERS_NOT_READY` and `SOFTWARE_ANSWER_NOT_STORABLE` stand at the first new row. "New" is judged by what a rule matches (name, vendor, versions, package, literal name), as the server does.
- **A10:** the answer of a save must hold the stored `rules`, as it does today; the page compares them.
- **W5:** test ids for the end-to-end run: `policy-approved-rules`, `policy-denied-rules`, and for each list `-add`, `-row-N`, `-remove-N`, `-auto-remove-N`, `-catalog-N`, `-search`, `-pager`; `policy-mode-drops-note`, `policy-mode-drops-dialog`, `policy-mode-drops-confirm`, `policy-strict-note`; `linked-policy-approved`, `linked-policy-denied`.
- **W5:** the text of `SOFTWARE_RULE_KEY_MODE_MISMATCH` in `errors.json` says that "Keep removing" applies to blocklists only. The editor cannot cause this refusal, so the text was left alone.
- The editor sends back fields of a rule that it does not know; the server on this branch does not keep them.

## Decisions for the owner

1. Changing the mode turns allow rules into block rules, and the other way round, as it did before. Should the page offer to swap the lists instead (approved titles become the allowlist's rules)? Taken: no.
2. Should a refusal name the two rules in the person's language? That needs the names in the server's answer (A10). Taken: the server's sentence.
3. Should the list of software rules get pages and a search too? Taken: no, it is as before.

## Review

Review run: in-session reviewer subagent, one round, on the diff against the start branch. It reported 7 findings: 1 high, 4 medium, 2 low. All 7 were fixed, and each got a test that was red first:

1. "Save anyway" over a version of another mode sent only the edited list, so the other rules changed their meaning.
2. Titles typed under another mode were said to stay, and were not saved.
3. "Permitted, not required" did not come back with the earlier mode.
4. A new policy that was stored without its titles closed the form and lost them.
5. An old refusal took the focus again after a change of mode.
6. A refusal could stand at a row where only the reason had changed.
7. Stored titles lost by an edit of the other list were not noticed.

The reviewer did not see the fixes. The tests it called missing or too weak were added or made stronger.

## Checks

| Check | Result |
|---|---|
| Before the implementation, 6 test files | 53 red, 65 green of 118 |
| After the review, before the fixes, 2 test files | 11 red, 47 green of 58. One of the 11 was red because its own test data was wrong; that was corrected |
| The web tests that the brief names | **457 of 457 files, 8,267 tests passed, 1 todo**: 175 files (2,961 tests) in `components/software` and the feature tabs, 282 files (5,306 tests) for the rest |
| `npx astro check` in `apps/web` | 0 errors, 6,666 files |
| ESLint on the changed files | clean |
| Browser script: create, edit and change of mode in all three modes, 300 titles, refusal, keyboard, permission, 390 px in light and dark | 36 of 36, with made-up answers |
| `pnpm pre-pr` | 64 passed, 0 failed, 0 skipped; the type checks of the API, the web app and the shared package are in it |

The 457 files are every web test that reads the source from disk, `src/locales`, `src/lib/__tests__`, `src/lib/i18n`, `components/software` and `components/configurationPolicies`.

**Seen red for the right reason:** missing sections, rows, notes and values in the first run; in the second, lists missing from the request, the wrong row with the focus, and a form that had closed.

**Refused calls:** none.

## Not verified

- Anything against a real server or database, and the two-browser case (tests only).
- The configuration policy tab in a browser.
- The rest of the web suite and the whole API suite: left to CI. The API contract suites were not run, because nothing they read was changed.
- The translations by a native speaker.

## Release note

None for this wave; the plan puts it in W5. A line for W5: "The editor of a software policy shows the approved applications of a blocklist and the denied applications of an allowlist, and you can change them there."

## Pull request text

Title: `feat(web): approved and denied titles in the software policy editor`

```markdown
**Merge only after a release that carries wave A9 is tagged. Tag: `<release tag>`**

## Summary

- The editor of a software policy shows the second list of its mode: approved titles on a blocklist, denied titles on an allowlist, none on audit. Rows can be added, changed and taken out.
- A save sends only what was edited. A change of mode sends every list in one request, names the titles that the new mode cannot hold, and asks before they are left out.
- What a policy uninstalls by itself counts the denied titles of an allowlist. "Uninstall when found" on a denial needs `devices.execute` to be turned on.
- A refusal that belongs to a title stands at its row and has the focus.
- The software tab of a configuration policy names the approved and denied titles.

## Linked Issues

Closes #15445
Refs #15430

## Merge Danger

**Door:** two-way: revert the PR. No schema, no API change.

**Blast radius:** the software policy page and the software tab of a configuration policy.

## Type of Change

- [x] New feature

## Files beyond the plan's list

- `PolicyRuleRow.tsx` and `policyRuleRows.ts`: the row and the save logic that the three lists share.
- `softwarePolicies.ts`: the types of the two lists.
- `SwitchOnPolicyDialog.tsx`: says what denied titles add to what a policy does.
- `PolicyForm.keptRules.test.tsx` is deleted; its cases that still apply are in `PolicyOppositeRules.test.tsx`.

## UI statement

- Page type: unchanged; this is a section in the existing policy form.
- Shared parts: `Dialog`, `ConfirmDialog`, `SearchBox`, `ListPager`, and one rule row for all three lists.
- Hand-written tables, overlays, tab strips, search boxes and formatters added: 0.
- New nouns: none. The copy says "violation", as the page does.

## Testing

- [x] Added new tests
- [x] Manual testing: the real component in a browser with made-up answers, 36 of 36 checks (create, edit and change of mode in all three modes, 300 titles, refusal, keyboard, permission, 390 px in light and dark)

Evidence:

- Vitest, 457 of 457 files, 8,267 passed, 1 todo: every web test that reads the source from disk, `src/locales`, `src/lib/__tests__`, `src/lib/i18n`, `components/software`, `components/configurationPolicies`
- `npx astro check`: 0 errors
- ESLint on the changed files: clean
- `pnpm pre-pr`: 64 passed, 0 failed, 0 skipped; the type checks of the API, the web app and the shared package are in it
- Review run: in-session reviewer subagent. 7 findings, all fixed, each with a test that was red first.

Not verified:

- against a real server or database
- the configuration policy tab in a browser
- the translations by a native speaker
- the rest of the web suite and the API suites: left to CI

## Checklist

- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] UI statement (`docs/agents/ui-coherence.md`, section 6): above

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXCGaWMLsrcUws74wSS
```
