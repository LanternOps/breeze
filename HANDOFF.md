# Time and invoice on the ticket, and Back to the list of tickets

Branch `fix/time-and-invoice-on-the-ticket`, from `origin/fix/shared-parts-joined-51`. No pull request is open.

| Point | Result |
|---|---|
| 1. A time row on a ticket | **Was fixed already** (commit `6294d5b73c`, the row wraps). Measured at 360, 375, 768, 1024 and 1280 px in English and German: nothing overlaps, nothing leaves the card, the name is whole. Only a long note after the name is shortened. Nothing changed. |
| 2. Two buttons lose the focus | **Was fixed already.** `TicketInvoiceAction.tsx` and `TicketTimeBilling.tsx` (commit `e52c857f43`) use `aria-disabled`. Checked in a browser, with Escape in the invoice window. Only a test for that Escape is new. |
| 3. The customer said no | **Fixed now**, on the ticket and on the timesheet |
| 4. Dates of the invoice list | **Fixed now** |
| 5. Choosing a ticket loses the focus | **Fixed now** |
| 6. Canned responses | **Fixed now** |
| 7. Back on the list of tickets | **Fixed now** |
| 8. The window that stops a timer | **Fixed now.** The clock in the header already stood still once a read said that the timer is gone. What was left: a stop refused with `NO_RUNNING_TIMER` was not taken as an answer, so the clock ran on when the read after it failed. |

## Deviations

- **Point 3:** the chip needs the state of the request for everybody, so a person without `time_entries:manage_billing` now sends one `approval-summary` request for each ticket with held time. Before, only people with that right did. Write off reads together with the chip and no longer waits for the permissions, or the two would ask twice when the permissions arrive late. Who sees the button is unchanged. Both also read again when a timer starts or stops, as the approvals panel beside them does.
- **Point 6:** two lines in `TicketWorkbench.tsx` (the import and the condition). The existing condition that hides Retry from a person limited to some organizations stays; the server always refuses them. When a Retry is answered with 403, the picker goes and the message "could not be loaded" is still shown once.
- **Point 7:** the three boxes of the page that scroll are marked with `data-main-place`: the list, the archived tickets and the review queue. On a phone `<main>` and the list both scroll, so both places are kept. Each ends on its own when something on the page scrolls it. For `<main>` alone nothing changes.
- **Point 8:** without text the short sentence is also used when the answer to the stop was lost.

## Left as it is

- On a phone the list comes back to its place, but `<main>` does not get its last 32 px back. The page is squeezed for less than a frame while it is drawn, and `mainPlace.ts` takes that for a scroll by the page. It was so before; changing it would change a decided rule.
- German time rows write "2.12 Std." with a point in place of a comma. It was not part of the brief.

## Checks

- Web types (`npx astro check`): 7251 files, 0 errors, 0 warnings.
- `pnpm pre-pr`: 81 checks passed, none failed. Its exit code was not recorded, and the first files of round 2 were put in place while its last type checks ran. The types were therefore checked again at the end.
- Unit tests, wide run: 592 files (tickets, time, lib, locales, every test that reads source from disk, and the users of changed parts). 591 files passed, 1 failed; 11815 tests passed, 1 failed, 1 todo. This was before the two commits that followed the review. Those were checked with 20 files / 709 tests, all passed, and again by the wide run of round 2.
- **The one failure is in the base branch:** `src/components/shared/EntityLink.wholeName.test.ts` names `cisHardening/CisRemediationRow.tsx` and `devices/time/TimeDeviceList.tsx`. This branch changes neither folder.
- Nothing in `apps/api` changes, so no API, contract or integration tests were run.
- One reviewer read the difference of round 1; what was right is fixed.

## Seen red, for the right reason

- 3: the chip on the ticket and on the timesheet said "Awaiting customer approval" after a declined request. The tests of the chip alone were first red because its property is a new one (`entry`), so these two are the proof. After the review: the chip kept its old text after a timer event, and chip and Write off sent two requests when the permissions came late.
- 4: "5/1/2026" in place of "May 1, 2026".
- 5: the focus was on `<body>` after the pick.
- 6: a plain `Error` in place of `HttpError`; Retry was offered after a 403.
- 7: the box stood at 0 in place of 900, in the unit test and in the browser. The test that one box does not end the search for the other was written after the browser had shown that fault on a phone.
- 8: the long sentence without text, in both cases; no message after `NO_RUNNING_TIMER` with a failed read.
- Green from the start, as they guard what worked already: Escape in the invoice window, and the clock that stands still.

## Measured in a browser

Built application, made-up API answers, Chromium.

| | Before | After |
|---|---|---|
| Back to the list, 1280 px: place of the list | 900 → 0 | 900 → 900, also after Forward and Back |
| Back to the list, 360 px: place of the list | 900 → 0 | 900 → 900, also after Forward and Back |
| One step of the wheel while the list loads | | ends the search, the list stays near its top |
| List → ticket → Back | 714, focus on the row | the same |
| Ticket → devices → Back → Back | 714, focus on the row | the same |
| Time rows, 5 widths, 2 languages | no overlap | no overlap, also with the new words |

## To look at in a browser

1. **Chip on the ticket.** Data: a ticket with four held entries whose requests are open, declined, expired and cancelled. Expect "Awaiting customer approval" in amber, and "Not approved", "Approval expired", "Request withdrawn" in grey. Write off is on the last three only.
2. **Chip on the timesheet.** Data: the same entries, in the week of the technician. The same words. Also as a technician without `time_entries:manage_billing`: the words, but no Write off.
3. **Invoices of a ticket.** Data: a ticket with a draft and an issued invoice. Both dates have the form of the time rows, in English and German.
4. **Choosing a ticket, keyboard only.** Data: two tickets. Timesheet → edit an entry → search → Tab to a result → Enter: the focus is on "Change". Enter: it is in the search field. Also in "Create ticket" from an alert, which is a dialog.
5. **Canned responses.** Data: a partner user limited to some organizations, and a full one. The first sees no picker. For the second, block `/ticket-response-templates` in the browser tools: the picker offers Retry.
6. **Back to the list in Safari and Firefox.** Data: 50 tickets. Scroll the list, open a device from the menu, press Back. Only Chromium was measured.
7. **Stop window.** Data: a running timer without a note, and a second device. Open the window, stop the timer on the other device, wait up to a minute: "This timer has already been stopped." and the clock stands still. Repeat with text: the longer sentence.

## Decisions for the owner

1. **"Withdrawn" or "Cancelled"?** The chip says "Request withdrawn", as decided; the approvals panel beside it says "Cancelled" for the same state, in all 8 languages. Recommendation: one word for both. "Cancelled" is the smaller change, as the panel, its messages and the documentation use it.
2. **The last 32 px of `<main>` on a phone** (see "Left as it is"). Recommendation: leave it, as the list itself is what a person looks for.

## Lines for files of others

`apps/docs/src/content/docs/features/ticket-customer-approval.mdx`, about line 71. In place of "Held entries show an **Awaiting customer approval** chip in the ticket time list and the timesheet.":

> Held entries show an **Awaiting customer approval** chip in the ticket time list and the timesheet. Once their request was denied, has expired or was cancelled, the chip says **Not approved**, **Approval expired** or **Request withdrawn** instead.

## Release note

- Held time on a ticket and on the timesheet now says when the customer did not approve it, when the approval expired or when the request was withdrawn.
- Back and Forward return to your place on the list of tickets.
- Choosing a ticket with the keyboard keeps the focus.
- The stop window of a timer no longer speaks of unsaved text when there is none.
- Canned responses that fail to load offer Retry; people who may not use them see nothing.

## Pull request text

**fix(tickets): held time says how its approval ended, and Back keeps the place on the list**

Refs #14905

**Held time.** The chip on a time entry said "Awaiting customer approval" also after the customer had declined. It now reads the state of the request, together with Write off in one request, and says "Not approved", "Approval expired" or "Request withdrawn" in a neutral colour. This is on the ticket and on the timesheet. What can be written off, and by whom, does not change.

**Back on the list of tickets.** The list scrolls in a box of its own, so Back opened it at its top. A page can now mark such a box with `data-main-place`, and `mainPlace.ts` keeps its place beside that of `<main>`. The first wheel, touch, key or press still ends the search, and so do 3 seconds after the load.

**Smaller repairs**
- The invoices of a ticket have their date in the form of the time rows.
- After a ticket is picked the focus is on "Change", and after "Change" in the search field.
- `listCannedResponses` throws an `HttpError`: a refusal hides the picker, any other failure offers Retry.
- The stop window says only that the timer has already been stopped when there is no text to lose, and a refusal because no timer runs counts as knowing it.

**Checked** with unit tests for each change and in Chromium at 360 and 1280 px for the scroll place. All new texts are in all 8 languages.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtbutXxqeMjahWrUELdX2

## Round 2

| Point | Result |
|---|---|
| 1. "Log time" covers the conversation | **Fixed now** in two commits, also for the resolve and the pending form, which stand in the same place |
| 2. "Nobody is emailed" is cut away | **Fixed now** |
| 3. A move deletes waiting drafts | **Fixed now** |
| 4. Removed links stay on screen | **Fixed now** |
| 5. Back in the window, the cards are old | **Fixed now** for time, parts, checklist and related tickets |
| 6. An archived work type | **Fixed now**, one new key in 8 languages |
| 7. "Link to ticket" on correlated alerts | **Left.** This branch has neither side of it: no `onLinked` in `src/components/alerts`, no action "Link to ticket" there, and a group shows no linked ticket, so there is nothing that could be out of date. The same was true of every other branch I searched. The one dialog of a group (`CreateTicketFromAlertDialog`) reads the tickets of the alert each time it opens. |

### Deviations

- **Point 1:** the rule is "a panel is open", not "the workbench scrolls and a panel is open". CSS cannot ask the second, and where the workbench does not scroll the two look the same. In a tall window too (1280 x 1100) the form covered 86 px of the conversation; that is gone as well.
- **Point 1:** opening "Log time" did not put the focus in the form before; it stayed on the button. It is now on the first field (the day), and the pending form does the same. The form is then scrolled into view, so Save is seen at once. Without this, the pending form would open out of sight at the end of a long conversation on a phone.
- **Point 3:** the words of the merge window are "Drafts discarded: 2" (`ticketWorkbench.merge.counts.ticket_drafts`). No new key.
- **Point 5:** each card reads for itself, through a small new file `useReadOnReturn.ts`, which the ticket uses too. A 403 on such a read changes nothing on screen. The checklist skips the answer when it would close a step that is being changed.
- **Point 6:** the server answers the same code for a work type that is unknown for another reason. The sentence then also says "archived".

### Measured in a browser

Built application, made-up API answers, Chromium. Numbers are px, English / German. The banner was a plain box of 48 px put above the page.

| "Log time" open | Conversation covered by the form, before | After | Save in view on opening, before → after |
|---|---|---|---|
| 1280 x 800 | all 240 / all 240 | 0 / 0 | no → yes |
| 1280 x 800 with banner | all 240 / all 240 | 0 / 0 | no → yes |
| 1280 x 720 | all 240 / all 240 | 0 / 0 | no → yes |
| 1280 x 720 with banner | all 240 / all 240 | 0 / 0 | no → yes |
| 768 x 1024 | all 240 / all 240 | 0 / 0 | yes → yes |
| 360 x 740 | 530 of 569 / 558 of 569 | 0 / 0 | no → yes |

Before, the form had a scroll of its own at every size but 768; now it has none at any. How much of the conversation stays in view on opening: 104 / 96 at 1280 x 800, 80 / 72 with the banner, 64 / 56 at 1280 x 720, 40 / 32 with the banner, 240 / 237 at 768, 85 / 69 at 360. The page scrolls to the rest. Nothing is wider than the page.

| Note under the reply field | Before: shown of needed | After |
|---|---|---|
| German, 1280 px | 441 of 653 | whole, 2 lines |
| German, 768 px | 449 of 653 | whole, 2 lines |
| German, 360 px | 153 of 653 | whole, 5 lines |
| English, 1280 and 768 px | whole, 1 line | the same |
| English, 360 px | 189 of 450 | whole, 3 lines |

### Checks

- Web types (`npx astro check`) on the last commit: 7253 files, 0 errors, 0 warnings.
- The asked folders (`src/components/{tickets,time,alerts}`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`) on the last commit: 312 files, 6497 tests passed, 1 todo, none failed.
- Wide run of 683 files, one commit earlier: 681 files passed, 2 failed; 12924 tests passed, 2 failed, 1 todo. One failure is `EntityLink.wholeName.test.ts` from the base branch, as in round 1. The other was ours, in `useStickyScrollPadding.test.tsx`; the last commit fixes it without a change of that test. The wide run was not repeated after it: that commit touches two files of `tickets`.
- ESLint on the changed files: nothing (before the last commit).
- No second review was made: the brief gives one round.

### Seen red, for the right reason

23 tests of 7 files, before any change of the source:
- 1: the zone was still pinned with the form open, and the place kept free for it was 118 px in place of 0. This last test was rewritten once: its first form watched the wrong observer.
- 2: the class `truncate`, for two of the three kinds of recipient.
- 3: no row for the drafts.
- 4: the removed link was still there.
- 5: none of the four cards sent a request. Of the three tests with something half typed, "a step being changed stays" was green from the start; it guards the new read.
- 6: the words of the server.

### To look at in a browser

1. **Log time, Safari and Firefox.** Data: a ticket with a long conversation, a window of 1280 x 720. Press "Log time": the form is whole, Save is in view, the focus is on the day, and the conversation is above it when you scroll. Press "Log time" again: the reply field is pinned at the bottom as before. The same with Status → Pending and → Resolved.
2. **Move with drafts.** Data: a ticket without device, contact and links, with one waiting draft of the assistant. More → Move to another org: "Drafts discarded: 1".
3. **After the move.** Data: a ticket with a related ticket. Move it: the list of related tickets is empty without a reload.
4. **Back in the window.** Data: one ticket in two windows. In the first open "Add part" and type something. In the second log time, add a part, a step and a related ticket. Go back to the first: all four are there, and the text is still in the form. Then stop the server and go back again: no message.
5. **Archived work type.** Data: a time entry with a work type that was archived afterwards. Timesheet → edit → choose another ticket → Save: "This work type is archived. Choose another one."

### Decision for the owner

**Point 7:** which branch has "Link to ticket" on alerts? Recommendation: do this point there, or after that branch is joined. These would then be the lines in `CorrelatedAlertGroups.tsx`: the prop `onLinked` on the dialog that the group opens, with the same function that `AlertsPage.tsx` gives it.

### Lines for files of others

`apps/docs/src/content/docs/features/ticketing.mdx`, line 124, at the end of the paragraph about **Move to another org…**:

> The window lists what the ticket loses in the move: its device, its contact, its links to related tickets and AI drafts that were not sent.

### Release note

- "Log time" on a ticket no longer covers the conversation in a low window, and Save is in view when the form opens.
- The note that nobody is emailed is shown whole.
- Moving a ticket to another organization says that waiting AI drafts are discarded, and the links it removes go from the screen at once.
- When you come back to the window of a ticket, its time, parts, checklist and related tickets are up to date.
- Saving a time entry whose work type was archived says so in your language.

### Lines for the pull request text

**The form stays off the conversation.** "Log time", and the resolve and pending forms, stood in the pinned zone of the composer with a scroll of their own. In a low window they covered the whole conversation and hid Save. While one is open the zone now scrolls with the page, the form is brought into view and its first field has the focus.

**Back in the window** the cards of time, parts, checklist and related tickets read again, quietly: no loading state, no message on failure, and an open form keeps its text.

**Moving a ticket** names the waiting AI drafts that are discarded, and the related tickets are read again afterwards.

**Also:** the note under the reply field is never cut short, and an archived work type is named in the person's language.

Measured in Chromium at 1280 x 800, 1280 x 720, 768 and 360 px in English and German.
