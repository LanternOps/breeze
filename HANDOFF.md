# Time, quotes, deliverables and accounting: the page names the right place and the right step

Branch: `fix/service-says-the-right-thing`, from `origin/fix/shared-parts-joined-28`. No pull request is open. No migration.

| Point | Result | In short |
|---|---|---|
| T1 | fixed now | "Write off" is not offered while the request waits for the customer. The question of "Cancel request" says what the server does: held time is checked again at once, what fits is released for billing, the rest stays held and the customer gets a new request. |
| T2 | fixed now | The refused timer has the button "Open Approvals". It opens that section of the same ticket and puts the focus there. |
| T3 | fixed now | An entry with a price set by hand has the mark "Billing set by hand" on the timesheet and in the list of entries that wait for approval. No new action. |
| T4 | fixed now | Ticketing settings: "SLA, business hours and customer approval". Import wizard: the summary is shown on the page, nothing is sent to customers. |
| Q1 | fixed now | The hints name "Settings → Partner → Company" and "Agreements → Agreement templates". All five questions about removing say that it can be undone for a few seconds. |
| Q2 | fixed now | The name starts empty; the company stands below it as a hint. No choice of a contact: this window does not know the contacts (see Deviations). |
| D1 | fixed now, both halves | Owner and ticket category are chosen from lists. The report run is chosen by name and date from the finished runs of the organization; the API can read them. |
| A1 | fixed now | An invoice that was never pushed shows "Not pushed yet" and "Push to QuickBooks" on its own page. |
| A2 | fixed now | The error names "Refresh settings" on the connection page. |
| A3 | first half was fixed already, second half fixed now | "Set up" on an invoice already leads to `/integrations#stripe` (`billing/InvoiceDetail.tsx`, about line 950). Missing Stripe permissions now read "SetupIntents (write)", "Mandates (read)". |
| A4 | fixed now | The check runs first, then a question names the customer, every product with action and quantity, the commitment term, the old number beside a changed one, the known unit costs and what Pax8 did not check. |

## Deviations

- **Paths.** `HeldEntryControls.tsx` is in `components/time/`, `OrgAutopayCard.tsx` is in `components/billing/`.
- **T1.** When the state of the request cannot be read, "Write off" stays offered and the server decides, as before.
- **T3.** The ticket has no words of its own for a price set by hand. The mark uses "set by hand", which the ticket uses for SLA targets. It is drawn in `TimesheetPage.tsx` and `UnapprovedEntries.tsx`.
- **Q2.** The window gets only the quote and e-mail addresses of recipients, so there is no contact to choose.
- **D1.** Two new files hold the fields: `deliverables/RoutingFields.tsx` and `deliverables/ReportRunField.tsx`. The form offers only people who can sign in and active categories, by the rules of the ticket form; what is already saved stays selectable. Owner and category are sent only when changed. A person without "read reports" no longer has the field for a run; before, they could type an ID.
- **A1.** The page uses the route for one invoice (`POST /accounting/:provider/invoices/:id/push`), not the one for several. Both ask for the same permissions, and only the first can open the question about a duplicate that the card already has. In "Manual" the button shows at once after Issue. In "Automatic", or when the mode cannot be read, the card waits for the push that is under way, as before.
- **A4, more than asked.** The server orders what it holds, and a direct draft is shared by everybody who works on the organization. The page therefore reads the order again before the question and once more before it places the order. If it changed, nothing is ordered and the page shows the order as it is now. The button is now called "Review and submit", because it submits nothing by itself; the documentation already called it that. The separate message "Pax8 preflight passed" is gone; the question says it.
- **A4, cost.** The page knows a unit cost only for a subscription whose quantity changes, and shows it. It does not know the cost of new subscriptions or a total, and says so.
- **A4, conflict (409).** "Not known" is the default. Only codes that prove that nothing was sent say "Nothing was ordered" (see Round 2).

## Checks

| Check | Result |
|---|---|
| Web tests: the whole folders `billing`, `tickets`, `time`, `deliverables`, `organizations`, and every web test that reads the source from disk | 498 files of 3547 ran, all passed (10458 tests, 1 skipped, 1 todo) |
| `npx astro check` in `apps/web` | 0 errors in 7024 files, on the last commit |
| API unit tests: `services/accounting`, `routes/accounting` and the tests of the docs index | 56 files of 6430 ran, all passed (2356 tests) |
| API integration tests: accounting, and the scope of the invoice tool | 22 files of 2533 ran, all passed (244 tests) |
| Contract test of the RLS coverage | 1 file of 1, 117 tests passed |
| API type check (`tsc --build apps/api/tsconfig.tests.json`) | passed, run alone |
| `pnpm pre-pr` | 69 passed, 2 failed, 0 skipped. Both were put right, see below; the whole command was not run a second time. |

The two failures of `pnpm pre-pr`:

- Type check of the web app: one error in my code (a Pax8 billing term without a word of its own). Fixed in the last commit; `astro check` passes since then.
- Type check of the API: the system stopped it for lack of memory (it used 13 GB while another check ran beside it). Alone it passes.

One reviewer read the difference and had ten findings. Seven are fixed. Two are fixed as far as the page can do it, with a next step for the server below (an order changed by somebody else, a conflict after the submit). One is in a file of others (the second "Reconnect" sentence).

Nothing was looked at in a browser. The test database was taken down.

## Seen red before the change

- T1 to T3: 17 tests (Write off shown while the request waits, no way to Approvals, no mark).
- T4, Q1: 23 of 24 tests of the new `src/locales/namedPlaces.test.ts`.
- A1, A3: 12 tests (no card and no button on an invoice never pushed, internal Stripe names).
- A2: 1 test. Q2: 1 test (the field held the company).
- D1: 12 tests (no such fields).
- A4: 11 tests (the order was placed without a question).
- After the review: 17 tests, among them an order that somebody else changed, a conflict after the submit, subscriptions shown only by ID, invited people offered as owner.
- Not seen red as a test: the unknown billing term. The type check found it; its test was written with the fix.
- The jump to Approvals used a scroll that an existing guard test forbids; that test was red and passes now.

## To look at in a browser

1. **T1.** A ticket with held time and a request that waits for the customer: no "Write off" beside the entry. Decline the request as the customer: the button appears. Data: an organization with customer approval on, one held entry.
2. **T2.** On the same ticket start a billable timer that is refused. "Open Approvals" opens the section and scrolls to it; the top bar stays. Also at phone width.
3. **T3.** `/timesheet` with one entry whose rate was typed by hand: the mark stands beside the billing outcome and does not push the row apart on a phone.
4. **Q2.** A sent quote with a bill-to name, "Accept on behalf": empty name, company below it, Accept is off until a name is typed.
5. **D1, form.** An organization's Service tab, "Add deliverable": Owner and Ticket category stand side by side, one below the other on a phone. Data: a nested category, an invited user, a role without "read users".
6. **D1, run.** "Mark delivered" on an open occurrence: choose a run by name and date. Data: at least one finished report run; for "Load older runs" more than 100.
7. **A1.** QuickBooks connected with "Manual", one issued invoice that was never pushed: push it from its page; the card then shows the synced state. Then issue a new one: the button shows at once.
8. **A3.** A Stripe key without SetupIntents and Mandates: the autopay card of an organization names both.
9. **A4.** A direct Pax8 draft with a new subscription, a changed quantity and a cancellation, against a test account: the question fits a small screen and scrolls, focus starts on Cancel, and after Cancel it is back on "Review and submit". With a second browser add a line while the question is open, then confirm: nothing is ordered.

## Decisions for the owner

1. **Autopay: connected to Stripe, but the country is not supported.** The card then says "Check Stripe permissions: Connect Stripe first". I left it. Recommendation: a sentence of its own, once the server says which of the two it is.
2. **Accept on behalf: offer the contacts of the customer?** Recommendation: only if technicians ask for it; typing one name is short, and the window would need one more read.

## Lines for files of others

- `apps/api/src/services/accounting/accountingMappingService.ts`, about line 1261, has the mistake of A2 too. Replace the end of the sentence `Reconnect ${providerLabel} to capture it, then retry.` with:
  ```text
  Use "Refresh settings" on the ${providerLabel} connection page to read it, then retry.
  ```
  The comment at about line 1242 says "reconnect" as well.
- `apps/web/src/components/organizations/Pax8OrgTab.tsx`: the table of an order shows a changed or cancelled subscription by its ID, because such a line has no product. The question has the name now; the table would need `productName` from `GET /orders/:id`.

## Next step

- **Pax8: the submit carries the version of the order that the person confirmed.** Between the last read and the submit there is still a moment in which somebody else can change the draft. `GET /orders/:id` returns a digest of the lines, `POST /orders/:id/submit` takes it as `expectedDigest`, and the step that reserves the order answers 409 with a code of its own when it differs. Not built.

## Release note

- **Time:** "Write off" appears only once the customer has answered, a timer that needs an approval leads to it, and the timesheet marks entries whose billing was set by hand.
- **Quotes:** accepting for a customer asks for the name of the person. Hints name the pages as they are called today.
- **Deliverables:** choose the owner, the ticket category and the report run from lists.
- **Accounting:** push an invoice to QuickBooks from its own page when the push is set to Manual. Missing Stripe permissions have readable names.
- **Pax8:** an order is placed only after a question that names the customer, the products and the quantities. If the order is refused before it is sent, Breeze says that nothing was ordered; if the result is not known, it says that.

## Pull request text

**fix(web): time, quotes, deliverables and accounting name the right place and the right step**

Several pages sent people to the wrong place, offered a step that the server refuses, or did something without a question.

- **Time.** "Write off" is hidden while the customer's request waits. The question of "Cancel request" says what happens to held time. A refused timer leads to Approvals. The timesheet marks billing set by hand.
- **Quotes.** The signer's name starts empty, with the company as a hint. Two hints name today's pages, and the questions about removing say that there is an undo.
- **Deliverables.** Owner, ticket category and report run are chosen from lists. Owner and category are sent only when changed.
- **Accounting.** An invoice never pushed can be pushed from its page, with the permission of the list. An error names "Refresh settings". Stripe permissions have readable names.
- **Pax8.** The check runs first, then a question names the customer, products, commitment terms, old and new quantities, known unit costs and what was not checked. The order is read again before it is placed; a changed order is not placed. A conflict carries a code: when the code proves that nothing was sent, the page says "Nothing was ordered"; any other conflict, and a missing answer, reads "not known", never "failed". What is sent to Pax8, when and how often does not change.
- **Settings texts.** The Ticketing settings and the import wizard say what is true.

Settings: no setting is added or moved. All texts are in 8 languages, and the documentation pages are updated. No migration, and no change to amounts, rules or permissions.

Tests: 498 web test files, the API unit and integration tests of accounting and of the Pax8 orders, and the RLS coverage contract pass, and so do the type checks of the web app and the API.

Refs #14905

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5Mhg3okcUqx15m5YeUi

## Round 2

**1. No false "This order has changed".** The comparison after the check leaves the company out, because the check writes it into the order. The question is about the order as it was just read again. Before the order is placed, everything is compared once more, the company and now also the day of a cancellation.

**2. "Not known" only where it is true.** `routeError` passes on the code of a conflict, and only when Pax8 was not called yet. `Pax8OrderBuilder.tsx` has the list of codes that prove that nothing was sent. Anything else, also a code that does not exist today, stays "not known". New codes: `RESTAGE_REQUIRED`, `CONTRACT_LINE_CHANGED`, `SUBMIT_RUNNING`. What is sent to Pax8, when, and how often did not change.

Each way in which `submit` can answer 409 ("… not known" stands for "It is not known whether Pax8 took this order. Look at this order and at the orders in Pax8 before you submit it again."):

| When | Code | The person reads |
|---|---|---|
| Pax8 is not connected, at the first check or when the order is reserved | `PAX8_NOT_CONNECTED` | Pax8 is not connected. Connect it under Integrations first. Nothing was ordered. |
| The contract quantity changed since the change was staged, or the change is so old that it has no noted quantity | `RESTAGE_REQUIRED` | A quantity change no longer fits the contract in Breeze. Remove it from the order and stage it again. Nothing was ordered. |
| The subscription is linked to another contract line than the order says | `CONTRACT_LINE_CHANGED` | A subscription in this order is linked to another contract line now. Remove it from the order and stage it again. Nothing was ordered. |
| The contract line is gone | `CONTRACT_LINE_MISSING` | The contract line of an item in this order no longer exists. Nothing was ordered. |
| The contract quantity could not be noted | `BASELINE_NOT_CAPTURED` | The contract quantity could not be noted before the order. Try again. Nothing was ordered. |
| The order is being submitted already, or an earlier submit broke off | `SUBMIT_RUNNING` | Another submit of this order is running or did not finish. … not known |
| The order is completed, failed or cancelled already | `NOT_PENDING` | This Pax8 order cannot be submitted in its current state. … not known |
| The order changed while it was being reserved: another submit won, a line was already sent, or the draft was edited | `CLAIM_LOST` | Another submit won the order claim, or an earlier write requires reconciliation. … not known |
| The order or its lines changed between the reservation and the first call of Pax8 | `CLAIM_LOST` | The server's sentence ("The Pax8 order execution state changed." or "The Pax8 order line claim was incomplete; no external write was attempted."). … not known, because a second submit can have taken over |
| The connection to Pax8 was changed during the submit, and the order could not be opened again | `CLAIM_LOST` | The server's sentence. … not known |
| The organization of the order changed while it was being reserved | none | The Pax8 order organization changed while claiming it. … not known (the state of the order was not checked yet) |
| A line was sent earlier; the draft could not be opened again after `RESTAGE_REQUIRED`; the lines could not be marked after a failed check | none | The server's sentence. … not known (the database rules these out today, so they keep the default) |
| Pax8 was called, and the result could not be written down (six places) | none | The server's sentence, for example "The Pax8 order result could not be recorded." … not known |

The first five are proven: they come before the order is reserved, or from the step that reserves it, which is taken back when it fails. That step succeeds only for an order in which no line was sent.

**3. The question** names the commitment term of a new subscription ("Commitment: 3-Year") and the old number ("Quantity: 5 (before: 8)"). The old number is the one at Pax8 from the last sync, or the one in Breeze when Pax8 sent none. A term whose name cannot be read is shown with its ID.

**Also changed by this**

- The AI tool for Pax8 orders reads the same codes. In the three new cases it now gets the new code instead of `CONFLICT` or `NOT_PENDING`; its advice is the same. An existing test demands that `ai.mdx` and `mcp-server.mdx` list every code, so both have the three new ones.
- `lib/api/pax8Orders.ts`: the type of a line has `cancelDate`, which the server already sends.
- The digest of the order moved from the decisions to "Next step". The pull request text is corrected.

**Seen, not changed**

- When the connection to Pax8 is changed during a submit, the server opens the order again and answers 200, not 409. The page then says "Pax8 order finished with items that need attention", although nothing was sent. The reason stands on the order. Recommendation: let the page look at `kind: 'refused'` in the answer and say "Nothing was ordered".
- When the order cannot be turned into a request for Pax8 after it was reserved (422), it stays on "submitting" until somebody clicks Reconcile.

**Seen red first:** 12 web tests (no question for an order without a company, every conflict "not known", no commitment term, no old number, a changed day of cancellation was ordered), 7 route tests (no code in the answer), 3 integration tests (no such codes).

**Checks**

| Check | Result |
|---|---|
| Web tests: `components/organizations`, `locales`, `lib/i18n`, `lib/api`, `lib/__tests__` | 198 files, all passed (3931 tests, 1 todo) |
| API unit tests: every file of Pax8 routes and services, the AI tools for Pax8 and the AI guardrails with their documentation | 56 files, all passed (3669 tests) |
| API integration tests: every file with Pax8 in its name | 11 files of 11, all passed (83 tests) |
| `pnpm pre-pr`, on the last commit | 71 passed, 0 failed, 0 skipped. The run before had one failure, a type in a new test, which is fixed. |
| `npx astro check` and the API type check (both are part of `pnpm pre-pr`) | 0 errors |

The test database was taken down. Nothing was looked at in a browser.

**To look at in a browser, in addition**

10. A quote accepted before the customer was mapped to a Pax8 company. Map the company, open the order, "Review and submit": the question opens, and the order can be placed on a test account.
11. Stage a changed quantity, then change the quantity on the contract, then submit: "Nothing was ordered", and the order is a draft again with the reason on it.
