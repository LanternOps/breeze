# Handoff, round 2: pickers and stored settings

PR: #15135, https://github.com/LanternOps/breeze/pull/15135 (branch `fix/pickers-and-stored-settings`, base `main`, `Refs #14905`)

Round 1 is described in `handoff/cloud-pickers-and-settings-truth`. This file covers the twelve points of round 2.

## Each point

1. **The search finds what the rows show: done.** A list that is whole after its first page is searched in the browser (name, id, language, category; upper and lower case are the same) with no request. A longer list shows the matches among the rows already read at once, then the server's rows after them, each once. The count and "No matches" wait for both. The tests' stand-in server minds upper and lower case.
2. **Domain filter kept on reload: done.** The first organization the store knows is recorded and clears nothing, unless the address names another one. Tested with the real store, filled after the first render.
3. **The policy select moves no option: done.** The stored policy is the first option from the start and is left out of the rest; new rows come after the ones that are there.
4. **A list that moved: done.** Another `total`, or a row that comes twice, makes the picker read the list once more from the start, past the answers the tab keeps. If it moves again, it says that entries may be missing. The comment is corrected.
5. **400 for a caller without a partner: done.** The read-only text, no Retry.
6. **Half-saved bundle: done.** The list is read again right after the item step, and once more if prices or components were saved. The drawer takes the stored Taxable value from the item's detail.
7. **Stored channel that is gone: done.** One page at most without a press; then "Stored choice <start of the id>, not in the first 100". The picker reads on when it is opened.
8. **Policy of another organization: done.** "Name (organization)", or "(another organization)" when its name is not known.
9. **Script authoring and a change of organization: done.** The form goes away with its organization. A save that waits for a step-up is dropped with a message. The organization's read, save and reset name the form's organization.
10. **Hint under Taxable: done**, in all 8 locales.
11. **Tests: done.** All ten behaviours were broken one at a time in the code, and each made at least one test fail. The test for the read-only form was red without breaking anything: the number and list fields of the partner form were not disabled. They are now.
12. **Focus after "Show more": cause found in the code.** An effect of the render before the press could run after it. It used up the focus request while no request was open yet, so nothing moved focus when the answer came. The request now remembers how many answers there were at the press and waits for the next one. A test repeats this order every time; it was red before.

## Every picker

| Picker | Route | How it reaches everything |
|---|---|---|
| Automation: script | `GET /scripts` | Rows here searched in the browser; when the list is longer, the server's `search` (name, description) as well; "Show more" reads the next 100 |
| Automation: software to deploy | `GET /software/catalog` | The same (`search` covers name, vendor, description) |
| Automation: notification channel | `GET /alerts/channels` | No search on the route: all pages when it opens, up to 2,000; searched in the browser |
| Software policy | `GET /software-policies` | No search: all pages by `offset`, up to 2,000 |
| Peripheral policy | `GET /peripherals/policies` | The same |
| Parent policy | `GET /configuration-policies/eligible-parents` | The whole list in one answer |

## Requests before and after (against `main`)

| Where | Before | After |
|---|---|---|
| Script picker | `GET /scripts?limit=200` | the same; only when the list is longer: `&search=<text>`, `&page=N` |
| Software picker | `GET /software/catalog?limit=100` | the same; only when the list is longer: `&search=<text>`, `&page=N` |
| Channel picker | `GET /alerts/channels?limit=200` | the same; `&page=N` until the end once it is opened |
| Policy selects | `GET <list>` | the same; then `?limit=100&offset=N` until the end |
| Any of these, when the list moved | | the pages read so far, once more |
| Catalog item `POST`/`PATCH` | no `taxable` | `taxable` only when the box differs from the stored value |
| Catalog list after a save | once, at the end | right after the item; again at the end if prices or components were saved |
| Routing rule save | full rule | unchanged |
| Script authoring saves and reset | | bodies unchanged; the organization's calls always carry the `orgId` of the form |
| Time report and exports | list filters | the same, plus `domain` |

## Release note

- Policy pickers now reach every script, software package, notification channel and policy, and keep showing the stored choice.
- The software policy select names the organization of a policy that belongs to another one.
- Ticket routing rules show a category that was switched off.
- Catalog items can be marked as taxable or not taxable in the item editor.
- The AI script authoring page says when the partner ceiling could not be read, with Retry.
- The time report's domain view says that it groups one page, and links a domain to all its devices.

## Review summary

Review run: in-session reviewer subagent, on the new commits only. No blocker; thirteen findings.

- **Fixed, each with a test that failed without the fix:** a partner save that ended after a change of organization could hide the next one's read error; a step-up prompt could open for the wrong organization; a dropped save said nothing; edits of the same organization were lost when a read after a partner save failed; a moved list with unread pages could pass for whole; a count could be wrong after a failed search page; Back brought another organization's filters back; the address did not name its organization; a late detail answer could take a saved Taxable choice back.
- **Fixed without a test of its own:** the count of a moved list that was not read to its end (part of the test above); a comment in the catalog drawer.
- **Not changed:** see decisions 2 to 4.

## Checks

| Check | Result |
|---|---|
| Web: `src/components/configurationPolicies` and `src/components/devices/time` | 115 files, 1,774 tests passed |
| Web: `src/components/settings`, complete, with the script authoring page | 251 files, 3,994 tests passed |
| Web: guards (`src/lib/__tests__`), `src/lib/i18n` and `src/locales` | 101 files, 1,800 tests passed, 1 todo |
| `eslint src` in `apps/web` | passed |
| `astro check` | 0 errors, 0 warnings |
| `pnpm pre-pr`, complete, after the last code change | 57 passed, 0 failed, 0 skipped (includes the web typecheck) |

**Seen red first:** 28 tests before the change. After it, 21 single faults put into the code each made a test fail. The nine tests added for the review's findings failed against the code without their fixes.

## Refused calls

None.

## Not verified

- Point 12: the cause was read in the code and is repeated by a test. That it was also behind the one failure in some fifty runs is likely, not proven.
- Nothing was looked at in a browser.
- No request went to a running API; parameters and answers were read in the code.
- The translations were not read by native speakers.
- The rest of the web suite, the API suites, the integration suites and E2E were left to CI. The API contract run of round 1 was not repeated: nothing under `apps/api` or `packages/` changed on this branch.

## Decisions for the owner

1. A row that was deleted while the list was read stays in its place and cannot be chosen. Removing it would move the rows below it.
2. Rows that were not read yet are found by the server's matching, which minds upper and lower case and does not look at id, language or category. A longer list can therefore still miss such a row until the server's search changes.
3. A word that stands only in a description is found by the server, but not in a list that is searched in the browser, as on `main`.
4. When "Show more" is pressed and a text is typed before the answer comes, the new matches of the list go above the server's rows, so results can move once.
5. The filters of the time report name their organization in the address from now on. A bookmark opened under another organization starts without its site and domain.
