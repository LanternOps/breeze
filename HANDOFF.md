# Handoff: SLA breach events beyond 100, and what a recovery code was made for

Branch: `fix/backup-sla-events-and-token-target`. **No pull request was opened**, as the brief asks (long CI queue). No comment was posted and no review was requested, for the same reason. The finished text is under "Pull request text".

## What the brief asked for

| Item | State |
|---|---|
| `GET /backup/sla/events`: `limit`, `offset`, total under the same conditions, sites included | Done. The total is in `pagination.total`, as `GET /backup/bmr/tokens` has it. |
| `data` as it was, so an older page still works | Done. Without parameters: the newest 100. |
| Order by time and id | Done, both newest first. |
| Page says "x of y" and loads further pages with the shared control | Done with `ListPager`: "1–25 of 130". Page sizes 25, 50, 100. |
| Page keeps its filters on every read; period and kind go to the server | Nothing to keep: the tab has no filters. See deviation 1. |
| Page says when a further page could not be read | Done. The pager and Retry stay. |
| `GET /backup/bmr/tokens`: small object with named fields | Done: `madeFor`. See "What the page for the codes can show". |
| `RecoveryBootstrapTab.tsx` untouched | Yes. |
| Few lines in `routes/backup/schemas.ts`, together | Two adjacent lines in `slaEventsQuerySchema`. |
| Texts in eight locales | One new text, `sLADashboard.eventsPageFailed`. The rest are the pager's own texts. |
| Migration | None needed. |

## Deviations

1. **No filter for period or kind was added.** The SLA tab has none on `main`. The route already took `eventType`, `from` and `to`; the total now follows them, and that is tested.
2. **The upper bound of `limit` stays 500.** Lists of this area use 100, 200 or 500. A lower bound would refuse callers that are accepted today.
3. **`madeFor` has no name of a target machine.** `targetConfig` of a recovery code has no key for one: the form sends free JSON with `targetPaths` and `notes`, and the server writes only `bareMetalRecoveryId`.
4. **`notes` are not returned.** They are free text, so the server cannot tell whether they hold a secret or a path.
5. **The page number is not in the address.** Reloading the tab starts at page 1.
6. **`apps/docs` was not changed,** because the brief limits the change. See decision 3.

## What the page for the codes can show

Each row of `GET /backup/bmr/tokens` has `madeFor`. Every field can be absent.

| Field | Values | Suggested words |
|---|---|---|
| `restoreKind` | `full`, `selective`, `bare_metal` | "Full restore", "Selected files", "Bare-metal recovery" |
| `mappedPathCount` | a number above 0 | "3 folders or files go to another place" |
| `fromRecovery` | `true` | "Belongs to a bare-metal recovery" |

- The source device is already in the row (`device.displayName`, `device.hostname`).
- An absent `mappedPathCount` does **not** mean "to the original place": an older code can hold a mapping that cannot be read. Say nothing then.
- `fromRecovery` is a label, not a proof: it comes from the stored object, which a person can write.

## Review

Review run: in-session reviewer subagent. Five findings:

| Finding | Result |
|---|---|
| The events part loaded forever when the list became empty while a later page was open | Fixed, test seen red |
| "No breach events recorded." showed for a moment while the pager went back to the only page left | Fixed, test seen red |
| `fromRecovery` could appear on a code of another kind | Now only for `bare_metal`, test seen red; comment corrected |
| A mapping that cannot be read looks like no mapping | Said in the code comment and above |
| The API reference does not name the new fields | Left, see decision 3 |

It found the total, the order, the site condition and the eight translations correct.

## Checks

| Check | Result |
|---|---|
| `src/routes/backup` (API unit) | 48 files, 1,960 passed. Run before the review fixes; `bmr` and `bmrTokenMadeFor` were run again after them: 139 passed |
| Integration, real Postgres: `backupSlaEventPages` (new), `ownOrgReadWithoutOrgsRead`, `resilienceRouteCoverage`, `recoveryCredentialPermissions` | 4 files, 39 passed. Run before the review fixes |
| `SLADashboard.test.tsx` after the review fixes | 38 passed |
| Web: `components/backup`, `locales`, `lib/i18n`, `lib/__tests__` | 166 files, 3,602 passed, 1 todo. Run before the review fixes |
| API contract tests (`npx vitest run contract`) | 292 files, 9,651 passed, 3 skipped |
| `pnpm pre-pr` | 62 passed, 1 failed: the full API typecheck ran out of memory while it checked the test files and is left to CI. ESLint (API, web) and the web typecheck passed |
| API typecheck in parts | `tsc --build tsconfig.src.json` (all API sources): passed. The 4 API test files of this branch on their own: passed. All other API test files: not checked |
| Merge of `origin/main` before the last push | Already up to date |

## Seen red

- API unit: 6 tests of the route (no total, no offset, order without the id, bad `offset` accepted) and 18 of `madeFor` against an empty stub.
- Integration: all 4 tests before the change. With the id taken out of the order, the page-by-page test found 169 different events instead of 200.
- Web: the 6 page tests before the change. The 10 older tests that show an event were red too, because their mock now answers only a request with a page.
- Review fixes: 2 web tests and 1 API test.
- Passed from the start, as guards: the `limit` bounds (500 accepted; 501 and 0 refused) and "Retry does not claim that there are none".

## Not verified

- The typecheck of all API test files together (see above).
- Nothing was looked at in a browser.
- The whole API unit, web and integration suites: left to CI.
- The translations were not read by native speakers.

## Decisions for the owner

1. Should the SLA tab get a filter for the period and the kind? The route is ready for it.
2. Should the notes of a code be shown in the list? They would help most to recognise a code, but can hold anything a person typed.
3. Should `apps/docs/src/content/docs/backup/api-reference.mdx` name `limit`, `offset`, `pagination.total` and `madeFor`? Recommended, as a small follow-up.
4. Should the target machine become a field of its own when a code is made? Only then can the list name it.

One private note for the orchestrator: `apps/api/src/services/recoveryBootstrap.ts`.

## Pull request text

Title: `feat(backup): page through all SLA breach events, and say what a recovery code was made for`

```markdown
Refs #14986, #14917

## What changes

**SLA breach events**
- `GET /backup/sla/events` takes `offset` beside `limit` (1 to 500, 100 without one) and returns `pagination: { limit, offset, count, total }`. The total is counted with the conditions of the page: the filters and the sites of the reader. `data` is as before.
- Events are ordered by time and id, so pages do not repeat a row when many events share one time.
- The SLA tab says "1–25 of 130" and pages with the shared `ListPager`. When a page cannot be read, it says so and keeps the pager and Retry.

**Recovery codes**
- `GET /backup/bmr/tokens` returns `madeFor` with each code: `restoreKind`, `mappedPathCount` and `fromRecovery`. Each field is worked out from a key Breeze knows and is left out otherwise. The stored object, its paths and its notes are not returned.
- No page shows `madeFor` yet.

No migration. No new setting.

## Evidence

- `npx vitest run src/routes/backup`: 48 files, 1,960 passed
- Integration (real Postgres): 4 files, 39 passed. The new `backupSlaEventPages` reads 200 events over two sites page by page.
- `npx vitest run src/components/backup/SLADashboard.test.tsx`: 38 passed
- Web `components/backup`, `locales`, `lib/i18n`, `lib/__tests__`: 166 files, 3,602 passed, 1 todo
- `npx vitest run contract`: 292 files, 9,651 passed, 3 skipped
- `pnpm pre-pr`: 62 passed, 1 failed: the full API typecheck ran out of memory while it checked the test files and is left to CI. ESLint (API, web) and the web typecheck passed. On their own, the API sources and the 4 API test files of this branch pass the typecheck.
- The new tests were seen red first. Without the id in the order, the page-by-page test finds 169 different events instead of 200.

The broad unit, web and integration runs came before the last review fixes; the affected test files were run again after them.

Review run: in-session reviewer subagent

## Not verified

- The typecheck of all API test files together.
- Not looked at in a browser.
- The whole API unit, web and integration suites are left to CI.
- The translations were not read by native speakers.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5Mi2kk3MBTTSnMTSt5H
```

## Release note

Backup: the SLA tab now shows how many breach events there are and lets you page through all of them, not only the newest 100.
