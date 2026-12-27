# Handoff: billing pages (Refs #14987, #14905)

Pull request: #15420, https://github.com/LanternOps/breeze/pull/15420

## Points

All were confirmed on main first. None had been fixed since the review, so none was dropped.

| # | Point | Held on main | What changed | Test | Seen red |
|---|---|---|---|---|---|
| 1 | Signed agreements name their contract and template; "unlinked only" in the address; header search | yes | New read-only `contractName` in the list answer; both names are links; the filter is a hash key in both views; palette entry | `contractDocumentService`, `agreementsPermission`, `SignedAgreementsPage`, palette, `billingRecordNames` (integration) | API 2, web 10 |
| 2 | Autopay: reason on a phone, last charge, reasons for a button that is off, "organization", header search | yes | Card gives the reason; new read-only `lastCharge.invoice`; visible reasons tied to the controls; wording in 8 locales; palette entry | `AutopayListPage`, `OrgAutopayCard`, `enrollmentViews`, autopay route, integration | API 5 (+1 after the review), web 12, card 2 |
| 3 | Quotes: title after Cancel; Duplicate without a mouse | yes | Title cleared when the dialog opens; the button is always visible and its column stays in view | `QuotesPage` | web 2 |
| 4 | Quote record: cancel line, mark ordered, record order, template link, search limit | yes | Shared confirm dialog; count of lines left out; the wrong field is named; template link; both product searches ask for one row more than they show, so the page knows that it was cut | `QuoteOrderTracking`, `QuoteDetail.orderBreakdown`, `DistributorLookup`, `Pax8ProductLookup`, contract block | web 8 |
| 5 | Invoice names its contract or quote | yes | New read-only `source` in `GET /invoices/:id`; links in the header | `invoices.source`, `InvoiceWorkspace`, integration | API 4, web 2 |
| 6 | Contracts: currency report, editing state, shared currency dialog | yes | Menu of the list and palette; `#edit=1`; `ChangeCurrencyDialog` | `ContractsList.hashlink`, `ContractWorkspace.permissions`, `ContractDetail.currency` | web 4 |
| 7 | Agreement template: preview in the address | yes | `#preview=1` | `AgreementTemplateEditor.versions` | web 1 |
| 8 | Shared headers and tab strips, organization links, English text | yes | `PageHeader` on the lists, the agreement pages, the contract record and the currency report; `OverflowTabs` on quotes and invoices; organization cells are links; bulk results, group kinds and the PDF error are in the locales | list, workspace, `CurrencyMismatchesTab`, `TemplatesPage`, `useQuotePdfDownload`, `QuoteEditor.deviceSet` | web 15 |

## Left as it is, and why

- **Agreements tab strip.** It is two real links between two pages. `OverflowTabs` draws buttons for one page and cannot navigate, so no shared part fits. The alerts pages keep their own strip for the same reason.
- **Header of quotes and invoices.** It is pinned and holds an editable title. `PageHeader` has neither. The two records already share one header.
- **List headers inside an organization's record** stay an `h2`: the page around them has the `h1`.
- **Sample values in the preview of an agreement template** ("Acme Corporation" and so on) stay English. They stand in for customer data.
- **Reissued invoice.** It names its contract, but not the quote: the quote points at the invoice that was voided.
- **Editing a contract, then its "under agreement" link:** the address changes to the agreement's anchor. The editor stays open, but a reload from there opens the read view.

## Review

Review run: in-session reviewer subagent. Seven findings, five fixed and two left:

1. A type error in the new tab strip (fixed).
2. Back closed the editor or the preview under typed text (fixed: the two flags no longer add a step to the history).
3. The invoice of the last charge needed a stricter rule in the new code (fixed, test seen red).
4. The "under agreement" link drops the editing flag from the address (left, see above).
5. The tests of the product searches did not assert the extra row (fixed).
6. A reissued invoice does not name its quote (left, see above).
7. A German word that did not match the question before it (fixed).

## Checks

| Check | Result |
|---|---|
| Whole web suite, 4 shards | 46,894 passed, 1 todo |
| Web typecheck (`astro check`), also after the merges of main | 0 errors |
| Whole API suite, 8 shards | 152,955 passed, 485 failed, and one file did not load. That file was `invoices/bulk.test.ts`: its mock was too small for this change; fixed, and the invoice, contract and autopay routes pass (650). The others are in 6 files that this branch does not touch. Those of the configuration tests pass with a clean environment. The other three (log forwarding over a socket, the raster of the classic quote PDF, the prune warning of the discovery report) fail the same on main on this machine |
| API typecheck | clean. Runtime code in one run, the tests in three parts that together hold every file (one run needs more memory than was there) |
| Integration: billing names, contract documents, autopay, invoices, agreement requests, quote acceptance | 596 passed in 38 files |
| Integration suite coverage | 5 passed |
| After merging the related billing change from main: billing routes and services (API) | 8,140 passed |
| the same: billing, contracts, agreements, locales and guard tests (web) | 3,923 passed, 1 todo |
| the same: web typecheck and typecheck of the API's runtime code | clean |
| the same: integration of billing names, autopay and invoices | 515 passed in 27 files |
| `pnpm pre-pr` | 59 passed, 2 failed. The two were the typechecks: the API one ran out of memory, and the web one found the PDF tests without a message, since fixed. Both are clean in the runs above |
| Web tests of billing, contracts, agreements, shared parts, layout, organizations, tickets, software, lib and locales, after the first merge of main | 13,609 passed, 1 todo |

## Seen red

- Point 8: 7 failures in the quote and invoice part and 8 in the contract and agreement part. 22 more failures there came from the preview flag of point 7 that stayed in the address between tests; the tests now start from a clean address.
- A read of signed agreements in the new integration test, red once because the test left out the filter "all" (a mistake in the test).
- The other counts are in the table.

## Refused calls

None. The pull request, its two comments and the pushes went through.

## Not verified

- Nothing was looked at in a browser: the layout of the shared header on the lists and the contract record, the tab strip in the pinned header of quotes and invoices, and the pinned Duplicate column were checked by tests and by reading only.
- The header search and the links were tested in components, not in a running dashboard.
- The product searches were tested with mocked answers, not against a distributor.
- Translations are machine-drafted.
- The full suites ran before the last merges of main, and the API's test files were not typechecked again after them. The last merge (one ticket fix) was not tested here; CI covers it.

## Decisions for the owner

1. Editing and preview do not add a step to the history: Back leaves the page, as before. Tabs do add one. Is that right?
2. Should a reissued invoice name the quote of the invoice it replaces? That needs a rule for which quote counts.
3. Should there be a shared tab strip for links between pages? Agreements and alerts each have their own.
4. The German status "Abgesagt" for a cancelled contract reads like a called-off event. The new bulk result says "gekündigt", as the question does. The status itself was not changed.

One private note for the orchestrator: `apps/api/src/routes/autopay/index.ts`.
