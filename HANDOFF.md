# Handoff: wave F4e (#14894), the flows list on the shared filter bar

- PR: #15325, https://github.com/LanternOps/breeze/pull/15325
- Branch: `feature/14884-shared-ui-parts/wave-14894`, head `9d10112eba` (round 1 ended at `03d8da014a`), base `main`
- The premise held. The PR is not merged and the issue is not closed.

## Release note

Flows can be filtered by status

## The page before and after

| | Before | After |
|---|---|---|
| Fields offered | none | Status, with "is" and one value |
| Quick filters | none | Draft, Enabled, Paused, Disabled. Pressing one replaces the other. |
| Chips | none | one chip for the status, and Clear |
| Search, Advanced | none | none |

## Link forms

Tests are in `apps/web/src/components/flows/FlowsPage.filterBar.test.tsx`.

| Link | Result | Test |
|---|---|---|
| `/flows` | every flow | "the plain address reads every flow" |
| page and page size | as before | "a page and a page size are read as before" |
| 200 rows a page | two requests of 100, or one when there are no more rows | "200 rows a page are …" (2) |
| status is draft, enabled, paused, disabled | one request with that status | "status is … is the first request, with its chip" (4) |
| two statuses in one condition, "is not", a status there is not, another field | held, shown with the reason | one case each in the test of refused links |
| two statuses joined with AND | held | "two statuses joined with AND hold the list too" |
| a value that cannot be read | held until cleared | "a filter that cannot be read holds the list until it is cleared" |
| one link after another, the same one twice | each is read | "one link after another, and the same one twice" |

No older link form exists: the web app, docs, API and end-to-end tests only use the plain `/flows`.

## Review

Review run: in-session reviewer subagent. Fixed: 200 rows a page, questions that a late answer could touch, and a weak organization switch test. Left: a late answer to a closed enable dialog clears newer ticks (as before); `q`, `group` and `class` in a link are ignored but count as a filter (nothing makes such a link). The fixes had no second review.

## Checks of round 1, on `03d8da014a`

| Check | Result |
|---|---|
| Named web suites (flows, shared, field labels, `lib/__tests__`, `lib/i18n`, `locales`) | 244 files, 4158 passed, 1 todo |
| `eslint src` (web) | passed |
| `astro check` | 0 errors, 0 warnings, 483 hints |
| `npx vitest run contract` (API) | 287 files, 9511 passed, 3 skipped |
| `pnpm pre-pr`, complete | 57 passed, 0 failed, 0 skipped |

A first `pre-pr.py` was started by mistake and broke off while the contract tests ran. The contract tests passed all the same, and the `pre-pr` in the table is a later, complete run.

## Seen red

- With the three source files of `main`: 36 of the 38 bar tests written by then failed. The two that passed are the links that did not change.
- Before their fixes: 200 rows a page, the late answer, closing while the request runs.
- By breaking one part at a time: the older answer guard, the focus hook, and the three parts of the enable question. Each time the matching test failed.
- Not seen red: "200 rows a page are one request when there are no more than 100", and the read that was added to the organization switch test.

## Refused calls

None.

## Not verified

- Nothing was seen in a browser: not the bar, the chips, the focus or the 375 px layout.
- No Playwright spec was run. No spec uses a control that was removed.
- The translations of the three new strings were not checked by native speakers.
- The whole web suite and the whole API unit suite are left to CI. Integration suites were not run (web only change).
- CI results were not looked at.

## For the next wave

- To read a list again after an action, put a counter in the query object instead of remounting by key: the bar and the page stay. `selectionKey` with the same counter clears the ticks.
- Do not pass the abort signal to `fetchWithAuth` without a timeout of your own: its default timeout only applies when there is no signal. Check `signal.aborted` after the answer.
- `useListFocus` (flows folder) keeps the focus in the list when the bulk bar or the table goes. It can move to `shared/` when a second page needs it.
- `ObjectList` offers 200 rows a page. Check what the endpoint of the next page answers at most.
- `ObjectList` draws a 403 alone, without the toolbar.

## Decisions for the owner

1. The bar is not shown on a 403, because of the rule in `ObjectList`. Left as it is.
2. Four quick filters were added, one for each status, so that a status takes one press.
3. "Status is any of" with a single value is refused, like every form other than "is".
4. A page of 200 rows is read in two requests. The other way is a higher limit in the API, which was outside this wave.

## Round 2

Head `9d10112eba`. All four points held in the code. `main` had not moved, so there was nothing to merge. Decisions 1 to 4 are unchanged.

### 1. A question about a row of the filter before

- When the first rows of another status are shown, open questions close. They also close when that read fails, because the error takes the old rows away too.
- A question whose request is running stays. If it was asked before the filter changed, it also stays with its refusal after the answer, until it is closed or the filter changes again. Otherwise a refusal that is only written in the dialog would be gone before it is read.
- The Disable question names the flow when it is about one: `Disable "Name"` (new string `flows:disable.titleNamed`, 8 locales). The question on the flow's record keeps its text.
- Red first: yes, for the new rows, the failed read and the name.

### 2. A page of 200 that lacks a row

- When fewer rows came than the total says, the page is read once more, once only.
- Also when the second answer has a smaller total. With more than 200 flows, a deletion among the first hundred leaves the page full, so the count alone does not show the missing row.
- `signal.aborted` is checked before every request after the first.
- Red first: yes, for the moved flow, the deleted flow, "once only" and the filter that was left.

### 3. Focus

- `useListFocus` looks two animation frames after a change. One was not enough: the closing dialog gives the focus back in an effect that can run after the first frame, and the test still saw the focus move twice.
- It uses `preventScroll`, ends on a wheel or touch scroll too, and takes nothing while a modal question is open.
- Red first: yes.

### 4. Tests

These describe behaviour that was already right, so they passed at first. Each was then seen to fail with that behaviour broken.

| Test | The break that it caught |
|---|---|
| Delete draft and bulk Enable questions close on a filter change | each one left out of the closing |
| the second request of a 200 page fails: error for the whole page | the failure swallowed |
| a row in both answers is shown once | rows not matched by id |
| a bulk question whose request runs while the filter changes stays, then closes | the running request ignored |
| the watch ends on a pointer or key press | the two events left out; the waiting frame not cancelled |
| Disable, bulk Enable and Delete draft questions cannot be closed while their request runs | each guard removed in turn |
| a 409 with the enable question open keeps the focus in it | the list takes focus from anything |

The dialog that enables one flow can still be cancelled while its request runs, as on the flow's record. Its late answer does not touch another question (round 1). "The enable question cannot be closed" was read as the bulk one.

### Checks, on `9d10112eba`

| Check | Result |
|---|---|
| Named web suites | 245 files, 4182 passed, 1 todo |
| `eslint src` (web) | passed |
| `astro check` | 0 errors, 0 warnings, 483 hints |
| `npx vitest run contract` (API) | 287 files, 9511 passed, 3 skipped |
| `pnpm pre-pr`, complete, after the last code change | 57 passed, 0 failed, 0 skipped |

Refused calls: none.

### Not verified

- Still nothing seen in a browser. That matters most for point 3: the order of frames and effects and the scrolling were only tested in jsdom, which has no layout.
- No reviewer read the changes of round 2.
- The new string was not checked by native speakers.
- No Playwright spec and no integration suite was run; the whole web and API unit suites are left to CI, whose results were not looked at.
