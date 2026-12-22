# Handoff: organizations, sites, setup and administration pages

- Pull request: #15034, https://github.com/LanternOps/breeze/pull/15034
- Branch: `fix/orgs-admin-true-states`, base `main`. Open, not merged. The review summary and the `@strix-security review` comment are posted.

## Answers the brief asks for

- **An empty price, LLM provider revision (F2).** The prices are in the `model_map` JSON. Its type and the API validator hold four whole numbers and no "not set". The endpoint resolver copies them into the rate of each call and the cost function multiplies tokens by them, so 0 means free. "Not set" cannot be saved, so prices start empty, an empty one is refused at its field, and 0 has to be typed.
- **An empty price, AI models.** The columns allow null, and the page already saved four empty prices as null. Readers treat null as unpriced, and a database check refuses to offer such a model. Unchanged.
- **API changes.** Additive, no migration: `total` on the list of account deletion requests; `status` and `statusReason` on suspend and unsuspend of a sending domain.
- **Commits.** One per page, plus: one for a double read in the trust queue, one for the release notes, one for the review findings, one that shrinks the `no-window-confirm` baseline.

## Review

Review run: in-session reviewer subagent

It read the whole diff against `main` and ran no tests. Eight findings, all addressed:

1. The notice about a merge followed the organization list, which the organization leaves when the merge starts. It now reads the merge run and says goes on, done, or failed and why.
2. An action that ended on one sending domain closed the confirmation of another. Fixed.
3. A revision form opened before the models arrived could fail without a message. An empty price is now refused there too.
4. A late answer of the deletion request list could change the page of another filter. Late answers are dropped.
5. The focus was lost after a confirmed Suspend or Force release. It goes to Unsuspend, or to the page heading.
6. The message of a failed action stayed on the third-party catalog. Refresh and a saved edit clear it.
7. A read slower than the poll of a running test never landed. The poll now waits for it.
8. The list scope had no test for members of organizations. An integration case is added.

No real finding: setup, sites, AI models, trust queue, translations. Findings 1 to 7 have tests that failed before the fix. The affected suites were run again after the fixes; the counts are in the description.

## Checks

| Check | Result |
|---|---|
| Web: `npx vitest run src/lib/__tests__ src/lib/i18n src/locales src/lib/orgReadiness.test.ts src/components/{setup,admin,organizations,sites} src/components/shared/states src/components/settings/{Site,MergeOrg,OrgLifecycle}` | 2909 passed, 1 failed, 1 todo (190 files). The failure was the shrinking baseline of `no-window-confirm`; the baseline line is removed and that test re-run alone: 2 passed |
| API routes and services: `npx vitest run src/routes/auth/accountDeletion src/routes/admin src/services/emailDomains src/routes/sendingDomainsMounting.test.ts` | 1009 passed, 1 failed. See the note below |
| API contract tests: `npx vitest run contract` | 9464 passed, 3 skipped (284 files) |
| Integration, real Postgres: `accountDeletionAdminList`, `approval-system-scope`, `partnerSendingDomainsRls` | 48 passed; `accountDeletionAdminList` re-run after a case was added: 5 passed |
| `pnpm pre-pr` | 58 passed, 1 failed: the API typecheck ran out of memory. ESLint (API, web), the web typecheck and all Node contracts pass |
| `tsc --build tsconfig.src.json` (API sources without tests) | passes. The typecheck of the API test files is left to CI |

Note on the one API failure: `senderResolution.test.ts`, "DOES reach the db module once the partner branch is entered", ran into its 5 s limit. It also does so with the `main` version of the one service file changed in that folder, and passes with a longer limit (36 passed), so it is a slow first import and not this change. CI decides.

**Seen failing first:** setup 17 tests, organizations and merge dialog 14, sites 5, admin catalogs 13, deletion requests 4 (integration) and 3 (web), trust queue 6 and then 1, sending domains 6 (web) and 4 (API), and 12 for the findings of the review. One integration case, on members of organizations, was added as cover after the change and was not seen failing.

## Refused calls

- None on GitHub.
- The first pull of the test images was refused by the registry's rate limit; the same images came from a public mirror and the test stack ran.

## Not verified

- The typecheck of the API test files: `pre-pr` ran out of memory there. CI decides.
- The whole web suite, the whole API unit suite, the other integration shards, the RLS coverage suite and Playwright: left to CI. CI results were not awaited.
- No page was opened in a browser. Focus and dialogs were checked in jsdom only.
- The translations were not read by native speakers.
- `src/lib/__tests__` was not run again as a whole after the baseline line was removed; only that one guard was.

## Decisions for the owner

1. **Merge dialog on the organization record.** It shares the dialog, so it can also be closed when the progress cannot be read. The record page shows no notice afterwards, because the record is out of scope here.
2. **Backup shortcut.** The backup page has no organization in its address, so a plain click switches the organization in the header first. Opened in a new tab, the page uses the organization the header already has.
3. **Device total on the Organizations page.** It still covers all listed organizations, while "active accounts" counts active ones.
4. **Setup.** When organizations exist already, the site that is edited is one of the organization that the step updates.
5. **Force release** also uses the shared dialog now, not only Suspend, so the page has no browser confirmation left. Unsuspend still asks nothing.
6. **New text on the trust queue and sending domains pages** is translated in all 8 locales. The text those pages already had is still English only.
7. **LLM provider catalog (F3, not in the brief).** A failed read of the models to map now shows its own notice with Retry, because the change to the catalog read had to decide what to do with it.
