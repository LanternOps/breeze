# Handoff: scripts and job runs

Branch `fix/scripts-and-runs-rest`, started from `origin/fix/shared-parts-joined-23` at `4324d8bbff`. Three commits: `1061199d82`, `22bff8ccd4`, `7afab89251`. No PR, by instruction.

All seven findings were still there in the base. None was fixed already.

| # | page | finding | result | note |
|---|---|---|---|---|
| R1 | Script page (`ScriptEditPage`), stored script | owner picker: "A specific organization" with none chosen was saved as it was, and the page said "saved" | fixed | It is sent, the server refuses it, the page says what is missing and not "saved". The message stands beside Save, **not at the picker**: see "Lines for files that are not mine". |
| R1 | Script page, script created on this page | owner picker: the stored organization fills an empty picker | fixed | Only here. An owner that did not change is not sent. |
| R1 | Script page, new script (`/scripts/new`) | owner picker: no organization chosen and none in the header showed the server's own text, with a field name | fixed | Found in review. Same message as above. |
| R2 | Script page | focus after Delete is confirmed, and at Undo | fixed | Delete stays focusable (`aria-disabled`, guarded). Undo and a failed delete bring the focus back, unless the person is somewhere else by then. |
| R3 | Run history of an automation, and of a configuration policy (`useRunHistory.ts`, one hook for both) | a cancelled run stopped being read while devices were still being stopped | fixed | Same 4 s pause as a running one; stops when the run has its end. Tested for an automation; the policy source uses the same code and has no test of its own for this. |
| R4 | Run history (`AutomationRunHistory.tsx`) | the notice about what could not be stopped went away with its row | fixed | Above the list, names the run by its start time, has a Close button, gives way to the next cancelled run. |
| R5 | Script runs (`ScriptExecutionsPage`) | "Scripts" lost filter, order and page of the list | fixed | Breadcrumb, and the link of a script that cannot be opened. |
| R5 | Script proposal (`ScriptProposalDetail`) | the same | fixed | Breadcrumb, and the link of a proposal that is gone. |
| R6 | Security trends (`TrendsPage`) | score colour had its own limits | fixed | `scoreBand(…)`. 79.6 is shown as 80 and is now green, as on the other pages. |
| R7 | Scripts, empty page (`ScriptsPage`) | no way to the library; nothing useful for a person who may not add | fixed | Library first, "Create script" second; everybody else is told to ask an administrator. |

## What was asked for, and where it stands

- R1 to R7, test first: done; R1 with the rest named at the end.
- Web only, only the files named as mine: kept.
- Keys in all eight languages: done.
- Branch pushed: done. Pull request: no PR, by instruction.
- `pnpm pre-pr` after the last code change: done on `7afab89251`: 69 passed, 0 failed, 0 skipped.
- Merge of `origin/main`: not done, by instruction.

## Pull request text

Title:

```
fix(web): the way back to scripts, the owner of a script, and what a cancelled run stopped
```

Body:

````
## Summary

- A script is saved with the owner its picker says. "A specific organization" with none chosen is refused and says what is missing; the page no longer says "saved".
- A cancelled automation run is read until its last device is finished. What could not be stopped is told above the list, with the run it is about, until it is closed.
- "Scripts" on the run history and the proposal page leads back to the list with its filter, order and page. Focus is kept after Delete and after Undo. The empty Scripts page offers the library first. The score on Security trends has the colour it has on the other pages.

## Linked Issues

Refs #14905

The message about a missing organization stands beside Save and not yet at the picker itself.

## Merge Danger

**Door:** two-way

**Blast radius:** script pages, automation run history, one score card

## Type of Change

- [x] Bug fix
- [ ] New feature
- [ ] Refactor (no behavior change)
- [ ] Documentation
- [ ] CI / build / tooling
- [ ] Other

## Testing

- [ ] Existing tests pass (`pnpm test` / `make test`): a wide selection ran, not the whole suite (below)
- [x] Added new tests
- [ ] Manual testing

- `vitest run` on 564 web test files (the scripts, automations, security and nearby folders, and the tests that read source files): 563 files passed, 1 failed; 11070 tests passed, 1 failed, 1 todo.
- The one failure, `ScriptList.filterBar.test.tsx`, "leaves a question asked meanwhile about other rows open", is on the base too: alone 3 of 3 runs fail there, 4 of 4 here. It waits 5 s for a request that is sent after the 5 s in which a delete can be undone. This PR does not change it.
- `eslint` on the scripts, automations, security and locales folders: passed. `astro check`: 0 errors, 0 warnings.
- `pnpm pre-pr`: 69 passed, 0 failed, 0 skipped.

Not verified:
- Nothing was looked at in a browser, and no screen reader was used.
- No Playwright test ran.
- No run against a real API: the answers in the tests are mocks.
- The seven translations besides English were not read by a native speaker.

Left to CI: the whole web unit suite, all API, shared and agent suites, the integration and contract suites, E2E.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included
- [ ] Settings statement: does not apply
- [x] UI coherence statement: below
- [ ] Table for an operation on several devices: does not apply

UI coherence (`docs/agents/ui-coherence.md`, section 6): no new page, list, table, filter, tab strip or overlay. The empty Scripts page (a list page) now uses the shared `EmptyState` in place of its own markup; the links back use `useListAddress`; the score uses `scoreBand`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0. New nouns in the copy: none.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MkooUCzppFsfqzu3jr
````

## Release note

A cancelled automation run now keeps updating until its last device has finished, and Breeze keeps telling you what it could not stop until you close the message. Saving a script for "A specific organization" without choosing one now says what is missing, and "Scripts" takes you back to the list as you left it.

## Decisions for the owner

1. **A cancelled run that never gets its end is read every 4 s while its window is open.** The end of the run is the only signal the page has. Recommend: keep it; a time limit would bring back the old fault for slow devices.
2. **The run in the notice is named by its start time**, because runs have no name. Recommend: keep it.
3. **The button on the empty page is called "Import from Library"**, as in the page header and the docs, not "Import from the library". Recommend: keep one name.
4. **The empty page says nothing about an administrator until the permissions are known.** Recommend: keep it; the sentence could be untrue for a moment.
5. **A failed delete also returns the focus to Delete**, but only when it is nowhere, and without scrolling. Recommend: keep it.

## Deviations from the brief

- R1: the message is beside Save, not at the picker. `ScriptForm.tsx` is not in the list of my files.
- R1 also covers the page for a new script, which the finding did not name.
- One existing assertion changed: Delete is `aria-disabled` and no longer `disabled` while a delete waits. That is the fix of R2.
- Two mistakes of mine with the heavy commands. I had meant to stop a first wide test run, and a part of it went on. `pre-pr.py --help` does not print help but starts a real run. So up to three heavy runs went side by side for some minutes, against the rule. I ended both strays, and only my own processes. Their output counts for nothing here; every check reported below ran alone, after that.

## Lines for files that are not mine

`apps/web/src/components/scripts/ScriptForm.tsx`, for the rest of R1. A new prop, and the select at `id="script-org"`:

```tsx
/** What the server said about the owner; shown at the picker. */
ownerError?: string;
```

```tsx
<select
  id="script-org"
  aria-invalid={ownerError ? true : undefined}
  aria-describedby={ownerError ? 'script-org-error' : undefined}
  …
/>
{ownerError && (
  <p id="script-org-error" role="alert" className="text-xs text-destructive">{ownerError}</p>
)}
```

`ScriptEditPage` then passes the `noOwner` text there instead of beside Save, and the select gets the focus. These lines were not run.

`apps/web/src/components/scripts/ScriptList.filterBar.test.tsx`, line 313, for the failure that the base has:

```ts
await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1), { timeout: 8_000 });
```

Tried here and put back: 43 passed, two runs of two.

`components/shared/record/RecordState.tsx`, lines 138 and 169: the links back are plain `<a>`. They work for the pages here, because the path differs. A page whose own path is the list's would need `claimSamePageHashClick`.

## To look at in a browser

1. **R1, stored script.** As a person of the partner who may edit scripts for all organizations, with two organizations. Open a stored script, choose "A specific organization", choose none, save. Expect the message beside Save, and no "saved".
2. **R1, script made on this page.** Choose one organization in the header, open `/scripts/new`, keep the owner empty, save, then change the text and save again. Expect it to stay with that organization.
3. **R2.** By keyboard only: Delete, confirm, then look where the focus is; then Undo in the message. Expect it on Delete both times.
4. **R3.** An automation with a script that runs for some minutes on two online devices. Run it, open the run history, cancel. Expect the numbers to move on without closing the window, and the requests to end once both devices are finished.
5. **R4.** An automation with an action that cannot be stopped once it was sent. Cancel its run, then set the filter so that the run is gone. Expect the notice above the list, with the start time. Close it. Repeat with two runs: the second notice replaces the first. Look at the contrast in dark mode.
6. **R5.** In Scripts set a filter, an order and page 2. Open a script, then its runs, and click "Scripts". The same from a script proposal. Expect the list as it was.
7. **R6.** An organization with a score just under 80 or 60. Compare the colour on Security trends with the Security overview.
8. **R7.** An organization without scripts, once as a person who may add scripts and once as one who may only read. Also at the width of a phone.

## For the next waves

- A run is "cancelled" from the request on; `completedAt` is set only when the last device is finished. Whoever shows runs should ask for both.
- `ScriptEditPage` knows with `created` whether the script was made on this page. Only then may a stored owner fill an empty picker.
- `uncancellableActions_*` in `scripts.json` now needs `date` besides `count`.
- A test that waits for a delete with Undo has to wait longer than `UNDO_MS` (5 s); the default wait is exactly as long.
- The app does not call `scrollIntoView`; `scrollWithinNearest` is the shared way.
- `python3 scripts/dev/pre-pr.py --help` starts a real run.

## Review

Review run: in-session reviewer subagent

One round, read-only. No high finding.
- Medium: a new script without an organization showed the server's own text. Fixed, with a test seen red.
- Medium: no test for a real change of owner. Added: one organization to another, and to all organizations.
- Low: a failed delete could scroll the page; no test for the focus after it; the test for unknown permissions was weak; the scroll to the notice had no test. All done.
- No defect found in R3, R5, R6 and the translations.

The fixes made after the review, and the change to `scrollWithinNearest`, were not reviewed again.

## Checks

All on `7afab89251`, the last code change, one after another.

| check | result |
|---|---|
| `vitest run`, 564 web test files | 563 files passed, 1 failed; 11070 tests passed, 1 failed, 1 todo |
| `eslint` on `components/scripts`, `components/automations`, `components/security`, `locales` | passed |
| `astro check` | 0 errors, 0 warnings, 513 hints |
| `pnpm pre-pr` | 69 passed, 0 failed, 0 skipped |

**Test files run:** 564 of 3525 in `apps/web`.

**The one failure is in the base.** `ScriptList.filterBar.test.tsx`, "leaves a question asked meanwhile about other rows open". Alone it failed 4 of 4 times on this branch and 3 of 3 times on `4324d8bbff`. In the wide run before this one it passed. The test waits up to 5000 ms for a request that is sent only after the 5000 ms of `UNDO_MS`, so it is a race. **CI may be red because of it.** The line that would fix it is under "Lines for files that are not mine".

**An earlier wide run** on `22bff8ccd4` found a fault of mine: the notice called `scrollIntoView`, which `no-direct-scroll-into-view.test.ts` forbids. It now uses `scrollWithinNearest` (`7afab89251`).

**Seen red.** The seven changed test files before the fixes: 22 failed, 177 passed of 199. 19 failures were on the new behaviour; 3 were others in `ScriptEditPage.actions`, which a failed test had left a waiting delete for, and they went with the fix. The test for a new script without an organization: 1 failed, 45 passed before its fix. The scroll to the notice: 1 failed, 21 passed with the effect taken out. The tests added after the review for a changed owner pass on code that was already there; they were not seen red.

**Refused calls:** none.

**Not verified:** nothing in a browser, no screen reader, no Playwright, no real API, no native reader for the translations. The wide test run is not green: one failure that the base has too (see Checks).

**Left to CI:** the whole web unit suite, all API, shared and agent suites, the integration and contract suites, E2E.

## Point by point

- R1: **open**: the message about a missing organization stands beside Save and not at the picker, which needs `ScriptForm.tsx`.
- R2: **closed**
- R3: **closed**
- R4: **closed**
- R5: **closed**
- R6: **closed**
- R7: **closed**
