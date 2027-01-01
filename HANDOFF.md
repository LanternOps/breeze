# Handoff: the customer portal, the ends of eight packages joined

Branch: `fix/portal-clean-up`, from `origin/fix/portal-joined-1`. No pull request opened.

| Point | Result | In short |
|---|---|---|
| 1 plain words | fixed now | "Recovery score", "82 of 100"; the line in the request says "granted" or "declined"; the documentation says "declined". **The empty badge in `TicketList.tsx` was fixed already:** `TicketSlaBadge` draws nothing without a label. |
| 2 sign-in | fixed now | The four links behind the "Request access" email keep the place. The line for `lib/session.ts` is not taken, as decided. |
| 3 documents by link | fixed now | `quote/[token].astro` hands over the status code of the answer that failed, `invoices/[id].astro` the return from a payment. |
| 4 trust page | fixed now | The refusal for the provider's own page has the code `PORTAL_TRUST_PAGE_PROVIDER_ONLY`. The portal reads codes and has a sentence for each of the two refusals. |
| 5 lists | fixed now | Our own sentence for the support time, lists read past the browser's cache, headings for the two lists without one. |
| 6 draft at sign-out | fixed now | Removed when the button is pressed, and once more just before the page leaves (see deviation 5). |
| 7 list of proposals | fixed now | Pages of 100, the real total, a fixed order, `#page=2` like the other lists. |
| 8 order by name | fixed now | Devices, equipment and the CSV export share one order: the name shown, then the id. |
| 9 open proposals on the dashboard | fixed now | Counts what was sent to the person who is signed in, by the function that the proposal page, accept and decline ask. |
| 10 suite of the approval mails | fixed now | The line is in. |

## The whole portal, read once

Fixed, because small and clear:

- **One name for the same people.** Sign-in, access requests, approvals, proposals and the "account disabled" page said "your IT provider", "your service provider" or "your provider". They now say "your IT team", as the lists do.
- **An older shared part.** Documents, Security, Backups, Network, Service and the trust page drew a red notice without a next step when they could not be loaded. They now use `LoadFailed`, with "Try again". Backups and Network also lost their title in that case.
- **The foot of the proposals** said "3 proposals awaiting your review", also to a colleague who cannot answer them. It says "3 proposals waiting for an answer".
- **The CSV of the devices** left the name empty for a device whose display name is an empty text. It now has the hostname, as the lists do.
- `DESIGN.md` names `LoadFailed` and `Pager`.

Seen, not changed:

1. **"Ticket" and "request" are mixed.** The form says "New ticket" and "Submit ticket", the list "No tickets"; the page of a request and the approvals say "request".
2. **"Your provider"** stays in the trust page editor, and **"your service provider"** on the pages about payments and automatic payment.
3. **`NetworkAssetTable.tsx`** has its own paging (50 rows) and a notice without "Try again". `usePagedList`, `Pager` and `LoadFailed` do the same.
4. **The dashboard that could not be loaded** (`DashboardUnavailable` in `DashboardTiles.tsx`) and the service history have a notice of their own; the dashboard's has no "Try again".
5. `logout` in `lib/auth.ts:189` has no caller.
6. The Hardware Lifecycle page on its own goes from a first-level to a third-level heading.

## Deviations

1. **The resolution note is not in the pull request text.** Seven of the eight packages are in the difference to `main`. The eighth, the note of a resolved request, is on `main` already.
2. **Point 7: `page` and `limit`, not `offset`.** The other lists of the portal take those two, and the offset follows from them. Without a limit the answer has 50 rows, with one at most 100.
3. **Point 9 needed two files that it does not name:** `A/routes/portal/dashboard.ts` hands over the email address of the person, and the rule moved into a small file of its own, `A/services/portal/quoteRecipient.ts`. The staff preview of the portal still counts all open proposals; its file is not on my list, the line is below.
4. **Point 8:** the order is in `A/services/portal/deviceNameOrder.ts`, because two queries share it. Capitals make no difference, and a device with an empty display name sorts by its hostname, which is what the lists show.
5. **Point 6, one line more than asked.** The form stays open while the server answers the sign-out and could save the text again. The key is removed a second time before the page leaves. A session that ends by itself still keeps the text.
6. **Point 5:** the lists of network equipment and of approvals are read past the cache too.
7. **The whole-portal read changed files that no point names**, all in `apps/portal`: `LoginForm.tsx`, `RequestAccessForm.tsx`, `ApprovalDecisionPanel.tsx`, `QuoteDetailView.tsx`, `BackupDeviceTable.tsx`, `lib/entraSetup.ts`, `account-disabled.astro` and the index pages of Documents, Security, Backups, Network and Service.
8. The page about editing the trust page is `security/trust-center-portal-editing.mdx`, not under `features/`.
9. Lines that were stored in a request before this change still say "denied". The notices to staff keep "denied" as well.

One private note for the orchestrator: `apps/portal/src/lib/nextPath.ts`

One private note for the orchestrator: `apps/portal/src/components/portal/TicketDetails.tsx`

## Checks

| Check | Result |
|---|---|
| All tests of `apps/portal` | 176 of 176 files, 2281 of 2281 tests passed, on the last commit |
| `npx astro check` | 379 files, 0 errors, 0 warnings, 32 hints, on the last commit |
| `npx astro build` | built, on the last commit |
| API unit tests of `routes/portal`, `services/portal*`, `services/ticketApproval*`, `services/trustPage` and the approval jobs | 168 of 168 files, 3156 tests passed, on the last commit |
| API contract tests (`npx vitest run contract`) | 296 of 296 files, 9716 tests passed, 3 skipped, on the last commit |
| Integration tests of the portal and of ticket approvals, real Postgres 16 and Redis | 84 of 84 files, 856 tests passed; the run began before the fixes of the review. Of those fixes one touches the API (the name in the CSV); `portalDeviceOrder` ran again on the last commit: 3 of 3 |
| `pnpm pre-pr` | 65 passed, 0 failed, 0 skipped, on the last commit |
| Review | one reviewer, one round: 8 findings, none that blocks. Fixed: the foot of the proposals, the empty name in the CSV, the draft saved again during sign-out, a sentence each in `DESIGN.md` and about caching. Listed: the dashboard and the network list without "Try again". Three need files of others, see the lines 2 to 4 below |

The first complete run of the portal tests had 2 timeouts out of 2280 in `pagedLists.test.tsx`, while other commands ran beside it. Alone, and in the last complete run, the file passes.

Not looked at in a browser.

## Seen red first

| Point | Red before the change |
|---|---|
| 1 | 2 tests of the portal, 1 integration test |
| 2 | 1 |
| 3 | 3 |
| 4 | 2 of the portal, 3 of the API |
| 5 | 11 |
| 6 | 2, and 1 for the second removal |
| 7 | 7 of the portal; 1 integration test (200 rows allowed in place of 100) |
| 8 | 3 integration tests: the order twice, and a CSV with 250 different devices out of 260; 1 unit test for the empty name |
| 9 | 2, and 1 integration test (4 proposals counted in place of 2) |
| Foot of the proposals | 2 |

Not seen red: the tests for "your IT team" and for `LoadFailed` on the server-drawn pages were changed together with the code. They compare the source of the pages.

## To look at in a browser

One customer, one walk. At 360 px and 1280 px where a step says "both widths".

**Data to prepare**

- Customer A with every portal page switched on and a support phone and email in the portal settings; online payment connected in test mode.
- Person 1: password sign-in, billing contact, admin contact who may edit the trust page. Person 2: same customer, no role, no proposal sent to them. Person 3: billing contact without a portal account.
- More than 100 each of invoices (some paid), proposals, requests and devices that report; a few devices checked out to person 1; a hardware plan, with one computer removed after the plan was made.
- Proposals sent to person 1: one with only monthly lines, one with a one-time line and a deposit, one to decline, one past its end date, one that was replaced. One more sent to somebody else.
- Two work approvals: one with an amount and a deadline, one of which part needs another approval.
- A second customer B with Reports switched off and its dashboard off.

**Signing in**

1. Signed out, open `/approvals#<id of the request>`. Sign in with the password as person 1. Expect that request, open. The same once in Firefox and Safari, and with Microsoft and Google, once with a person who is refused. *Data: the first approval; an organization with those sign-ins.*
2. Start at the same address, take "Forgot your password?", open the link from the email in the same tab, set the password, sign in. Expect the request again. Look at the email on the way, also in Outlook: it names the customer's portal and the company, and says 1 hour. *Data: person 1, working email.*
3. Start there again, take "Request access" and open its email in the same tab. Every link on that page leads back to the request. *Data: a verified portal domain with self-registration, an address without an account.*
4. Open an invite that was used already. Expect "expired or was already used" and a link to sign in. *Data: an old invite email.*
5. Screen reader: send each of the five sign-in forms empty. The error is read, and its field is announced as invalid.

**The dashboard**

6. As person 1: the line at the top counts the open proposals sent to them. As person 2: none. Both widths, and once in dark mode. *Data: the proposals above.*
7. Follow Endpoint protection, Security score, Last backup, Service and Support. Each opens its page.
8. iPhone Safari: open the menu, tap beside it. It closes, and nothing under the finger opens. Once more with a logo and custom CSS of the customer's branding.
9. Customer B: open `/reports`. Expect Proposals with one line that the page isn't switched on; a screen reader reads it once; a reload does not show it again.

**Proposals**

10. Page through the list, reload on page 2, open a proposal there, go back. Page 2 stays, no proposal comes twice, and the foot says "on this page". Both widths. *Data: more than 100 proposals.*
11. Accept the one with only monthly lines. Expect "Your service starts as agreed; the first invoice follows." and no link to an invoice. With a screen reader the sentence is read once.
12. Accept the one with the deposit. Expect a payment button and a link that opens the invoice.
13. Keep the third one open in two tabs, accept in one, decline in the other. Expect the accepted state in both.
14. Cut the connection after the request has left the browser, then restore it. Expect the stored state, or the sentence about reloading, never "Network error". *Data: one more sent proposal.*
15. As person 2 open any proposal. Expect no form, the sentence that only the person it was sent to can answer, and the support contact.
16. Open the expired one and the replaced one, signed in and by their emailed links. Expect the reason and whom to ask, or the way to the newer one.
17. Cut the last characters off an emailed link. Expect "This proposal link doesn't work". Stop the API and open a whole link: expect "Try again". *Data: any emailed link.*

**Invoices and payment**

18. Open page 2 of Invoices, reload, go back from an invoice. Page 2 stays, and the sum says "on this page". *Data: more than 100 invoices.*
19. Stop the API, press Next, start it, press "Try again". Page 2 comes up. Then delete the session on the server and press Next: expect the sign-in page, and page 2 after it.
20. Pay an invoice with the confirmation delayed. Expect no Pay button at any moment after the return, the reason, and "Check again". Once from the signed-in page, once from the emailed link. *Data: an open invoice, test payments.*
21. Pay a deposit from the emailed link. Expect that the page sees it arrive, also after a reload. *Data: an invoice with a deposit.*
22. Press Cancel on the payment page, from both pages. Expect the Pay button.
23. Go back to Invoices and change the page. The invoice just paid is no longer owed.
24. Return from a bank connection after bank payments were switched off. Expect a title and a button back to the invoice. *Data: an invoice with a bank offer.*

**Devices and equipment**

25. Page through Devices. They are in the order of their names, and none comes twice. Download the CSV: the same order, every device once. *Data: more than 100 devices.*
26. Tab "Hardware lifecycle": click a computer that stands on page 2 of the devices. The tab Devices opens with its row marked. Press Back: the plan is there again. Then click the removed one: "We couldn't find this device in your list."
27. Equipment, as person 1: in the order of the names.
28. Network, page 2, then Invoices in the menu, then Back. Page 2 of the network list comes up. *Data: more than 50 network devices.*

**Support and approvals**

29. Write a request, delete the session on the server, send. Expect the sign-in page and then the form with the text. Once more with a request type that has a text field, a choice and a checkbox. *Data: one published request type.*
30. Write a request and press Sign out. Sign in again and open the form: it is empty.
31. Answer a request that waits for the customer. Expect "Your reply was sent.", read once by a screen reader, and the mark "You replied". *Data: a request with the status `pending` and a message from a technician.*
32. Look at the list for a request without a target: no badge. One with a missed target says "Later than planned".
33. Approve the first work approval. Expect the deadline in your time zone with its name, a second step that repeats the work and the amount, and then the answer. Screen reader and dark mode too. In the request the line says "Customer approval granted by …". Then the second approval: the answer says that part of the work needs another approval. Decline a third: the line says "declined".
34. The approval email of person 3: no button, but the phone number and the address, easy to tap on a phone; also in Outlook, and once with a saved text for "Work approval request (approver)". *Data: a request over its budget.*
35. The same email where new people get in with Microsoft at their first sign-in: the button and the contact. *Data: an organization set up that way.*

**Backups, Service, Documents, Reports**

36. Backups: "Recovery score" and "82 of 100". Documents: the headings Guides, Standard setups, Policies, Proof of delivery. Service: open and close the history of one service with deliveries and one without.
37. Stop the API and reload each of Documents, Security, Backups, Network and Service. Expect the title of the page, the sentence and "Try again", which works once the API is back.
38. Screen reader on Reports and on the hardware plan: the headings follow each other without a gap in the list of report runs and in the recommendations.

**Trust page**

39. As person 2 open `/security/trust-page`: "Only your company's admin contacts can open that page." As an admin contact of the company whose trust page is the provider's own: the other sentence. *Data: the provider's own company with a portal user.*
40. Change the security contact email in the staff app and, in a page opened before that, in the portal. Save in the portal. Expect both versions and two buttons, also read by a screen reader. Once with the connection cut during the save. *Data: person 1.*
41. iPhone Safari: change the email in the editor and tap Save while the keyboard is open. The result at the top must be in view.
42. Open a document link from an email without its last part, then the whole link in the same tab. Expect "Open the link in your email again", then the documents. *Data: one document request on a public trust page.*

## Decisions for the owner

1. **"Request" or "ticket"?** The portal uses both. *Recommendation: "request" everywhere, in one change of its own, with the page "New ticket" first.*
2. **Should a customer's reply change the status of a waiting request?** *Recommendation: yes, to `open`, in the API. Then the list, the technicians' queue and the page agree.*
3. **Should the API send the sums of a long list** (outstanding amount, open requests, devices online)? *Recommendation: yes. "On this page" is true but of less use above 100 rows.*
4. **Should the server say why a payment is not settled** (waiting, failed, could not be read)? *Recommendation: yes, a small change. Then Pay can come back by itself after a failed payment, and the rest after a deposit can be offered at once.*
5. **Should a proposal count as expired from its end date, not from the next sweep?** *Recommendation: yes, a small change.*
6. **Should an approver be able to answer by replying to the email?** *Recommendation: yes, but as its own change with its own review, because it changes who may write on a request by email.*
7. **Should the approval email "for information" keep its button for people without an account?** *Recommendation: drop it for them.*
8. **Where should "Action items" on the dashboard lead?** *Recommendation: show the items on the Security page first, then link.*
9. **Native check of the new sentences** on the public document pages in Portuguese, Spanish, French, German, Italian and Turkish. *Recommendation: one reader for each language before the next release note names them.*

## Lines for files of others

1. **`apps/api/src/services/portal/portalPreview.ts:113`**, so that the staff preview counts the proposals of the person it shows:
   ```ts
   dashboardForOrg(orgId, { timezone, now }, ownership, portalUser?.email)
   ```
2. **`apps/api/src/services/trustPage/draftPatch.ts:56` and `:79`**: the second look at the same refusal, under the lock, still has the older code. Use `'PORTAL_TRUST_PAGE_PROVIDER_ONLY'` there, and in `draftPatch.test.ts:103` and `:152`.
3. **`apps/api/src/routes/portal/selfRegistration.ts:56`** and **`apps/api/src/routes/portal/auth.ts:90`**: two sentences that the portal shows as they are, with the older name. "Ask your IT team to resend your invitation." and "Contact your IT team if you think this is a mistake." The text in `VerifyAccessRequest.test.tsx` goes with the first one.
4. **`apps/docs/src/content/docs/features/portal-google-sign-in.mdx:60`** quotes the sign-in page: "ask your IT team to re-invite you". Then `npx tsx scripts/build-docs-index.ts`.
5. **`apps/portal/src/components/portal/TicketDetails.tsx`**: the check around `TicketSlaBadge` can go, the badge draws nothing without a label.

## Release note

**Customer portal**

- Signing in leads back to the page a person wanted to open, also after "Forgot your password?" and "Request access" in the same tab.
- Long lists come in pages of 100, and sums say when they cover only the page on screen. Devices and equipment are in the order of their names. What could not be loaded says so and can be tried again.
- The dashboard opens the page behind a figure and counts only the proposals that were sent to the person who is signed in.
- After accepting a proposal, customers read what happens next. Somebody it was not sent to reads who can answer, and gets no form.
- Old links to proposals, agreements and invoices say why they do not work and whom to ask. After a payment that is not confirmed yet, the invoice offers "Check again" and no second payment.
- Approvals show their deadline and ask once more before they are saved. An unsent request survives an expired session.
- Everyday words in place of technical ones on requests, network, backups, documents and service.

**Emails to customers**

- Approval requests tell billing contacts who cannot sign in to the portal whom to call or write to. Set a support phone or email in the portal settings so that the email can name it.
- Approval emails say "decline" and "declined". The `{{approval_status}}` field in a saved email text prints "declined" too.
- The password email of the portal names the customer's portal and your company, and says that the link works for 1 hour.

## Pull request text

**Title:** fix(portal): say what happened and what comes next, and keep the customer's place

**Body:**

Refs #14905

The customers of our users open the portal a few times a year. Many pages left them without a next step: a link that had expired, a payment that was not confirmed yet, a form that was refused after it was filled in, a list that was cut off without a word.

### What a customer notices

- **Signing in.** The person lands on the page they opened, with the part after `#`. The place survives "Forgot your password?" and "Request access" in the same tab, for at most an hour, and never leads to another site. An invite that no longer works says so and offers to sign in. Errors are tied to their fields for screen readers.
- **Frame.** A page that is switched off leads to Proposals with one line that says so. On a phone the menu closes on Escape, on a tap outside and after a choice. Signing out removes an unsent request from the tab.
- **Dashboard.** Endpoint protection, security score, last backup, service and support open the page behind the figure. The count of open proposals covers those sent to the person who is signed in.
- **Lists.** Invoices, proposals, requests, devices, equipment and reports come in pages of 100, with the page in the address. Sums and counts say when they cover only the page on screen. Devices and equipment are ordered by name.
- **What could not be loaded** keeps the title of its page, says so in our own words and offers "Try again". A hardware plan that could not be loaded is no longer shown as never made.
- **Proposals.** Only the person a proposal was sent to gets the form; others read who can answer and whom to ask. After an answer that was refused or lost, the page reads the proposal again and shows its state. A proposal with only recurring lines says that the service starts as agreed and the first invoice follows.
- **Invoices.** After a payment that is not confirmed yet, the page hides Pay, says why and offers "Check again". Returning from a bank connection that is no longer offered leads back to the invoice.
- **Documents by link.** Proposals, agreements and invoices tell an expired or incomplete link from a failure on our side, and only the latter offers another try. What is charged, and how often, is unchanged.
- **Requests.** After an answer the page confirms that it arrived. An unsent request is kept in the tab for up to a day when the session ends. Types, targets and figures use everyday words.
- **Approvals.** The page shows the deadline and asks a second time, with the work and the amount. Afterwards it says whether part of the work needs another approval.
- **Trust page.** When the company and the customer changed the page at the same time, the customer's changes stay, and the customer chooses where both changed the same field. A colleague without the role reads who can open the page. The public pages for documents say what to do when a link no longer works, in all eight languages.
- **One name.** Outside the trust page editor and the payment pages, the portal speaks of "your IT team".

### Emails

- **Approval request.** A billing contact who cannot sign in under the organization's sign-in settings gets the support phone and email and the ticket number in place of a button. Where a first Microsoft or Google sign-in lets people in, or the settings cannot be read, the email has both. All approval emails to customers say "declined"; the stored status does not change.
- **Password reset.** A text of its own names the customer's portal, the company and how long the link works. The email to staff is unchanged.

### API

- `GET /portal/quotes` takes `page` and `limit` (50 without one, at most 100) and returns the real total, newest first with a fixed order. It returned the newest 200 before.
- `GET /portal/quotes/:id` has `canAccept`, and accepting returns `invoiceIssued`. The rule about who may answer is unchanged and stands in one place; the dashboard uses it too.
- `GET /portal/devices`, its CSV export and `GET /portal/assets` are ordered by the name shown, then the id, so that no row is missed or comes twice between pages.
- The trust page refuses the provider's own page with the code `PORTAL_TRUST_PAGE_PROVIDER_ONLY`.

No migration and no new setting. The documentation of the portal, of proposals, of work approvals and of the trust page describes the new behaviour.

### Tests

All tests of `apps/portal` (176 files), the API contract tests (296 files), the API unit tests of the portal, the trust page and ticket approvals (168 files), and the integration tests of the portal and of ticket approvals on Postgres and Redis (84 files) pass. `astro check` has no errors, and `pnpm pre-pr` is green. New integration tests cover two customers and two people of one customer on the second page of proposals, drafts that never appear, the order of devices and equipment, and a CSV of 260 devices that holds each of them once.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
