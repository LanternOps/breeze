# Handoff: Pax8 can be disconnected on its page

**A file that was not mine had to change:** `apps/api/src/jobs/pax8SyncWorker.ts`, 22 lines. `processPax8SyncIntegration` (line 72) catches a failed sync and, when the connection is inactive by then, ends the job as `{ skipped: 'not_connected' }`. Without it a job that was queued or running at the disconnect throws, is tried three times and is reported. The three other files named as not mine are unchanged.

Pull request: none, as asked. Branch: `fix/pax8-disconnect` (pushed, `origin/main` merged in).

| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | `/integrations#pax8` | F22: no way to disconnect Pax8 or switch it off | fixed | New route `POST /pax8/integration/disconnect`, a button with a question, and a notice above the form to connect |

## What was asked for, and where it stands

- Follow how the others disconnect: done. Read `routes/unifi/index.ts` and `services/securityIntegrationDisconnect.ts` (Huntress, SentinelOne). UniFi deletes its row; the other two keep the row, erase the credentials and keep the mapping. Pax8 follows the second pattern.
- Credentials erased, connection inactive, mapping, links and orders kept, no row deleted: done.
- Nothing keeps running: done, see the next section.
- Refused while the answer to a sent order is open: done (409, code `PAX8_ORDER_OPEN`, names the organization, links to the order).
- Same gates as the route that stores the connection: done, by using the same middleware constants and the same router-level check.
- One audit entry, `pax8.integration.disconnect`, without credentials: done. A second disconnect changes nothing and writes none.
- The page, the button only with `billing:manage`, 8 locales: done.
- Docs: `features/distributor-integrations.mdx`, `reference/api.mdx`, the entries of these two pages in `docsIndex.json`, and `scripts/docs-review/mapping.json`. `features/integrations.mdx` needed no change.

## Readers of the connection after a disconnect

| reader | what it does now |
|---|---|
| Scheduled sync | Selects active connections only |
| Sync job already queued or running | Ends as skipped; not tried again, no alert |
| Sync by hand, test, map, link, product reads, drift | 404 "Pax8 is not connected. Connect it under Integrations first." (`PAX8_NOT_CONNECTED`) |
| Orders: create, add a line, preflight, submit, reconcile | 409 with the same sentence, before anything else is checked; no report to Sentry. Reading orders and their history still works |
| Quote to order | Joins active connections only: the quote is accepted and no Pax8 order is staged |
| Assistant tools | Say that Pax8 is not connected; staged orders can still be read, changed and removed |
| Catalog import | Already said "Pax8 is not connected" |
| Connection health | Counts an inactive row as retired, so no alert |
| Readiness of an organization | Shows the connector as disabled |

## What happens to something that runs at that moment

- **A sync:** it finishes its reads from Pax8 with the credentials it holds in memory, then `services/pax8SyncService.ts` (`Pax8IntegrationGenerationChangedError`, lines 144, 369, 406) refuses every write because the connection changed. Nothing is stored, and the worker ends the job as skipped.
- **An order:** the claim (`submitting`) is stored before the client is made (`services/pax8OrderSubmit.ts`, around lines 373 to 390). If the disconnect sees the claim, it refuses. If it looked just before, `createClient` finds the connection changed, `reopenUnsentOrder` opens the order again, and nothing is sent. The real-database test covers the second case.

## Connecting again

- The same row is switched on again, so mapping, links and orders go on. Both credentials are required. The webhook secret is not brought back.
- **With another Pax8 account:** a mapped company that does not exist there keeps its customer and gets no new data; an order for it is refused by Pax8. If the customer is also mapped to a company of the new account, orders are refused because of two mappings until the old one is unmapped. The notice on the page and the docs say that the old one can be unmapped in the list.

## Deviations

- `routes/pax8Orders.ts`, `services/aiToolsPax8.ts`, `services/aiToolsPax8Orders.ts` and `middleware/selfManagedDbContextRoutes.ts` were in neither list. The first three needed the "not connected" sentence. The last one got one line: saving the connection now commits before it queues the sync; otherwise the worker could find the connection still inactive and skip its first sync.
- `POST /pax8/integration` with `isActive: false` now answers 400 and names the disconnect route, so that there is one way to switch off.

## Review

Review run: in-session reviewer subagent. No credential leak or lock problem found. Result of its findings:

- Fixed: the first sync after connecting again could be lost (see Deviations).
- Fixed: submitting a draft while disconnected named the product, not the connection.
- Fixed: a late answer from before could hide a new connection on the page.
- Fixed: one real-database assertion passed for the wrong reason; the "same moment" test now forces both requests to wait; a test for the order that loses to a disconnect was added.
- Left, for the owner: an order that Reconcile cannot settle blocks the disconnect (see Decisions).
- Left, small: an edit that loses to a disconnect answers that both credentials are required. The product list of the catalog is cached for 10 minutes, so after connecting another account the old products can still show for that long. After more than a few days disconnected, the hourly connection check can call the sync stale until the first sync has finished.

## Checks

| check | result |
|---|---|
| API tests beside the changed files and the docs index (`routes/pax8*`, `jobs/pax8*`, `services/pax8*`, `services/aiToolsPax8*`, `selfManagedDbContextRoutes`, `aiToolsDocs`) | 23 files, 1187 tests passed |
| All API contract tests (`npx vitest run contract`) | 295 files, 9700 passed, 3 skipped; run before the last merge of `main` |
| Real database: the new `pax8Disconnect.integration.test.ts` and the existing Pax8, quote, health and readiness suites | 13 files, 112 tests passed; run before the last merge of `main` |
| API typecheck in two halves | both clean |
| Web: `components/integrations`, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales`, and all 198 test files that read the source from disk | 394 of 394 files, 7388 tests passed, 1 todo |
| `pnpm pre-pr`, after the last change and merge (contracts, lint, `astro check` for web and docs, API typecheck) | 64 passed, 0 failed, 0 skipped |

## Seen red first

- `pax8Disconnect.test.ts` and `pax8SyncWorker.test.ts`: 22 of 30 failed before the code; `pax8Orders.test.ts` 8 of 64; assistant tool tests 12 of 127; page tests 11 of 13.
- Fixes after the review: 10 API tests and 1 page test failed first.
- The real-database test was written after the code. With the open-order check and the erasing of the secret switched off, 5 of 8 failed. The ninth test, added after the review, was not seen red.
- The page test for a late answer passed without its guard at first; it was repaired and then failed without the guard.

## Look at this in a browser

`/integrations#pax8`, as a person with `billing:manage` and MFA:

1. Connected: a red **Disconnect** button at the end of the button row. Click it: the question says what stops, what stays, and the number of mapped customers. Cancel sends nothing.
2. With an order in the state submitting, or a line that needs reconciling: confirm. A yellow box names the organization, and its link opens that order in the organization's Pax8 tab.
3. Without an open order: confirm. The status is Inactive, and the notice above the form lists what was kept.
4. Enter credentials again: the company list is back with the same mapping.
5. Without `billing:manage`: no Disconnect button.
6. An organization's Pax8 tab while disconnected: orders are readable, and a submit says that Pax8 is not connected.

## Not verified

- No run against a real Pax8 account, and no full stack. The page was looked at in a browser with made-up answers at 390, 1024 and 1280 px in English only: nothing goes sideways. Longer languages were not looked at.
- The translations were not read by native speakers.
- Playwright: no spec uses a control of this page; none were run.
- The whole API unit suite and the whole web suite are left to CI.
- Key rotation over a row with erased credentials: read in the code only (an empty value counts as no secret).

## For the next waves

- `PAX8_NOT_CONNECTED` is the code for every "not connected" answer of the Pax8 routes, and `errors.json` translates it.
- `requireConnectedPax8` in `routes/pax8Orders.ts` belongs in front of every new order action that stages or asks something.
- A new reader of `pax8Integrations` must filter on `isActive`.

## Release note

Pax8 can now be disconnected on its integration page. The stored credentials are deleted, while the customer mapping, linked subscriptions and orders stay, so connecting again continues where you left off.

## Decisions for the owner

1. **An order that Reconcile can never settle blocks the disconnect for good.** I kept the refusal, as the brief asks. Choose: leave it, or add a way to close such an order by hand or to disconnect anyway.
2. Quotes accepted while Pax8 is disconnected create no Pax8 order, also not later. The question and the docs say so; the quote itself shows no hint. Is one wanted?
3. Credentials typed into the form but not saved stay there after a disconnect, because typed text must not be lost. Should they be cleared?
4. A connection that was stored as inactive through the API before this change can still hold its credentials until it is connected again. Nothing reads them. Should they be erased once? That needs a migration.

## Pull request text

feat(integrations): disconnect Pax8 on its page

```
## Summary

Pax8 can now be disconnected on its page under Integrations.

**What it does**

- New route `POST /pax8/integration/disconnect`, with the same gates as the route that stores the connection. It erases the client ID, the client secret, the webhook secret and the cached token, and makes the connection inactive. No row is deleted: company mapping, linked subscriptions, orders and their history stay. One audit entry; a second disconnect changes nothing.
- It is refused with `409 PAX8_ORDER_OPEN` while an order that was sent to Pax8 has no answer. The page names the organization and links to the order.
- Connecting again switches the same row on again, so the mapping goes on. Both credentials are required. The save commits before it queues the first sync.
- While Pax8 is disconnected, routes that need it answer `PAX8_NOT_CONNECTED` with one sentence. A sync job that is queued or running ends as skipped: no retry, no alert. The assistant tools say the same.
- `POST /pax8/integration` with `isActive: false` answers 400 and names the disconnect route.
- The page asks first: what stops, what stays, how many customers are mapped. Afterwards it shows the form with a notice of what was kept and what happens with another Pax8 account. The button is shown only with `billing:manage`. Texts in all 8 locales; docs updated.

## Linked Issues

Refs #15009, #14905

## Merge Danger

**Door:** two-way for the code. A disconnect itself erases credentials; they have to be entered again.

**Blast radius:** the Pax8 connection of a partner

## Type of Change

- [ ] Bug fix
- [x] New feature

## Testing

- [x] Added new tests
- [x] Manual testing (the page with made-up answers, see below)

| check | result |
|---|---|
| API tests beside the changed files and the docs index (`routes/pax8*`, `jobs/pax8*`, `services/pax8*`, `services/aiToolsPax8*`, `selfManagedDbContextRoutes`, `aiToolsDocs`) | 23 files, 1187 tests passed |
| All API contract tests (`npx vitest run contract`) | 295 files, 9700 passed, 3 skipped; run before the last merge of `main` |
| Real database: the new `pax8Disconnect.integration.test.ts` and the existing Pax8, quote, health and readiness suites | 13 files, 112 tests passed; run before the last merge of `main` |
| API typecheck in two halves | both clean |
| Web: `components/integrations`, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales`, and all 198 test files that read the source from disk | 394 of 394 files, 7388 tests passed, 1 todo |
| `pnpm pre-pr`, after the last change and merge (contracts, lint, `astro check` for web and docs, API typecheck) | 64 passed, 0 failed, 0 skipped |

## Checklist

- [x] I have reviewed my own changes (Review run: in-session reviewer subagent)
- [x] No secrets, credentials, or personal data included
- [x] Settings rule 9: no new setting. The connection keeps its one home (Integrations, partner level), one place before and after.
- [x] UI coherence: page type and layout of the page are unchanged. Shared parts used: `ConfirmDialog`, `runAction`, `usePermissions`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0.

**Not verified**

- No run against a real Pax8 account.
- The page was looked at in a browser with made-up answers at 390, 1024 and 1280 px, in English only.
- No Playwright spec uses a control of this page; none were run.
- The whole API unit suite and the whole web suite are left to CI.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXF7yQmtShtpuX6otLm
```
