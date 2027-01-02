## State
Finished

# A weak line, two tabs and two people

Base: `fix/shared-parts-joined-61` at `71d4409df7`. Read only: no product code was changed.
`W/` = `apps/web/src/components/`, `L/` = `apps/web/src/`, `A/` = `apps/api/src/`.

## In short

- **Lost answer after the server did the work:** the page says "failed, retry" and the retry makes a second one. This is so for a ticket reply (the customer gets two mails), a new ticket, a new or duplicated quote, a blank invoice and a new policy. Logged time and parts also get a second one, but there the page warns first.
- **Two tabs or two people on one policy:** the later save silently puts back the older values of the other. Both see "saved".
- **Two people on one ticket:** the second one's resolution note is thrown away, and the page says "Resolved".
- **Slow line:** sound nearly everywhere. Only "Resolve" stays pressable.
- **Already right:** sending an invoice, running a script, stopping a timer, the lines of a quote, and the text of somebody whose record is deleted or sent meanwhile.

The same small repair fits most of the first group. The house already has it (`watchOutcome` in `L/lib/billingWrite.ts`); these forms do not use it.

## How it was measured

A local stack, a real browser, and requests held or cut with Playwright `route`. "Slow" = each answer 8 s late. "Cut before" = the request never reaches the server. "Cut after" = the server did it, the answer is lost. In both cuts the line stays dead for 20 s, then the same button is pressed again. Rows were counted in the database, mails in a local mail sink. Each case ran once unless a line says otherwise.

Words used below: **seen** = happened in the browser; **read** = only read in the code; **tried** = the repair was made in a scratch copy, with a test that fails without it and passes with it.

---

## Findings, worst for a person first

### 1. A reply is sent twice to the customer (seen, repair tried)
- **Did:** wrote a public reply and pressed Send; the answer was lost; pressed Send again.
- **Came:** "Reply failed. Retry.", with the text back in the box. After the second press: 2 comments and 2 mails to the customer.
- **Should:** "No answer came back, so it is not known whether this was sent", and the conversation is read again so the person sees the reply that is already there.
- **Where:** `L/stores/ticketSessionStore.ts:388-415` (`send`, text at `:403`). `W/tickets/TicketComposer.tsx:371-413` gives the text back.
- **Repair:** `watchOutcome` in `send`, then reload the page or the thread. About 7 lines. This stops the wrong words; a fast second press can still double. The full repair is a request key that the server remembers.

### 2. A policy save silently undoes what the other person just saved (seen, two tabs and two people)
Both had the same policy open.
- **Settings of a feature.** First set "retention" from 30 to 60 and saved. Second changed only "events per cycle" from 100 to 200 and saved.
  - **Came:** "Saved" for both. Stored: retention **30**, events 200. The first change is gone, and it may now go out to devices.
  - **Where:** `W/configurationPolicies/featureTabs/useFeatureLink.ts:50-66`, which sends all settings of the tab; `A/routes/configurationPolicies/featureLinks.ts:831`, which takes them without a check.
  - **Smallest repair (not tried, it touches the API):** the page sends the `updated_at` of the link it read, and the server answers 409 if it has moved. The page then says "changed meanwhile" and keeps what was typed. `A/routes/groups.ts` already works with such an `expectedUpdatedAt`. The link table and the policy table both have the column already.
- **Name and description.** First changed the description, second only the name.
  - **Came:** "Policy details saved" for both. The description of the first is gone.
  - **Where:** `W/configurationPolicies/page/PolicyDetailsForm.tsx:49-54`, which always sends both fields.
  - **Repair (tried):** send only the field that changed, 2 lines. One existing test expects both fields and must change with it ("the details form saves through runAction and Cancel restores").

### 3. The second person's resolution note is thrown away, and the page says it worked (seen, two tabs and two people)
- **Did:** both had the resolve form open. The first resolved with a note. The second wrote their own note and pressed Resolve.
- **Came:** the second sees "Resolved". Only the note of the first is stored. The second note is in no field and no comment, and the form is emptied. (One mail only, which is right.)
- **Should:** "This ticket was already resolved by …; your note was not saved", with the text still there.
- **Where:** `A/services/ticketService.ts:1912-1915` answers the unchanged ticket as a success; `W/tickets/TicketWorkbench.tsx:792-845` then clears the note.
- **Repair (not tried):** the service already has `refuseUnchanged` (409 `UNCHANGED`), used by the bulk route. Use it on the single route when a note comes along. The form already stays open, with the text, on any refusal. Mind the connection to finding 9: a second press after a lost answer would then get that 409 too, so the page should read the ticket before it says anything.

### 4. A new ticket is made twice (seen, repair tried)
- **Did:** pressed Create; the answer was lost; pressed again.
- **Came:** "Ticket creation failed. Retry." and then 2 tickets.
- **Should:** say that it is not known, and point to the ticket list.
- **Where:** `W/tickets/CreateTicketPage.tsx:293-357` (text at `:335`).
- **Repair:** `watchOutcome`, 4 lines. A request key on the server would end it for good.

### 5. A second policy, quote or invoice draft is made (seen)
| What | Words on the page | After the second press | Where |
|---|---|---|---|
| New policy | "The policy could not be created." (three times) | 2 policies, the first one empty and inactive | `W/configurationPolicies/page/usePolicyDraft.ts:128-190` |
| New quote | "Could not create a draft quote." | 2 drafts | `W/billing/quotes/QuotesPage.tsx:211-237` |
| Duplicate a quote | "Could not duplicate the quote." | 2 copies | `W/billing/quotes/QuotesPage.tsx:247-272` |
| Blank invoice | "Could not create a draft invoice." | 2 drafts | `W/billing/InvoicesPage.tsx:320-345` |

- No customer sees these, but the copies stay in the lists.
- **Repair:** `watchOutcome` plus reading the list again. Tried for Duplicate (with a test); the same lines were put in New quote without a test of their own. Not tried for the invoice and the policy.

### 6. The first save of a policy feature can end in a dead end (seen)
- **Did:** set up a feature for the first time; the answer was lost; pressed Save again.
- **Came:** "Something went wrong" three times on one screen. Then, on the second press, "Feature type "event_log" already linked to this policy", also three times. The setting **is** saved. The page still takes it for new, so Save meets the same refusal until the page is loaded again.
- **Should:** read the policy again and show the saved settings.
- **Where:** `W/configurationPolicies/featureTabs/useFeatureLink.ts:50-108`; the refusal is at `A/routes/configurationPolicies/featureLinks.ts:813`.
- **Repair (not tried):** on an unknown outcome or this 409, read the policy's features again. Also show the error once, not three times.

### 7. Sending a quote: the page does not come back by itself (seen)
- **Did:** sent a quote; the answer was lost.
- **Came:** "Could not send the proposal." and, next to it, "On hold until this quote can be read again … may already have been sent. Retry". The mail went out. More than 36 s later, with the line long back, the page still stood like that, so the 30 s in which one can undo passed unseen.
- **Good:** the button is held, so there is no second mail. Two people sending the same quote: the second gets "Only a draft can be sent".
- **Should:** one message, not two that disagree, and a new read as soon as the line is back.
- **Where:** `W/billing/quotes/QuoteActions.tsx:608-688`.
- **Repair (not tried):** drop the "Could not send" toast on an unknown outcome, and repeat the failed read every few seconds or on the browser's `online` event. Nothing in the web app listens to `online` today. The invoice page waits for "Retry" in the same way, but its words are right.

### 8. Two people answer the same customer without knowing it (seen)
- **Did:** one wrote a reply while the other sent an answer, or resolved and closed the ticket.
- **Came:** nothing new on the writer's screen. The comment was not there after 45 s; the status still said "New" when it was looked at, 4 s after the other closed the ticket. The reply then went out to a closed ticket without a word. The other answer does show when the person comes back to the window from another one.
- **Should:** a line above the box, "… has answered meanwhile", before Send.
- **Where:** `W/tickets/TicketWorkbench.tsx:308` and `:591-596`: read once, and on a timer or billing change; nothing while the page just stays open.
- **Repair (not tried):** read the ticket quietly every 20–30 s while there is text in the box, or once at Send, and show the line if there is a newer comment or status.

### 9. Resolve can be pressed again and again (seen, repair tried)
- **Did:** pressed Resolve three times while the answer was slow.
- **Came:** the button does not change and stays pressable, so the page does not say that it works. 3 requests, "Resolved" shown twice. No harm: 1 comment, 1 mail.
- **Should:** "Resolving…", and not pressable.
- **Where:** `W/tickets/TicketComposerZone.tsx:127-136` and `:157-165` (the pending form; only read); `W/tickets/TicketWorkbench.tsx:792` and `:847`.
- **Repair:** return early when `savingStatusRef.current.has(ticketId)`, one condition in each of the two functions. Tried for Resolve with a test, set but not tested for the pending form. The busy look needs one more state.

### 10. Another organization in one tab changes the other tab at its next page (seen)
- **Did:** two tabs on organization A; chose B in the first; then opened "New ticket" in the second.
- **Came:** the second tab stays on A, and says so, as long as its page stays. Its next page is B, without any word. The header does say B.
- **Should:** keep the tab's own choice, or say "the organization is now B, because it was changed in another tab".
- **Where:** `L/stores/orgStore.ts:442-450`: the choice is kept once for all tabs and read at each page load.
- **Repair (not tried):** keep the choice also in `sessionStorage` and prefer that. This is a product decision, because some people will expect the tabs to follow each other.

### 11. Wrong words, no harm done (seen)
All after a lost answer. In each case the server had done it.

| What | First words | Second press | Where |
|---|---|---|---|
| Add a person | "Failed to send invitation" | "User already exists in this scope". 1 person, 1 mail, but nothing says that the invitation went out | `W/settings/UsersPage.tsx:270-311` |
| Start a timer | "Failed to start timer." | "A timer is already running — stop it first." 1 entry | `L/lib/timerActions.ts:164-180` |
| Resolve a ticket | "Resolve failed. Retry." | "Resolved". 1 mail | `W/tickets/TicketWorkbench.tsx:792` |
| Refuse a request | "Failed to submit the decision" | "This request was already decided, or it has expired." 1 decision | `L/lib/intentApprovals.ts:682` |
| Change policy details | "Failed to update policy" | saved | `W/configurationPolicies/page/PolicyDetailsForm.tsx:57` |
| Terms of a quote | "Could not save terms." and "Unsaved" | not pressed; the text was saved | `W/billing/quotes/QuoteEditor.tsx:557-571` |

- **Repair:** the same `watchOutcome` words as above.

### 12. Logged time and parts: the page warns, but a second press still doubles (seen)
- "No answer came back, so it is not known whether this was saved. Check the entries before you try again." This is right. But the list beside it could not be read either and waits for "Retry", and Save stays pressable: 2 entries, 2 parts.
- **Where:** `W/tickets/TicketQuickTimeEntry.tsx`, `W/tickets/TicketPartsCard.tsx`.
- **Repair (not tried):** hold Save until the list has been read again, as the quote page does.

### 13. The name of a device: the last save wins without a word (seen)
- Both changed the display name; both saw "Display name saved"; the second name stays. One short field, so small.
- **Where:** `W/devices/DeviceInfoTab.tsx:770-800`.

---

## What was sound

**Slow (8 s):**
- New ticket, reply, new quote, duplicate quote, new invoice, add a person, new policy, both policy saves, log time, add a part, start and stop a timer, send a quote, issue and send an invoice, run a script, refuse a request: the button is off or refuses a second press, and exactly one result came.
- All of them change their word ("Creating", "Issuing…"), except Duplicate quote, which is an icon that only goes off. (The button of a new policy was not read while it waited; 1 policy was made.)
- Find a device: a late answer to the older search did not replace the newer one.
- Text typed into the reply box while a reply goes out is kept.

**Cut before the server:** every second press made exactly one.

**Cut after the server:**
- Issue and send an invoice: "not known", read again, 1 mail.
- Run a script: "not known", with a link to the list of runs, 1 run.
- Stop a timer: the window says that the timer has stopped and that the text may already be saved.

**Two tabs and two people:**
- Quote lines: price changed in one, quantity in the other, both kept.
- Quote, policy or ticket deleted, or quote or invoice sent, while the other types: a clear refusal, and the typed text stays.
- Timer stopped in one tab and a new one started: the old stop window does not stop the new timer and offers the text for copying.

---

## Packages (no file in two of them)

| | Package | Findings | Files |
|---|---|---|---|
| A | The ticket: reply, resolve, somebody else was here | 1, 3, 8, 9, part of 11 | `L/stores/ticketSessionStore.ts`, `W/tickets/TicketWorkbench.tsx`, `W/tickets/TicketComposer.tsx`, `W/tickets/TicketComposerZone.tsx`, `A/services/ticketService.ts`, `A/routes/tickets/` |
| B | New ticket | 4 | `W/tickets/CreateTicketPage.tsx` |
| C | Policies: no silent overwrite, no dead end, no second one | 2, 5 (policy), 6, part of 11 | `W/configurationPolicies/**`, `A/routes/configurationPolicies/**`, `A/services/configurationPolicy.ts` and the shared policy validators |
| D | Quotes | 5 (quotes), 7, part of 11 | `W/billing/quotes/**` |
| E | Invoices | 5 (invoice) | `W/billing/InvoicesPage.tsx` |
| F | Time and parts | 12, timer part of 11 | `W/tickets/TicketQuickTimeEntry.tsx`, `W/tickets/TicketPartsCard.tsx`, `L/lib/timerActions.ts` |
| G | People, approvals, devices | rest of 11, 13 | `W/settings/UsersPage.tsx`, `L/lib/intentApprovals.ts`, `W/devices/DeviceInfoTab.tsx` |
| H | Organization per tab (decide first) | 10 | `L/stores/orgStore.ts` |

- **Order:** A, C, B, D; the rest when there is time.
- **Shared text files:** A to G each need one or two sentences in `L/locales/*`. Let each package write in its own file (tickets, policies, billing …). A, B and F all use the tickets file: do them one after the other, or add the sentences first in one small change.
- The present sentence `ticketTimeBilling.toast.notKnown` speaks of "entries"; replies and tickets need their own.
- **The full repair**, a request key that the server remembers, is not in a package. It touches many routes and needs a design of its own.

## What was tried, with numbers

- The repairs of 1, 2 (name and description), 4, 5 (quotes) and 9 together: 5 product files, 24 added lines, in a scratch copy that is now deleted.
- Five test files that touch them: with the repairs 330 of 331 pass. The one that fails is the test named in finding 2, which expects the old body.
- The 5 new tests fail on the unchanged code and pass with the repairs.
- No type check and no full test run was made on the scratch copy, and the repaired pages were not opened in the browser.

## What was not reached

- **Approving** a request: it asks for a registered approver device. Only refusing was walked. Two people deciding the same request was not walked either.
- **Issuing an invoice without sending it**, and building an invoice from open work.
- Autosave under a weak line: only the terms of a quote. Not the lines, the cover page, nor the invoice editor.
- A script run on a device that is connected: the test devices are offline, so the run was only queued.
- Changing a person, a role, a site; activating a policy and assigning it to devices.
- Policy settings: only the event log tab was walked. The other tabs use the same save function (read).
- Two tabs or two people in the first save of the same feature.
- Live updates (the event socket) under a cut line, and the phone width.
- A device removed while somebody edits it.

## Decisions taken without asking

- Several small commits on this branch instead of one that is rewritten, so that no pushed history was changed. Each touches only this file.
- The second person was a technician with access to all organizations, made only in the throwaway database.
- "Press again" means 20 s after the cut, by hand. No page was found to repeat a save by itself.
- The stack is down, the `.env` is deleted, and the scratch copies are removed.
