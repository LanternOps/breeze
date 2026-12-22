# Handoff: pull request 15012, second round

Branch `fix/billing-failed-reads`, pull request https://github.com/LanternOps/breeze/pull/15012. Not merged, nothing closed.

## Verdict per point

1. **Right, fixed first and alone.** The choice of the "Billed devices" box now goes into `issueInvoice` and is written on the locked row together with the issue. A refused issue stores nothing. An invoice that is already issued still answers 409.
2. **Right, fixed.** Publish is off, with the reason, while the template could not be read again.
3. **Right, fixed.**
   - Invoice: Issue, Issue & send and Send / Re-send are held on an old page, with the reason. Quote: Send, Send now, Re-send and Accept on behalf. An open message is held too, with Retry in the dialog.
   - A quote whose customer was changed stays "saving" until the re-read ended, so a Send pressed in between is addressed to the new customer.
   - After a send without an answer the page reads first. If the document turns out to be sent, the message is closed and the user is told.
   - The invoice page has no control that changes the customer; there the point is the second send.
4. **Right, fixed for the whole page.** `runAction` now announces a failed action, and the notice takes "your change went through" back, whichever control was refused. A poll or a Retry changes nothing about it.
5. **Right, both fixed.** Autopay: only the read that started last counts, and none from before a send. Quote line form: site and device group are reset with the customer.

Found on the way: five texts of the first round chose their translation key inside `t()`, which the key-usage check refuses. Fixed.

## The pattern of point 1 elsewhere

Read in the invoice, quote and contract routes (code reading, no test per route). `POST /invoices/:id/send` was the only route that waited for itself.

Three places start other work before the request's transaction is committed. Nothing hangs, but the other side may read the former state. Not changed here; `runAfterDbContextCommit` looks like the fix.

- Cancel a contract: the event is queued before the commit, so the worker may still see an active contract and skip it.
- Decline a quote (on behalf, and from the portal): the notice reads the quote on another connection, so the reason may be missing, and it goes out even if the request is rolled back.
- Reset an invoice link: the PDF render is queued before the commit, so it may be drawn with the former link.

Looked at and fine: issue, bulk issue, void, payments, resend, public link, quote send / resend / accept / schedule, contract generate, autopay.

## Seen red

- Point 1, through the route on a real Postgres with the request's own transaction: 6 of 7 cases got no answer on the code before; the 409 case passed. 7 of 7 after.
- Points 2 to 5: 16 new cases failed on the code before, all pass after. Two more (the open quote message) and the `runAction` cases were written with the change and not seen red.

## Checks

| Suite | Result |
|---|---|
| Invoice integration files, real Postgres | 33 files, 402 passed |
| API unit: invoices, billing tools, quote accept, contract worker | 49 files, 1148 passed |
| API contract tests, 4 shards | 284 files, 9464 passed, 3 skipped |
| `billing/quotes` | 764 passed |
| other billing with `shared` | 795 passed |
| `contracts`, `catalog`, `components/shared`, `src/locales` | 1780 passed |
| `src/lib/__tests__` | 788 passed, 1 todo |
| rest of `src/lib` | 3143 passed, and the i18n checks |

`pnpm pre-pr`: 59 checks passed (eslint for api and web, typecheck of web and shared among them), 1 failed: the API typecheck was stopped for lack of memory. Its source half passes on its own; the half over the API tests is left to CI.

`origin/main` was merged twice, the last time after `pre-pr` and the suites. After that merge only the i18n checks, `src/locales`, the two failed-read files and the API source typecheck ran again, all green.

## Not verified

- No page was opened in a browser.
- The whole API unit, web and integration suites are left to CI.
- The translations were not read by a native speaker.

## Decisions for the owner

- Undo stays available on an old page; Send now does not.
- A re-send without an answer cannot be told from one that was never sent (a re-send stores nothing), so the user may send it again.
- Whether to fix the three early starts above in a pull request of their own.
