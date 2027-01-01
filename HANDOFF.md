| Point | Result | In short |
|---|---|---|
| P7 long lists cut off, totals wrong | **fixed now** (proposals: within the 200 newest the server sends) | Invoices, support, devices, equipment, reports and proposals come in pages of 100 with Previous, Next and "1 to 100 of 240". The page stands in the address (`#page=2`). A sum or a sentence about all rows stands only when the page holds all rows; otherwise it says "on this page". |
| P12 a failed list shows the server's message | **fixed now** | One shared part, `LoadFailed`: the title stays, "We couldn't load your invoices just now. Your IT team can help." and "Try again". On Agreements each list fails for itself. Creating a report or a plan no longer shows the server's message. |
| P13 a hardware plan that fails to load is shown as never made | **fixed now** | Only `PORTAL_REPORT_NOT_GENERATED` means "no plan yet". Anything else is a failure with "Try again". The Devices tab now gets the contact as well. |

Nothing was fixed already, nothing was left out.

Branch: `fix/portal-lists-and-failures`. No pull request is open.

## Deviations

1. **Two new files beside the list components**: `components/portal/usePagedList.ts` (paging for five lists) and `readerLeaves.ts` (a request refused because the session ended or the page was switched off is not a failure of the list). New tests: `pagedLists.test.tsx`, `pages/listPaging.test.ts`.
2. **Pages of 100, not of 50** (round 2), so that customers with 51 to 100 rows keep their true sums. Above 100 rows a sum says "on this page" and the month chart is not shown. See decision 1.
3. **Reports** now come 100 to a page, before 20.
4. **Proposals** are cut into pages in the browser, because the server ignores the page. With exactly 200 rows the page says "101 to 200 of the 200 newest" and that more may exist.
5. **Invoices, support, equipment and proposals are now drawn in the browser too** (before, only on the server). Dates and money therefore follow the browser's language, as on the detail pages. With a German browser, React logs a recovered message (#418) on invoices and proposals; the page is right afterwards.
6. **Pages read by the browser go past the browser cache.** The API lets browsers reuse a list answer for up to 105 seconds, so an invoice just paid could still have been listed as owed. Done with a request header, because `lib/api.ts` is not mine. Where `PUBLIC_API_URL` is set at build time (local development) the header stays out, as the API's CORS list does not allow it; there an answer can be that old.
7. **The link to a device** now looks through the pages until it finds the device. It says that it looks and when the device was not found (round 2).
8. **The limit on reports** now reads "Several reports were asked for in a short time, or one is still being made. Try again in about 2 minutes.", because the limit counts for the whole customer.
9. "Try again" on Agreements is a link that loads the page again: that page has no script of its own. Both agreement lists still show at most the 200 rows the API sends; the finding did not name them.
10. **Added on a note during the work**: in `TicketList.tsx`, `TicketSlaBadge` draws nothing when `ticketSlaLabel` gives no words, so that a request without a target leaves no empty line once the other package changes that function. One test.

## Checks

| Check | Result |
|---|---|
| Tests of `apps/portal`, before the change | 160 of 160 files, 1827 of 1827 tests passed |
| Tests of `apps/portal`, finished branch | 162 of 162 files, 1935 of 1935 tests passed |
| `npx astro check` | 363 files, 0 errors, 0 warnings, 32 hints |
| `npx astro build` | completed |
| `pnpm pre-pr` | 60 checks passed, 0 failed, 0 skipped |
| API tests, integration tests | not run: no API file changed |
| Review by one subagent, one round | 8 points, all fixed in one commit |
| Browser (Chromium, 360 and 1280 px, made-up answers) | see below |

Looked at in the browser, with 240 rows:

- All six lists go to "101 to 200 of …", and the focus goes to the list. No page is wider than the screen, no console message with an English browser.
- All ten views with a failed list show their title and plain words, and "Try again" brings the list back. On Agreements the signed list stays when the other fails.
- Back from an invoice returns to page 2. The menu link returns to page 1. A double click goes on by one page. Enter on Next and then Tab lands on the first row.
- A link to device 210 opens page 3 and marks it. With 12 invoices the total is over all and the month chart is there. "No plan yet" stands only when there is none.
- A total that changed within the 15 seconds of the cache is seen on the next page change.

## Seen red

- First round: 7 files, 79 tests failed and 77 passed, for these reasons: totals over the rows sent, no Previous and Next, the server's message on the page, no title, both agreement lists gone, "no plan yet" on a server error, no contact in the Devices tab.
- After the review: 4 files, 17 failed and 126 passed: a plan whose making failed (behind a 201) said nothing, an ended session and a switched-off page shown as a failure, answers from the browser cache, a device that moved to page 1 not found, an empty last page shown as an empty list, "Page 7 of 1", the wording of the limit.
- The target state without words: 1 failed, 29 passed (an empty line was drawn). Commit `02b0ab289d` was pushed with this test still red: its stand-in answered only the first of two renders. The next commit corrects the test; the component did not change.
- The case "API on another origin" was seen red by taking the condition out.

## To look at in a browser

Not looked at: a real API, a real phone, Safari, Firefox, a screen reader.

1. Customer with more than 100 invoices, some paid. Open Invoices, go to page 2, reload, go back from an invoice. Page 2 stays; the sum says "on this page".
2. Same customer: pay an invoice, go back to Invoices and change the page. The invoice is no longer owed.
3. Customer with more than 100 devices that report regularly, with a hardware plan. Open Devices, the tab "Hardware lifecycle", and **click a computer**. The tab "Devices" opens and its row is marked. Press Back: the plan is there again. (Tried in Chromium with made-up answers; a unit test can only see the attribute on the link.)
4. Customer with more than 200 proposals. The list says "the 200 newest" and that more may exist.
5. Stop the API while Invoices is open, press Next, start the API, press "Try again". Page 2 comes up.
6. Portal user whose session has ended: press Next. The sign-in page comes up, no failure is shown before it.
7. Customer with a hardware plan and a contact, Devices tab "Hardware lifecycle": the contact stands there as on the page under Reports.
8. Screen reader, more than 100 requests: after Next it reads "Support, page 2 of 2" (or of as many as there are). On a link to a device on a later page it reads "Looking for this device…".
9. Phone with iOS Safari at 360 to 390 px: Previous, Next and the count stand in order below the list.
10. Hardware plan with a computer that has been removed since: click it. "Looking for this device…", then "We couldn't find this device in your list. Your IT team can help." Reload: it does not look again.
11. Network page with more than 50 devices: go to page 2, open Invoices from the menu, press Back. Page 2 of the network list comes up.

## Decisions for the owner

1. **Sums for customers with more than 100 rows.** Recommendation: let the API send the sum outstanding, the number of open requests and the number of devices online with the list. Then the sentences are true for everybody again. Until then "on this page" is true but of less use.
2. **Order of devices and equipment.** Recommendation: a fixed order, by name. Today they are ordered by last contact and last change, so rows move between pages while someone reads, and one can be missed.

## Lines for files of others

- `apps/api/src/routes/portal/quotes.ts`, `GET /quotes`: the total is only the number of rows sent. Read `page` and `limit` with `getPagination` as the invoices route does, and:

  ```ts
  const [countRow] = await db.select({ count: sql<number>`count(*)` }).from(quotes).where(conditions);
  // … .orderBy(desc(quotes.issueDate), desc(quotes.createdAt), desc(quotes.id)).limit(limit).offset(offset)
  return c.json({ data, pagination: { page, limit, total: Number(countRow?.count ?? 0) } });
  ```

  Send the number of proposals awaiting an answer as well. `QuoteList.tsx` must change in the same pull request, to `usePagedList` with `portalApi.getQuotes({ page, limit: PAGE_SIZE })`: today it asks once for 200 and cuts the pages itself, and `getPagination` allows at most 100.
- `apps/api/src/routes/portal/assets.ts:72` and `apps/api/src/services/portal/deviceReadModel.ts:102`: a fixed order, see decision 2.
- `apps/portal/src/lib/api.ts`: let the list calls pass `cache: 'no-store'`. Then `PAST_CACHE` in `usePagedList.ts` can become that, without the exception for another origin.
- `apps/portal/src/components/portal/SupportUsagePanel.tsx:108`: `if (error) return <ErrorNotice>{error}</ErrorNotice>;` shows the server's message. Use:

  ```tsx
  if (error) return <ErrorNotice>We couldn't load your support time just now. Your IT team can help.</ErrorNotice>;
  ```
- `apps/portal/DESIGN.md`: a list that did not load uses `LoadFailed`, a list with more than 100 rows uses `Pager` (both in `components/portal/ui.tsx`).
- `apps/docs/src/content/docs/features/portal.mdx`:
  - after the paragraphs on Devices, Reports, tickets and invoices: "The list comes in pages of 100. The page is part of the address, so a link or a reload opens the same page."
  - under Devices and Invoices: "With more than 100 rows, sums and counts cover the page on screen and say so."
  - under Hardware Lifecycle: "If the plan cannot be loaded, the page says so and offers **Try again**. 'No hardware lifecycle plan yet' means that none was made."

## Release note

**Customer portal: long lists come in pages and say when they could not load.** Invoices, support requests, devices, equipment, reports and proposals now come in pages with Previous, Next and a count such as "1 to 100 of 240". Before, long lists were cut off without a word and the totals covered only the rows shown. A list that cannot be loaded now says so in plain words and offers "Try again", and a hardware plan that cannot be loaded is no longer shown as never made. Of proposals, the 200 newest are shown.

## Pull request text

**Title:** fix(portal): long lists come in pages and say when they could not load

**Body:**

Refs #14905

Long lists in the customer portal were cut off without a word, and their totals covered only the rows on screen. A list that failed to load showed the server's message without a title, and a hardware plan that failed to load was shown as never made.

**What changes for the reader**

- Invoices, support, devices, equipment, reports and proposals come in pages of 100 with Previous, Next and "1 to 100 of 240". The page stands in the address as `#page=2`.
- "Total outstanding", "Billed by month", "All devices online" and the like stand only when the page holds all rows. Otherwise they say "on this page".
- A list that could not be loaded keeps its title, says so in plain words and offers "Try again". If one of the two agreement lists fails, the other stays.
- "No hardware lifecycle plan yet" stands only for `PORTAL_REPORT_NOT_GENERATED`. The Devices tab gets the contact for the plan.
- A computer in the hardware plan opens its row in the device list from inside the Devices page too. The search for it says that it runs and when nothing was found.
- Back works again after a tab click on Devices and after paging the network list.

**How**

- `ui.tsx` has `LoadFailed` and `Pager`; `usePagedList.ts` holds the paging of five lists: late answers are dropped, a second click counts once, the focus goes to the list, the router's history state is kept.
- Pages read by the browser go past its cache, so an invoice just paid is not listed as owed.
- `/portal/quotes` sends at most 200 rows and their number as the total, so proposals are paged in the browser and a full answer says that more may exist.

**Checks**

- `apps/portal`: 162 of 162 test files, 1935 tests. `astro check`: 0 errors. `pnpm pre-pr`: 60 checks passed, 0 failed, 0 skipped.
- Looked at in Chromium at 360 and 1280 px with made-up answers: paging, failure and "Try again" on every list, Back, keyboard, link to a device.
- No API change, no migration, no new setting.

## Round 2

| Point | Result | In short |
|---|---|---|
| 1 pages of 50 | **fixed** | `PAGE_SIZE = 100`, in the tests and in the texts here as well. 60 requests with one open say "1 open request"; 60 invoices show "Total outstanding" and the month chart, with no pager. |
| 2 a computer's link in the plan | **fixed** | `data-astro-reload` on the link in `LifecyclePlanTable.tsx`, the attribute is tested. Clicked in Chromium: the tab changes and the row is marked. |
| 3 the search for a device | **fixed** | "Looking for this device…" in a place that screen readers follow. The pager stays usable, and Next or Previous ends the search and its words at once. Not found: "We couldn't find this device in your list. Your IT team can help.", and the device leaves the address, so a reload does not look again. |
| 4 `history.state` in `NetworkAssetTable.tsx` | **fixed** | The state stays when the hash is written. |
| Texts | **done** | Title, release note, `pnpm pre-pr`. |

**Beyond the four points**

- `DevicesPage.tsx` had the fault of point 4 too: after a tab click, Back from another page changed the address and left the other page on screen. The link of point 2 would have added a second such entry. Both entries now keep the state. Seen broken and then right in Chromium.
- If a page cannot be read during the search, the page does not say "not found" but "We couldn't look for this device just now. Reload the page to try again.", and the device stays in the address.
- Changed in an existing test: the one that records the tab in history in `DevicesPage.test.tsx` now starts from a defined history state. What it expects is unchanged.

**Seen red**

- 3 files, 35 failed and 69 passed, before the change: the page size (the numbers in the older tests went with it), no words during the search, the missing attribute, the lost state.
- `DevicesPage`: 1 failed, 11 passed, before its change.
- "Next ends the search" was red once more on my first version: the words stayed until the abandoned request answered.

**Checks**

| Check | Result |
|---|---|
| Tests of `apps/portal` | 162 of 162 files, 1935 of 1935 tests passed |
| `npx astro check` | 0 errors, 0 warnings, 32 hints |
| `pnpm pre-pr` | 60 checks passed, 0 failed, 0 skipped |
| Browser (Chromium, 360 and 1280 px, made-up answers) | the walk of round 1 again with pages of 100, and the points above; the network page (point 4) only by its unit test |

No other branch was merged in, and no pull request is open.
