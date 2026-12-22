# Handoff: dashboard, analytics, posture, reports list, audit and logs

## Pull requests

The change passed 1,800 changed lines without locales (2,044 added, 500 removed in parts 1 to 4), so parts 5 and 6 are in a second pull request. Both target `main`; neither is merged.

| Parts | PR | Branch | Last commit |
|---|---|---|---|
| 1 to 4: analytics, same word same number (with home), posture, reports list | #15005, https://github.com/LanternOps/breeze/pull/15005 | `fix/dashboard-true-numbers` | `d97299af03` |
| 5 and 6: audit, logs | #15020, https://github.com/LanternOps/breeze/pull/15020 | `fix/audit-logs-true-numbers` | `490cc8c600` |

They merge with each other without a conflict (checked with `git merge-tree`).

## Answers the brief asks for

**Readers changed so that one word means one number (part 2):** the dashboard KPI tiles, the alert card and its header, the fleet card, the analytics Critical and Offline tiles, the analytics alert card, the posture summary counts.

- Critical, High and Medium each count open alerts (active and acknowledged) of that one severity.
- Offline is device status `offline` only.

**Readers not changed:** the mobile app, `FleetOrchestrationPage` and the page context the dashboard gives to the assistant still read counts of active alerts only.

**API changes**

- `GET /metrics/trends` answers `null` where it answered 0 for a day without data. This one is not additive.
- Additive: `byStatus` in `GET /metrics` and `GET /analytics/executive-summary`; `scheduleTimezone` in `GET /reports`; `result` in `GET /audit-logs`; `matched` and `truncated` in the JSON of `POST /audit-logs/export`; `filters.lastHours` and an optional end in `POST /logs/queries`; `timeRange` in the answer of a saved `POST /logs/search`.
- A cut audit CSV has one more line at its end.
- No migration.

## Review summary

Review run: in-session reviewer subagent, one reviewer, both diffs. A review comment is on each pull request.

- #15005: no high, 2 medium, 4 low; all fixed.
- #15020: no high or medium, 6 low; all fixed. `lastHours` is described in the release note but not in the API reference.
- Seen, older than this work, not changed: `fetchAnalyticsData` has no guard against an older answer that arrives last.

## Seen red

| Part | On the old code |
|---|---|
| Home and analytics | 39 failed, 14 passed |
| Posture | web 14 failed, 18 passed; API 1 failed, 10 passed |
| Reports list | 13 failed, 7 passed |
| Audit | web 16 failed, 64 passed; API 5 failed, 1 passed (one of the five first read a wrong key of the answer; that test was corrected) |
| Logs | web 10 failed; API 8 failed |
| Review findings, #15005 | web 7 failed, 63 passed; API 1 failed, 91 passed |
| Review findings, #15020 | web 2 failed, 22 passed; API 2 failed, 34 passed; integration 1 failed, 3 passed |

## Checks

| Check | #15005 | #15020 |
|---|---|---|
| Web suites of the pages | 1,684 passed (102 files), after the last merge of main; includes device lists and `src/lib/i18n` | 348 passed (28 files); includes the organization record |
| API suites of the routes and services | 1,203 passed (50 files), after the last merge of main | 142 passed |
| Web guards, `src/lib/__tests__` | 1,799 passed, 1 todo (100 files), run together with `src/lib/i18n`, the locale and the posture suites | 1,390 passed, 1 todo (73 files), run together with the locale suites |
| Locale guards, `src/lib/i18n` | in the runs above | 373 passed |
| Contract tests | 9,464 passed, 3 skipped (284 files) | 9,464 passed, 3 skipped (284 files) |
| Integration | 31 passed (5 files) | 36 passed (5 files) |
| `pnpm pre-pr` | 59 passed, 1 failed | 60 passed, 1 failed |
| ESLint | `apps/web` clean | the changed web folders and API routes clean |

- **`pnpm pre-pr`:** the one failure on both is the typecheck of `@breeze/api`. It ran out of memory, so it did not pass here. In its place `tsconfig.src.json` and the changed API test files were typechecked, with no error.
- **CI on #15005, commit `56ce6a1d25`:** Type Check passed, 101 checks passed in all, 1 failed: `Test Web (shard 1/4)`, where a Turkish sentence named RMM three times instead of two. That guard is in `src/lib/i18n`, which had not been run here. The sentence is corrected and the guard passes.
- **CI on the last commits of both:** had only just started when this was written.

## Refused calls and surprises

- No write was refused.
- The `@strix-security review` comments: GitHub received a footer after the phrase, added on the way and not by the request, so the body is not only that phrase. If the review did not start, post it again by hand on both pull requests.

## Not verified

- No page was opened in a browser and no Playwright test was run. E2E files were changed in #15005.
- The full API unit suite, the full web suite and the other integration shards: left to CI.
- The contract and integration runs, and the `pre-pr` run of #15005, were made before the review findings were fixed and before the last merge of main. For #15020 the contract run was before the review fixes; integration and `pre-pr` were after them. No #15020 suite was repeated after its last merge of main, which changed no audit or logs file.
- The translations were written here and not read by native speakers.
- The "Fixed" marks in `docs/testing/ui-coherence/` were not updated.

## Decisions for the owner

Numbers and words

1. Alert tiles count active and acknowledged alerts, to match the rows and the Alerts page. The tile "Warnings" became "High" and "Medium", so there are 7 tiles.
2. The compliance gauge turns green at 90 and amber at 70, as the patch tile does.
3. The `offline` field of the API still includes maintenance; the pages use `byStatus`.
4. The analytics alert card does not list info alerts.
5. Posture leaves parked devices out, as the device list does, so its totals can be lower than before. A scan without a valid time counts as never scanned.
6. Posture speaks of competing tools only for RMM, remote access and patch management, and of a risk only for endpoint security and backup. Nothing checks whether a parent tool is gone, so nothing is called orphaned.

Pages

7. The SLA tab only chooses an agreement; it does not add, edit or delete.
8. Recent Runs still covers every organization and says so.
9. Deleting a report still asks in a browser window.
10. A person who cannot read the setting that decides the zone of a report sees no "Next" time.
11. Sorting by column is removed from the audit trail; sorting on the server would be new work.
12. The audit export limit stays at 10,000. The note is the last line of the CSV, in English.
13. Logs offer the last hour, 24 hours, 7 days and 30 days. An end that was not set means now.
14. The logs export still writes only the lines on the page, and says how many.
15. Searches saved earlier keep their fixed dates and their exact count.

Not in the brief and left: other findings of the evidence files, such as the logs search that runs on each letter and the browser prompt for the name of a saved search.

There is no private note for the orchestrator.
