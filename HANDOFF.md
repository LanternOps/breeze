# Handoff: open threats in one place, W09a, W09b, W10

PR: #15736, https://github.com/LanternOps/breeze/pull/15736 (ready, to `main`, after #15726). Branch `feature/15677-open-threats-in-one-place/wave-15682`.

**Contract: unchanged.** No name, type or text of "The contract" had to be altered.

## What the plan asked for and where it stands

| Wave | Asked | State |
|---|---|---|
| W09a | `findingFilters`, `findingLabels`, `findingLinks`, `offeredActions` with tests | done |
| W09a | test kit `threatsTestKit.ts` (`exampleRow`, `EXAMPLE_ROWS`, `exampleAnswer`, `exampleDetail`) | done |
| W09a | five placeholders with their final signature | done; W10 filled `oldThreatLinks.ts`, the other four still do nothing |
| W09a | `linkImports.test.ts`: the link modules never reach `stores/auth` | done |
| W09a | words in all 8 languages, `allowed` reads "Restored" | done |
| W09a | one line in `FACTORIES` of `pageFilterFieldLabels.test.tsx` | done |
| W09b | `createFindingsSource`: request, remembered rows, 404/403/failure, no list, abort | done |
| W10 | `threatsHrefFromOld` for each line of the table in spec 4.7 | done |

## Deviations and additions

1. `findingFilterSupports(t, fixed?)`: the second argument is new and optional. With a fixed organization or device, a condition that names another one is refused with a reason.
2. There is a filter field `orgId`, because W15b drops an organization condition and so needs one.
3. `findingFilterFields(t)` always returns the category field; "only with source Breeze" is enforced by `findingFilterSupports`.
4. More exports than the plan names: `FINDING_SOURCES`, `FINDING_STATUS_WORDS`, `OPEN_KEY`, `THREAT_CATEGORIES`, `FINDING_SORT_KEYS`, `DEFAULT_FINDING_SORT`.
5. The three texts for reading errors are in `threatFilters.json` (`read.noRoute`, `read.failed`, `read.search`), so W14 can use them.
6. A search shorter than 2 or longer than 200 characters is not sent; the list says why. An old link with a one-letter search therefore shows that text, without Retry.
7. `openFindingHref` percent-encodes the key: `#open=breeze%3A...`.
8. Old links always write sort and size, because a person can have saved others. `from` wins over the filter of the tab. An EDR hash nobody knows gives all sources except Breeze.
9. `/security/scans#threats` without a filter opens the default view. `#threats&page=n` without a filter shows Breeze, all states, newest first, 100 a page.
10. An old status nobody can read is kept under the field `oldStatus`, which the new list always refuses. It cannot go under `state` or `status`: `closed` would be valid there and would load.
11. The source names are a constant list in the web app. A test compares it with `EDR_PROVIDER_KEYS` of the API, so a new provider needs a line there.
12. The actions in `EXAMPLE_ROWS` follow spec 4.5; the server (W05b) decides the real ones.
13. Outside the file list: `.github/scripts/classify-pr-paths.sh`, one rule for the two API files that `findingLabels.test.ts` reads. `ci-area-gating.test.mjs` asks for it.
14. The pull request is about 2000 lines without the groundwork, over the usual guideline, because it holds three waves.

## What to look at in a browser

Nothing yet: no page mounts any of this. The first look is possible with W15b (the list) and W17 (the old addresses).

## Checks

On the final code:

| Check | Result |
|---|---|
| `vitest run src/components/security/threats src/components/devices/pageFilterFieldLabels.test.tsx` | 9 files, 335 passed |
| `vitest run src/lib/i18n` | 24 files, 374 passed |
| `vitest run src/lib/__tests__` | 54 files, 869 passed, 1 todo |
| `.github/scripts/ci-area-gating.test.mjs` | 241 passed |
| `.github/scripts/classify-pr-paths.test.mjs` | 192 passed |
| ESLint on the changed web files | clean |
| `pnpm pre-pr` | 60 passed, 2 failed (below); the typechecks of web and shared passed |

The two failures of `pnpm pre-pr`:

- `ci-area-gating.test.mjs` asked for the new rule in `classify-pr-paths.sh`. The rule is added and the script passes when run again; the whole of `pre-pr` was not repeated.
- The API typecheck ran out of memory and gave no result. It is left to CI. These three waves change no API file.

### Seen red first

- W09a: the modules were missing. Changing the finished code also made the tests fail: default state dropped 11, doubled check removed 1, EDR switch ignored 2, prefix changed 11, `stores/auth` imported 1.
- W09b: the module was missing.
- W10: 50 failures against the placeholder.
- Fixes after the review: 4 failures.
- `ci-area-gating.test.mjs`: 1 failure in `pre-pr` (the missing rule of point 13).

## Review

Review run: in-session reviewer subagent. Findings:

1. Fixed: the stored word `unknown` was missing from the filter, and the test could not notice. The test now reads the lists the columns are written from.
2. Fixed: an old status such as `closed` turned into a valid state and loaded rows instead of holding (point 10).
3. Not changed: in Spanish, Portuguese, Italian and French, existing words in `security.json` differ in grammatical gender from the new ones. That file belongs to no wave here.

## Not verified

- Against a real server; the route does not exist yet.
- In a browser.
- The whole web, API and shared unit suites and the integration suites: left to CI. The API contract tests were not run: nothing they read changed.
- Translations by native speakers.
- The API typecheck: no result here, left to CI.

## Refused calls

None.

## Decisions for the owner

1. A filter on the site: the API of the contract has `siteId`, the filter has no field for it, because it needs a picker for sites. Default taken: left out.
2. The grammatical gender of the words in review point 3. Default taken: left as it is.

## Release note

None for these three waves: nothing is visible yet.

## CI

Running when this was written; its result was not awaited.
