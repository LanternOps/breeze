# Handoff: Backup page, third round

Both pull requests have `main` merged in, corrected bodies and release notes, a review summary and a request for the security review. Merge #15006 first, then #15018.

## #15006 (`fix/backup-true-states`)

- A later passed check replaces a failure only for the same backup, or for a backup that finished at the same time or later and covered the same thing. A job that does not record what it covered matches only itself. SQL and in-memory copy use the same rule.
- Decommissioned and deleted devices are left out of the current failures.
- The "Run all" preview compares per selection, as the run does, waiting scheduled jobs included.

## #15018 (`fix/backup-true-states-actions`)

- An action without an answer is cleared only by a discovery that shows its effect, never for an applied checkpoint; otherwise by "Run again".
- "Running" and "not known" are kept per organization, host and VM for the browser tab, with a time limit, until sign-out.
- A lost answer to the start of a restore is not called failed in either wizard; Start comes back after a confirmation.
- The review of this round had eight findings, all fixed with tests.

## Checks

Commands and counts are in each pull request body. The new tests were seen red first. The complete API typecheck runs out of memory here and is left to CI, as are the whole unit suites. Two contract tests in `chatPlanApproval.contract.test.ts` reach their 5 second limit here; the file passes with a longer one.

## Not verified

- Nothing was tried in a real browser or against a real Hyper-V host.
- Translations were not read by native speakers.

## Decisions for the owner

1. Hyper-V and SQL Server jobs, jobs from a policy with custom settings, and older jobs match only themselves. Their failure stays on the page until that same backup is checked again. Recording what such a job covers would change that.
2. The filter on decommissioned devices applies to the current failures only; the history keeps their rows.
3. The backup destination is not part of "the same thing".
4. The preview does not foresee that a first backup in parts is not due yet.
5. "Running" becomes "not known" 30 seconds after the time limit of the request; a restore start after 60 seconds.
6. Deleting the last checkpoint of a VM, or creating one while the list on screen is out of date, needs "Run again": the host reports a missing list both for "none" and for "could not be read". A checkpoint counts as new only when it is not more than 5 minutes older than the action, so a host whose clock is further behind also needs "Run again".
7. If the agent loses its helper while an action runs, the API answers as for a silent host. This is read from the error text of the agent; a code from the agent would be sturdier.
8. Items 4 to 6 of the brief are one commit, because they share the store.
