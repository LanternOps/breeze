# Handoff: the customer portal, accepted proposals and typed text

Branch: `fix/portal-proposals-and-drafts` (pushed, no pull request opened)

| Point | Result |
|---|---|
| P2. A monthly proposal promises an invoice that cannot be opened | **Fixed now.** The answer of the acceptance carries `invoiceIssued`. When it is false, the page says "Accepted. Your service starts as agreed; the first invoice follows.", with no link and no payment button. With a deposit or one-time lines it is as before. |
| P4. A long ticket is lost when the session has expired | **Fixed now, except for one line in a file of others.** The text is kept, and a 401 in the browser takes the page along as `/login?next=%2Ftickets%2Fnew`, with the part after `#` (round 2). The removal at sign-out needs the line under "Lines for files of others", 1. |
| P5. The signing form is offered to people who may not sign | **Fixed now.** The page's data carry `canAccept`, from the same function that accept and decline ask. Without permission, or when the proposal has expired, the page explains this and names the provider's contact instead of showing the form. |

## Deviations

1. **Refused answers.** When accept or decline is refused (403, 409, 410) or its answer is lost (no status, or 500 and above; round 2), the page reads the proposal again and shows its real state: accepted, declined, expired, replaced, or not for this person. The brief asks to look at every way an acceptance can end. Before, a form stayed there that could only fail again.
2. **Keyboard.** When the form disappears after the person's own answer, the focus moves to the outcome. It does not move on a page that merely opens.
3. **Nobody is named to a non-recipient.** The proposal page does not show its recipients today, so the text is "Only the person this proposal was sent to can accept or decline it."
4. **How the ticket draft is kept.** One entry in the tab's `sessionStorage`, with person, company and time. The owner comes from the session (`/portal/profile`), not from the profile cached in the browser. It ends 24 hours after the last change, and goes after sending and on Cancel. A different person who opens the form in that tab removes it.
5. **401 on a page outside the signed-in area** goes to plain `/login`, as before: such an address can hold a token.
6. **Other test files touched:** `quotes.customerDocumentPin.test.ts` (the new field in its list), `portalQuotes.integration.test.ts`, and the new files `QuoteDetailView.acceptOutcome.test.tsx`, `NewTicketForm.draft.test.tsx`, `api.sessionExpired.test.ts`.

Known and left:

- The stored status becomes "expired" in a sweep every 15 minutes. Until then the form is still offered, the acceptance is refused with 410, and the page turns into the expired notice.
- If a request type was withdrawn while its draft waited, the draft is not shown.
- After a reload, an accepted proposal with only monthly lines says "This proposal has been accepted." with the link "View your invoices" to the list. The link works; the page's data do not say whether an invoice was issued.
- The kept text lives in one tab. Signing in again in another tab does not show it there.

One private note for the orchestrator: `TicketDetails.tsx`

## Checks

| Check | Result |
|---|---|
| All tests of `apps/portal` | 163 files of 163, 1868 tests passed |
| `npx astro check` in `apps/portal` | 362 files: 0 errors, 0 warnings, 32 hints |
| API unit tests of the portal routes, the public quote routes and the quote accept and lifecycle services | 76 files of the 76 selected, 1580 tests passed |
| Integration tests on a real database: `portalQuotes`, `portalQuotePay`, `quoteAccept`, `quotes-rls` | 4 files of the 4 selected, 32 tests passed |
| `pnpm pre-pr` | 62 passed, 0 failed, 0 skipped |

The API and integration tests ran before the last commit, which changes only files of the portal. The rest of the API and integration suites did not run here.

## Seen red first

- API unit tests: 6 of 50 failed, for the missing `canAccept` and `invoiceIssued`.
- Portal: 20 of 34 tests in 3 files failed, for the missing texts, notices, draft and `next`.
- After the review: 8 of 34 tests in 2 files failed, one for each corrected behaviour.
- Three tests in `api.sessionExpired.test.ts` also pass without the change. They guard what must stay (sign-in page, token pages, calls without redirect).

**Review:** one reviewer, one round, 8 findings. Six are fixed: a late answer over an opened request type, Cancel undone by a late answer, one failed profile call switching the keeping off, the day limit restarting at each visit, no link to a replacement, lost keyboard focus. Two are handed over: the 15-minute sweep (above) and the list of places for `next` (done by another package since). The reviewer did not read the corrections again.

**Seen in the browser** with made-up answers of the API, at 360 and 1280 px, without sideways scrolling: expired proposal; proposal of a colleague; acceptance with the keyboard, without and with an issued invoice; ticket sent with a dead session, sign-in, return to the form with title, text and priority, sending, draft gone.

## To look at in a browser

The pages above were seen only against made-up answers. With the real API:

1. Accept a proposal that has only monthly lines. Data: a sent proposal with one monthly line, and a portal login with an address it was sent to. Expect the new sentence and no link.
2. Accept a proposal with a one-time line or a deposit. Data: the same, plus a one-time line and online payment connected. Expect "Your invoice is ready.", a payment button that opens the checkout, and a link that opens the invoice.
3. Open a proposal as a colleague. Data: a second login of the same company whose address is not a recipient. Expect no form and the provider's contact.
4. Open an expired proposal. Data: a sent proposal whose end date has passed, after the sweep has run. Then once more within 15 minutes of the end: accept, and expect the expired notice in place of the form.
5. Keep a proposal open in two tabs, accept in one, then decline in the other. Data: one sent proposal. Expect the accepted state in both.
6. Write a ticket, end the session on the server, send. Data: one login; delete its session, do not use "Sign out". Expect sign-in, then the form with the text.
7. The same with a request type. Data: a published request type with a text field, a choice and a checkbox. Not seen in the browser at all; covered by unit tests only.
8. Steps 1, 3 and 6 with a screen reader: the outcome is read once, and the focus is on it. Not checked with a real screen reader.

## Decisions for the owner

1. **May a page say who the recipients are?** Now it says "the person this proposal was sent to". **Recommendation:** leave it; the provider's contact is the next step that always works.
2. **Should the page treat a proposal as expired from its end date, not from the sweep?** That needs the existing `isQuoteExpired` in the page's data. **Recommendation:** yes, as a small separate change; until then the 410 is turned into the right notice.
3. **Is one day right for the ticket draft?** It equals the life of a session. **Recommendation:** keep it.

## Lines for files of others

1. `apps/portal/src/layouts/PortalLayout.astro`, in the click handler of the sign-out button, directly after `btn.disabled = true;`:

   ```ts
   // The unsent ticket (NewTicketForm) belongs to the person who is leaving.
   try { sessionStorage.removeItem('portal:new-ticket-draft'); } catch { /* storage unavailable */ }
   ```

   Without it the text stays in the tab's storage after sign-out until the tab closes or somebody opens the form there: another person, or anyone after a day, removes it; the same person sees it again.

2. No longer needed: the line for `ALLOWED_PREFIXES` in `apps/portal/src/lib/nextPath.ts`.

3. `apps/docs/src/content/docs/features/quotes.mdx`, in the aside "Who can accept a quote from the customer portal", after its first paragraph:

   ```md
     The portal does not offer the signing form to them. It says that only the person the quote was sent to can accept or decline it, and shows your support email. An expired quote also shows your support email instead of the form.

     When a customer accepts a quote that has only recurring lines, the portal says that the service starts as agreed and the first invoice follows. No invoice is issued at that point, so there is no link to one.
   ```

4. `apps/docs/src/content/docs/features/portal.mdx`, under "Creating a Ticket", after the steps:

   ```md
   If the customer's session ends while they are writing, the portal keeps the text in that browser tab for up to a day and returns them to the form after they sign in. The text is removed when the ticket is sent, on **Cancel**, and at sign-out.
   ```

   "and at sign-out" is true only together with line 1.

## Release note

**Customer portal**

- After accepting a proposal that has only monthly or yearly lines, customers read that the service starts as agreed and the first invoice follows, instead of getting a link to an invoice they cannot open.
- A person a proposal was not sent to no longer gets a signing form that is refused afterwards. The page says who can accept and whom to ask. An expired proposal also says whom to ask.
- When the connection drops while a customer accepts or declines a proposal, the page looks up what was stored and shows it. If it cannot tell, it says so and asks the customer to reload before trying again.
- A proposal that was replaced while the page was open leads to the new version instead of showing an error.
- A new ticket is no longer lost when the session has expired. After signing in, customers return to the form with their text.
- When the session ends on an open page, customers return to the same place in it after signing in, for example to page 3 of a list.

## Pull request text

**Title:** `fix(portal): say what became of a proposal and who may accept it, and keep an unsent ticket and its place`

**Body:**

## Summary

- Accepting a proposal with only recurring lines says "Accepted. Your service starts as agreed; the first invoice follows." and links no invoice. The accept answer now carries `invoiceIssued`.
- The proposal page carries `canAccept`, from the same function that accept and decline ask; the rule is unchanged. A person who may not accept, and anyone on an expired proposal, reads why and whom to contact instead of getting the form.
- An accept or decline that is refused, or whose answer is lost (no status, or 500 and above), re-reads the proposal and shows its current state. When a lost answer cannot be settled: "We couldn't confirm your answer. Reload this page before you try again." A replaced proposal leads to the new one, without an error.
- An unsent ticket is kept in the tab for its author and company for up to a day. A 401 in the browser goes to `/login?next=…`, the form the server already writes, with the part after `#` in it.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way. The two new API fields are additive, and the portal treats their absence as before.

**Blast radius:** the customer portal's proposal page, new ticket form, and the redirect to sign-in from every signed-in page.

## Type of Change

- [x] Bug fix

## Testing

- [x] Existing tests pass
- [x] Added new tests: portal unit tests, API route tests, and integration tests through the real routes and RLS (issued and not issued invoice; recipient and colleague)
- [x] Manual testing: in a browser at 360 and 1280 px against made-up API answers

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MhmrJUB45NuyrbnFS2

## Round 2

| Point | Result |
|---|---|
| 1. A lost answer hides an acceptance that went through | **Fixed.** Without a status, or with 500 and above, the page reads the proposal again, for accept and decline. An answered proposal shows its state. Still open, or the read fails: "We couldn't confirm your answer. Reload this page before you try again." |
| 2. A proposal replaced while it is open | **Fixed.** No error is shown. The notice "This proposal has been replaced by a newer version." gets the focus, with its link. |
| 3. The part after `#` is lost when the session ends on an open page | **Fixed.** It is in `next`, encoded once together with the path and the query: `/login?next=%2Finvoices%23page%3D3`. |

Details worth knowing:

1. **A part after `#` can cost the page too.** `safeNextPath` decodes once more and refuses the whole `next` when it then finds a space or a control character, such as `#q=two%20words`. `parsePlace` on `fix/portal-sign-in-keeps-the-place` starts with the same check. So `goToSignIn` asks `safeNextPath` first and leaves out a part after `#` that it would refuse; the page itself is kept.
2. **The landing page `/quotes`** still goes to plain `/login`, but with a part after `#` it is taken along: otherwise a page of the proposals list would be lost.
3. **A refusal with the code `QUOTE_SUPERSEDED`** shows the replaced notice also when the second read fails; then without the link.
4. After a lost answer that turns out to be an acceptance, the page says "This proposal has been accepted." with "View your invoices". The data of the page do not say whether an invoice was issued.

**Seen red first:** 17 of 39 tests in 2 files: 4 for the part after `#`, 6 for a stored answer behind a lost one, 5 for a lost answer that cannot be settled, 2 for the replaced proposal. The old test "second attempt after a lost answer" is replaced by these. The test that leaves out a refused part after `#` passed before the change as well: it guards the page.

**Checks**

| Check | Result |
|---|---|
| All tests of `apps/portal` | 163 files of 163, 1884 tests passed |
| `npx astro check` in `apps/portal` | 362 files: 0 errors, 0 warnings, 32 hints |
| `pnpm pre-pr` | 62 passed, 0 failed, 0 skipped |

The API did not change in this round, so its tests were not repeated beyond `pnpm pre-pr`. No second reviewer read this round.

**Seen in the browser** with made-up answers, at 360 and 1280 px: an acceptance stored behind a 504; a 504 with the proposal still open; a decline of a replaced proposal (focus on the notice, no alert, in view); a ticket sent from `/tickets/new#page=3` with a dead session, back at the same address after signing in.

**To look at in a browser, in addition:**

9. Part after `#`, together with the packages that add `#page=` to the lists and the new sign-in page. Data: more than two pages of invoices and one login. Open page 3, delete the session on the server, choose Next, sign in. Expect page 3.
10. Lost answer with the real API. Data: one sent proposal. Cut the connection after the request has left the browser, restore it. Expect the accepted state or the sentence about reloading, never "Network error".

**Changed in the sections above:** the table (P4), deviation 1, lines for files of others 2, the release note, and the title and text of the pull request.
