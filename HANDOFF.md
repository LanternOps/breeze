# Round 2: policy and baseline pages

PR: #15473, https://github.com/LanternOps/breeze/pull/15473
Branch: `fix/policy-and-baseline-pages`, commit f1ba6ee065. `origin/main` had not moved.

## Changes

| # | Point | Result |
|---|---|---|
| 1 | Limits of number fields | Compliance interval and both warranty thresholds use the API limits. The comparison found one more: the most restart postponements starts at 0. |
| 2 | A corrected value says so | The field shows what was typed, what it became and the limits, until the next edit. This also covers a decimal that is rounded. |
| 3 | Comment in the policy list | Corrected. A test shows that a refusal shows the server's message and leaves the row as it was. |
| 4 | Baseline settings and the system | Another system asks before typed settings are replaced; "Keep Windows" changes nothing. Afterwards the field holds the settings stored for that system, or is empty for its template. |
| 5 | Late answer of a backup test | Ignored once newer details are saved, also when the test fails. An answer that comes after another destination was chosen no longer shows on that one. |
| 6 | "Stored settings cannot be read" | Removed from time sync, workload inventory and also hardware monitoring, with its text. All three are saved only through the schema the form reads with, in one transaction with their settings row, and the database limits match it. |
| 7 | Small points | Done. The comment now names `evaluateRequiredSoftwareRule`. |

## Limits of the number fields

| Tab | Field | Web | API |
|---|---|---|---|
| Compliance | Check interval (minutes) | 1 to 10080 (was 5 to 1440) | 1 to 10080 |
| Warranty | Warning threshold (days) | 1 to 3650 (was 1 to 365) | 1 to 3650 |
| Warranty | Urgent threshold (days) | 1 to 3650 (was 1 to 365) | 1 to 3650 |
| Patches | Maximum postponements | 0 to 10 (was 1 to 10) | 0 to 10 |
| Patches | Day of month | 1 to 28 | 1 to 28 |
| Patches | Restart delay (minutes) | 1 to 1440 | 1 to 1440 |
| Patches | Postponement length (minutes) | 5 to 1440 | 5 to 1440 |
| Event log | Retention (days) | 7 to 365 | 7 to 365 |
| Event log | Events per cycle | 10 to 500 | 10 to 500 |
| Event log | Collection interval (minutes) | 1 to 60 | 1 to 60 |
| Event log | Rate limit per hour | 100 to 100000 | 100 to 100000 |
| Maintenance | Duration (hours) | 1 to 72 | 1 to 72 |
| Security | Largest file (MB) | 1 to 512 | 1 to 512 (shared constant) |
| Security | Scan time limit (minutes) | 5 to 720 | 5 to 720 (shared constant) |
| Sensitive data | Largest file | 1 to 1024 MB | 1 KB to 1 GB, in bytes |
| Sensitive data | Interval (minutes) | 5 to 10080 | 5 to 10080 |
| Backup | Day of month | 1 to 28 | 1 to 28 |
| Backup | Retention (days) | 1 to 3650 | 1 to 3650 |
| Backup | Versions to keep | 1 to 100 | 1 to 100 |
| Backup | Daily, weekly, monthly, yearly copies | 1 to 365, 260, 120, 25 | the same |
| Backup | Immutable for (days) | 1 to 3650 | 1 to 3650 |

Monitors has a number field for "Override value" too. It sets no limits in the web, and this branch changed only when it is shown.

## Checks

| Check | Result |
|---|---|
| `pnpm pre-pr` | 59 passed, 0 failed, 0 skipped |
| `configurationPolicies/featureTabs` | 64 files, 1227 tests passed |
| rest of `configurationPolicies`, `auditBaselines` | 55 files, 711 tests passed |
| `src/lib/__tests__` (with the mutation guard), `src/lib/i18n`, `src/locales` | 107 files, 1855 tests passed, 1 todo |
| `pnpm test:docs-automation` | 6 passed |
| `eslint` on both component folders | no findings |

## Seen red

12 tests failed on the code before the fixes: 5 for the number fields, 4 for the baseline form, 2 for the late backup answer, 1 for the target choice. The test for a refused status change passed at once: the behaviour was right, only the comment was not. The test for a late answer after choosing another destination does not exist.

## Not verified

- Nothing was looked at in a browser, including the new question in the baseline form and the note under a number field at 390, 1024 and 1280 px.
- Playwright specs and the integration suites were not run.
- `src/components/shared` was not run again; nothing in it changed since round 1.
- No new `@strix-security review` was requested for this push.
