# Handoff: network asset list, plan waves 20 and 21 (links and clean-up)

Pull request: #15815, https://github.com/LanternOps/breeze/pull/15815 (ready, not merged)
Branch: `feature/15691-one-network-asset-list/wave-15716`

**Not to be merged before the API of plan waves 4, 6, 6b, 8 and 9.** It comes after #15805 and #15796, whose branches are merged into it.

No name, type or text of the contract changed.

## What the plan asked for

| Wave | Item | State |
|---|---|---|
| 20 | Job link writes `assets.filters=` | done (`assetsOfProfileHash` in `DiscoveryJobList.tsx`) |
| 20 | `siteLinks.ts`, `orgLinks.ts` | no change needed: they write only a tab and a site. Tests added for all five links |
| 20 | Search over the producers for old keys | done, as a guard: `no-old-network-asset-links.test.ts` |
| 21 | Guard against new hand-drawn lists | done: `no-new-network-asset-tables.test.ts`, baseline `NetworkChangeStates.tsx` and `NetworkMonitorList.tsx` |
| 21 | Importers moved, `DiscoveredAssetList.tsx` deleted | done: `DiscoveryAssetsTab.tsx`, types from `networkAssets/assetTypes.ts` |
| 21 | Unused texts, 8 locales | done, per locale: 46 in `discovery`, 93 in `common`, 9 in `monitoring`; limits lowered |
| 21 | Line in `ui-coherence.md` | done |

## What the earlier parts left

- **`ROOM_IN_CELLS`:** one of four classes removed, `[&_td_button]:whitespace-nowrap`. Measured at 1366 px, all columns on, 60 printers, before and after: 0 wrapped buttons, 0 wrapped set-up links, 0 cut names. Row height is 111 px with all organizations and 93 px with one, unchanged. Without the bar width, rows go from 111 to 99 px with all organizations; without the wrapping of names, rows drop to 80 px but names are cut. Both change what is shown, so they stay. The set-up link's class made no difference in English, German or French; it stays as protection for longer texts.
- **Test-only printer rules:** moved to `monitoring/printers/oldPrinterRules.ts`. Tests use them to hold the new list to the old rules.
- **Texts:** no key was left in doubt.
- **Test servers, both stay:** `networkAssetTestServer.ts` and `allOrgsTestServer.ts` are used by the tests `MonitoringPage.{assets,created,site,allOrgs}`, `MonitoringAssetsDashboard` and `DiscoveryPage.allOrgs`.
- **Documents:** `printer-supplies`, `discovery`, `snmp` and `network-monitors` in the user guide; `monitoring-discovery/README.md` and `remote/README.md` in the checklists. `docsIndex.json` is not rebuilt; it is rebuilt once at the end.

## Deviations

- `oldPrinterRules.ts` is a new file that the plan does not name.
- `drawsRows` and `importedNames` moved from the device table guard to `uiCoherenceGuard.ts`, for both guards.
- Four cases left `assetTypes.test.ts`: they checked re-exports of the deleted file.
- Two `DiscoveryPage.profile*` tests lost two mocked names that the file no longer exports.
- The first commit of wave 20 has one failing test (an invalid test id); the next commit fixes it.

## Open pull requests of others

- #15728: already contained in this branch. No conflict.
- #15798 (`fix/filter-number-starts-empty`): `git merge-tree` finds no conflict.
- `fix/list-settings-first-load` (at `4363edc143`): **one conflict**, in `components/shared/list/ObjectList.tsx`, on the two lines of `useListData` and `data`. It comes from the shared list part (`filterReady`), not from this part's own commits. Take both sides:

  ```ts
  const loadedData = useListData({ source, state: queryState, columns, dataKey, enabled: settingsReady && filterReady && !givesWay && !orgRequired && !held, refreshToken });
  // Rows loaded before the hold (and a static source's) are of another filter.
  // Nor is a row drawn before it is known in which columns.
  const data: ListData<Row, Q> = held || !settingsReady || !filterReady ? { ...loadedData, ...NOTHING_LOADED } : loadedData;
  ```

  `reportsRows` further down merges without a conflict but waits only for `hashReady && filterReady`. Use `settingsReady && filterReady` there too, so that Printers does not get rows for its export before the list has its settings. This solution is read from the code, not run. After it, run `src/components/shared/list`, `src/components/networkAssets` and `src/components/monitoring/printers`.

## Review

One in-session reviewer subagent. No bug in the app code. Fixed after it: both guards see more forms, four corrections in the guide, two stale mocks.

Known limits of the guards: they read text, so a link built with a variable tab, or a file outside `apps/web/src`, is not seen.

## Checks

| Check | Result |
|---|---|
| Discovery, network assets, monitoring, monitors, network device and SNMP suites | 147 files, 2486 passed |
| `src/lib src/locales` | 344 files, 5731 passed, 1 todo |
| The suites of the first row plus `src/lib/__tests__`, after the last merge of `main` | 203 files, 3386 passed, 1 todo |
| Site and organization records, link tests | 73 files, 1164 passed, 1 failed on an invalid test id; fixed, then `DiscoveryJobList` 21 passed |
| `pnpm pre-pr` | 62 passed, 1 failed: the API typecheck ran out of memory |
| Browser with mocked answers: three pages, English and one other language each; job link | rows shown, no raw key; the profile filter is in both reads |

`pnpm pre-pr` and `src/lib src/locales` ran before the last merge of `main`, which brought five web test and configuration files.

**Seen red:** the job link test; the link guard (it named `DiscoveryJobList.tsx`); the table guard with an empty baseline (2 files), and with the three old tables of `main` copied in (all three found).

**Refused calls:** none.

## Not verified

- Anything against the real reads: they are not on this branch.
- API typecheck, the whole web and API unit suites, integration suites: left to CI.
- The guide's statements on what the server's search matches, and on approving assets of several organizations at once. They follow the contract.

## To look at in a browser, once the API is there

1. A site's record and an organization's record: follow every network link. Each opens the right page on that site or organization.
2. **Network Discovery → Jobs → Assets** on a finished job: the Assets tab opens with a **Profile** chip and only that profile's assets.
3. An old bookmark, `/discovery#assets&assets.profile=<profile id>`: the same result.
4. Discovery, Network and Printers, one asset's record and its settings, in English and one other language: no raw text key.
5. Printers at 1366 px with all columns on: **Open Web UI** stays on one line.

## Decisions for the owner

- None is blocking.
- Two code comments still speak of the old lists: `apps/api/src/routes/monitoring.ts` (a field kept for `MonitoringAssetsDashboard.tsx`, which no longer reads it) and `packages/shared/src/utils/snmpCollection.test.ts`. Both are outside this part.

## Release note

None: nothing changes for users in this part.
