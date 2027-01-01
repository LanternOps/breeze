| Point | Result |
|---|---|
| **N6** An invoice from unbilled work leaves out hours without a rate | **Fixed now.** The page stays, lists the entries, offers "Set rate" and links to the draft. Who may not set a rate reads who can. |
| **N18** The send dialog promises online payment that is not set up | **Fixed now** in the dialog. The sentence for `invoices.mdx` is below, for its owner. |

Branch `fix/invoice-says-what-it-left-out`, from `origin/fix/shared-parts-joined-28`. No pull request is open. No migration, nothing under `apps/api`.

## What it does

**N6**
- `missingRate` on a successful answer: the form closes and a dialog opens, "3 time entries are not on the draft", with each entry, its day and hours, "Set rate" and "Open the draft". The list behind it is read again. There is no Assemble button in this dialog: a second press would make a second draft with the same work.
- Work in another currency and hours held for a block of hours stand in the same dialog. Without a missing rate they stay messages and the draft opens at once, as before.
- `ALL_MISSING_RATE`, and `ALL_BLOCKED_BY_CURRENCY` with missing rates: the entries are listed in the open form. They disappear when another organization, site or range is chosen.
- "Set rate" follows the server's rule (`updateTimeEntry`): `time_entries:write` and `time_entries:manage_billing`, not for an organization's own users, and the entry of a colleague only for an administrator.

**N18**
- Connected: the sentence as before. Not connected: "view and download", and a line with a link to Settings → Integrations for `billing:manage`; others read that an administrator can connect Stripe. Not known: "view and download", nothing more.
- Nothing owed (a copy of a paid invoice, a draft of zero): also "view and download" only.

## Deviations
1. **One new file**, `W/billing/shared/MissingRateList.tsx`: the part that the ticket can use too. `TicketInvoiceAction.tsx` is not in "Yours", so the ticket does not use it yet; lines below.
2. **"Set rate" opens a new tab**; the ticket's link does not. The list exists only on this page, so the second entry would be lost after the first. The link also names the entry (`entry=`), which the timesheet marks.
3. **The advice differs from the ticket's** "set a rate and create the invoice again". Assembling takes all work that is not billed, also work that is already on a draft. So the text says: delete the draft and assemble again, or issue it and assemble the rest as a second invoice.
4. The new-invoice form now scrolls inside a low window, because the list makes it taller.
5. `translationCoverage.test.ts` needed no new count: no new text equals the English one.

## Checks
| Check | Result |
|---|---|
| Web tests: all of `components/billing`, and every web test that reads the source from disk | 382 of 382 files, 7422 passed, 1 skipped, 1 todo |
| `npx astro check` | 7021 files, 0 errors, 0 warnings |
| `pnpm pre-pr` | 70 of 71 passed. The one that failed, the type check of `apps/api`, was killed for lack of memory (14 GB heap on a 16 GB machine). Run alone with an 8 GB heap, `tsc --build tsconfig.tests.json` ended without an error |
| API unit, contract and integration tests | not run: no route or service changed |
| Browser | not run, see the list below |
| Review | one reviewer subagent, one round, no finding of high severity. Fixed: form height, approved entries in the sentence, list lost after the first rate, a draft of zero, two weak tests. Left: the two server points below, and the verbs in German and Turkish (the buttons themselves read badly there) |

## Seen red
- 17 new tests before the change, each because the thing was missing: no list or dialog (10), and the sentence promised payment or the line on connecting was not there (7).
- `no-bare-hash-anchor.test.ts` on the first full run (381 of 382 files): the new timesheet link did not claim its click. It does now.
- The tests added after the review (keyboard focus, new tab, a draft of zero) were written together with their fix and were **not** seen red.

## To look at in a browser
1. Data: an organization with two rated and two unrated billable entries of this month, one of them a colleague's; signed in as administrator. Billing → Invoices → New invoice → Assemble. The dialog names two entries and the new draft is in the list behind it.
2. There, "Set rate" on each entry: a new tab with the right week and technician, the entry marked; the list is still in the first tab.
3. "Open the draft": only the rated entries are on it.
4. Data: only unrated entries in the range. Assemble: the form stays and lists them. Set a rate, assemble again: a draft opens.
5. The same as 4 at 375 px width and in a window 600 px high: Cancel and Assemble can be reached by scrolling.
6. Role with `invoices:write`, `time_entries:write`, without `manage_billing`: no "Set rate", the sentence on who can.
7. Keyboard only: after Assemble the focus is in the list, Tab reaches the links, Escape closes and the focus is on "New invoice".
8. Data: no Stripe connection. Draft → Issue & Send: "view and download", the link opens the Stripe tab. With a connection: "view, download, and pay".
9. Steps 1 and 8 in German and Turkish, for the length of the texts.

## Decisions for the owner
1. **New tab for "Set rate".** Recommendation: keep it, and do the same on the ticket.
2. **Mark approved entries.** An approved entry can be changed only by an administrator, and the answer does not say which are approved. A technician with the billing right gets the link on their own approved entry and finds Edit off. Recommendation: send the flag (lines below); small.

## Lines for files of others

**`apps/docs/src/content/docs/features/invoices.mdx`**, line 102, in place of "The email and the PDF both carry a **Pay online** link.":
> The email carries a secure link to the invoice, where your customer can view and download it without signing in. Once you have connected Stripe under **Settings → Integrations**, they can also pay there, and the PDF carries a **Pay online** link. Until then the dialog shows where to connect it.

The mail's button and the PDF follow the connection already (`invoicePdf.ts:575`, `:844`); only the dialog and this page promised too much.

The same file, after line 50 (work in another currency):
> Time entries without an hourly rate are never billed at zero. They stay off the draft, and Breeze lists them with a link to set the rate. Afterwards, delete the draft and assemble again, or issue it and assemble the rest as a second invoice.

**`apps/web/src/components/tickets/TicketInvoiceAction.tsx`**, to use the shared list: import `MissingRateList` from `'../billing/shared/MissingRateList'`, and replace the whole `{invoiceMissingRate.length > 0 && (…)}` block with
```tsx
{invoiceMissingRate.length > 0 && (
  <div className="space-y-2">
    <p className="font-medium">{t('ticketWorkbench.invoice.missingRateHeading')}</p>
    <MissingRateList entries={invoiceMissingRate} testIdPrefix="ticket-invoice" />
  </div>
)}
```
Then `timesheetHref` and the import of `timesheetWeekOf` go, and so do the keys `missingRateEntry`, `setRate` and `setRateFor` in `tickets.json` (8 languages; lower the six counts in `translationCoverage.test.ts`). The test ids stay, except `ticket-invoice-set-rate` for an entry without a day, which gets its entry's id. `missingRateHeading` should also get the advice of deviation 3. Not tried here.

**`apps/api/src/services/invoiceService.ts`**, `getInvoice`: a failed lookup of the connection answers `stripeConnected: false`, so the dialog suggests connecting Stripe although it may be connected (it promises no payment either way). The quote route answers `null` there (`routes/quotes/quotes.ts:247-249`). The same here:
```ts
let conn: Awaited<ReturnType<typeof getConnection>> | undefined;
try { conn = await getConnection(inv.partnerId); } catch { conn = undefined; }
const connected = conn === undefined ? null : conn?.status === 'connected';
```
with `conn?.defaultCurrency` in the two lines below that read it, and `stripeConnected?: boolean | null` in `W/billing/invoiceTypes.ts`. The send dialog handles `null` already.

**`apps/api/src/services/invoiceAssembly.ts`, `invoiceService.ts`, `W/tickets/ticketWorkbenchTypes.ts`** (decision 2): add `isApproved` to `MissingRateSpec` and `MissingRateEntry`, filled from `r.isApproved`, which is already selected. Then in `MissingRateList`: `mayEditAll || (!entry.isApproved && (!technicianId || technicianId === myId))`.

## Release note
Creating an invoice from unbilled work now lists the time entries that were left out because they have no hourly rate, with a link to set it. The invoice send dialog mentions online payment only when a payment provider is connected.

## Pull request text
**Title:** fix(web): an invoice from unbilled work says what it left out

**Body:**

Refs #14905

**Invoice from unbilled work.** The server returns billable time entries that have no hourly rate, and the page ignored them: the draft opened with fewer hours and a success message. The page now stays, lists the entries, offers "Set rate" on the timesheet and links to the draft. When every entry lacks a rate, the open form lists them. A person who may not set a rate sees who can.

**Send dialog.** It said that the customer can pay through the link, also without a payment provider. It now says "view and download" and links to the place to connect one. While the connection is not known, it promises nothing.

**Page statement (ui-coherence, section 6).** Page type: list, no new page. Shared parts: `Dialog`, `runAction`, `claimSamePageHashClick`. New shared part: `billing/shared/MissingRateList.tsx`. Hand-written tables, overlays, tab strips, search boxes and local formatters added: 0. New nouns: none.

**Checks.** 382 web test files (all of billing, and every test that reads the source), `astro check`, `pnpm pre-pr` (the API type check ran separately, for memory). Not run in a browser.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MhSqZWwvnKF7WMqYnK
