# Handoff: the customer portal, an old link and a slow payment lead somewhere

Branch `fix/portal-documents-by-link`, head `98a3960f36`, from `origin/main` at `e9c57f19c6`. No pull request is open.

| Point | Result |
|---|---|
| P9 Links that no longer work | **Fixed now.** Proposal, agreement and invoice by link show title, reason and next step. Short failures get "Try again". A declined or expired proposal opened again says whom to ask. For the proposal, one failure still needs a line in a file of others (line 1 below). |
| P11 Paid, but the page cannot confirm it | **Fixed now** on both invoice pages: "Check again", no "Pay" while the payment is being confirmed, and the reason for it. |
| P19 Returning from the bank to one sentence | **Fixed now.** Title, reason and a button back to the invoice. |

## What a customer sees now

- **A 401 (and a cut-off address, 400):** "This proposal/agreement/invoice link doesn't work", it may have expired or be incomplete, ask the company that sent it. Unknown and expired links get the same words because the server answers both the same.
- **A 404 or 410:** "no longer available" and whom to ask. Agreements use the company's name where the server sends it (withdrawn, expired).
- **No answer, 429, 5xx:** "We couldn't open this …" with "Try again". Never called expired.
- **Back from the payment page, not confirmed:** no "Pay", the reason, "Check again", the time of the last check. After a check without a result: how to pay if the payment was never finished, and whom to contact.
- **A cancelled payment** comes back without a flag in the address and offers "Pay" as before.

## Deviations

1. **P19 no longer says "You can pay it by card."** The server also withdraws the bank offer when the invoice is paid, a payment is under way or the payment service is not ready. The page says "Open the invoice to see its status and how to pay." The sentence inside the invoice page's own payment panel is unchanged.
2. **P19 was wider than described.** In the usual case (the server sends no bank offer on return) the customer did not see the sentence in the finding but "Open the invoice to continue … We couldn't pick up where you left off". That case now shows the same new state.
3. **A payment that the page cannot call failed.** The server answers "not settled" alike for waiting, failed and unreadable payments. "Pay" therefore does not come back by itself. The page tells the customer to open the invoice again from the email or the invoice list, and that address offers "Pay". See decision 1.
4. **The public invoice page adds `&before=<amount paid on arrival>` to its own address** after a return. Only so can it tell, also after a reload, that a deposit has arrived and that "Pay" for the rest may be shown.
5. **The signed-in page reads the invoice once more after "settled".** The server also says "settled" of a charge that it could not book. Before, the page then offered "Pay" again for money already taken. Now it stays on "still confirming" when nothing at all is booked on the invoice.
6. **The second red message on a failed confirmation is gone** ("Could not confirm payment. Please try again." read as "pay again").
7. **The expired proposal opened again** also gets a notice, not only the declined one; the replaced one got a title.
8. The unused `error` property of `PublicInvoiceView` was removed.
9. The handoff branch was first pushed late, when the code was finished. The work branch was pushed after each part.

## Checks

- All tests of `apps/portal`: 163 of 163 files, 1887 of 1887 tests passed (160 files and 1827 tests before).
- `npx astro check` in `apps/portal`: 362 files, 0 errors, 0 warnings.
- `pnpm pre-pr`: 60 passed, 0 failed, 0 skipped (run before the last commit, which only removed two lint comments; the tests and type check above ran after it). It type checks the portal but does not lint it.
- ESLint on the 12 changed files, run by hand: no findings.
- API and integration tests: not run, no route or service changed.
- One reviewer read the difference, one round. Fixed: deposit wording, a charge that is not booked, the card sentence, the lost keyboard focus, a check that stopped when one of two questions failed. Two findings need files of others (lines 1 and 2).

**Seen red before the change:** 52 tests for the three points, then 9 for the review findings. Reasons seen: no title, no "Try again", "Pay" still there beside the unconfirmed payment, "Please pay it below" during confirmation, no link on the bank page, focus lost.

**Seen in a browser** (development server, made-up API answers, 360 and 1280 px): all proposal, agreement and invoice link states, both invoice pages before and after "Check again", a deposit that arrives, the bank page. No sideways scrolling and no script errors. "Try again" and "Check again" were also used by keyboard.

## To look at in a browser

1. A real card payment in test mode from the signed-in page, once with the settle call delayed or failing. Data: an open invoice, a connected test payment account.
2. The same from the emailed link, with a deposit invoice, so that the deposit arrives while the page waits. Data: an invoice with a deposit, its link.
3. Cancel on the payment page, from both pages: "Pay" is offered. Data: an open invoice.
4. Return from a real bank connection after bank payments were switched off for the company. Data: an invoice with a bank offer.
5. The new states with a screen reader and in dark mode. Data: an expired link, an address with `?pending=1`.

## Decisions for the owner

1. **Should the server say why a payment is not settled (waiting, failed, could not be read)?** Then "Pay" can come back by itself after a failed payment. *Recommendation: yes, as a small API change; until then the present wording is the safe one.*
2. **After a deposit paid by link the page opens with `?paid=1` and offers no "Pay" for the rest** (as before this branch; the page now says how to pay it). *Recommendation: decide together with 1. The server then knows that the payment is booked, and the rest can be offered at once.*
3. **Name the company on an expired link?** Needs the API, and would tell a holder of an old address who sent it. *Recommendation: leave it.*

## Lines for files of others

1. `apps/portal/src/pages/quote/[token].astro`. Without it a cut-off address (400) gets "Try again" instead of "doesn't work", and an accepted proposal whose payment step fails for a moment reads as a dead link. Replace the `accepted` and `error` constants with:

   ```ts
   const paymentResponse = response.statusCode === 401 || initial?.quote.status === 'converted'
     ? await portalApi.getPublicQuotePayment(token!, buildServerApiConfig(Astro.request))
     : null;
   const accepted = paymentResponse?.data?.data ?? null;
   // A spent link answers 401; if its payment step then fails, that failure is the reason.
   const failed = response.statusCode === 401 && paymentResponse && !accepted ? paymentResponse : response;
   const error = failed.statusCode === 401 || supersededBranding ? undefined : failed.error;
   ```

   and add `statusCode={failed.statusCode}` to `<PublicQuoteView … />`.

2. `apps/portal/src/pages/invoices/[id].astro`. Without it "Pay" is in the page for the moment before the script starts. Add to `<InvoiceDetailView … />`:

   ```astro
   returned={Astro.url.searchParams.get('paid') === '1'}
   ```

3. `apps/docs/src/content/docs/features/portal.mdx`, after the steps of "Paying an Invoice":

   > If the payment takes a moment to confirm, the invoice page says so, hides the **Pay** button so that nobody pays twice, and offers **Check again**. A customer who left the payment page without paying can open the invoice again and pay.

## Release note

Customer portal: links to proposals, agreements and invoices that no longer work now say why and whom to ask, and a short failure offers "Try again". While a payment is still being confirmed, the invoice page hides "Pay", explains why and offers "Check again". Customers returning from their bank when bank payment is no longer available get a way back to the invoice.

## Pull request text

fix(portal): old document links and unconfirmed payments lead somewhere

Refs #14905

Customers who opened an old proposal, agreement or invoice link got one red sentence. Customers who had paid, but whose payment was not confirmed yet, got "Refresh shortly", on the signed-in page beside an active Pay button. Customers returning from their bank to an invoice without bank payment got one sentence and no link.

**Links.** The three public document pages use `StatePanel`: title, reason, next step. 401 reads the same for unknown and expired links, because the API answers them the same. Network failures, 429 and 5xx offer "Try again" and are never called expired. Reopened declined and expired proposals say whom to ask.

**Payment confirmation.** Both invoice pages hide Pay while the payment is unconfirmed, say why, and offer "Check again". The signed-in page repeats the idempotent settle call and reads the invoice. After the server reports "settled", it no longer reopens Pay when nothing at all is booked on the invoice. The public page reads the invoice and keeps the amount paid on arrival in its address (`before`), so that a deposit is recognised after a reload too. A cancelled checkout offers Pay as before. After a deposit paid by link, an automatic payment of the rest stays announced.

**Bank return.** The "not available" state has a title and a button back to the invoice, also when the API withdraws the offer entirely.

What is charged, how often, and the checkout addresses are unchanged. No new settings.

**Tests.** All 163 portal test files pass (1903 tests), `astro check` has no errors. New: `PublicQuoteView.link`, `PublicInvoiceView.return`, `InvoiceDetailView.return`; extended: agreement, superseded proposal, bank payment.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

## Round 2

Only `PublicInvoiceView.tsx` and `PublicInvoiceView.return.test.tsx` changed. Where the sections above say otherwise, this one counts.

1. **No way to pay twice.** While a payment by link is being confirmed the page says "This can take up to 15 minutes." After a check the part about something that is still left to pay is gone. The last sentence is now "Only if you did not finish paying: open the invoice again from your email and pay it there."; whom to contact stands before it.
2. **Automatic payment after a deposit.** Back with `?paid=1` and an amount booked, the page shows the automatic payment again ("will be paid automatically on …") and "It is on your invoice now." "To pay the rest, open the invoice again from your email." shows only when no automatic payment is planned or under way.

**Deviation in point 2.** `autopayStatus` is passed on only when the customer has nothing to do: planned, date still to come, bank account being verified, another attempt planned, being collected, or received and being applied. For skipped, failed, refunded, not included, on hold, a payment method that can't be used, and a payment that the customer must confirm, it stays away and "To pay the rest …" shows. Those texts say "Please pay it below" or "You can pay it now", and this return has no Pay button.

**Left as it is**
- With another attempt planned, the text also says "or you can pay now", without a button on this return. The sentence is in the shared payment panel, which is not mine.
- The signed-in page (`InvoiceDetailView.tsx`) still says "This usually takes a minute or two". Its "Check again" asks the server to settle the payment, not only to read the invoice. *Recommendation: use the 15 minutes there too if the 10-minute job can also be the one that books those payments.*

**Pull request text** (changed above): "when nothing at all is booked on the invoice", no link to the session, one sentence for point 2, the new number of tests.

**Checks**
- Red before the change: 8 tests (1 for point 1, 7 for point 2). 16 tests are new.
- All tests of `apps/portal`: 163 of 163 files, 1903 of 1903 tests passed.
- `npx astro check`: 362 files, 0 errors, 0 warnings.
- `pnpm pre-pr`: 60 passed, 0 failed, 0 skipped, on the pushed commit.
- ESLint on the two changed files: no findings.
- Not looked at in a browser this round; API and integration tests not run (no route or service changed).
