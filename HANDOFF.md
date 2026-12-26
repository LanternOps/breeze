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
