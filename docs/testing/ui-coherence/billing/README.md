# Billing

Marked in code at: `613231353701d6a004dae27bce65611850a3dca5`, 2026-12-22. Checklist issue: not opened yet.

How to mark: [index](../README.md). Page file: [template](../TEMPLATE.md).

| Page | Component | Type | Marks in code | In the app | Open findings |
|---|---|---|---|---|---|
| [`/agreements/signed`](agreements-signed.md)<br>`pages/agreements/signed/index.astro` | `SignedAgreementsPage` | List | done | not run | 10 |
| [`/agreements/templates/[id]`](agreements-templates-id.md)<br>`pages/agreements/templates/[id].astro` | `TemplatesPage`, `AgreementTemplateEditor` | Editor | done | not run | 9 |
| [`/agreements/templates`](agreements-templates.md)<br>`pages/agreements/templates/index.astro` | `TemplatesPage` | List | done | not run | 5 |
| [`/billing/autopay`](billing-autopay.md)<br>`pages/billing/autopay.astro` | `AutopayListPage` | List | done | not run | 8 |
| [`/billing/invoices`](billing-invoices.md)<br>`pages/billing/invoices.astro` | `InvoicesPage` | List | done | not run | 6 |
| [`/billing/invoices/[id]`](billing-invoices-id.md)<br>`pages/billing/invoices/[id].astro` | `InvoiceWorkspace` | Record | done | not run | 12 |
| [`/billing/quotes`](billing-quotes.md)<br>`pages/billing/quotes.astro` | `QuotesPage` | List | done | not run | 6 |
| [`/billing/quotes/[id]`](billing-quotes-id.md)<br>`pages/billing/quotes/[id].astro` | `QuoteWorkspace` | Record | done | not run | 11 |
| [`/contracts/[id]`](contracts-id.md)<br>`pages/contracts/[id].astro` | `ContractWorkspace` | Record | done | not run | 17 |
| [`/contracts`](contracts.md)<br>`pages/contracts/index.astro` | `ContractsTabs` | List | done | not run | 6 |

## Notes for the reviewer

- `/agreements/templates/[id]` opens the editor. With the literal id `new` it shows the templates list with its create dialog open: mark that dialog on `/agreements/templates`.
- `/contracts/[id]` with the literal id `new` is the create form. Mark it in the record's file.
- Fixes here touch billing, so none goes as a small fix unless it changes layout or copy only.

## Types

Read from each component at `6132313537`. They match the types the plan inferred.

## Shared faults

Faults that repeat on these pages. They are not counted under "Open findings".

### SF1. Page headers are written by hand.
- Rule: 13. Cost: C. Size: S. Belongs to: this area.
- Only the autopay list uses `PageHeader`. The agreement pages have no `h1` of their own either.
- Pages: [`/agreements/signed`](agreements-signed.md), [`/agreements/templates/[id]`](agreements-templates-id.md), [`/agreements/templates`](agreements-templates.md), [`/billing/invoices`](billing-invoices.md), [`/billing/quotes`](billing-quotes.md), [`/contracts/[id]`](contracts-id.md), [`/contracts`](contracts.md).
- Fix: use `PageHeader` with the main action on the right. Filed: .

### SF2. Lists, their search box and their filters are written by hand.
- Rule: 6 and 13. Cost: B. Size: M. Belongs to: F4.
- The shared list (`components/shared/list/ObjectList.tsx`) and the shared filter bar are not used. What can be filtered differs from list to list, and most columns cannot be filtered.
- Pages: [`/agreements/signed`](agreements-signed.md), [`/agreements/templates`](agreements-templates.md), [`/billing/autopay`](billing-autopay.md), [`/billing/invoices`](billing-invoices.md), [`/billing/quotes`](billing-quotes.md), [`/contracts`](contracts.md).
- Fix: move each list to the shared list with its filter bar, one page per pull request. Filed: .

### SF3. Loading and error states are written by hand, and several have no Retry.
- Rule: 15. Cost: B. Size: S. Belongs to: S1.
- Where there is no Retry, the user has to reload the whole page. On the agreement pages and on the quote and contract records a refused read also looks like a failure, while the billing lists and the invoice record show the shared no-access state. Where a state says something untrue, it is a finding of its own on the page.
- Pages: [`/agreements/signed`](agreements-signed.md), [`/agreements/templates/[id]`](agreements-templates-id.md), [`/agreements/templates`](agreements-templates.md), [`/billing/autopay`](billing-autopay.md), [`/billing/invoices/[id]`](billing-invoices-id.md), [`/billing/quotes/[id]`](billing-quotes-id.md), [`/contracts/[id]`](contracts-id.md), [`/contracts`](contracts.md).
- Fix: the shared state parts. Filed: .

### SF4. The organization of a row is plain text.
- Rule: 2. Cost: B. Size: S. Belongs to: this area.
- To open the customer, the user has to search for the name.
- Pages: [`/agreements/signed`](agreements-signed.md), [`/agreements/templates`](agreements-templates.md), [`/billing/invoices`](billing-invoices.md), [`/billing/quotes`](billing-quotes.md), [`/contracts`](contracts.md).
- Fix: `EntityLink` with kind `org`. Filed: .

### SF5. When the organization names cannot be read, the Organization column shows something that is not a name.
- Rule: 15. Cost: B. Size: S. Belongs to: S1.
- The invoice, quote and contract lists show the first eight characters of the id after a passing message. The signed agreements show "—" and the templates show "Organization", both without any message.
- Pages: [`/agreements/signed`](agreements-signed.md), [`/agreements/templates`](agreements-templates.md), [`/billing/invoices`](billing-invoices.md), [`/billing/quotes`](billing-quotes.md), [`/contracts`](contracts.md).
- Fix: say that the names could not be read, with Retry; or let the API send the name with the row. Filed: .

### SF6. Dates do not follow the date format and time zone the user chose.
- Rule: 4. Cost: C. Size: S. Belongs to: this area.
- Billing has its own `formatDate` (`components/billing/shared/format.ts:42-47`), which uses the browser's format.
- Pages: [`/agreements/signed`](agreements-signed.md), [`/billing/invoices`](billing-invoices.md), [`/billing/invoices/[id]`](billing-invoices-id.md), [`/billing/quotes`](billing-quotes.md), [`/billing/quotes/[id]`](billing-quotes-id.md), [`/contracts/[id]`](contracts-id.md), [`/contracts`](contracts.md).
- Fix: `formatDate` from `lib/dateTimeFormat.ts`, keeping plain calendar dates free of a time zone shift. Filed: .

### SF7. Some text is English in every language.
- Rule: 4. Cost: C. Size: S. Belongs to: this area.
- Words put together in the code instead of the locale files.
- Pages: [`/billing/invoices`](billing-invoices.md), [`/billing/quotes`](billing-quotes.md), [`/billing/quotes/[id]`](billing-quotes-id.md), [`/contracts`](contracts.md).
- Fix: move the text to the locale files. Filed: .

### SF8. Search text and sort order are lost on reload and on Back.
- Rule: 12. Cost: B. Size: S. Belongs to: F4.
- The status filter is in the URL; the search and the sort are not.
- Pages: [`/billing/invoices`](billing-invoices.md), [`/billing/quotes`](billing-quotes.md), [`/contracts`](contracts.md).
- Fix: keep them in the hash; the shared list does this. Filed: .

### SF9. The tab strip is written by hand.
- Rule: 13. Cost: C. Size: S. Belongs to: this area.
- It does not use `OverflowTabs`, so it does not collapse on a narrow screen.
- Pages: [`/agreements/signed`](agreements-signed.md), [`/agreements/templates`](agreements-templates.md), [`/billing/invoices/[id]`](billing-invoices-id.md), [`/billing/quotes/[id]`](billing-quotes-id.md).
- Fix: use `OverflowTabs`. Filed: .

## Findings by order of work

Cost A and size S first, then A and M, then B and S, then the rest. The finding number is the one in the page file. A page that says something untrue counts as cost A here: the technician acts on it.

| Order | Page | Rule | Finding | Cost | Size | Filed |
|---|---|---|---|---|---|---|
| 1 | [`/agreements/templates/[id]`](agreements-templates-id.md) F1 | 14 | Leaving the page throws away unsaved agreement text without asking. | A | S | |
| 2 | [`/agreements/templates/[id]`](agreements-templates-id.md) F2 | 15 | The preview shows invented values, such as "Acme Corporation" and "$11,700.00", and does not say that they are examples. | A | S | |
| 3 | [`/agreements/templates`](agreements-templates.md) F1 | 9 | Archive takes a template out of use on one click, without asking or saying what uses it, and the app has no way to bring it back. | A | S | |
| 4 | [`/agreements/templates`](agreements-templates.md) F2 | 15 | When the organizations cannot be read, the create dialog offers an empty choice without an error, so a template for one organization cannot be made. | A | S | |
| 5 | [`/billing/autopay`](billing-autopay.md) F1 | 15 | When the list cannot be read again after sending, the page says "Could not complete this action. Please try again.", although the requests were sent, and the result with the skipped customers is gone. | A | S | |
| 6 | [`/billing/autopay`](billing-autopay.md) F2 | 9 | "Send now" mails every customer that was never asked, on one click, without asking and without showing who they are. | A | S | |
| 7 | [`/billing/invoices`](billing-invoices.md) F1 | 6 | The filter "Issued from / Issued to" does nothing: the list stays the same, and the page shows it as filtered. | A | S | |
| 8 | [`/billing/invoices`](billing-invoices.md) F4 | 15 | When the organizations cannot be read, the export dialog offers only "All organizations" and shows no error. | A | S | |
| 9 | [`/billing/invoices/[id]`](billing-invoices-id.md) F1 | 15 | When the invoice cannot be read again after an action, nothing is said: after a payment or a void the page keeps the old balance and status under a success message. | A | S | |
| 10 | [`/billing/invoices/[id]`](billing-invoices-id.md) F2 | 15 | The payments card says "No payments recorded." while it is still reading, and also when the request fails on the way. | A | S | |
| 11 | [`/billing/invoices/[id]`](billing-invoices-id.md) F3 | 15 | In "Issue & send", the box for the device appendix can be off while the invoice goes out with the appendix. | A | S | |
| 12 | [`/billing/invoices/[id]`](billing-invoices-id.md) F5 | 10 | Once an invoice is issued, the page names the customer only inside the preview: the header and the Detail tab do not, and nothing links to the organization. | A | S | |
| 13 | [`/billing/quotes/[id]`](billing-quotes-id.md) F1 | 15 | When the agreement templates cannot be read, the editor says "No agreement templates yet. Create one", and does not read them again until the page is reloaded. | A | S | |
| 14 | [`/billing/quotes/[id]`](billing-quotes-id.md) F3 | 15 | When the device groups or the sites cannot be read, the form for a new line shows empty choices without an error; for the sites only "all sites" is left, so the line can be priced for too many devices. | A | S | |
| 15 | [`/billing/quotes/[id]`](billing-quotes-id.md) F4 | 15 | When the price of a Pax8 product cannot be read, the product looks as if it has no price: "Import & add" stays off without a reason, and searching again does not read the price again. | A | S | |
| 16 | [`/contracts/[id]`](contracts-id.md) F1 | 15 | A user who may see only some sites cannot open an active contract that also covers other sites: the page breaks. | A | S | |
| 17 | [`/contracts/[id]`](contracts-id.md) F2 | 15 | When the API leaves out lines the user may not see, the page shows the rest as the whole contract. | A | S | |
| 18 | [`/contracts/[id]`](contracts-id.md) F3 | 10 | Outside the editor, the contract does not say which organization it belongs to. | A | S | |
| 19 | [`/contracts/[id]`](contracts-id.md) F4 | 13 | A draft contract cannot be deleted from its own page; the user has to go back, tick it in the list and use the bulk bar. | A | S | |
| 20 | [`/contracts/[id]`](contracts-id.md) F5 | 2 | On a draft, or while editing, the "under agreement" mark in the header goes nowhere, and the signed agreements cannot be seen. | A | S | |
| 21 | [`/contracts/[id]`](contracts-id.md) F6 | 15 | When the catalog cannot be read, the field that links a line to a catalog item is not there, and nothing says why. | A | S | |
| 22 | [`/contracts/[id]`](contracts-id.md) F7 | 15 | The Pax8 dialog lists the first 100 subscriptions of the organization and does not say so. | A | S | |
| 23 | [`/contracts`](contracts.md) F3 | 15 | When the currency report cannot be read, it shows the error and below it "No currency mismatches. Every contract is stamped in its organization's billing currency." | A | S | |
| 24 | [`/agreements/signed`](agreements-signed.md) F1 | 15 | The choice of a contract to link shows the newest 50 contracts of the organization and does not say so; an older contract cannot be linked. | A | M | |
| 25 | [`/agreements/templates/[id]`](agreements-templates-id.md) F3 | 13 | Older versions and uploaded PDF versions cannot be opened, so nobody can read here what a customer signed under version 1. | A | M | |
| 26 | [`/agreements/templates/[id]`](agreements-templates-id.md) F4 | 13 | The name and the description of a template cannot be changed after it was created. | A | M | |
| 27 | [`/billing/invoices`](billing-invoices.md) F2 | 13 | The list shows the newest 50 invoices and does not say so; there is no next page, and a search for an older invoice says "No invoices match these filters." | A | M | |
| 28 | [`/billing/invoices`](billing-invoices.md) F3 | 13 | "Outstanding", "Drafts" and "Overdue" count only the 50 invoices on screen, and change with the status filter: with "Draft" chosen, outstanding is zero. | A | M | |
| 29 | [`/billing/invoices/[id]`](billing-invoices-id.md) F4 | 15 | The catalog search of the editor covers the first 200 items only; for a later item it says "No matching catalog items." | A | M | |
| 30 | [`/billing/quotes`](billing-quotes.md) F1 | 13 | The list shows the newest 50 quotes and does not say so; there is no next page, and a search for an older quote says "No quotes match these filters." | A | M | |
| 31 | [`/billing/quotes`](billing-quotes.md) F2 | 13 | "Out for signature" and "Drafts" count only the 50 quotes on screen, and disappear or change with the status filter. | A | M | |
| 32 | [`/billing/quotes`](billing-quotes.md) F3 | 15 | "Start from" in the create dialog offers only the quotes the list shows at that moment: with a status filter on, the quote to copy is not there. | A | M | |
| 33 | [`/billing/quotes/[id]`](billing-quotes-id.md) F2 | 15 | Above 200 catalog items the editor says "Showing the first 200 catalog items — search to find the rest.", but the search covers those 200 only. | A | M | |
| 34 | [`/contracts/[id]`](contracts-id.md) F8 | 15 | The catalog search of the editor covers the first 200 items only; for a later item it says "No matching catalog items." | A | M | |
| 35 | [`/contracts`](contracts.md) F1 | 13 | The list shows the newest 50 contracts and does not say so; there is no next page, and a search for an older contract says "No contracts match these filters." | A | M | |
| 36 | [`/contracts`](contracts.md) F2 | 13 | "Est. monthly recurring" and the number of active contracts count only the 50 contracts on screen, and change with the status filter: with "Draft" chosen, recurring income is zero. | A | M | |
| 37 | [`/agreements/signed`](agreements-signed.md) F2 | 9 | After recording a signed agreement on the Pending or Closed view, the page looks the same: the new agreement is on another view and the page does not go there. | B | S | |
| 38 | [`/agreements/signed`](agreements-signed.md) F4 | 14 | The dialog that links an agreement to a contract is written by hand; Escape does not close it and the focus stays on the page behind it. | B | S | |
| 39 | [`/agreements/signed`](agreements-signed.md) F5 | 9 | Delete draft deletes an agreement request on one click, without asking. | B | S | |
| 40 | [`/agreements/signed`](agreements-signed.md) F6 | 9 | Remind mails every recipient on one click, without showing who gets the mail. | B | S | |
| 41 | [`/agreements/signed`](agreements-signed.md) F8 | 11 | Searching for "signed agreements" finds the page for agreement templates; this page has no entry of its own. | B | S | |
| 42 | [`/agreements/signed`](agreements-signed.md) F9 | 9 | In the dialogs for sending and for recording an agreement, the main button is off without saying what is missing. | B | S | |
| 43 | [`/agreements/templates/[id]`](agreements-templates-id.md) F5 | 9 | Publish puts a version into use for new quotes on one click, without asking. | B | S | |
| 44 | [`/agreements/templates/[id]`](agreements-templates-id.md) F6 | 9 | "New version" creates nothing: it empties the editor, so a user who wants to change the current text loses it from view. | B | S | |
| 45 | [`/agreements/templates/[id]`](agreements-templates-id.md) F7 | 15 | After saving, publishing or uploading, the whole page turns into a spinner and the place in the text is lost. | B | S | |
| 46 | [`/agreements/templates/[id]`](agreements-templates-id.md) F8 | 10 | The page does not say whether the template belongs to one organization or to all of them. | B | S | |
| 47 | [`/agreements/templates`](agreements-templates.md) F4 | 14 | The create dialog is written by hand; Escape does not close it and the focus stays on the page behind it. | B | S | |
| 48 | [`/agreements/templates`](agreements-templates.md) F5 | 12 | "Include archived" is not in the URL and is off again after a reload or after opening a template and going back. | B | S | |
| 49 | [`/billing/autopay`](billing-autopay.md) F3 | 15 | On a phone, a customer that needs attention does not show the reason; the wide table does. | B | S | |
| 50 | [`/billing/autopay`](billing-autopay.md) F4 | 11 | The search in the header never finds this page, also when the sidebar shows it. | B | S | |
| 51 | [`/billing/autopay`](billing-autopay.md) F6 | 5 | There is no "select all": to ask twenty customers again, the user ticks twenty boxes. | B | S | |
| 52 | [`/billing/autopay`](billing-autopay.md) F7 | 9 | The box of an active customer and the button "Send request" are off without saying why. | B | S | |
| 53 | [`/billing/invoices`](billing-invoices.md) F5 | 9 | Bulk Issue gives numbers to all selected invoices on one click; Void and Delete ask first. | B | S | |
| 54 | [`/billing/invoices/[id]`](billing-invoices-id.md) F7 | 2 | The ticket number on a line is plain text on the Detail tab; in the editor the same number is a link. | B | S | |
| 55 | [`/billing/invoices/[id]`](billing-invoices-id.md) F8 | 2 | For a customer without a billing contact, the link "Add one in Organization settings" opens the list of all organizations. | B | S | |
| 56 | [`/billing/invoices/[id]`](billing-invoices-id.md) F9 | 2 | The devices an invoice line billed are plain text, so a disputed device has to be searched for by name. | B | S | |
| 57 | [`/billing/invoices/[id]`](billing-invoices-id.md) F10 | 15 | When the billed devices cannot be read there is no Retry, and closing and opening the line does not read again; when a later page fails, the devices already shown disappear. | B | S | |
| 58 | [`/billing/invoices/[id]`](billing-invoices-id.md) F11 | 9 | "Issue" gives the invoice its number on one click; next to it, "Issue & send" opens a dialog first. | B | S | |
| 59 | [`/billing/quotes`](billing-quotes.md) F4 | 9 | A title typed in the create dialog is still there after Cancel, and goes into the next quote if nobody notices. | B | S | |
| 60 | [`/billing/quotes`](billing-quotes.md) F5 | 9 | Duplicate can be seen only with the mouse over the row, so on a touch screen the action cannot be found. | B | S | |
| 61 | [`/billing/quotes/[id]`](billing-quotes-id.md) F5 | 15 | A Pax8 search without a match shows nothing at all, so the user cannot tell whether it ran. | B | S | |
| 62 | [`/billing/quotes/[id]`](billing-quotes-id.md) F6 | 15 | The nightly distributor search stops at 25 products and does not say so. | B | S | |
| 63 | [`/billing/quotes/[id]`](billing-quotes-id.md) F7 | 9 | "Mark ordered" leaves out selected lines that are already on order, without saying so. | B | S | |
| 64 | [`/billing/quotes/[id]`](billing-quotes-id.md) F8 | 9 | "Cancel line" cancels a recorded order on one click, next to "Mark received", and the page has no way to undo it. | B | S | |
| 65 | [`/billing/quotes/[id]`](billing-quotes-id.md) F9 | 15 | When the quote cannot be read again after a change on the Detail tab, the page keeps the old state and says nothing. | B | S | |
| 66 | [`/contracts/[id]`](contracts-id.md) F9 | 9 | "Generate invoice now" makes an invoice on one click, without asking. | B | S | |
| 67 | [`/contracts/[id]`](contracts-id.md) F12 | 2 | The site and the device group of a line are plain text. | B | S | |
| 68 | [`/contracts/[id]`](contracts-id.md) F14 | 9 | "Create contract" is off without saying what is missing. | B | S | |
| 69 | [`/contracts/[id]`](contracts-id.md) F16 | 10 | A new contract does not start with the organization chosen at the top of the page; a new quote and a new invoice do. | B | S | |
| 70 | [`/contracts`](contracts.md) F4 | 11 | The only way to the currency report is a banner; when its check fails there is no banner, and the search does not know the report. | B | S | |
| 71 | [`/contracts`](contracts.md) F5 | 4 | In the bulk bar, "Cancel" cancels the selected contracts; it reads like a way to leave the selection. | B | S | |
| 72 | [`/contracts`](contracts.md) F6 | 5 | The report gives the number of draft invoices that block a contract, but not which ones they are. | B | S | |
| 73 | [`/agreements/signed`](agreements-signed.md) F3 | 2 | A signed agreement does not name its contract: the cell says "View contract" for every row. The template name is plain text. | B | M | |
| 74 | [`/billing/autopay`](billing-autopay.md) F5 | 2 | The last charge is plain text: it names neither the amount nor the invoice, and does not open it. | B | M | |
| 75 | [`/billing/invoices`](billing-invoices.md) F6 | 5 | The "Outstanding" card is not a link, although the two cards next to it filter the list. | B | M | |
| 76 | [`/billing/invoices/[id]`](billing-invoices-id.md) F6 | 13 | The invoice does not say which contract or quote it came from, although both of those link to the invoice. | B | M | |
| 77 | [`/billing/quotes`](billing-quotes.md) F6 | 5 | The "Out for signature" card is not a link, although the "Drafts" card next to it filters the list. | B | M | |
| 78 | [`/contracts/[id]`](contracts-id.md) F10 | 2 | When a change of currency is refused, the rows that block it are listed by their internal id. | B | M | |
| 79 | [`/contracts/[id]`](contracts-id.md) F11 | 2 | In the billing history every invoice is called "View invoice", so an invoice number cannot be found on the page. | B | M | |
| 80 | [`/agreements/signed`](agreements-signed.md) F7 | 12 | The filter "unlinked only" stays on when the user goes to Pending and back, but a reload in between drops it. | C | S | |
| 81 | [`/agreements/signed`](agreements-signed.md) F10 | 4 | A screen reader announces the tabs of this page as "Agreement templates". | C | S | |
| 82 | [`/agreements/templates/[id]`](agreements-templates-id.md) F9 | 12 | The preview is not in the URL: after a reload the page is back in the editor. | C | S | |
| 83 | [`/agreements/templates`](agreements-templates.md) F3 | 15 | The empty list tells the user to add a first template but has no button for it. | C | S | |
| 84 | [`/billing/autopay`](billing-autopay.md) F8 | 4 | The page says "client" where the rest of the app says "organization". | C | S | |
| 85 | [`/billing/invoices/[id]`](billing-invoices-id.md) F12 | 9 | The box that keeps an invoice out of autopay can be off without saying why. | C | S | |
| 86 | [`/billing/quotes/[id]`](billing-quotes-id.md) F10 | 9 | In the order dialog, "Record order" is off without saying which field is wrong. | C | S | |
| 87 | [`/billing/quotes/[id]`](billing-quotes-id.md) F11 | 2 | The agreement in a quote is named as plain text; it does not open the template. | C | S | |
| 88 | [`/contracts/[id]`](contracts-id.md) F13 | 4 | When the outcome of a period cannot be read, the page says "Could not load the device list." | C | S | |
| 89 | [`/contracts/[id]`](contracts-id.md) F17 | 12 | The editing state of an active contract is not in the URL: a reload goes back to the read-only view. | C | S | |
| 90 | [`/contracts/[id]`](contracts-id.md) F15 | 8 | The dialog that changes the currency is a second one: invoices and quotes share another. | C | M | |

## Scenarios

No scenario of `docs/agents/ui-coherence.md` §4 touches this area.
