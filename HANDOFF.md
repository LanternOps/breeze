# HANDOFF: W2 "What an Approve did" (#15441, part of #15430)

- **Pull request:** none, as asked. The finished title and text are under "Pull request text".
- **Branch:** `feature/15430-software-approve-and-deny/wave-15441`, tip `db0e263eb8` (round 1 ended at `0e39498d15`), started from A7's `04c5978931`. `main` was not merged.
- **Contract:** no name, type or text of the contract was changed. The types of A7 are in `packages/shared/src/types/bulkActions.ts` (the brief says `bulkItems.ts`, which does not exist).

## What the plan asked for

| Asked | State |
|---|---|
| Recorded | done, one toast |
| Already allowed and required | done; also when "all matching" comes to one title |
| Only taken off the blocklist | done |
| Another policy decides on N devices | done, in the detail, at most three policies named |
| Still denied by a rule | done, warning; a rule that can uninstall comes first |
| A person's removal waits on N devices, with a link | done, warning; for when the link is offered see deviation 1 |
| A switched-off list still holds the title | done, with a link to the inactive policies |
| `an answer without the new fields reads as today` | done, for a row, many rows and all matching |
| The same for many titles, one toast with counts | done |
| `the refusal SOFTWARE_ANSWER_NOT_STORABLE says what to do` | done; `SOFTWARE_DEFAULT_LIST_OFF` too |
| Deny not touched | Deny and Clear send, say and toast what they did before |

## Deviations

1. **The link to the waiting uninstalls is not always there.** The answer counts every uninstall a person ordered; the devices list behind the link shows only those of a removal run, for one title and the site in view. The link is offered only when the title's status line counts the same number and one title holds them all. Otherwise the toast gives the number without a link, because no page opens exactly those devices.
2. **`stillCoveredBy` / `stillCovered` have new words.** They were toasts of their own and are now sentences in the one toast. One existing test was changed on purpose for it.
3. **The notes `overrides` and `defaultConfigPolicyLink`** on an Approve are part of the one toast since round 2.
4. **`KEEP_REMOVING_APPROVED`** (`errors.json`, 8 locales) now names either default list. A7's handoff gave this text to W2.
5. **Files outside the plan's list:** `removal/SoftwareRemovalDialog.test.tsx`, one line in a mock. The dialog imports the notes file, which now reads the organization store.
6. **Removed as unused:** the locale keys `stillCovered` / `stillBlocked` under `softwareInventory` and `softwareInventory.bulk`, and the helpers `ruleNames` and `coverMessages`.

## Look at in a browser (not done here)

Software Inventory, as a person who may change software policies:

1. **One title:** Approve on a row. One toast. With a rule that still denies it: a warning that stays until dismissed.
2. **A waiting uninstall:** order an uninstall of a title on an offline device, then Approve the title. The toast warns, and "Show waiting uninstalls" opens the title's devices, filtered to the queued ones. Reach the button by keyboard too.
3. **Five titles:** tick five and Approve. One toast with counts.
4. **All matching:** the same through the confirm dialog; also with a search that leaves one title.
5. **A switched-off Default Blocklist** that holds the title: Approve, then "Show inactive policies" opens Software Policies on the inactive ones.
6. **Another organization:** after 5, go to Software Policies, switch the organization, then use the toast's button. The page must load again, show the first organization, and list its inactive policies.
7. **Long texts:** German and French with several notes at once, on a narrow window.

(Round 2 changed some of the texts; see the end.)

## For the next waves

- W3 can reuse `firstNames` and `reachNote` (`softwarePolicyCompetitors.ts`), and `movedOrganizationLine` and `WrittenIn` (`titles/defaultListNotes.ts`).
- `Toast.tsx` cuts neither `message` nor `detail`. What a person must act on belongs in `message`, because it comes first and is larger. With a `detail`, an `action` stands under the text.
- A Deny refused with `SOFTWARE_DEFAULT_LIST_OFF` still shows the server's words; W3 decides on it.
- The texts about a remaining denial do not name a list, so they stay true if a later wave keeps denials on another list.
- `/software-inventory` does not read `?orgId=`. A link into another organization goes through `applyOrgSwitch`. On the same page a changed hash alone does not load it again: `openIn` in `defaultListNotes.ts` handles that.
- A test that mocks `stores/auth` and reaches `defaultListNotes.ts` needs `registerOrgIdProvider` in the mock.

## Release note

None of its own: the plan puts the line for W2 in A7. `CHANGELOG.md` and the release notes draft were not touched.

## Review

Review run: in-session reviewer subagent. It read the diff against `04c5978931` and ran nothing. Three medium and three low findings, all fixed; the four about behaviour got a test that was seen red first:

1. The link to the inactive policies, used on that same page after an organization switch, changed only the hash. It now loads the page again.
2. The reason a title was skipped stood in the small detail. It is in the message now.
3. "All matching" that came to one title did not say that a rule requires it. It does now.
4. The link to the waiting uninstalls kept the search of another open application. It no longer does.
5. Two Turkish sentences were not grammatical. Corrected.
6. No test for titles skipped only because the list is switched off. Added.

The fixes had no second review.

## Checks

| Check | Result |
|---|---|
| `src/components/software`, `src/locales`, `src/lib/i18n`, `src/components/shared` and the 190 web tests that read the source from disk | 403 of 403 files, 7068 tests passed, 1 todo, on the final code |
| ESLint on the changed files, and `eslint @breeze/web`, `eslint @breeze/api` in `pnpm pre-pr` | passed |
| Web typecheck (`astro check` in `pre-pr`) | passed |
| Shared typecheck | passed |
| `pre-pr` script tests | 59 of 59 passed |
| API typecheck | **not passed: it ran out of memory** three times: in `pre-pr` beside another typecheck, alone, and alone with a larger heap. It printed no type error before it stopped. No file of `apps/api` or `packages/` changed. Left to CI |

`pre-pr` was started as `python3 scripts/dev/pre-pr.py`, with its default of 4 jobs and not 2.

**Seen red:** 26 new cases before the first implementation (missing texts, three toasts in place of one). The key usage test on the first version of the notes. `SoftwareRemovalDialog.test.tsx` in the first full run (deviation 5). Five cases before the review fixes.

**Refused calls:** none.

## NOT verified

- Nothing was looked at in a browser.
- The organization switch is tested up to the call of `applyOrgSwitch` and the hash it keeps, not with the real router.
- No test ran against a real API; the answers are the shapes of A7's types.
- Left to CI: the whole web suite, the whole API unit suite, the contract and integration suites, E2E. No file outside `apps/web` changed.
- The translations had no native review.

## Decisions for the owner

1. **Link to the waiting uninstalls (deviation 1).** Taken: no link when the page would show other devices. The alternative is a devices filter that also finds uninstalls ordered on a device's own page; that needs an API change.
2. **A toast with something to act on stays until it is dismissed.** Taken because it can carry a link and several sentences. If that is too much, a long duration is a one-line change in `showApproveAnswer`.

## Pull request text

**Title:** `feat(web): one toast says what an Approve did (#15430, W2)`

```markdown
Closes #15441
Refs #15430

Approve in Software Inventory now answers with one toast that says what it did, for one title, for many and for all matching. It uses the answer fields of wave A7 and ships in one release with it.

**The toast**
- The message says what was saved, then what a person has to act on, the most important first: a rule that still denies the title and can uninstall it, an uninstall a person ordered that still waits, another rule that denies it, titles that no list could take, a switched-off list that still holds the title.
- The detail says what is good to know: devices that follow another policy, other vendors the rule also allows, titles that were already required.
- A title that a rule still denies is called approved, not allowed. The number of waiting uninstalls is said to be for the whole organization.
- Notes on the default list (it could not be linked; it takes precedence over other policies) are part of the same toast. Deny keeps its own toasts for them.
- It is a warning when a rule still denies a title, an uninstall waits or the list could not be linked. With something to act on, it names the organization and stays until dismissed.
- It links to the waiting uninstalls when the page shows exactly those devices, counted for the answered titles only, or to the inactive policies when a switched-off list is named.
- After an organization switch, the toast and its link still refer to the organization the write went to.
- The refusals `SOFTWARE_ANSWER_NOT_STORABLE` and `SOFTWARE_DEFAULT_LIST_OFF` say what to do.
- An answer without the new fields reads as before. Deny and Clear are unchanged.

**Also changed**
- The shared toast (`components/shared/Toast.tsx`): with both a detail and an action, the action stands under the text, left aligned, and is still before the dismiss button for the keyboard. A toast without a detail looks as before. `line-clamp-3` on the detail is removed: it never took effect, so nothing changes to the eye.
- `KEEP_REMOVING_APPROVED` names either default list (left to this wave by A7).
- `SoftwareRemovalDialog.test.tsx`: one line in a mock, because the dialog now reaches the organization store through the notes file.
- Locale keys `stillCovered` and `stillBlocked` are removed; nothing uses them.

**UI statement (`docs/agents/ui-coherence.md` §6):** no new page, table, list, filter, overlay or tab strip. Hand-written tables, overlays, tab strips, search boxes and local formatters added: 0. No new noun. The toast is the shared `Toast`.

**Evidence**
- `src/components/software`, `src/locales`, `src/lib/i18n`, `src/components/shared` and every web test that reads the source from disk: 403 of 403 files, 7088 tests passed, 1 todo.
- Every web test file that mentions `Toast`, with the ones above: 1435 files. Two tests of one file expected the former separate toasts; they were changed on purpose and pass.
- The shared toast was rendered in Chromium at 1280 and 390 px.
- ESLint and the web typecheck passed.
- The new cases were seen red first.
- Review run: in-session reviewer subagent, once per round. The findings that held are fixed.

**Not verified**
- The texts of the last round were not walked through in the running app.
- The organization switch is not tested with the real router.
- The API typecheck ran out of memory where this was built; no API or package file changed. Left to CI.
- The whole web suite, the API suites and E2E are left to CI.

pt-BR strings are machine-drafted pending native review
es-419, fr-FR, fr-CA, de-DE, and it-IT strings are machine-drafted pending native review

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtbuucSVeW68JBAn5F4Po
```

## Round 2

New tip `db0e263eb8`, two commits on top of `0e39498d15`. The pull request text above is updated. Statements above about the toast cutting its detail, and about the notes of an older server, are corrected in place; the tables of checks above are those of round 1.

### Per point

1. **Link and answered titles.** `approveLink` asks only for titles whose outcome in `results` is not `skipped`. Without `results`, or when a sent title is missing from them, many titles get no link. Titles are matched with the server's own `titleKeyIdentity`, so a name with spaces around it is found.
2. **A denied title is not called allowed.** (a) "approved" is gone from `deniedRemovesMany_*` and `deniedMany_*`. (b) For one title the first sentence is `"{{name}}" approved.` All 8 locales. Two choices of mine:
   - For many titles the count in the detail reads "2 approved" and not "2 approved and allowed" when a rule still denies one of them.
   - A title that was only taken off the blocklist keeps its own first sentence, because that says why it is not allowed.
3. **Waiting count.** The devices of the organization are the subject, for one and for many titles, one and other, all 8 locales.
4. **One toast.** For Approve, the failed link stands in the message (warning, stays), and the overridden policies in the detail. Deny and "keep removing" keep their toasts. When the server gives no reason, the sentence ends without the colon. Overridden policies alone are now no warning, since they are only good to know.
   - **The premise does not hold at this commit:** `softwareInventoryBulk.ts` passes `defaultConfigPolicyLink` on, but `writeInventoryDefaultLists` attempts the link only for a Deny ("An Approve links nothing"). So only an older server sends it for an Approve. The change is right either way.
5. **Null fields.** The optional fields of the answer use `?? 0` and `?? []`.
6. **Shared toast.** With a detail and an action, the action stands under the text. `line-clamp-3` is removed. Rendered with the real component in Chromium: the text column is 308 px wide at 1280 px and 274 px at 390 px, and the button's label lines up with the text.
7. **Punctuation.** A sentence of the detail loses its full stop before the next ` · `; the last one keeps it. The name of the organization keeps its own.

### Seen red first

- 20 tests before the change: points 1 to 7, among them the former texts in three existing tests.
- 2 tests before the fixes from the review: a title spelled with a space, and an organization named "Example Inc."
- In the large run, 2 existing tests of `SoftwarePolicyCoverage.test.tsx` failed because they expected separate toasts for an Approve. Changed on purpose to one toast.

### Review

Review run: in-session reviewer subagent. It read the diff and ran nothing.

- Fixed: titles matched by exact spelling; the full stop of an organization's name.
- Not taken: a maximum height for the toast. The clamp never took effect, so the height a toast can reach is what it was.
- Left as it is: a title that one rule requires and another denies says in the detail "already allowed and required". It describes the rule that stays. A text without "allowed" needs one more string in 8 locales; see the decision below.

### Checks

| Check | Result |
|---|---|
| `src/components/software`, `src/components/shared`, `src/locales`, `src/lib/i18n`, every web test that reads the source from disk | 403 of 403 files, 7088 tests passed, 1 todo, on the final code |
| The same and every web test file that mentions `toast-action` or `Toast` | 1435 of 1435 files ran: 1434 passed, 1 failed (the 2 tests above, fixed since). This ran before the last commit, which does not touch `Toast.tsx` |
| ESLint on the changed files | passed |
| Web typecheck (`astro check`) | 0 errors, 0 warnings, 6384 files |

### Not run

- `pnpm pre-pr` as a whole, and the API and shared typechecks: no file outside `apps/web` changed. The API typecheck of round 1 is still not passed (out of memory) and left to CI.
- The remaining web test files, the API suites and E2E.
- The new texts in the running app against a real API. Only the toast component was rendered, with example texts in English.
- A native review of the translations.

### Decision for the owner

- Should a title that is both required and still denied say "already required" without "allowed"? Taken: the existing text stays.
