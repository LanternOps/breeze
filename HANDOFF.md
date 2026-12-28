# Handoff: open threats in one place, waves W01, W02, W03

PR: #15726, https://github.com/LanternOps/breeze/pull/15726
Branch: `feature/15677-open-threats-in-one-place/wave-15678`

## Read first: what other waves build on

All names, types and texts of "The contract" are as the plan has them. Points the plan left open:

1. **`source` is checked for its form only** (`^[a-z][a-z0-9_-]{0,29}$`). The provider keys (`EDR_PROVIDER_KEYS`) live in the API, so `packages/shared` cannot know them. A mistyped source therefore passes the schema. **W05b should answer 400 for a source it does not know**, or the list would look empty.
2. **`status` is not a closed set** (1 to 30 characters), because a vendor may send a new word. `security_threats.status` and `.severity` are Postgres enums: **W05a must compare them as text** (`status::text`), or `status=resolved` or `severity=unknown` makes the union fail.
3. **Stored words are compared as they are, in lower case.** `Resolved` is an unknown word, so open. SQL built from `FINDING_STATUS_TO_STATE` behaves the same. All writers store lower case.
4. **The default states are filled in by the schema.** Its output has `state: FindingState[] | undefined`; undefined only when `status` is given. W05a and W08 call the query without the schema: the query itself has to apply open and in progress when both are missing.
5. `from` and `to` are refused outside the years 1 to 9999 in UTC. Empty lists, empty list entries, repeated parameters and NUL characters are refused.
6. Extra type exports: `FindingListQuery` (named by W05a) and `FindingScopeQuery`.

## What the plan asked for

- W01 types, constants, key helpers: done.
- W01 schemas, page sizes from `LIST_PAGE_SIZES`: done.
- W01 stored words compared with the schema and the writers: done, all match spec §4.4.
- W01 both exports: done.
- W02 nine files in 8 languages: done.
- W02 baselines of 6 for 7 languages: done.
- W03 `allMatching` and its three tests: done.

## Deviations

- The plan runs `pnpm --filter @breeze/shared build`. The package has no build script; `npx tsc --noEmit` was run in its place.
- Three waves in one PR, as the brief says.
- `apps/web/src/lib/i18n/translationCoverage.test.ts`: the nine lines are beside `security.json` in each language.

## P0 check (W05a waits for it)

On the `main` this was built on, `normalizeThreatStatus` in `apps/api/src/jobs/s1Sync.ts` still reads every word that contains "mitigated" as `resolved`, also `not_mitigated`. The separate P0 pull request is needed before W05a.

## What to look at in a browser

1. Open Devices with more than one page of rows.
2. Tick the box in the table head. "Select all … matching" is offered as before.
3. Choose it: the bar says that all matching are selected.

The contract and the locale files show nothing yet.

## Review

Review run: in-session reviewer subagent. No blocker. Four findings: dates that Postgres cannot hold (fixed, with tests), enum columns need a text comparison (comment added in the schema, point 2), a mistyped source (point 1), default states outside the schema (point 4).

## Checks

| Check | Result |
|---|---|
| `packages/shared` whole suite | 432 files, 9978 passed, 1 skipped |
| `packages/shared` `securityFindings` | 2 files, 97 passed |
| `packages/shared` `npx tsc --noEmit` | passed |
| `apps/web` `src/lib/i18n` and `ObjectList.test.tsx` | 25 files, 490 passed |
| `apps/web` `src/lib/__tests__ src/locales src/components/shared/list` | 102 files, 1909 passed, 1 todo |
| `pnpm pre-pr` | 61 passed, 1 failed: the API typecheck was stopped for lack of memory and gave no result. Web and shared typechecks and ESLint passed |

**Seen red:** both `securityFindings` suites (module missing); the duplicate-baseline test for all 7 languages (nine names missing); two `allMatching={false}` tests (the offer was still there); two date cases (accepted before the fix). `without the prop the offer is still there` was green from the start, as a guard.

## Refused calls

None. The comment that asks for the security review was posted with the body as asked, but a footer line was added to it on the way; check that the review started.

## Not verified

- Nothing was opened in a browser.
- Translations were not read by native speakers.
- **Left to CI: the API typecheck** (no result here), the whole API and web suites, integration suites. API contract suites were not run: nothing they read changed.

## Decisions for the owner

- None blocks the PR. Taken here: an unknown `source` passes the shared schema and is to be refused by the route (point 1).

## Release note

None. Nothing is visible yet; the list is announced with W17.
