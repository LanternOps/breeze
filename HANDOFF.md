# Keyboard and screen reader: lines of quotes and invoices, rates

Branch `fix/keys-billing`, base `fix/shared-parts-joined-38`. No pull request is open. Nothing under `apps/api`, no migration.

| Point | Result |
| --- | --- |
| S8: the catalog search | **Fixed now.** The marked product is read out (`aria-activedescendant`), Enter takes only that one, and the list closes when the field is left. |
| S9: focus on the lines of an invoice | **Fixed now.** After a product: its quantity. After "Add": the search for the next one (a line written by hand: its name). After "Remove": the next line, else the search. "Remove" names the item. |
| S10: refused values in quote lines and the deposit | **Fixed now.** The quick row, a line's quantity, price and cost, the form of a line written by hand, and the percent of the deposit say why, tied to the field and read out. |
| S18: the two supplier searches | **Fixed now.** Found, none, limit and failure are read out, in regions that are in the page before the text. |
| S20: billing settings and rates | **Fixed now.** "Loading" shows for the first read only. A later read keeps the page and the focus, also when it fails. |

No point was fixed already, and none is left.

## Deviations

1. **A crash, fixed on the way (S10).** Typing `-` or `.` as the cost of a quote line threw while the editor was drawn, so the whole editor went down before it could refuse the value. Such a value now counts as "no amount yet". In the margin figures, a refused cost now counts as the stored cost, as a refused price already did.
2. **The search after "Add" and "Remove" does not open its list.** The person did not ask for it, and it would cover the lines. A click, an arrow key or a letter opens it. `CatalogItemPicker` got an optional `ref` for this; its other users do not pass one.
3. **S10 moves the focus to the first wrong field** when a form or the quick row is sent. "Use at most 2 decimals." alone does not say which field it means.
4. **Rates after a failed later read:** the table stays with a notice and "Retry", but its rows cannot be opened or changed until a read succeeds. A form filled from an old row would save the old rates again.
5. **Billing settings after a failed later read:** the page shows what was just saved, with no notice.
6. The menus of the rates table stay open after an action. Before, they closed because the table was drawn anew.
7. Both supplier searches: the fields and "Import & add" now carry names with the product. `controls-have-names.txt` is two lines shorter.
8. "Add" in the form of a quote line written by hand, and the quick row, keep the focus while they save. Before, they were switched off and dropped it.

### Seen and left as it was

- In the rates table, "Clone", "Set default" and "Archive" do not name their profile. "Restore" now does, because the focus could land on another profile's.
- The tick boxes of a quote line, and fields that save when they are left, are still switched off while they save.
- The form of a quote line written by hand can still be typed in while it saves, and is emptied after it.
- The notes and terms of an invoice still have no name for a screen reader (they are on the list in `controls-have-names.txt`).
- No native speaker has read the new texts in the seven other languages.

## Checks

All on the last commit of the branch.

| Check | Result |
| --- | --- |
| Tests of the changed folders (`billing`, `catalog`, `ContractEditor*`, `TicketPartsCard*`) | 182 of 182 files passed, 2762 tests passed, 1 skipped |
| Every web test that reads the source from disk | 225 of 226 files passed, 5278 of 5280 tests passed, 1 todo. **One is red: `keyUsage.test.ts`**, for a line that is the same on the base (see "Lines for files of others") |
| `npx astro check` in `apps/web` | 7173 files, 0 errors, 0 warnings |
| `pnpm pre-pr` | **Exit 1: 79 passed, 2 failed**, both outside this change (below) |

The web tests have 3653 files in all; the full web suite was not run. The API tests were not run, as no route changed.

The two failures of `pnpm pre-pr`:

- `typecheck @breeze/api` was killed (SIGKILL) while other type checks ran beside it, most likely for lack of memory. Run alone afterwards, `tsc --build tsconfig.tests.json` in `apps/api` ended with exit 0.
- `golangci-lint` needs the header `pcap.h`, which this container does not have. It was not run in another way; no Go file changed.

### Seen red before the change

- S8: 7 of 8 new tests (no marked product, no list name, a held Enter took a product, the list stayed after Tab, Escape reached the dialog around it, the field went off while busy). The eighth, "keeps the list when only the window is left", was green before and guards that it stays so.
- S9: 9 of 9.
- S10: 6 of 7 at the first run. Two of these six (the form written by hand) stopped on a wrong test id of mine. I ran them again later against the old code, and both were red for the fault itself. The seventh (focus back after a failed save) was green before, because jsdom keeps the focus on a field that is switched off and a browser does not.
- S18: 7 of 7. Three in `DistributorLookup` stopped at the missing name of the search field, before they reached the live region.
- S20: 8 of 8, plus one older test that I changed on purpose ("Set default" is now `aria-disabled`, not `disabled`). One of the 8 (archive) first stopped on a query of mine that matched two places; run again against the old code, it was red for the lost focus.
- Review: 4 tests, for the list that opened by itself (2), the old row that could be opened, and "Restore" without a name.

### Review

One reader, one round, five findings, all right and all fixed: a stale row could save old rates again; the list opened by itself; two gaps in the layout closed by an empty region (`last:-mt-3`, `last:-mt-2`); after a restore the focus could land on another profile's "Restore". The two gaps have no test: jsdom has no layout.

## To look at in a browser

Nothing here was looked at in a real browser by me.

1. **Draft invoice, three lines, two catalog items.** With keys only: pick, type a quantity, "Add", pick the next. Then "Remove" on the first, the middle and the last line. The focus is always visible.
2. **The same invoice on a phone.** "Remove" on a middle line puts the focus into the name of the next line, which can bring up the keyboard. See decision 1.
3. **Draft quote with one pricing table.** Quantity `0`, price `1.005`, cost `-4`, in a line, in the quick row and in the form written by hand. The message stands under the field, and nothing jumps when it comes and goes.
4. **The same quote with a screen reader.** When the focus moves to a wrong field, listen whether the reason is read once or twice (region and description).
5. **The same quote, deposit "Selected lines", then "Percent" with `150`.** The gap under the type select is the same as before.
6. **Quote, supplier searches** (a partner with TD SYNNEX and with Pax8 connected). A search with results, with none, and with more than the limit. The gap above the first product is the same as before, and the number is read out.
7. **Settings, Billing.** Change the prefix and save with Enter on "Save". The page does not flash and the focus stays.
8. **Settings, Billing, Rates, with three profiles, one archived.** Save in the drawer, set a default, archive, restore. The focus is where you were, or on the row that took the place.
9. **The same, with the network cut after a save.** The notice and "Retry" show above the table, and the rows look switched off.

## Decisions for the owner

1. **Where the focus goes after "Remove" on a phone.** Now: the name of the next line, as decided. It can bring up the keyboard. **Recommended: keep it**, and change only if step 2 disturbs. The other way is the next line's "Remove", where a held Enter would remove line after line.
2. **Billing settings when the later read fails.** Now: silent, because the page shows exactly what was saved. **Recommended: keep it.**

## Lines for files of others

- `apps/web/src/components/organizations/Pax8OrderBuilder.tsx:314`: `keyUsage.test.ts` is red on the base too, as this file is the same there. The line needs the marker:
  ```ts
  showToast({ type: 'warning', message: t(/* i18n-dynamic */ stillOpen ? 'pax8.errors.orderChanged' : 'pax8.errors.submitNotKnown') });
  ```
- Documentation: none needed.

## Release note

Quotes, invoices and billing rates work better with the keyboard and with a screen reader. The catalog search reads out the marked product, the focus stays with your work when you add or remove invoice lines, and a value that is refused in a quote says why at its field. Searches at suppliers say what they found. The billing settings and the rates stay on screen after you save. Typing a minus sign as the cost of a quote line no longer breaks the editor.

## Pull request text

fix(web): keyboard and screen reader for quote lines, invoice lines and rates

Refs #14905

**What changes**

- Catalog search (quotes, invoices, tickets, contracts): the marked product is read out, Enter takes only that one, and the list closes when the field is left.
- Invoice lines: the focus goes from the product to its quantity, from "Add" to the search for the next one, and from "Remove" to the next line. "Remove" names its item.
- Quote lines and the deposit: a refused value says why, tied to its field and read out. What is stored and how it is rounded do not change.
- Supplier searches: found, none, limit and failure are read out.
- Billing settings and rates: "Loading" shows for the first read only; a later read keeps the page and the focus. After a later read of the rates fails, rows cannot be opened until a read succeeds, so that old rates are not saved again.
- Fixed on the way: `-` or `.` as the cost of a quote line no longer breaks the editor.

**How it was checked**

Tests with real key presses that look at `document.activeElement`. New texts are in all 8 languages. No setting, no API change, no migration.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MjnQ6j5NGGRGCmW3fp
