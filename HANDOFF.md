# A look at the customer portal before version 1.0
## State
Finished

Read only; no product code was changed. Base: `99a0e6ac1e` (the newest `origin/fix/shared-parts-joined-22` when the work began). Short paths: `P` = `apps/portal/src`, `C` = `P/components/portal`, `A` = `apps/api/src`.

**In short.** Reading, paying and signing work, and the pages for automatic payments explain themselves very well. The weak places are around them: an approver without a login gets a request they cannot answer, an accepted monthly proposal leads to an invoice that is "not found", signing in loses the place from an email, long lists are cut without saying so, and answers after an action are sometimes wrong or silent.

**How it was checked**
- "Test" means a small scratch test against the real component. All 14 scratch tests passed, which means each one showed the behaviour described. The file is deleted.
- "Browser" means the portal in Chromium at 360 x 740 with made-up API answers, not a real stack.
- "Code" means the quoted lines only.
- A reviewer tried to refute every finding from the code. None fell completely. Seven were too strong and are corrected here.

## 1. What I looked at

"360" means the page was opened in the browser at 360 px and nothing stuck out sideways. Pages without it were judged from code. In the browser check, pages marked * showed only their failed or empty state.

| Page | Good | Not good (finding) |
|---|---|---|
| Sign in (360) | Password, Microsoft and Google; clear messages; support contact | Loses the place (3); field errors (23) |
| Forgot and reset password (360) | Expired and broken links have their own words and a way on | Email names the wrong product (6); destination lost (3); field errors (23) |
| Accept invite (360) | Signs the person in at once; offers only the allowed ways | A used invite reads as expired (10); field errors (23) |
| Request access, confirm request (request page 360) | Many outcomes, each with its own text | Field errors (23) |
| Microsoft set-up result | Each outcome has a text and a next step | None found |
| Account disabled | Own page, says whom to ask | None found |
| Dashboard | Starts with what waits for the customer, with links | Figures lead nowhere (17) |
| Proposals list (360) | Says how many wait for the customer | Cut at 200 (7); raw error (12) |
| Proposal, signed in | Replaced versions link to the new one; payment offered after accepting | Dead invoice (2); signing offered to people who may not (5) |
| Invoices list (360) | Total outstanding at the foot | Total only of loaded rows (7); raw error (12) |
| Invoice, signed in | States of payment, deposit, offline payment and refund are clear | Waiting for confirmation (11) |
| Agreements list (360*) and detail | Says who may sign and who not | Raw error, and both lists vanish if one fails (12) |
| Payment methods (360*) | Every state has words, a next step and a retry | Lost after sign in (3) |
| Support list (360) | Failure keeps the title and uses plain words | Cut at 100 (7) |
| Request detail (360) | Reply draft survives an expired session; merged requests lead on | Still "Awaiting your reply" after a reply (8); SLA words (16) |
| New ticket (360) | Forms with errors at the field; nothing lost on a failed send | Text lost when the session has expired (4). Small: no level one heading |
| Approvals (360) | Says when a request was changed meanwhile | No deadline, no next step (14); raw error (12) |
| Devices (360), hardware lifecycle (360*) | Calm list; plan explains its rule | Cut at 100 (7); failure shown as "not generated" (13) |
| Equipment (360*) | Simple list | Cut at 100 (7); raw error (12) |
| Security (360*) | Next steps in plain words; says when the table is capped | None found |
| Trust page editor | Withdrawing needs a typed confirmation | Loses edits on a conflict (20) |
| Backups (360*) | Says how many of how many devices are shown | A number without a scale (16) |
| Network (360*) | Real paging; filters in the address | Technician words (16) |
| Service (360*) | Names the contract; honest empty state | History (22); "artifact" (16) |
| Documents (360*) | Grouped, clear empty state | Group names (16) |
| Reports (360) | Says that a report is being made and when it is there | Raw error text (12); last 20 only (7) |
| Profile (360) | Errors tied to their fields | None found |
| Proposal by link | Accepting leads to payment; replaced version has its own words | Dead ends (9) |
| Invoice by link and return from payment | Paid, void, replaced and refunded covered | No retry (9); waiting for confirmation (11) |
| Agreement by link | Withdrawn says whom to contact; signed and declined show the date | Dead ends (9) |
| Automatic payment pages (set up, return, skip, stop, confirm) | The best part: expired, replaced, used and unknown links each have a title, a reason and a next step | Bank return (19) |
| Trust page, framework view, badge, preview | Eight languages, dates in the page's language | Bare "Not Found" (21) |
| Document access from the trust page | Confirm step before sending | Portuguese in the Spanish text (15); no next step (21) |

| Email | Names what it is about | Opens exactly that |
|---|---|---|
| Proposal, invoice, agreement request | Yes, with number or name and company | Yes, without signing in |
| Automatic payments, reminders, receipts, failed payment | Yes, with invoice number | Yes |
| Signed copy of an agreement | Yes | Attached. The fallback link goes to the list of agreements and is lost at sign in (3) |
| Reply, resolved, merged | Yes, with ticket number and subject | Yes, also after signing in |
| Request received (answer to an email) | Yes | No link; a reply works |
| Approval needed | Yes, with amount and deadline | Only for people with a login (1); the exact request is lost at sign in (3) |
| Portal invite | Yes | Yes, the first time (10) |
| Password reset | No (6) | Yes |
| Access approved, declined, confirm request, existing account | Yes, with the customer's name | Yes |
| Documents of a trust page | Yes | Yes |

## 2. Findings, the worst for a person's day first

### 1. Approvers without a login are asked to sign in
- **Where:** the email "Your approval is needed".
- **What happens:** The billing contact gets an email asking them to approve more work, with a deadline. Its button leads to the sign-in page, and the text says "Sign in to the portal to approve or deny". Someone who never got a login cannot do that, and the email does not say what to do instead. They would expect "no account? reply to this email".
- **Proof (code):** `A/services/ticketApproval/requests.ts:224-247` takes every billing contact of the organization and does not look for a login. `A/jobs/ticketApprovalNotify.ts:275` mails them all. The text is `ticket_approval_requested_approver` in `packages/shared/src/utils/emailTemplates.ts`. No automatic login for billing contacts was found.
- **Example to follow:** the ticket emails already add this hint when there is no login: `A/jobs/ticketNotifyWorker.ts:211`, `:313`, with `A/services/inboundEmail/commentNotificationPortalHref.ts`.
- **Change:** `A/jobs/ticketApprovalNotify.ts`, `packages/shared/src/utils/emailTemplates.ts`. Staff can already record the decision for the customer.
- **Size:** S to M. API and shared texts.

### 2. Accepting a monthly proposal promises an invoice that cannot be opened
- **Where:** proposal page, signed in.
- **What happens:** The customer accepts a proposal that has only monthly or yearly lines. The page says "Accepted. Your invoice is ready." with a link "View invoice". The link opens "Invoice not found". They would expect to read that the service starts and that the first invoice comes later.
- **Proof (test and code):** with such a proposal and a 404 for the invoice, the page showed exactly this text and link (`C/QuoteDetailView.tsx:90-106`, `:286-292`). The invoice stays a draft without one-time lines (`A/services/quoteAcceptService.ts:525-538`, `:815`). The answer leaves that out (`A/routes/portal/quotes.ts:196`), and drafts give 404 (`A/routes/portal/invoices.ts:259`).
- **Example to follow:** the page by link has the right words, "Signed and accepted. Thank you." (`C/PublicQuoteView.tsx:176`).
- **Change:** `C/QuoteDetailView.tsx`, `A/routes/portal/quotes.ts` (pass on whether the invoice was issued).
- **Size:** S. Client and API.

### 3. Signing in on the way loses the place
- **Where:** sign-in page.
- **What happens:** The person opens the link to their signed agreements, signs in and lands on the start page. The same happens for payment methods, service, documents and network. An approval email opens the list instead of the request it names. Whoever takes "Forgot your password?" or "Request access" on the way loses the place too.
- **Proof (test and browser):** `safeNextPath` returns nothing for `/agreements`, `/payment-methods`, `/service`, `/documents`, `/network` (`P/lib/nextPath.ts:17-29` against `P/lib/protectedPaths.ts:14-32`). Signing in from `/login?next=%2Fagreements` went to `/`. From `/login?next=%2Fapprovals#req-1` it went to `/approvals`; the browser does keep `#req-1` on the sign-in page, but `C/LoginForm.tsx:183-184` ignores it. Links without the place: `C/LoginForm.tsx:270`, `:316`, `C/ResetPasswordForm.tsx:76`, `C/ForgotPasswordForm.tsx:54`, `:117`. The email link to `/agreements` is `A/services/agreementSignedCopyEmail.ts:123`.
- **Fix:** build the allowed list from `PORTAL_PROTECTED_PREFIXES`, so the two cannot drift apart; carry `#…` and `next` along.
- **Change:** `P/lib/nextPath.ts`, `C/LoginForm.tsx`, `C/ForgotPasswordForm.tsx`, `C/ResetPasswordForm.tsx`, `C/RequestAccessForm.tsx`. Carrying the place through the reset email itself would also need the API.
- **Size:** S. Client only.

### 4. A long ticket is lost when the session has expired
- **Where:** New ticket.
- **What happens:** The person writes a long description, goes to lunch, comes back and sends. The page jumps to the sign-in form, and after signing in they are on the start page with their text gone. They would expect to return to the form with the text in it.
- **Proof (test and code):** a 401 in the browser goes to plain `/login` (`P/lib/api.ts:238-240`; the test saw `/login`). `C/NewTicketForm.tsx` stores no draft.
- **Example to follow:** the reply box keeps its draft for exactly this reason (`C/TicketDetails.tsx:126-146`). The server side already adds the place (`P/lib/session.ts`, `redirectToLoginAfter401`).
- **Change:** `P/lib/api.ts`, `C/NewTicketForm.tsx`.
- **Size:** S to M. Client only.

### 5. The signing form is offered to people who may not sign
- **Where:** proposal page, signed in.
- **What happens:** An employee who was not a recipient opens a proposal from the list, types their name, accepts, and only then reads "You are not authorized to accept this quote". Nobody tells them who can. If the proposal has expired, they see only the word "Expired" and no next step.
- **Proof (code; test for the expired page):** the form depends on the status alone (`C/QuoteDetailView.tsx:72`, `:206`). The API refuses non-recipients (`A/routes/portal/quotes.ts:158-163`, `:211-216`), and its answer for the page has no field that says so (`:77-84`).
- **Example to follow:** agreements send `canSign` and explain when it is false (`C/AgreementDetailView.tsx:212`, `:232`).
- **Change:** `A/routes/portal/quotes.ts`, `P/lib/api.ts` (type), `C/QuoteDetailView.tsx`.
- **Size:** M. Client and API.

### 6. The password email speaks of a product the customer does not know
- **Where:** email after "Forgot your password?" in the portal.
- **What happens:** The customer asks their service company's portal for a new password and gets "Reset your Breeze password" about "your Breeze account", signed "Breeze RMM". Many will take that for a fraud attempt and delete it. It also does not say that the link works for one hour.
- **Proof (code):** `A/services/portalPasswordResetMail.ts:53-61` uses the same text as the technicians' email: `A/services/email.ts:1380-1410`; the signature comes from `A/services/emailLayout.ts:80` because no company name is passed. Lifetime: `A/routes/portal/schemas.ts:97`.
- **Example to follow:** `buildPortalSelfRegistrationLinkTemplate` in `A/services/email.ts` names the portal, the company and the time.
- **Change:** `A/services/email.ts` (own text for `portal.password_reset`), `A/services/portalPasswordResetMail.ts`.
- **Size:** S. API only.

### 7. Long lists are cut off, and the totals under them are wrong
- **Where:** invoices, support, devices, equipment (100 each), proposals (200), reports (20).
- **What happens:** A customer with 240 invoices sees 100 and the line "Total outstanding", which adds up only those 100. Older unpaid invoices are neither shown nor counted. The devices page can say "All 100 devices online" for a company with 240. Nothing says that there is more.
- **Proof (test and code):** with 100 rows each, the pages showed "Total outstanding $1,000.00", "100 open requests" and "All 100 devices online" and no word about more. Limits: `P/pages/{invoices,tickets,devices,assets,quotes,reports}/index.astro`. Totals: `C/InvoiceList.tsx:24-28`, `:150-160`, `C/TicketList.tsx:171-175`, `C/DeviceList.tsx:185-193`, `C/AssetList.tsx:96`. "Billed by month" on the invoices page also counts only loaded rows. The API already sends the real total, except for proposals, where it is the number of rows sent (`A/routes/portal/quotes.ts:38-39`).
- **Example to follow:** paging in `C/NetworkAssetTable.tsx`, or at least the line "Showing X of Y" in `C/BackupDeviceTable.tsx`. Do not print a sum over an incomplete list.
- **Change:** the six list components and their pages. A true sum over all invoices would need the API.
- **Size:** M. Client only for paging and the note.

### 8. After an answer the page still waits for it
- **Where:** request detail.
- **What happens:** The service company asked something. The customer answers, and the page still says "Awaiting your reply" and "We need something from you to keep going", also after a reload and in the list. They wonder if the answer arrived and send it again.
- **Proof (test and code):** after a sent reply, both texts were still there. A portal reply changes only the time of the last update (`A/services/ticketReplyActivity.ts:20-26`). Texts: `C/TicketDetails.tsx:34-35`, `C/ticketMarks.ts:43`. The visible confirmation is only the reply in the thread; "Your reply was sent." is for screen readers.
- **Fix:** if the newest reply is the customer's, say "We have your reply. Your IT team will look at it." and show the confirmation. Whether the status itself should change is a decision (section 5).
- **Change:** `C/TicketDetails.tsx`. The list needs the same knowledge from the API and is not part of this step.
- **Size:** S. Client only.

### 9. Links that no longer work end in a dead end
- **Where:** proposal, agreement and invoice by link.
- **What happens:** Somebody opens an old proposal and reads only "This proposal link is invalid or has expired.", in red, without a title and without whom to ask. The agreement says the same. A declined proposal opened again shows just the word "Declined". If loading an invoice fails for a moment, the page has no "Try again".
- **Proof (test and code):** `C/PublicQuoteView.tsx:94-99` (test: only this sentence), `:275-277`; `C/PublicAgreementView.tsx:21`, `:45-46`, `:146-149` (the company's name is there for an expired request but not used); `C/PublicInvoiceView.tsx:83-91`. The line with the support contact appears only when the document itself could be loaded (`P/pages/quote/[token].astro:43-44`).
- **Example to follow:** `C/autopay/LinkStatePanel.tsx` with `StatePanel`: title, reason, next step.
- **Change:** `C/PublicQuoteView.tsx`, `C/PublicAgreementView.tsx`, `C/PublicInvoiceView.tsx`.
- **Size:** M. Client only ("ask the company that sent it"). Naming the company for an expired link would need the API.

### 10. An invite that was already used reads as expired
- **Where:** accept invite.
- **What happens:** A week after joining, the person opens the invite email again, as people do. The page says "This invite has expired. … Ask your IT team to send a fresh one." They have an account and only need to sign in, but there is no such link.
- **Proof (test):** with the answer the API gives for a used invite, the page showed this text and no link at all (`C/AcceptInviteForm.tsx:179-187`; the 400 is at `A/routes/portal/auth.ts:896-905`).
- **Fix:** add "Already set up? Sign in".
- **Change:** `C/AcceptInviteForm.tsx`.
- **Size:** S. Client only. The page need not reveal whether the account exists.

### 11. Paid, but the page cannot confirm it
- **Where:** invoice, after returning from the payment page.
- **What happens:** The customer has paid. If the confirmation takes longer, the page says "Refresh shortly to see it applied" or "We couldn't confirm your payment just now", without a button. On the signed-in page the button "Pay" is still active right beside it.
- **Proof (code):** `C/InvoiceDetailView.tsx:216-225`; `canPay` at `:155` does not look at this state. The page by link hides "Pay" here (`C/PublicInvoiceView.tsx:157`) but also has no button to check again.
- **Example to follow:** the bank page's "Check again" (`C/BankAutopayPayment.tsx:234`).
- **Change:** `C/InvoiceDetailView.tsx`, `C/PublicInvoiceView.tsx`.
- **Size:** S. Client only.

### 12. When a list fails, the customer reads a server message
- **Where:** proposals, invoices, agreements, approvals, equipment; also creating a report.
- **What happens:** If loading fails, the page shows only "Internal Server Error" or "Network error". The title is gone, and there is no "Try again". On the agreements page, both lists vanish if only one of them fails.
- **Proof (test):** given this error, all five showed exactly the raw text, no title, no button: `C/QuoteList.tsx:30`, `C/InvoiceList.tsx:17`, `C/AgreementList.tsx:28` with `P/pages/agreements/index.astro:24`, `C/ApprovalsList.tsx:77`, `C/AssetList.tsx:29`. `C/ReportRunList.tsx:143`, `:158` also print the raw text, but keep the title. `C/DeviceList.tsx:174-182` has good words but loses its title.
- **Example to follow:** `C/TicketList.tsx:51-63` (title and words). A retry button exists on `C/PaymentMethodsPage.tsx`; put one into a shared "could not load" part in `C/ui.tsx`.
- **Change:** the components above, `C/ui.tsx`, `P/pages/agreements/index.astro`.
- **Size:** M. Client only.

### 13. A hardware plan that fails to load is shown as never made
- **Where:** hardware lifecycle, as its own page and as a tab of Devices.
- **What happens:** The plan exists, but loading it fails. The customer reads "We have not generated your hardware lifecycle plan yet" and a button to make one. On the Devices tab the closing line that says whom to contact about the plan is missing as well.
- **Proof (test and code):** every failure except "signed out" and "switched off" becomes an empty plan (`P/pages/reports/lifecycle.astro:27-29`, `P/pages/devices/index.astro:42-47`), which shows that text (`P/components/lifecycle/LifecyclePage.tsx:134-135`). The API does mark the true case with `PORTAL_REPORT_NOT_GENERATED`. Contact: `C/DevicesPage.tsx:124-130` does not pass `initialContact`.
- **Change:** both pages, `LifecyclePage.tsx`, `C/DevicesPage.tsx`; use the "could not load" part from finding 12.
- **Size:** S. Client only.

### 14. Approving work does not say until when, nor what happens then
- **Where:** approvals.
- **What happens:** The approver sees the request but not its deadline, which only the email names. They type their name, press "Approve" and the spending is approved without a second look. The answer is "Thank you. The work is approved." Nothing says that the technicians now continue or that it will be billed. The button says "Deny", the list then says "Declined".
- **Proof (test and code):** the page for a request with a deadline showed no date; one click sent the decision (`C/ApprovalDecisionPanel.tsx:64-98`, `:179-196`). `expiresAt` is in the data and used only for sorting (`C/ApprovalsList.tsx:38`).
- **Example to follow:** the confirm step for declining in `C/SignaturePanel.tsx`.
- **Change:** `C/ApprovalDecisionPanel.tsx`.
- **Size:** S. Client only.

### 15. Portuguese sentences in the Spanish document pages
- **Where:** document access from a trust page, in Spanish.
- **What happens:** When something goes wrong, a Spanish reader gets three Portuguese texts, for example "Algo deu errado do nosso lado".
- **Proof (code):** `P/components/trust/access/accessCopy.ts:54-56`, word for word the Portuguese lines of the same file. The other trust texts were searched for the same mistake; none was found.
- **Change:** that file, and a check in its test that no two languages share a sentence by accident.
- **Size:** S. Client only.

### 16. Words of technicians
- **Where and what the customer reads:**
  - Request: "No SLA configured", "SLA breached", "Incident", "Problem", "Change" (`C/ticketMarks.ts:55-60`, `:89-96`, `C/TicketDetails.tsx:361`).
  - Network: "SNMP devices polling", "Monitors down", "MAC address" (`C/NetworkOverview.tsx:76-88`, `C/NetworkAssetTable.tsx:290-292`).
  - Backups: "Recovery readiness" as a bare number without a scale (`C/BackupDeviceTable.tsx:170-171`).
  - Documents: "Runbooks", "Baselines", "Delivery evidence" (`C/DocumentLibrary.tsx:16-19`).
  - Service: "Delivered (artifact held by your IT team)", "Deliverable" (`C/ServiceScorecard.tsx:63`, `:250`).
- **What happens:** An office manager opens their printer request and reads "No SLA configured", which sounds like something is missing or broken. The portal's own rule is against this (`apps/portal/DESIGN.md:227`).
- **Proof:** quoted lines; the test showed "Incident" and "No SLA configured" on a request.
- **Fix:** show nothing when there is no target; "Reply time missed"; "Something is broken / A question or request"; "Recovery score 82 of 100"; "Guides", "Proof of delivery".
- **Change:** the files above. Some tests fix today's words and must change too.
- **Size:** S to M. Client only.

### 17. The dashboard shows numbers that lead nowhere
- **Where:** dashboard.
- **What happens:** The customer reads "Action items 2" and wants to know which two. The line cannot be clicked, nor can support, security, devices and service. They must guess the right page in the menu.
- **Proof (code):** `LedgerRow` has no link (`C/DashboardTiles.tsx:106-129`) and none of the rows at `:343-422` adds one. Only the line "… are waiting for you" has links (`:146-168`).
- **Change:** `C/DashboardTiles.tsx`; link only to pages that are switched on. "Action items" belongs to security.
- **Size:** S. Client only.

### 18. A page that is switched off sends the person away without a word
- **Where:** saved links to reports, security, backups and others.
- **What happens:** The customer opens a bookmark to Reports and finds themselves on Proposals. Nothing says that the page is not available for them, so it looks like a fault.
- **Proof (code):** `P/lib/visibilityGate.ts:123-125` redirects without a reason. The Support page is an exception when the support usage panel is on (`P/pages/tickets/index.astro:51-63`).
- **Fix:** a one-line notice on arrival: "That page isn't switched on for your company. Ask your IT team."
- **Change:** `P/lib/visibilityGate.ts`, `P/layouts/PortalLayout.astro`.
- **Size:** S. Client only.

### 19. Returning from the bank to a page with one sentence
- **Where:** paying an invoice by bank.
- **What happens:** The customer comes back from connecting their bank, and bank payment is no longer offered for this invoice. They read "You can pay it by card." but there is no title and no link to the invoice.
- **Proof (code):** `C/BankAutopayPayment.tsx:218`. The link is ready at `:200` and used in the other states. The company's name and contact are shown around it.
- **Example to follow:** the neighbouring states with `StatePanel` (`:208-215`).
- **Change:** `C/BankAutopayPayment.tsx`.
- **Size:** S. Client only.

### 20. The trust page editor throws away the customer's changes
- **Where:** security, trust page.
- **What happens:** The customer edits several fields and saves. Meanwhile the service company has saved too. The page says "Your provider changed this page; review and save again", but the customer's own text has already been replaced.
- **Proof (code and the existing test):** `P/components/trust/TrustPageEditor.tsx:44-47`, `:63-74`; `TrustPageEditor.test.tsx` expects the replacement.
- **Fix:** keep the customer's changed fields on top of the new version and mark which fields the company changed.
- **Change:** `TrustPageEditor.tsx` and its test.
- **Size:** M. Client only.

### 21. Trust page not found, and document links without a next step
- **Where:** trust page by link.
- **What happens:** A visitor with an old address gets a white page with "Not Found". Somebody with an old link to documents reads "This link is invalid or has expired." and nothing else.
- **Proof (code):** `P/pages/trust/[partnerSlug]/index.astro:15`, the same in `[orgSlug].astro`. A friendly, translated sentence exists (`unavailable` in `P/components/trust/copy/pageCopy.ts`) but is only used for other failures (`TrustPageView.tsx:39-40`). Documents: `P/components/trust/access/AccessVerifyView.tsx:30`.
- **Fix:** show the sentence and keep the status 404; add "Ask for the documents again on the trust page" to the document links.
- **Change:** both pages, `AccessVerifyView.tsx`, `AccessGrantView.tsx`, `accessCopy.ts`.
- **Size:** S. Client only.

### 22. "Show history" that shows nothing
- **Where:** service.
- **What happens:** The customer presses "Show history" for a new service and nothing changes. When there is a history, it cannot be closed again. If loading fails, the server's message appears.
- **Proof (test):** with an empty history the text of the page was the same before and after (`C/ServiceScorecard.tsx:182-192`, `:224-234`).
- **Change:** `C/ServiceScorecard.tsx`: "No earlier deliveries yet", and a button that opens and closes.
- **Size:** S. Client only.

### 23. Errors in the sign-in forms are not read aloud
- **Where:** sign in, forgot, reset, accept invite, request access.
- **What happens:** A person with a screen reader sends an incomplete form. The red text under the field is neither announced nor connected to the field, so for them nothing happened.
- **Proof (code):** for example `C/LoginForm.tsx:236-260`, `C/ResetPasswordForm.tsx:138-166`, `C/RequestAccessForm.tsx:116-134`: no `aria-invalid` and no link from field to error. The general error box is announced.
- **Example to follow:** `C/NewTicketForm.tsx` and `C/ProfileSettings.tsx`.
- **Change:** the five forms.
- **Size:** S. Client only.

### 24. The phone menu stays open
- **Where:** every signed-in page on a phone.
- **What happens:** The person opens the menu and changes their mind. A tap beside it or the Escape key does not close it, and it covers most of the page.
- **Proof (browser):** still open after Escape and after a tap outside (`P/layouts/PortalLayout.astro:183-224`).
- **Change:** `P/layouts/PortalLayout.astro`.
- **Size:** S. Client only.

## 3. Packages

No two packages touch the same file.

| | Package | Findings | Files | Size | API |
|---|---|---|---|---|---|
| A | Emails for customers | 1, 6 | `ticketApprovalNotify.ts`, `emailTemplates.ts` (shared), `email.ts`, `portalPasswordResetMail.ts` | M | yes |
| B | Signing in | 3, 10, 23 | `nextPath.ts`, `LoginForm`, `ForgotPasswordForm`, `ResetPasswordForm`, `RequestAccessForm`, `AcceptInviteForm` | M | no |
| C | Proposals signed in, and the expired session | 2, 4, 5 | `QuoteDetailView`, `NewTicketForm`, `lib/api.ts`, `routes/portal/quotes.ts` | M | yes |
| D | Documents and payment by link | 9, 11, 19 | `PublicQuoteView`, `PublicAgreementView`, `PublicInvoiceView`, `InvoiceDetailView`, `BankAutopayPayment` | M | no |
| E | Lists and failed loading | 7, 12, 13 | `ui.tsx`, `QuoteList`, `InvoiceList`, `AgreementList`, `ApprovalsList`, `AssetList`, `DeviceList`, `DevicesPage`, `TicketList`, `ReportRunList`, `LifecyclePage`, their pages | L | no |
| F | Requests, approvals and words | 8, 14, 16, 22 | `TicketDetails`, `ticketMarks.ts`, `ApprovalDecisionPanel`, `NetworkOverview`, `NetworkAssetTable`, `BackupDeviceTable`, `DocumentLibrary`, `ServiceScorecard` | M | no |
| G | Dashboard and frame | 17, 18, 24 | `DashboardTiles`, `visibilityGate.ts`, `PortalLayout.astro` | S | no |
| H | Trust pages | 15, 20, 21 | `accessCopy.ts`, `AccessVerifyView`, `AccessGrantView`, `TrustPageEditor`, the two trust pages | M | no |

Recommended order: A, C, B, D, E, F, G, H. B and C complete each other: C sends the place along, B accepts it.

## 4. Not proven

- **Paying twice** in the state of finding 11. The API reuses the same payment page for the same invoice and amount for a while, which probably prevents it. I did not follow it to the end or try it.
- **Times in the support and equipment lists** may be written in the server's time zone. I saw that the lists are made on the server, not a wrong time.
- **A hardware plan button when the plan is switched off.** The reports page always offers it, and a code comment says the answer then reads like "not generated yet". Not tried.
- **Status changes by a company's own automation** after a customer's reply (finding 8). I found no default that does it.
- **Google and Microsoft cards on the profile** disappear if their status cannot be read. Seen in code, effect not tried.

## 5. Decisions for the owner

1. **Should a customer's reply move a request from "pending" back to "open"?** Recommendation: yes, as a default that a company can switch off; technicians would see it too. Until then the text of finding 8 helps.
2. **Languages.** The signed-in portal and the emails to customers are English only; documents carry their own language setting, and trust pages come in eight languages. Recommendation: say so plainly for 1.0 and plan the portal's languages afterwards, starting with the emails and pages by link.
3. **One name for one thing.** The menu says "Support", the button "New ticket", the list "open requests". Recommendation: "Support" for the page and "request" for the item. Likewise "proposal" everywhere; some error messages still say "quote".
4. **Approving by email without a login** (finding 1). Recommendation: for 1.0 only the sentence "no account? reply to this email"; a link that decides without a login needs its own design.
5. **Sum over all invoices** (finding 7). Recommendation: let the API send it; until then show no sum when the list is incomplete.
6. **A confirmation email for requests made in the portal.** None is sent today; only emailed requests get one. Recommendation: leave it, the page says "We have your request".

## 6. Not looked at

- A real stack: nothing was clicked through with the real API, real emails or a real payment page.
- 360 px with real data for the pages marked * in section 1, and at all for the dashboard (it did not open with my made-up data), proposal and invoice detail, documents by link with content, automatic payment pages and the trust page with content.
- Keyboard: tried on the menu and the first steps of the invoices page; everything else from code. No screen reader was used.
- The look of emails in mail programs, and the PDF files.
- Translations: only searched for mixed-up languages; no native reader.
- The add-ins, the mobile app and the technicians' side of these features.
