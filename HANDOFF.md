# Handoff: webhooks and PSA pages

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | webhooks | F1, the help promises a payload for the selected event | was fixed already | #15328; help text `testEventHelp`, `WebhooksPage.outcomes.test.tsx` |
| 2 | webhooks | F2, raw organization ID in the history | was fixed already | #15328; `DeliveryOrganization`, `WebhookDeliveryHistory.test.tsx` |
| 3 | webhooks | F3, "No delivery attempts yet" after old ones are deleted | was fixed already | #15328; `emptyAfterRetention`, `WebhooksPage.outcomes.test.tsx` |
| 4 | webhooks | F4, only the first 50 webhooks | fixed | all pages are read; count, search and filters cover all |
| 5 | webhooks | F5, only the newest 50 deliveries | fixed | numbered pages and the total |
| 6 | webhooks | F6, waiting delivery is plain "Pending" | was fixed already | #15328; "Waiting to try again", tries and next try, `WebhookDeliveryHistory.test.tsx` |
| 7 | webhooks | F7, Test and Retry on a disabled webhook | was fixed already | #15328; `WebhooksPage.outcomes.test.tsx` |
| 8 | webhooks | F8, a refused Retry replaces the history | was fixed already | #15328; `WebhooksPage.outcomes.test.tsx` |
| 9 | webhooks | F9, a test clears the search and the filter | was fixed already | #15328; quiet read, `WebhooksPage.outcomes.test.tsx` |
| 10 | webhooks | F10, event names differ | fixed | same words everywhere, API name in the tooltip |
| 11 | PSA | F1, "Default project or queue" is not used | fixed | the text beside the field and the docs say so |
| 12 | PSA | F6, "Test connection" in the Add window | was fixed already | #15328; `psa-test-after-save`, `PsaConnectionsPage.dialogs.test.tsx` |
| 13 | PSA | F7, a provider change is dropped | was fixed already | #15328; read-only field, `PsaConnectionsPage.dialogs.test.tsx` |
| 14 | PSA | F8, clearing a field does not clear it | fixed | a cleared stored value is sent as `null`; an empty secret keeps the stored one |
| 15 | PSA | F9, only the newest 25 tickets | fixed | numbered pages, total, status filter by the server; the search says "this page" |
| 16 | PSA | F10, a ticket never created has a made-up number | was fixed already | #15328; `missingTicketKey`, `PsaTicketList.test.tsx` |
| 17 | PSA | F11, activity counts states it does not list | was fixed already | #15328; `LISTED_STATES` |
| 18 | PSA | F12, no message when an action works | was fixed already | #15328; `PsaConnectionsPage.dialogs.test.tsx` |
| 19 | PSA | F13, a test closes the edit window | was fixed already | #15328; `PsaConnectionsPage.dialogs.test.tsx` |

Totals: 6 fixed, 13 were fixed already, 0 left, 0 need the API.

## Pull request

#15633, https://github.com/LanternOps/breeze/pull/15633, branch `fix/webhook-and-psa-pages-say-more`, tip `64a4f59f55`. Not merged. CI results were not read.

## Round 2

Test files: "paging" is `WebhooksPage.paging.test.tsx`, "tickets" is `PsaConnectionsPage.tickets.test.tsx`, "dialogs" is `PsaConnectionsPage.dialogs.test.tsx`.

| Point | Result | Where and which test |
|---|---|---|
| 1. Retry on page 2 hides its result and can send twice | fixed: goes to page 1; Retry is off until a new answer is there | `WebhooksPage.tsx` (`retryLocks`, `handleRetryDelivery`); paging: "shows the delivery that a retry on an older page made", "sends a retry of delivery … once". The former test that kept the page is replaced |
| 2. False empty text past the last page | fixed: loading until the earlier page is there, also when the total still counts the missing rows | `WebhooksPage.tsx` (`deliveriesGone`), `PsaTickets.tsx` (`gone`); paging: "never calls the history empty …", tickets: "never says that nothing matches …". Both watch every state drawn in between |
| 3. Docs on credentials | fixed, also in two other places of the same page | `psa-integrations.mdx`: note under "Credentials You May Need", the first note, "Editing a connection wiped my credentials". Checked against the PATCH route; no test |
| 4. Shared pager too wide on a phone | fixed: at 390 px the buttons end at 320 px, before at 462 px; the same at 1024 and 1280 px | `ListPager.tsx`; `ListPager.test.tsx`: "lets its buttons wrap …", and measured in Chromium |
| 5. A finished save closes the next form | fixed, also for a deletion, and for both on the webhooks page, which had the same fault | `PsaConnectionsPage.tsx`, `WebhooksPage.tsx` (`openSeq`); dialogs: "form opened while the former action still runs", paging: "form opened while the former one is still saved" |
| 6. Old delivery rows not marked | fixed: `aria-busy` and dimmed, Retry off | `WebhookDeliveryHistory.tsx`; paging: "marks the former rows while another page is read" |
| Missing test: list that fails on page 2 | added, behaviour was right | paging: "WebhooksPage list that fails after its first page" (2 tests) |
| Missing test: clearing the ConnectWise client ID | added, behaviour was right | dialogs: "tells the server to delete the ConnectWise client ID, and nothing else" |

`routes/psa.ts` and `routes/webhooks.ts` are unchanged.

**Review of round 2:** Review run: in-session reviewer subagent. Five findings, all fixed: a form opened again during its save started from the former values; Retry was released on one webhook by a retry on another; a form showed the failure of the one before it; a docs line contradicted the new text; tests for deletions were missing.

**Seen red in round 2:** 12 tests for the six points and 5 for the review findings, before the fix. The 5 tests of behaviour that was already right (list on page 2, client ID, deletions) were seen red with the code they cover changed.

## Needs the API

None.

## Pages to look at in a browser

Look at each at 390, 1024 and 1280 px.

| Page | State | What to see |
|---|---|---|
| `/integrations/webhooks` | more than 50 webhooks | the count is the real one; the search finds one beyond the first 50 |
| `/integrations/webhooks` | a webhook with more than 50 deliveries | pager and total; Test and Retry go to page 1 and show their delivery; former rows are dimmed while a page loads; the table scrolls inside its box |
| `/integrations/webhooks` | a webhook with several events | "Device online" in the list and the history, API name in the tooltip |
| `/integrations/psa` | more than 25 alert tickets | pager and total; status filter over all pages; "Search this page" |
| `/integrations/psa` | edit a connection, clear the user name, save, open again | the field is empty and the stored secret is kept |
| `/integrations/psa` | Add or Edit window | the text under "Default project or queue" |
| any list with a pager, at 390 px | page 5 of 20 or more | the buttons wrap |
| both pages | save, Escape while it runs, Edit another row | the second form stays open |
| `/integrations/psa` | page 2 of the tickets, then pause a connection | the ticket page and the filter stay |

## Review of round 1

Review run: in-session reviewer subagent. Six findings:

1. The pager vanished over a shrunken list: fixed, with tests.
2. Unchanged PSA values were sent again and could clear a stored secret: fixed, with tests and docs.
3. Test on an older history page did not show the new attempt: fixed, with a test. Retry kept its page then; round 2 changed that.
4. The server accepts an empty ConnectWise Client ID: not changed, docs reworded, see the decisions.
5. Old rows under a new status filter had no sign of loading: fixed, with a test.
6. An action reset the ticket page and read twice: fixed, with a test.

## Checks

On the final commit:

| Check | Result |
|---|---|
| vitest `src/components/webhooks src/components/psa src/components/shared src/lib/__tests__ src/lib/i18n src/locales src/components/devices/pageFilterFieldLabels.test.tsx` | 236 files passed; 3820 tests passed, 1 todo |
| `pnpm pre-pr` | 61 passed, 0 failed, 0 skipped |
| ESLint on the changed web files, `astro check` for web and docs | passed, as part of `pre-pr` |
| Chromium, both pages with mocked answers, at 390, 1024 and 1280 px | no sideways scroll; one request for a double click on Retry; run before the last commit, which changes no layout |

**Seen red in round 1:** 7 of 8 new webhook tests; 9 PSA tests; 10 tests for the review fixes.

## Refused calls

None.

## Not verified

- The browser check used mocked answers, not a running stack. The other lists that use `ListPager` were not opened.
- Playwright was not run. No spec uses a control that changed, so none was adapted.
- The whole web and API suites are left to CI. API contract and integration suites were not run; nothing in `apps/api` or `packages/` changed.
- No real webhook receiver or PSA was used.
- The translations were not read by native speakers.

## Decisions for the owner

- **Default project or queue:** the field stays, with a true text. Remove it, or have ticket creation use it?
- **ConnectWise Client ID:** it can now be cleared, and the server accepts that. Should the server require it?
- **Retried deliveries:** the old row stays "Failed" after a retry, so it can be retried again later. Should it say that it was retried? That needs an answer from the API.
- **Address:** the page and the status filter of deliveries and tickets are not kept in the address, so a reload starts at page 1.

## Release note

Webhooks and PSA: the webhook list, delivery history and PSA alert tickets now reach every row, clearing a PSA connection field really clears it, webhook events read the same everywhere, and a retried delivery is shown at once.
