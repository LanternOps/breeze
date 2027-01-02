## State

Finished. All nine lists are walked on `origin/fix/shared-parts-joined-48` (`41faf776ee`). No product code is changed; the only file on this branch is this one.

# Second walk: tickets, working time and billing

| List | Steps | Hold | Do not hold | Not possible here |
|---|---|---|---|---|
| `desk-day` | 11 | 11 | 0 | 0 |
| `invoice-names-the-missing-rate` | 8 | 7 | 1 (step 7) | 0 |
| `invoice-takes-the-right-work` | 10 | 10 | 0 | 0 |
| `invoice-after-the-draft` | 10 | 10 | 0 | 0 |
| `keys-billing` | 9 | 8 | 1 (step 3, in part) | 0 |
| `mails-ask-for-a-reply-that-arrives` | 6 | 6 | 0 | 0 |
| `service-says-the-right-thing` | 11 | 9 | 0 | 2 (steps 10, 11) |
| `timer-and-handovers` | 10 | 10 | 0 | 0 |
| `loose-ends-records-and-pager` | 7 | 7 | 0 | 0 |
| **Together** | **82** | **78** | **2** | **2** |

- **Screen reader:** none was possible here. Where a step asks for one, the names, descriptions and live regions in the page were read, not heard. Such a step counts as "holds" for everything else in it.
- **Answers made up with `page.route`:** `invoice-names-the-missing-rate` 8, `keys-billing` 6, `mails-ask-for-a-reply-that-arrives` 1 to 3 (one setting), `service-says-the-right-thing` 7 (the push) and 9 (the check by Pax8).
- **Repairs:** "tried" means that the lines were put into the running page, looked at in the browser, and taken back. No type check and no test suite was run on them.

## Findings, the worst for a person's day first

### 1. Ticket, time rows: the date lies under the calculation, and the name is cut to one letter (S, tried)

- **Where:** a ticket, Time & billing, an entry with a rate that waits for approval and has "Write off". German at 1280; English at 375 px is narrow but not overlapped.
- **What happens:** the row reads "B…", and "31.12.2026" and "1,00 Std. × 100,00 $ = 100,00 $" are printed over each other. At 375 px in English the name is "Breez…" and the chip has three lines.
- **Expected:** name, date and sum are readable.
- **Proof:** `mg-time`, `f0-time`, `f0-time375`; after the repair `f1-time`, `f1-time375`.
- **File:** `apps/web/src/components/tickets/TicketTimeBilling.tsx:559-560`. The right part has `shrink-0` and does not wrap, so the left part gives up all its width.

```tsx
<li key={entry.id} className="flex flex-wrap items-start justify-end gap-1 text-xs">
  <span className="min-w-36 flex-1 text-muted-foreground">
```

### 2. Invoice: changing the due date puts "Cancel" outside the card and loses the focus (S, tried)

- **Where:** an issued invoice, press "Due …". English at 1280, German at 375 px.
- **What happens:** the field, "Save" and "Cancel" do not fit. "Cancel" ends at 1266 px, its card at 1256 px. The focus falls to the top of the page.
- **Proof:** `l4-10a-en`, `l4-10a-de`. After the repair "Cancel" ends at 1206 px and the focus is in the date field.
- **File:** `apps/web/src/components/billing/InvoiceDetail.tsx:657` and `:666-668`.

```tsx
<div className="mb-3 flex flex-wrap items-center justify-between gap-2">
…
<span className="flex flex-wrap items-center gap-1">
  <input type="date" autoFocus …
```

Not tried: after "Save" and "Cancel" the focus should go back to "Due …".

### 3. A void invoice still asks for its deposit (S, tried)

- **Where:** the detail of a void invoice that came from a quote with a deposit.
- **What happens:** under "Void" stands "Deposit of $550.00 due — $0.00 of $1,100.00 paid."
- **Proof:** `l4-6c`, `g2`.
- **File:** `InvoiceDetail.tsx:301`.

```ts
const hasDeposit = invoice.depositDue != null && invoice.status !== 'void';
```

### 4. Partner Billing gets a red message for every customer in "New invoice" (S, tried)

- **Where:** Invoices, New invoice, choose an organization, as the built-in role Partner Billing.
- **What happens:** "Failed to load sites." each time. The role has no `sites:read` (`apps/api/src/db/seed.ts`, about line 410). The invoice can be made all the same.
- **Proof:** `l3-10-tr-TR`, and again in a fresh browser.
- **File:** `apps/web/src/components/billing/InvoicesPage.tsx:265`; `can` also goes into the dependencies of the callback.

```ts
if (!orgId || !can('sites', 'read')) return;
```

- **For the owner:** or give the role `sites:read`. Recommendation: the line above, because custom roles have the same gap.

### 5. Three buttons lose the focus to the top of the page (S, two of three tried)

- **Where and what:**
  - a. Ticket, "Create invoice" with the keyboard, then Escape in the window. This is step 7 of `invoice-names-the-missing-rate`.
  - b. Ticket, "Start timer" with the keyboard: it becomes "Stop timer", but the focus is gone. The comment in the code says that it stays.
  - c. New invoice, the submit button: after the question the focus is on the window, not on the button. Not tried.
- **Cause:** the button is `disabled` while the request runs, and a browser takes the focus from a disabled button. All three functions have a guard of their own already.
- **Files:** `TicketInvoiceAction.tsx:146` (the same at 176), `TicketTimeBilling.tsx:495`, `InvoicesPage.tsx:911`.

```tsx
// TicketInvoiceAction.tsx:146
disabled={unavailable}
aria-disabled={creatingInvoice || undefined}
// TicketTimeBilling.tsx:495
disabled={readOnly}
aria-disabled={startingTimer || undefined}
// and in both: aria-disabled:opacity-50
```

### 6. The customer said no, and the row still says "Awaiting customer approval" (S to M, not tried)

- **Where:** a ticket with held time, after the request was declined.
- **What happens:** "Write off" appears, as it should, but beside it stands "Awaiting customer approval". "Create invoice" says "1 time entry is waiting for the customer's approval". A person waits for an answer that has come.
- **Files:** `apps/web/src/components/time/HeldEntryControls.tsx:15-25` (the chip has no state; `useCanWriteOff`, line 62, reads the state of the request already) and the sentence in the left-out list.
- **Repair:** give the chip the state that `useCanWriteOff` reads, with a word such as "Not approved". Needs one new text in eight languages. The sentence in the invoice window needs the state from the server.

### 7. Deliverables: an occurrence is glued to the edge, and its own date is called "Next due" (S, margin tried)

- **Where:** an organization, Service, press a deliverable.
- **What happens:** the text begins 4 px from the edge, the title 20 px. A delivered occurrence of 30 December says "Next due: 12/30/2026".
- **Proof:** `l7-6b`, `md-drawer`; after the repair `f1-drawer`.
- **File:** `apps/web/src/components/deliverables/OccurrenceDrawer.tsx:379` and `:386`.

```tsx
<li key={occ.id} className="space-y-2 px-5 py-3" …
```

For the word: a new key `drawer.due` ("Due") in place of `table.nextDue`, in eight languages.

### 8. QuickBooks card: a white chip in dark mode (S, tried)

- **Where:** an invoice in dark mode, "QuickBooks sync". The known list of status colours names other pages, not this one.
- **Proof:** `md-push`; before and after `f0-push`, `f1-push`.
- **File:** `apps/web/src/components/billing/AccountingSyncCard.tsx:243-251`.

```ts
import { CHIP_TONE } from '../shared/chipTones';
const pillTone = watching ? CHIP_TONE.info
  : syncStatus === 'synced' ? CHIP_TONE.success
  : syncStatus === 'error' ? CHIP_TONE.danger
  : syncStatus === 'synced_with_tax_variance' ? CHIP_TONE.warning
  : CHIP_TONE.neutral;
```

### 9. Pax8 draft: a changed or cancelled subscription has its number, not its name (S to M, not tried)

- **Where:** organization settings, Pax8, a draft order. The table says "SUB1"; the question before the order says "Mail plan with a large mailbox".
- **Why it matters:** the numbers of real subscriptions are long ids, so a person cannot check the draft before pressing "Review and submit".
- **Proof:** `l7-9c`.
- **File:** `apps/web/src/components/organizations/Pax8OrderBuilder.tsx:53-57` (`lineLabel`). The names are read only for the question (line 64).
- **Repair:** read the targets when the draft opens, and pass `targets.get(line.targetSubscriptionId)?.productName` to `lineLabel` before the number.

### 10. The head of an invoice and of a quote covers the lower edge of the notice above it (S, tried)

- **Where:** from 768 px up, while the notice about MFA is shown. The pinned head reaches up 24 px, the notice keeps 16 px.
- **Proof:** `l4-6c`, `l5-3c-cost`. After the repair the lower edge of the notice is free.
- **File:** `apps/web/src/components/auth/MfaPolicyOffBanner.tsx:178`: `' mb-4'` becomes `' mb-4 md:mb-6'`.

### 11. Quote: a refused value moves the page (S, not tried)

- **Where:** a draft quote, quantity `0`, leave the field. This is step 3 of `keys-billing`.
- **What happens:** the line "… has an unsaved change — Send unlocks once it saves" comes into the head, and everything under it jumps by 24 px. In the form written by hand the message about the quantity wraps to five lines in a column of about 45 px.
- **Proof:** `l5-3-qty`, `l5-3-manual`.
- **Repair:** keep the height of that line in the head of the quote when it is empty, and let the message of the form span the row.

### 12. German: the number of the replacing invoice is cut (S, not tried)

- **Where:** a void invoice that was reissued: "Ersetzt durch Rechnung INV-2027-00…".
- **Proof:** `g2`.
- **File:** `InvoiceDetail.tsx:711-721`. `EntityLink` cuts one line.
- **Repair:** let the name wrap in this place, or show only the number as the link.

### 13. German: wrong words (S, not tried)

| File in `locales/de-DE` | Now | Should be |
|---|---|---|
| `devices.json:1382` ("actor" in device activities) | Schauspieler (a stage actor) | Akteur |
| `devices.json:2064`, `:2076` (kind of an IP address) | Alle Aufgaben, Aufgabe (a task) | Alle Zuweisungen, Zuweisung |
| `policies.json:2373`, `billing.json:2699`, `security.json:1209` (end of a period) | Zu | Bis |

All three "Zu" stand beside "Von" as the end of a period. The ones in `policies.json` (deployment list) and `billing.json` (New invoice) were seen in the browser; the one in `security.json` was only read in the file.

### Small things beside the way

- **Stop window, timer stopped elsewhere:** it says "this text was not saved. Copy it", also when the field is empty. The clock in the header runs on until "Close". (`l8-2b`)
- **Ticket, "Start timer" refused for approval:** the same sentence stands in the panel and in a red message, and on a phone the red message covers the panel's own one with "Open Approvals". (`l7-2c`)
- **Deployment list at 375 px:** the icon in "Waiting for the maintenance window" shrinks to a dot; `shrink-0` on `StatusIcon`, `DeploymentList.tsx:611`. (`l8-8b`)
- **A ticket's invoice list** writes "1/2/2027", the time rows beside it "Dec 30, 2026" (`TicketInvoiceLinks.tsx`, `formatDate`).
- **A person who sees no time at all** is told "3 more time entries are not listed here", although none is listed. (`l3-7`)
- **A person without `devices:read`** sees the host name of a device where others see its display name.
- **Dashboard of a role without `alerts:read`:** tiles with "—" and a large empty area beside the fleet status. (`g5`)
- **Archive and restore of a rate:** one question has straight quotation marks, the other curly ones.

## Packages

No two packages touch the same file.

| Package | Findings | Files |
|---|---|---|
| A. Time and invoice on the ticket | 1, 5a, 5b, 6 | `TicketTimeBilling.tsx`, `TicketInvoiceAction.tsx`, `HeldEntryControls.tsx`, `tickets.json` in eight languages |
| B. Invoice pages | 2, 3, 4, 5c, 8, 12, and "Zu" in `billing.json` | `InvoiceDetail.tsx`, `InvoicesPage.tsx`, `AccountingSyncCard.tsx`, `de-DE/billing.json` |
| C. Deliverables | 7 | `OccurrenceDrawer.tsx`, `deliverables.json` in eight languages |
| D. Pax8 draft | 9 | `Pax8OrderBuilder.tsx` |
| E. Notice and quote head | 10, 11 | `MfaPolicyOffBanner.tsx`, the head and the form of the quote editor |
| F. German words | 13 without `billing.json` | `de-DE/devices.json`, `de-DE/policies.json`, `de-DE/security.json` |

Order: A and B first. C to F can go at any time.

## The single steps

**`desk-day`**
1. Holds. The dashboard opens after the loading mark with the ticket tile; no red tile flashed in the four pictures taken while it loaded.
2. Holds: Partner Billing and Partner Admin as before.
3. Holds at 375 px, English and German.
4. Holds: focus on the assignee's name. Not heard.
5. Holds: the question has the person's own name.
6. Holds: the sentence is under the field, no amber line.
7. Holds: text instead of links, only "Unlink".
8. Holds: the part is saved without the catalog.
9. Holds: no tab, and "no access" behind the address.
10. Holds: text, and a link with the right to read organizations.
11. Holds for the technician.

**`invoice-names-the-missing-rate`**
1. Holds.
2. Holds: a new tab in the right week, the window stays.
3. Holds.
4. Holds.
5. Holds.
6. Holds at 320 px and on its side, in German.
7. **Does not hold:** Escape closes the window, but the focus goes to the top of the page (finding 5). The rest of the step holds.
8. Holds with a made-up answer: the suggestion to connect is absent when the read fails.

**`invoice-takes-the-right-work`**
1. Holds: date and total, "Open the draft" leads to it, "Make another one" makes a second, both are in the list.
2. Holds: "1 of these 2 items".
3. Holds: Escape closes only the question.
4. Holds.
5. Holds: three groups, each link opens the right week.
6. Holds at 375 px: the list scrolls, the buttons can be reached.
7. Holds: others' entries are only counted.
8. Holds: the sentence names the contract; none for a plain draft.
9. Holds as far as the live regions are in the page. Not heard.
10. Holds: Turkish was seen in the browser; the texts of all seven languages were read in the files. Italian was not seen in the browser.

**`invoice-after-the-draft`**
1. Holds: both rows, both prices, and the next question after one tick is taken out.
2. Holds: the tick is fixed and has its reason as a description.
3. Holds: it says that something changed again, and asks again.
4. Holds: line and ticket link; no link without the right to tickets.
5. Holds at 375 px: a list stands there in place of the table.
6. Holds: 10 %, $1,100.00, $550.00, the terms, links both ways. See finding 3 for the old invoice.
7. Holds: no Pay button for a draft, the deposit after it was issued. No payment was made.
8. Holds: three different sentences.
9. Holds.
10. Holds: the sentence is under the field and in the message. See finding 2 for the buttons.

**`keys-billing`**
1. Holds, with keys only.
2. Holds: focus in the name of the next line. A real keyboard of a phone was not possible.
3. **In part:** the messages are right and belong to their fields; the page moves (finding 11).
4. Holds as far as description and region are in the page. Not heard.
5. Holds: the gap is the same.
6. Holds with made-up answers of the suppliers.
7. Holds.
8. Holds.
9. Holds.

**`mails-ask-for-a-reply-that-arrives`**
1. Holds: "Robin Requester gets your text by email."
2. Holds: "… gets a notice by email. It does not contain your text."
3. Holds: "Nothing is sent: no mail provider is set up.", and the notice sentence with both kinds of mailbox.
4. Holds for all three templates: placeholder, button, sentence in the preview; after Save without a change the list still says "Using default".
5. Holds at 375 px in German.
6. Holds: "That user can't be the default assignee. Pick an active member of your team who has ticket access." The Inbound email card has no such field any more, so there is no second message on the page; the one text for it is in `inboundEmailConfig.ts`.

No mail was sent or received.

**`service-says-the-right-thing`**
1. Holds: no "Write off" while the request waits, and the button after the customer declined. See finding 6.
2. Holds at 1280 and 375 px: "Open Approvals" opens the section and puts the focus on it.
3. Holds: "Billing set by hand" at 375 px.
4. Holds: the name is empty and the button off until it is filled in. The acceptance itself was not sent.
5. Holds: side by side, and one below the other at 375 px. Nested category and "invited" person are in the data; a role without "read users" is told that the list could not be loaded. The invited person is not offered as an owner.
6. Holds: 100 runs, then all 130 after "Load older runs"; the chosen run is the evidence.
7. Holds with a made-up push: the card shows the synced state; after Issue the button was there within 0.3 s.
8. Holds: "SetupIntents (write), Mandates (read)". The state was set in the database.
9. Holds with a made-up check: the question fits 375 px, focus on Cancel and back; with a line added meanwhile nothing was ordered (no request to place it was sent).
10. Not possible here: needs a Pax8 test account.
11. Not possible here: needs a Pax8 test account.

**`timer-and-handovers`**
1. Holds: button and clock change in the same moment, Escape brings the focus back. See finding 5b for the focus after Start.
2. Holds: a warning, no second row, Stop; then "This timer has already been stopped".
3. Holds at 375 px: nothing lies over the window.
4. Holds: nothing overflows at 375 px and each row has its date. See finding 1 for German.
5. Holds: own entry marked in its week; the colleague's date is a link for an administrator. For the technician, text.
6. Holds: both messages say that the time waits for the customer's approval.
7. Holds: the note is gone.
8. Holds: only the deployment with a fixed time has "Scheduled for …"; also at 375 px and in German.
9. Holds: "Devices that are off then install when they come back, up to 7 days later."
10. Holds: "Open ticket" was reached with nine presses of Tab (F8 is offered too) and leads to the ticket; the warning has the link.

**`loose-ends-records-and-pager`**
1. Holds: focus stays on "Next", "11–11 of 11" is in the status region. Not heard.
2. Holds: pointer "not-allowed", a press does nothing.
3. Holds: the icon turns, the focus stays, a second Enter starts nothing.
4. Holds: "Care agreement — v1", one template counted, the preview has the text of version 1.
5. Holds at 375 px in German: the line wraps.
6. Holds in light and dark, with the error box open.
7. Holds in light and dark: only the IPv4 link-local chip is amber.

**Dark at 360 x 740 and German at 1280:** the pages of all nine lists were opened in both. No page was wider than the window. What was seen is in findings 1, 6, 8, 12 and 13.

## Not reached

- **Settings, Billing, in German:** the person used for German in the first five lists was Partner Billing, who may not open it. The page with automatic payments of one organization was seen in German.
- **Real services:** sending mail, paying, pushing to QuickBooks, ordering at Pax8.
- **The repairs** marked "not tried", and the tests that would have to go with all of them.

## How the stack came up where the documents did not fit

- **Docker:** the service did not run; it was started by hand.
- **Building behind a proxy with its own certificate:** `pnpm wt-stack up` builds images that cannot reach the package registry. The images were built before from copies of the Dockerfiles that add the certificate, and named in `.env`. No file of the repository was changed for that.
- **Start:** `BREEZE_WT_CADDY_PORT=18080 pnpm wt-stack up --org-users`, with `FORCE_HTTPS=false`, the flags for tool sources and preview functions, and invented QuickBooks keys.
- **Rights:** the API remembers the rights of a role. A change by SQL is not seen at once; use `PATCH /roles/:id`.
- **Deployments and wizard:** the single deployments of a customer are only listed while that customer is chosen in the header.
