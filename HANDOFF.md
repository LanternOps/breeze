## State

Finished.

# A walk through agreements, billing and the catalog

Walked on `fix/shared-parts-joined-36` at `aca5a18af0`. No product code was changed. Screenshots named below stay on the machine.

| List | Steps walked | Hold | Do not hold | Not possible here |
|---|---|---|---|---|
| agreements-and-office-lists | 15 | 14 | 1 (step 6, Void question) | the mail of "Remind" |
| billing-editors-saves (7 + 4 of round 2) | 11 | 11 | 0 | - |
| billing-lists-shared (8 + 1 of round 2) | 9 | 8 | 1 (step 2, the step is out of date) | - |
| catalog-and-service-lists | 7 | 6 | 1 (step 3) | - |
| first-weeks-invoice-from-work | 9 | 9 | 0 | a real Stripe connection (answer made up) |
| keys-contracts-and-catalog | 11 | 9 | 0 | 2 (step 6 a real phone, step 7 a real screen reader) |
| money-lists-open-figures | 11 | 11 | 0 | real mail of the payment requests (answer made up) |
| pax8-disconnect | 6 | 6 | 0 | a real Pax8 account |
| record-pages-billing (7 + 4 of round 2) | 11 | 10 | 1 (step 7, printing) | - |
| typed-work-agreements-windows | 8 | 8 | 0 | a real agent, Microsoft and Google (answer made up) |

"Hold" is the step as it is written. Some steps hold and still showed something beside them; that is in the findings.

**How far light, dark and German go.** Every step was walked in light, English, at 1280. In dark at 360 x 740 and in German at 1280 I opened 36 pages of the lists and looked at the first screen of each. I did not repeat each step there, and did not open each window again. First screens only also for the 14 pages opened at 390 and 1024.

## Findings, the worst for a person's day first

"Tried" means: put into the open page as a style or a listener, looked at, and gone again with the page. It was not built as a code change.

### 1. Quote editor: a price typed after Tab is appended to the old one (S)
- **Where:** a draft quote, price of a line.
- **What happens:** Tab from the quantity into the price and type 150. The field reads `100.00150`, is refused with "Use at most 2 decimals", and nothing is saved. In the quantity the same keys replace the value.
- **Proof:** seen twice; `l2-tabprice`.
- **File:** `apps/web/src/components/billing/quotes/QuoteLineRows.tsx:1305`. On focus the value changes from "$100.00" to "100.00", and the browser's selection is lost. Lines 554 (empty last row) and 1762 (cost) have the same code; I did not type in those two.
- **Repair, tried for 1305 (the field then reads `150`):**
  ```tsx
  onFocus={(e) => { const el = e.currentTarget; setPriceFocused(true); requestAnimationFrame(() => el.select()); }}
  ```

### 2. Printing a preview gives the page's frame and only the first sheet (M)
- **Where:** tab Preview of an invoice and of a quote, the browser's print.
- **What happens:** the print has the sidebar, the head, the MFA notice and the buttons on it. The page scrolls inside itself, so what lies below the window is missing: the quote ends in its price table, without total and signature.
- **Proof:** printed to PDF, one sheet each; the quote's page was 736 px high with 1377 px of content. `l9-7-quote.pdf`, `l9-7-invoice.pdf`. "Download PDF" is a different way and not affected.
- **File:** `apps/web/src/layouts/DashboardLayout.astro:59` (`h-screen overflow-hidden`); there is no `@media print` in the web app's styles.
- **Repair, tried roughly (the total and the signature field are then on the sheet):** a print style that sets the height of the frame to `auto` and its overflow to `visible`, and hides sidebar, head, notice, tabs and buttons. My rough rule hid the document's own head too, so the selectors have to name the frame's parts. Small alternative: say nothing about printing and leave "Download PDF" as the way.

### 3. Endpoint messages on a phone: choosing a message pushes the list off the screen (S)
- **Where:** `/endpoint-messages` at 390 px, press a message.
- **What happens:** the list becomes 504 px wide in a window of 390, so its right part, with the severity, is cut. The message opens below the whole list, out of sight: it looks as if nothing happened.
- **Proof:** measured; `l10-8wd-390`, `l10-8x-390`.
- **File:** `apps/web/src/components/endpointMessages/EndpointMessagesPage.tsx:199`.
- **Repair of the width, tried (390 of 390):** `grid grid-cols-[minmax(0,1fr)] gap-6 lg:grid-cols-[...]`. Not tried: scroll to the message after the press below `lg`.

### 4. The red message after "Copy link" cannot be read (S)
- **Where:** `/agreements/signed#status=pending`, menu of a request, "Copy link", when the browser refuses the clipboard.
- **What happens:** the message holds the signing link so that a person can copy it by hand. The link does not break; the text is more than 4000 px wide and runs out of the window.
- **Proof:** `l1-6-Copylink`, `fix-toast0`, `fix-toast1`.
- **File:** `apps/web/src/components/shared/Toast.tsx:261`.
- **Repair, tried (308 px, all of the link visible):** add `min-w-0 [overflow-wrap:anywhere]` to the `flex-1` span.

### 5. Pax8: a refused Disconnect gives its reason below the window (S)
- **Where:** `/integrations#pax8` at 1280 x 800, Disconnect with an order still open.
- **What happens:** the question closes and nothing seems to have happened. The yellow box with the reason and the link begins at 821 px in a window 800 px high, and is no toast. At 390 x 800 it was in view.
- **Proof:** measured; `l8-2-block-1280`.
- **File:** `apps/web/src/components/integrations/Pax8Disconnect.tsx:120`.
- **Repair, not tried:** on the box `ref={(el) => el?.scrollIntoView({ block: 'nearest' })}`.

### 6. The tool source window has no title and no margins (S)
- **Where:** `/settings/tool-sources`, "Add source"; Edit uses the same window.
- **What happens:** the first label stands on the upper edge, the fields touch the sides, the buttons the lower corner, and nothing says what the window is for. A screen reader does hear the title.
- **Proof:** `l10-6new`, repaired `fix-dialog`.
- **File:** `apps/web/src/components/toolSources/ToolSourceForm.tsx`, in the window around the form.
- **Repair, tried:** `<Dialog open onClose={requestClose} title={title} className="p-6"><h2 className="mb-4 text-lg font-semibold">{title}</h2>`

### 7. On a phone the switch and "Test" of a tool lie outside their card (S)
- **Where:** `/settings/tool-sources/<id>` at 360 px.
- **What happens:** the page is 87 px too wide. The switch begins at the edge, "Test" ends at 447 px.
- **Proof:** measured; `sw-dark-tool`.
- **File:** `apps/web/src/components/toolSources/DiscoveredToolsTable.tsx:356`.
- **Repair, tried (0 px too wide):** `flex flex-wrap items-center gap-2`.

### 8. Wrong words in German and Turkish on the billing pages (S)
All in `apps/web/src/locales/<language>/billing.json`. Not clumsy but wrong:

| Language, line | Shown | Means | Should be |
|---|---|---|---|
| de-DE 19 | Im Rückstand (billing timing "In arrears") | overdue | Nachträglich |
| de-DE 1990, 2521 | Herausgeber (tab "Editor") | publisher | Bearbeiten |
| de-DE 2081 | Bill zu | half English | Rechnung an |
| de-DE 284, 2604 | Alle Seiten (all sites) | all pages | Alle Standorte |
| de-DE 2624 | Zu (end of a period) | towards | Bis |
| tr-TR 2619, 2624 | Gönderen, Kime (period from, to) | sender, recipient | Başlangıç, Bitiş |

Proof: `sw-de-conDraft`, `sw-de-invDraft`, `l5-9-form-de-DE`, `l5-9-form-tr-TR`. A Turkish speaker should confirm the two Turkish words. I did not open the page that uses line 284.

### 9. Switching the organization closes the open tab (S)
- **Where:** `/ai-for-office#sessions` and `#templates` go back to Organizations; `/agreements/signed#status=pending` goes back to Signed.
- **What happens:** nothing of the organization before stays, as the step asks, but the person loses the tab.
- **Files:** `apps/web/src/components/clientAi/AiForOfficePage.tsx`, `apps/web/src/components/agreements/SignedAgreementsPage.tsx`. Neither calls `keepHashAcrossOrgSwitch` from `apps/web/src/lib/orgSwitch.ts`.
- **Repair, not tried:** call it as `apps/web/src/components/c2c/C2CDashboard.tsx:48` does, keeping the tab or the status only and not an open session.

### 10. "Choose one to continue" above a page that is already open (S)
- **Where:** `/settings/organizations/<id>` with all organizations in the head.
- **What happens:** the line says "This page shows one organization at a time — choose one to continue." while the page below shows that organization's settings.
- **Proof:** `l4-3-domains`, `l8-2-order`.
- **File:** `apps/web/src/lib/routeScope.ts:65`.
- **Repair, not tried:** `kind: 'org-record'` in place of `'org-required'`; `routeScope.test.ts:83` expects the old value.

### 11. Customer domains on a phone are a table whose actions cover the status (M)
- **Where:** organization settings, Domains, at 390 px. This is where the step does not hold: it promises a card for each domain. The email section of the ticketing settings does have cards.
- **Also:** at 1280 the status "Declared — mail routing only" is pressed into four lines.
- **Proof:** `l4-3-390`, `l4-3-domains`.
- **File:** `apps/web/src/components/settings/orgDomains/OrgDomainsTab.tsx:244` and following.
- **Repair, not tried:** draw the rows with the shared list, as the ticketing settings do; at once `whitespace-nowrap` on the status.

### 12. Invoice editor: the name of a line cannot be read at 1280 (S)
- **Where:** draft invoice, 1280 px and narrower.
- **What happens:** the name field is 57 px wide: "Support block 1" reads "Support". At 1440 it is 184 px and fits.
- **Proof:** measured; `l9-1-1280`, `l2-7-unsaved`.
- **File:** `apps/web/src/components/billing/InvoiceEditor.tsx:716`.
- **Repair, not tried:** `min-w-[11rem]` on the head cell of the item column. The table already scrolls sideways in its frame.

### 13. Contract page at 360 px is wider than the window (S)
- **Where:** `/contracts/<id>`. At 390 it is 1 px, at 360 it is 31 px.
- **Files:** `apps/web/src/components/contracts/ContractDetail.tsx:435` (lines), the table `contract-periods` on the same page, and `ContractDeliverablesSection.tsx:44` (buttons of a draft, 16 px).
- **Repair:** `overflow-x-auto` on the frame of both tables; for the lines tried, 31 became 23, which is the second table. `flex-wrap` on the buttons, not tried.

### 14. The organization's tab strip cuts "More" in German at 1280 (S)
- **Where:** `/organizations/<id>`; "Mehr" ends 15 px beyond the page and its arrow cannot be seen. In English it fits.
- **Proof:** measured on three tabs; `tabs-service`.
- **File:** `apps/web/src/components/shared/OverflowTabs.tsx`. Cause not found. Changing the window's width by 1 px does not repair it, so the remembered widths are too small. One candidate: they are measured again when `primaryKey` changes, and that key holds no label.

### 15. The service tab shows every date of 90 days above the list (S)
- **Where:** an organization's Service tab. With many deliverables "Upcoming 90 days" had 40 to 56 rows, and the list with search and filters came screens below.
- **File:** `apps/web/src/components/organizations/record/OrgServiceTab.tsx:191`.
- **Repair, not tried:** show the first 10 and a button "Show all". At 1024 the fixed actions column of that list also covers part of the columns (`l4-5-1024`).

### 16. The question of "Void" for a request does not name the recipients (S)
- **Where:** `/agreements/signed#status=pending`. Remind names them; Void names agreement, label and organization; Copy link asks nothing. The step expects the recipients. Whether Void should name them is a small decision for the owner.

### 17. A link to `/contracts/<id>#signed-agreements` stays at the top (S)
- The section lies at about 1160 px. The pill pressed on the open page goes there. No other page of the app links to it, so only a reload or a sent link is affected.
- **File:** `apps/web/src/components/contracts/ContractWorkspace.tsx:236`, which also compares strictly where `isSignedAgreementsAnchor` stands ready.

### 18. Small things, one line each
- **Preview and page disagree:** an issued invoice that was never mailed is "Issued" in the head and "Sent" in its preview (`l9-7-screen-invoice`). `invoiceDisplayStatus` in `apps/api/src/services/customerDocument.ts:280` gets the status only, without `sentAt`.
- **Toasts lie over windows on a phone:** over the head of the send window and the form that assembles an invoice (`l2-r2-1b-390`, `l5-5-375x800`).
- **Editors on a phone:** head and tabs take about 310 of 800 px, and the bar below takes more.
- **AI for Office tabs at 360 and 390:** "Office add-in usage" breaks into three or four lines; at 360 "Templates" passes the edge by 2 px. `AiForOfficePage.tsx:134` and `:143`: `overflow-x-auto`, `whitespace-nowrap`.
- **Two words for one tab:** "Detail" on an invoice, "Details" on a quote.
- **"Recipients: 1 devices"** in the message window: `apps/web/src/locales/en/devices.json:5132` has no singular.
- **"Pid"** should be "PID": the same file, lines 2333, 2348 and 4127.
- **Tool sources list** writes the date in the browser's form, not the chosen language's: `apps/web/src/components/toolSources/statusChip.tsx:39`.
- **Partner settings show the MFA notice twice** at 360 px: once from the frame and once from `PartnerSettingsPage.tsx:343`.
- **Catalog defaults:** the label "Default markup (%)" touches its field: `CatalogDefaultsCard.tsx:120`, `mr-2` or `block`.
- **Head of the actions column** is darker than the rest of the head: `apps/web/src/components/shared/list/ListTable.tsx:103`.
- **Mail addresses break inside a word** in narrow columns of the request lists.
- **The open entry of the sidebar** ("Contracts") can lie half under the block at the lower edge after loading.
- **One thing, three names:** "All orgs", "Partner-wide" and "All organizations" for the same scope on the template pages.
- **Dark, 360 px:** the calendar sign in the date fields of the AI for Office sessions is almost black on black; the Pax8 mark "Last sync failed" stays light.
- **Console:** `/settings/organizations/<id>` logs a red 404 for a customer without a Google connection or Entra tenant; the sign-in page logs one for a discovery address. In German and Turkish the first page after signing in (`/agreements/templates`) logged "Hydration failed"; the cause was not looked for.

**Seen and not a fault:** "Issue" and "Delete drafts" are offered for issued invoices too. `InvoicesPage.tsx:479` says that this is meant: the server decides and the answer counts the others.

## Packages

No two packages touch the same file.

| Package | Findings | Files |
|---|---|---|
| A. Editors | 1, 12 | `QuoteLineRows.tsx`, `InvoiceEditor.tsx` |
| B. Printing and frame | 2 | `DashboardLayout.astro`, print style |
| C. Shared parts | 4, 14, 18 (actions head, toast over window) | `Toast.tsx`, `OverflowTabs.tsx`, `ListTable.tsx` |
| D. Messages and tool sources | 3, 6, 7, 18 (recipients, PID, date) | `EndpointMessagesPage.tsx`, `ToolSourceForm.tsx`, `DiscoveredToolsTable.tsx`, `statusChip.tsx`, `devices.json` of each language |
| E. Pax8 | 5 | `Pax8Disconnect.tsx` |
| F. Billing words | 8, 18 (Detail, Details) | `billing.json` of each language |
| G. Organization pages | 10, 11, 15 | `routeScope.ts` and its test, `OrgDomainsTab.tsx`, `OrgServiceTab.tsx` |
| H. Agreements and AI for Office | 9, 16, 18 (tabs) | `AiForOfficePage.tsx`, `SignedAgreementsPage.tsx`, the Void window |
| I. Contract page | 13, 17 | `ContractDetail.tsx`, `ContractDeliverablesSection.tsx`, `ContractWorkspace.tsx` |
| J. Single lines | 18 (preview status, notice twice, markup label) | `customerDocument.ts`, `PartnerSettingsPage.tsx`, `CatalogDefaultsCard.tsx` |

If 16 or "Recipients" needs a new sentence in `billing.json` or `devices.json`, it goes into F or D.

## Single steps

**agreements-and-office-lists**
1. Templates, sort, search, page, archived, reload: holds.
2. Name opens the editor; archiving keeps the view: holds.
3. Unlinked only, Back: holds.
4. Nothing is fetched before the download: holds.
5. Recording clears the search and shows the new one: holds.
6. Questions of the row: **does not hold** for Void (finding 16). Remind was not confirmed, there is no mail server.
7. Section, pill, Send with a search set: holds; loading the link does not scroll (17).
8. AI for Office organizations: holds.
9. The same, read only: holds; the consent link and the deployment step were seen, the deployment step was not pressed.
10. Sessions, page 2, date: holds.
11. Flag: holds.
12. Templates, rename, delete asks by name: holds.
13. The same, read only: holds.
14. Switching the organization: holds; the tab is lost (9).
15. Widths 390, 1024, 1280: holds, no page too wide; the tab labels break (18).

**billing-editors-saves**
1. Read only: holds. 2. Blocked requests, questions: holds. 3. Refused deposit: holds. 4. Empty last row: holds. 5. Typed and a link pressed at once: holds. 6. Tab at 390: holds. 7. Invoice: holds; the question of Issue says nothing about a half-typed new line, as the report announces.
Round 2: 1 to 4 hold. Beside them: finding 1.

**billing-lists-shared**
1. Void across pages: holds.
2. Overdue with a date: **does not hold as written.** Chip, date filter and rows are right, the card is not marked. A later change means it so (`showsStatusAlone` in `billing/shared/statusFilter.ts`), so the step is out of date.
3. Drafts card: holds. 4. Duplicate, zero total: holds. 5. Delete draft: holds. 6. Billing tab of an organization: holds. 7. Switch with ticks: holds. 8. No permission: holds. Round 2, two bars at 390: holds.

**catalog-and-service-lists**
1. Catalog items: holds. 2. Known guests: holds. 3. Customer domains: **does not hold** in the organization's settings (11); holds in the ticketing settings. 4. Currency mismatches: holds. 5. Deliverables: holds; of the status filter only the choice of the field was followed (15). 6. Trust requests: holds. 7. Device connections: holds.

**first-weeks-invoice-from-work**
1. Assemble: holds. 2. Set rate: holds. 3. Open the draft: holds. 4. Only unrated: holds. 5. Narrow and low: holds. 6. Without the right: holds. 7. Keyboard: holds. 8. Without and with Stripe: holds, "with" by a made-up answer. 9. German and Turkish, 1280 and 375: holds, no text is cut; two labels are wrong (8).

**keys-contracts-and-catalog**
1 to 5. Focus while adding, editing, removing, slow network: hold. 6. Phone keyboard: not possible here; the focus does return to the search. 7. Heard once or twice: not possible here; the reason is both the description of the focused field and an alert, so twice is likely. 8. Expiry in the past: holds. 9. Pax8 cancel: holds, by a made-up answer. 10. Markup by Enter: holds. 11. Bundle: holds.

**money-lists-open-figures**
1. Outstanding figure: holds. 2. Issued and sent: holds. 3. Leave out: holds. 4. Timesheet hours with one line unticked, invoice hours for the other: holds, 150.00 and 100.00. 5. Person who may only send: holds. 6. Entry corrected meanwhile: holds, not issued and named. A blocked check holds the button back and offers Retry. 7. Out for signature: holds. 8. Payment requests: holds; "asked before, mail failed" was made up, and the send was cut: the page says that it does not know. 9. Set up without Stripe: holds. 10. Settings link: holds. 11. Quote with and without deposit: holds.

**pax8-disconnect**
1. Question and Cancel: holds. 2. Open order: holds; the box is below the window (5). 3. Disconnected, what was kept: holds. 4. Credentials again, the same mapping: holds. 5. Without the right: holds, no button. 6. Organization's tab while disconnected: holds.

**record-pages-billing**
1. Half-typed text through the tabs, also at 390: holds. 2. Links, badge, void struck through: holds. 3. Quote, change and send, revision notice on each tab: holds. 4. Contract actions, edit, reload: holds. 5. Network asset: holds. 6. Unknown id, no access: holds on all four pages. 7. Printing: **does not hold** (2); invoice and quote printed, a contract has no preview tab.
Round 2: new total in the question of Issue: holds. Removed line holds "Accept on behalf" until the undo time is over: holds. Shift+Tab in a draft of 16 lines at 390: holds, 90 stops. Web UI at 740 x 360: holds.

**typed-work-agreements-windows**
In each window Cancel, Escape and a click beside ask with text in it, keep the text, and close without a question when nothing was typed. Only the AI models window has an X; it does the same.
1. Send, record: holds. 2. Template read only (draft, archived, published, PDF): holds. 3. Offboard and onboard on a ticket and on contacts: holds, with the readiness of the recipes made up, because it needs Google or Microsoft. 4. Library, read only: holds, no start button and none to allow tools. 5. AI models, advisories, preview features: holds. 6. Tool sources, new, row, record, test: holds (6). 7. Message to two devices, history: holds, 1 queued and 1 failed with a sentence. 8. One and all organizations: holds; at 390 see finding 3.

## Not got to

- Dark and German for each window and each step (see "How far" above), and the lower part of long pages in them.
- Pressing the deployment step in agreements step 9, and choosing a value in the status filter of the deliverables.
- Typing in the two other price fields of finding 1.
- The cause of finding 14 and of "Hydration failed".

## Where the documents did not fit

- The Docker daemon did not run and had to be started.
- With `FORCE_HTTPS=true` from `.env.example` the API stops at the start: `PUBLIC_API_URL must use https:// when FORCE_HTTPS=true`. With `FORCE_HTTPS=false` in `.env` the stack came up.
- The images had to be built by hand with the certificate of the outgoing proxy.
- A language set through the API shows only after the next sign-in.
- Endpoint messaging is off until a configuration policy switches it on.
