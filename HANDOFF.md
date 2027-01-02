# tickets, quotes and integrations: lines that were left

**Round 2 is at the end. Where it differs from the text above it, round 2 is right.**

Branch `fix/read-once-second-half`, from `origin/fix/shared-parts-joined-63`. Web only: no API, no migration. Round 2 adds one sentence in the 8 languages. Fifteen commits: ten of round 1 and five of round 2.

| Point | State |
|---|---|
| 1. Three cards of a ticket and its approvals read again at every return | fixed now; the hook is in `L/hooks/` |
| 2. `/partner/me` asked twice | fixed now |
| 3. The list of organizations after a changed currency; no price by a currency that could not be read again | fixed now, both halves (the second as amended) |
| 4. The quote learns by a test id that its catalog opened | fixed now |
| 5. "Move to another organization" says that it reads | fixed now |
| 6. Huntress: the result of a first save, a green warning, the small button | fixed now |
| 7. A failed mapping is said twice | fixed now in Huntress and SentinelOne |
| 8. "Test webhook" in the details sends two | fixed now |
| 9. "Loading…" stays after the switch to the line typed by hand | fixed now |

## Deviations

- **Point 3, billing settings.** Not the literal `fetchOrganizations()`: that one chooses another organization when the chosen one is no longer in the list. `readOrganizationsAgain` of the parts card never touches the choice, so it moved to `L/lib/readOrganizationsAgain.ts` and both use it.
- **Point 1, refusals.** A failed read does not count, but a refusal (403, for the approvals also 404) does: otherwise a person without the right would ask again at every return.
- **Point 7, where it is said.** In the row. Above the list, with the name in front, when a search, another order or another page has taken the row away. As a message when the person left the panel, and also while the question "move?" is open, because the question covers the row. It goes when the next try starts, when the list says that the mapping was made after all, and with a disconnect.
- **Points 4 and 9.** The status line of the catalog moved from `QuoteEditor.tsx` into `QuoteBlockCard.tsx`, which knows whether its catalog is open. In `QuoteEditor.tsx` only the lines for this changed.
- **Point 8.** The row and the details each hold back their own button. A press in the row and then one in the details still sends two: they can send different events.
- **Point 5.** The reviewer found that a window closed while it reads started the next time with its words already there. Repaired in the same effect of `TicketWorkbench.tsx`.

## Checks

- **Web tests: 876 of 876 files ran and passed** (16,272 tests passed, 5 skipped, 1 todo), on the finished code. These are all tests under `components/tickets`, `components/billing`, `components/integrations`, `components/webhooks`, `hooks` and `lib`, and every web test that reads the source from disk. The web app has about 3,836 test files; the others were not run.
- **`pnpm pre-pr`: 80 checks passed, 1 failed.** The one is the Go lint: the machine has no `pcap.h`, so it cannot compile. No Go file is changed. CI has to say that one.
- **`astro check`:** passed, as the type check of the web app in `pre-pr`.
- **API, contract and integration tests:** not run, because no route or service is changed.
- Node was 22.24.0; the repository asks for 22.23.4.

One reviewer read the finished difference. It found five things; four are repaired (commit "what the review found…"), one is a decision below.

## What was seen red

Each was red before the change, for the reason of its point.

| Point | Tests | Red because |
|---|---|---|
| 1 | 8 (time, checklist, links, approvals; 2 each) | a return within 30 seconds of the last read asked again |
| 2 | 1 | two requests to `/partner/me` |
| 3 | 3 | the list was not read after the save; a part took the price of the former currency after a 403 and a 500 |
| 4 | 1 | `onOpenCatalog` was not called |
| 5 | 3 | no status line; a choice without an id in the list |
| 6 | 3 | the message was gone; the warning was green; the button had no size |
| 7 | 4 (2 for each vendor) | a box and a message; nothing in the row |
| 8 | 1 | two deliveries |
| 9 | 2 | the line stood under the line typed by hand |
| Review | 6 | the time entries were asked for again after a 403; the move window mounted with its words; no name above the list; the failure stayed although the list said "mapped" |

Two tests were never red and only hold what was right already: the price in the changed currency after a good read (point 3), and the message to a person who left the panel (point 7). In `integrationCards.test.tsx` one existing test expected the message of a refused mapping; for Huntress and SentinelOne it now expects the words in the row.

## To look at in a browser

Nothing was looked at in a browser.

1. A ticket with time, a checklist, a link and an approval. Leave the window and come back within 30 seconds: no request. After more than 30 seconds: one for each card.
2. An organization and a catalog item with prices in two currencies. Change the currency in the billing settings, open a ticket without loading the page again, add a part from the catalog: the new price. Then block `/orgs/organizations` and load the ticket again: the price stays blank and the catalog can be used.
3. A draft quote with a pricing section, slow network. Open the catalog: "Loading…". Switch to the line typed by hand, or close the form: it goes. Switch back: it is there again until the items are.
4. A ticket, slow network, a screen reader. "Move to another organization": "Loading…" below the choice is read out. Cancel while it reads and open again: read out again.
5. No Huntress integration. Save a first one and let the read after it fail: "saved" stays above the error. With a warning from the save: the colour of a warning, light and dark.
6. Huntress with organizations, a phone. Type in the search: the button to clear is easy to hit and the text does not run under it.
7. Huntress and SentinelOne with an organization not mapped yet, the save refused. Table: once, below the field. Phone: once, in the card. Sort so that the row leaves the page before the answer: once, above the list, with the name. Change an existing mapping and confirm: a message, and the question stays.
8. An active webhook, slow network. Press "Test webhook" in the details twice: one delivery, and the focus stays on the button.
9. Steps 2, 4, 5 and 7 at 320 px.

## Decisions for the owner

1. Prices after one failed read of the organizations: done in round 2.
2. **Pax8 says a failed mapping by a message only.** Recommendation: the same as the other two, in the row.

## Lines for files of others

- `W/time/HeldEntryControls.tsx`: built already, in another way.
- Documentation: none. `D/features/ticketing.mdx` already says that an open ticket is read again after more than half a minute, and that is now true for its cards too.

## Release note

- Coming back to a ticket within half a minute no longer reads its time, checklist, links and approvals again.
- A new part takes its catalog price in the currency the organization has when the form opens, also after a change elsewhere. If the currency cannot be read, the price stays blank and the form says so.
- A part that is edited takes catalog prices in its own currency, and the form shows that currency when the organization has another.
- Huntress and SentinelOne show a mapping that failed once, beside its row, while the refused organization is still chosen.
- A quote line typed by hand needs a price. An empty price is no longer saved as 0; a typed 0 still is.
- Huntress keeps the result of a first save on the screen, and shows a warning as a warning.
- Two quick presses on "Test webhook" send one test.

## Pull request text

**fix(web): tickets, quotes and integrations ask once and say it once**

Refs #14905

**Tickets**
- The cards for time, checklist and links, and the approvals, say when they were read last. A return to the window within 30 seconds asks nothing.
- "Move to another organization" says in a status line that it reads the organizations.
- Each opening of the form for a new part reads the currency of the ticket's organization. Without an answer that has this organization the price stays blank and the form says why. A pick during the read is filled when it ends.
- A part that is edited takes price and cost in its own currency.
- After a changed currency in the billing settings the list of organizations is read again; the chosen organization never changes.
- The time zone of the partner uses the shared read of `/partner/me`.

**Quotes**
- A pricing section says itself that its catalog opens, and shows "Loading…" only while the catalog is open.
- A line typed by hand starts without a price, and an empty price is missing and not zero.

**Integrations**
- Huntress keeps the result of a first save when the read after it fails, and a warning is not green.
- Huntress and SentinelOne say a failed mapping once: in its row while the refused organization is chosen, above the list when the row is not shown, or as a message that names the row when the person has left or the question about that row is open. It is read out once.
- "Test webhook" in the details sends one test for two quick presses.

**Tests:** each change has a test that was red before it. No API change, no migration; one new sentence in all 8 languages.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

## Round 2

| Point | State |
|---|---|
| 1. An edited part takes the organization's currency | fixed |
| 2. The currency is read once for as long as the card stands | fixed |
| 3. A failure stays when it is no longer about the choice | fixed |
| 4. A failure of row A under the question about row B | fixed |
| 5. The failure is read out again after a sort, search or page | fixed |
| 6. A quote line typed by hand can go in for nothing | fixed, with the empty start |

**What was seen red**

| Point | Tests | Red because |
|---|---|---|
| 1 | 3 | the picker offered €120.00 for a USD part; no "No USD price"; no currency beside the price |
| 2 | 9 | one read for all openings; the price by what the page knew (120 in place of 100); nothing said after a failed read; the picker waited for the organizations; an edit read them |
| 3, 4, 5 | 7 for each vendor | the line stood after another choice; a message in place of the row; no name; an alert drawn again |
| 6 | 1 | the field started with 0 |
| Review | 3 | see below |

**What I decided otherwise, or had to choose**

- **Point 2.** The price of a new part goes only by the answer itself, never by the currency that the page hands to the card. So the older list in `TicketWorkbench.tsx` needed no change; it now only decides whether the form shows the currency of an edited part. `readOrganizationsAgain` returns the organizations it read, and the card looks for its own. `TicketDetailsSections.tsx` hands over the id.
- **Point 2.** The picker no longer waits for the organizations. Until they are read it shows no prices.
- **Point 2, permissions.** Without the right to read the catalog the organizations are not read and nothing is said: no price would come from there.
- **Point 1.** "No USD price" is also said for a new part. If the page does not know the currency of the organization, the form shows that of the edited part.
- **Point 3.** Discard and then the same organization again: the line is back, because it is about the choice again. It is not read out again.
- **Point 4.** `useMappingMove` now also returns which row its question is about. Pax8 uses it too and is unchanged. Under an open question a screen reader may not read out what happens behind it; the line is in the row when the question closes.
- **Point 6.** Ten places in tests of the quotes folder now type a price, and one test outside it (`billing/shared/leavingDrafts.test.tsx`) has another start.
- **Two more commits than asked:** what the review found, and one expectation in a test, both after the three commits were pushed.

**What the review found, all repaired**

- A ticket moved to another organization with the form open kept the price in the former currency. The form now closes, as for another ticket. What was typed in it is gone.
- Save before the currency was there dropped the cost without a word. Save now waits, and the form says "Loading…".
- An item beyond the first 200 was said to have no price after the price was cleared.

**Checks**

- **Web tests: 832 files ran.** They are all tests under `tickets`, `billing`, `integrations` and `lib`, every web test that reads the source from disk, and the tests elsewhere that use the changed parts. 831 passed. `integrations/integrationCards.test.tsx` had 2 failures, because it expected the message without the name of the row (point 4). I changed that expectation; the file passed when run again with `mappingCards.test.tsx` (2 of 2 files, 140 tests). The 832 were not run again as one run.
- **Tickets on the finished code:** the repairs of the review came while that run was going, so `tickets` and the other tests that use the form ran again: 86 of 86 files, 2,765 tests.
- **Type check** of the web app (`astro check`, in `pnpm pre-pr`): passed. `pre-pr`: 80 passed, 1 failed, again only the Go lint for the missing `pcap.h`. After it only the one expectation above changed.
- API, contract and integration tests: not run, no route or service is changed. The browser test of quotes (`e2e-tests`) fills in a price already; it was not run.

**To look at in a browser, more**

10. An organization in EUR with a part in USD from before. Edit it, unlink, pick an item with both prices: the USD price, and "USD" beside the field. Also at 320 px.
11. A new part with a slow `/orgs/organizations`. Pick an item: "Loading…", then the price. With the request blocked: the sentence under the price.
12. Huntress, two rows not mapped. Save one on a slow network, then open the question about another row: the failure stands in the first row. With a screen reader: read out once, and not again after a sort.
13. A quote, a line typed by hand: no price, "Add", the reason under the row and the focus in the price.

**Decisions for the owner, more**

1. The quick row at the foot of a quote table still takes an empty price as 0; it shows "0.00" as a hint. Recommendation: the same rule as in the form.
2. The line typed by hand in an invoice still starts with "0.00" (`W/billing/InvoiceEditor.tsx`, about 285). Recommendation: the same rule.
