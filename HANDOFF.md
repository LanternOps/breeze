# Handoff: contracts, invoices and agreements name the organization and ask first

- Pull request: #15123, https://github.com/LanternOps/breeze/pull/15123
- Branch: `fix/contracts-agreements-ask-and-name`, base `main`
- Premise check: passed (`DELETE /:id` in `routes/contracts/contracts.ts`; `GET /:id/usage` and `POST /:id/archive` in `routes/contracts/templates.ts`).
- One private note for the orchestrator: none.

## Round 2

| Point | State | What is true now |
|---|---|---|
| 1 Sending from the contract page | done | After sending, and after no answer to create or discard, the section opens on "Awaiting signature" with the list read again. Recording opens "Signed". After no answer to Send the dialog keeps its draft, reads `GET /contracts/agreement-requests/:id` and says "sent" (and opens the list that holds it), "still a draft", or "not known" with "Check again". Send only ever concerns that id, and the server sends a draft once. |
| 2 Late answer in the template editor | done | Reads have a sequence. A save, publish, upload or other change drops a read that is still running; if the change is refused, the template is read again. A read that typing overtook renews the versions but not the text. |
| 3 Total in the Issue question | done | `billing/invoiceTotals.ts` is now the one function for the editor's coming total, its totals while lines are being deleted, and both Issue questions. Without a rate: "$100.00 before tax" and "Any tax is worked out when the invoice is issued." |
| 4 Contract pickers | done | Empty, off and "Loading…" after a change of organization. |
| 5 Archive question | done | Quotes and signature requests already sent keep the template; in a draft quote the block can no longer be edited; waiting requests are not counted. |
| 6 Tests | done | See "Seen red". |

"Discard" with an unknown send: while the result is not known, Cancel deletes nothing and shows the list.

## Each point (round 1)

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
| `contract-generate-confirm` | `ContractDetail.tsx:201` sends `POST /contracts/:id/generate` (`routes/contracts/generate.ts:18`), which runs `generateDueInvoice` (`services/contractService.ts:2291`): a draft invoice for the due period. With auto-issue the route then calls `issueInvoice` and `sendInvoiceEmail` (`services/invoicePdf.ts:879`). Before the billing day, while waiting for renewal, or without lines no invoice is made, and the question says so. After the end date the contract is marked as expired. |
| `contract-delete-confirm` | `DeleteDraftContract.tsx:37` sends `DELETE /contracts/:id` (`routes/contracts/contracts.ts:112`), `deleteDraftContract` (`services/contractService.ts:1308`): drafts only. |
| `invoice-issue-confirm` | `InvoiceActions.tsx:176` sends `POST /invoices/:id/issue`, `issueInvoice` (`services/invoiceService.ts:1655`): drafts only, gives the number, freezes the invoice except for its due date. Undone only by Void. The invoice is not mailed, but automatic payment is planned (`invoiceService.ts:1948`), which queues the payment notice for a customer who uses it. |
| `invoices-bulk-issue-confirm` | `InvoicesPage.tsx:901` sends `POST /invoices/bulk-issue` (`routes/invoices/bulk.ts:34`): the same for each selected draft; others are skipped. |
| `agreement-template-archive-confirm` | `POST /contracts/contract-templates/:id/archive` (`routes/contracts/templates.ts:143`), `archiveTemplate` (`services/contractTemplateService.ts:367`). Quotes and requests already sent keep it; a draft quote's block and a draft request are refused afterwards. There is no way back in Breeze today. |
| `template-publish-confirm` | `publishVersion` (`services/contractTemplateService.ts:539`). New quotes take the newest published version; existing quotes keep theirs. |
| `template-new-version-confirm` | No request. Empties the editor in the browser (`AgreementTemplateEditor.tsx:251`). |
| `agreement-request-delete-confirm` | `DELETE` (`routes/contracts/agreementRequests.ts:290`), `deleteAgreementRequest` (`services/agreementRequestLifecycle.ts:561`): drafts only. |
| `agreement-request-remind-confirm` | `POST …/remind` (`routes/contracts/agreementRequests.ts:368`), `remindAgreementRequest` (`services/agreementRequestLifecycle.ts:767`): mails every recipient stored on the request, the same that the question lists. |

## What a person sees differently

- A contract and an invoice say whose they are, with a link.
- Generate, Issue, Archive, Publish, New version, Delete draft and Remind open a question first, which names the record and what happens.
- Buttons that are off say which field is missing.
- Tickets, devices, sites, device groups and invoices that were plain text or ids are names with links.
- Contract pickers and the Pax8 dialog reach everything, not only the first page.
- After recording an agreement the signed list is shown, after sending one the waiting list.
- The question before Issue names the total with the tax that issuing applies.
- The template editor keeps the text in place after saving, publishing or uploading, and says what the text started from.
- When no answer comes back, the page says that the result is not known and reads again. The record dialog closes then, and the send dialog keeps its draft and asks the server, so that nothing is made twice.

## Release note

Contracts and invoices now name their customer with a link, and Breeze asks before it generates or issues an invoice, archives or publishes an agreement template, deletes a draft agreement or reminds its recipients. Each question names the record and says what will happen. Draft contracts can be deleted from their own page, agreement templates can be renamed, and contract and subscription lists in dialogs are no longer cut off.

## Review

Round 1: in-session reviewer subagent on the complete diff; eight findings, all fixed.

Round 2. Review run: in-session reviewer subagent, on the new commits only. Seven findings:

1. The question says "before tax" also for a customer without any tax, because the answer gives no rate for "no tax" and for "could not be read" alike. Partly fixed: it now says "Any tax is worked out …", which is true for both. See "Decisions", 9.
2. The list of agreements in a contract went back to its first view when anything on the page wrote the address. Fixed; the "under agreement" mark leads to "Signed", also when pressed again.
3. One new editor test could not fail. Fixed, and seen to fail with the guard taken out.
4. Closing after "still a draft" when the server refuses the discard had no test. Added, and seen to fail with the code taken out.
5. "Not known" stayed after a refusal that shows it is still a draft. Fixed.
6. A request that is already signed or declined opened the wrong list. Fixed.
7. fr-CA uses both "entente" and "convention" near each other. The new texts say "entente"; the older texts are not from this pull request and stay.

No second round was run after these fixes.

## Checks (round 2)

| Check | Result |
|---|---|
| web `src/components/contracts` | 50 files, 373 passed |
| web `src/components/agreements` with `listAllContracts` | 9 files, 202 passed |
| web `src/components/billing` without `quotes` | 62 files, 949 passed |
| web `src/components/billing/quotes` | 79 files, 778 passed |
| web `src/lib/__tests__` | 51 files, 834 passed, 1 todo |
| web `src/locales`, `src/lib/i18n` | 50 files, 975 passed |
| `pnpm pre-pr`, complete, after the last code change | 58 of 59 passed (static contracts, eslint, web type check). The API type check ran out of memory here and passed in CI on the same commit |
| `astro check` after the last merge of `main` | 0 errors |

After `pre-pr`, two unrelated commits of `main` were merged. `astro check`, the guards, the locales and the agreements ran again after that; contracts and billing did not.

The API suites of round 1 were not run again: this round changes no API code. Left to CI.

### Seen red

- Round 2, before the change: 21 tests (send dialog 7, contract page 2, template editor 3, pickers 2, archive 3, issue question 4). For the review fixes: 9.
- Tests for behaviour that was already right, or that passed at once, were seen to fail by breaking the code and putting it back. Each of these was caught: a bulk issue with the current selection; a reminder to the first row; the send dialog dropping its draft; no word about unsaved text at New version; the use of a template staying on screen, and its late answer; the editor without its key; a late Pax8 answer; the billing day in local time; the editor without the sequence, without the new read after a refusal, and without dropping a read when a change starts; a refused discard that does not show the list.
- Round 1: contracts 38 of 56, invoices 29 of 212, agreements 43 of 169, review fixes 13 of 286.

## Refused calls

None. The comment that asks for the security review was sent with only its one line, but it was posted with the "Generated by Claude Code" footer below it.

## Not verified

- Nothing was looked at in a browser.
- No real mail, automatic payment or Pax8 account was used.
- The complete API and web unit suites, the integration shards and E2E: left to CI.
- The API type check does not finish on this machine; it runs in CI only.
- Translations: no native review.

## Decisions for the owner

Decisions 1 to 7 of round 1 were accepted; 1 is a later API change.

1. **`emailSent` after "Generate invoice now".** `routes/contracts/generate.ts` answers `emailSent: true` whenever sending did not throw, also when nobody could be mailed. The brief rules out changes to mail, so only the question says it. Recommendation: return the real result, so that the page can warn afterwards.
2. **Contract pickers read all pages** (at most 100 pages of 100, then an error instead of a cut list). Recommendation: keep it; a search box is the next step if an organization ever has thousands of contracts.
3. **"New version" still starts empty**, and says so. To start from the current text a person edits and saves, since each save makes a new version. Recommendation: keep it.
4. **An archived template cannot be renamed on the page**; its other actions are hidden too.
5. **Bulk void and bulk delete of invoices** and the resend flow are unchanged.
6. **An optional name is given only to a reader who may see that record**: the organization with `organizations:read`, invoice numbers with `invoices:read` and the site rule.
7. **After an unknown result the record dialog closes** and what was typed is lost. A recorded agreement cannot be deleted, so a second one is worse than typing again. Recommendation: keep it.
8. **"Generate invoice" names a period, but the request does not carry it.** A contract that is two periods behind can bill the next one if somebody else billed the first meanwhile. Recommendation: let the request carry the period, and let the server refuse another one (API change).
9. **"No tax" and "rate could not be read" are the same answer** (`effectiveTaxRate: null`). For a customer without tax the Issue question therefore gives the amount before tax and says that any tax is worked out at issue, although the amount is final. Recommendation: answer `0.00000` for a known zero (API change; the page already handles it).

## CI when this was written

On the commit before the last merge of `main`, Type Check had passed and no job had failed; other jobs were still running. The run for the last push had just started.
