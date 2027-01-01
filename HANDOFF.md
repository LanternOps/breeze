# HANDOFF: the customer portal, requests and approvals in the words of an office

Branch: `fix/portal-requests-and-words`, from `origin/main` at `264f33fea7`. No pull request is open. No migration, nothing under `apps/api`.

| Point | Result | In short |
|---|---|---|
| P8 After an answer the page still waits for it | **fixed now** (request page only) | When the newest reply is the customer's, the request page says "Your last message reached your IT team. If they asked you for something another way, answer here." and the mark says "You replied". "Your reply was sent." is now visible. The list still says "Awaiting your reply"; it needs the API. |
| P14 Approving work | **fixed now** | Deadline with date and in words, a second step that repeats the work and the amount, one sentence on what happens next, "Decline" instead of "Deny". |
| P16 Words of technicians | **fixed now** in the files of this task | The same words in files of others are listed below. |
| P22 "Show history" that shows nothing | **fixed now** | "No earlier deliveries yet"; the button opens and closes and is spoken as such; its own text when loading fails. |

No point was fixed already, and none was left out.

## The new words

| Before | Now |
|---|---|
| No SLA configured | nothing |
| SLA breached | Later than planned |
| SLA at risk / paused / on track / met | Due soon / Time paused / On time / On time |
| Incident / Service request / Problem / Change | Something is broken / A question or request / A recurring problem / A planned change |
| SNMP devices polling / Monitors down | Devices sending readings / Checks failing now |
| Hostname / MAC address (columns) | Name / Hardware address |
| Reachability and monitoring status for your network assets. | Which devices are on your network, and whether they can be reached. |
| Recovery readiness, `82` (device table) | Recovery score, `82 of 100` (the API limits the score to 0–100) |
| Runbooks / Baselines / Delivery evidence | Guides / Standard setups / Proof of delivery |
| Delivered (artifact held by your IT team) | Your IT team keeps the proof of delivery. |
| Deliverable (column) | Service |

## Deviations

1. **Three tests outside "Yours" changed**, because they fix the behaviour or words changed here: `C/TicketList.test.tsx` (words of `ticketMarks.ts`), `C/ApprovalsList.test.tsx` (one line: the second press), `P/pages/service/index.test.ts` (one sentence).
2. **The mark at the top of the request** says "You replied" while the stored status stays `pending`. The brief named the two texts but no replacement for the mark.
3. **Automatic lines do not count as a reply.** An approval decision is stored as a public line under the customer's name. Without this rule, approving work would have looked like an answer to the question.
4. **A colleague's reply counts** as the customer's side.
5. **Words that the brief did not give** were chosen here: the network words, the four other target states, "A recurring problem", "A planned change", "Standard setups".
6. **"IP address" stays**; it is what support asks people for.
7. **A pending request whose time has run out**, seen by someone without the form, now says "This request has expired. Contact your service provider." instead of "No action is needed from you right now."
8. **Left as it was:** if a decision fails for an unknown reason, the panel still shows the server's own message. A test fixes that, and the finding did not name it. "(degraded)", "unverified assets" and "Device backup readiness" also stay.

## Checks

| Check | Result |
|---|---|
| All tests of `apps/portal`, on the final code | 160 of 160 files, 1861 of 1861 tests passed (before the work: 160 files, 1827 tests) |
| `npx astro check` in `apps/portal` | 359 files, 0 errors, 0 warnings |
| `pnpm pre-pr` | 60 passed, 0 failed, 0 skipped |
| API and integration tests | not run: no route or service changed |
| Reviewer subagent, one round | no critical finding; three fixed, the rest is under "Decisions" and "Lines for files of others" |

**Seen red first:** 57 tests in 9 files, each on the old word or the missing behaviour, for example "expected 'We need something from you to keep go…' to be 'We have your reply…'". After the review, 3 more: the deadline still shown after a decision (2) and the decline step that read like an approval (1).

**Not proven by a red test:** that the focus moves to the message after a failed decision. The test environment does not drop the focus from a disabled button. It was checked in the browser instead.

## Looked at in a browser

Dev server, made-up API answers, Chromium at 360 and 1280 px: request before and after a reply and after a reload, the list, all steps of an approval, network, backups, documents, service with open, empty and failed history.

- No page is wider than the screen.
- A double click on "Approve" opens the second step and sends nothing.
- Enter on the second step goes back, and the focus returns to the button that was pressed.
- After a decision or a failure the focus is on the message.

## To look at in a browser

1. **Screen reader, reply:** a request with status `pending` whose newest public comment is from a technician. Send a reply; "Your reply was sent." must be read once.
2. **Screen reader, approval:** a pending request with an amount, signed in as approver. Press "Approve"; the question, the work and the amount must be read.
3. **Screen reader, history:** one service without occurrences and one with some. The button must be read as closed or open, and the empty text must be read.
4. **Dark mode:** the second step, for approving and for declining, and the green confirmation. Data as in 1 and 2.
5. **Real data:** approve a request on a full stack, with an email that names a deadline. The date in the portal is in the reader's own time zone, with its name; compare it with the email.
6. **Target in the list:** support usage switched on and a request without a target. There must be no text, only a few pixels of space (see the line for `TicketList.tsx`).

## Decisions for the owner

1. **Should a customer's reply change the status from `pending`?** Recommendation: yes, to `open`, in the API. Then the list, the technicians' queue and the page agree.
2. **If not: a field for the list**, for example `lastReplyBy: 'customer' | 'team'`. Recommendation: only if decision 1 is no.
3. **Softened in round 2.** If a technician sets the request to pending without writing a public reply, for example after a phone call, the customer's older message is still the newest one. The page cannot see this, so it now also asks the customer to answer there. Decision 1 solves it fully.
4. Settled in round 2: "Later than planned".
5. Settled in round 2: "Any cost appears on your invoice."

## Lines for files of others

**`C/TicketList.tsx`**, in `TicketSlaBadge`, before `return (`; today a request without a target leaves an empty line in the list:
```tsx
  const label = ticketSlaLabel(sla.status);
  if (!label) return null;
```
and `{label}` in place of `{ticketSlaLabel(sla.status)}`. Then the check in `C/TicketDetails.tsx` around the badge can go.

**`C/BackupOverview.tsx:161`**:
```tsx
        lede="Whether your devices are backed up, and how well they could be restored."
```
**`C/BackupOverview.tsx:218-219`**, with `C/BackupOverview.test.tsx:143` and `:268` ("Recovery score"):
```tsx
        <LedgerRow testId="portal-backup-overview-readiness" label="Recovery score">
          <Figure
            value={overview.meanReadinessScore === null ? null : `${Math.round(overview.meanReadinessScore)} of 100`}
          />
```

**`A/services/ticketApproval/decisions.ts:235`**; the customer reads this line in the request:
```ts
    approved ? `Customer approval granted by ${who}.` : `Customer approval declined by ${who}.`);
```
The words of the approval emails to customers should be checked for "deny" and "denied" at the same time; I did not read those templates.

**`apps/docs/src/content/docs/features/ticket-customer-approval.mdx`**
- line 79: `They can approve or decline.`
- line 82, replace "To decide, the approver types their **name** and chooses **Approve** or **Deny**, with an optional note." with: `It also shows until when the request can be decided. To decide, the approver types their **name**, chooses **Approve** or **Decline**, with an optional note, and confirms in a second step that repeats the work and the amount.`
- line 90: `The ask and a link to approve or decline in the portal`
- line 92: `Confirmation that the request was approved or declined`

**`apps/docs/src/content/docs/features/portal.mdx:296`**, replace "how many SNMP devices are being polled, and how many monitors are currently down" with: `how many devices are sending readings (SNMP), and how many checks are failing now (monitors that are down)`.

**`apps/docs/src/content/docs/features/portal.mdx:366`**, add: `The customer sees them under the headings Guides (runbooks), Standard setups (baselines), Policies and Proof of delivery (evidence).`

The public trust pages (`P/components/trust`) also use "evidence" and "baseline". They are written for auditors in eight languages, so I recommend leaving them.

## Release note

**Customer portal: clearer requests and approvals.** After a customer answers, the request itself confirms that the message arrived. Approval requests show until when to decide, ask for a second confirmation that repeats the work and any amount, and say whether part of the work needs another approval. Requests, network, backups, documents and service use everyday words instead of technical ones. The service history can be opened and closed, and says so when it is empty.

## Pull request text

**Title:** fix(portal): confirm replies, ask twice before approving, and use office words

**Body:**

Refs #14905

The customer portal is read by office people. Four things on it were unclear to them.

- **Requests:** after the customer answers, the text in the request says "Your last message reached your IT team. If they asked you for something another way, answer here." The mark in the request says "You replied", and "Your reply was sent." is visible after sending. The stored status does not change. Automatic lines, such as an approval decision, do not count as a reply.
- **Approvals:** the panel shows the deadline with its date and in words. Approving and declining each need a second press, in a step that repeats the work and any amount. The answer says that the approval is saved, whether part of the work needs another approval, and that any cost appears on the invoice. "Deny" is now "Decline".
- **Words:** request types, targets, network figures, recovery scores, document groups and service columns use everyday words. In the request, a missing target shows nothing. In the backup device table, a score reads "82 of 100".
- **Service history:** the button opens and closes, and is announced that way. An empty history says "No earlier deliveries yet", and a failed load shows our own text with another try.

**Tests:** all of `apps/portal` (160 files, 1863 tests), `astro check`, `pnpm pre-pr`. The pages were viewed at 360 and 1280 px with made-up API answers, before the last change of sentences.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

## Round 2

| Point | Done | Seen red first |
|---|---|---|
| 1. Work that is held again | `stillHeldEntryCount` above 0: "Your approval is saved. Part of this work needs another approval." | yes, 1 new case |
| 2. "carries on" | "Thank you. Your approval is saved and your IT team can see it." | yes, 3 tests |
| 3. Cost | "Any cost appears on your invoice." after every approval | yes, in the same tests |
| 4. Newest message is the customer's | "Your last message reached your IT team. If they asked you for something another way, answer here."; the mark says "You replied" | yes, 5 tests |
| 5. Target missed | "Later than planned" | yes, 2 tests |

Together 11 tests were red, each on an old sentence. One more new test was green from the start and only guards: after declining, the API reports all the work as still held, and the page must not speak of another approval then.

**How I read point 3:** "for every request" includes the answer of point 1, so the cost sentence follows there too. It is not shown after declining.

**Open point on "You replied" and "Your last message":** a colleague's reply counts as the customer's side, and the page does not know who is reading. If a colleague wrote last, "You" means the customer's company, not the reader. I kept your words. If that is too loose, "Reply sent" for the mark is true for both.

**Checks on the final code**

| Check | Result |
|---|---|
| All tests of `apps/portal` | 160 of 160 files, 1863 of 1863 tests passed |
| `npx astro check` | 359 files, 0 errors, 0 warnings |
| `pnpm pre-pr` | 60 passed, 0 failed, 0 skipped |
| Browser | not looked at again; only sentences changed. To look at: the longer sentence and the three-sentence answer at 360 px, with a `pending` request the customer answered last, and an approval whose answer has `stillHeldEntryCount: 1` |

**Changed above in this file:** the table of points, the new words, deviation 2, decisions 3 to 5, the release note and the pull request text. "Client only: no API change" is out. The checks and the list of red tests further up describe round 1.

**Two more sentences for `apps/docs/src/content/docs/features/portal.mdx`**

About line 385, replace "The ticket list and detail show the ticket's [type](/features/ticketing/#ticket-types) (Incident, Service request, Problem or Change) as a label beside the number; customers cannot choose it, so a portal ticket starts as an Incident until a technician changes it." with:

```
The ticket list and detail show the ticket's [type](/features/ticketing/#ticket-types) beside the number in everyday words: **Something is broken** (Incident), **A question or request** (Service request), **A recurring problem** (Problem) or **A planned change** (Change); customers cannot choose it, so a portal ticket starts as **Something is broken** until a technician changes it.
```

About line 407, replace "Turning on **Support usage** visibility adds two things to the customer's view: an SLA badge on tickets in the list (the ticket detail always shows one), and a month-to-date total of billable support time." with:

```
Turning on **Support usage** visibility adds two things to the customer's view: an SLA badge on tickets in the list, and a month-to-date total of billable support time. The ticket detail shows the badge with or without this setting. The badge reads **On time**, **Due soon**, **Time paused** or **Later than planned**, and a ticket without an SLA target has none.
```

The last half sentence is fully true for the list once the line for `TicketList.tsx` above is in.
