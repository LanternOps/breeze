| Point | State |
|---|---|
| 1. "Set rate" for an approved entry | fixed now |
| 2. Whose work it is | fixed now |
| 3. The ticket page's own copy of the list | fixed now |
| 4. Advice that makes a second draft | fixed now |
| 5. A failed look at the Stripe connection | fixed now in the API and the send window; the **Payments** card of the invoice page still suggests to connect Stripe (`InvoiceDetail.tsx`, not mine, lines below) |
| 6. Documentation | fixed now; the sentence to replace was gone already, see "Deviations" |

Branch `fix/invoice-names-the-missing-rate`, from `origin/fix/shared-parts-joined-35`. No migration, no new setting. One commit for each point, and three small ones after the review and the checks.

## Deviations

- **Point 5 needed more than the value.** A query that failed there spoiled the transaction of the request, so the whole invoice failed and nobody ever got `stripeConnected: false` from a failed query. The read now runs in a savepoint (`withDbTransactionIfHeld`), as CLAUDE.md asks for a caught query. Seen red on real Postgres.
- **Point 6.** "The email and the PDF both carry a **Pay online** link." is not in the file any more. Two newer sentences stood there ("When you accept online payments, the email button reads …"). Your text replaces them, and keeps their one further fact, the two labels of the email button.
- **Point 2.** The name is in the answer of the API for everybody who may make an invoice, as the brief says ("each entry carries"); the web page shows it only to a person who may see the time of others. The AI tool `manage_invoices` passes the same answer on, so it has `isApproved` and the name too. See "Decisions".
- **Point 3.** "Set rate" on the ticket page now opens a new tab, opens the entry itself and stands only for a person who may set the rate; others read who can. That is how the shared list works.
- **Point 4.** The link to the draft is the one that stood in the dialog already, directly above the advice.
- After the review: the ticket dialog got the same height limit and scrolling as the dialog of the invoices page, since it holds more text now.
- `translationCoverage.test.ts`: the count of `tickets.json` is one lower in six languages, since `missingRateEntry` is gone.
- `apps/web/src/lib/__tests__/no-bare-hash-anchor.test.ts`: its entry for `TicketInvoiceAction.tsx` is out, since the test refuses an entry that nothing needs any more.

## Checks

| Check | Result |
|---|---|
| Web: all of `components/billing`, `components/tickets`, `lib/i18n`, and every web test that reads the source from disk | 454 files ran, 453 green; the one red (`no-bare-hash-anchor`, an entry no longer needed) is fixed and green |
| Web again after the last edits: the `Ticket*` and `InvoicesPage*` tests and the `no-*` guards | 83 of 83 files |
| API unit tests: invoices, billing, Stripe, time entries, contracts, quotes, their routes, and every API test that reads the source from disk | 832 files ran, 829 green, three red, none from this branch (below). `src/services` has 2393 test files at its top level; not all of them ran |
| Integration tests on Postgres 16 that reach the invoice service, the gathering or the Stripe connection | 95 of 95 files, 1367 tests |
| RLS coverage contract | 1 of 1 file, 117 tests |
| `npx astro check` | 7099 files, 0 errors, 0 warnings |
| `pnpm pre-pr` | run once: 72 of 73 steps passed; the API type check was killed (SIGKILL, probably out of memory) |
| `tsc --build apps/api/tsconfig.tests.json`, the same type check run alone | found one error in a test fixture of this branch; fixed, then passed. `pre-pr` as a whole was not run again after that |

The three red API files:
- `mcpGuidancePromptTools.test.ts` and `quotePdf.classicRegression.test.ts`, one test each: the same two tests are red on the base branch on this machine.
- `config/validate.test.ts`: an environment variable of this session (`ANTHROPIC_BASE_URL`) made it red; without it 932 of 932 tests pass.

The full API suite and CI did not run on this branch. The local test database is removed.

**Seen red first**, each for the reason named in its point:
- 1: unit tests of the gathering and of the answer, the integration tests (from an organization and from a ticket) and the page test ("may not set the rate of their own entry once it is approved").
- 2: the same suites for the name, and the page test "stands in the line of each entry". Its sibling "is not said to anybody else" could not be red before, as nothing showed a name.
- 3: three tests of the ticket page (entry in the address, new tab, who can set the rate).
- 4: the ticket test of a draft made without some entries. The opposite case (no draft) guards the old advice and was green.
- 5: the integration test with a failing query inside the request: "current transaction is aborted", the invoice did not load.
- After the review: `invoiceService.siteScope.test.ts`, whose mock lacked the new helper.

**One reviewer** read the finished difference: six findings. Two are fixed (the mock, the height of the ticket dialog); the other four are in "Deviations", "Decisions" and "Lines for files of others".

## To look at in a browser

Nothing was looked at in a browser. Data for all steps: an organization with a ticket; on the ticket one part with a price, and three finished billable time entries without an hourly rate: A of technician 1, not approved; B of technician 1, approved; C of technician 2.

1. As an administrator, open the ticket and press **Create invoice**. The dialog lists A, B and C, each with its technician, day and hours, and "Set rate" on all three. The advice says to delete the draft or to issue it; **Open the draft** opens the draft with the part alone.
2. In that dialog, press "Set rate" of B: a new tab opens the timesheet of technician 1 in the right week with the entry; the dialog is still there in the first tab.
3. As technician 1, with the rights to write invoices and to manage billing for time entries but no administrator: the same. "Set rate" stands for A alone, no names, and below the list who can set the rates.
4. The same ticket without the part (delete the draft first): no draft is made, and the advice is to set a rate and create the invoice again.
5. **Service & Billing → Invoices → New invoice → Assemble from work** for the organization, as the administrator and as technician 1: the same names and the same "Set rate" as in 1 and 3.
6. Steps 1 and 3 at a width of 320 px and on a phone held sideways, in German: the dialog scrolls, **Close** can be reached, a long description and name wrap.
7. Step 1 with the keyboard alone and with a screen reader: the focus goes into the list, each link names its entry, Escape closes the dialog and the focus returns to **Create invoice**.
8. Send window of an invoice with an amount due, Stripe connected, and the read of the connection made to fail (for example by making `getConnection` throw in a local build): no suggestion to connect Stripe.

## Decisions for the owner

1. **Leave the name out of the API answer for a person who may not see the time of others?** Today only the page hides it. Recommendation: yes, as a small follow-up: `invoiceActorFrom` in `routes/invoices/invoices.ts` would have to say whether the person may see all time, and `finishAssembly` would drop the name. The id of the technician was in the answer before.
2. **Advice after "Assemble in …".** With work in two currencies, a person can make a draft in each from the same dialog. The advice and the link then mean the newer draft; "create the invoice again" uses the organization's currency and would make a second draft of the first one's work. Issuing refuses work that is billed already. Recommendation: leave it until somebody meets it; otherwise name the currency of the draft in the advice.
3. **A click beside the ticket dialog closes it, and the list is gone.** The invoices page prevents that (`dismissOnBackdrop={false}`). Recommendation: do the same on the ticket page; it is one attribute, left out as it was not asked for.

## Lines for files of others

- `apps/web/src/components/billing/InvoiceDetail.tsx`, about 944: the hint to connect Stripe also shows when the connection could not be read. In place of `{canRecordPayment && !stripeConnected && (`:
  ```tsx
  {canRecordPayment && !stripeConnected && detail.stripeConnected !== null && (
  ```
- `apps/api/src/routes/quotes/quotes.ts`, about 248: the same trap as in point 5, by reading and not tried: a failed query fails the whole quote before its `null` is sent. `withDbTransaction` is imported there already:
  ```ts
  try { conn = await withDbTransaction(() => getConnection(detail.quote.partnerId)); } catch { conn = undefined; }
  ```
- `apps/api/src/services/invoiceService.ts`, about 1061 (outside the two places that are mine), also by reading:
  ```ts
  const accountingSync = await withDbTransactionIfHeld(() => getInvoiceAccountingSync(invoiceId, inv.partnerId, actor.partnerWide === true)).catch(() => null);
  ```
- `features/invoices.mdx`, if you want it exact: a person who may not connect Stripe is told in the dialog to ask an administrator, and a person who may not set a rate sees who can in place of the link.
- In Spanish, French and Italian, `tickets.json` and `billing.json` use two different words for "time entry", which now stand in one dialog. Only worth a pass over the glossary.

## Release note

When an invoice leaves out time entries because they have no hourly rate, the list now names the technician of each entry for administrators, and offers **Set rate** only to people who may change that entry. The ticket page shows the same list and, once a draft exists, says how to bill the rest without making the same draft twice. An invoice no longer fails to load, and its send window no longer suggests connecting Stripe, when the Stripe connection cannot be read.

## Pull request text

fix(billing): an invoice from a ticket names the work it left out, and who can set the rate

An invoice made from work leaves out time entries without an hourly rate and lists them. The list offered "Set rate" to people whose change was then refused, did not say whose work it was, and existed twice.

- Each left out entry in the answer of `POST /orgs/:orgId/invoices/assemble` and `POST /tickets/:ticketId/invoice` carries `isApproved` and `technicianName`.
- "Set rate" follows the rule of `PATCH /time-entries/:id`: whoever may change every entry, or the technician of an entry that is not approved. An older API without the field behaves as before.
- The name stands in the line for a person who may see the time of others, as in the time list.
- The ticket page uses the shared `MissingRateList`; its own copy and three keys are gone.
- Once a draft exists, the ticket page advises to delete it and create the invoice again, or to issue it and create a second invoice for the rest.
- `getInvoice` answers `stripeConnected: null` when the connection could not be read. The read runs in a savepoint; before, a failed query failed the whole invoice.
- The invoice documentation says what the email link does and what happens to work without a rate.

Which entries are on an invoice and what it charges is unchanged. No migration, no new setting.

**Tests:** unit, page and integration tests for both ways to make an invoice, and for a failed read of the Stripe connection on real Postgres.

Refs #14905
