# Support mail says when it is off: handoff

Branch: `fix/support-mail-says-when-it-is-off`, from `origin/fix/shared-parts-joined-23`. No pull request is open.

| Point | Result |
|---|---|
| N1 warning while the switch is off | **Fixed now.** Beside the address and on each connected Microsoft 365 and Google mailbox, with "Turn on email-to-ticket". The IMAP card has none. |
| N1 sentence about a connected mailbox | **Fixed now.** It names Microsoft 365, Google Workspace or both, and stands only while the switch is on. |
| N1 empty ticket page | **Fixed now.** Names email and links to `/settings/ticketing#email`. |
| N5 reply box | **Fixed now, words only.** No field was added. |
| N7 reply to the "resolved" mail | **Fixed now.** |
| N16 why a mail is held | **Fixed now**, for quarantined and failed mail. |

None of the points was fixed before, and none was left out.

**Does a partner with the switch off but with a mailbox lose mail right now? Yes, as far as tickets go.** Read in the code, not tried in a running system: the poller does not look at the switch. It takes each new message and moves on; a Microsoft 365 message is also marked as read. `processInboundEmail` then logs it as ignored, with no ticket and no entry in the review queue. Turning the switch on later does not bring it back. The original message stays in the customer's mailbox.

## Deviations

1. **The warning does not say "is not kept".** The server writes an entry for each such mail in the inbound log (the documentation says so too), so that sentence would be untrue. It says instead: "… does not become a ticket, and turning it on later does not bring it back."
2. **N7, switch off:** the mail gets no ticket address as Reply-To, and no request to reply. The ticket address makes no ticket then, while the server's general reply address, used as before, may reach a person.
3. **N5, whole text by email** (a setting that only the API can change): with no mailbox connected the line says "Pat gets your text by email." With one it says "Pat gets an email about your reply.", because a Microsoft 365 mailbox sends the notice only, and the page knows the number of mailboxes, not their kind.
4. **N5, no provider but a mailbox connected:** "No mail provider is set up: Pat gets a notice only if a Microsoft 365 mailbox is connected. It does not contain your text." "Nothing is sent" stands only when no mailbox is connected.
5. **N5, portal login:** the page knows that the ticket belongs to a portal user, not whether that login is still active. The server checks for an active one.
6. **N5, rights:** a person who may not read the ticket settings sees the usual sentence, unless the server says that no provider is set up.
7. **N1, empty page:** the link also needs access to all organizations, because the Email tab cannot load without it.
8. The address row wraps on a small screen, and the reply line wraps instead of being cut.
9. New files: `W/settings/InboundOffNote.tsx`, `W/settings/useConnectedMailboxKind.ts`, `W/tickets/ReplyMailLine.tsx`, `W/tickets/inboundReviewReason.ts`, and two test files.

## Checks

On the final code:

| Check | Result |
|---|---|
| Web, `src/components/settings` | 301 of 301 files, 5,265 tests passed |
| Web, `src/components/tickets` | 64 of 64 files, 1,898 tests passed |
| Web tests that read the source from disk, the `lib/i18n` folder and one file that mounts these cards | 223 of 224 files passed; 5,079 tests passed, 1 failed, see below |
| `npx astro check` | 0 errors, 0 warnings |
| API, worker tests and contracts, inbound email, email templates | 34 of 34 files, 1,222 tests passed |
| API integration tests that touch the worker or inbound email | 16 of 16 files, 210 tests passed, see below |
| API type check of the tests | no errors |
| `pnpm pre-pr` | 70 passed, 0 failed, 0 skipped |

- **The one web failure is not from this change.** `questionsCloseAfterTheChange.test.tsx`, "device groups: a list read before a second change …", also fails on the base branch, 3 of 3 times.
- **Integration:** one test of `defaultInboundAssignee` failed at first, here and on the base branch, because this session sets `ANTHROPIC_BASE_URL`, which the API refuses. Without that variable the file passes.
- **Not run:** the other API integration suites, the RLS coverage suite (no table or access rule changed), the end-to-end tests, and the full web and API suites. The branch has no CI run.

One reviewer read the finished difference, one round. Fixed: the untrue "not kept", the whole-text wording, a failed read that stayed for the session, Spanish and Italian wording, and the link for limited people. Not changed: custom subjects and inactive portal logins (both are in this file).

### Seen red first

- **N7:** 5 of the new tests failed, among them that "reply to this email" was still in the mail with the switch off, on both ways out.
- **N1:** 12 of 13 tests failed without the changed cards (the 13th says that nothing is shown while the switch is on). Both empty-page tests failed.
- **N5:** all 8 failed with "Reply to Pat · via email".
- **N16:** all 14 failed, because no reason was there to find.
- **After the review:** 4 tests failed against the code of before it.

## To look at in a browser

Nothing was looked at in a browser.

1. Ticketing settings, Email tab. Data: a partner with the switch off and an inbound domain. The warning stands under the address, Copy works, and the button turns the switch above on.
2. The same with one connected Microsoft 365 and one connected Google mailbox. All three warnings go with one click on any of them. Try it with the keyboard: the focus moves to the mailbox row.
3. The same as a person without the right to change organizations: no button, but "Ask somebody who may change these settings to turn it on."
4. The same tab without an inbound domain, switch on, with a Google mailbox only: the sentence names Google Workspace.
5. An empty open ticket queue, as a partner person and as an organization person: only the first sees "Set up email-to-ticket".
6. A ticket with a requester email, at 375 px and in German: the reply line wraps and Send stays usable. Repeat with a ticket of a portal user.
7. A server without a mail provider and without a mailbox: the reply box says that nothing is sent.
8. The review queue with one mail from an unknown sender, one that failed the DMARC check, and one failed mail: each shows its reason.
9. Resolve a ticket of a requester without a portal login whose domain is mapped to the organization, then reply to the mail: the reply lands on the ticket and reopens it. Without the mapped domain it does not match.

## Decisions for the owner

1. **Should replies carry the whole text by email, and is that the default?** Still open. Recommendation: offer the switch in the ticketing settings, and keep it off until Microsoft 365 mailboxes can send the text too.
2. **A custom subject for the "resolved" mail can leave out the ticket number.** The mail has no thread headers, so such a reply probably cannot be matched and becomes a new mail. Recommendation: have the server add `[number]` when the finished subject lacks it.
3. **Should a switched-off partner's mailbox be polled at all?** Today its mail is marked as read for nothing. Recommendation: pause the poll while the switch is off, as a piece of work of its own.

## Lines for files of others

**`A/jobs/ticketNotifyWorker.ts` (the public-reply and merge mails):** with the switch off, or with no address, these still ask for a reply by email. The rule is there for the resolved mail in `composeLaidOutRequesterMail`; to use it for the public-reply mail too, take away the condition `if (id === 'ticket_resolved')` and pass `fromMailbox: graphMailbox !== undefined` at that call. The merge mail sets its own address and needs the same rule.

**`packages/shared/src/utils/emailTemplates.ts:256`:** the default text always says `<p>You can also reply to this email.</p>`. It should come from a variable that is empty where no address takes replies.

**`GET /ticket-config`:** `connectedMailboxCount` does not say the kind. With `connectedM365MailboxCount` beside it, the reply box can be exact in every case.

**`D/features/ticketing.mdx`:**

- Line 361, last sentence, replace with: "It applies to every delivery path: the native inbound address and connected Microsoft 365 and Google Workspace mailboxes. While it is off, the Email tab shows a warning beside the address and on each connected mailbox, with a button that turns it on."
- After "Switching it off **discards** mail rather than pausing it …", add: "New mail in a connected Microsoft 365 mailbox is still marked as read while the switch is off."
- Line 493, replace with: "The review queue says why each message is held: the sender matches no customer, the sender check failed, the check was for another domain, or the sender could not be verified. An email that failed for another reason reads \"The email could not be processed.\""
- Section "Public replies thread back", add: "The reply box says so before you send, and says when nothing is sent because no mail provider is set up."

One private note for the orchestrator: `apps/api/src/services/inboundEmail/inboundEmailService.ts`

## Release note

Email-to-ticket now says when it is off. While it is off, a warning stands beside your inbound address and on each connected mailbox, with a button that turns it on. The reply box says what the customer really gets by email, the review queue says why a mail is held, and a reply to a "resolved" email now reaches your ticket address. A reply such as a thank-you reopens the ticket, as it does with Microsoft 365 mailboxes already.

## Pull request text

**Title:** fix: say when support mail does not become a ticket

**Body:**

## Summary

- While email-to-ticket is off, a warning stands beside the inbound address and on each connected mailbox, with a button that turns it on. The empty ticket queue names email as a way in.
- The reply box says what the customer really gets by email, and the review queue says why a mail is held, in all 8 languages.
- The "resolved" email carries the ticket address as Reply-To. Where no address takes replies, it no longer asks for one.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** the Email tab of the ticketing settings, the reply box, the review queue, and the "resolved" email

## Type of Change

- [x] Bug fix

## Testing

- [x] Added new tests, seen red first
- [x] The web tests of both folders, the API tests and integration tests of the worker and inbound email, and `pnpm pre-pr` pass
- [ ] Manual testing: not done

## Checklist

- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] Settings, rule 9: no setting is added. Email-to-ticket keeps its home (Ticketing settings, Email tab, partner level, `ticketing.inbound.enabled`). Places where it is configured: 1 before, 1 after; the warnings' buttons use the save of that switch.
- [x] UI coherence: settings page, list page and record page, with the shared `EmptyState`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0.

## Round 2

One commit on `fix/support-mail-says-when-it-is-off`, with the tests first.

| Point | Result |
|---|---|
| 1. Reply box without a mail provider | **Fixed.** "No mail provider is set up: Pat gets a notice only if a Microsoft 365 mailbox is connected. It does not contain your text." 8 languages. |
| 2. Refused "Turn on email-to-ticket" | **Fixed.** `inboundSaveRefusal` in `W/settings/inboundEmailConfig.ts` gives the words for the switch and for the button, for both codes (default assignee, organization). |
| 3. Mail held without a stored reason | **Fixed.** "No customer could be determined for this sender." 8 languages. |
| Comment in `A/jobs/ticketNotifyWorker.ts` | **Corrected**, after reading `threadMatcher.ts`: only the number in the subject matches, and without a portal login the sender's domain must be mapped to the organization too. |
| Release note and pull request text | **Corrected** above, as asked. |

Also corrected above, because they said the same untrue things: deviation 4 and step 9 of the browser list.

**Seen red first:** 5 tests. Two for the reply box and one for the review queue failed with the old sentences. Two for the button failed because the raw text of the server was shown.

**One line for a file of others:** `W/settings/InboundFallbackAssigneeEditor.tsx` has its own copy of the default assignee sentence. It can use `friendly: inboundSaveRefusal(t)` from `./inboundEmailConfig`.

**Checks on the final commit:**

| Check | Result |
|---|---|
| Web tests of the changed files and of the parts that use them | 17 of 17 files, 660 tests passed |
| Worker tests (only a comment changed there) | 4 of 4 files, 140 tests passed |
| Web tests that read the source from disk, and `lib/i18n` | 223 of 223 files, 4,993 tests passed |
| `npx astro check` | 0 errors, 0 warnings |
| `pnpm pre-pr` | 70 passed, 0 failed, 0 skipped |

Not run again in this round: the integration tests. Nothing was looked at in a browser.
