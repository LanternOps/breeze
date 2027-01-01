| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | Sensitive data, Findings | F13, rule 6: the search looked only through the loaded page | fixed | `GET /sensitive-data/report?search=`; the words are in the address as `q` |
| 2a | Sensitive data, Findings | rules 1 and 13: table drawn by hand | fixed; sorting needs the API | the route has one order (last seen first), so no column offers one |
| 2b | Sensitive data, Scans | rules 1 and 13: table drawn by hand | fixed; sorting needs the API | the route has one order (newest first) and a limit; the note on the newest scans stays |
| 2c | Sensitive data, Policies | rules 1 and 13: table drawn by hand | fixed | the route returns every policy, so name, schedule and active can be sorted |
| 3 | Sensitive data, Findings | the choice of rows for a removal | fixed (rule kept, now pinned by tests) | search, filter, page and page size drop the choice; the dialog file is not changed |
| 4 | Sensitive data, all tabs | rule 3: address, Back, reload, one layer | fixed (kept in the new lists) | also guarded now: a scan never opens over the New Scan or the Connect dialog |

No finding was fixed already on `main`.

## State

- Branch `fix/sensitive-data-lists`, pushed, `origin/main` merged before the last push. Four commits came to `main` after it; none touches this page, the shared list or its texts.
- Pull request: none, on purpose. The brief says that the orchestrator opens it.

What was asked for, and where it stands:

1. Search on the server: done. It waits for a pause in typing, goes back to page 1, drops a late answer, and keeps the words in the address beside the filters.
2. Three tables on the shared `ObjectList`: done, with column chooser, widths, arrow keys, phone cards and a remembered page size.
3. The choice for a removal: the rule is kept, and its test was written first.
4. Tab, filters, page and drawer in the address: kept.

## How the page looks with an older server

An older server ignores `search`. The list then shows all findings, the word stays in the box and the total does not change. Nothing says that the search had no effect. "Select all" ticks the rows on screen, as always, so nothing is chosen that the person does not see.

## Deviations

- The brief speaks of "the newest 50" on Scans. The page reads and says 200 today. That stays as it is.
- No finding opens a drawer today, and none was added. Only a scan has one.
- The first page size is 50 (the default of the shared list). Findings used 25 before.
- Three tests in `components/security` and two baselines in `lib/__tests__/baselines` changed, because they named the old tables. The baselines only got shorter.
- The button texts "Accept" and "FP" are now "Accept Risk" and "Mark False Positive". False positive is in the row's menu.
- Policies: a person without `devices:write` sees no New Policy, Edit or Delete, and reads why. A person who may not start scans reads in the form why a policy with a schedule cannot be saved while it is on.
- The list hides its pager when a page could not be read, so Findings then offers its own "First page" button.

## Release note

On the Sensitive data page, the search on Findings now looks through the file paths and devices of all findings, not only the page on screen. Findings, Scans and Policies have a column chooser, a page size that is remembered, and cards on a phone.

## Decisions for the owner

- Should `GET /sensitive-data/report` and `GET /sensitive-data/scans` take an order? Until then these two lists offer none.
- Should Scans offer an order while fewer scans exist than the limit? All rows are on hand then. Left out, because the offer would vanish as the list grows.
- Edit stays offered on a running policy to a person who may not start scans, since they can save it switched off. The form explains the rest.
- The dialog for a new policy was not moved to another kind of layer.

## Sentence for `features/sensitive-data.mdx`

The row **Findings** of the table says: "The search box looks only through the file paths of the page on screen." That is wrong now. Replace it with: "The search box looks through the file paths and devices of all findings."

No other page of the docs names a control that was renamed.

## Look at this in a browser

1. `/sensitive-data#findings`: type a part of a path. The list goes to page 1, and the address has `q=`. Reload: word, filters and page size are still there.
2. Same tab: type a word that nothing has. The text names the word and what was searched. Press "Clear search and filters": it must not say "no findings" before the answer is there.
3. Same tab: tick two rows, then change the page, a filter, the search or the page size. The bar with Remediate goes away each time. Tick again, open Remediate, close it: the ticks are still there.
4. `/sensitive-data#scans`, page 2: open a scan, press Back, reload. The page stays. The note on the newest scans shows when the limit is reached.
5. `/sensitive-data#policies`: sort by name, switch a policy, and delete one from its menu. The question names the policy.
6. All three at 390 px: cards, with the actions at the bottom of each.

## What the next waves must know

- `ObjectList` follows `hashchange` only for its page. To change `page` from outside, write `window.location.hash`; `replaceUrl` does not move the list.
- While a new answer is on its way, `ObjectList` still shows the empty state of the last one. A page whose empty text makes a claim has to check that the answer is of the current search, as `useFindingsSource` does with `current`.
- A column file that gets `t` as a property fails `keyUsage.test.ts`. Call `useTranslation('<namespace>')` in the file.

## Review

Review run: in-session reviewer subagent. It found no way to send a file for removal whose row is not on screen. Seven findings: five fixed, one not a fault, one left.

1. Ticks made again would be dropped when the dialog is closed: **not a fault**. The shared list does not act that way, and the test for it passes on the code before the review too. The test stays as a guard.
2. The empty state spoke of a new search before its answer: fixed, with tests.
3. The policy form could be filled in and then be refused: fixed, with a test.
4. "First page" was missing after going back from a page that had not answered: fixed, with a test.
5. Following an address that changes filter and page together goes to page 1: **left**. The reset is in the shared list, which is not part of this work. A filter chosen on the page is not affected.
6. A scan could open beside the Connect dialog: fixed, without a test of its own.
7. French and German button texts: fixed.

Two weak tests were made strict.

## Seen red

- The new tests against the old components: 23 failed, 10 passed (33). They failed for the missing server search, pager, page size, column chooser and arrow keys. Of the nine tests for the choice of rows, eight passed on the old list too, which shows that the rule is the same as before; the ninth needs the new page size control.
- Each part of the rule taken out of the new code in turn: no drop on page and size, 2 failed; no drop of rows that left the list, 2 failed; both, 6 failed; no drop on a filter, 1 failed.
- The tests added after the review, run against the code before it: the two on the empty state, "First page" after going back, and the policy form failed (4). They were written together with their fixes, and this run came afterwards. The one on ticks made again passed.
- `keyUsage.test.ts` failed once on the new column file (see "What the next waves must know") and passes now.

## Checks

| Check | Result |
|---|---|
| `src/components/sensitiveData`, `src/components/security`, `src/components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, and every web test that reads the source from disk (200 of 200 files) | 443 of 443 files, 8402 tests passed, 1 todo |
| `pnpm pre-pr`, complete, on the last commit (ESLint and `astro check` of the web app are part of it) | 61 passed, 0 failed, 0 skipped |

## Not verified

- No real server: the browser look used made-up answers in a local dev server, at 390, 1024 and 1280 px. Nothing pushed the page sideways, and the row actions were in view. It was done before the changes that followed the review, which touch no layout except one line of text in the policy form and the "New Policy" button.
- On the first cold start of the dev server React once reported a mismatch between server and browser markup. It did not come back in two later runs. The cause is not known, nor whether this page or its frame caused it.
- A real removal of files, and the page against an older server.
- Playwright specs: none uses a control of this page, none was run.
- The whole web suite is left to CI. No API check ran, since nothing changed there.

Refused calls: none.

## Pull request text

fix(web): the lists of the Sensitive data page search all findings and use the shared list

```
## Summary

- The search on Findings asks the server (`GET /sensitive-data/report?search=`), so it looks through the paths and devices of all findings, not only the page on screen. The words stay in the address.
- Findings, Scans and Policies are drawn by the shared `ObjectList`: column chooser, widths, arrow keys, phone cards, and a page size that is remembered.
- The choice of rows for a removal is still dropped when the search, a filter, the page or the page size changes. Tests pin this now. The removal dialog is not changed.

## Linked Issues

Refs #14971, #14905

Shipped: the lists of the Sensitive data page. Not shipped: an order for Findings and Scans, which needs the API.

## Merge Danger

**Door:** two-way

**Blast radius:** the Sensitive data page

## Type of Change

- [x] Bug fix

## Lists and layers (`docs/agents/ui-coherence.md`, section 6)

- Page type: list page with tabs.
- Shared parts: `ObjectList`, `SearchBox`, `FilterSelect`, `Switch`, `ReadRegion`.
- Written by hand: 0 added; 3 tables and 1 search box removed.
- New nouns: none.

## Testing

- [x] Added new tests
- [x] Manual testing: a local dev server with made-up answers, at 390, 1024 and 1280 px

| Check | Result |
|---|---|
| `src/components/sensitiveData`, `src/components/security`, `src/components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, and every web test that reads the source from disk (200 of 200 files) | 443 of 443 files, 8402 tests passed, 1 todo |
| `pnpm pre-pr`, complete, on the last commit (ESLint and `astro check` of the web app are part of it) | 61 passed, 0 failed, 0 skipped |

The new tests against the old components: 23 failed, 10 passed.

### Not verified

- A real server, a real removal, and an older server that ignores `search` (it then shows all findings with the word still in the box).
- The whole web suite is left to CI. No Playwright spec uses these controls, and none was run.
- Following an address that changes a filter and the page together goes to page 1.
- `features/sensitive-data.mdx` still says that the search looks only through the page on screen.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] States the page type, the shared parts it uses, and the count of hand-written parts

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXEjrtJzyWwqN9i9pg9
```

## Round 2

Branch `fix/sensitive-data-lists`, one commit more. `main` was not merged, and there is no pull request.

| Point | What changed | Seen red |
|---|---|---|
| New policy without partner-wide rights | Asks the same question as `usePolicyAccess`. "All organizations" is not offered. The form has the shared organization field, set to the organization in the switcher; with none there, Save waits, says why and moves to the field. The request names the organization. Someone with the right sees the form as before. | 3 tests failed on the old code: "All organizations" was offered, and there was no organization field |
| The Active switch | One change for a double click. The switch stays off limits until the list was read again or the change failed, because until then the row shows the old state. Other rows stay usable. | 1 test failed: two requests in place of one. With the wait for the new list taken out, it fails again |
| Only spaces in the search | The trimmed text decides. An empty list then says why there are no findings; with a filter set it still says that nothing matches. | 1 test failed: the real reason was not shown |
| Empty Policies and Scans | Without the permission the text is only "No policies yet." or "No scans yet." No such text existed, so there are two new ones in 8 locales. | 2 tests failed: the text asked to create one |
| Tests put back | Findings: a page that fails with a 500 or a network error takes the rows away, stays page 2, never says "none", and keeps "First page". Scans and Policies read everything at once, so there the tests are: a second page stays, with its rows and a notice, when reading again fails with a 500 or a network error. | These passed at once, since the behaviour was there. With it taken out of the code, all 6 failed, and the older "First page" test too |

Covered before, so not added again: the first read that fails, for all three lists (`readStates.test.tsx`), and a page that is gone, for Findings (`FindingsTab.test.tsx`).

New files: `PolicyOrganization.tsx`, `policyForm.test.tsx`. One more new text, in 8 locales: "Choose the organization this policy is for."

### Checks of round 2

| Check | Result |
|---|---|
| `src/components/sensitiveData` (19 files), `src/components/security` (85 files), every web test that reads the source from disk (200 of 200 files), `src/lib/i18n`, `src/locales` | 312 of 312 files, 6668 tests passed, 1 todo |
| `astro check` (the web type check) | 6637 files, 0 errors, 0 warnings |
| ESLint on `src/components/sensitiveData` | no findings |

`keyUsage.test.ts` failed once on the way, on how a new text was chosen in the code. That is corrected.

Not run in this round: `pnpm pre-pr`, a browser, a real server, the whole web suite. No second reviewer was started. The text under "Pull request text" describes round 1; its numbers are of round 1 too.

### Seen on the way, not changed

- Someone who **may** manage partner-wide policies, with all organizations in view, can choose "This organization only". No organization is named then, so the server refuses when there are several. The new organization field would fit there too.
- The empty text of Findings still says "Start a scan" to a person who may not start one.
