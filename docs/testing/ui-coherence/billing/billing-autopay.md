# `/billing/autopay`: Autopay

- Component: `components/billing/AutopayListPage.tsx`. Type: List.
- Marked in code at `613231353701d6a004dae27bce65611850a3dca5`, 2026-12-22. In the app: not run.
- Not looked at: the autopay card on the organization record; a real charge; the mail the customer gets; what each role sees.

Paths are under `apps/web/src/` unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | n/a: this is the only list of autopay enrollments | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | n/a: the rule covers devices, assets, tickets and alerts | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | Fail | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Pass | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | n/a: the page has no tab, filter or sort | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | n/a: the page opens no overlay | code |
| 15 | Every state is designed | Fail | code |

## Shared faults

Described once in the [area's inventory](README.md#shared-faults).

- SF2, lists, their search box and their filters are written by hand (rules 6 and 13): `components/billing/AutopayListPage.tsx:72-83`; there is no search, no status filter, no sort and no paging.
- SF3, loading and error states are written by hand, and several have no Retry (rule 15): no Retry at `components/billing/AutopayListPage.tsx:32`, and the loading text is a bare line (`:27`).

## Findings

### F1. When the list cannot be read again after sending, the page says "Could not complete this action. Please try again.", although the requests were sent, and the result with the skipped customers is gone.
- Rule: 15. Mark: Fail.
- Evidence: `components/billing/AutopayListPage.tsx:24` sends and then reads the list, `:19` turns a failed read into the page error, and `:32` draws that error in place of the list and the result; the text is `autopay.error` in `locales/en/billing.json:2739`, verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: keep the result on screen and say that only the list could not be refreshed. Filed: . Fixed: .

### F2. "Send now" mails every customer that was never asked, on one click, without asking; the banner gives only a number.
- Rule: 9. Mark: Partial.
- Evidence: `components/billing/AutopayListPage.tsx:64-67` and `:22-24`; the customers are in the table below the banner, among all others (`:44`, `:76-83`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: ask, with the number and the names, as the bulk send of quotes does. Filed: . Fixed: .

### F3. On a phone, a customer that needs attention does not show the reason; the wide table does.
- Rule: 15. Mark: Fail.
- Evidence: the card draws the reason only when a notice is waiting (`components/billing/AutopayListPage.tsx:90`), while the reason itself is at `:53-54` and the table always draws it (`:82`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: draw the reason on the card whenever there is one. Filed: . Fixed: .

### F4. The search in the header does not list this page, even when the sidebar shows it; it can appear only among recently opened pages.
- Rule: 11. Mark: Partial.
- Evidence: the page is hidden unless autopay is known to be on (`lib/navGates.ts:104`), and the palette does not pass that on (`components/layout/CommandPalette.tsx:633-644`, `lib/paletteIndex.ts:119-123`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: pass the known value to the palette, and add words such as "automatic payment". Filed: . Fixed: .

### F5. The last charge is plain text: it names neither the amount nor the invoice, and does not open it.
- Rule: 2. Mark: Partial.
- Evidence: `components/billing/AutopayListPage.tsx:49-50` and `:81`; the API sends the amount and the date but no invoice (`apps/api/src/services/autopay/enrollmentViews.ts:22-26`), verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: send the invoice and link it. Filed: . Fixed: .

### F6. There is no "select all": to ask twenty customers again, the user ticks twenty boxes.
- Rule: 5. Mark: Partial.
- Evidence: `components/billing/AutopayListPage.tsx:74` and `:37-40`, verified in code.
- Cost: B. Size: S.
- Belongs to: F4.
- Fix: the selection of the shared list. Filed: . Fixed: .

### F7. The box of an active customer and the button "Send request" are off without saying why.
- Rule: 9. Mark: Partial.
- Evidence: `components/billing/AutopayListPage.tsx:39` and `:63`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: a title with the reason. Filed: . Fixed: .

### F8. The page says "client" where the rest of the app says "organization".
- Rule: 4. Mark: Partial.
- Evidence: `components/billing/AutopayListPage.tsx:74`; `locales/en/billing.json:2788` and `:2792`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: use "organization" for the column and the texts. Filed: . Fixed: .
