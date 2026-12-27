# Handoff: Wave F4d (#14893), monitor definitions on the shared filter bar

- PR: #15321, https://github.com/LanternOps/breeze/pull/15321
- Branch: `feature/14884-shared-ui-parts/wave-14893`, base `main`
- Not merged, issue not closed.

## Release note

The Monitors list (Alerts → Monitors) can be searched and filtered by severity, kind, owner and enabled, and keeps its filter, search, sort and page when you go to Needs conversion and back. (#14893)

## The page, before and after

| | Before | After |
|---|---|---|
| Search | none | name, kind, severity, deployed to, owner, Built-in badge |
| Fields | none | Severity and Kind (is, is any of, is not, is none of), Owner (the same; partner-wide or an organization by name), Enabled (is) |
| Quick filters | none | Critical, High, Disabled |
| Chips | none | one per condition; an organization the store cannot name reads "Organization not known", never an id |
| Advanced | none | any of, and groups; evaluated in the browser |
| Going to the other view | dropped sort and page | keeps filter, search, sort, page, size |
| Organization switch | dropped the hash | keeps view, search, sort, size and the conditions that name no organization |
| Views | hand-written tab strip | `OverflowTabs`; the page left `no-handwritten-tablist.txt` |

Owners offered: partner-wide, and the organizations that own a row of the list. One that the filter names is also offered, so that it can be taken out.

Enabled switch under an `enabled` filter: the row stays until the read after the write answers, then goes. The toast names the monitor. Focus goes to the next row (table: the row that took its place; phone cards: the next usable switch), else to Clear, else to the button of the bar.

## Every link form, with its test

All in `apps/web/src/components/monitoring/MonitorsListPage.filterBar.test.tsx` unless named.

| Link | Test |
|---|---|
| no hash, `#lifecycle` | "links open the rows they name": no hash, the #lifecycle anchor |
| `#needs-conversion` | "the two views": opens Needs conversion, with its list one press away; also `MonitorsListPage.test.tsx` |
| `#needs-conversion&size=50` | the same |
| `#needs-conversion&filters=…&q=…&sort=…&page=…&size=…` | the same |
| `filters=` per field and operator, any of, nested groups | "links open the rows they name"; every operator in `monitorFilterQuery.test.ts` |
| `q=`, `q=` with `filters=`, `sort=`, `page=` with `size=` | "links open the rows they name" |
| `filters=` that cannot be read | "a filter that cannot be read holds the list and says so, and Clear lets it go" |
| unknown severity, unknown field, no value | "holds the list and keeps its chip, also beside a good condition" |
| one link after another, the same link again | "one link after another, and the same one again" |

The page had no filter keys of its own, so there was no old filter form to translate.

## Review

One in-session reviewer subagent. Two defects and one nit, all fixed, each with a test seen red first:

1. An organization that owns no row (or whose rows were still loading) read "Organization not known" although the store had its name.
2. On the phone cards, focus was lost when the next switch could not be used, and when the only row of the last page went.
3. (nit) The same wrong label for an organization id written in capitals.

## Checks

| Check | Result |
|---|---|
| `npx vitest run src/components/monitoring src/components/shared src/lib/__tests__ src/lib/i18n src/locales src/components/devices/pageFilterFieldLabels.test.tsx` (apps/web), on the final code | 261 files, 4171 passed, 1 todo |
| `npx eslint src` (apps/web), on the final code | clean |
| `npx vitest run contract` (apps/api; no API file changed) | 287 files, 9511 passed, 3 skipped |
| `astro check`, stand-alone | 1 error, in the new test file; fixed. Not run stand-alone again |
| `pnpm pre-pr`, on the final code, with the web typecheck | 58 passed, 0 failed, 0 skipped |

`origin/main` had not moved before the last push, so nothing was merged in. The API typecheck was not run: `pnpm pre-pr` checks only the changed packages, which are web and docs.

## Seen red

- `monitorFilterQuery.test.ts`: 40 of 47 failed against a stub that took and matched everything.
- `MonitorsListPage.filterBar.test.tsx`: 59 of 60 failed before the page had the bar.
- By taking the behaviour out again: dialogs closing (filter/search, and view/organization), toast and focus, hash kept across an organization switch, label of an unknown owner. Each failed the test meant for it.
- The review findings: 3 tests failed before the fix; the one for capitals was checked by taking the fix out.
- One test in `MonitorsListPage.test.tsx` changed its expectation: the view switch now leaves `size=50` beside the view.

## Refused calls

None. The PR, the review summary and the `@strix-security review` comment were all posted over REST.

## Not verified

- The page was seen in Chromium against a mock API (1366 px and 390 px): filter by owner, search, both views, Back, the switch with toast and focus on Clear. Not seen: a real API, a real organization switch in the header, other browsers, screen readers, languages other than English.
- Translations were written by hand from the terms already in each locale, and not read by a native speaker.
- No Playwright spec uses a control that was removed, so none was changed; none was run.
- The whole API and web unit suites and the integration suites were left to CI.

## What the next wave must know

- A field whose first operator is `in` waits for a choice when it is added; one that starts with `equals` applies its first value at once. Kind and owner use the first on purpose.
- The bar's Apply is always enabled for a new condition, also without a value.
- `ObjectList` writes `size` to the hash when it mounts, so a test cannot expect an exact bare hash after a view switch.
- `OverflowTabs` measures itself: in jsdom a test must stub `offsetWidth` and `clientWidth`, or all but one tab sit in More.
- `ObjectList`'s table hands focus on when a row goes; its phone cards do not. `monitoring/useSwitchFocus.ts` covers that for this page. Another page with a switch in its rows would need the same; then it belongs in `components/shared`.
- `ObjectList` hides its toolbar on a 403, so the bar goes with it. Shared behaviour, left alone.

## Decisions for the owner

- The Disabled quick filter was added beside Critical and High; the plan names none. Default kept: these three.
- The arrow keys now move between the two views, as in the other shared tab strips; each move is a history entry.
- Owner uses the column's own words, which in seven locales are "responsible" words (Verantwortlich, Responsable, …). Left as they were.

Answers asked for: none.

## Round 2

Points of the independent review of head `f46596a9a3`. Every point held in the code. "Red first" means that the new test was run and failed before the change.

| Point | What changed | Red first |
|---|---|---|
| 1. Search before the names are there | With a search, and a row whose organization has no name yet, the list shows its loading state until the organizations are loaded or have failed. If they failed, the search runs over the other texts, and a line under the bar says that organization names are not available. Without a search the list does not wait. | yes, 3 tests |
| 2. A late answer to a closed question | An answer clears only the question it was asked for, and the busy state belongs to that question. Delete and Disable. | yes, 2 tests |
| 3. Focus when the read after a switch fails | `useSwitchFocus` follows the error and the busy state too, and tries Retry before Clear. After a refused read (403), which takes the bar away, focus goes to the open view's tab. | yes, 2 tests |
| 4. Organization switch and nested groups | AND groups are gone into, and dropped when nothing is left; an "any of" that names an organization goes whole. | yes |
| 5. Recommended strip | It still attaches all of them. When the filter or search hides some, it says how many it attaches and how many of them are hidden. | yes, 3 cases |
| 6. An answer from the organization before | `fetchMonitors` starts no read when the organization is another one by then. This covers the switch, the bulk actions, Delete, the strip and the conversion parts. The "no longer matches the filter" toast is left out in that case. | yes, for the switch and a bulk action |
| 7. An unexpected body | The error state. An error stays until an answer comes; another organization starts without it. | yes for the body (3 cases) and for Retry. The case of another organization was checked by taking the behaviour out |
| 8. A second quick press | One write at a time per row (`useRowWrites.ts`). The switch is disabled until the read after the write is there, so it is never free while it still shows the old value. Other rows stay free. A browser takes focus from a disabled switch, so focus comes back to it afterwards, also when the write is refused. | yes, 2 tests |

### Tests asked for

- "the only row of the last page…" now runs at the narrow width and expects the Filters button. It fails without `monitors-filter-filters` among the fallbacks (checked).
- "holds the list, keeps its chip and says why" asserts the reason shown. All three cases fail without `supports` on the bar (checked).
- Added: an answer that arrives after the filter changed; two switches pressed quickly on the phone cards (red first, because of point 8); a refused read under a filter. The toast and 403 tests passed at once, because the behaviour was there. Each fails when it is taken out (checked).

### Results

On `c366a80549`, the last code commit. `origin/main` had not moved before the push, so nothing was merged in.

| Check | Result |
|---|---|
| `npx vitest run src/components/monitoring src/components/shared src/lib/__tests__ src/lib/i18n src/locales src/components/devices/pageFilterFieldLabels.test.tsx` (apps/web) | 261 files, 4195 passed, 1 todo |
| `pnpm pre-pr`, complete, with the web typecheck | 58 passed, 0 failed, 0 skipped |
| `npx eslint src` (apps/web) | clean |
| `npx vitest run contract` (apps/api; no API file changed) | 287 files, 9511 passed, 3 skipped |

`astro check` was not run stand-alone in this round; the web typecheck in `pnpm pre-pr` was. No GitHub call was refused.

### Not verified

- Seen in Chromium against a mock API at 1366 px: focus while the switch is busy, after a refused write and after a failed read; the wait for the names; the line when they fail. Not seen in a browser: points 2, 4, 5 and 6, and the phone width. Those rest on the tests.
- Not seen with a real API or a real organization switch in the header, in other browsers, with a screen reader, or in a language other than English.
- The new strings (a line about the names, two about the strip) are in all 8 locales, not read by a native speaker.
- No reviewer subagent was run in this round.

### Decisions for the owner

- **A partner-wide monitor switched under A and answered under B:** its read is dropped as asked, so B's list can show the old value until its next read, if B was read before the write landed. Reading B again would close that. Left as the review asked.
- **After Retry succeeds,** focus is on the list's region and not on a row, as in the other shared lists. Unchanged.
- **The strip's sentence** says "hidden by the filter" for a search too, as the toasts do.

## Round 3

**Commit:** `465e00a5b3` on the PR branch.

**What changed.** The box around the filter bar and the line about organization names (`toolbar` in `MonitorsListPage.tsx`) now has `min-w-0 flex-1 basis-3xl`. The box is the item of the list's flex row, and it did not grow.

`basis-3xl` is added to the asked `min-w-0 flex-1`, because the shared bar sizes itself that way (`min-w-0 grow basis-3xl`), and `flex-1` alone left the bar narrow at 1024 and 390 px. Measured in Chromium, width of the bar:

| Window | Row | Before | `min-w-0 flex-1` only | Now |
|---|---|---|---|---|
| 1440 px | 1136 px | 655 px | 1023 px | 1023 px, Columns beside it |
| 1024 px | 720 px | 607 px | 607 px | 720 px, Columns on the next line |
| 390 px | 358 px | 233 px | 245 px | 358 px, Columns on the next line |

The line about missing organization names stands 8 px below the bar at all three widths. Nothing runs over sideways.

**The search hint.** It fits at 390 px now. At 1440 and 1024 px it is still cut: it needs 276 px, and the shared `SearchBox.tsx` gives the search a fixed width from 640 px up (`sm:w-44 xl:w-56`), which leaves 152 or 200 px for the text, however wide the bar is. That is a shared part, so it was left. Either a wider search box there or a shorter hint here would solve it.

**Other pages.** No other page of the shared list wraps its bar like this. The devices list puts the bar straight in the row. `AlertFilterBar.tsx` has a similar box (`space-y-1.5`), but it is not in the list's `toolbar` row.

**Test.** One, in `MonitorsListPage.filterBar.test.tsx`: "the bar with the line below it fills the row…". Seen red first, because the box had only `space-y-2`. jsdom has no layout, so it checks the classes and the order; the widths are from the browser.

| Check | Result |
|---|---|
| `npx vitest run src/components/monitoring src/components/shared/filter src/components/shared/list` (apps/web) | 83 files, 1286 passed |
| `npx eslint src/components/monitoring` | clean |
| `pnpm pre-pr`, complete, with the web typecheck | 58 passed, 0 failed, 0 skipped |

`origin/main` had not moved.

**Not verified.** Seen in Chromium against a mock API, in English only: not with chips in the bar, in a longer language, or in another browser. The API contract suite was not run again (no API file changed). CI results were not looked at.
