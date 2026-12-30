# Preparation of #15651 for `main`

| Side branch | Head |
|---|---|
| `prep/15651` | `08aaccf587ec74ede22488510bbb16f937ca48d1` |

One merge commit on top of the head of the pull request branch (`8a010e1c6b3f0ae1d1d78e6153ecf65083996b66`), with `origin/main` at `8d72212356183f99a3610667eb61316ce1c7e0d4` as second parent. `fix/alert-record-and-monitor-devices` can be moved forward to it. Nothing was pushed to that branch, and no pull request was opened.

## Conflicts

| File | Solved |
|---|---|
| `alerts/AlertDetailPage.tsx`, imports and record type | The record type has the stale fields of `main`. The imports for the old header are gone. |
| `alerts/AlertDetailPage.tsx`, header | The header stays in `alertRecordHeader.tsx`. `AlertStaleNote` (with its explanation) now stands there, right after `AlertSuppressedUntil`, which was there already. |
| `alerts/AlertsPage.tsx`, list parameters | `stale` of `main` is sent, also by "Select all matching". |
| `alerts/AlertsPage.tsx`, bulk action | Both kept: the read of the chosen alerts, the selection beyond the page, and `onlyIfStale`. |
| `alerts/AlertsPage.tsx`, message | Both numbers: alerts changed by someone else, and alerts left open because the device is back. |
| `alerts/BulkActionDialog.tsx` | Both properties: `onPage` and `onlyIfStale`. |

## Without a conflict mark

- **The two sides contradicted each other, and `main` wins.** The pull request reads the chosen alerts again just before a bulk action, with the filter of the list. With the filter on stale alerts, an alert whose device came back would have been left out as "changed by someone else", and `main`'s check at the write would never have seen it. That read now leaves out `stale`, so the alert is sent and the server leaves it open and says why. A new test failed before this change.
- `AlertDetailPage.stale.test.tsx` of `main`: its mock of `stores/auth` lacked what the shared record header reads. The mock now keeps the real exports; no assertion changed.
- `AlertsPage.stale.test.tsx`: two tests added, the one above and "Select all matching" with the filter on stale alerts.
- Locale keys of `alerts.json` and `monitoring.json` are the same in all 8 languages. The baseline files merged as `main` has them.
- `pageFilterFieldLabels.test.tsx` and `monitors.mdx` merged on their own; the lines of both sides are there.

## Checks, on the merge commit

| Check | Result |
|---|---|
| `alerts`, `monitoring`, `src/lib/__tests__` (guard tests), `src/lib/i18n`, `src/locales`, `pageFilterFieldLabels`, `refreshKeepsRows` | 252 files, 3944 passed, 1 todo |
| `components/shared`, `devices/list`, `DeviceMonitoringTab`, `DeviceAlertHistory`, `AlertsFeed` | 143 files, 2455 passed |
| Type check of `apps/web` | clean |
| `pnpm pre-pr`, with the web lint and `astro check` | 61 passed, 0 failed |

## Not checked

- Nothing was opened in a browser. Worth a look: the header of a stale alert at 390 px, since the note takes a line of its own among the facts.
- The Playwright specs, the whole web and API unit suites and the integration suites were not run.
- `apps/api` was not touched beyond what `main` brings.
- `main` can move again before the pull request is moved forward.
