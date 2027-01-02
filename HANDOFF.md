# Handoff: repairs before main: settings, security and AI

Branch `fix/repairs-settings-security-and-ai`, from `origin/fix/shared-parts-joined-58` (`0c48aad60e`). No pull request is open. Only `apps/web` changed: no route, service, shared package, migration or right.

| Point | Result | Where |
|---|---|---|
| 1. Microsoft 365 mailboxes stay on "Loading…" | fixed now | `settings/M365MailboxCard.tsx` |
| 2. "+N more" flagged accounts is no link | fixed now | `security/SecurityDashboard.tsx`, `security.json` (8) |
| 3. "Clear filters" in Approvals reads a decided request again | fixed now | `approvals/ApprovalsInbox.tsx` |
| 4. Scans tell only one reason | fixed now | `security/SecurityScanManager.tsx` |
| 5. Accounting mapping asks about no change | fixed now | `integrations/AccountingMappingWorkbench.tsx` |
| 6. A missing right shown as a failure with "Retry" | fixed now; one line for another file, see "Lines for files of others" 2 | `settings/OrgTicketSettingsEditor.tsx`, `billing/OrgBillingSettings.tsx` |
| 7. "Enable all visibility" looks pressable | fixed now | `settings/OrgPortalSettingsEditor.tsx` |
| 8. Amber warnings in the dark theme | fixed now, in 6 files | `settings/**` |
| 9. German domains at 1280 px | fixed now, in another way than named, see "Deviations" 1 | `settings/orgDomains/OrgDomainsTab.tsx` |
| 10a. Gmail card says "none" beside the success | was red, fixed now | `settings/GmailMailboxCard.tsx` |
| 10b. Stored target of more than one year | was red, fixed now | `settings/TicketCategoriesPage.tsx` |
| 10c. Session ends during a save in a window | red, **left**: the repair belongs in two files of others; exact lines below (1) | – |
| 10d. Audit of privileged access opens a later page | was red, fixed now | `pam/PamAuditTab.tsx` |
| 10e. Platform default shown as the rule of an organization | was red, fixed now | `settings/OrgApprovalSecurityTab.tsx`, `settings.json` (8) |
| 10f. Notice hidden from a person who cannot edit | was red, fixed now | `settings/portalAccess/EntraTenantPanel.tsx` |

Point 2, checked as asked: `AdminAuditPage.tsx` knows `any_issue` and opens its list of accounts with it, and `routes/security/compliance.ts` filters `issue=any_issue` by the same condition that the overview counts.

## Deviations

1. **Point 9.** Measured in Chromium at the width that the table has in a window of 1280 px. The heading is pushed under the pinned column by the state "Deklariert — nur E-Mail-Weiterleitung", which was kept on one line (the status column takes 244 px). Neither a minimum width nor a shorter heading helps: with "Kontakt anlegen" the table was still 54 px too wide. The same happens in the other languages (French by 189 px). So the state may now break in the table; on the cards of a phone it stays on one line, as was decided for them earlier. After it, German, English, French, Italian and Turkish fit; in Portuguese the table is 4 px and in Spanish 13 px too wide, with the heading and its button in reach. An existing test that asked for one line in the table now asks for it in the card.
2. **Point 6, payments.** `usePaymentSettings` does not say that the answer was a 403. The card goes by the two rights of the route, either of which opens the read (`invoices:read` or `billing:manage`): without both, the sentence; otherwise Retry. A 403 for another reason still shows Retry until line 2 below is in.
3. **Point 6, place.** `OrgBillingSettings.tsx` is in `components/billing`, not in `components/settings`.
4. **Point 10e.** The sentence about "your partner account" and the link to Partner settings are not shown to that person either: they would contradict the new sentence.
5. **One commit for each point.** Points 6, 10a and 10e have a second commit from the review, and 10d a second one for its test. The commits were pushed already, so nothing was rewritten.
6. **Point 5.** A choice that the server later proposes too is no longer kept as a choice. When a still later read proposes something else, the row shows that. This follows from the decided rule.

## Checks

The web application has 3783 test files. Those of the six changed folders and those that read the source from disk ran.

| Check | Result |
|---|---|
| All tests of `components/settings`, `components/pam`, `components/billing` | 515 of 515 files ran. 514 passed; in `PamAuditTab.address.test.tsx` the new test failed, because it expected one read where the tab always makes two. The test was corrected, seen red again without the repair, and passes |
| All tests of `components/security`, `components/approvals`, `components/integrations`, and every web test that reads the source from disk (243 files) | 425 of 425 files passed, 9620 tests (4 skipped, 1 todo, as before) |
| After the review: the changed test files, `settings/orgDomains`, `src/locales`, `src/lib/i18n` | 86 of 86 files passed, 2136 tests. The full folders were not run again after the three small changes of the review |
| `pnpm pre-pr` | 82 passed, 0 failed, 0 skipped. Its first run found a comment for a lint rule that does not exist here (taken out), and the Go linter wanted the system package `libpcap-dev` |
| `npx astro check` in `apps/web` | passed, as the part "typecheck @breeze/web" of `pnpm pre-pr` |
| API, contract and integration tests | not run: no route or service changed |
| Review | one reviewer, one round: 8 findings. 4 repaired (the payment read, its test, the two sentences of point 10e, the Gmail list), 4 written down here |

## What was seen red

Each test was run without its repair first.

| Point | Red because |
|---|---|
| 1 | the fields of the card never came back after the save |
| 2 | no link "+2 more", "+11 more", "View all flagged devices" (3 assertions) |
| 3 | one more read with `approvalId=` after "Clear filters" |
| 4 | one reason in the list instead of two |
| 5 | the page asked before it was left (2 tests: chosen back; proposed by a later read) |
| 6 | the calendar section said "failed to load" on a 403; the payment section had no sentence about access |
| 7 | the class of a locked button was missing |
| 8 | 6 places found by a test that reads the source of `components/settings` |
| 9 | the state in the table was kept on one line. The width itself was measured in a browser, not in a test |
| 10a | "No Gmail mailbox connected yet." beside the message of success |
| 10b | an error at the field with the stored value |
| 10c | the question about unsaved changes on the way to `/login` |
| 10d | the next organization was read at page 3 |
| 10e | the platform default was read and drawn |
| 10f | no notice for a reader |
| Review | the payment read lost its Retry with only one of the two rights; the sentence about the own partner beside "belongs to no partner"; a Gmail list that arrived during a connect gave way to "Loading…" |

## To look at in a browser

1. **Domains, German, window of 1280 px.** An organization with one domain that is only declared (never verified) and one verified domain. Settings of the organization, Domains: the last heading is whole and sorts when it is pressed. Then a window of 360 px: the state stands on one line in the card. In French it may be a little wider than the card (estimated, not measured; older than this change).
2. **Dark theme.** Settings of an organization, Ticketing; and Settings, Ticketing, Categories, edit one: the warning about the SLA of categories can be read.
3. **Security overview.** More devices with a flagged account than the card lists: "+N more" opens the audit of administrators with the list of accounts on "any issue".
4. **A person who may only read organizations** (no tickets, invoices or billing rights). Settings of an organization: Ticketing and Billing show the sentence about access, without Retry; Portal shows "Enable all visibility" paler, as the other locked buttons.
5. **Approvals.** Three waiting requests. Open the link to one, search for it, deny it, press "Clear filters": the other two come back, without a notice.
6. **Scan of two devices** that the server refuses for different reasons: both reasons stand under the button.
7. **First Gmail mailbox.** A partner with a Google Workspace credential and no mailbox: after Connect, "Loading…" and then the mailbox.
8. **Platform administrator without a partner.** Settings of an organization, Approval security: one sentence, no rule and no link.
9. **Portal sign-in that fell back to passwords.** An organization that lost its proven tenant, seen by a person who can read but not edit: the notice is there, both of its buttons are pale and cannot be pressed.

## Decisions for the owner

1. **10c: take the lines below into the two shared files?** Recommended: yes. They were tried here: 312 of 312 tests in 14 files (`useDiscardGuard`, `lib/unsavedWork`, `stores/auth`) passed. They repair it for every form, not only for windows. The repair inside `useDiscardGuard.tsx` was tried too and taken back: many test files stand in for `stores/auth` without `useAuthStore`, and 58 of them broke before the run was stopped.
2. **The audit of privileged access when the scope is unknown for a moment between two organizations.** It then still opens the later page (rare: the stored partner is gone, or the selection is reset). Recommended: leave it.

## Lines for files of others

1. **10c**, three places:

   `apps/web/src/lib/unsavedWork.ts`, after `confirmLeave`:
   ```ts
   /** The session ended: the way to the sign-in page is not the person's choice, so nothing is asked on it. */
   export function leaveWithoutAsking(): void {
     if (held.length === 0) return;
     setLeaving(true);
     clearTimeout(leavingTimer);
     leavingTimer = undefined;
   }
   ```
   `apps/web/src/stores/auth.ts`: `import { leaveWithoutAsking } from '../lib/unsavedWork';`, and in `handleSessionExpired`, directly before `useAuthStore.setState({ sessionExpiredReason: reason });`:
   ```ts
   // Before logout(): the save that ran meanwhile fails with a 401 and goes to the sign-in page too.
   leaveWithoutAsking();
   ```
   `apps/web/src/components/settings/useDiscardGuard.test.tsx`, in the last `describe` (add `act` to the import of the testing library, and `import { handleSessionExpired, useAuthStore } from '@/stores/auth';`):
   ```tsx
   it('does not ask on the way to the sign-in page when the session ended during a save', async () => {
     useAuthStore.setState({ isAuthenticated: true });
     render(<Window dirty busy />);
     expect(confirmLeave()).toBe(false);
     confirm.mockClear();
     act(() => handleSessionExpired());
     void navigateTo('/login');
     expect(confirm).not.toHaveBeenCalled();
     expect(browserAsks()).toBe(false);
   });
   ```
2. **Point 6**, `apps/web/src/components/billing/PaymentsSettingsTab.tsx`, `usePaymentSettings` (not tried): add `denied: false` beside every `error: false` of the state, take `denied` out of it and return it. In `load`, `let denied = false;` before the `try`, `denied = response.status === 403;` before `if (!response.ok)`, and `denied` beside `error: true` in the `catch`. `OrgBillingSettings.tsx` then asks `paymentSettings.denied` instead of `!mayReadPayments`.
3. `apps/web/src/components/settings/portalAccess/PasswordFallbackNotice.tsx`, the comment above the component: "Shown to partner admins on the Sign-in & registration card" becomes "Shown to everybody who reads the Sign-in & registration card (its buttons need the right to edit)".
4. `apps/web/src/components/pam/PamRequestsTab.tsx` keeps its page in the address in the same way as the audit did, so it probably opens a later page after a change of the organization too. Read, not tried. The `useLayoutEffect` of `PamAuditTab.tsx` fits there.
5. Documentation: none of these points needs a change.

## Release note

Settings, security and approvals were repaired in several places. The flagged administrator accounts on the security overview link to their list again. "Clear filters" in Approvals no longer brings back a request that was just decided. A scan of several devices tells every reason for a refusal. Settings that a person may not read say so instead of offering "Retry". Ticket categories with a target of more than one year can be edited again. Warnings in the settings can be read in the dark theme.

## Pull request text

**fix(web): repairs in settings, security, approvals and privileged access**

Refs #14905

Small repairs from a review of the code, one commit for each, each with a test that was red without it.

- **Security:** the flagged accounts that the overview does not list are a link again, also when only their minimum is known. A scan of several devices tells each reason of a refusal once.
- **Approvals:** "Clear filters" takes the filters away and nothing else.
- **Accounting:** a mapping that equals the proposal again is no unsaved change.
- **Missing rights:** the business calendar and the payment settings of an organization say that access is missing, without "Retry". "Enable all visibility" looks as locked as it is. The notice that sign-in with a password is back on is shown to everybody who reads the page.
- **Mailboxes:** the Microsoft 365 card ends its loading when a save takes the place of a retry. The first Gmail mailbox is not followed by "no mailbox connected".
- **Ticket categories:** a stored target of more than one year stays as it is; only a new one is refused.
- **Privileged access:** the audit starts at its first page after a change of the organization.
- **Approval security:** a platform administrator without a partner is no longer shown the platform default as the rule of the organization.
- **Looks:** warnings in the settings can be read in the dark theme. A long state no longer pushes the last column of the domains under the actions.

No change of the API, the database or of who may do what. Settings: no setting is added or moved.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
