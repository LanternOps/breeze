| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | Draft quote, header (`QuoteHeaderMeta.tsx`, `QuoteWorkspace.tsx`) | title and customer are editors only for a person who may change quotes | fixed | Both follow `quotes:write`, the permission that the route asks for. Otherwise: heading and text, as on a quote that is no draft. The buttons of a new line that write to the catalog follow `catalog:write`. The invoice editor needed no change; two tests now pin it. |
| 2 | Draft quote and draft invoice | leaving the page loses an edit that was not saved | fixed | `useUnsavedGuard` once per page, in `billing/shared/draftWork.tsx`. |
| 3 | Draft quote and draft invoice, below `xl` | the bar with the totals covers what has the focus | fixed | Proven in Chromium first (390x780). The pinned header covered nothing on the quote. |
| 4 | Draft quote and draft invoice | a failed save is easy to miss | fixed, with one open detail | Title, heading, rich text, table name, cover fields and deposit percent got the existing badge. Open: see "announced once" under Decisions. |

# Handoff: billing editors, unsaved work

- Branch: `fix/billing-editors-unsaved-work`, from `origin/fix/shared-parts-joined-2` at `04ccd0d37a` (nothing newer there at the last look). `origin/main` is not merged.
- No pull request was opened, as asked. Title and text are at "Pull request text".
- Before the work, none of the four points was fixed on `origin/main`.

## What was asked for and where it stands

1. Header by permission, and every control of both editors gone through: done, list below.
2. A question before unsaved work is lost: done for a link, Back, the organization switch and closing the tab.
3. Nothing hidden behind the bar: done for both editors.
4. A badge on every field that saves when it is left, and a way to save again: done. Leaving the field again sends it again.
5. Not more requests than before, none twice: done, counted in a test for all 24 fields, each left by a click on a link. One narrow addition: see Deviations.
6. What Send and Issue wait for: unchanged.

## What a person without `quotes:write` or `invoices:write` can still start

On a draft, in both editors and both headers:

- Fold and unfold (sections, lines, internal details), switch tabs, follow links.
- Turn "show cost and margin" on and off.
- The header actions that have a permission of their own, for a person who holds that one (send, accept for the customer, clone, PDF).
- Nothing else. No field, choice, drag handle, menu, image or cover control, deposit, tax or line control is enabled.

## When the page asks, and when it does not

Asks:

- A field whose save failed, and a field with new text that has the focus. So does a number out of range, which is never sent.
- A new line or section that was typed and never added.
- The open form of a table or a callout, when it differs from what is stored. Values of a contract, and the allowance of a line for a set of devices, until they are saved.
- "No cost", the switches and picture of the cover page, and a removed allowance, after the server refused them.

**When is a new line or section "not empty"?** When it holds any text other than spaces (for rich text: text between the tags), a quantity other than 1, a price other than 0, or a chosen picture. It counts also while its form is folded or another kind of section is shown, because the form keeps the text. Choices alone do not count: taxable, cadence, kind of section, a picked catalog item, a search text. While the add is on its way it does not count; when it fails, it counts again.

Does not ask:

- A save on its way, and the moment between a good save and the next read of the document.
- A deletion in its undo time.
- After send now, accept, decline, issue and delete by a button of the page. A send that waits for its Undo leaves a draft, so that one still asks.
- A new revision can only be opened from a quote that is no draft, and there nothing is editable.
- The old value typed back in.

`useRegisterDirtyForm` in both editors is unchanged. The guard registers a second count beside it; the two add up and cannot contradict each other.

## Deviations

- **One request that did not exist before:** after the server refused "No cost" on a line without a cost, leaving the cost field sends it again. Without that there was no way to repeat it from the field. Nothing is sent without such a refusal.
- **A refused deposit percent stays in its field.** Before, the field went back to the stored value and the typed one was lost. The totals show the stored deposit meanwhile, because that is what the customer would get.
- `AcceptOnBehalfDialog.tsx` got one optional callback, so that the links in its notice about other contracts do not ask.
- The fixes after the review are a fifth commit.

## Review

Review run: in-session reviewer subagent. It reported nine findings and no doubled request, hook, effect or server-render fault.

| finding | what was done |
|---|---|
| totals showed a refused deposit percent | fixed |
| refused "No cost" over an unknown cost was not noticed | fixed |
| refused switches and picture of the cover page were not noticed | fixed |
| deposit saved through its kind counted as unsaved meanwhile | fixed |
| refused removal of an allowance was not noticed | fixed |
| badges show from the first typed character, and can be read out twice | left, decision 2 |
| an emptied deposit percent stays "unsaved" until a percent is typed | left: it is not saved, and the field says so |
| the badge of a rich text is not tied to its field | left: the editor component (`components/common/RichTextEditor.tsx`) takes no description and was not part of this package |
| an expired session may ask on the way to the login page | left, not reproduced: the text would be lost there too |

## Seen red first

- Point 1: 4 of 7 tests for readers, and the catalog test.
- Point 2: 75 of the first 128 tests. The ones that were green from the start pin what must not change (one request, no question).
- Point 3: 3 of 7, then the test for the bar's own buttons.
- Point 4: 17 of 28.
- After the review: 6 of 6. The assertion on the totals was proven by switching its fix off.
- The two invoice tests for readers were green from the start.

## Checks

| check | result |
|---|---|
| `vitest run src/components/billing src/components/agreements` | 165 of 165 files, 2486 tests passed |
| `vitest run src/lib src/locales src/components/shared` and the two settings folders of the guard | 512 of 513 files passed. The failing one, `no-wipe-history-state.test.ts`, was right about a new test fixture; fixed, and it passes in the next row |
| every web test that reads the source from disk | 202 of 202 files, 4543 tests passed, 1 todo |
| `pnpm pre-pr`, after the last code change | 65 passed, 0 failed, 0 skipped (with lint and `astro check` of the web, and the API typecheck) |

- The second row ran before the fixes after the review, which changed only files under `components/billing`; the first and third row ran after them.
- Docs search (`features/quotes.mdx`, `features/invoices.mdx`): no control was renamed and no text is wrong now.
- API checks: nothing changed under `apps/api` or `packages/`.
- Refused calls: none.

Seen in Chromium, on the real pages over a made-up API:

- 390x780, 60 times Tab: on the quote no stop is hidden behind the bar, before the fix several were. On the invoice 0 of 41, before 7.
- Badges at 390, 1024 and 1280 px: all visible, nothing pushes the page sideways.
- Quote and invoice, 1280 px: an untouched page does not ask, also after the rich text had the focus; a typed and a refused field do. A link and Back asked once each, and the page stayed.
- After the last fixes, 390 and 1280 px: the cover page's badge is visible, nothing pushes the page sideways, 60 times Tab hides nothing behind the bar.

## Not verified

- Against a real API and database. No part of this ran on a full stack.
- The organization switch and the closing of the tab in a browser; both are tested in jsdom over the real `lib/unsavedWork.ts`.
- With a real screen reader.
- Firefox and Safari.
- Playwright specs: none uses a control that changed, so none was adapted, and none was run.
- Left to CI: the complete web and API unit suites and the integration suites.

## What to look at in a browser

1. **`/billing/quotes/<draft>` as a person who may only read quotes:** the title is a heading, the customer is text.
2. **The same draft as an editor, request blocked or API stopped:** change the title, a heading, a rich text, a line price and the deposit percent, leaving each field. Each shows its badge or mark. Then click a link, press Back, switch the organization, close the tab: one question each. Allow requests again, focus and leave a field: the badge goes.
3. **Deposit percent refused:** the field keeps the typed number with "Unsaved", the totals show the stored deposit.
4. **Type a name into the empty last row of a price table, then click a link:** it asks. Delete the quote instead: it does not.
5. **Type in a field and click a link straight away, with a working API:** no question, one request, and the value is saved.
6. **390 px wide, quote and invoice:** press Tab through the page; nothing with the focus is behind the bar. Tick two lines, so that the bar is taller, and do it again.
7. **`/billing/invoices/<draft>`:** steps 2, 5 and 6, and Issue with a half-typed new line.

## What the next waves must know

- A new field in either editor says with `useUnsavedForm(...)` from `billing/shared/draftWork.tsx` that it holds work. `useHeldEdits` keeps "typed or refused" apart from "on its way".
- A new button that ends the draft calls `onDocumentDone` after it worked and before it navigates.
- `billing/shared/draftPagesFixture.tsx` opens both pages over an API that can refuse or wait. A new field that saves when it is left belongs in its list `BLUR_SAVED`.
- `useBarScrollPadding` is ready for any page with a bar at the lower edge.

## Decisions for the owner

1. **Should Send wait for more fields?** Send does not stop for a failed save of the deposit percent, the cover page, a heading, a rich text, a table name or a field of a line. For lines the check looks for another key than the one that field saves use (`unsavedFieldLabel` in `QuoteEditor.tsx`). A quote can then go out with the old price while the row shows the new one, marked as unsaved. This was so before and was not changed, as asked. Recommendation: add them in a small package of its own, soon.
2. **When should a badge appear?** It appears with the first typed character, like the older badges of terms and notes. A screen reader can therefore read "Unsaved" once while typing and once more after a failed save. Recommendation: keep it, one rule for all fields.
3. **A typed 0 in an empty cost field is not sent** (the box "No cost" sends it). This was so before; changing it would send a request more than today. Recommendation: send it.

## Release note

Draft quotes and invoices now ask before you leave the page with an edit that was not saved, and every field that could not be saved says so. On small screens the bar with the totals no longer hides the field you are in, and people who may only read quotes see the title and customer as plain text.

## Pull request text

fix(web): quote and invoice editors keep unsaved work and follow the edit permission

```markdown
Refs #14987, #14905

## What changes

- **Header of a draft quote:** the title field and the customer switcher are there for a person with `quotes:write`. Everyone else sees the title as the heading and the customer as text. The buttons of a new line that write to the catalog follow `catalog:write`.
- **Leaving the page:** a draft quote or invoice asks once before an edit that was not saved is lost: at a link, Back, the organization switch and when the tab is closed. It asks for a field that could not be saved, a field with new text that still has the focus, and a new line or section that was typed and never added. It does not ask while a save is on its way, for a deletion in its undo time, or after the document was sent, issued, accepted, declined or deleted by a button of the page.
- **Small screens:** a field that gets the focus is no longer hidden behind the bar with the totals. The scroll padding follows the measured height of the bar.
- **Failed saves:** every field that saves when it is left shows the existing "Unsaved" mark, tied to the field where the field can carry it. Leaving the field again sends it again. A refused deposit percent stays in its field, and the totals show the stored deposit meanwhile.

What Send and Issue wait for is unchanged. No database, API or settings change.

## How

- `billing/shared/draftWork.tsx` joins the existing `useUnsavedGuard` and `useUnsavedForm`, once per page. `lib/unsavedWork.ts` is unchanged.
- `billing/shared/useHeldEdits.ts` keeps "typed or refused" apart from "on its way".
- `billing/shared/useBarScrollPadding.ts` measures the bar.

## Evidence

| check | result |
|---|---|
| `vitest run src/components/billing src/components/agreements` | 165 of 165 files, 2486 tests passed |
| `vitest run src/lib src/locales src/components/shared` and the two settings folders of the guard | 512 of 513 files passed. The failing one, `no-wipe-history-state.test.ts`, was right about a new test fixture; fixed, and it passes in the next row |
| every web test that reads the source from disk | 202 of 202 files, 4543 tests passed, 1 todo |
| `pnpm pre-pr`, after the last code change | 65 passed, 0 failed, 0 skipped (with lint and `astro check` of the web, and the API typecheck) |

- The guard is tested over the real `lib/unsavedWork.ts`. For each of the 24 fields that save when they are left, a test leaves the field by a click on a link and counts one request.
- Chromium, real pages over a made-up API: with 60 times Tab at 390x780 nothing with the focus is behind the bar. Link and Back ask once each. No sideways scroll at 390, 1024 and 1280 px.
- Review run: in-session reviewer subagent. Five findings fixed; the others are left and described in the handoff.

## Not verified

- On a full stack with a real API.
- The organization switch and the closing of the tab in a browser (tested in jsdom).
- With a real screen reader, in Firefox and in Safari.
- Playwright specs: none uses a changed control, none was run.
- Left to CI: the complete web and API unit suites and the integration suites.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXEXsZeNPc2SEBug3wG
```
