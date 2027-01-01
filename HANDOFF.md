# Two emails to customers that they can act on

Branch: `fix/portal-emails-to-customers`. No pull request opened.

| Point | Result | In short |
|---|---|---|
| P1. Approvers without a login are asked to sign in | fixed now | They read whom to call or write to. No button, no "Sign in". Approvers with a login keep their mail; only "deny" became "decline". |
| P6. The password email speaks of a product the customer does not know | fixed now | Own text: the customer's portal, the service company, "within 1 hour". No Breeze, also not in the signature. |

## What the mails say now

**P1, no login.** "You don't need a portal account to answer. Call 555 0100 or write to help@example.com with your answer and the ticket number T-1042, and someone will record your decision. Please decide by …" The phone and address are the support contact that the portal shows (the customer's own, else the partner's support fields). With neither: "Contact <company> with your answer …".

**P6.** Subject "Reset your password for <customer>'s portal". "Someone, hopefully you, asked for a new password for <customer>'s customer portal, provided by <company>. Choose a new password within 1 hour:", then the button, then what to do when the link has expired or nobody asked. The hour comes from the constant that sets the link's lifetime.

## Deviations

1. **P1 offers no reply.** A reply would not reach the ticket today:
   - `approvalMailPayload` (`apps/api/src/jobs/ticketNotifyWorker.ts:1165`) sets no Reply-To and no thread headers.
   - Inbound mail adds a reply to a ticket only for its requester or an earlier participant (`services/inboundEmail/threadMatcher.ts`). A billing contact is usually neither.

   So the second half of the decision applies: whom to call or write to.
2. **P1 has no button without a login**, unlike the ticket mails. Here the code knows that the address cannot sign in, and only that address can decide.
3. **"Has a login" is stricter than in the ticket mails.** It follows the organization's sign-in settings; see "Round 2". Old inbound mail left active accounts that have no way to sign in at all.
4. **Texts that a partner saved.** The hint is always put in where the button would be. The default sentence "Sign in to the portal to approve or decline." (also with the older "deny") is taken out of a saved text for people without a login. Other sign-in wording that a partner wrote stays.
5. **P6 no longer shows the platform's support address** (`EMAIL_SUPPORT_ADDRESS`): the customer does not know the platform. The staff mail is unchanged.
6. **Wording, added later on request:** the customer mails say "decline" and "declined", like the portal pages; the stored status `denied` and everything that technicians read stay as they are.
7. Unchanged: who gets a password mail, what the page answers, when nothing is sent. The copy for information ("An approval was requested") is unchanged too.

## Checks

| Check | Files run | Result |
|---|---|---|
| `apps/portal`, all tests | 160 of 160 | 1827 tests passed |
| `npx astro check` in `apps/portal` | 359 files | 0 errors, 0 warnings |
| `packages/shared`, all tests | 437 of 437 | 10197 passed, 1 skipped; final commit |
| API unit tests: ticket jobs, mail, portal, inbound mail, approvals | 227 of about 6434 | 4915 of 4916 passed; the 1 failure was my own test (see "Seen red first"), fixed |
| API unit tests of the changed files and their neighbours | 63 of about 6434 | 1478 passed; final commit |
| API integration tests: approvals, portal password, portal access, sending domains, self-registration, mail recovery, mail job | 17 of about 2523 | 226 tests passed, before the "decline" change |
| API integration tests: approvals, portal password mail | 10 of about 2523 | 116 passed; final commit |
| `apps/web`, email template settings | 2 | 50 passed; final commit |
| `pnpm pre-pr` | 63 checks | 63 passed, 0 failed. It started before the "decline" change; the API type check with its tests and the lint of the changed API files were run again on the final commit: clean |

The whole API suites were not run; CI runs them. There is no Docker on the machine, so the integration tests ran on a local Postgres 16 with pgvector and a local Redis.

**Seen red first**
- 17 API tests and 1 shared test before the change: the old mail had "Sign in", no hint, "Reset your Breeze password" and no lifetime.
- 3 API tests and 1 shared test for "decline" and "declined", before the words changed.
- After the review, 1 unit test (saved copy of the default text) and 1 integration test (accounts without a password or identity were asked to sign in) before their fix.
- During the work a contract test refused the new integration test, because its insert did not name `browserAccess` at the call. Corrected, and run again green.

**Review:** one round, four findings. Two fixed (deviations 3 and 4), one code comment made exact, one left (decision 2).

**Looked at in the browser:** the real HTML of the mails at 360 and 1280 px: approver with login, without login, without any support contact, password mail. Nothing overflows.

## To look at in a browser

Only real mail programs are left; made-up data is enough.

1. Approval mail, no login, in a phone mail program and in Outlook. Data: a billing contact without a portal account, a support phone and email in the customer's portal settings, a ticket over its budget. The phone number and address should be easy to tap.
2. The same mail with a saved text for "Work approval request (approver)". The hint should sit where the button was.
3. Password mail in Outlook. Data: a portal account with a password; use "Forgot your password?".

## Decisions for the owner

1. **Should a reply by an approver count?** It needs a Reply-To and thread headers on the approval mail, and inbound mail must accept the approvers of a pending request on that ticket. *Recommendation:* yes, as its own change with its own review, because it changes who may write on a ticket by mail.
2. **Should the copy for information keep its button for people without a login?** It asks for nothing, so it is only a dead end. *Recommendation:* drop the button for them later, with the same check.

## Lines for files of others

**Needed before the merge:** one line in `.github/scripts/integration-suites.txt`, see "Round 2", Checks.

**`apps/docs/src/content/docs/features/ticket-customer-approval.mdx`**, the table row of the approver:

```
| **Approval request (approver)** | Approvers | The ask and a link to approve or decline in the portal. An approver who cannot sign in to the portal gets your support phone and email instead, so you can record the decision for them |
```

and after the paragraph that starts "These send through the partner's normal email lane":

```
Set a support phone or email in the customer's portal settings, or in the partner's support contact. Without either, the email names only your company. Replies to this email are not added to the ticket.
```

**`apps/docs/src/content/docs/features/portal.mdx`**, at the start of the paragraph "The forgot-password page always shows the same confirmation":

```
The reset email names the customer's portal and your company, and its link works for 1 hour.
```

## Release note

- Approval requests now tell billing contacts who cannot sign in to the portal whom to call or write to, instead of asking them to sign in. Who can sign in follows the customer's portal sign-in settings. Where a first Microsoft or Google sign-in lets new people in at once, people without an account get both the button and the contact. Set a support phone or email in the portal settings so that the email can name it.
- Approval emails to customers now say "decline" and "declined", like the portal. The `{{approval_status}}` field in a saved email text prints "declined" too.
- The password email of the customer portal now names the customer's portal and your company, and says that the link works for 1 hour. It no longer mentions Breeze.

## Pull request text

**Title:** fix(portal): approval and password emails that customers can act on

**Body:**

Two emails to customers led nowhere.

**Approval request.** Every billing contact gets "Your approval is needed", but many never got a portal login, and the mail only asked them to sign in. An approver who cannot sign in now reads whom to call or write to, with the ticket number, and that someone will record the decision. They get no button. The contact is the one the portal shows: the customer's support phone and email, else the partner's support fields, else the company name. Approvers with a login keep the button and the request to sign in.

The approval mails to customers now say "decline" and "declined", like the portal pages. The stored status and the staff notices keep "denied".

"Can sign in" follows the organization's sign-in settings: an active account with browser access, and either a password where passwords are allowed, or a linked Microsoft or Google identity that is not disabled, where that provider is allowed. Where a first Microsoft or Google sign-in lets people in at once, an Office add-in account with such an identity counts too. A person without an account may or may not get in there, so their mail has both the button ("Sign in with your work account") and the support contact. The same goes for everybody when the settings cannot be read; the failure is logged and the mail still goes out.

The mail does not offer a reply, because inbound mail does not add a billing contact's reply to the ticket. A text that the partner saved keeps its words, gets the hint, and loses only the default sentence that asks to sign in.

**Password reset.** The portal used the technicians' text: "Reset your Breeze password", signed "Breeze RMM". It now has its own text that names the customer's portal, the service company and how long the link works. The time comes from the constant that sets the link's lifetime. Who gets a mail, and what the page answers, did not change. The staff mail did not change.

**Tests.** Unit tests for both mails, and integration tests on Postgres for the login check under each sign-in setting and for the names in the password mail.

Refs #14905

🤖 Generated with [Claude Code](https://claude.com/claude-code)

## Round 2

The approval mail now follows the organization's sign-in settings. The password mail did not change.

| Point | Result | In short |
|---|---|---|
| 1. Somebody who can sign in gets no button | fixed now | Mode `instant` with a provider allowed: an Office add-in account with a usable identity gets the normal mail; a person without an account gets the button and the contact. |
| 2. Somebody who cannot sign in is asked to sign in | fixed now | A password counts only where passwords are allowed, an identity only where its provider is allowed and it is not disabled. |
| The settings cannot be read | fixed now | Everybody gets the button and the contact. The failure is logged and reported; the read sits in its own savepoint, so the job goes on even after an SQL error. |

`emailsWithPortalLogin` became `approverAccess` in `apps/api/src/jobs/ticketApprovalNotify.ts`. `resolvePortalAccessPolicy` is read once for each request; the rules come from `isSignInMethodAllowed` and `isPasswordEligible`.

**The new text.** "Sign in with your work account: choose "Sign in with Microsoft" in the portal. If you can't sign in, call 555 0100 or write to help@example.com with your answer and the ticket number T-1042, and someone will record your decision." Then the button. When the settings cannot be read: "Sign in to the portal to answer. If you can't sign in, call …".

**Deviations**
1. The sign-in page does not say "work account"; its buttons read "Sign in with Microsoft" and "Sign in with Google". The mail has your words and names the buttons that the organization allows.
2. Somebody whose address already has an account, but who cannot sign in with it, gets only the contact, also in mode `instant`: a first Microsoft or Google sign-in is refused there (`account_exists`).
3. `isPasswordSignInAllowedForOrg` is not called: it reads the settings a second time. It is `isSignInMethodAllowed(policy, 'password')`, which the mail uses on the one policy it has read.
4. Not checked: whether a linked identity belongs to the Microsoft tenant or Google domain that is proven today. After a change of tenant an approver could still be asked to sign in. Rare, and the settings do not answer it alone.
5. The optional lines about `portalUserHasUsableIdentitySql()` are gone from "Lines for files of others": that check does not say which provider an identity belongs to.

**Seen red first** (integration tests on Postgres)

| Case | Before | Now |
|---|---|---|
| Password only, passwords allowed | green | button |
| Password only, not allowed | red | contact |
| Identity of an allowed provider | green | button |
| Identity of a provider that is switched off | red | contact |
| No account, `instant` | red | both |
| No account, `approval` | green | contact |
| Password only, not allowed, `instant` | red | contact |
| Add-in account, `instant` | red | button |
| Add-in account, `approval` | green | contact |
| No account, `instant`, but no provider allowed | green | contact |
| Settings cannot be read (real SQL error) | red | both |

**Checks**

| Check | Files run | Result |
|---|---|---|
| API unit tests of the changed files and their neighbours | 73 of about 6434 | 1717 of 1718 passed. The 1 failure is not from this branch: `services/emailDomains/senderResolution.test.ts` runs into the 5-second limit of Vitest on this machine. It fails the same way without round 2, and passes (36 of 36) with a longer limit. |
| API integration tests: approvals and the access policy | 10 of about 2523 | 131 passed |
| `pnpm pre-pr` | 63 checks | **62 passed, 1 failed**: `integration-suites.test.mjs`, see below |

**One line is needed before the merge, in a file that is not mine.** The new integration test imports the portal access policy, so the ticket suite must name it. Until then `pnpm pre-pr` stays red, and CI probably too. In `.github/scripts/integration-suites.txt`, after the last line that starts with `suite ticket sources`:

```
suite ticket sources apps/api/src/services/portalAccessPolicy.ts
```

Tried locally and taken out again: with the line, all 26 tests of `integration-suites*.test.mjs` pass.

**To look at in a browser:** the mail with both, on a phone and in Outlook. Data: an organization with Microsoft sign-in and new people let in at once, a billing contact without a portal account, a support phone and email. It was not rendered in a browser this round; it uses the same layout as the two mails that were.
