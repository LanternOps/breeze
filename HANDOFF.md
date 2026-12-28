# Handoff: one network asset list, waves 1 and 2 (#15693)

PR: #15724, https://github.com/LanternOps/breeze/pull/15724

## Read first: what other waves must know

No name, type or text of "The contract" changed. These points were added or are narrower than the plan's words:

1. **Names added:** `NetworkAssetListQuery` and `NetworkAssetSummaryQuery` (what the two schemas give; wave 6 uses the
   first, the plan did not define it), `NetworkAssetFilterField`, `NetworkAssetFilterRule`, and `NetworkAssetApproval`,
   `NetworkAssetMonitoring`, `NetworkAssetType`, `SnmpCollectionState`. A rule also has `value`, the kind of value:
   `id | choice | network | time | yesNo | text | days`.
2. **Parsed query:** `monitored` and `includeTotal` are booleans, always set (defaults false, true). A blank `search` is
   `undefined`. `page` is at most 10,000, as on the device list.
3. **The schema does not check the sort key or the filter's fields.** `sortBy` is any text up to 64 characters. The read
   must refuse an unknown sort, and call `checkNetworkAssetFilter(group, 'api')`, itself. Wave 6: `filter.ts` refuses all
   for now, so this holds. Refusals by the schema carry no `code`; if wave 6 wants `INVALID_LIST_QUERY` on them, the
   route's validator hook sets it.
4. **`lastSeen` `before`/`after`:** a day, or a day and time in UTC (`Z` or no zone). Another offset is refused, because
   the column has no zone. `filterEngine` takes more forms. The filter bar sends only the accepted ones.
   `withinLast` is limited to 100 years.
5. **`linked` takes the booleans `true` and `false`,** not the texts. A field of type `boolean` in the bar sends booleans.
6. **Ids must be UUIDs.** A `profile` value that is not one is refused, also from an old link (wave 11).
7. **Waves 12 and 13, `FilterSupports`:** `checkNetworkAssetFilter` gives the first refusal only, without a path and in
   English. `FilterSupports` wants every refusal with its path and a translated reason. Walk the leaves and check each in
   a group of its own. The plan's texts have no key for the reason; `monitoring:monitorFilters.notHere` exists.
   Also call `checkListFilterBounds`, and mind the 8,000 characters: `checkNetworkAssetFilter` does not check size.
8. **Wave 11, `network`:** the bar asks `supports` with a sample value before it offers a field. Without `enumValues` the
   sample is `a`, which is refused, so the field would not be offered. Always give `enumValues` (at least `none` and
   `outside`) and use the page's own editor for a typed range. Read in the code, not tried.

## What the plan asked for

| Item | State |
|---|---|
| Wave 1: types and constants | Done |
| Wave 1: `snmpCollectionState`, `networkAssetMonitoring`, `SNMP_ATTENTION_STATES` | Done |
| Wave 1: `NETWORK_ASSET_FILTER_RULES`, `checkNetworkAssetFilter` | Done |
| Wave 1: two request schemas, exports in the three `index.ts` | Done |
| Wave 1: compared with the database and today's answers | Done with a temporary file, not committed: a row built from the two tables, the reachability type and the printers row all fit; type and approval values equal the enums in order |
| Wave 2: `networkAssets.json` in eight languages | Done; English equals the plan |
| Wave 2: `assetTypes.ts`, old exports kept | Done |
| Wave 2: `printerFilters.ts` exports | Done |
| Wave 2: a line per language in `translationCoverage.test.ts` | Done, beside `monitoring.json` |

## Deviations

- The points above. Nothing else.
- Translations: the words of the pages are reused, except Turkish "dismissed". `discovery.json` has "Görevden alındı"
  (dismissed from a post); the new file has "Yok sayıldı", which the messages in `discovery.json` already use.
- Site in French and Italian follows `TERMINOLOGY.md` ("Site", "sito"); parts of the old files say "Emplacement", "Sede".

## Review

One in-session reviewer subagent, six findings, none blocking.

| Finding | Result |
|---|---|
| Result of the check does not fit `FilterSupports` | The signature is fixed; point 7 |
| `network` might not be offered by the bar | Point 8 |
| A time offset would be read past | Fixed, test seen red |
| Size is not part of the check | Point 7 |
| Words differ from the existing ones | Fixed in pt-BR, tr-TR, fr-FR, fr-CA, de-DE; Turkish "dismissed" kept |
| The 100-year limit was not tested at its edge | Tests added |

## Checks

| Check | Result |
|---|---|
| `packages/shared`: `vitest run networkAssetList snmpCollection` | 158 passed |
| `apps/web`: `src/components/networkAssets src/components/discovery` | 33 files, 503 passed |
| `apps/web`: `src/components/monitoring/printers src/lib/i18n src/locales` | 58 files, 1,122 passed |
| Again after the last text changes: `src/lib/i18n`; `src/locales src/components/networkAssets` | 374 passed; 624 passed |
| `pnpm pre-pr` | 61 passed, 1 failed |
| of these: repository contracts, ESLint for web, typecheck of `@breeze/web` and `@breeze/shared` | passed |
| of these: typecheck of `@breeze/api` | **no result**: stopped for lack of memory, left to CI |
| Values the filter check accepts for `network` and `lastSeen`, read by PostgreSQL 16 as `inet` and `timestamptz` | samples all read |

`pre-pr` ran before the last merge of `main`, which brought only release workflow files; the test that came with it passes.

CI, when this was written: still running. NPM Audit fails on advisories for a dependency already in the repository; the PR
changes no dependency. The API typecheck has a result only there: look at **Type Check** before merging.

## Seen red

- Wave 1 tests against stubs that answer wrongly: 105 of 158 failed on their assertions.
- The offset cases of `lastSeen`: 2 failed before the fix.
- `assetTypes.test.ts`: `mapAsset` and `toDetail` first pinned green against the old file (7 passed), then the four
  "same object" cases failed while the old file still had its own copies.
- `STATE_ORDER`: failed before the export. The narrower type of `lowestSupply` and `soonestRunOut` is a matter of the
  typecheck; its test passed at run time before the change.
- `translationCoverage.test.ts`: 7 failed until the new file had its line in each language.

## What a person should look at in a browser

1. Open Discovery, tab Assets, with one organization. Type and approval badges, the filter chips and the order are as before.
2. Open the quick view of an asset: type, approval, ports and web pages are as before.
3. Open an asset's record and its settings: the type names are as before.
4. Open Monitoring, Printers: the Supplies table and its export are as before.

## Refused calls

None.

## Not verified

- No browser was opened and no end-to-end test was run.
- The translations were not read by native speakers.
- The full API and web unit suites and the integration suites were left to CI.

## Decisions for the owner

- Correct Turkish "Görevden alındı" in `discovery.json`? It is outside this wave's files.
- Add a text for "this list does not take this filter" to the plan, or reuse the one of Monitors (point 7)?

## Release note

None (internal).
