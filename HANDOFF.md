# Hand-off: add-ins, what is approved can be seen, and Undo

Branch: `fix/addins-apply-and-undo` (from `origin/main` at e9c57f19c6). No pull request was opened.

| Point | State | In one line |
|---|---|---|
| 1. Excel: Undo puts back numbers where formulas were | fixed now | Undo puts back formulas, typed constants and empty cells; the card counts the formulas that are overwritten; Undo asks when the cells were changed since |
| 2. Outlook: Apply replaces the whole email | fixed now | The text goes in at the cursor. Replacing the draft is ready in the pane but the server cannot ask for it yet (lines below) |
| 3. Outlook: the reply loses its paragraphs | fixed now | Text is escaped, blank lines become paragraphs, single line breaks stay |
| 6. Changes that cannot be seen | fixed now | Full text before and after, number of places, values, column letters; two small PowerPoint parts left (see "Left") |
| Plain tool names on the card | fixed now | `core/lib/toolLabel.ts`; the list "Changes" still has its own copy (lines below) |

All four findings were confirmed in the code before anything was changed.

## Deviations and defaults taken

- **How Undo asks.** `approvalStore.ts` was not mine, so the question uses what is there: the first press writes nothing and shows "Nothing was undone yet: cell B1 changed after this edit. Press Undo again to put back what was there before the edit; the later changes will be lost." A second press confirms. A double click does not count as the answer (0.8 s), and a further change to the cells asks again.
- **Apply is refused when the shown content changed.** For Excel cards that show cell content, for a Word "Replace all" whose number of places changed, and for an Outlook draft or selection that changed. Otherwise the person would lose something that the card did not show. The pane uses its existing message and the assistant proposes again.
- **Undo also takes back a number format that the write itself caused** (writing a date turns a cell into a date cell). A format that the person chose afterwards stays.
- **`null` cells.** Excel leaves a cell alone for `null`; the card now shows it as unchanged.
- **A selection in an Outlook draft is replaced by Outlook's insert.** The card then says "Replaces the text selected in your draft" and shows it.
- **Plain-text drafts** get plain text, because Outlook refuses HTML there.
- **Large writes and clearing** show their content as text, row by row. Above 50,000 cells clearing says only how many cells there are.
- **Changes that the tool would refuse** (wrong size, no "=", unknown format) go back to the assistant without a card.
- **PivotTable and chart cards** got plain words too ("Rows: Region. Values: sum of Revenue").
- **Files outside the list, tests only:** `word/host/word.test.ts` and `powerpoint/host/powerpoint.test.ts` expected the old one-line cards. New files: `excel/tools/undo.ts`, `excel/approval/undo.test.ts`, `core/lib/toolLabel.test.ts`.

## Checks

All on the final commit of the branch (2755473c19).

| Check | Result | Before the change |
|---|---|---|
| Tests office-addin-core | 23 of 23 files, 279 tests passed | 273 passed |
| Tests excel-addin | 20 of 20 files, 126 passed | 100 passed |
| Tests outlook-addin | 23 of 23 files, 197 passed | 184 passed |
| Tests word-addin | 13 of 13 files, 76 passed | 69 passed |
| Tests powerpoint-addin | 13 of 13 files, 61 passed | 61 passed |
| `tsc --noEmit` in these five | passed | |
| `pnpm pre-pr` | 67 passed, 0 failed, 0 skipped | |

**Not run:** the add-ins in real Office programs, `vite build` of the add-ins, API unit tests (no API file changed), eslint for the add-in packages (`pnpm pre-pr` does not lint them).

**Seen red first, for the right reason**

- Undo: 10 of 13 new tests (D1 came back as 42 and not `=SUM(A1:C1)`; "007" came back as 7; no question was asked).
- Excel cards: 9 tests (one-line summary instead of content, field names instead of values, "by 2 columns").
- Outlook: 13 tests (the draft was replaced, no `<p>` in the reply, `<b>` read as HTML).
- Word 10, PowerPoint 2, shared card 4 (60 characters, no "before", tool name with underscore).
- After the review: 11 tests (number in a text cell, spilled formula, short text in a sentence, lost cursor, picture, cards for refused changes).

**Review:** one reviewer, one round, 11 findings. Fixed: 2, 3, 4, 5, 8, 10, 11 and the wording part of 1. In another file: 6. Left: 7, 9 and the Outlook behaviour behind 1.

## Left, and why

- **Excel, Undo after rows or columns were inserted.** The old formula text comes back with its old references, and cells that moved are looked for at their old address (then Undo asks). Following moved cells needs a named range or a binding in the workbook, which is larger than this point.
- **PowerPoint `add_slide`** names a layout that may not exist; the tool then silently takes the first one. **`format_selection`** names all selected shapes but skips those without text. Both are older and sit in `powerpoint/tools/**`.
- **Word:** a picture inside selected text is not mentioned on the card (a picture alone is).
- **Older, not touched:** some tools report a problem as `{ error }` with the status "success" (PivotTable, new slide, text box), and the store then lists them as applied.

## To look at in a browser

The card alone was rendered at 300 px wide: it fits, long words break, nothing scrolls sideways. Not checked: a real conversation.

1. Shared card, keyboard. Data: any card with a long text. Tab reaches the boxes "Before" and "After"; the arrow keys scroll them; Tab goes on to Apply and Reject.
2. Shared card, screen reader. Data: the same. The boxes are announced as "Before" and "After".

## To try on a real computer

Windows and Mac each, unless stated. Auto-apply off.

1. **Excel, formula.** A1:C1 = 20, 20, 2; D1 = `=SUM(A1:C1)`. Ask "write 1 into D1". The card shows the formula crossed out and "1 formula will be overwritten". Apply, then Changes, Undo. D1 is the formula again and shows 42.
2. **Excel, types.** A2 = `'007`, B2 = TRUE, C2 empty, D2 = the text `3/4` (typed with an apostrophe). Ask for "x" in A2:D2, Apply, Undo. All four are as before; A2 and D2 are still text.
3. **Excel, text cell.** Type 5 in A3, then format A3 as Text. Ask for "x", Apply, Undo. `=ISNUMBER(A3)` is TRUE and the format is still Text.
4. **Excel, question.** Ask for 1 and 2 in A4:B4, Apply, type 9 in B4, Undo. Nothing changes and the message names B4. Press Undo again: both cells are as before.
5. **Excel 365, spilled formula.** C1:C5 = a, b, c, a, b; E1 = `=UNIQUE(C1:C5)`. Ask for 1, 2, 3 in E1:E3, Apply, Undo. E1 fills E1:E3 again, without `#SPILL!`.
6. **Excel, large.** Ask for a 30 by 10 table over filled cells. The card shows all rows before and after.
7. **Outlook, draft (classic Windows, new Windows, Mac, web).** Write two paragraphs, put the cursor between them, ask for a sentence, Apply. It stands at the cursor and both paragraphs are there. **Most important step:** Outlook's documentation says that the text goes to the top when the body has lost the focus, and a click in the pane may do that.
8. **Outlook, selection (same four).** Select one word, ask for another word. The card shows it under "Before"; Apply replaces it inside the sentence.
9. **Outlook, plain-text draft (Windows).** Format: plain text. Ask for a text with two paragraphs, Apply. It arrives with its line breaks.
10. **Outlook, reply.** Open an email, ask for a reply with greeting, two paragraphs and a signature in two lines, Apply. The reply window shows the same paragraphs as the card.
11. **Word, replace.** Select a page, ask for a shorter version. The card shows all of both texts, with paragraphs. Apply.
12. **Word, picture.** Select one picture, ask to put a text in its place. The card says "Replaces the selected picture or object".
13. **Word, replace all.** A document with a word five times. The card says "5 places in the document"; Apply replaces five.

## Decisions for the owner

1. **A real question for Undo?** Today: a message and a second press of the same button. Recommended: yes, in `approvalStore.ts` and `ChangesPanel.tsx`, with buttons "Undo anyway" and "Keep". Until then the line with `role="alert"` below matters: without it a screen reader user does not hear the question.
2. **Turn on "rewrite my draft"?** Recommended: yes, with the lines below. Until then every text is inserted, also when a rewrite was asked for.
3. **If step 7 fails on some Outlook,** recommended: keep inserting (nothing is lost) and change the card's words for that Outlook to "at the top of your draft".

## Lines for files of others

**`packages/office-addin-core/src/components/ChangesPanel.tsx`** – delete the local function `toolLabel` and add:

```ts
import { toolLabel } from '../lib/toolLabel';
```

and announce the question of Undo:

```tsx
<div role="alert" className="mt-1 text-xs text-red-700" data-testid={`change-revert-error-${c.id}`}>
```

The comment at the top says that Undo "re-writes the original values"; it is now "puts back what was in the cells, formulas included".

**`packages/office-addin-core/src/components/ChatThread.tsx`** (shows the wire name of a tool):

```tsx
<span className="rounded bg-gray-100 px-1.5 py-0.5">{toolLabel(item.toolName)}</span>
```

**`packages/office-addin-core/src/index.ts`** – only if an add-in needs the function:

```ts
export * from './lib/toolLabel';
```

**`apps/api/src/services/clientAiTools.ts`**, `draft_reply` (the pane understands `replaceDraft` already):

```ts
    description:
      'Draft a reply to the currently open email, or write into the email the user is composing. The user sees a preview in the task pane and must click Apply first. While the user is composing, the text is inserted at the cursor: send only the new text. Set replyAll to reply to everyone on the thread instead of just the sender.',
```

```ts
      body: z.string().min(1).max(100000).describe('The text, as plain text with line breaks. Not HTML, not Markdown.'),
```

```ts
      replaceDraft: z
        .boolean()
        .optional()
        .describe(
          'Only when the user asked to rewrite the email they are composing: replaces the whole draft, so body must be the complete new email. Otherwise omit it.',
        ),
```

and in the comment above the registry: `draft_reply           body, replyAll?, replaceDraft?           (mutating)`.

**`packages/office-addin-core/src/contract/client-tool-contract.json`**, in the same change (`clientAiTools.contract.test.ts` compares the two):

```json
      "paramKeys": ["body", "replaceDraft", "replyAll"]
```

**`apps/api/src/services/clientAiSessions.ts`**, Outlook prompt, after the rule about the preview card:

```
- Write a reply as plain text with line breaks, never as HTML or Markdown. When the user is composing an email, your text is inserted at their cursor: send only the new part. Set replaceDraft only when they asked you to rewrite the whole draft, and then send the complete email.
```

**`apps/docs/src/content/docs/features/ai-for-office.mdx`**, section "Write approval", replace the items for Excel, and for Word and Outlook, with:

```md
- **Excel**: the edit goes to the worksheet the card names, even if the user switches sheets before applying it, and undoing a change restores that same worksheet. The card shows what the cells hold now, formulas included, and says how many formulas are overwritten. If the worksheet was deleted, renamed or moved to another tab position, or the cells shown on the card were changed, the card is refused. **Undo** is available for writes of up to 200 cells. It puts back formulas, values and empty cells as they were. If the cells were changed after the edit, it asks first: press **Undo** again to confirm. Undoing a change to a worksheet that was deleted or renamed does nothing.
- **Word**: the card shows the full text that is replaced and the full new text, and for a replacement in the whole document the number of places. It is refused if the selection or that number changed since the card appeared.
- **Outlook**: a reply to the open email is refused if another email is open by then. While the user is writing an email, the text is inserted at the cursor and the rest of the draft stays. If text is selected, the card shows it, because it is replaced.
```

## Release note

**Office add-ins: see what you approve, and get back what you had**

- Excel: Undo puts formulas back as formulas. Before, it left their last results as fixed numbers. If you changed the cells in the meantime, Undo asks first.
- Excel: the approval card says when a formula is overwritten, and shows the content for large writes and for clearing cells.
- Outlook: while you write an email, the assistant's text is inserted at the cursor and no longer replaces the whole email.
- Outlook: a drafted reply keeps its paragraphs and line breaks.
- Word and PowerPoint: the card shows the full new text. In Word it also shows the text that is replaced, and how many places "replace all" changes.

## Pull request text

fix(office-addins): show what is approved, and make Undo restore what was there

Refs #14905

**Why.** Undo in Excel wrote the old results back as fixed numbers and called it "Reverted"; the formulas were gone. In Outlook, Apply replaced the whole email that the person was writing, and replies arrived as one block of text. Many cards showed only 60 characters, field names or a count, so people approved changes that they could not see.

**What changes**

- **Excel Undo** works with what is entered in the cells: formulas, constants with their type, empty cells. Before it writes, it compares the cells with what the assistant's write left there. If they differ, the first press asks and a second press confirms.
- **Excel cards** show the formula that goes and count overwritten formulas. Writes of more than 200 cells and clearing show their content. Formatting shows values, sorting shows column letters.
- **Outlook** inserts at the cursor of a draft. Selected text that goes is shown on the card. The pane accepts `replaceDraft` for a rewrite and then shows the draft before and after.
- **Outlook replies** are escaped text with paragraphs. Nothing in an answer is read as HTML.
- **Word and PowerPoint cards** show the full texts; "replace all" says how many places there are.
- **The shared card** uses plain tool names, and its boxes can be scrolled with the keyboard.
- Apply is refused when the content shown on a card changed since.

**How it works.** The Excel preview puts an undo record into its `targetInput` under a symbol. The write stores in it what Excel made of the cells, and Undo compares against that. `approvalStore.ts` is unchanged.

**Settings.** No setting is added or changed. No migration, no API change.

**Tests.** New tests run the real previews and tools through `ApprovalStore`. The Excel mock now enters values like Excel does (a text with "=" becomes a formula, constants keep their type). Unit tests and type checks of the four add-ins and the shared package pass.

## Round 2

Branch `fix/addins-apply-and-undo`, commit 441188db26 on top of 2755473c19. No other branch was merged, no pull request was opened. The release note and the pull request text at the end of this section replace the ones above.

| Point | State | In one line |
|---|---|---|
| 1. Excel: Undo can turn a text into a number | fixed now | How a text is entered is decided at Undo, by the format that the cell has at that moment |
| 2. Outlook: the card promises a place it cannot keep | fixed now | Selected text is replaced only while the same text is still selected; otherwise Apply is refused and says what to do |
| 3. Excel: large cards load too much | fixed now | Above 200 cells only the formulas are read |
| `replaceDraft` | waits | The code stays. It is not in the texts below, and no lines for files of others were built |

### What changed

**1. Undo.** The undo record now keeps, for each cell, whether it held a text and which one. At Undo:

- The cell will be formatted as Text: the text goes in as it is. A text that begins with `=` or `'` goes in with an apostrophe first, and the Text format follows.
- Any other format: the text always gets the leading apostrophe, also words. So nothing depends on a guess about what Excel would read as a number or a date. Side effect: the formula bar then shows that apostrophe, the cell does not.
- Also fixed: a text from an ordinary cell, when the person formatted the cell as Text after the write, would have come back with a visible apostrophe (`'007`).

**2. Outlook.** What Apply does in a draft:

| Selected when the card was made | At Apply | Result |
|---|---|---|
| "abc" | "abc" | replaced |
| "abc" | other text, nothing, or Outlook cannot tell | refused: "The text shown on the card is no longer the text selected in your draft, so nothing was replaced. To replace it, select it again and ask once more." |
| nothing | nothing, or Outlook cannot tell | inserted |
| nothing | some text | refused: "Some text is now selected in your draft and would have been replaced, so nothing was inserted. Click where the new text should go and ask once more." |
| Outlook cannot tell | anything | inserted; the card says "at the cursor or at the top; selected text is replaced" (as before) |

The comparison is by text. If the same word is selected at another place by then, Outlook gives no way to see it.

**3. What is loaded from Excel, and when**

| When | Properties of each cell |
|---|---|
| Card up to 200 cells (write, formula, clear), and its check at Apply | `formulas`, `values`, `valueTypes`, `numberFormat`; spilled cells where Excel knows them |
| Card of 201 to 50,000 cells, and its check at Apply | `formulas` only |
| Clearing more than 50,000 cells, formatting, sorting and the other cards | no cell content, only the address |
| After a write of up to 200 cells | `formulas`, `numberFormat` (for Undo) |
| After a larger write | only the address |
| Undo (up to 200 cells), before and after it writes | `formulas`, `numberFormat` |

Without the other properties, a large card shows the text `007` without an apostrophe, and a text that begins with `=` counts as a formula in "… formulas are overwritten". One property of 50,000 very long cells can still be too large for Excel on the web; then the assistant gets an error, and nothing is written.

### Checks

On 441188db26.

| Check | Result | After round 1 |
|---|---|---|
| Tests office-addin-core | 23 of 23 files, 279 tests passed | 279 |
| Tests excel-addin | 20 of 20 files, 142 passed | 126 |
| Tests outlook-addin | 23 of 23 files, 201 passed | 197 |
| Tests word-addin | 13 of 13 files, 76 passed | 76 |
| Tests powerpoint-addin | 13 of 13 files, 61 passed | 61 |
| Type checks of these five (part of `pnpm pre-pr`) | passed | |
| `pnpm pre-pr` | 67 passed, 0 failed, 0 skipped | |

**Seen red first:** Excel 10 tests. With a number format set after the write, `00123` came back as 123, the 20 digits as 12345678901234567000, `3/4` as a date number. In a cell still formatted as Text, `=x` came back as `'=x`. The three large-card tests stopped at the card's text (`'007`), so their check of what is loaded was proved separately: with the other three properties loaded again, all three fail on exactly those. With the changed format, `=x` was right already; the test stays. Outlook 6 tests: nothing selected, cursor in the subject or selection unreadable were all let through, and the two card texts and the two messages were the old ones.

The Excel mock now also reads `3/4` as a date, like Excel does.

**Not run:** real Office programs, `vite build` of the add-ins, API unit tests (no API file changed).

### To try on a real computer, in addition

14. **Excel, text and a later format.** Format A2:D2 as Text, type `00123`, `12345678901234567890`, `3/4`, `=x`. Ask for 1, 2, 3, 4 in A2:D2, Apply. Format A2:D2 as Number, then Undo. All four are texts as before (`=ISTEXT(A2)` is TRUE), and the format stays Number.
15. **Excel, the same without the later format.** All four are as before, and the format is Text.
16. **Outlook, selection (classic Windows, new Windows, Mac, web).** Select a word, ask for another one, click in the pane, Apply. **Look at this together with step 7:** if an Outlook drops the selection as soon as the pane is clicked, every replacement is refused there. Nothing is lost, but the feature does not work on that Outlook.
17. **Excel on the web, large.** Ask to clear the contents of a filled range of 50,000 cells. The card appears and shows the rows.

### Lines for files of others

Unchanged, none built. Those with `replaceDraft` (`clientAiTools.ts`, `client-tool-contract.json`, the last sentence for `clientAiSessions.ts`) wait together with it, and so does decision 2 above. In the documentation lines, use this item for Outlook:

```md
- **Outlook**: a reply to the open email is refused if another email is open by then. While the user is writing an email, the text is inserted at the cursor, or at the top if Outlook no longer knows where the cursor was, and the rest of the draft stays. If text is selected, the card shows it, because it is replaced; the card is refused if that text is no longer selected.
```

### Release note, as it is to be used

**Office add-ins: see what you approve, and get back what you had**

- Excel: Undo puts formulas back as formulas. Before, it left their last results as fixed numbers. Texts such as 00123 stay texts. If you changed the cells in the meantime, Undo asks first.
- Excel: the approval card says when a formula is overwritten, and shows the content for large writes and for clearing cells.
- Outlook: while you write an email, the assistant's text is inserted at the cursor, or at the top if Outlook no longer knows where the cursor was. It no longer replaces the whole email.
- Outlook: selected text is replaced only if it is still selected when you press Apply.
- Outlook: a drafted reply keeps its paragraphs and line breaks.
- Word and PowerPoint: the card shows the full new text. In Word it also shows the text that is replaced, and how many places "replace all" changes.

### Pull request text, as it is to be used

fix(office-addins): show what is approved, and make Undo restore what was there

Refs #14905

**Why.** Undo in Excel wrote the old results back as fixed numbers and called it "Reverted"; the formulas were gone. In Outlook, Apply replaced the whole email that the person was writing, and replies arrived as one block of text. Many cards showed only 60 characters, field names or a count, so people approved changes that they could not see.

**What changes**

- **Excel Undo** works with what is entered in the cells: formulas, constants with their type, empty cells. A text stays a text, also when the cell got a number format after the write. Before Undo writes, it compares the cells with what the assistant's write left there. If they differ, the first press asks and a second press confirms.
- **Excel cards** show the formula that goes and count overwritten formulas. Writes of more than 200 cells and clearing show their content. Formatting shows values, sorting shows column letters.
- **Outlook** inserts at the cursor of a draft, or at the top if Outlook no longer knows where the cursor was. Selected text is shown on the card and is replaced only if the same text is still selected at Apply.
- **Outlook replies** are escaped text with paragraphs. Nothing in an answer is read as HTML.
- **Word and PowerPoint cards** show the full texts; "replace all" says how many places there are.
- **The shared card** uses plain tool names, and its boxes can be scrolled with the keyboard.
- **Apply is refused** when the content shown on a card has changed: cells in Excel, selected text in Outlook and Word, the number of places for "replace all".

**How it works.** The Excel preview puts an undo record into its `targetInput` under a symbol: the number formats and the texts from before the write. The write adds what Excel made of the cells, and Undo compares against that. How a text is entered depends on the format the cell has at Undo. Cards for more than 200 cells read only the formulas, because Excel on the web limits the size of an answer. `approvalStore.ts` is unchanged.

**Settings.** No setting is added or changed. No migration, no API change.

**Tests.** New tests run the real previews and tools through `ApprovalStore`. The Excel mock now enters values like Excel does (a text with "=" becomes a formula, "3/4" a date, constants keep their type). Unit tests and type checks of the four add-ins and the shared package pass.
