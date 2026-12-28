# Handoff: approved spec and implementation plan for one network asset list (round 3)

**PR:** #15629 (draft, to `main`), https://github.com/LanternOps/breeze/pull/15629
**Files:** `docs/superpowers/specs/2026-12-28-one-network-asset-list-design.md` (391 lines) and
`docs/superpowers/plans/2026-12-28-one-network-asset-list-design.md` (1304 lines). No product code.

## Summary

- Spec: status approved (2026-12-28); the six owner questions are decisions now. No other content changed, and no file it names had moved.
- Plan: 23 waves (numbers 1 to 21, with 6b and 17b), each one pull request of at most about 800 lines. API and web are apart.
- One contract in the plan (types, request, sort keys, filter fields, all new texts) lets web waves start before the API waves are merged.

## Waves

| Wave | Part | Kind | Rigor | Size | Start after | Merge after | Owns |
|---|---|---|---|---|---|---|---|
| **1** Shared contract | 1 | shared | normal | 450 | – | – | `packages/shared/src`: `types/networkAssetList.ts`, `validators/networkAssetList.ts`, `utils/snmpCollection.ts`, their tests, the three `index.ts` |
| **2** Texts and types | 4 | web | normal | 300 | – | – | `locales/*/networkAssets.json`, `lib/i18n/translationCoverage.test.ts`, `components/networkAssets/assetTypes*`, `components/discovery/DiscoveredAssetList.tsx` (exports only), `components/monitoring/printers/printerFilters.ts` (exports only) |
| **3** One rule for scope | 1 | API | **high** | 300 | – | – | `services/networkAssetScope.ts`, `routes/monitoringPrinters.ts` |
| **4** Approve for several customers | 3 | API | **high** | 350 | – | – | `bulk-approve` in `routes/discovery.ts`, `routes/discovery.test.ts`, `networkAssetBulkApprove.integration.test.ts` |
| **5** Six additions to the shared list | 4 | web | normal | 700 | – | – | `components/shared/list/**`, `components/shared/filter/useListFilterHash*`, `legacyFilterKeys*` |
| **6** The read | 1 | API | **high** | 750 | 1, 3 | – | `services/networkAssetList/**` (new; waves 6b, 8 and 9 take over the files named there), `routes/networkAssets*`, `index.ts`, `services/mcpCoverage.ts` |
| **6b** Order and search | 1 | API | **high** | 450 | 6 | – | `services/networkAssetList/sort*`, `services/networkAssetList/search*` |
| **7** Measuring | 1 | API | normal | 450 | 6b | – | `apps/api/scripts/network-asset-list-benchmark*`, `apps/api/package.json` |
| **8** The filter | 2 | API | **high** | 700 | 6 | – | `services/networkAssetList/filter*`, `services/networkAssetList/scannedNetworks*`, one call in `run.ts` |
| **9** The summary | 2 | API | **high** | 600 | 7, 8 | – | `services/networkAssetList/summary*`, `routes/networkAssets*`, the measuring script, `.github/ci-timings/integration.json` |
| **10** Columns | 4 | web | normal | 650 | 1, 2 | – | `components/networkAssets/networkAssetColumns*` |
| **11** Filters and old addresses | 5 | web | normal | 700 | 1, 2 | – | `components/networkAssets/networkAssetFilters*`, `legacyAssetKeys*`, `NetworkAssetFilterBar*` |
| **12** Requests | 5 | web | normal | 450 | 1, 2 | – | `components/networkAssets/networkAssetSource*`, `networkAssetBulkActions*`, `lib/__tests__/no-silent-mutations.test.ts` |
| **13** Printer rows and filter | 8 | web | normal | 550 | 1, 2 | – | `components/networkAssets/printerRows*`, `printerFilters*`, `legacyPrinterKeys*` |
| **14** The list | 5 | web | normal | 600 | 5, 10, 11, 12 | – | `components/networkAssets/NetworkAssetListView*`, `NetworkAssetTiles*`, `ApproveSeveralDialog*` |
| **15** Discovery | 6 | web | normal | 750 | 14 | 9 | `components/discovery/DiscoveredAssetList*`, `DiscoveryPage*`, `discoveryDenied.test.tsx`, `locales/*/discovery.json`, see the wave |
| **16** Monitoring | 7 | web | normal | 750 | 14 | 9 | `components/monitoring/MonitoringAssetsDashboard*`, `MonitoringPage*`, `monitoringHash*`, `locales/*/monitoring.json`, see the wave |
| **17** Printers: the filter bar | 8 | web | normal | 550 | 5, 13 | – | `components/monitoring/printers/**`, `locales/*/networkAssets.json` |
| **17b** Printers: the list | 8 | web | normal | 700 | 14, 17 | – | `components/monitoring/printers/**`, `locales/*/networkAssets.json`, see the wave |
| **18** Discovery, all organizations | 9 | web | normal | 450 | 15 | 4 | `components/discovery/DiscoveryPage*`, `lib/routeScope*` |
| **19** Monitoring, all organizations | 9 | web | normal | 600 | 16, 18 | – | `MonitoringPage*`, `components/monitors/NetworkMonitorList*`, `components/snmp/SNMPTemplateList*`, `lib/routeScope*` |
| **20** Links | 10 | web | normal | 250 | 15, 16, 17b | – | `lib/siteLinks*`, `lib/orgLinks*`, `components/discovery/DiscoveryJobList*` |
| **21** Clean-up | 10 | web | normal | 600 | 19, 20 | – | importers of the old types, the unused texts, the guard, `docs/agents/ui-coherence.md` |

A possible wave **7b** (one index, a migration of its own) is written only if measuring (wave 7 or 9) misses a limit.

## What can start at once

- **Now:** 1, 2, 3, 4, 5.
- After 1, 2 and 3: 6, 10, 11, 12, 13.
- After 6: 6b and 8; then 7; then 9. After 5 and 13: 17. After 5 and 10 to 12: 14.
- After 14: 15, 16, and 17b (which also needs 17). Then 18 and 20, then 19, then 21.
- 15 and 16 merge only after 9, and go into one release. 18 merges only after 4.

**One file that open waves may share:** `lib/i18n/translationCoverage.test.ts`, one line for each language file, and only if a page wave must add a text that equals the English one.

## Decided without asking

- The skill `superpowers:writing-plans` is not installed in this environment. The plan follows the form of recent plans in the repository by hand.
- The spec has ten parts and no stages, so all ten are planned in full. Only what the decisions put off has a short paragraph: Network changes with All organizations, the other tabs, the "Not responding" filter, and one page in place of two.
- Printers takes the filter bar first (17) and the list second (17b), so that each stays a reviewable size and the page works in between.
- The summary answer also lists the sites that hold assets, because with All organizations the page has no list of sites. The spec does not name this.
- The "last seen" filter works on the value the column shows: last seen, else first seen.
- All new texts are written out in the plan and added by wave 2, so parallel web waves do not edit the same language files.
- The plan has no `tracking_issue`, because no issue was to be created. `register_feature` was not run.

## Decisions for the owner

None open. The six questions are decided.

## Review

Review run: in-session reviewer subagent, on the first full text of the plan. 23 findings, all fixed. The most serious: three things that a wave needed and no wave built, and two waves that were too large. **The fixes had no second review.**

One private note for the orchestrator: `apps/api/src/routes/discovery.ts`

## Checks

- `pnpm pre-pr` on the final text: 58 passed, 0 failed, 0 skipped. `origin/main` was still `76a09809d9` after it.
- The JSON of the texts in the plan parses.
- API, web and integration suites: not run, left to CI. No TypeScript changed, so no typecheck.
- **Seen red:** nothing. The change is two documents.
- **Refused calls:** none for GitHub.
- **Comment not exactly as asked:** `@strix-security review` was sent with only that text after the last push, but a "Generated by Claude Code" footer was added on the way. If no review started, post it once more by hand.
- The handoff branch has several commits, because it was updated without a force-push.

## Not verified

- No browser was opened, no stack was started, nothing was measured. The facts come from reading the code.
- That the SNMP template editor works with All organizations (wave 19 confirms it first).
- The sizes of the waves are estimates. 15, 16 and 6 are the closest to the limit.
- CI on the pull request was not waited for.

## Release note

None for this pull request. Each wave in the plan carries a draft of its own.
