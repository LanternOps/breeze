# Handoff: mails to customers ask for an answer by mail only when it arrives

Branch `fix/mails-ask-for-a-reply-that-arrives`, from `origin/fix/shared-parts-joined-35`. No pull request opened.

| Point | Result | Where |
|---|---|---|
| 1. Public reply and merge mail ask for a reply nobody reads | fixed now | `replyRoute` in `apps/api/src/jobs/ticketNotifyWorker.ts` is the one function that decides; the rule behind `if (id === 'ticket_resolved')` is gone |
| 2. The standard text always asks | fixed now | new variable `{{reply_hint}}` in `packages/shared/src/utils/emailTemplates.ts`, empty where no answer arrives; label in all 8 languages |
| 3. The reply box guesses the kind of mailbox | fixed now | `GET /ticket-config` has `inbound.connectedM365MailboxCount`; `ReplyMailLine.tsx` uses it, and behaves as before without it |
| 4. Own copy of a sentence in the default assignee form | fixed now | `InboundFallbackAssigneeEditor.tsx` uses `inboundSaveRefusal(t)`. It now also has words for `ORG_NOT_ACCESSIBLE`, where it showed the server's raw text |

## Deviations

- **The "ticket received" mail follows the rule too.** The brief names two mails. This third one had "Reply to this email to add more detail; our team will follow up." in its standard text and asked also where only a Google mailbox is connected and no address of Breeze exists. It now uses the same function and variable. Where no answer arrives, the whole sentence is left out, "our team will follow up" included.
- **The merge mail had the sentence in its standard text as well** ("Reply to this email to add more detail; it goes to T-…"). It is now its `{{reply_hint}}`.
- **The merge mail never leaves from the connected Microsoft 365 mailbox** (existing rule, unchanged). With such a mailbox and no address of Breeze it therefore does not ask.
- **The count of Microsoft 365 mailboxes is made in the route**, with the existing `listMailboxConnections`, because `ticketConfigService.ts` and `connectionService.ts` are not in "Yours".
- **More than one commit for some points:** the integration test and the documentation are commits of their own, and so are the corrections after the review.
- A new integration test file, `apps/api/src/__tests__/integration/ticketMailReplyRoute.integration.test.ts`, because the existing one is under `services/inboundEmail/**`.

What happens to a text that a company changed itself: its words stay, also a sentence that asks for a reply. Only fields equal to the standard text are stored as "default", so a company that changed only the subject or heading gets the new standard body. A company can write `{{reply_hint}}` into its own text. Where it is empty there, an empty paragraph can remain, as `{{email_only_hint}}` already does.

## Checks

All run on the final state of the branch. Every file of each run passed in the end.

| What | Files | Tests |
|---|---|---|
| `packages/shared/src/utils` | 92 of 92 | 2,487 passed, 1 skipped |
| Web: `components/settings`, `components/tickets`, `locales`, and all 217 tests that read the source from disk | 582 of 582 | 12,105 passed, 1 todo |
| API: `src/jobs` | 401 of 402, 1 skipped | 7,471 passed, 5 skipped |
| API: services for tickets, incoming mail and mail texts, and all contract tests | 357 of 357 | 11,658 passed |
| API: `src/routes` | 1,286 of 1,286 | 37,703 passed, 13 skipped, 1 todo |
| Integration tests of the worker, the ticket configuration and the mailbox list | 23 of 23 | 272 passed |
| RLS coverage contract | 1 of 1 | 117 passed |
| `npx astro check` | 7,099 files | 0 errors, 0 warnings |
| `pnpm pre-pr` | | 73 passed, 0 failed, 0 skipped |

- In the first integration run `defaultInboundAssignee.integration.test.ts` failed (1 of 8 tests): the work environment had `ANTHROPIC_BASE_URL` set, which the configuration check refuses. Without that variable the file passes, 8 of 8. The other 22 files passed in the first run.
- One reviewer read the finished difference and found nothing serious. Taken over: three untrue sentences in the new documentation, and a test case with a Microsoft 365 mailbox beside the address of Breeze. Its other points are under "Deviations", "Decisions for the owner" and "Lines for files of others".
- Nothing was looked at in a browser.

## Seen red

- Point 1: 9 of 21 new cases failed on the old code (public reply: 4, merge mail: 5), each because the mail asked although no answer arrives.
- Point 2: 16 of 33 cases in the worker test and 5 in the shared test failed before the variable existed.
- Integration, with the old worker and the old texts put back: 2 of 3 failed (Google mailbox: public reply; Microsoft 365 mailbox: merge mail).
- Point 3: 2 route cases and 4 reply box cases.
- Point 4: the `ORG_NOT_ACCESSIBLE` case. The other code was right before and stays right.

## To look at in a browser

1. A ticket whose requester has an email address and no portal login; a mail provider is set up; one Google mailbox connected, no Microsoft 365 mailbox; `fullMessageReply` on (API only). Open the ticket: the line at the reply box says that the requester gets your text by email.
2. The same with a Microsoft 365 mailbox connected (reload, the answer is kept for five minutes): the line says that the requester gets a notice without your text.
3. No mail provider, only a Google mailbox: "Nothing is sent". No mail provider, a Microsoft 365 mailbox: the notice sentence, without "only if".
4. Settings → Partner → Email templates → Public reply notice, Ticket merged and Ticket received acknowledgement, all on default: the text shows `{{reply_hint}}`, the insert buttons have "Reply-by-email hint", and Save without an edit keeps "Using default". The preview has the sentence only once the line for `EmailTemplateEditor.tsx` below is in.
5. The same page in German and at 375 px: the longer label of the insert button wraps and does not push the page wide.
6. Settings → Ticketing → Routing, as a person who may change it: choose a default assignee, take the ticket access from that person in a second window, save: the message is the same as on the Inbound email card.

## Decisions for the owner

1. **With the switch off, where does an answer go that the customer writes anyway?** The mails no longer lead it to the address that drops it (as the resolved mail already did). Without a Reply-To, `services/email.ts` uses the reply address of the company's own sender domain, else `EMAIL_REPLY_TO` of the server, else the From address. Recommendation: leave it, a person may read it there; before, it was discarded for certain.
2. **The mail with a reply approved for the AI assistant still asks always.** Its locked line says by default "Reply to this message to reach our team." and comes from `packages/shared/src/validators/aiReplyDisclosure.ts`; a company can word it. Recommendation: a second standard line without that sentence, chosen by the same rule, as work of its own, because the line is versioned.
3. **A company with only a Google mailbox gets no answers by mail.** The mails could carry the address of that mailbox as Reply-To. That changes how an answer finds its ticket, so it is not done. Recommendation: do it as work of its own.

## Lines for files of others

- `apps/web/src/components/settings/EmailTemplateEditor.tsx`, in `SAMPLE_VARS` after `email_only_hint` (without it the preview leaves the sentence out):
  ```ts
  reply_hint: 'You can also reply to this email.',
  ```
- `apps/web/src/components/settings/inboundEmailConfig.ts`, in `InboundConfig`, in place of the comment above `connectedMailboxCount` and that line:
  ```ts
  // Connected mailboxes of every kind (Microsoft 365 and Google). Absent on an older API -> 0.
  connectedMailboxCount?: number;
  // How many of them are Microsoft 365 mailboxes, which also send. Absent on an older API -> not known.
  connectedM365MailboxCount?: number;
  ```
  After that, `sentFromMailbox` in `ReplyMailLine.tsx` can take a plain `InboundConfig`.
- `apps/docs/src/content/docs/deploy/custom-sender-addresses.mdx`, about line 253, after "so a customer's reply lands back on the ticket.":
  ```
  While email-to-ticket is off, ticket email sets no Reply-To and does not ask for a reply.
  ```

## Release note

Mails about tickets ask the customer to answer by email only where the answer arrives. With email-to-ticket off, or with no address and no Microsoft 365 mailbox that takes mail, the public-reply, merged-ticket and ticket-received mails no longer ask, as the resolved-ticket mail already did. Mail texts that you wrote yourself stay as they are; the new variable `{{reply_hint}}` puts the built-in sentence into them. The reply box of a ticket now says exactly what the customer gets when a Google or Microsoft 365 mailbox is connected.

## Pull request text

**Title:** fix(tickets): mails to customers ask for an answer by mail only when it arrives

**Body:**

Refs #14905

With email-to-ticket off, or with no address that takes mail, the resolved-ticket mail already left out the sentence that asks for a reply. The public-reply, merged-ticket and ticket-received mails still asked, and the answer was lost.

- One function, `replyRoute` in `ticketNotifyWorker.ts`, decides for every ticket mail whether an answer arrives and where its Reply-To leads. While email-to-ticket is off, no ticket mail leads an answer to the address that discards it.
- The sentence moves out of the standard texts into a new variable, `{{reply_hint}}`, which is empty where no answer arrives. A text that a company wrote itself keeps its words.
- `GET /ticket-config` returns `connectedM365MailboxCount` beside `connectedMailboxCount`, so the reply box of a ticket says exactly what the customer gets. Without the field it behaves as before.
- The form for the default assignee of incoming mail uses the shared words for a refused save.

Who gets a mail and when, and how an answer finds its ticket, do not change. No migration and no new setting.

**Tests:** each ticket mail with the switch off, on without an address, on with the address of Breeze, a connected Microsoft 365 mailbox and a connected Google mailbox; an integration test with both kinds of mailbox on real rows; the route and the reply box with and without the new field.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MkKqhpTafgmZHaAjUD
