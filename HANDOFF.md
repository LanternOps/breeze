# Backup page: the tab stays, recent jobs and alerts lead on

Branch `fix/backup-page-keeps-the-tab`, on top of `origin/fix/shared-parts-joined-17`. No pull request was opened, as asked.

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | /backup, Verification | S9, tab lost on a change of the organization | fixed | `BackupDashboard.tsx`, the provider in `BackupDashboard()` |
| 2 | /backup, Profiles | S9 | fixed | an open profile is dropped, the tab stays |
| 3 | /backup, Snapshots | S9 | fixed | the id of the snapshot is dropped |
| 4 | /backup, Restore | S9 | fixed | `?snapshot=` and `paths` are dropped |
| 5 | /backup, SQL Server | S9 | fixed | |
| 6 | /backup, Hyper-V | S9 | fixed | |
| 7 | /backup, Vault | S9 | fixed | |
| 8 | /backup, SLA | S9 | fixed | |
| 9 | /backup, Encryption | S9 | fixed | where the tab is not available, the overview opens (`useBackupTab`, was so already) |
| 10 | /backup, Recovery bootstrap | S9 | fixed | |
| 11 | /backup, Overview | S9 | fixed | the plain overview opens; job, search, page and now also the status filter of the job list go |
| 12 | /backup, from "all organizations" | S9 | was fixed already | `cameFromAll` in `BackupDashboard.tsx` keeps the whole address; unchanged |
| 13 | /c2c | S9, the example | was fixed already | `c2cAddress.ts`, `hashAcrossOrgSwitch` |
| 14 | /backup, Overview | K12, recent jobs do not open the job | fixed | `RecentJobLink` in `BackupOverviewContent.tsx` |
| 15 | /backup, Overview | K13, "Showing 20 of N alerts" leads nowhere | fixed as far as the web can; the whole list needs the API | the link opens the backups that are Unsuccessful or Completed with errors |
| 16 | /alerts and every other place of the chip | K15, SaaS alert opens the top of /backup | left | the premise does not hold, see below |

## K15: why nothing was changed

The decision sends the chip to Cloud Backup (`/c2c`). Read in the code of the base:

- The only place that makes an alert of the kind `backup_workload` is `apps/api/src/services/backupProviders/alerts.ts`. Its `ownerRef` is the id of a row in `backup_provider_devices`, a workload that a **third-party backup provider** reported.
- `/c2c` shows Breeze's own cloud-to-cloud backup: connections, configurations, jobs and items from `/c2c/*`. Nothing under `routes/c2c` reads `backup_provider_devices`, so the workload can never be found there.
- `/c2c` is a hidden feature (`FeatureGate feature="c2c_backup" mode="page"`). Without the preview the link would open the not-found panel.
- The workload **is** listed on `/backup`, in the health list (`backupHealthReadModel.ts`, provider rows with the account types `m365` and `gws`).
- `e2e-tests/tests/org-subject-alerts.spec.ts` also names the present link on purpose: "list shows a workload subject linking to backup health".

The brief says not to improvise when a premise does not hold, so the chip, its test and the e2e spec are as they were. The question is under "Decisions for the owner".

## What was done

1. **S9.** Between two organizations only the name of the tab is kept.
2. **K12.** The name of the configuration of a recent job opens that job over the full list, also when the job is not on the first page. A new tab works. Without a configuration name the link says "View details". The health list keeps its filters.
3. **K13.** Beside "Showing 20 of N alerts" stands "See all backups with the status Unsuccessful or Completed with errors". It opens the health list with exactly these statuses, clears a search or another filter there, and brings the list into view.

## Deviations

- **K12, the address.** The brief names `#jobs&job=<id>`. There is no tab `jobs`; the page reads `#overview&job=<id>`, as the SQL Server tab links already do. That form is used.
- **K13, no "See all" with the same words.** "See all" would promise the N entries. They are no rows of the alerts page, and no route gives them beyond 20. They also hold things that are no device: destinations, large backups in parts. The link names what it opens instead.
- **S9, the status filter.** The base kept the status filter of the job list between two organizations. The decision says that filters go, so it goes.
- **`jobListAcrossOrgSwitch`** in `components/backup/backupJobFilter.ts` has no caller any more. The file is not under "Yours", so it is still there. To remove: the function, its helper `namesConfig`, the imports that only they use, and its tests ("what stays when the organization changes") in `backupJobFilter.test.ts`.
- The docs page `backup/monitoring.mdx` got two sentences about the new links.

## Lines for files that are not mine

- `BackupHealthOverview.tsx`: the overview finds the filter row by `data-testid="backup-health-filters"` to scroll to it. A `filtersRef` prop would be cleaner.
- `BackupHealthOverview.tsx`: that filter row takes the focus but has no name for a screen reader (also with the links of the bars). `role="group"` and an `aria-label` would fix it.
- API, for K13: a paged `GET /backup/attention-items?limit=&offset=` with `{ data, pagination: { total } }`, like `/backup/overdue-devices`. A dialog like `OverdueDevicesDialog` could then show all of them.

## Decisions for the owner

1. **Where should the chip of a SaaS backup alert lead (K15)?** Recommendation: the provider rows of the health list. In `AlertSubjectChip.tsx`: `if (alert.ownerKind === 'backup_workload') return '/backup#overview&health.source=provider';`, with the same address in `AlertSubjectChip.test.tsx` and in the two checks of `org-subject-alerts.spec.ts`. To open the one workload, the health list would need a filter by the id of the row (`provider:<ownerRef>`) in the API and the address.
2. **Should the status filter of the job list stay between two organizations after all?** It means the same in both. Recommendation: leave it dropped, as decided. To bring it back, call `jobListAcrossOrgSwitch` for the overview.
3. **Should all alerts of the overview be listed (K13)?** Recommendation: yes, with the route above.

## What to look at in a browser

1. Two organizations. Open `/backup`, tab SLA, and choose the other organization in the header: SLA stays open with the data of the other one. The same with Vault, Snapshots and Profiles (with a profile open: the list shows, no editor).
2. `/backup#restore?snapshot=<id>` in the first organization, then switch: Restore is open, no snapshot is chosen.
3. "All organizations", tab Vault, choose an organization: Vault opens, as before.
4. An organization with more than 25 jobs. Overview, "Recent Jobs": choose the name below the device. The full list opens with that job in the drawer. With Ctrl or Cmd a new tab opens it.
5. An organization with more than 20 entries under "Attention Needed". Choose the link behind "Showing 20 of N alerts": the health list comes into view with the statuses as chips, and no other filter.
6. Steps 4 and 5 at 390, 1024 and 1280 px, with a long configuration name without spaces.

## For the next waves

- The attention entries of the overview are no alert rows. No filter of `/alerts` can list them.
- `/c2c` and the SaaS workloads of third-party providers are two different things.

## Review

Review run: in-session reviewer subagent. Nothing blocking: one medium and five low findings.

- Fixed: the alerts link stopped at the heading above the list; it now goes to the filters right above the rows. Fixed: a long configuration name could push out of its card at 390 px.
- Left, in files that are not mine: the function without a caller and the focus target without a name (both above).
- Left: the chip in the list names the five statuses one by one and not "Unsuccessful". The rows are right.
- Left: against an older API the link shows the error state of the list, which is visible and passes with the update.

## Seen red first

18 tests: ten tabs that were lost, two overview addresses that kept a filter, four about the link of a recent job, two about the link of the alerts. The test "opens the overview for a kept tab that the other organization does not have" was green from the start, as that worked already.

## Checks

- Web tests: 427 files of 427 green, 9078 tests passed, 1 todo. These are all of `components/backup`, `components/shared`, `src/lib/__tests__`, `src/lib/i18n` and `src/locales`, and every web test that reads the source from disk. They ran on the final code.
- An earlier run of the same files showed one red test. It had begun before the fixes of the review and met the new test with the old code.
- `pnpm pre-pr`, complete, after the last code change: 67 passed, 1 failed, 0 skipped. Passed: ESLint, every contract script, and the typechecks of web (`astro check`), docs and shared. Failed: the typecheck of `@breeze/api`. It was killed for lack of memory, so it gave no result and is left to CI. This change touches no file under `apps/api` or `packages/`.
- Docs search for renamed controls: no control was renamed.
- Playwright: no spec uses a control that changed. None was run.
- No API tests, as nothing under `apps/api` or `packages/` changed.
- Refused calls: none.

## Not verified

- Nothing was looked at in a browser; layout at 390, 1024 and 1280 px is from the code only.
- The switch of the organization is tested up to what the page asks to keep. The navigation itself is covered by the existing tests of `lib/orgSwitch.ts`.
- The whole web suite and the API suite are left to CI.

## Release note

Switching to another organization on the Backup page now keeps the open tab. Recent jobs on the overview open with one click, and a cut list of alerts links to the backups that were unsuccessful or completed with errors.

## Pull request text

Title: `fix(web): the backup page keeps its tab across organizations, and recent jobs and alerts lead on`

```
## Summary

On the Backup page a technician goes through SLA or Vault organization by organization. These changes keep the place, and give the overview a way to what it names.

- **Another organization, same tab.** After a change of the organization the open tab stays. Ids, search, filters and the page of the former organization go. A tab that is not available opens the overview. Choosing an organization from "All organizations" keeps the whole address, as before.
- **Recent jobs open.** The name of the configuration is a link to `#overview&job=<id>`. It opens the job over the full list, also when the job is not on the first page, and works in a new browser tab. The filters of the health list stay.
- **A cut list of alerts leads on.** Beside "Showing 20 of N alerts" stands a link to the health list with every backup whose status is Unsuccessful or Completed with errors. The link names these statuses, because no list holds exactly the N alerts.

New strings are in all 8 locales. The docs page on backup monitoring names both links.

## Linked Issues

Refs #14905. The full list of alerts (needs the API) and the link of a SaaS backup alert are not part of this.

## Merge Danger

**Door:** two-way

**Blast radius:** the Backup page

## Type of Change

- [x] Bug fix

## UI coherence
Page type: overview with tabs. Shared parts: `HashLink`, `ENTITY_LINK_CLASS`, `keepHashAcrossOrgSwitch`, the health list and the job list as they are. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0. No setting added or changed.

## Testing
- Web tests of `components/backup`, `components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales` and every web test that reads the source from disk: 427 of 427 files, 9078 tests passed, 1 todo.
- New: `BackupDashboard.links.test.tsx` (7 tests); `BackupDashboard.allOrganizations.test.tsx` covers every tab. 18 tests were seen red first.
- `pnpm pre-pr`, complete, after the last code change: 67 passed, 1 failed, 0 skipped. Passed: ESLint, every contract script, and the typechecks of web (`astro check`), docs and shared. Failed: the typecheck of `@breeze/api`. It was killed for lack of memory, so it gave no result and is left to CI. This change touches no file under `apps/api` or `packages/`.

## Not verified
- Not looked at in a browser, including the layout at 390, 1024 and 1280 px.
- The full web and API suites are left to CI.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
```

## Closed or open

- **S9: closed.**
- **K12: closed.**
- **K13: open.** The alerts beyond the 20 shown cannot be listed themselves until the API gives them page by page; the web part is done.
- **K15: open.** The decided target, Cloud Backup, never holds the workload of such an alert, so the owner has to choose the target again.
