## State

Finished

# A walk in a real browser, fourth walk: tickets, time, money, scripts and policies

Walked on `498b778c33` (`origin/fix/shared-parts-joined-60`) in Chromium. No product code was changed, and no test suite was run: this is a walk only. Screenshots are named for reference and stay on the machine.

The brief counted some lists from one heading only; the reports hold more steps. All steps of the reports were taken, so the counts here differ from the brief.

| List | Steps in the report | Hold | Do not hold | Not possible here |
|---|---|---|---|---|
| time-and-invoice-on-the-ticket | 12 | 12 | 0 | 0 (Safari and Firefox parts of 6 and 8) |
| tickets-after-the-first-walk | 9 | 8 | 0 | 1 (step 9, a real iPhone) |
| repairs-tickets-and-money | 18 | 16 | 2 (6, 14) | 0 |
| drafts-second-step | 5 | 4 | 1 (step 1, at 360 px) | 0 |
| repairs-print-and-small | 11 | 11 | 0 | 0 (Safari and Firefox parts of 3) |
| scripts-after-the-reviews | 7 | 7 | 0 | 0 |
| scripts-say-whose-groups | 6 | 6 | 0 | 0 |
| policies-alerts-fixes-second-walk | 8 | 8 | 0 | 0 |
| policy-backup-and-sign-in-third-walk | 7 | 7 | 0 | 0 |
| **Sum** | **83** | **79** | **3** | **1** |

No real screen reader was available. Where a step asks what one says, I looked at focus, names, descriptions and live regions in the page; "holds" means that much there. Answers that were made up with `page.route` are named at the step.

## Findings, the worst for a person's day first

"Tried" means tried in the open page with changed styles and then gone with the page; nothing was written to the repository. "Not tried" means the lines come from reading the code. `W/` is `apps/web/src/components/`, `L/` is `apps/web/src/locales/`.

### 1. A picked due date is lost when saving fails. Size S
- **Where:** ticket, Details, due date (step 6 of repairs-tickets-and-money).
- **What happens:** a person picks a date and the save fails. The field goes back to the old date, and only a corner message says "Update failed. Retry.", without a button. Reloading does not ask. It does not ask while the save is still on its way either. Expected: the picked date stays, and leaving the page asks.
- **Proof:** `l3-6.png`.
- **File:** `W/tickets/TicketDetailsSections.tsx`, `DueDateField` (about 72 to 140). The guard compares with `current`, which is already the day being sent.
- **Repair (not tried):** compare with `saved` in the guard; keep a ref `savedRef` to the saved day, and after the save: `.finally(() => { setSending(…); setTyped((prev) => prev ?? (savedRef.current === day ? null : day)); })`.

### 2. Quote and invoice on a phone: the pinned head takes half the window. Size S
- **Where:** quote editor and invoice pages, 360 x 740.
- **What happens:** the head stays in place while scrolling: 420 px in the German quote editor, 372 px on an invoice, plus a 90 px bar with the totals below. About 140 px are left for the lines.
- **Proof:** `l3-12s*.png`, `r34-d-*.png`; repaired: `fix-pin.png`.
- **File:** `W/shared/record/RecordPage.tsx`, `Top` (from line 169), class `sticky -top-4 z-20 …`.
- **Repair (the style was tried, the whole window is free):** add `max-sm:static`. In `measure()` (line 185) set `scrollPaddingTop` only when `getComputedStyle(block).position === 'sticky'` (this second part was not tried).

### 3. Chat on a phone: "Continue in side panel" lies on the organization's name. Size S
- **Where:** `/ai/chat` with an open conversation, 360 px, light and dark, English and German.
- **What happens:** the button and the chip "Northwind Dental" are drawn on top of each other; neither can be read.
- **Proof:** `q-5atrue.png`, `pd-5.png`. In German the button covers 128 to 218 px and the chip 119 to 218 px of the same line.
- **File:** `W/workspace/WorkspaceChatPanel.tsx`, the row around line 120 to 155.
- **Repair (tried, `f-chat.png`, nothing overlaps):** the row gets `flex-wrap`, its first child (`mr-auto flex min-w-0 …`) gets `max-sm:basis-full`.

### 4. Policy in German on a phone: parts run out of the page. Size S
- **Where:** `/configuration-policies/<id>`, 360 px, German.
- **What happens:**
  - Backup: "Hinzufügen" beside both path fields ends at 375 px of 360, outside its card and the window.
  - Device lifecycle, Peripheral control and Vulnerability scans: the mark "Nicht festgelegt" ends at 374 to 392 px, and the page can be pushed sideways.
- **Proof:** `f-add0.png`, `f-pill-*.png`.
- **Files and repair (both tried, `f-add.png`, `f-pill2-*.png`: everything inside):**
  - `W/configurationPolicies/featureTabs/backupTabPrimitives.tsx`, about line 107: the input gets `min-w-0`.
  - `W/configurationPolicies/featureTabs/FeatureTabShell.tsx:376`: `flex flex-wrap items-center justify-between gap-3`; line 377: add `min-w-0`.

### 5. Delivery says "No channels configured yet" although there are some. Size S
- **Where:** `/alerts/delivery` with "All organizations" in the header.
- **What happens:** the line above says "Showing all organizations · 3", but the list reads "0 of 0 channels" and "No channels configured yet." An organization has a channel; it appears as soon as that organization is chosen. Without an organization the API sends only what belongs to the partner, and the page does not say so.
- **Proof:** `t-ch.png` against `pl-8.png`; `apps/api/src/routes/alerts/deliveryRails.ts:28`.
- **Files:** `W/alerts/DeliveryPage.tsx` (about 30), `W/alerts/NotificationChannelList.tsx:304`.
- **Repair (not tried):** without `currentOrgId`, a sentence above the three lists, such as "These are the partner's own settings. Choose an organization to see its channels, routing and escalation." in eight languages.

### 6. Invoice editor at 1280 px: "Remove" stands outside the visible table. Size S to M
- **What happens:** the table is 715 px wide in English and 751 px in German, in a box of 650 px. The button ends at 984 or 1020 px, the box at 931 px. Scrolling to it moves the name of the line out of view. From 1440 px it fits.
- **Proof:** `l3-1i.png`, `r34-g-invE.png`.
- **File:** `W/billing/InvoiceEditor.tsx`.
- **Repair (not tried):** an icon button with an `aria-label` in place of the word, and narrower columns for quantity and price.

### 7. Log time at 1280 x 800 pushes title and status out of view. Size S
- **Where:** ticket, Log time (step 14 of repairs-tickets-and-money; Resolved and Pending hold). English and German, with and without the line about MFA.
- **Proof:** `r2-log-*.png`; repaired: `fix-log800.png`.
- **File:** `W/tickets/TicketWorkbench.tsx`, about line 988, the head `shrink-0 space-y-2 border-b px-4 py-3`.
- **Repair (tried at 800):** `[@media(min-height:800px)]:sticky top-0 z-20 bg-card`. Not below 800: at 720 px the day field would lie under the head.

### 8. Sensitive data at 1280 px: the status of a finding is not in view. Size S
- **Where:** `/sensitive-data#findings`, English and German.
- **What happens:** the table is 1350 px wide in 974. Status begins at 876 px, but the fixed column of actions covers everything from 814 px on. Confidence is cut in half ("Co", "50"), in German Pattern too ("Must"). Whether a finding is open can only be seen after scrolling sideways.
- **Proof:** `pl-7findings.png`, `pg-7findings.png`, `q-9s.png`.
- **File:** `W/sensitiveData/findingColumns.tsx`, lines 93 to 121.
- **Repair (not tried):** put `status` after `risk` (line 97), before `pattern` and `confidence`.

### 9. Names of ticket statuses stay English in every language. Size S to M
- **What happens:** "New" and the other seeded statuses appear in English in the list, on the ticket, in the filter chips and in the editor. The stored name wins over the translation, also for statuses with `is_system`.
- **Files:** `W/tickets/ticketRowCells.tsx:24`, `W/tickets/TicketFocusHeader.tsx:241`, `W/tickets/TicketChoice.tsx:23`, `W/tickets/MergeTicketDialog.tsx:366`, `W/tickets/TicketsPage.tsx:1363`.
- **Repair (not tried):** one helper for all five places: if the stored name equals the seeded English name of its core status, show the translation, else the stored name.

### 10. Invoice editor at 360 px: the lines jump at the first save. Size S
- **Where:** step 1 of drafts-second-step. It holds at 1680 px in both languages.
- **What happens:** "Saved 09:20 AM" comes on a line of its own, and everything below moves 24 px down.
- **File:** `W/billing/InvoiceEditor.tsx` 729 to 744; the same block is in `W/billing/quotes/QuoteEditor.tsx`, about 2688 to 2702.
- **Repair (not tried):** draw the paragraph always, with `min-h-4 max-sm:basis-full`.

### 11. The step approval of a run says two opposite things. Size S
- **Where:** chat, a critical step, an account with neither password nor authenticator (step 5 of the last list, which holds).
- **What happens:** above the buttons: "this account has neither. Set up an authenticator app in your profile". Below them in red: "Confirm it's you with your password or a code from your authenticator app, then approve again."
- **File:** `W/ai/AiRunCard.tsx:610`.
- **Repair (not tried):** do not draw the sentence of `reauthRequired` when the account has no way to confirm (`approvalReauthModes(user).length === 0` from `lib/approvalReauth.ts`).

### 12. Wrong German and French words. Size S
- `L/de-DE/billing.json`:
  - 52: a contract's "Cancel" is "Abbrechen", while the message after it says "Vertrag gekündigt" (135): "Kündigen".
  - 2004 and 2562: "Herausgeber" for the tab Editor: "Bearbeiten".
  - 2096: "Bill zu": "Rechnung an".
  - "Fällig bei Abnahme" for "Due on acceptance": "Fällig bei Annahme".
  - "Zur Unterschrift bereit" for "Out for signature": "Zur Unterschrift versendet".
  - The same tab is "Detailansicht" on a quote and "Detailliert" on an invoice (in English "Details" and "Detail"): one word.
- `L/de-DE/common.json`:
  - 3109: "Wird laufen": "Wird ausgeführt".
  - 3117: "Akzeptiere" on a button: "Akzeptieren".
- `L/fr-FR/common.json:282`: "{{current}} de {{total}}" stands in the run window beside "1 sur 3": "sur".
- Policy, Monitors in German: "Monitore", "Überwachung" and "Überwachungsmonitor" for the same thing on one page (`pg-1.png`, `pg-1b.png`).

### 13. "Save fee mapping" does not look like a button. Size S
- **Where:** Integrations, accounting, a connected provider (answers made up).
- **What happens:** it is bare text below a paragraph. Also in that panel, the date of the connection stands under the label "Active".
- **Proof:** `l5-11a.png`.
- **Files and repair (not tried):** `W/integrations/AccountingFeeSettings.tsx`, last button: `className="inline-flex h-9 items-center rounded-md border px-3 text-sm font-medium hover:bg-muted disabled:opacity-50"`. `W/integrations/AccountingConnectionPanel.tsx:776`: a label "Connected since" in place of `common:states.active`.

### 14. Hour block in German with a decimal point. Size S
- "2.34 von 10 Stunden". `W/contracts/HourBlockPanel.tsx:10`, `fmtHours`. Repair (not tried): `quantityText` from `W/billing/shared/format`.

### 15. An amount breaks inside the number. Size S
- Quote detail at 360 px: "$1,250,000." and "00" on the next line; German "1.250.000,00" and "$" (`l4-5en2.png`). `W/billing/quotes/QuoteDetail.tsx`, the amount due on acceptance. Repair (not tried): `whitespace-nowrap` and a smaller size below `sm`.

### 16. After "Send now" the old message stays. Size S
- "Sending to … in 30 seconds — you can still undo." stays beside the quote that is already sent (`l3-3d.png`). Once the countdown began with 32 seconds. `W/billing/quotes/QuoteActions.tsx:677`. Repair (not tried): dismiss that message when sending now; limit the shown seconds to 30.

### 17. A successful connection test speaks English. Size S
- Policy, Backup, German: "Connection test completed." It comes from the page, not from the server. `W/configurationPolicies/featureTabs/BackupTab.tsx` 1021 to 1024 has three such sentences. Repair (not tried): keys in `policies.json`.

### 18. Small things. Each size S, none tried
- **File restore at 360 px:** "Back" and the hint beside it nearly touch. `W/backup/RestoreWizard.tsx:1129`: add `gap-3`, as `VMRestoreWizard.tsx:1011` has it.
- **Line above a page at 360 px:** when its text takes two lines, the sign is squeezed to a few pixels (`q-7vm.png`). `W/layout/ContextScopeLine.tsx` 67, 84, 97: `shrink-0`.
- **Scans on a phone:** the device's name is cut to "walk-…" by its state and buttons. `W/sensitiveData/ScansTab.tsx:99`: name on a line of its own.
- **Run window:** a script without a category shows "Category" with nothing under it (`W/scripts/ScriptExecutionModal.tsx:852`: "—"). The form of the same script shows "Custom" (`W/scripts/ScriptForm.tsx:383`).
- **Permission code as a sentence:** "requires the devices:execute permission" on Patches. `L/*/patches.json`, `approvalsPermissionRequired`: say it in words.
- **Suggested fix:** the risk "medium" is lowercase and pale (`W/remediation/SuggestionRow.tsx:213`).
- **Ticket from an alert:** Cancel and "Add to ticket" stand on two lines (`W/alerts/CreateTicketFromAlertDialog.tsx`, about 285).
- **Contract, other contracts at 360 px:** the mark "Same schedule, overlapping dates" breaks across two lines and its rounded background is torn apart (`W/contracts/RelatedContractsNotice.tsx`: `inline-block`).
- **Deleting several draft invoices:** the organization's name, meant to tell them apart, is cut ("Northwi…").
- **Invoice side panel, German, 1280 px:** the selects all read "Abrechnungs…".
- **Timesheet, editing an entry:** the work type is cut ("Old rate … (arc…").
- **Printed chat:** one empty sheet at the end (`l5-6-3.png`).
- **Review queue:** "Convert" and "Dismiss" are plain grey text, 20 px high on a phone (`f-qd.png`).
- **Contacts, German, 1280 px:** the placeholder of the search is cut ("… oder Telefo").

## Packages

No two share a file.

| Package | Findings | Files |
|---|---|---|
| A. Ticket | 1, 7, 9, review queue | `W/tickets/*` |
| B. Quote, invoice, contract | 2, 6, 10, 14, 15, 16; drafts to delete, side panel, other contracts | `W/shared/record/RecordPage.tsx`, `W/billing/*`, `W/contracts/*` |
| C. Chat and approvals | 3, 11, printed chat | `W/workspace/*`, `W/ai/*` |
| D. Policy and backup | 4, 17, file restore | `W/configurationPolicies/featureTabs/*`, `W/backup/RestoreWizard.tsx`, `L/*/policies.json` |
| E. Alerts and sensitive data | 5, 8, scans, suggested fix, ticket from an alert | `W/alerts/*`, `W/sensitiveData/*`, `W/remediation/*`, `L/*/alerts.json` |
| F. Accounting panel | 13 | `W/integrations/Accounting*`, `L/*/integrations.json` |
| G. Words and remaining small things | 12; line above a page, run window, permission sentence, timesheet, contacts | `L/de-DE/billing.json`, `L/de-DE/common.json`, `L/fr-FR/common.json`, `L/*/patches.json`, `W/layout/ContextScopeLine.tsx`, `W/scripts/*`, `W/time/*`, the contacts tab |

G owns `billing.json`, `common.json` and `patches.json`. If B or C needs a new sentence there, G goes first. The German words for Monitors (12) are in `policies.json` and go to D.

## Single steps

**time-and-invoice-on-the-ticket**
1. Chips: holds.
2. Words on the timesheet: holds. The person without billing rights was looked at on the ticket only.
3. Invoices of a ticket: holds, also German.
4. Choosing a ticket by keyboard: holds.
5. Canned responses: holds.
6. Back to the list: holds in Chromium; Safari and Firefox not possible here.
7. Window for stopping: holds.
8. Log time at 1280 x 720: the form is whole and Save in view, holds in Chromium; other browsers not possible here. See finding 7 for the head at 800.
9. to 12.: hold. In 11 the broken requests and events were simulated.

**tickets-after-the-first-walk**
1. to 5.: hold. The chip editor lies above the bar.
6. Keyboard, Apply and Discard: holds; the triage answers were made up.
7. Name of the focused card: in the page it is "AI-drafted reply", holds.
8. Holds.
9. Bar of an iPhone: not possible here.

**repairs-tickets-and-money**
1. PDF, Clone, Accept: holds.
2. Preview: holds.
3. Send now: holds; finding 16 beside it.
4. Delete: holds, no message after 21 seconds.
5. Notice of renewal: holds. The refusal stands under the field. The field appears only after the box is ticked, so auto-renew is stored before a notice can be.
6. Due date: **does not hold**, finding 1.
7. Invoice from another ticket: holds.
8. Markup: holds.
9. Linked device: holds; reads of the account were aborted.
10. Auto-fill: holds; the answer was made up.
11. Void with a contract period: holds, English and German; the period was made with SQL.
12. German and French at 360 px: holds; finding 2 beside it.
13. Sign and question: holds.
14. Resolved and Pending hold, Log time **does not hold**: finding 7.
15. Names organization and amount: holds; data made with SQL.
16. "1,5" in invoice, quote and part: holds.
17. and 18.: hold.

**drafts-second-step**
1. Holds at 1680 px, **does not hold** at 360 px: finding 10.
2. and 3.: hold.
4. Holds at 360, 768 and 1280 px.
5. Holds; the decline was made with SQL.

**repairs-print-and-small**
1. Subtotal once on four sheets: holds.
2. Attached document: holds.
3. Charts after printing: holds in Chromium, with two of the three charts drawn; other browsers not possible here.
4. One sheet: holds.
5. Text field whole: holds.
6. All 24 messages on paper: holds; an empty last sheet.
7. Title and name of the window: holds.
8. Last column: holds, also 1024 and 360 px.
9. "0,42 Std.": holds.
10. Labels in German and French: holds.
11. "Try again" that asks first: holds, by keyboard, on the accounting panel with made-up answers. After "Discard" the focus is on Retry if the read fails again, or on the heading if it works, and the next Tab reaches the first field.

**scripts-after-the-reviews**
1. Group deleted meanwhile: holds; refusal, no question, nothing sent; "Clear" takes it away.
2. Variables on a slow connection: holds, "Loading…", then "No variables yet."
3. Variables blocked: holds, reason, then "Loading…".
4. Two "Kiosks" over the limit: holds; the server's refusal was made up. "Kiosks · Northwind Dental (400), Kiosks · Contoso Print (212)".
5. Groups of one organization, of two, and with one in the header: holds.
6. Slow editor in German: holds.
7. French at 360 px: holds.

**scripts-say-whose-groups**
1. Real run on one "Kiosks": holds; the question names the organization and only its device got a run. The devices are database rows, so nothing was executed.
2. Group of all organizations with one in the header: holds; seven runs in three organizations.
3. Seven groups, "and 2 more": holds; only the two added names are new in the live region.
4. "1 sur 3" in French, "1 su 3" in Italian: holds; the answer was made up.
5. Right given later: holds after a reload without a new sign-in. Walked with a script of my own, not a built-in one; the right was given with SQL.
6. Organization settings: holds, 24 px between the blocks in AI, portal and billing.

**policies-alerts-fixes-second-walk**
1. Reader sees the old rule without buttons: holds. There was no conversion yet, so the history had no entry to show.
2. Person of one site: holds, no list and no visible error. The refused read (403) is a request in the network list only.
3. "Attach all built-in monitors": pale and off, holds.
4. Patches by keyboard: holds. Both buttons are reached, have the reason as description, Enter does nothing, the button stays in place.
5. Removal from four devices: holds, also at 360 px; the card was made up.
6. Accepted fix: holds, no id; the device and the alert are named.
7. Sensitive data, dark: holds; each kind, risk and status and each state of a scan was seen. Finding 8 beside it.
8. Channel for reading: holds. Both the word and the cross close it; arrow keys scroll.

**policy-backup-and-sign-in-third-walk**
1. Test connection twice: holds, 0 px movement at 360 and 1280 px; the two results were made up.
2. Switches at 360 px, German: holds, all 44 x 24 px. Finding 4 beside it.
3. Sign-in by keyboard: holds.
4. Single sign-on without the API: holds, German sentence. The requests were aborted in the browser, the API was not stopped.
5. Password in the chat: holds; cursor in the field, no corner message. Without password and authenticator: notice with the link, focus stays on Approve. Run and refusal were made up. Finding 11 beside it.
6. Approvals page: holds, the sentence comes once in one alert; answers made up.
7. Ring in French, import, restore as VM (12 px to the hint), three quick-start cards: holds.

## What I did not get to

- **Rounds in dark at 360 px and in German at 1280 px.** Done for the pages of every list, except:
  - patches and the notification channel (policies-alerts, steps 4 and 8);
  - sign-in in dark at 360 px;
  - the AI, portal and billing tabs of the organization settings.
- For the pages of repairs-print-and-small, and for update rings, script library and approvals, those two rounds were a look at the top of the page, not every step again.
- Real devices, mail, Stripe, accounting providers, sign-on providers and models: not possible here.

## How the stack came up

- The Docker daemon did not run and was started by hand.
- Images could not be built behind the proxy with the plain `up`. Base images with its certificate were made first, then the three images were built with the host's network and the tags `breeze-{api,web,portal}:dev`, then `BREEZE_WT_CADDY_PORT=18080 pnpm wt-stack up --org-users`.
- Many sign-ins in a row give `429` on `/auth/sso-discovery`. That came from the scripts.
- Useful addresses: `/alerts/delivery`, `/patches#patches`, `/ai/chat#session=<id>`, `/tickets#queue=review`, `/settings/organizations/<id>#ai`. Languages are full codes (`de-DE`).
- The data came from four small seed scripts, not from one; they can be run again.
- At the end: `pnpm wt-stack down`, `.env` and `.env.stack` deleted, the daemon stopped.
