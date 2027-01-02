| Point | Result | What is different now |
|---|---|---|
| 1. A ticket reads itself again at every return to the window | fixed now | `useReadOnReturn.ts` reads nothing within 30 seconds of the last read of that part. Return after 5 s: 7 requests, now 1. After 20 s: 8, now 2. After 30 s or more: 10, as before. The rest at 5 and 20 s comes from files of others (see "Lines for files of others"). |
| 2. Two parts ask for the same thing at the same time | fixed now | One helper, `lib/api/sharedRead.ts`, for `/partner/me`, `/device-groups` and `/orgs/sites`; `wispVisibility.ts` uses the existing `partnersMe.ts`. A quote: groups and sites 7 + 7, now 1 + 1. |
| 3. The notifications are read twice while a page opens | fixed now | The read in `NotificationCenter.tsx` no longer depends on the texts. Devices page: 2, now 1. |
| 4. Lists for a choice that is not open yet | fixed now | The catalog on a quote and on a ticket, and the organizations for "Move", are read when the choice opens. The currency takes the list of the organization switcher. |

No point was fixed already, and none was left out.

Branch: `fix/tickets-and-frame-read-once`, from `origin/fix/shared-parts-joined-60` at `498b778c33`. No pull request was opened.

Requests in the built application, with made-up answers that each take 150 ms, old code and new code measured the same way:

| Page | Before | Now |
|---|---|---|
| A quote opens | 40 | 26 |
| A ticket opens | 50 | 48 |
| Devices opens | 31 | 30 |
| Partner settings opens | 22 | 22 |
| Back on a ticket after 5 / 20 / 60 / 70 / 120 s | 7 / 8 / 10 / 8 / 10 | 1 / 2 / 10 / 2 / 10 |

The same count with answers that come at once: quote 41 to 28, ticket 51 to 48, devices 31 to 30. Partner settings showed 22 and then 23: how many reads overlap depends on the moment.

**What did not get better:** `GET /partner/me` is still asked twice on a ticket, and `GET /orgs/partners/me` still three times on a ticket, a quote and the partner settings. Those reads do not overlap, or come from files of others. Nothing is kept after a read ended, as decided.

## Deviations

- **Six commits for four points.** `e0177ad412` belongs to point 1: the review found that after a change whose read failed, the next return was held back. The last commit is one more test for point 4; the test file was run alone after it (11 tests passed), together with the type check and the lint.
- **Time, checklist and related tickets count only their opening and their returns.** These three cards are not mine and do not tell the hook when they read. A read after an action in them does not start the 30 seconds anew. They also swallow a failed or skipped read, so that counts as a read: what they show can stay old until the first return 30 seconds later. Before, the next return read at once. The lines that end this are below.
- **The organizations are also read when the form for a part opens** and its catalog can be chosen from, and the catalog waits for them. The price of a picked item follows the currency of the organization, and the billing settings of an organization change that currency without telling the list of the switcher. With many organizations the choice therefore comes later than the catalog alone would; the rest of the form can be used meanwhile. Only organizations that the page knows already are brought up to date, so this never changes which organization is chosen.
- **`QuoteBlockCard.tsx` is not mine.** `QuoteEditor.tsx` therefore notices the press on "Add from catalog" on the container of the section, by test id.
- **`TicketMoveOrgDialog.tsx` is not mine.** "Loading…" is an option without an id in its list. A screen reader finds it in the list, but it is not announced.
- **While the organizations for "Move" are read, nothing older is offered.** Otherwise an organization could be chosen that the new list no longer has.

## How it was checked that no old answer stays

| Point | After an action | After a change of the organization | After "Retry" |
|---|---|---|---|
| 1 | Tests: a change of the ticket and a removed part are read at once; if that read fails, the next return reads, however soon | Another ticket sets the age back to "never read" (read in the code). A change in the switcher loads the page again, as before | Goes the same way as the first read and is never held back (test for the ticket: "a reload that fails") |
| 2 | Nothing is kept after a read ended. Test: a question after the answer asks again | The address, with the organization in it, is the key. Test: two organizations never share. A sign-out drops reads under way | Test: a failed answer is not shared with the next question |
| 3 | The read, its timer and the handling of arrivals are as before; only the dependency on the texts is gone | As before | As before |
| 4 | Test: after a new catalog item the quote reads the list again if it was opened before; if not, nothing is read until it opens | "Move" reads at each opening (test). The currency is looked up by the organization of the ticket (test) | Tests: "Retry" in the quote's catalog reads again. The ticket's catalog has no Retry, as before |

## Checks

- Web tests: **787 of 787 files** passed, 13951 tests passed, 1 is a "todo". These are all tests in `components/tickets`, `components/billing/quotes`, `components/layout`, `components/auth` and `lib` (630 files) and all web tests that read the source from disk (251 files); 94 are in both. `apps/web` has 3814 test files; the other 3027 were not run.
- `npx astro check` in `apps/web`: 7345 files, 0 errors, 0 warnings, 537 hints.
- `pnpm pre-pr`: 81 passed, 1 failed. The failure was the Go lint, because a system header (`pcap.h`) was missing here; no Go file is changed on this branch. With the header installed, the Go lint alone ran again with the same base: 0 issues. The whole of `pnpm pre-pr` was not run a second time.
- `pnpm --filter @breeze/web build:prod`: passed.
- API tests, contract tests and integration tests of the API: not run, because no route and no service was changed.
- No new text: "Loading…" is the existing `common:states.loading`. No language file was changed.
- One reviewer read the finished difference: 7 findings. Fixed: the form for a part could switch the chosen organization; the hold-back after a failed read, with its missing tests; a chosen organization that vanishes in "Move"; "Move" did not say that it was reading. Not fixed: the three cards of others (lines below), and the catalog that waits for the organizations (decision 1).

## What was seen red

- Point 1: 8 tests, each because more reads went out than expected. After the review 2 more (ticket, parts): "expected 2 to be 3", because the next return did not read after a failed read.
- Points 2 and 3: 4 tests. Wisp 3 reads in place of 1, `/partner/me` 2 in place of 1, groups and sites 3 and 3 in place of 1 and 1, notifications 2 in place of 1. The tests of the helper failed because it did not exist.
- Point 4: 12 tests in 4 files, because the lists were read before the choice opened or nothing said that they were being read. One more test, for the read after a new catalog item, was seen red by switching that read off: 1 read in place of 2. The case that the chosen organization stays was written together with its fix and was not seen red.

## To look at in a browser

1. **Ticket, back in the window.** Data: a ticket with a part, a time entry, a checklist step and a related ticket; a second browser with another person. Change the priority in the second browser. Come back to the first within 30 seconds: the priority stays. Come back after 30 seconds: it is new, without a loading state.
2. **Ticket, Add part.** Data: a partner with at least one active catalog item with a price in the currency of the ticket's organization. Slow the network. Press "Add part": "Loading…" stands where the choice will be, the description can be typed meanwhile, and the keyboard stays there when the choice arrives.
3. **Ticket, price after a change of currency.** Data: an organization with a ticket, an item with prices in two currencies. Change the currency in the billing settings of the organization, go to the ticket by a link, add a part from the catalog: the price is that of the new currency.
4. **Ticket, "Move to another org…".** Data: at least three organizations. With a slow network the list shows "Loading…" and Move cannot be pressed. Then all organizations are there, and the focus has not moved. Look at whether the open list of the browser takes in the new entries.
5. **Quote, Add from catalog.** Data: a draft quote with two pricing sections and a catalog item. Slow network, keyboard only: open the field with Enter and type at once. What was typed stays and the focus stays. Do the same with the tab "Catalog item" in the open form.
6. **Quote, catalog that cannot be read.** Block `/catalog` in the browser, open the field: the message with "Retry" comes, and the keyboard is on "Retry". Unblock and press it.
7. **Quote with an empty catalog.** The note with the link to the catalog comes, and the keyboard is on the link.
8. **Small screen (320 px).** Steps 2 and 5: the "Loading…" line does not make the page wider.
9. **Screen reader.** Steps 2 and 5: "Loading…" is spoken once. In step 4 it is found in the list but not spoken by itself.

## Decisions for the owner

1. **Should the catalog in the form for a part wait for the organizations?** It protects the price after a change of currency. Recommendation: keep it until the line for `OrgBillingSettings.tsx` is in, then take `readOrganizationsAgain` out of `TicketPartsCard.tsx`.
2. **Should an answer of `GET /partner/me` and `GET /orgs/partners/me` be kept for some seconds after it ended?** Only that would remove the repeats that do not overlap. Recommendation: no. Saving a setting would then need to clear it in each place that saves.

## Lines for files of others

**`W/tickets/TicketTimeBilling.tsx`, `TicketLinksCard.tsx`, `TicketChecklistCard.tsx`**, so that their own reads count and a failed or skipped one does not:

```ts
/** When this ticket's list was last read; 0 while it was not. */
const readAt = useRef(0);
```

- `TicketTimeBilling.tsx`: in `refresh`, next to `loadSeq`, `if (!quiet) readAt.current = 0;`. At its end, `if (summaryRead && entriesRead) readAt.current = Date.now();`. Then `useReadOnReturn(() => refresh(true), readAt);`. Before `latestTicketId.current = ticketId;` put `if (latestTicketId.current !== ticketId) readAt.current = 0;`.
- `TicketLinksCard.tsx`: in `load`, `if (!quiet) readAt.current = 0;` at the start and `readAt.current = Date.now();` next to `setLinks(body.data as TicketLinkRow[]);`. Then `useReadOnReturn(() => load(true), readAt);`. Another ticket already goes through `load()`.
- `TicketChecklistCard.tsx`: in `refresh`, `readAt.current = 0;` before the `try` and `readAt.current = Date.now();` next to `setItems(summary.items);`. In the read on return, `readAt.current = Date.now();` next to `setItems(now);`, and `readAt` as the second argument of `useReadOnReturn`.

**`L/lib/ticketApproval.ts`** about 184 reads `/approval-summary` at every return. This is the one request that is left after 5 seconds. `useReadOnReturn` lives in `components/tickets`; move it to `hooks/` first, then, with a `readAt` ref set where the answer is accepted:

```ts
useReadOnReturn(() => read(true), readAt);
```

**`L/lib/defaultTimezone.ts`** has its own copy of a shared `/partner/me`. In `getPartnerTimezone`, in place of the `fetchWithAuth` and the two lines after it:

```ts
const { ok, data } = await getPartnerMe(); // from './api/sharedRead'
if (!ok) return null;
const body = data as { timezone?: unknown } | null;
```

**`W/billing/OrgBillingSettings.tsx`**, after the change of currency succeeded, next to `void load();`:

```ts
void useOrgStore.getState().fetchOrganizations();
```

**`W/billing/quotes/QuoteBlockCard.tsx`**: a property `onOpenCatalog: (blockId: string) => void`, called where `setMode('catalog')` is pressed (the button `quote-block-add-catalog-…` and the tab `quote-line-mode-…-catalog`). `QuoteEditor.tsx` then passes `onOpenCatalog={openCatalog}` and loses `OPENS_CATALOG` and the `onClick` on the container.

**`W/tickets/TicketMoveOrgDialog.tsx`**: a property `reading?: boolean`, and below the select:

```tsx
<p role="status" className={reading ? 'text-xs text-muted-foreground' : 'sr-only'}>{reading ? t('common:states.loading') : null}</p>
```

`TicketWorkbench.tsx` then passes `reading={readingOrgs}` and no longer puts the option without an id into the list.

**Documentation:** `D/features/ticketing.mdx` line 19, in place of its first sentence:

```
When you come back to the browser window, an open ticket is read again if it was last read more than half a minute ago, so you see what a colleague changed meanwhile.
```

## Release note

Tickets and quotes ask the server for less. A ticket no longer reads itself again each time you come back to its window within half a minute. A quote reads its device groups and sites once for all its lines. The catalog, and the organizations that a ticket can be moved to, are read when you open the choice.

## Pull request text

**fix(web): tickets, quotes and the frame ask each thing once**

Refs #14905

Parts of a page asked the server for the same thing several times, or for lists that nobody had opened.

- **Back in the window:** a part of a ticket is not read again within 30 seconds of its last read. The first return after that reads everything. What a person does is still read at once, and if the read of the ticket or its parts after a change fails, the next return reads.
- **Shared reads:** `lib/api/sharedRead.ts` shares a read that is under way, by its full address. Nothing is kept after it ended, a failed answer is not passed on, organizations never share, and a sign-out drops what is under way. Used for `/partner/me`, `/device-groups` and `/orgs/sites`; Wisp's visibility uses the existing `getPartnersMe`.
- **Notifications:** the read no longer depends on the translations, which arrive later and started it a second time.
- **Lists for a choice:** the catalog on a quote and on a ticket, and the organizations for "Move", are read when the choice opens. The page says so and the keyboard stays where it is. The currency of a ticket comes from the list that the organization switcher has read.

Requests in the built application with made-up answers of 150 ms: a quote opens with 26 in place of 40, a ticket with 48 in place of 50, and a return to a ticket after 5 seconds asks 1 in place of 7.

**Tests:** each request that no longer goes out is counted in a test. 787 web test files ran and passed (the changed folders and all tests that read the source from disk); `astro check` has 0 errors. No API, migration, permission or text was changed.
