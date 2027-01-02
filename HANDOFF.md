# Handoff: tabs, windows and the state of an approval

Branch `fix/tabs-windows-and-approval-state`, from `origin/fix/shared-parts-joined-56` (`b897b9acf5`). No pull request is open. No migration, no API change.

| Point | Result |
|---|---|
| 1. The customer declines while the window is away | **Fixed now.** `HeldEntryControls.tsx` and `useTicketApprovalSummary` read on return through `useOnWindowReturn`, with one shared request for a ticket (rail, chips and Write off together). |
| 2. The move window counts earlier AI drafts | **Fixed now, with one part for the owner of another file.** The drafts are read when the window opens; the line waits. A failed read is said in a toast, because the text of the window is in `TicketMoveOrgDialog.tsx`, which was not mine. The lines for it are below. |
| 3. The row of tabs is measured before its words are complete | **Was fixed already**, in `d8742d1026`: `primaryKey` in `OverflowTabs.tsx` holds the label, and `OverflowTabs.test.tsx` "measures again when the words of its tabs change" covers it. Nothing changed. Confirmed by measuring in a browser. |
| 4. The first control stands far down and the window opens scrolled | **Fixed now** in `placeFirstFocus` (`Dialog.tsx`). |
| 5. The focus does not go to the password field in the chat | **Fixed now** in `AiApprovalDialog.tsx`. |

## Deviations
- **Point 1:** the reader of `/approval-summary` moved from `HeldEntryControls.tsx` to `lib/ticketApproval.ts`, so that the rail and the held entries share it. Loading a ticket therefore asks once where it asked twice. A late older answer no longer replaces a newer one in the rail. A read on return that fails says nothing and takes nothing away.
- **Point 2:** the toast stands in for a line in the window, see above.
- **Point 4:** "in view" means the first 48 px of a control, so a high text area that begins in view keeps the focus. The place is corrected for the opening animation, which starts at 95 % size.
- **Point 5:** the focus also goes back to the field after a password or code that was refused, or when too many were tried. Here Approve is `disabled` while it waits, so the focus would otherwise be lost to the page. On the card of a run it stays on the button.
- Six commits instead of four: two small ones came from the review.

## Checks
| Check | Result |
|---|---|
| Web tests, the whole of `apps/web` on the final code (all of `W/` and every test that reads the source) | 3772 of 3774 files pass; 65556 tests pass, 2 fail, 5 skipped, 1 todo |
| `npx astro check` | 7290 files, 0 errors, 0 warnings |
| `pnpm pre-pr` | 77 steps pass, among them ESLint and the type check of `@breeze/web`; **3 fail**, see below |
| API, contract and integration tests | Not run: no API file changed |
| Review by one subagent, one round | No serious fault. Four remarks taken (high fields, two gaps in tests, an old read that a return joined), the others are listed below |

**The 2 failures are not from this branch.** Both fail in the same way on `b897b9acf5`: `src/lib/__tests__/controls-have-names.test.ts` and `src/locales/humanizedKeyRegression.test.ts`. Both only ask for lines to be removed from a list; see "Lines for files of others".

**The 3 failures of `pnpm pre-pr` are not from this branch either.** It compares with `main`, so it also checks the work that this branch starts from. `docs-automation-retirement.test.mjs` (`e2e-nightly.yml` must not reference `ANTHROPIC_API_KEY`) and `queue-selection.test.mjs` (case 7, the choice of e2e specs) fail in the same way on `b897b9acf5`. `golangci-lint` could not compile here, because the header `pcap.h` is not installed; this branch changes no Go file. The first two need an answer before the joined work goes to `main`.

An earlier run of `src/components/` overlapped with the edits after the review and with the start of the final run. Its result is not used.

## Seen red
- **Point 1:** chip and Write off after a return; the rail after a return in one request; the silent failed read; the late older answer. All red before the change. "Does not wait for a read from before the return" was written together with its fix and not seen red alone.
- **Point 2:** the window showed the earlier number while it read; three kinds of failed read said nothing. "A window that was closed meanwhile says nothing" was green from the start and guards the new code.
- **Point 3:** the existing test, red when the label is taken out of `primaryKey`.
- **Point 4:** a button and a field below the window, and a button below a scrolling part: red before. The animation case: red without the correction. The high field was not made red on purpose; it failed once in the overlapping run, which still had the earlier version of the code.
- **Point 5:** into the field after the question, and back into it after a refused password: red before. "Nowhere when the person went on" and "nowhere after another error" were green from the start.

## Measured in a browser
The built application with the made-up answers of `e2e-tests/narrow-windows`, Chromium, hard load, English and German, at 360, 768, 1024 and 1280 px.

- **Rows of tabs:** on `/tickets/[id]`, `/devices/[id]` and `/backup` no row is wider than its place (0 px in all 24 loads). The ticket draws no such row at 1024 and 1280 px.
- **Move window:** the window fits at every width in both languages; the toast is shown after a failed read, the line is absent then, and the next opening shows the number.
- **First focus (the delete question of a ticket):** at 1280x800 and 360x740 Cancel has the focus. At 640x150 and 640x120 the window has it and stands at its top; focusing the button would have scrolled by 21 and 92 px. The same with and without reduced motion.
- **Return to the window:** two held entries, the request declined meanwhile: one request, both chips say "Not approved", both Write off buttons are there.
- **Too wide, but not because of tabs, and not changed here:** `/backup` by 119 px at 360, 194 at 1024 and 108 at 1280 (360 and 1280 are on the list `knownTooWide.ts`), and `/tickets/[id]` at 1024 by 162 (English) and 198 (German), from a very long name in `ticket-description-message`. The names of the harness are longer than usual.

## To look at in a browser
1. **Chat approval.** Data: a critical (L4) action proposed in the chat, a person who is the only approver, with a password. Press Approve with the keyboard. Expected: the focus is in the password field. Type a wrong password and approve: the focus is in the field again. Repeat, but click into the message box while the answer is away: the focus stays there. This was tested in jsdom only.
2. **A real return to the window.** Data: a ticket with held time and a pending request. Open it, decline as the customer in another browser, come back by Alt+Tab and once by changing tabs. Expected: the chip says "Not approved" and "Write off" is there without a reload.
3. **The same on the timesheet.** Data: a week with held time on several tickets. Expected: one request for each ticket on a return.
4. **Move window with a screen reader.** Data: a ticket, with `/ai-drafts` blocked in the developer tools. Expected: the warning is read out while the window is open.
5. **A long window at 400 % zoom.** Data: any window with much text before its first button. Expected: it opens at its top, its name is read out, and Tab goes to the first control.

## Decisions for the owner
1. **The failed check for drafts: in the window or as a toast?** Recommendation: in the window, with the lines below. The toast goes away, and the list then reads as if there were no drafts.
2. **The timesheet asks once for each ticket on every return, with no minimum age.** Recommendation: leave it. If it is ever too much, give it an age check like `readIfOld` in `useNavCounts.ts`.

## Lines for files of others

**`apps/web/src/components/tickets/TicketMoveOrgDialog.tsx`** (point 2)
```tsx
// in Props, in place of `draftCount?: number;`
  /** Drafts of the assistant that wait on the ticket; a move deletes them. 0 while they are read, null when they could not be. */
  draftCount?: number | null;

// in place of `|| draftCount > 0;` in `losesSomething`
  || draftCount !== 0;

// in place of the line `{draftCount > 0 && <li data-testid="ticket-move-loses-drafts">…`
{draftCount !== 0 && (
  <li data-testid="ticket-move-loses-drafts">
    {draftCount === null ? t('ticketWorkbench.move.draftsUnknown') : t('ticketWorkbench.merge.counts.ticket_drafts', { count: draftCount })}
  </li>
)}
```
Then in `TicketWorkbench.tsx`: `useState<number | null>(0)`, and `else setDraftsToMove(null);` in place of the `showToast` line; `stableT` leaves the dependencies of that effect. The test "it says that it could not check" in `TicketWorkbench.record.test.tsx` then looks for the line and not for the toast. The words are in all 8 languages already.

**`apps/web/src/components/tickets/TicketBudgetCard.tsx`** (from the review). Typed but unsaved hours or amount are replaced when somebody else saved another budget and the summary is read again. That could happen before; a read on return makes it likelier. Keep what was typed (add `useRef` to the import):
```tsx
const stored = useRef({ ticketId, hours: initialHours, amount: initialAmount });
useEffect(() => {
  const was = stored.current;
  stored.current = { ticketId, hours: initialHours, amount: initialAmount };
  const other = was.ticketId !== ticketId;
  setHours((typed) => (other || typed === was.hours ? initialHours : typed));
  setAmount((typed) => (other || typed === was.amount ? initialAmount : typed));
  setBudgetError(null);
}, [initialHours, initialAmount, ticketId]);
```
These lines were not run.

**Two tests that are red on the starting branch already**
- The baseline `controls-have-names.txt`: delete `components/configurationPolicies/featureTabs/SecurityTab.tsx ToggleRow control 1` and `components/configurationPolicies/featureTabs/WarrantyTab.tsx WarrantyTab control 2`.
- `apps/web/src/locales/humanizedKeyBaseline.json`: remove `patches.updateRingForm.placeholders.noDeadline`.

**`apps/docs/src/content/docs/features/ticketing.mdx`**, about line 126, after "… and AI drafts that were not sent.": `It reads the drafts when it opens, and says so if it could not check for them.`

## Release note
- A ticket and the timesheet show the customer's answer to an approval request when you come back to the window. Before, you had to reload the page.
- The window for moving a ticket counts the AI drafts that exist when you open it, and says so if it could not check.
- A window with a long text before its first control opens at its top.
- When an approval in the chat asks for your password or a code, the cursor goes to the field.

## Pull request text
**fix(web): the state of an approval on return, drafts in the move window, and the first focus of windows**

Refs #14905

- **Approval state:** the approvals of a ticket, the chip of held time and Write off are read again when the person comes back to the window, in one request for the ticket.
- **Moving a ticket:** the AI drafts are read when the window opens. A failed read is said.
- **Windows:** when the first control stands below what is in view, the panel takes the first focus, so the window opens at its top. Windows whose first control is in view work as before.
- **Approval in the chat:** once the password or a code is asked for, the focus goes to its field, unless the person went on to another control.

Tests: the whole web suite (3772 of 3774 files pass; the other two fail on the base branch as well and only ask for lines to be removed from baselines), `astro check`. `pnpm pre-pr`: 77 steps pass and 3 fail, none from this change (two fail on the base branch as well, and `golangci-lint` lacked a system header). Measured in Chromium at 360, 768, 1024 and 1280 px in English and German.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXCq2dfqsmJrsqGqeLB
