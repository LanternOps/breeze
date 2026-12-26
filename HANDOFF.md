# Handoff: wave F4a (#14890), the scripts list on the shared filter bar

PR: #15327, https://github.com/LanternOps/breeze/pull/15327 (branch `feature/14884-shared-ui-parts/wave-14890`, base `main`, tip `9889a2549d`). The premise held. Not merged, no issue closed.

## Release note

The scripts list has the shared filter bar: filter by category, language, OS, origin, organization and last run, with several values at once. The built-in scripts open from a button beside it.

## Before and after

| | Before | After |
|---|---|---|
| Fields | category, language, OS, origin; one value each | the same with several values, plus organization and last run |
| Quick filters | none | Windows, macOS, Linux, AI proposal |
| Chips | none | one for each condition, with an editor; groups under Advanced |
| Built-in scripts | "System" in the origin select | the button "Built-in scripts" beside the bar |

Of status, organization and last run: **organization** (when the rows are of several organizations or partner-wide) and **last run** are offered. **Status is not**: the rows carry none.

## Link forms and their tests

All in `apps/web/src/components/scripts/`. `scriptFilterQuery.test.ts` ("old links open the same rows") compares each with a copy of the old predicate.

| Form | Tests |
|---|---|
| `sq`, `category`, `lang`, `os`, `origin`, alone and all together | `scriptFilterQuery.test.ts`; `ScriptList.filterBar.test.tsx` "opens its rows and is rewritten to the one form" |
| a value `all` | `scriptFilterQuery.test.ts` "all, which was no filter" |
| an unknown `lang`, `os` or `origin` | `scriptFilterQuery.test.ts` "is no value this list knows: it holds"; `ScriptList.filterBar.test.tsx` "holds the list, says so" |
| `origin=system`, alone and with other filters | `ScriptsPage.links.test.tsx` "an old link to the built-in scripts" |
| the new form `filters=`, over old keys | `scriptFilterQuery.test.ts` "a filter in the new form wins over the old keys" |

## Review

One in-session reviewer subagent, five findings, all fixed: a late Run answer opening over a newer dialog; the library link opening before the organization names; three missing tests (reason in the bar, paging, the library link waiting for an open dialog). It also noted something older, not changed here: when the details of a script cannot be read, Run opens with what the list knows and does not say so.

## Checks

| Check | Result |
|---|---|
| The page's folder, shared, filters, `lib/__tests__`, `lib/i18n`, `locales`, field labels | 260 files, 4447 passed, 2 failed; both were locale guards, fixed |
| The page's folder, `locales`, `lib/i18n`, field labels, after the last code change | 92 files, 1807 passed |
| API contract tests | 287 files, 9511 passed, 3 skipped |
| `pnpm pre-pr`, after the last code change | 59 passed, 1 failed: `typecheck @breeze/api` ran out of memory, also alone. **No result; left to CI** |
| `astro check` | 0 errors on the first commit; the web typecheck in `pre-pr` passed on the last |
| ESLint, `components/scripts` and `components/filters` | clean on the first commit; not run separately after the review fixes |

`components/shared` and `lib/__tests__` were not run again in full after the review fixes; those fixes touch only the scripts folder and locale files.

**Seen red:** the first list and page tests on the old page (35 failed, 3 passed; the 3 hold behaviour that was there already). The filter rule tests could not load before the module existed, so they were seen red against a changed copy of the rules: 39 of 49 failed. Each test for a review finding failed with its fix taken out, except paging, which holds what the shared list does.

**Refused calls:** none.

## Seen in a browser, and not

Seen with made-up API answers: 1280 px (plain, old link, `origin=system`, organization editor, two systems, an unreadable link) and 375 px (plain, old link, `origin=system`).

Not verified: the page against a running API; a real switch of organization; the last run editor; dark mode; languages other than English on screen; `e2e-tests/tests/ai-script-proposals.spec.ts` (adapted, not run; `tsc` there reports errors in other files, none in this one); translations by a native speaker.

## For the next wave

- A page's own field that can have several values on a row sets `severalValues: true` in its field definition (`packages/shared/src/types/filters.ts`). `holdsOneValue` reads it. Do not add page keys to the sets in `oneValueFields.ts`; a test ties those to the device catalog.
- An enum field whose first operator is `equals` applies its first value as soon as it is added. Put `in` first where it should wait for a choice.
- Values that only the held filter names need a label in `enumLabels` too, or the chip shows "Unknown group".
- Removing an English key can leave a stale line in `locales/humanizedKeyBaseline.json`; a word spelled as in English can break `translationCoverage.test.ts`.
- `useListSetChange` closes a page's open question when the list changes.

## Decisions for the owner

1. "Not within last" includes scripts that never ran, and the editor says so. There is no filter for "never ran" alone.
2. Pressing Windows and then Linux gives scripts that run on both. "Any of" is made in the chip.
3. "Import from Library" in the header and "Built-in scripts" beside the bar open the same window. Keep both?
4. An unknown language, OS or origin in an old link now holds the list; before, the list was empty without a reason.
5. `origin=system` together with other filters opens the library and keeps the others.
6. Status needs the API to send it with the rows. Until then the status column shows its default.
7. Two small guards beyond the filter: a late answer to Run does not open over a newer dialog, and open delete and category questions close when the list changes.
