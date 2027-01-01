# Handoff: people and access lists

Branch `fix/people-and-access-lists`, on top of `origin/fix/shared-parts-joined-5`. No pull request was opened, as asked; its title and text are below.

## Findings

| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | Users (`/settings/users` and an organization's Users tab) | list 1, the shared list | fixed | Both mounts. Each keeps its own columns and order. `UsersPage.tsx` changed only where the list is mounted and where it reads the linked user. |
| 2 | Portal users of an organization | list 2, the shared list | fixed | Invite, disable, enable, remove, resend and Microsoft access as before. |
| 3 | API keys | list 3, pages on the server, own pager | fixed | Search, status, order and page are asked from the server. Status, last use and expiry are on the phone card. |
| 4 | Connected apps | list 4, the shared list | fixed | Revoke stays the one button of a row. |
| 5 | Variables | list 5, the shared list | fixed | A secret says "Secret" and shows a mask. The value column has no order, and the search does not look at values. |

None of the five was on the shared list already. All five fit it, so no table was kept.

## What to look at in a browser (390 and 1280 px)

1. `/settings/users` with more than 50 people: order by name, go to page 2, reload, press Back. Then open `/settings/users#<id>` of a person on page 2: their page opens and their row is marked and in view. Follow the same link again: the row is shown again.
2. An organization, tab Users (`/organizations/<id>#users`): the same list, with its own saved columns. Look at the row menu as a person who may not change users.
3. An organization, tab Portal: one person invited, one active, one disabled. Each row has one button and a menu. Search by email. `#portal` in the address opens this tab.
4. `/settings/api-keys` with more than 25 keys, one revoked and one expired: the status chips, the search (the address must not show its text), page 2. At 390 px a card shows status, last use and expiry. Revoke one: the row turns to Revoked and the page stays. Create one: the key is shown once, in the same window as before.
5. `/settings/api-keys` with all organizations in view: the organization column is there.
6. `/settings/connected-apps` with two apps of the same name and, as an administrator, with apps of several people: the column with people, the search by person, Revoke on page 2.
7. `/settings/variables` with an organization chosen: one secret, one plain value, one variable for all organizations that the organization replaces. Scope chips, search, edit, delete. Then choose all organizations: no scope chips and the note about organization variables.
8. Every list at 390 px: nothing moves sideways, and the button and menu of each card are in view.

## Decisions for the owner

1. **The search of API keys and of variables is not in the address.** It can be the first characters of a key or a pasted secret. A reload therefore clears it. Recommendation: keep.
2. **Portal users and connected apps got a search.** The shared list brings it and both lists are read whole. Recommendation: keep.
3. **The status of API keys is a row of chips instead of a select.** Recommendation: keep, it is what the other lists do.
4. **A third click on a column header no longer restores the order of the server**; it goes up and down, as in every shared list. Recommendation: keep.
5. **Names of API keys, apps and variables are not links**, as before; the button beside them opens the key or the editor. Recommendation: make the name of a key and of a variable open it, in a later change.
6. **The users list no longer says "n of m users"**; its pager says it. Recommendation: keep.
7. **The mark for the linked user** (`aria-current`) is on the name now, not on the whole row, because the shared list takes no attribute for a row. Recommendation: see the next section.

## What the shared list lacks

- `ObjectAction` has no link form. An action that opens a page cannot be opened in a new tab. Line to add to `ObjectAction`: `href?: (row: Row) => string;`, passed by `RowActions` to the menu item.
- `ObjectAction.run` is given ids only, so a list with pages on the server has to remember its rows. Line to add: a second argument `rows: readonly Row[]`.
- No attribute for a row: `getRowProps?: (row: Row) => { 'aria-current'?: 'true' };`, spread on the `tr` and on the card.
- When a filter is cleared on a server list that is empty, the empty state is drawn until the answer comes. `ApiKeyList` shows the loading state there itself (`narrowed`).

## Release note

The lists of users, portal users, API keys, connected apps and variables now work like the other lists: choose columns, order and page size, search, and read them as cards on a phone. Orders and pages are kept in the link, and older links still open.

## Pull request text

feat(web): users, portal users, API keys, connected apps and variables use the shared list

````markdown
## What

Five settings lists now use the shared list (`ObjectList` with `FilterBar`): column chooser, sort, pages, page size, a menu on each row, cards on a phone and the five states.

- **Users**, on `/settings/users` and on the Users tab of an organization. A link to a person opens the page that holds them, marks the row and brings it into view, also when it is followed a second time.
- **Portal users** of an organization. One button a row, the rest in the menu. New: search by name or email.
- **API keys.** Search, status, order and pages are asked from the server. Status, last use and expiry stay in view on a phone. A revoked key shows its new state at once, and the page and the order stay.
- **Connected apps.** New: search by app or person. Revoke stays the one button of a row.
- **Variables.** The scope is a filter in the address. A secret says that it is one and shows a mask; the value column has no order and is not searched.

The search text of API keys and variables stays out of the address. Older links with `sort=-app`, `scope=partner`, `#portal` or `#<user id>` still open.

## Settings checklist (rule 9)

No setting is added, moved or removed.

## Evidence

- New tests were seen failing on the old code first.
- Settings, organizations, `components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales` and every web test that reads the source from disk: 681 files of 681 passed (12,356 tests passed, 1 todo)
- `astro check`: 0 errors, 0 warnings
- `pnpm pre-pr`: 67 passed, 0 failed, 0 skipped
- Review run: in-session reviewer subagent

## Not verified

- Not looked at in a browser; the layout at 390, 1024 and 1280 px is covered by component tests only.
- Playwright was not run. No spec uses a control that changed.
- The whole web suite and the whole API unit suite are left to CI.

Refs #15009, #14905

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXGaZbQVR4AbV1Mn9Pv
````

## Review

Review run: in-session reviewer subagent, over `git diff origin/fix/shared-parts-joined-5...HEAD`. Seven findings:

| review finding | result |
|---|---|
| Three list ids had a capital letter, which the account's preferences refuse | fixed (`listIdPattern.test.ts` guards it) |
| The delete question of a variable used a removed text key | fixed, with a test on the button's text |
| The same user link followed again left the user's page | fixed, with a test |
| Three stale lines in the baseline of humanized keys | removed |
| An unknown order in an API keys link ended in an error | fixed, with a test |
| A list asked for before a save could bring an old tool-list mode back | fixed, with a test |
| `aria-current` is on the name, not the row | left, needs the shared list (see above) |

The reviewer read the five list commits. The two commits after them (`fix(web): review of…`, `refactor(web): the filters…`) had no second review.

## Checks

| check | result |
|---|---|
| baseline on the old code, before any change | 19 files, 398 tests passed |
| scoped web tests on the last commit | 681 files of 681 passed (12,356 tests passed, 1 todo) |
| `astro check` | 0 errors, 0 warnings |
| `pnpm pre-pr`, after the last code change | 67 passed, 0 failed, 0 skipped (typechecks of API, web, docs and shared included) |
| docs search | no text is wrong now; nothing changed |
| Playwright specs | no spec uses a changed control; not run |
| API tests, contract tests, integration tests | not run: nothing under `apps/api` or `packages/` changed |

**Seen red first:** users 23 tests, portal users 9, API keys 6, connected apps 5, variables 3, review fixes 4. In the first full scoped run two guards failed: the count of words that are the same in Spanish and English ("variables"), and the list of filter field factories. The first was raised by one with a reason; for the second both lists now have a listed factory.

**Refused calls:** none.

## Not verified

- No browser was used: layout, focus and scrolling on a real page are untested (see the list above).
- Playwright, the whole web suite and the API suites were not run.
- The branch was not merged with `main`.
