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

## Round 2

PR head is now `69927075f5`. `origin/main` had not moved. All points held in the code. Where round 1 above says otherwise, this section counts.

| Point | What changed | Red first |
|---|---|---|
| 1. Quick filter and OS filter | `sameCondition` in `filterGroup.ts` reads "is any of" with one value as "is", for every field | yes: `filterGroup.test.ts`, and on the page |
| 2. Order of the listeners | The page reads `newURL` of the event, and `system` no longer holds the list. No capture flag any more | yes, for "the shared hash listener first". "The page first" passed before too. With either half of the fix taken out, the first one fails |
| 3. Library opens again | The request is forgotten while the library is open. An open bulk question delays the opening until it is closed | yes, both |
| 4. Slow Run | A change of filter or search drops the answer | yes |
| 5. Parts of a month | Refused with a reason of its own; the editor says "Months take whole numbers only". Other units still take parts | yes |
| 6. Chip of "not within last" | Reads "… not within last 30 days, or never" | yes |
| 7. Added tests | Quick filter beside a chip with one value; partner-wide scripts alone, and with one organization; an unreadable last run time | the first was red. The other rules were right already: the tests for partner-wide scripts alone and for the unreadable time fail with their rule taken out |

**Callers of `sameCondition`:** `holds`, `withCondition` and `dropOrphans` use the new reading. `mergeChoices` does not: it asks whether a choice is new, and compares conditions as they are written. With the new reading, choosing the same value again in the other form would leave two chips where there is one today; a test holds this. For the device fields that hold several values and take both forms, the server gives the same rows for both.

**Partner-wide with one organization:** that list has two owners, so Organization is offered without the special rule. Only partner-wide scripts alone need the rule; both cases have a test.

### Results

| Check | Result |
|---|---|
| Scripts, shared, filters, the whole devices folder, `lib/__tests__`, `lib/i18n`, `locales` | 658 files, 10840 passed |
| Scripts, `locales`, `lib/i18n`, after the last change (one Turkish text) | 91 files, 1728 passed |
| API contract tests | 287 files, 9511 passed, 3 skipped |
| `pnpm pre-pr`, after the last change | 59 passed, 1 failed: `typecheck @breeze/api` was killed for lack of memory again. **No result; left to CI** |
| ESLint, scripts, shared filter, filters | clean |
| Reviewer subagent on the round 2 diff | one finding, a Turkish text, fixed |
| Chromium, 1280 and 375 px, made-up API answers | `origin=system` followed on the open page opens the library, does not hold the list, and stays closed after closing; the chip text, the reason for 1.5 months and the quick filter beside "any of" are right |

### Not verified

- The page against a running API, and a real switch of organization.
- In Chromium: the case where the shared hash listener is certain to be there first (only the jsdom test sets that order), the slow Run, and the bulk question with the link.
- The adapted Playwright spec was not run. Translations were not read by a native speaker.

### For the next wave

- Do not rely on the capture phase of `hashchange`: read `newURL` of the event.
- `describe` of the bar can add to the usual chip text with `conditionText`.

## Round 3

Commit `06d4017fd8` on `feature/14884-shared-ui-parts/wave-14890`, now the head of PR #15327. `origin/main` had not moved.

| Point | What changed | Red first |
|---|---|---|
| 1. Built-in scripts and the write permission | The button beside the filters is shown under the check the header's button uses (`canWrite`). An old `origin=system` link opens the library for everybody. Without the permission the window has no Import button, no "Import into" and no "Import scripts into your organization"; the scripts, search and category stay | yes: `ScriptsPage.links.test.tsx`, "a person who may not write scripts" |
| 2. Apply for a refused value | In the bar's chip editor (`ActiveChips.tsx`, `ConditionEditor.tsx`) Apply is off while the list's `supports` refuses the value, and the reason stands beside it. A click outside or on the chip does not apply it either. It holds for a chip and for a field just added, on every list with the shared bar | yes: `ActiveChips.test.tsx`, and with 2.5 months in `ScriptList.filterBar.test.tsx` |

A link with a part of a month still holds the list and gives the reason; a test holds that. A chip that came refused from a link has Apply off until its value is one the list takes.

`ScriptsPage.library.test.tsx` now signs in a person with the write permission, because its tests open the library with the button.

### Checks

| Check | Result |
|---|---|
| `components/scripts` | 39 files, 745 passed |
| `components/shared`, `components/filters` | 114 files, 1784 passed |
| `components/devices` | 399 files, 6467 passed |
| `components/alerts`, `components/tickets`, `lib/__tests__`, `locales`, `lib/i18n` | 232 files, 4089 passed |
| ESLint, scripts and shared filter | clean |
| `pnpm pre-pr` | 59 passed, 1 failed: `typecheck @breeze/api` was killed for lack of memory. **No result; left to CI.** The type checks of web and shared passed |

The API contract tests were not run again: only web files changed since round 2. No review round and no new scan request, as this round asked for none.

### Not verified

- Neither point was looked at in a browser this round.
- The page against a running API.

### For the owner

The rows of **Advanced** have no Apply: a complete row reaches the list at once. A part of a month typed there still holds the list, with the reason in the bar and the text about a link in the list. This round was about Apply, so that is unchanged.
