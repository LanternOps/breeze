# Quotes and invoices: a lost answer, and windows with typed text

**There are two more rounds: see "Round 2" and "Round 3" at the end. Where they differ, the later one counts. The full release note and the full pull request text are in "Round 3".**

Branch `fix/lost-answers-money`, from `origin/fix/shared-parts-joined-63`. No pull request is open.

| Point | State |
|---|---|
| 1. New quote, Duplicate, blank invoice | fixed now |
| 2. Sending a quote: one message, and the read is repeated; the same repeat on the invoice page | fixed now |
| 3. Terms of a quote | fixed now |
| 4. A refused "Issue & send" keeps the composer and the typed e-mail | fixed now |
| 5. Windows that lose typed text (void one invoice, void several, e-mail of a quote, title of a copy) | fixed now |
| 6. (added later) Quantity of an order compared as a number | fixed now |
| 7. (added later) "You can still undo" goes at "Send now"; the countdown starts at 30 at most | fixed now |

## What each button does now

| Button | Refused | No answer, and the work was done | No answer, and nothing was done | Slow answer |
|---|---|---|---|---|
| New quote, blank invoice, Duplicate | the reason; a second press asks again | the draft is found in the list and opened; no second draft | "no new draft is there"; the text stays; a second press makes one | a second press does nothing |
| Send a quote | the reason; the text stays | the window closes, the countdown and Undo are there | "it was not sent, and no send is waiting"; the text stays; a second press sends it once | a second press does nothing |
| Re-send a quote | the reason; the text stays | the quote cannot show it: "ask the customer before you send another one" | the same words | a second press does nothing |
| Send now | the reason; nothing is dispatched | "the result is not known"; the quote is read | the same | a second press does nothing |
| Issue & send | the window stays with the text; a second press asks again | the window closes and the invoice is no draft | the window closes as before; the button opens an empty window | a second press does nothing |
| Terms (leaving the field) | the reason; "Unsaved" | "Saved" | "the terms are not saved"; the text stays | saved once |
| Void, void several | the reason; the text stays | left, see below | left, see below | the window stays; a second press does nothing |

While the read after a lost answer fails, the button waits (`aria-disabled`, with the reason). "Retry" is there, and the read is repeated on `online` and when the person comes back to the window.

## Deviations

1. **Files outside "Yours".**
   - Two new shared files hold what three pages need: `W/billing/shared/useReadAgain.ts` and `W/billing/shared/lostDraft.tsx`.
   - `W/billing/quotes/QuoteOrderTracking.tsx` was changed for point 6.
   - `W/shared/windowsAskBeforeTheyClose.test.ts` lost only the three lines named in the brief.
2. **`QuoteEditor.tsx` has more than `saveTerms`.** An effect behind it says what the later read shows, and the `onChange` of the terms field keeps what is typed in between.
3. **How a draft is recognised.** The server does not store which quote a copy came from. The match is organization, title, site, currency or amounts where known, who made it, and that it is newer than the press. The press is put on the clock of the server through the `Date` header.
4. **Point 4 follows the brief, not the line that came with the second note.** `if (!askAgain && (done || !alsoSend))` would also keep the window open when nobody knows whether the invoice went out. The brief wants that case as it is today, so only 400 to 499 keeps it open.
5. **"Send now" whose cancellation has no answer** no longer says "will still send as scheduled": that is not known. An existing test pinned the old words and was changed.
6. **A test for the void window was changed.** Escape after a refusal used to drop the typed reason; it now asks first.
7. **Held buttons are `aria-disabled` in place of `disabled`** on an old page (Send, Re-send, Send now, Issue, Issue & send, Send invoice). Six existing tests now look for that.
8. **Undo also takes the message "you can still undo" away,** not only "Send now".

## Left, and why

- **Clone quote inside a quote** (`QuoteActions.tsx`, `clone()`): a lost answer still says that it failed, and a second press can make a second copy. The brief names only the list. `useLostDraft` would fit there.
- **Void without an answer** still says that it could not be voided. The server refuses a second one, so nothing happens twice.
- **Undo send without an answer** still says that it could not be undone. The countdown stays and shows what is true.
- **Assemble from work** is unchanged: the server asks about work that is on a draft already.
- **A very early read.** If the connection breaks while the server is still making a large copy, the first read of the list can come before the copy is there. The page then says that there is no new draft. A second read some seconds later would close this gap and would make everybody wait longer. Not proven, found by reading.
- **Duplicate of a quote that somebody renamed in the meantime:** the copy has the new title, and the list on the page has the old one, so the copy is not recognised.

## Checks

| Check | Result |
|---|---|
| Tests of `src/components/billing` | 176 of 176 files, 2771 passed, 1 skipped (it was skipped before too) |
| Every web test outside that folder that reads the source from disk, and `src/lib/i18n` | 261 of 261 files, 5949 passed, 1 todo |
| `npx astro check` in `apps/web` | 7380 files, 0 errors |
| `pnpm pre-pr` | 80 of 81 passed. The one that failed, `golangci-lint`, lacked the header `pcap.h` on this machine; no Go file was changed. With the header installed that check was run alone: 0 issues |
| Review | one reviewer, one round: 11 findings, 8 fixed in files of this work, 1 partly (its rest is under "Lines for files of others"), 2 left (the last two under "Left, and why") |

After the test runs and `astro check`, one comment line was taken out of `QuoteEditor.tsx`: `pre-pr` had refused it, because it named a lint rule that the repository does not have. The full `pre-pr` above and the tests of the terms (9 of 9) ran after that.


No API file was changed, so no API, contract or integration test was run. Nothing was looked at in a real browser.

## What was seen red

Each new test was run against the old source files.

- **Point 1:** 32 of 38 failed. No notice was there and the draft was not opened.
- **Point 2:** 10 of 31 failed. There were three messages where one is right, "Could not send the invoice." after a lost answer, no read on `online`, and the button was `disabled`.
- **Point 3:** 6 of 8 failed. "Could not save terms." was shown although they were saved.
- **Point 4:** 2 of 7 failed. The window was gone after a 409. The other five show what must stay as it is.
- **Point 5:** 10 failed. No window asked, and the list named the three files.
- **Point 6:** 1 of 5 failed. The window asked although nothing had changed.
- **Point 7:** 3 of 7 failed. The message stayed, and the countdown showed 33.
- **After the review:** 16 of 75 failed against the version that was reviewed. Six of these are two tests that ran three times each; they now run once.

## To look at in a browser

Lose an answer with the network tools of the browser: block the request for "lost before the server", or go offline right after the press for "lost after it".

1. **New quote.** Data: one organization. Open New quote, type a title, press Create and lose the answer after the server. The draft opens, and the list has one.
2. **Duplicate.** Data: one quote with a price. Press the copy icon and go offline. The notice with Retry stands above the list; on a phone it must not push the table aside. Go online: the copy opens by itself.
3. **Blank invoice.** Data: one organization. Same as 1. Then once more, closing the window before the answer: a message says what is known.
4. **Send a quote.** Data: a draft with one line and a billing contact at `example.com`. Send and go offline right away. One message stands in the window. Go online within 30 seconds: the countdown and Undo appear by themselves.
5. **Held Send with the keyboard.** Same data as 4, still offline. Tab reaches the grey button, and the screen reader says why it waits.
6. **Send now.** Same data as 4. The message "you can still undo" goes at once.
7. **Countdown.** Set the clock of the computer two minutes back and send. It starts at 30.
8. **Terms.** Data: a draft. Change the terms, go offline, leave the field. "Not known" is said once. Go online: "Saved" or "not saved" follows, and the text is still there.
9. **Issue & send refused.** Data: a draft invoice with time that is on another issued invoice. Type an address and a message and press Issue & send. The window that names the line lies over the message. Close it: the text is still there.
10. **Windows that ask.** Data: an issued invoice, two issued invoices in the list, and a quote. Type a reason, a message or a title, then press Escape, press beside the window and press Cancel. Each asks. Without typing, each closes at once.
11. **Order a part.** Data: an accepted quote with quantity 2. Step the quantity up and down again and press Escape. Nothing asks.

## Decisions for the owner

1. **Clone inside a quote: give it the same repair?** Recommended: yes, as a small change of its own. It is the last button here that can make a second quote.
2. **Read the list a second time after some seconds before saying "no new draft is there"?** Recommended: only if a second draft is seen in practice.

## Lines for files of others

**`W/billing/InvoiceSendComposer.tsx`, about 486.** The button of the window should stay reachable while it waits; `submit` already returns when it is held:

```tsx
          aria-disabled={sending || stale || undefined}
```

in place of `disabled={sending || stale}`, and in its `className` `aria-disabled:cursor-not-allowed aria-disabled:opacity-50` in place of `disabled:opacity-50`. Tests that expect `toBeDisabled()` on `invoice-send-confirm` and `invoice-issue-send-confirm` change with it.

**`D/features/quotes.mdx`, after the paragraph that starts with "After you confirm, the quote shows a Sending in Ns… countdown":**

> If the connection breaks while you send, Breeze says that it is not known whether the quote was sent, and holds **Send** until it has read the quote again. It does that by itself when you are online again. If the quote was scheduled, the countdown and **Undo send** appear.

**`D/features/quotes.mdx`, after the paragraph that starts with "Click Create clone":**

> If no answer comes back after **New quote** or **Duplicate quote**, Breeze looks for the new draft in the list and opens it. Only when it is not there can you press the button again.

**`D/features/invoices.mdx`, after the step "Click Assemble, or Create draft for a blank invoice":**

> If no answer comes back for a blank invoice, Breeze looks for the new draft and opens it, so that you do not make a second one.

## Release note

- After a broken connection, quotes and invoices no longer say "failed" when the work may have been done. Breeze reads the page again by itself, opens the draft it finds, and shows the 30 seconds in which a quote can still be undone.
- A refused **Issue & send** keeps the e-mail you typed.
- The windows for voiding invoices, sending a quote and copying a quote ask before typed text is lost.
- "You can still undo" goes away when you press **Send now**.

## Pull request text

**fix(web): quotes and invoices after a lost answer, and windows that keep typed text**

### Summary

- After a request without an answer, quotes and invoices say once that the result is not known, hold the button and read the page again by themselves (when the browser is online, when the person comes back, or with Retry). New quote, Duplicate and a blank invoice look for the draft in the list, so a second press does not make a second one.
- A refused "Issue & send" keeps the open message. The windows for voiding, for the e-mail of a quote and for the title of a copy ask before typed text is lost.
- "You can still undo" goes when the quote is sent now, the countdown never shows more than 30 seconds, and an ordered quantity is compared as a number.

### Linked Issues

Refs #14905

### Merge Danger

**Door:** two-way

**Blast radius:** partner billing (quote and invoice pages)

### Type of Change

- [x] Bug fix

### Testing

- [x] Existing tests pass
- [x] Added new tests: each button with an answer lost before the server, lost after it, a refusal and a slow answer, each seen red first
- [ ] Manual testing: not done in a browser; the steps are in the handoff

### Checklist

- [x] No secrets, credentials, or personal data included
- [x] Overlays in `apps/web`: no new page or window. It uses `useDiscardGuard`, `ReadFailed`, `Dialog` and the toast clock. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0.

## Round 2

Same branch, `fix/lost-answers-money`. Where this section and the text above differ, this section counts. No other branch was merged, and no pull request is open.

| Point | State | Commit |
|---|---|---|
| A. A lost Undo ended in "already sent" | fixed | `cdf1362d2d`, `ad00f09626` |
| B. The mail server refuses after "Issue & send" | fixed | `bd69ca7a28`, `ad00f09626` |
| C. The clock of the computer | fixed where the page may read the `Date` header, see "Lines for files of others, round 2" | `c12ab28ac3` |
| D. Only one look | fixed | `7135088e0f`, `ad00f09626` |
| E. A copy is found while "New quote" is open | fixed | `c34eba2fc7` |
| F. Clone inside a quote | fixed | `068a63ae41`, `8f871daec1` (a type) |
| G. Terms, when a colleague's text is stored | fixed | `2046395188`, `ad00f09626` |
| H. Re-sending an invoice, answer lost | fixed | `e13272cd4b` |

`ad00f09626` holds what the review of this round found. `9956ae3fbb` changes one test.

### What each button does now (changed rows)

| Button | Refused | No answer, and the work was done | No answer, and nothing was done | Slow answer |
|---|---|---|---|---|
| Undo send | the reason; a second press asks again | "not known whether the send was canceled"; the quote is read; then "canceled, still a draft", and Send works again | after a second look "Could not cancel the send"; a second press cancels | a second press does nothing |
| Send now (the cancellation) | the reason; nothing is dispatched | the same as Undo; nothing is dispatched | after a second look "will still send as scheduled"; a second press cancels and sends once | a second press does nothing |
| Undo or Send now, and the server says "nothing to cancel" | – | the quote decides: a draft without a schedule = "canceled"; sent = "too late", or "sent" for Send now; still counting = "could not cancel" | – | – |
| The automatic cancellation after a refused removal | tried once more after 2 seconds, if the send still waits | the quote shows that it was canceled: no second try | the quote shows that it still counts: tried once more at once | – |
| Send a quote | as before | as before | "it was not sent" only after a second look 3 seconds later | as before |
| New quote, blank invoice, Duplicate, Clone inside a quote | the reason; the text stays; a second press asks again | the draft is found and opened; no second one. Duplicate and Clone: if another window or another text is open, a message with a link to it | "no new draft is there" only after a second look; a second press makes one | a second press does nothing |
| Issue & send | the window stays with the text. `EMAIL_REFUSED` and `EMAIL_REFUSED_RETRYING`: it stays as the window of an issued invoice, with "Invoice issued." and the reason; its button sends and does not issue | as before; "Send invoice" waits for the second look | as before, after the second look | as before |
| Send invoice (first e-mail) | as before | the window closes, also when only the second look finds the e-mail | the text stays; the button waits for the second look | as before |
| Re-send an invoice | the reason; the text stays | "the invoice does not show it. Ask the customer before you send another one." | the same words | a second press does nothing |
| Terms | as before | as before; a save that arrives late does not replace newer text | "not saved"; the typed text stays, also when the next read brings a colleague's text | as before |

Undo may be pressed again while the quote cannot be read, because a second cancellation harms nothing. "Send now" waits. Until the end is known the quote is read again every 2.5 seconds, and after one minute every 30 seconds.

### The clock

The one function is `serverAhead` in `apps/web/src/components/billing/shared/serverAhead.ts`. It serves both places: the countdown, and the search for a lost draft. It differs from the one in `lib/findMade.ts` in one point: without a readable header it gives `null` and not 0, because the search for a draft then allows 5 seconds. `betterAhead` beside it keeps the better of two measurements, so that one slow answer does not move the countdown.

### Deviations in round 2

1. **Files outside the first list.**
   - `quotes/QuoteWorkspace.tsx` measures the clock: the page reads the quote there.
   - `InvoiceSendComposer.tsx` has a new optional `problem`, for the reason in the window.
   - New: `quotes/draftOf.ts` (`isDraftOf`, `readNewestDrafts`), `shared/serverAhead.ts`, `shared/secondLook.ts`.
2. **The second look is also made for three things that point D does not name:** Undo and Send now, the first e-mail of an invoice, and "Issue & send". The reviewer showed the same gap there.
3. **Undo and "Send now" are `aria-disabled` and no longer `disabled` while they work,** so the keyboard stays on them.
4. **For another customer a copy is recognised without comparing the amount,** because the server counts device lines anew for that customer.
5. **Five existing tests changed.** Four expected "already on its way", "too late" or "not known" from a page that never read the quote again. One (`refusedHolds`) looked at a fixed instant; after terms without an answer the quote is now read once more, and Send says "Saving changes…" until then.

### What was seen red in round 2

Each new test was run against the source as it was before its commit.

- **A:** 8 of 22 failed. "Could not cancel the send" and "Too late to undo" were said about a send that had been canceled.
- **B:** 4 of 4 failed. The window with the text was gone.
- **C:** 5 of 38 failed. The countdown stood still or was missing, and the waiting removal was not sent in time.
- **D:** 4 failed. "No new draft" and "it was not sent" were said at once.
- **E:** 2 of 2 failed. The page went to the copy, and no message was there.
- **F:** 7 of 9 failed. The copy was not looked for.
- **G:** 1 of 10 failed. The typed text was replaced.
- **H:** 2 of 3 failed. The message named the page as the place to look.
- **After the review:** 12 failed. 11 of them in three files: Undo was blocked, the quote was not read again by itself, "still goes out" was said too early, the slow first read, the free Send button, and the missing "Invoice issued". 1 in the terms.

### Review of round 2

One reviewer, one round: 10 findings. 8 are fixed. The one about the first e-mail of an invoice is made smaller here and needs the API to be closed (number 2 below). The one about the `Date` header needs an API file (number 1 below).

### Lines for files of others, round 2

1. **`A/services/corsPolicy.ts`, in `CORS_EXPOSE_HEADERS`.** Where the page and the API have different origins, the browser hides `Date`, and point C then changes nothing:

   ```ts
     // The countdown of a scheduled send goes by the clock of the server.
     'Date',
   ```

2. **`A/services/invoicePdf.ts`, about 936.** The first e-mail of an invoice is guarded by a plain read of `sentAt`. Two requests at the same time can both pass it. The page now waits for a second look, but a mail server that needs longer than that leaves the gap. Only a claim in the database closes it.
3. **The line for `InvoiceSendComposer.tsx` in the first part still stands.** That button is still `disabled` while it waits.

### To look at in a browser, round 2

12. **Lost Undo.** Data: a draft with one line and a billing contact at `example.com`. Send it, press Undo and go offline at once. "It is not known whether the send was canceled" stands beside the buttons. Go online: "Send canceled", and Send is there.
13. **Wrong clock.** Same data. Set the clock of the computer two minutes back, then two minutes forward. Both times the countdown runs from 30 to 0 with Undo. Do it once where page and API have the same origin and once where they do not.
14. **Refused e-mail.** Data: a draft invoice, and a mail server that refuses the address. Type a subject and a text and press Issue & send. The window stays, says "Invoice issued." and the reason, and its button says "Send invoice". On a phone the reason must be readable without scrolling sideways.
15. **Copy while a window is open.** Data: one quote. Duplicate, go offline, open New quote, type a title, go online. Only a message with "Open the draft" comes.
16. **Clone inside a quote.** Data: a quote with a device-group line, and two customers. Clone it for the other customer and lose the answer. The copy opens, and the warning about the group is there.
17. **Keyboard on Undo.** Same data as 12. Press Undo with the keyboard: the focus stays on it while it works.

### Decisions for the owner, round 2

Both questions of the first part are settled (points F and D). One is new: **should the API claim the first e-mail of an invoice before it sends?** Recommended: yes, as a small change of its own (number 2 of the lines above).

These entries of "Left, and why" are done: Clone inside a quote, Undo without an answer, a very early read.

### Checks of round 2

| Check | Result |
|---|---|
| All tests below `src/components/billing`, `src/lib` and `src/locales`, and every web test that reads the source from disk, in one run | 695 files ran, 694 passed; 12721 tests passed, 1 failed, 1 skipped, 1 todo |
| The one that failed (`refusedHolds`, see deviation 5), after the test was changed | 1 of 1 file, 123 of 123 tests |
| After the last change (one type in `QuoteActions.tsx`): the tests of that file | 12 of 12 files, 172 tests |
| `npx astro check` in `apps/web`, on the last commit | 7384 files, 0 errors |
| `pnpm pre-pr`, on the last commit | 81 of 81 passed |

The large run was not repeated after the last two commits: one changes a test, the other only a type.

No API file was changed, so no API test was run. Nothing was looked at in a real browser.

### Release note, corrected

- After a broken connection, quotes and invoices no longer say "failed" when the work may have been done. Breeze reads again by itself, looks twice before it says that nothing was made or sent, and opens the draft it finds. This also holds for **Clone** inside a quote.
- **Undo send** no longer says "already sent" after a broken connection when the send was in fact canceled.
- The 30 seconds to undo a send run correctly on a computer whose clock is wrong.
- When the mail server refuses an invoice at **Issue & send**, the e-mail you typed stays and can be sent again.
- The windows for voiding invoices, sending a quote and copying a quote ask before typed text is lost.
- "You can still undo" goes away when you press **Send now**.

### Pull request text, corrected sentences

The title stays. These replace the Summary:

- After a request without an answer, quotes and invoices say once that the result is not known, hold the button and read again by themselves (when the browser is online, when the person comes back, or with Retry). New quote, Duplicate, Clone and a blank invoice look for the draft in the list, twice before they say that it is not there, so a second press does not make a second one.
- Undo and "Send now" let the quote decide what became of a scheduled send. The countdown goes by the clock of the server where the page may read it.
- A refused "Issue & send" keeps the open message. When the invoice was issued and only the e-mail was refused, the same window sends it without issuing again. The windows for voiding, for the e-mail of a quote and for the title of a copy ask before typed text is lost.
- After a lost re-send of an invoice the page sends the person to the customer, because no page shows a copy. Typed terms stay when a colleague's were stored.
- "You can still undo" goes when the quote is sent now, the countdown never shows more than 30 seconds, and an ordered quantity is compared as a number.

## Round 3

Same branch, `fix/lost-answers-money`. Where this section and the text above differ, this section counts. The brief named the section "Round 2" in one place and "Round 3" in another; "Round 2" was taken already. No other branch was merged, and no pull request is open.

| Point | State | Commit |
|---|---|---|
| 1. Undo and "Send now" after the page was left | fixed | `6e8dc6eb0b`, `c19d6ad16d` |
| 2. "Canceled" about a quote that goes out | fixed | `46f39daea7` |
| 3. The second half of "Send now" had one look | fixed | `67429b70c2`, `c19d6ad16d` |
| 4. The window of "Send invoice" after a lost answer | fixed | `37e7d3cded`, `c19d6ad16d` |
| 5. Terms: a colleague's text | fixed | `ef334b3a09`, `c19d6ad16d` |
| 6. A slow answer moves the countdown | fixed | `5e7ad29b65` |
| 7. (a) a voided invoice, (b) `lastSendOpts` | fixed | `c40e16fb4a` |
| 8. Sentences | both texts are below in full | – |

`c19d6ad16d` holds what the review of this round found.

### What each button does now (changed rows)

| Button | What is new |
|---|---|
| Undo send, page left before the answer | No answer: "It is not known whether the send was canceled." with "Open the quote". "Nothing to cancel": the quote is read and the message says the result. Canceled: the same words as before, with the link |
| Send now, page left before the answer | The same. If the cancellation worked and the send has no answer: "It is not known whether the quote was sent." If it was sent: "Proposal sent", or the reason why no e-mail went out |
| Undo or Send now, and the server says "nothing to cancel" | A draft without a schedule is looked at once more after 3 seconds before "canceled" is said |
| Send now, second half without an answer | "Not known whether this was sent" stands beside the buttons. Undo, Send now and Send wait (`aria-disabled`, with the reason). After a second look: sent, or "it was not sent, and no send is waiting", and Send works. A second press sends once |
| Send, while "Send now" works | waits |
| Send now, on a schedule of a colleague after an Undo or a refused send here | is not offered |
| Send invoice, no answer and no e-mail shown after both looks | The window says that one may still be on its way. The text stays and the button is free, so **a second press can send a second e-mail** if the first is still on its way; the line says so before the press |
| Issue & send without an answer | "Send invoice", opened after it, shows the same line |
| Terms (leaving the field) | While a colleague's text is stored, the field says that saving replaces it. Leaving the field saves, as decided |

### Deviations in round 3

1. **The sentence of point 5 stands at the field, not in a message that goes away.** The field is saved when it is left, so the sentence has to be there at that moment. It goes after a save.
2. **New file `quotes/sendFateAway.ts`:** the message for a person who left the page.
3. **`shared/lostDraft.tsx` also measures the clock at the headers.** It had the same order as the page of the quote.
4. **"Fast" in point 6 is less than 2 seconds** from the request to its headers, and two measurements agree when they differ by at most 1 second. Two answers in a row that are equally slow are therefore still believed; the next faster one puts it right.
5. **One existing test changed its words:** after a lost second half of "Send now" it expected the general "the result is not known"; now it expects "not known whether this was sent". Two others wait for the second look.

### What was seen red in round 3

Each new test was run against the source as it was before its commit.

- **1:** 6 of 6 failed. No message came.
- **2:** 3 of 3 failed. "Canceled" was said about a quote that was sent a second later, and Undo could be pressed.
- **3:** 1 of 2 failed. Send was free while the server was still sending. The other one, "lost before the server", passed before too and keeps what round 2 and point 2 gave.
- **4:** 2 of 2 failed. The line was missing.
- **5:** 2 of 11 failed. The sentence was missing.
- **6:** 2 of 7 failed, with 8 seconds for the headers and 8 seconds for the body. The countdown jumped.
- **7:** 4 of 4 failed. The window stayed, and "Send now" was offered.
- **After the review:** 9 failed, one or two for each finding.

### Review of round 3

One reviewer, one round: 7 findings, all fixed in `c19d6ad16d`.

1. Leaving during a second Undo gave two messages.
2. The line of point 4 stayed after an Issue that was answered.
3. The message after leaving said "on its way" when no e-mail had gone out.
4. Send was not held while "Send now" was still working.
5. A "Send now" that went through after leaving said nothing.
6. The sentence of point 5 went away after a second lost save.
7. Deleting the draft in between gave a message with a dead link.

### To look at in a browser, round 3

18. **Leave at once.** Data: two drafts with one line each and a billing contact at `example.com`. Send the first, press "Send now", go offline at once and open the other quote. A message with "Open the quote" comes on the other page, and the link works. Do the same with Undo. This shows that the message outlives the change of page.
19. **Two people.** Data: one draft, two browsers. Send it in both views, press "Send now" in the first and Undo in the second at the same moment. The second never says "canceled" when the quote goes out.
20. **Slow mail server.** Data: an issued invoice that was never emailed, and a mail server that answers after 40 seconds. Press "Send invoice". After the lost answer the window shows the line, also on a phone without scrolling sideways.
21. **Terms.** Data: one draft, two browsers. Store terms in the second, then lose the answer to a save in the first. The sentence stands under the field, and a screen reader reads it when the field gets the focus.

### Lines for files of others, round 3

The line `'Date'` for `corsPolicy.ts` is taken by the next change of the API. The claim for the first e-mail of an invoice (round 2, number 2) still stands: point 4 warns the person, but only the API can rule out a second e-mail.

### Checks of round 3

| Check, on the last commit `c19d6ad16d` | Result |
|---|---|
| All tests below `src/components/billing`, `src/lib` and `src/locales`, and every web test that reads the source from disk, in one run | 696 of 696 files passed; 12753 tests passed, 1 skipped, 1 todo |
| `npx astro check` in `apps/web` | 7386 files, 0 errors |
| `pnpm pre-pr` | 81 of 81 passed |

No API file was changed, so no API test was run. Nothing was looked at in a real browser.

### Release note, in full

- After a broken connection while you create, copy, send or undo a quote, or create or send an invoice, Breeze says that the result is not known and reads again by itself. It looks twice before it says that nothing was made or sent, and it opens the draft it finds. This also holds for **Clone** inside a quote.
- **Undo send** no longer says "already sent" after a broken connection when the send was in fact canceled. If you have left the quote by then, a message with a link to it tells you what is known.
- The 30 seconds to undo a send run correctly on a computer whose clock is wrong, and a slow connection does not move them.
- When the mail server refuses an invoice at **Issue & send**, the e-mail you typed stays and can be sent again.
- When the first e-mail of an invoice has no answer, the window tells you that it may still be on its way.
- When someone else changed the terms of a quote while your save had no answer, the field says that saving replaces their text.
- The windows for voiding invoices, sending a quote and copying a quote ask before typed text is lost.
- "You can still undo" goes away when you press **Send now**.

### Pull request text, in full

**fix(web): quotes and invoices after a lost answer, and windows that keep typed text**

#### Summary

- After a request without an answer, creating, copying, sending and undoing on quotes and invoices say once that the result is not known, hold the button and read again by themselves (when the browser is online, when the person comes back, or with Retry). New quote, Duplicate, Clone and a blank invoice look for the draft in the list, twice before they say that it is not there, so a second press does not make a second one once the first has been found.
- Undo and "Send now" let the quote decide what became of a scheduled send, and look twice before they say "canceled". When the page was left, a message with a link to the quote says it. The countdown goes by the clock of the server where the page may read it, and a slow answer does not move it.
- A refused "Issue & send" keeps the open message. When the invoice was issued and only the e-mail was refused, the same window sends it without issuing again. When the first e-mail has no answer, the window says that one may still be on its way.
- After a lost re-send of a quote or an invoice the page sends the person to the customer, because neither the quote nor the invoice shows a copy.
- Typed terms stay when a colleague's were stored, and the field says that saving replaces them.
- The windows for voiding, for the e-mail of a quote and for the title of a copy ask before typed text is lost.
- "You can still undo" goes when the quote is sent now, the countdown never shows more than 30 seconds, and an ordered quantity is compared as a number.

#### Linked Issues

Refs #14905

#### Merge Danger

**Door:** two-way

**Blast radius:** partner billing (quote and invoice pages)

#### Type of Change

- [x] Bug fix

#### Testing

- [x] Existing tests pass
- [x] Added new tests: each button with an answer lost before the server, lost after it, a refusal and a slow answer, and leaving the page before the answer; seen red first
- [ ] Manual testing: not done in a browser; the steps are in the handoff

#### Checklist

- [x] No secrets, credentials, or personal data included
- [x] Overlays in `apps/web`: no new page or window. It uses `useDiscardGuard`, `ReadFailed`, `Dialog` and the toast clock. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0.
