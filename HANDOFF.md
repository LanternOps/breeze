# Handoff: small repairs after seven reviews

Branch `fix/lines-after-seven-reviews`, made from `origin/fix/shared-parts-joined-44`. Everything is committed and pushed. No migration, no pull request.

| # | Point | Result |
|---|---|---|
| 1 | The question before contract drafts are deleted only says "if", in 8 languages | fixed now |
| 2 | `WORK_ON_DRAFT` is in the list of codes, the cast is gone | fixed now |
| 3 | Route test for `assemblyActorFrom` | fixed now (new test file, no change of the route) |
| 4 | "Create invoice" keeps the focus while it sends | fixed now |
| 5 | A ticket lists its invoices also for people who cannot create one; `leftOut` has its type | fixed now, not for organization scope (see deviations) |
| 6 | The product search opens again with a click after a pick | fixed now |
| 7 | Edit after a failed read never opens old values, and says so; `ConnectionsCard` takes `opening` | fixed now |
| 8 | "Create monitor" is not offered to people limited to some sites | fixed now |
| 9 | The arrows in the variable menu stop at rows that cannot be picked; Enter does nothing there | fixed now |
| 10 | Read-only alert channel: Close and no Save, a region that takes the focus and scrolls, "View" in the list | fixed now |
| 11 | The unused `label` in `REMEDIATION_ACTIONS` is gone | fixed now |

## Deviations

1. **Point 1, words and no narrower count.** The server still names every draft that involves a contract. A reissued draft and a draft of hours over a block hold no billing period, so the sentence is now true for all of them: "If one of them billed the contract's period, …".
2. **Point 5, organization scope sees no list.** The route behind the list refuses organization scope, so these people would get an error line in each ticket. The list is not mounted for them, as before.
3. **Point 7, a refused Edit does not open by itself later.** The person gets a message that names Retry. After Retry has worked they press Edit again. The message says "after your change", not "saved", because the same path runs after a save that the server refused since the row had changed or was gone.
4. **Point 7, two more ways go through the same hook.** The data residency switch of a connection, and the read that runs in the background while a connection is checked. Without them Edit could show old values, or stay blocked after a read that worked.
5. **Point 9, a menu in which no row can be picked** puts the focus on its first row, so the reason is read out. The focus goes to the menu itself only when it has no row. The menu is shared, so the variable field of the software pages gets this too.
6. **Point 8** hides the button only when the page knows that the person is limited. While that is not known yet, the button stays.
7. **Tests of other parts changed**, because they checked `disabled` on a menu row or the old sentence: `ScriptForm.test.tsx`, `ScriptVariablePicker.test.tsx` (both in `scripts/`), `VariableInput.test.tsx`, `variableMenu.keyboard.test.tsx` (both in `software/`), `billing/InvoicesPage.bulk.test.tsx`. Of the components themselves that belong to others, none was changed.

## Checks

| Check | Result |
|---|---|
| Web: every test file of the changed folders, of `billing/`, `contracts/`, `security/`, `software/` and of `src/lib`, and the 226 files that read source from disk | 1571 of 1571 files, 27751 tests passed, 1 skipped, 1 todo |
| `npx astro check` | 0 errors, 0 warnings in 7217 files |
| API: tests of the routes and services that use the changed ones | 125 of 125 files, 5371 tests |
| API type check, sources and tests | passed |
| Integration suites on a real database: invoices, contracts, hour blocks, portal invoices, accounting, autopay | 83 of 83 files, 824 tests |
| RLS coverage | 1 of 1 file, 117 tests |
| RLS | 2 of 2 files, 31 tests |
| Site scope coverage | 1 of 1 file, 15 tests |
| `pnpm pre-pr` | 79 of 80 checks passed; `golangci-lint` failed there since a system header (`pcap.h`) was missing. With the header installed the same lint command reports 0 issues. This branch changes nothing in `agent/`. |

`astro check` ran before the last two commits; those change only tests, one comment and 8 texts in JSON. The web run includes them. Not run: a browser, `vitest related` for the API (it ran out of memory; the 125 files above were named one by one instead), and all other integration suites.

One independent review, one round. It found two defects, both fixed: tests in `scripts/` and `software/` still expected `disabled`, and the message of point 7 said "saved" also after a refused save.

### Seen red before the fix

| # | What was red |
|---|---|
| 1 | the test of the bulk question: the old sentence claims the billed period |
| 2 | the type check of `apps/api` without the cast and without the new entry (TS2345) |
| 3 | no defect to fix; with the route altered for a moment 10 of 10 tests failed, then it was restored |
| 4 | the button lost the focus (`disabled` while it sends) |
| 5 | 2 tests: no list without the permission to create; the organization scope test was red with its condition taken out for a moment |
| 6 | the list did not open at a click after a pick |
| 7 | 2 tests of the hook and 3 of the tab; with only the hook changed, 3 tests stayed red (Retry, residency switch, background read) |
| 8 | the button was there for a person limited to some sites |
| 9 | 2 tests: the arrows went past the row |
| 10 | no "View" button in the list |
| 11 | `label` was still there |

## To look at in a browser

1. **Create invoice keeps the focus.** Data: a ticket with one billable time entry that is not invoiced, a user who may write invoices. Press "Create invoice" with Enter on a slowed network. The focus stays on the button, a second Enter sends nothing more.
2. **The ticket lists its invoices.** Data: a ticket whose work is on a draft; a partner user who may read invoices but not write them. The ticket names the draft, and there is no "Create invoice".
3. **Delete a draft of a contract.** Data: two drafts, one of them made by a contract. Tick both, "Delete drafts". The question names the contract's draft and says "If one of them billed the contract's period". Cancel.
4. **Product search after a pick.** Data: two catalog items. In an invoice line and in a pricing table pick one, then click into the field again. The list opens. Escape and a click outside close it.
5. **Edit after a failed read.** Data: a partner with one AI connection. Block `GET` of the connections in the browser's network tools, save a change, press Edit. A message says that the data could not be read again, nothing opens. Unblock, press Retry, press Edit: the new values are there.
6. **Create monitor.** Data: a user limited to one site who may edit policies. Open a policy, feature Monitors. There is no "Create monitor"; with a user who is not limited it is there.
7. **Variable menu.** Data: an organization with one plain and one secret variable. In a field that refuses secrets open the menu and press the arrow keys. They stop at the secret, its reason is read out, Enter changes nothing. Do it once in the script editor and once in a software package.
8. **Read-only alert channel.** Data: one e-mail channel to `alerts@example.com`; a user who may read alerts but not change channels. The list says "View". The dialog has Close and no Save. On a window 400 px high, Tab reaches the content and the arrow keys scroll it.

## Decisions for the owner

1. **Should an Edit that was refused (point 7) open by itself when Retry has worked?** Recommendation: no. A dialog that opens later, without a click, takes the focus from whatever the person does by then.

## Lines for files of others

- `apps/docs/src/content/docs/features/invoices.mdx`, "Delete drafts" in the table of bulk actions. Now: "If one of them bills a contract, the question says so: the contract's billing period stays billed and no new invoice is made for it, so correct such a draft instead of deleting it". Proposed: "If one of them involves a contract, the question names it: if that draft billed the contract's period, the period stays billed and no new invoice is made for it, so correct such a draft instead of deleting it".
- The same file, "A ticket names the drafts and invoices that hold its work, above **Create invoice**, for everybody who may read invoices and create one." Proposed: "A ticket names the drafts and invoices that hold its work, for everybody on the partner's side who may read invoices, also when they may not create one."
- `apps/docs/src/content/docs/features/monitors.mdx`, "also has a list to attach an existing monitor, **Create monitor**, and …". Proposed addition after that sentence: "People limited to some sites do not see **Create monitor**."
- `apps/api/src/data/docsIndex.json` is built from these pages; build it again in the same change.
- `apps/web/src/components/billing/BulkDeleteQuestion.tsx`, comment only: "Deleting the draft of a contract does not release its billing period, so the question says that, with the drafts it is true for". Proposed: "… does not release a billing period it billed, so the question says that, with the drafts that involve a contract".

## Release note

Small repairs in invoices, tickets, settings and policies. A ticket now lists its invoices also for people who may read invoices but not create them. The question before drafts of a contract are deleted no longer claims that each of them billed a period. After a change whose new data could not be read, Edit no longer opens old values; it says what to do. People who may only read alert channels can open and read them. The variable menu, the product search and "Create invoice" work better with the keyboard.

## Pull request text

fix: small repairs in invoices, tickets, AI models, variables and alert channels

Refs #14905

**Invoices and tickets**
- The question before contract drafts are deleted says "if one of them billed the contract's period", in all 8 languages.
- `WORK_ON_DRAFT` is in `InvoiceErrorCode`; the cast is gone. A route test covers what `assemblyActorFrom` passes on.
- "Create invoice" on a ticket keeps the focus while it sends (`aria-disabled`).
- A ticket lists its invoices also for people who may not create one. `leftOut` has its type.
- The product search opens again with a click after a pick.

**Settings**
- `useOpenAfterRead` opens nothing until a read after the change has worked, and says so. `ConnectionsCard` takes `opening`; its residency switch and the background read go through the same hook.
- A person who may only read alert channels gets "View", a dialog with Close and no Save, and a region that scrolls with the keyboard.

**Policies and scripts**
- "Create monitor" is not offered to people limited to some sites.
- The arrows of the variable menu stop at rows that cannot be picked, so their reason is read out; Enter does nothing there.
- The unused `label` in `REMEDIATION_ACTIONS` is gone.

No migration. What is billed, at which price, to whom and for which period does not change.

**Tests:** each point has a test that was seen red first. Web 1571 files, API 125 files, integration suites on a real database 83 files, RLS and site scope contracts, `astro check`, the API type check: all green. Nothing was looked at in a browser yet.
