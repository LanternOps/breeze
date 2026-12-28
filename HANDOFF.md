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

#15633, https://github.com/LanternOps/breeze/pull/15633, branch `fix/webhook-and-psa-pages-say-more`, tip `c05403b01d`. Not merged. CI results were not read.

## Needs the API

None.

## Pages to look at in a browser

Look at each at 390, 1024 and 1280 px.

| Page | State | What to see |
|---|---|---|
| `/integrations/webhooks` | more than 50 webhooks | the count is the real one; the search finds one beyond the first 50 |
| `/integrations/webhooks` | a webhook with more than 50 deliveries | pager and total; Test goes to page 1; Retry on page 2 stays there; the table scrolls inside its box |
| `/integrations/webhooks` | a webhook with several events | "Device online" in the list and the history, API name in the tooltip |
| `/integrations/psa` | more than 25 alert tickets | pager and total; status filter over all pages; "Search this page" |
| `/integrations/psa` | edit a connection, clear the user name, save, open again | the field is empty and the stored secret is kept |
| `/integrations/psa` | Add or Edit window | the text under "Default project or queue" |
| `/integrations/psa` | page 2 of the tickets, then pause a connection | the ticket page and the filter stay |

## Review

Review run: in-session reviewer subagent. Six findings:

1. The pager vanished over a shrunken list: fixed, with tests.
2. Unchanged PSA values were sent again and could clear a stored secret: fixed, with tests and docs.
3. Test on an older history page did not show the new attempt: fixed, with a test. Retry keeps its page on purpose.
4. The server accepts an empty ConnectWise Client ID: not changed, docs reworded, see the decisions.
5. Old rows under a new status filter had no sign of loading: fixed, with a test.
6. An action reset the ticket page and read twice: fixed, with a test.

## Checks

| Check | Result |
|---|---|
| vitest `src/components/webhooks src/components/psa`, after the review fixes | 25 files, 270 tests passed |
| vitest `src/lib/__tests__ src/lib/i18n src/locales src/components/devices/pageFilterFieldLabels.test.tsx src/components/shared src/components/psa src/components/webhooks`, after merging `main` | 235 files passed, 1 failed (3795 tests passed, 2 failed, 1 todo): Spanish and French strings identical to English |
| vitest `src/lib/i18n`, after rewording them | 38 files, 774 tests passed |
| vitest `src/locales src/components/psa`, after rewording them | 24 files, 374 tests passed |
| `pnpm pre-pr`, after the last code change | 61 passed, 0 failed, 0 skipped |
| ESLint on the changed web files and `astro check` for web and docs | passed, as part of `pre-pr` |
| Docs search | `features/psa-integrations.mdx` and `features/webhooks.mdx` changed |

After the rewording, which touched locale files only, the shared, webhooks and `src/lib/__tests__` suites were not run again.

**Seen red first:** 7 of 8 new webhook tests; 9 PSA tests (tickets, clearing a value, queue text); 10 tests for the review fixes.

## Refused calls

None.

## Not verified

- No browser look, at any width.
- Playwright was not run. No spec uses a control that changed, so none was adapted.
- The whole web and API suites are left to CI. API contract and integration suites were not run; nothing in `apps/api` or `packages/` changed.
- No real webhook receiver or PSA was used.
- The translations were not read by native speakers.

## Decisions for the owner

- **Default project or queue:** the field stays, with a true text. Remove it, or have ticket creation use it?
- **ConnectWise Client ID:** it can now be cleared, and the server accepts that. Should the server require it?
- **Retry on an older page** of the history stays on that page; Test goes to the newest one. Taken as the default.
- **Address:** the page and the status filter of deliveries and tickets are not kept in the address, so a reload starts at page 1.

## Release note

Webhooks and PSA: the webhook list, delivery history and PSA alert tickets now reach every row, clearing a PSA connection field really clears it, and webhook events read the same everywhere.
