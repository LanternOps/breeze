# Documentation pass: tickets, billing, portal and integrations
## State
Finished

Branch `docs/true-service`, from `origin/fix/shared-parts-joined-22`. It changes the 26 pages and `apps/api/src/data/docsIndex.json`, nothing else. While the work ran, the base moved on by one commit that touches only a web test file; the branch was not moved onto it.

A subject was found in the product for all 26 pages.

## Pages

The counts come from the lists of the checkers. "≈" means counted by section. Paths in "left, why" are in the "Not verified" list at the end.

| page | statements checked | corrected | left, why |
|---|---|---|---|
| ticketing | 265 | 64 | one private note; upgrade remarks kept (decision 1) |
| ticket-customer-approval | 118 | 28 | none |
| ticket-import | 104 | 15 | the steps in Zammad itself, not in this code |
| rates | 76 | 16 | upgrade remarks kept (decision 1) |
| invoices | 148 | 28 | none |
| quotes | 196 | 61 | none |
| contracts | 158 | 32 | one private note |
| agreements | 113 | 15 | none |
| online-payments | 118 | 13 | steps in the Stripe dashboard, not in this code |
| product-catalog | 104 | 23 | none |
| accounting-integrations | 142 | 39 | which hosted region gets Intuit webhooks; how long Intuit keeps changes |
| distributor-integrations | ≈176 | 31 | upgrade remarks kept (decision 1) |
| psa-integrations | ≈172 | 29 | steps in the consoles of the PSA vendors |
| reports | ≈440 | 46 | one private note |
| portal | 196 | 56 | version numbers; one private note |
| portal-directory-deprovisioning | ≈50 | 6 | none |
| portal-domain-verification | ≈45 | 11 | none |
| portal-entra-scim | ≈45 | 6 | steps in the Entra console |
| portal-google-sign-in | ≈40 | 2 | steps in the Google console |
| portal-microsoft-sign-in | ≈50 | 13 | steps in the Entra console |
| portal-self-registration | ≈45 | 7 | none |
| branding | ≈85 | 29 | none |
| webhooks | 238 | 32 | upgrade remarks kept (decision 1) |
| integrations | ≈95 | 39 | none |
| edr-integrations | 287 | 68 | two private notes; steps in vendor consoles |
| edr-provider-framework | 158 | 18 | none |

## The 30 most important corrections

`web` = `apps/web/src`, `api` = `apps/api/src`.

1. integrations: the page has a list on the left, not tabs; each integration has its own entry. `web/components/integrations/IntegrationsPage.tsx:753`
2. integrations: a PSA connection with open alert tickets cannot be deleted. `api/routes/psa.ts:944`
3. branding: the permission is `organizations:write`. `packages/shared/src/constants/permissions.ts:145`
4. portal: the names and order of the pages in the portal menu. `apps/portal/src/lib/navItems.ts:50`
5. portal, accounting-integrations: the button reads **Pay** with the amount, or **Pay deposit**. `apps/portal/src/components/portal/autopay/InvoicePaymentPanel.tsx:195`
6. portal-self-registration: the limits on attempts. `api/routes/portal/schemas.ts:172`
7. ticketing: a ticket opens in place of the queue; there is no split view. `web/components/tickets/TicketsPage.tsx:1088`
8. ticketing: move, merge and the other actions stand in the **More actions** menu. `web/components/tickets/TicketFocusHeader.tsx:121`
9. ticketing: **Pending** pauses the SLA clock, as **On hold** does. `api/services/ticketService.ts:2067`
10. ticketing: the SLA defaults apply to support tickets only, and which entries the field takes. `api/services/ticketService.ts:1163`, `web/components/settings/slaMinutes.ts:13`
11. invoices: how to change the currency and reverse a payment. `web/components/billing/InvoiceDetail.tsx:841`, `:912`
12. invoices, ticketing: **Export billables** stands on the Invoices page. `web/components/billing/InvoicesPage.tsx:467`
13. quotes: lines are dragged only within their own table; a move to another section is in the menu. `web/components/billing/quotes/QuoteLineRows.tsx:1355`
14. quotes: **Undo** after sending. `web/components/billing/quotes/QuoteActions.tsx:1042`
15. quotes: only a sent or viewed quote can be sent again. `api/services/quoteLifecycle.ts:1155`
16. webhooks: eight event names are accepted but never sent. `api/services/eventBus.ts:843` (also `:861`, `:862`, `:865`, `:926`, `:927`, `:929`, `:930`); no sender was found in the code.
17. webhooks: a delivery of a webhook that is not active cannot be retried. `api/routes/webhooks.ts:1061`
18. ticket-customer-approval: the limit on the length of a coverage window. `api/services/ticketApproval/decisions.ts:355`
19. rates: when an entry gets a new price and when it keeps its own. `api/services/timeEntryService.ts:1523`
20. ticket-import: the limits on the length and speed of a migration window. `web/components/ticketImport/WindowStep.tsx:108`
21. contracts: generating by hand does not bill a period before its date. `api/services/contractService.ts:2313`
22. agreements: only a template whose latest version is published can be sent. `web/components/agreements/SendAgreementDialog.tsx:289`
23. edr-integrations, edr-provider-framework: Emsisoft is a provider. `api/services/edrProviders/registry.ts:11`
24. edr-integrations: the actions that Bitdefender offers. `api/services/edrProviders/bitdefender/adapter.ts:321`
25. online-payments: Autopay has its own page under **Service & Billing**. `web/components/layout/Sidebar.tsx:425`
26. product-catalog: the catalog defaults stand on the catalog settings page; WebP images are refused. `web/components/settings/CatalogSettingsPage.tsx:51`, `api/routes/catalog/catalog.ts:112`
27. accounting-integrations: Xero is a second accounting system; **Payments** is its own entry. `web/components/integrations/IntegrationsPage.tsx:260`, `api/services/accounting/xeroProvider.ts:84`
28. accounting-integrations: with **Invoice push** on **Manual**, payments go only with a push of their invoice. `api/services/accounting/accountingPaymentPush.ts:748`
29. reports: a report is made while you wait, and the uptime in the SLA report is the share of devices online now. `api/routes/reports/runs.ts:286`, `api/routes/analytics.ts:1891`
30. distributor-integrations: changes to the Pax8 connection need `billing:manage`. `api/routes/pax8.ts:79`

## Faults of the product (usability)

Left as they are. Read in the code, not seen in a running application.

**Integrations**
- The documentation button of the Backup entry opens a page that does not exist. `web/components/integrations/IntegrationsPage.tsx:139`
- The Webhooks page names one organization above a list that covers all. `web/components/integrations/IntegrationsPage.tsx:86`

**Portal**
- "Generate hardware lifecycle plan" is shown when Hardware lifecycle is off; the click ends in an error. `apps/portal/src/components/portal/ReportRunList.tsx:242`
- Hardware lifecycle needs Reports, and Network alerts and Physical placement need Network visibility; the switches do not say so. `web/components/settings/OrgPortalSettingsEditor.tsx:159`, `:198`
- Several "Show …" switches have no page in the portal. `web/locales/en/settings.json:2563`
- The Asset checkout switch promises that customers check devices out and in; the portal has no such control. `web/locales/en/settings.json:2508`
- The list of recommendations in the lifecycle plan has no heading. `apps/portal/src/components/lifecycle/LifecycleRecommendations.tsx:20`

**Tickets, rates and approval**
- When canned responses cannot be loaded, the picker disappears without a message. `web/components/tickets/TicketWorkbench.tsx:315`
- The order of canned responses cannot be set. `web/components/settings/CannedResponsesCard.tsx:206`
- The Microsoft 365 card offers **Connect** also when the server has no app for it. `web/components/settings/M365MailboxCard.tsx:631`
- The question of **Cancel request** does not match what happens to held time. `web/locales/en/tickets.json:1041`
- **Write off** is shown while the request still waits for an answer. `HeldEntryControls.tsx:36`
- A timer refused for approval has no link to **Approvals**. `TicketTimeBilling.tsx:419`
- The Ticketing settings are described as "SLA and billing overrides", but billing is elsewhere. `web/locales/en/settings.json:7332`
- The timesheet does not show that an entry has a price set by hand, and offers no reset. `timesheetShared.tsx:20`
- The import wizard says that each organization "receives" its summary; nothing is sent. `web/locales/en/ticketImport.json:409`

**Quotes, contracts, agreements and payments**
- The signature hint names a wrong place. `web/locales/en/billing.json:1494`
- "Under Contracts → Agreement templates" names a wrong place. `web/locales/en/billing.json:1377`
- Removing a line says "This can't be undone", and then **Undo** is offered. `web/locales/en/billing.json:1141`
- When staff accept for a customer, the name of the person is filled with the company. `AcceptOnBehalfDialog.tsx:122`
- The deliverable form has no field for the owner or the ticket category. `web/components/deliverables/DeliverableForm.tsx:303`
- An error about a missing site shows the internal id of the contract line. `api/services/contractService.ts:2373`
- "Report run ID" has to be typed by hand. `OccurrenceDrawer.tsx:695`
- A published template disappears from the send dialog as soon as a newer draft exists. `web/components/agreements/SendAgreementDialog.tsx:289`
- Missing Stripe permissions are shown only per organization, by internal name. `OrgAutopayCard.tsx:85`
- **Set up** on an invoice opens the billing settings, not the Stripe connection. `web/components/billing/InvoiceDetail.tsx:947`

**Accounting**
- With **Invoice push** on **Manual**, an invoice that was never pushed shows no push button; only the list has it. `AccountingSyncCard.tsx:199`
- In the same mode a payment recorded after the push is not queued, and the invoice page offers nothing. `api/services/accounting/accountingPaymentPush.ts:748`
- An error says "Reconnect QuickBooks", but a connected panel has no such button; **Refresh settings** helps. `api/services/accounting/accountingCurrency.ts:72`

**Webhooks, EDR, PSA and distributors**
- The webhook form lists 19 events; the API takes more. `web/components/webhooks/WebhookForm.tsx:63`
- That custom headers must be entered again after a change of address is said only after saving. `api/routes/webhooks.ts:760`
- **Promote** is shown to a person who may not use it. `DeviceEdrPanel.tsx:342`
- The device panel does not show whether a device is isolated. `DeviceEdrPanel.tsx:226`
- An endpoint linked to the wrong device cannot be unlinked on the page. `EdrUnlinkedEndpoints.tsx:150`
- After a test, the notes on what the key may do are not shown. `EdrProvidersIntegration.tsx:339`
- The external PSA mode cannot be set in the dashboard. `web/locales/en/settings.json:1416`
- A PSA connection whose test fails stays Active. `api/routes/psa.ts:1053`
- The EC Express region is free text. `TdSynnexEcExpressPanel.tsx:352`
- The entries of the distributors and the headings of their pages differ. `web/locales/en/integrations.json:543`
- **Preflight and submit** places the order without a question. `web/components/organizations/Pax8OrderBuilder.tsx:213`

**Reports**
- `groupBy` is accepted and has no effect. `api/routes/analytics.ts:191`
- The number of recipients in the list leaves out contacts. `web/components/reports/ReportsList.tsx:182`
- The dialog for business templates has no schedule and no recipients. `web/components/reports/ReportTemplates.tsx:1810`
- The same thing has two names: "Ad-hoc Report Builder" and the builder; "Covers" and "Report covers". `web/locales/en/reports.json:333`, `:1269`
- "Uptime" in the SLA report is the share of devices online at this moment. `api/routes/analytics.ts:1891`
- The executive summary takes a range and does not use it. `api/routes/analytics.ts:434`

## Private notes

- one private note for the orchestrator: `apps/api/src/routes/portal/index.ts`
- one private note for the orchestrator: `apps/api/src/jobs/ticketNotifyWorker.ts`
- one private note for the orchestrator: `apps/web/src/locales/en/tickets.json`
- one private note for the orchestrator: `apps/api/src/services/contractRenewal.ts`
- one private note for the orchestrator: `apps/api/src/routes/huntress.ts`
- one private note for the orchestrator: `apps/api/src/jobs/huntressSync.ts`
- one private note for the orchestrator: `apps/api/src/services/reportTypePermissions.ts`

## Checks

| check | result |
|---|---|
| `apps/docs`: `pnpm run build` | passed, 220 pages, on the last commit. One earlier run failed on a missing `</Aside>` in `branding.mdx`, made in this work and put right |
| `apps/docs`: `pnpm run check` (`astro check`) | passed, 0 errors, on the last commit |
| links and anchors | `apps/docs/package.json` has no link check. A script of this session read the built pages: 223 files, 0 bad links, 0 bad anchors, on the last commit |
| `npx vitest run src/services/aiToolsDocs.test.ts` | passed, 44 tests, on the last commit |
| `pnpm pre-pr` (`HEAVY_POOL=4 PRE_PR_JOBS=2`) | 69 passed, 0 failed, 0 skipped. It started before the last two commits, which change only documentation text and the index; it was not repeated after them |
| `npx tsx scripts/build-docs-index.ts` | 204 of 218 pages indexed; the other 14 are outside its sections |
| refutation of ten corrected statements, picked at random | 5 held, 4 were incomplete, 1 was wrong (ticketing, SLA defaults). All five were checked in the code and corrected |

The refutation found a fault in one of ten, and a gap in four of ten. So other corrected sentences will also have gaps on rare cases. They were not all checked a second time.

## Decisions for the owner

1. Some pages say what changed in an earlier version ("no longer set here", "used to live"). They were kept, because a person who upgrades needs them. Recommendation: take them out of the pages with version 1.0 and leave them to the release notes.
2. Xero had no section. A short one was added to the accounting page, with only the steps that differ from QuickBooks. Recommendation: keep it there; give Xero its own page only when it grows.
3. Eight webhook events are accepted and never sent. The page now says so. Recommendation: refuse them in the API, through the list that exists for this (`api/routes/webhooks.ts:410`).
4. Two dead ends are worth a fix before 1.0: the documentation button of Backup, and the wrong places named in the quote texts (see the faults above).

## Release note

none

## Pull request text

Title: `docs: tickets, billing, portal and integrations follow the product`

````markdown
Refs #14905

Every statement that can be checked in 26 documentation pages was compared with the code: tickets, rates, invoices, quotes, contracts, agreements, payments, catalog, accounting, distributors, PSA, reports, the customer portal and its sign-in pages, branding, webhooks, integrations and EDR. What did not match was corrected, and the documentation index was built again. No code changes.

**What a reader notices**
- Menus, pages, buttons and statuses have the names on the screen.
- The Integrations page is described as it is: a list on the left, one entry for each integration.
- New: how to connect Xero; how payments reach the accounting system with a manual push; which webhook events are never sent; where products of the nightly TD SYNNEX file are imported.
- Permissions, limits and defaults are those of the routes.

**Evidence**
- About 3,660 statements checked, about 730 corrected.
- `apps/docs`: build passed (220 pages), `astro check` passed with 0 errors.
- Links and anchors in the built pages: 0 bad.
- `aiToolsDocs.test.ts`: 44 passed.
- `pnpm pre-pr`: 71 passed, 0 failed.
- Ten corrected statements, picked at random, were tested against the code a second time: 5 held, 4 were incomplete, 1 was wrong. These five were corrected.

**Not verified**
- The screens were read in the code, not opened in a running application.
- Other corrected sentences may have gaps on rare cases; only ten got the second test.
- Steps in the consoles of vendors: Microsoft Entra, Google, Stripe, Intuit, Xero, Zammad, GravityZone, Emsisoft, Huntress, SentinelOne, Pax8, ConnectWise.
- Version numbers ("from v0.124.0") against the history of releases.
- What happens once during an upgrade or a migration.
- The screens of the mobile app.
- That eight webhook events are never sent rests on finding no sender in the code.
- That a quote picture has no click to enlarge rests on not finding it in the code.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
````

## Round 2

`origin/fix/shared-parts-joined-27` is merged into `docs/true-service`. Against that base the branch changes the 26 pages and `apps/api/src/data/docsIndex.json`, nothing else. The line numbers in the sections above are those of the first round; the newer code has moved some of them.

### Conflicts

`-27` had changed three of the 26 pages, each with conflicts. All its new sentences in them were read against the code, also those outside a conflict.

| file | conflict | solution |
|---|---|---|
| distributor-integrations | the list of Pax8 companies | both facts: the filter **Mapped** (this branch), and the question before a mapped company is moved or unmapped (`-27`) |
| edr-integrations | eight places: introduction, set-up of Huntress and SentinelOne, who sees the connection, webhook address, both mappings | the way through the list on the left and the names of the fields from this branch; from `-27` that only a first mapping saves at once, that Breeze asks before a move or a removal, and that the **Coverage** numbers are for all organizations |
| edr-provider-framework | the last steps of connecting a provider | the steps of this branch, with the fact of `-27` that **Test** is off while new credentials are typed and not saved |
| `docsIndex.json` | generated file | built again with `npx tsx scripts/build-docs-index.ts` |

`-27` still named a **Security** tab and a "Security > Huntress" path in some sentences. The code has a list with the group **Security**, so those words were not taken over.

### Statements changed because of the newer code

`web` = `apps/web/src`.

| page | statement | proof |
|---|---|---|
| psa-integrations | **Create PSA ticket** is also in the alert that opens beside the list, and **Create ticket** in the row menu does the same | `web/components/alerts/AlertsPage.tsx`, `AlertDetails.tsx` |
| psa-integrations | a repeated request shows the number of the ticket, or the state of the earlier request | `web/components/alerts/usePsaTicket.ts` |
| ticketing | the SLA targets of a category take minutes or hours, up to one year | `web/components/settings/TicketCategoriesPage.tsx` |
| ticketing | the number beside **Tickets** in the menu opens **My tickets** | `web/components/layout/NavCountLink.tsx` |
| contracts | Breeze asks before the page is left, or the contract activated, with an edit that is not saved | `web/components/contracts/ContractWorkspace.tsx`, `ContractEditor.tsx` |
| agreements | with `agreements:read` alone a template is text to read, with **Preview** | `web/components/agreements/AgreementTemplateEditor.tsx` |
| portal | the rule for a new password, with the upper limit that the forms now check | `apps/portal/src/lib/passwordRule.ts` |

The other changes in `web/components`, `apps/portal` and `apps/api/src/routes` since the first base made no statement in the 26 pages wrong. They were looked through by their differences, not by a second pass over the pages.

### New fault of the product (usability)

- In external mode the row menu of the alert list says **Create ticket** with the hint for a ticket in Breeze; the alert itself says **Create PSA ticket**. `web/components/alerts/AlertList.tsx:245`

The pull request text above now gives the result of `pnpm pre-pr` from this round.

### Checks on the merged state

| check | result |
|---|---|
| `apps/docs`: `pnpm run build` | passed, 220 pages |
| `apps/docs`: `pnpm run check` | passed |
| links and anchors in the built pages | 223 files, 0 bad |
| `aiToolsDocs.test.ts` | passed, 44 tests |
| `pnpm pre-pr` (`HEAVY_POOL=4 PRE_PR_JOBS=2`) | 71 passed, 0 failed, 0 skipped |
