# Handoff: page review, Organizations and sites (#14913)

- Pull request: #15028, https://github.com/LanternOps/breeze/pull/15028, base `main`. Open, not merged.
- Branch: `feature/14905-ui-coherence-page-review/wave-14913`.
- Done: the marking step. Four page files and the area README, 71 findings (30, 19, 13 and 9), marked at `12327764e1c0b3c3c779e61c9a8ff5bd3ea36647`. Nothing filed; "Filed" is empty.

## The five findings that matter most

1. `/organizations/[id]` F1 (A, M): the Billing tab shows the newest 50 contracts, invoices and quotes without saying so, and its outstanding and overdue figures count only those 50 invoices. Same components as the Billing pages: `/billing/invoices` F2 and F3 and `/billing/quotes` F1 and F2 in the billing area. File it once.
2. `/organizations` F1 (A, S): when some organizations could not be checked, the figures and filter counts leave them out without a mark, and a filter can say that nothing matches.
3. `/settings/sites/[id]` F1 (A, S): the choice of policies to assign stops at 25, and is empty without a word when the read fails.
4. `/organizations/[id]` F3 (A, S): "No open critical alerts." can stand next to a tile that counts one critical alert.
5. `/settings/sites` F1 and `/organizations/[id]` F7 (A, S): a search or filter without a match says that there are no sites or contacts yet.

## Findings I was unsure about

- `/organizations` F1: cost A or B. The page does say in one line that some could not be checked, with Retry. I kept A because the numbers themselves carry no mark.
- `/organizations` F6: that both links lose the organization is certain; how the Backup page then chooses one was not read.
- `/organizations/[id]` F6: certain in code, but it needs invoices in more than one currency for one organization, which may be rare.
- `/organizations/[id]` F10: whether the form itself mentions the limit of 100 contracts was not checked.
- `/organizations/[id]` F13: a narrow case; the failed check must follow a missing record.
- `/settings/sites` F4: how long the wrong text is visible needs a browser.

## Private notes

None.

## Review

One in-session reviewer subagent. 15 points and two minor ones, all checked in the code and corrected; the summary is a comment on the pull request. It did not see the re-marking after the merge of `main` (site record F2, F7, line numbers, the note on the shared state parts).

## Checks

- `pnpm pre-pr`: 55 passed, 0 failed, 0 skipped. It ran before one wording fix and the last merge of `main` (one commit).
- Citations: a script printed every cited line at the marked commit; all were read.
- The index's "no page is missing" command: no output.
- Links between the page files: all exist.
- Web, API and integration suites: not run here, as the brief says. Left to CI.

Seen red: nothing. An earlier `pre-pr` run on the old base was stopped by me before its end, because `main` had moved by 40 commits; it had 54 passes and no failure by then.

Refused calls: none.

## Not verified

- Nothing was run in the app; every mark is from code.
- The behaviour for each role, and narrow screens.
- Everything under "Not looked at" in the page files.
- The result of CI on the pull request.

## Decisions for the owner

- The lists of organizations and sites are not in any wave for `ObjectList` (`/organizations` F13, `/settings/sites` F8). I wrote "this area".
- The findings on the Billing tab and the Activity tab sit in components that other areas mark too. I kept them here because they are felt on this record; file each once.
- The brief names `/settings/sites/[id]` with the component `SiteDetailPage`. That file only draws `SiteRecordPage`, so I marked the latter and left the README's cell as it was.
