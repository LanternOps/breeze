# Handoff: contracts, invoices and agreements name the organization and ask first

- Pull request: #15123, https://github.com/LanternOps/breeze/pull/15123
- Branch: `fix/contracts-agreements-ask-and-name`, base `main`
- Premise check: passed (`DELETE /:id` in `routes/contracts/contracts.ts`; `GET /:id/usage` and `POST /:id/archive` in `routes/contracts/templates.ts`).
- One private note for the orchestrator: none.

## Each point

Every finding still held on fresh `main`.

### Contract

| Point | State | Note |
|---|---|---|
| `/contracts/[id]` F1 | done | Link under the title, on every status. No bare id when the name may not be read. |
| F2 | done | Drafts only, with `contracts:write`, as the bulk delete asks for. |
| F3 | done | The section is on a draft and while editing; typed text stays. |
| F5 | done | "Load more" pages through all subscriptions; the endpoint has paging. |
| F7 | done | See "What each question does". |
| F8 | done | Blockers are named by number, date or name, with a link where one exists. A record that the reader may not see is said to be one that cannot be shown. |
| F9 | done | Invoice number; a neutral "View invoice" when the reader may not see it. |
| F10 | done | Site link; the device group leads to the Devices list filtered to that group (a group has no page of its own). |
| F12 | done | Also says when the organizations could not be read, with a retry. |
| F14 | done | Follows the organization at the top until the person touches the field. |
| `/contracts` F5 | done | "Cancel contracts". |

### Invoice

| Point | State | Note |
|---|---|---|
| `/billing/invoices/[id]` F5, F7, F8 | done | Customer in the header, ticket number on the Detail tab, billed devices. |
| F10 with `/billing/invoices` F5 | done | One invoice and a selection. |
| F11 | done | The reason stands beside the disabled box. |

### Agreements

| Point | State | Note |
|---|---|---|
| `/agreements/templates` F1, F4 | done | Archive can be confirmed once the use is read or is said to be unknown. |
| `/agreements/signed` F1 | done | The pickers read all contracts of the organization, page by page. |
| F2 | done | The page goes to the signed view without the "unlinked" filter. |
| F4, F5, F6, F9, F10 | done | |
| `/agreements/templates/[id]` F2, F4, F5, F6, F7, F8 | done | |

## What each question does when it is confirmed

| Question (test id) | What the code does |
|---|---|
| `contract-generate-confirm` | `ContractDetail.tsx:198` sends `POST /contracts/:id/generate` (`routes/contracts/generate.ts:18`), which runs `generateDueInvoice` (`services/contractService.ts:2291`): a draft invoice for the due period. With auto-issue the route then calls `issueInvoice` and `sendInvoiceEmail` (`services/invoicePdf.ts:879`). Before the billing day, while waiting for renewal, or without lines no invoice is made, and the question says so. After the end date the contract is marked as expired. |
| `contract-delete-confirm` | `DeleteDraftContract.tsx:37` sends `DELETE /contracts/:id` (`routes/contracts/contracts.ts:112`), `deleteDraftContract` (`services/contractService.ts:1308`): drafts only. |
| `invoice-issue-confirm` | `InvoiceActions.tsx:175` sends `POST /invoices/:id/issue`, `issueInvoice` (`services/invoiceService.ts:1655`): drafts only, gives the number, freezes the invoice except for its due date. Undone only by Void. The invoice is not mailed, but automatic payment is planned (`invoiceService.ts:1948`), which queues the payment notice for a customer who uses it. |
| `invoices-bulk-issue-confirm` | `InvoicesPage.tsx:901` sends `POST /invoices/bulk-issue` (`routes/invoices/bulk.ts:34`): the same for each selected draft; others are skipped. |
| `agreement-template-archive-confirm` | `POST /contracts/contract-templates/:id/archive` (`routes/contracts/templates.ts:143`), `archiveTemplate` (`services/contractTemplateService.ts:367`). Agreements in use keep working. There is no way back in Breeze today. |
| `template-publish-confirm` | `publishVersion` (`services/contractTemplateService.ts:539`). New quotes take the newest published version; existing quotes keep theirs. |
| `template-new-version-confirm` | No request. Empties the editor in the browser (`AgreementTemplateEditor.tsx:228`). |
| `agreement-request-delete-confirm` | `DELETE` (`routes/contracts/agreementRequests.ts:290`), `deleteAgreementRequest` (`services/agreementRequestLifecycle.ts:561`): drafts only. |
| `agreement-request-remind-confirm` | `POST …/remind` (`routes/contracts/agreementRequests.ts:368`), `remindAgreementRequest` (`services/agreementRequestLifecycle.ts:767`): mails every recipient stored on the request, the same that the question lists. |

## What a person sees differently

- A contract and an invoice say whose they are, with a link.
- Generate, Issue, Archive, Publish, New version, Delete draft and Remind open a question first, which names the record and what happens.
- Buttons that are off say which field is missing.
- Tickets, devices, sites, device groups and invoices that were plain text or ids are names with links.
- Contract pickers and the Pax8 dialog reach everything, not only the first page.
- After recording an agreement the signed list is shown.
- The template editor keeps the text in place after saving, publishing or uploading, and says what the text started from.
- When no answer comes back, the page says that the result is not known and reads again. The record and send dialogs close then, so that nothing is made twice.

## Release note

Contracts and invoices now name their customer with a link, and Breeze asks before it generates or issues an invoice, archives or publishes an agreement template, deletes a draft agreement or reminds its recipients. Each question names the record and says what will happen. Draft contracts can be deleted from their own page, agreement templates can be renamed, and contract and subscription lists in dialogs are no longer cut off.

## Review

Review run: in-session reviewer subagent. One round on the complete diff. Eight findings, all confirmed in the code:

1. The Issue questions said that nothing is mailed, but a customer on automatic payment gets a notice. Fixed.
2. "Generate invoice now" promised an email that is not always sent. The question now says when it is not. The server's answer is unchanged, see "Decisions".
3. Recording an agreement without an answer could be repeated from the contract page. Fixed: the dialog closes and the page reads again. The same for creating and discarding a draft.
4. A confirmed Archive could be dropped while a save was running. Fixed.
5. The note above the editor named an older version after "New version". Fixed.
6. Archive tests that could not fail. Fixed, with a new test for the state in between.
7. A failed read of the organizations was shown as a missing field. Fixed, with a retry.
8. The bulk Issue question did not say that drafts can be skipped. Fixed.

No second round was run after these fixes.

## Checks

| Check | Result |
|---|---|
| web `src/components/contracts` | 48 files, 368 passed |
| web `src/components/agreements` with `listAllContracts` | 9 files, 180 passed |
| web `src/components/billing` without `quotes` | 62 files, 943 passed |
| web `src/components/billing/quotes` | 79 files, 778 passed |
| web `src/lib/__tests__` | 50 files, 832 passed, 1 todo |
| web `src/locales`, `src/lib/i18n` | 50 files, 975 passed |
| API `npx vitest run contract` | 285 files, 9480 passed, 3 skipped |
| API `routes/contracts`, `routes/invoices`, `contractRecordNames` | 24 files, 529 passed, after the last code change |
| API integration `contractRecordNames`, real Postgres | 5 passed, before a later change of types only in that service; CI runs it again |
| `pnpm pre-pr` | 58 of 59 passed (static contracts, eslint for API and web, web type check with 0 errors). The API type check ran out of memory here and passed in CI (job Type Check on the last commit) |

The first complete `pre-pr` run found one type error in a web test of this branch. A separate type check of the API test files of this branch then found four more, from the type of the named billing periods. Both are fixed, and the complete `pre-pr` ran again on the last commit. The web suites and `npx vitest run contract` ran before these two small fixes and before the last merges of `main`; the record dialog tests and the API route suites ran again after them.

Two paging tests of the invoice list timed out once while another heavy suite ran at the same time. They passed when run again.

### Seen red

- Contracts: 38 of 56 web tests; 4 of 69 API tests before the names were wired into the routes. The unit tests of `contractRecordNames.ts` were written after the service and passed at once, so they were not seen red.
- Invoices: 29 of 212; one of them was a mistake in the ticket link test itself. After its correction that test was not seen red again.
- Agreements: 43 of 169.
- Review fixes: 13 of 286. The corrected Archive tests on the list and the new test for the state in between passed at once, because the code was already right.

## Refused calls

None. One deviation: the scan request was sent with the whole body `@strix-security review`, but the posting layer added the "Generated by Claude Code" footer to it. If no scan started, post the comment again by hand.

## Not verified

- Nothing was looked at in a browser.
- No real mail, automatic payment or Pax8 account was used.
- The complete API and web unit suites, the other integration shards and E2E: left to CI.
- The API type check never finished on this machine; it passed in CI only.
- Translations: no native review.

## Decisions for the owner

1. **`emailSent` after "Generate invoice now".** `routes/contracts/generate.ts` answers `emailSent: true` whenever sending did not throw, also when nobody could be mailed. The brief rules out changes to mail, so only the question says it. Recommendation: return the real result, so that the page can warn afterwards.
2. **Contract pickers read all pages** (at most 100 pages of 100, then an error instead of a cut list). Recommendation: keep it; a search box is the next step if an organization ever has thousands of contracts.
3. **"New version" still starts empty**, and says so. To start from the current text a person edits and saves, since each save makes a new version. Recommendation: keep it.
4. **An archived template cannot be renamed on the page**; its other actions are hidden too.
5. **Bulk void and bulk delete of invoices** and the resend flow are unchanged.
6. **An optional name is given only to a reader who may see that record**: the organization with `organizations:read`, invoice numbers with `invoices:read` and the site rule.
7. **After an unknown result the record dialog closes** and what was typed is lost. A recorded agreement cannot be deleted, so a second one is worse than typing again. Recommendation: keep it.

## CI when this was written

Type Check passed, no job had failed, and one API unit shard and the non-blocking portal job were still running. `main` had moved by one commit in unrelated files after the last push.
