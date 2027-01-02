## State

Finished. All nine lists are walked; what could not be done here stands in the table and under "Not reached". No work branch exists: the brief asks for none, and no product code is changed.

# Third walk: tickets, money, settings and organizations

Walked on `fix/shared-parts-joined-55` (`bbdcfb5277`) with the local stack, Chromium only.

| List | Steps walked | Hold | Do not hold | Not possible here |
|---|---|---|---|---|
| 1 `invoice-and-quote-second-walk` | 9 of 9 (7 and 2 of its second round) | 9 | 0 | the reading out in step 5 (screen reader) |
| 2 `ticket-page-second-step` | 11 of 11 | 11 | 0 | – |
| 3 `organization-settings-after-the-walk` | 10 of 10 | 8 | 1 (step 3, in part: findings 5 and 6) | half of step 6 (needs an installed extension) |
| 4 `settings-and-ai-second-walk` | 10 of 10 | 9 | 1 (step 5 in German, known) | screen reader in 3; chat without an organization in 6; the half of 10 with Wisp switched on |
| 5 `integrations-keep-what-was-typed` | 8 of 9 | 7 | 0 | step 6 (Microsoft consent); real Stripe and the other accounting provider in 7; screen reader in 9 |
| 6 `print-a-quote-or-an-invoice` | 5 of 5 | 2 | 3 (steps 1, 2, 3: findings 1, 21, 22) | Firefox and Safari; the PDF viewer itself (this browser has none) |
| 7 `agreements-and-service-after-the-walk` | 10 of 10 | 10 (4 and 6 in part) | 0 | screen reader in 3 |
| 8 `settings-narrow-and-dark` | 7 of 7 | 7 | 0 | a real phone in 5, a real tablet in 6 |
| 9 `money-pages-by-touch-and-in-the-dark` | 8 of 9 | 8 | 0 | step 3 (a real iPad) |

## Findings, the worst for a person's day first

"Tried" says whether I tried the repair; everything else about a repair is read from the code. Findings 21 and 22 came last and keep their number, but stand where they weigh.

**1. A printed quote shows the full subtotal at the foot of every sheet.** S
A quote with 24 lines, Preview, print: sheet 1 ends after line 7 with "Subtotal $2,700.00", sheet 2 after line 23 with the same sum, sheet 3 again. A customer reads the sum of the whole as the sum of the sheet. Expected: once, after the last line.
The browser repeats a `<tfoot>` on each sheet. `packages/document-ui/src/DocumentLineTable.tsx:126`, rule missing in `apps/web/src/styles/print.css`. Repair, inside `@media print`:
```css
tfoot { display: table-row-group; }
```
Tried in the page: "Subtotal" appears 3 times before, once after. Other documents that print this table get the same repair. Proof `l6-1big-1`, `l6-1big-2`.

**21. Printing a quote with an uploaded agreement: a grey box stands where the document should be.** M
Preview, print, without having pressed "Read": the agreement is opened for the print, but its file is only fetched at that moment. On paper there is an empty grey box, torn over two sheets, and no word that a document belongs there. The customer's copy then lacks the terms and does not say so.
`apps/web/src/components/billing/documentHostComponents.tsx:28` draws the placeholder, and the file stands in an `<iframe>` (line 31), which paper shows at best in part. Repair: for print, hide the frame and the placeholder and print one sentence instead ("The document … is attached as a PDF of its own"). Not tried. What a browser with a PDF viewer prints after "Read" I could not see. Proof `l6-2-p-1`, `l6-2-p-2`.

**2. A void invoice still says "Deposit unpaid", also to the customer.** S
The list of invoices and the customer's list in the portal show the yellow badge beside "Void". A customer may pay something that is not owed.
`apps/web/src/components/billing/invoiceColumns.tsx:22`: add `|| invoice.status === 'void'` to the condition that returns null. Portal: `apps/portal/src/components/portal/InvoiceList.tsx:132`, `inv.status === 'void' ? null : depositBadgeState(inv)`. Not tried. Proof `l1-r1-1280`, `l1-r2`, `l1-dark-invs`.

**3. `/ai/chat` with a notice above it: the text field lies below the window.** M
With the MFA notice on top, a new conversation shows suggestions and no place to type: the field begins at 799 of 800 px (899 of 900 at 1440 x 900). One has to scroll the page to find it.
`apps/web/src/components/workspace/WorkspacePage.tsx:255` takes `h-full` although the notice takes space. The ticket page solved the same with `useFillAvailableHeight` (`components/tickets/useFillAvailableHeight.ts`): `style={{ height: useFillAvailableHeight(rootRef) }}` on the root. The same height set by hand in the page: the field then lies at 723 to 755 px, whole in view. Proof `wI-2`, `l4-6b`.

**22. Printing a device page: the chart runs off the sheet and its lines are missing.** S to M
With data of 24 hours, printed from windows of 1280, 1600 and 1920: the right end of the chart lies outside its card and the sheet. From 1280 the lines stop after a third, from 1600 and 1920 there are axes and no lines. A report on paper shows a device without values.
`apps/web/src/components/devices/DevicePerformanceGraphs.tsx:328–353` (and the second chart from 382). Likely cause of the missing lines: the chart is drawn anew for the sheet and begins its animation again, so `isAnimationActive={false}` on `<Line>` and `<Area>` is the first thing to try (not tried). After waiting a second in the print layout the lines were whole, which fits that. For the width I tried `max-width: 100%` on the chart in the print style: it makes the chart vanish, so it is **not** the repair. Proof `pr1280-1`, `pr1600-1`, `pr1920-1`, `l6-3-dev-p-1`.

**4. Resolving a ticket scrolls its title and its status out of view.** S to M
1280 x 800, a ticket that is "not in this view", with the MFA notice on top: choose Resolved. The head of the ticket moves 40 px up under the strip; title, status, priority and assignee cannot be read. At 1440 x 900 it does not happen.
Measured: the ticket has 534 px, its content needs 574 once the form is open. `TicketComposerZone.tsx:262` (`scrollWithinNearest(panel)`) then scrolls to the form. That scroll is right, because without it the buttons of the form would be cut; `preventScroll` on the focus in `TicketWorkbench.tsx:489` changes nothing (tried). The space is taken by the conversation, which never gets smaller than `min-h-60` (`TicketWorkbench.tsx:1057`). Repair: a smaller minimum while a form is open, for example `min-h-40`. Not tried. Proof `l2-3a`, `l2-3b`, `wI-1`.

**5. A missing right is shown as a failure with "Retry".** S
A person who may only read organizations opens an organization's settings, Ticketing: red "Business calendar failed to load. Retry"; Billing: "Payment reminders … could not be loaded, or you do not have access" with Retry. Retry can never work.
`apps/web/src/components/settings/OrgTicketSettingsEditor.tsx` (`loadCalendars`, about 184–203, drawn about 516) and `OrgBillingSettings.tsx` (`org-billing-payments-retry`): on 403 show the sentence about access without the button. Not tried. Proof `l3-3-ticketing`, `l3-3-billing`.

**6. "Enable all visibility" looks pressable and is not.** S
Customer Portal tab, read only. `OrgPortalSettingsEditor.tsx:486`: add `disabled:cursor-not-allowed disabled:opacity-50`. Proof `l3-3-portal`.

**7. Delete several drafts: the question does not tell them apart.** S to M
Names are cut or the same ("Draft invoice" twice), so one confirms without knowing what goes. `BulkDeleteQuestion.tsx`, `InvoicesPage.tsx`, `invoiceName`: add organization and total to a draft's name. Proof `l1-r1-1280`, `l1-r1-360`.

**8. German: wrong words.** S
All in `apps/web/src/locales/de-DE/`.
| Line | Now | Better |
|---|---|---|
| `billing.json:2001`, `:2557` | Herausgeber (a publisher) | Editor |
| `billing.json:2641` | DRAFT-Rechnungen | Entwürfe |
| `billing.json:52` | Abbrechen (on a contract: to close a window) | Vertrag beenden |
| `billing.json:2726` | {{count}} geöffnet | {{count}} offen |
| `billing.json:2559` | Detailliert | Details |
| `billing.json:1279`, `1284`, `1285`, `1751` | bei Abnahme | bei Annahme |
| `alerts.json:197` | Ack | Bestätigen |
| `billing.json:2093` | Bill zu (over the customer's address) | Rechnung an |
| `common.json:59` and `:2194` | Zeiterfassungen / Stundenzettel, one page | one word |
| `settings.json:7690` | SLA überschreibt | Abweichende SLA-Werte |
| `integrations.json:381`, `843`, `908` | Kunden-ID (a customer's number) | Client-ID |
| `integrations.json:766`, `911` | Kundengeheimnis | Client-Secret |
| `integrations.json:847`, `914`, `settings.json:6810`, `6983`, `7030` | Testverbindung (on a button) | Verbindung testen |
| `integrations.json:919` | Firmenkartierung | Firmenzuordnung |
| `integrations.json:478`, `906`, `1040`, `common.json:3119` | "… im Wert von API / MFA / PAM" (worth) | "API-Schlüssel", "MFA-Bestätigung", "Management-URL und API-Token", "PAM-Genehmigung" |

Proof `l1-de-inv`, `l1-de-qed`, `p7-de-inv`, `p3-de-tick`, `p4-de-pax`, `p4-de-s1`.

**9. German domains at 1280: the last heading lies under the pinned column.** S
Organization settings, Domains: "Kontakt automatisch anlegen" is cut and its sort button cannot be pressed with the mouse until the table is moved. Shorten the heading in German or give the column a minimum width. Proof `p3-de-domains`.

**10. The warning about category SLAs is hard to read in dark mode.** S
Dark brown on black. `OrgTicketSettingsEditor.tsx:417` and `TicketCategoriesPage.tsx:573`: `text-amber-700` → `text-warning-ink`. Proof `p3-dark-tick`.

**11. The send window of a quote links to a page the person may not open.** S
Without `organizations:write` the link to the organization's settings is still offered. `apps/web/src/components/billing/quotes/QuoteActions.tsx:1491`. Proof `l1-6-q`.

**12. German quantities with a dot.** S
"1.00" on the invoice (`InvoiceDetail.tsx:620`, `cell: (l) => l.quantity`) and "0.00 Std." in Time & Billing (`components/time/laborBreakdown`). Use the number formatter that the price uses. Proof `l1-de-inv`, `l2-10a`.

**13. History of an hour block: the sentence in the last column is seven lines high.** S
At 1024 and 360 "Overage invoice removed — hours not billed" stands one word to a line, and an invoice number breaks in three. `HourBlockPanel.tsx:198`: `className="min-w-[10rem] px-3 py-2"`; the box scrolls already. Proof `l9-8b`, `p7-dark-ch`.

**14. Contacts of an organization: the label touches its select.** S
"Filter by site" and "Filter by role" stand against the box without a gap. `ContactsCard.tsx`, about 675–700: `gap-2` on both labels. Proof `l8-4z`.

**15. Editing a line that someone else deleted says only "Line not found".** S
The line stays, Send stays locked, nothing says to load again. `quoteService.ts:1939`, `:2191`. Proof `l1-4-1280`.

**16. An existing ticket, but the window says "Create ticket from alert".** S
`CreateTicketFromAlertDialog.tsx:188`: title by the chosen tab. Proof `l2-7c`.

**17. Counts of one in the plural.** S
"Auto quantity · 1 devices" (`billing.json:1020`) and "2 payment(s) need reconciliation" (`billing.json:3200`): `_one` and `_other`. Proof `l9-6`, `l9-7`.

**18. Red 403 lines in the console for persons with few rights.** S to M
On every page, among others `/events/ws-ticket` and `/device-groups`. The page asks for what the person may not read. Nobody sees it unless the console is open.

**19. Quote editor at 360: the item's name has about 60 px.** S to M
"Firewall ap". Proof `l1-dark-qed`.

**20. German phone, Time & Billing:** the description is cut and the delete sign stands alone on a further line. S. Proof `l2-10b`.

## Packages

| Package | Findings | Files |
|---|---|---|
| A, print | 1, 21, 22 | `styles/print.css`, `documentHostComponents.tsx`, `DevicePerformanceGraphs.tsx` |
| B, invoices | 2, 7 | `invoiceColumns.tsx`, `BulkDeleteQuestion.tsx`, `InvoicesPage.tsx`, portal `InvoiceList.tsx` |
| C, organization settings | 5, 6, 10, 14 | `OrgTicketSettingsEditor.tsx`, `OrgBillingSettings.tsx`, `OrgPortalSettingsEditor.tsx`, `TicketCategoriesPage.tsx`, `ContactsCard.tsx` |
| D, language files | 8, 9, 17 | `locales/**` only |
| E, tickets | 4, 16, 20 | `TicketWorkbench.tsx`, `TicketComposerZone.tsx`, `TicketTimeBilling.tsx`, `CreateTicketFromAlertDialog.tsx` |
| F, quotes and amounts | 11, 12, 13, 15, 19 | `QuoteActions.tsx`, `InvoiceDetail.tsx`, `laborBreakdown`, `HourBlockPanel.tsx`, `quoteService.ts`, quote line |
| G, chat | 3 | `WorkspacePage.tsx` |
| H, console | 18 | stores and layout |

## Single steps

"Made up" means: the answer of the API was made with `page.route`.

**List 1.** 1 to 7 hold (5 not heard with a screen reader). Second round 1 and 2 hold.
**List 2.** 1 to 11 hold. 3 was not walked on a phone. 9 with a made-up failure. 10: the waiting state was set by SQL.
**List 3.** 1, 2, 4, 5, 7, 8, 9, 10 hold. 3 in part (findings 5, 6). 6: without an extension the tab is not listed; with one not shown.
**List 4.** 1 to 4 hold (2 and 4 with made-up states). 5 holds in English, in German the text is still cut. 6 holds for a chat with an organization (put in by SQL). 7, 8, 9 hold. 10 holds for Wisp switched off.
**List 5.** 1, 2, 3, 5 hold. 4 and 8 hold (made up). 6 not possible. 7: with a made-up connection the page asks before the typed text is lost; the other provider's card is locked while the first is connected, so the last half cannot be done. 9: Escape closes and the focus returns; not heard.
**List 6.** 1 does not hold (finding 1); logo, picture, cover, lines, total, terms and an invoice print otherwise whole (logo and picture on a second, shorter quote; the picture was a section, not on a line, and the cover had none). 2 does not hold (finding 21). 3 does not hold (finding 22); the reports page and the dashboard fit the sheet, both without charts. 4 holds (the clipboard was made to refuse). 5 holds.
**List 7.** 1, 3, 5 hold. 2 holds (the answer was delayed by 1.8 seconds, the scrolling was done by script). 4 holds for the view; I found no way to leave a request open while switching (only windows that cover the page), so that half was not seen. 6: names of 15 characters can be read at 1280 and 360, longer ones are cut in the field. 7 to 10 hold.
**List 8.** 1, 2, 4, 7 hold. 3 holds (made up). 5 holds in an emulated phone; the form to edit a category has to be moved sideways. 6 holds in an emulated tablet (made up): the order changes, the arrows are 44 x 44; not saved.
**List 9.** 1, 2, 4, 5, 7, 8, 9 hold (1 and 2 in an emulated tablet). 3 not possible. 6 holds (made up).

## Not reached

- List 3 step 6 with an installed extension; list 7 step 4 with an open request.
- Reading out with a screen reader; real phones and tablets; Firefox and Safari.
- In dark at 360 and in German at 1280 I looked at the main pages of each list, not at every window and question on them. The page for payments under Integrations was opened in neither.
- Lists 6 and 9 in German: only the preview of a quote, a contract and the contracts list.
- The repairs of findings 2 and 5 to 20 are read from the code and were not tried.

## How the stack came up

- The Docker service did not run and was started by hand.
- The images needed the certificate of the outgoing proxy, so they were built from copies of the dev Dockerfiles outside the repository. Then `pnpm wt-stack up --org-users` worked.
- The first seeding ran before the API was ready; the second run was complete.
- Signing in through the API answers 428 the first time; repeat it with the cookie it sets.
