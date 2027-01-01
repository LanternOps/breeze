| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | Agreement templates | list 1, use the shared list | fixed | `TemplatesPage.tsx`; read whole, so sorted, searched and paged in the browser |
| 2 | Signed agreements | list 2, use the shared list, old address keys keep working | fixed | `SignedAgreementsPage.tsx` holds the views, `SignedAgreementsList.tsx` the list; also in the contract page and in a locked organization |
| 3 | Requests for a signature | list 3, use the shared list at every mount | fixed | `AgreementRequestsTable.tsx`; mounts: the Awaiting and Closed views of `/agreements/signed`, and the agreements section of a contract |
| 4 | AI for Office, Organizations | list 4, use the shared list, name opens the organization | fixed | `OrgsTab.tsx` |
| 5 | AI for Office, Sessions | list 5, server pages, the open session stays in the address | fixed | `SessionsTab.tsx`; the endpoint sends pages only, so no sort and no search is offered |
| 6 | AI for Office, Prompt templates | list 6, use the shared list | fixed | `TemplatesTab.tsx` |

None of the six was on the shared list on the base branch. No point was found fixed already, and none needs the API.

Branch: `fix/agreements-and-office-shared-lists`, from `origin/fix/shared-parts-joined-3`. No pull request, by instruction. No number.

## What was asked and where it stands

- Six lists on the shared list: done, one commit each.
- Contract tests first, green on the old code: done, its own first commit.
- Sessions' text and signed agreements out of addresses, titles and logs: done for what this branch builds.
- Downloads and short-lived links asked for at the click: kept, tested.
- Web only, nothing under `apps/api`, `packages/` or `components/shared/**`: kept.
- One reviewer subagent, findings fixed, tests run again: done.
- Strings in 8 locales, unused keys removed: done.
- Docs: two sentences changed (`agreements.mdx`, `ai-for-office.mdx`).
- Playwright specs adapted, not run.
- `origin/main` not merged, by instruction.

## Deviations

1. The five searched lists use the shared `SearchBox` and not the whole `FilterBar`. These lists have no field to filter by, and `FilterBar` with no fields shows an "Add filter" that opens an empty menu. Other pages use `SearchBox` alone in the same way.
2. The sessions have no search box at all. The server sends one page and has no search.
3. A filter of a page resets the page number where the person changes it, not through `narrowKey` of the shared list. With `narrowKey`, a reload, a copied link or Back to page 2 of a filtered list ended on page 1.
4. `billing/shared/usePdfDownload.ts` got an exported `downloadPdf`, because a row action is a function and not a component. Its callers are unchanged.
5. New `hooks/useWholeList.tsx` (read whole, keep the rows while re-reading, busy rows, drop late answers) and `setHashParams` in `lib/useHashParam.ts`.
6. The baseline of equal French words in `ai.json` went from 12 to 13 in both French blocks: "sessions" is the same word in French.

## Gaps of the shared list (for the worker on `components/shared/list`)

- `components/shared/filter/FilterBar.tsx`: with no field to add, draw no "Add filter" and, on a phone, no "Filters" button. Line to add: `const hasAdd = fields.length > 0 || deviceFields != null || groups != null;`, then draw `{hasAdd && addFilter}` and the phone button only with `hasAdd || advanced`.
- `components/shared/list/useListData.ts`, the quiet re-read: a `refreshToken` bump while the list is still loading is dropped, because `quietToken.current` is set before `quietReady` is checked. Move `quietToken.current = quietKey` below the `!quietReady` return and add `quietReady` to the dependencies, so that the re-read runs when the load is done. `SessionsTab` works around it with `readAgain`, which can then go.
- `narrowKey` and `sourceKey` go to page 1 also when the key changed because the address was read (after hydration, on Back). Resetting only when the address did not change in the same step would let pages use them again.

## Release note

The lists of agreement templates, signed agreements, requests for a signature, and AI for Office organizations, sessions and prompt templates now work like the other lists in Breeze, with sorting, paging, a choice of columns and cards on a phone. All but the sessions can also be searched, and a reload or Back returns to the same page of the list.

## Decisions for the owner

- The search of signed agreements looks in template, organization, quote and contract, not in the signer; the search of requests looks in template, label and organization, not in recipients. The search text stands in the address, and a person's name or address should not.
- Organization column: not shown inside a contract, nor when one organization is selected.
- Changing between Awaiting, Signed and Closed drops the page, sort and search of the view that is left. Back restores them. "Unlinked only" drops only the page.
- Inside a contract the page size is fixed at 50, and the address is left alone until someone sorts or searches.
- "Link to contract" is offered to those who may change agreements and read contracts.
- Sessions: only the title opens a session, not the whole row. The organization and the user chosen there are not in the address. The reason of a flag is read in the open session.
- Organizations of AI for Office: who may only read gets the consent link and the deployment steps, and nothing to save.
- Prompt templates for all organizations can be changed by those who may manage partner-wide settings.
- Who may only read sees "No templates yet" without the invitation to create one.

## What to look at in a browser

Data for all steps: a partner with at least two organizations and a person with all permissions; for steps 9 and 13 a second person with `organizations:read` only.

1. `/agreements/templates`, more than 50 templates, some archived. Sort by name, search, go to page 2, tick "Show archived": page 1 of the longer list. Reload on page 2 with it ticked: still page 2.
2. Same page: click a name, the editor opens. Archive one from a page other than the first: the page, the sort and the search stay.
3. `/agreements/signed`, more than 50 signed agreements, some without a contract. Go to page 2, tick "Unlinked only", press Back: page 2 of all.
4. Same page: "Download PDF" beside the row, "Original" in the menu. Watch the network: nothing is fetched before the click.
5. Same page: search for something, then "Record signed agreement". The new one is visible and the search is empty.
6. `/agreements/signed#status=pending`, requests that were sent, seen and drafted. Remind, Copy link and Void in the row; the question names the recipients.
7. A contract with signed agreements and a request waiting: the section in the contract, the pill in its head (`#signed-agreements`), and "Send for signature" while a search is set in the section.
8. `/ai-for-office`, organizations that are not set up, pending and active. The name opens the organization. "Set up" or "Manage" beside it; Policy and Unmap in the menu. Type a tenant ID and close the window: it asks.
9. The same as the person who may only read: "Manage" on a mapped one shows the consent link and the deployment steps.
10. `/ai-for-office#sessions`, more than 50 sessions. Page 2, open one, close it: page 2 again. Set a date with a session open: it stays open.
11. Same tab: flag a session, close it: the row shows the flag.
12. `/ai-for-office#templates`: the name opens the editor; save a new name and the row shows it. Delete asks by name.
13. The same as the person who may only read: names are text, and no action is offered.
14. Switch the organization in the head on each of the six: nothing of the one before stays.
15. Each of the six at 390, 1024 and 1280 px.

## What the next waves must know

- `src/__tests__/listRowKit.ts` has `tableRow`, `rowOffers` and `rowAction` for tests of a shared list, where each row is drawn twice (table and card).
- A list whose page has a filter of its own: write the filter and `page: ''` together with `setHashParams`, and give the list no `narrowKey`.
- A page with tabs in the address must draw no list before the address is read; the list of the wrong tab writes its page size into the address otherwise.

## Review summary

Review run: in-session reviewer subagent

Seven findings, all fixed with tests except the two marked:
1. A reload, a copied link or Back lost the page of a filtered list.
2. Who may only read organizations could not reach the consent link.
3. An agreement just recorded or sent could be hidden by an older search or page.
4. A prompt template just saved could be opened with its old text.
5. Unmap and delete without an answer did not read the list again.
6. A flag set while the list was loading did not show in the row.
7. Long addresses of recipients did not wrap (layout only, seen in the browser, no test).

Found in a browser afterwards and fixed: an empty "Add filter" (tested), and columns that broke text every few letters at 1024 px (layout only, no test).

## Checks

On the last code (`7af134a3ad`), from `apps/web`:

- `vitest run src/components/{agreements,clientAi,contracts,billing,organizations} src/hooks src/lib/useHashParam`: 296 files, 4073 tests passed.
- `vitest run src/lib/__tests__ src/lib/i18n src/locales` and the 204 tests that read the source from disk: 240 files, 5028 passed, 1 todo.
- `vitest run src/components/shared`: 120 files, 1817 tests passed.
- Together 656 of 3395 web test files.
- `pnpm pre-pr` with `HEAVY_POOL=4 PRE_PR_JOBS=2`: 67 passed, 0 failed, 0 skipped.
- It includes eslint and the typechecks; for web and docs the typecheck is `astro check`.
- Layout script, not in the repository: Chromium against `astro dev` with made-up API answers and long names, the six lists at 390, 1024 and 1280 px. No page is wider than the screen, and the row actions that are drawn are inside it.

## Seen red

- List 1: 9 new tests. List 2: 10. List 3: 5. List 4: 10. List 5: 10. List 6: 5. Each on the old page, then green.
- Review findings: 13 tests red on the code before the fix. The reload of page 2 of the agreement templates was red a first time for a wrong reason (an answer missing in the test); it was seen red again for the right one by putting the old `narrowKey` back.
- Not seen red: "leaves the signed view for another one, also while the address ends in its anchor", written with the fix.
- The test that no empty "Add filter" is offered was written after the change and was not seen red.

## Refused calls

None that stopped the work. GraphQL was not used.

## NOT verified

- Nothing was tried against a real API or with real data, and no download, e-mail or consent was run.
- The two changed Playwright specs (`agreement-standalone-signing.spec.ts`, `quote-contract-proposal.spec.ts`) were not run.
- The remaining web unit tests, the API unit tests and the integration suites were left to CI.
- The translations were not read by a native speaker.
- Dark mode was not looked at.
- Not merged with today's `main`.

## Private notes

One private note for the orchestrator: `apps/web/src/components/clientAi/SessionsTab.tsx`.

## Pull request text

Title: `feat(web): the lists of agreements and AI for Office use the shared list`

```
## Summary

- The lists of agreement templates, signed agreements, requests for a signature, and AI for Office organizations, sessions and prompt templates use the shared `ObjectList`: sort, pages, columns, row menu, phone cards and the five states, all kept in the address.
- The five lists that the server sends whole can be searched. The sessions come in pages from the server, so they offer no search and no sort.
- A reload, a copied link and Back return to the same page of a filtered list. Old links and address keys keep working.
- After an action the row shows its new state without losing the page, the sort or an open window. When no answer came to an unmap or a deletion, the page says so and reads the list again.

## Linked Issues

Refs #14987, #15008, #14905

## Merge Danger

**Door:** two-way. Web only, no migration and no API change.

**Blast radius:** the agreements pages, the agreements section of a contract, and the AI for Office admin page.

## Type of Change

- [ ] Bug fix
- [x] New feature
- [ ] Refactor (no behavior change)
- [ ] Documentation
- [ ] CI / build / tooling

## Testing

The requests, the offered actions, the texts of the questions and the links were written down first as tests that pass on the old code.

- Changed folders (`agreements`, `clientAi`, `contracts`, `billing`, `organizations`, `hooks`): 296 files, 4073 tests passed.
- `src/lib/__tests__`, `src/lib/i18n`, `src/locales` and every test that reads the source from disk: 240 files, 5028 passed, 1 todo.
- `src/components/shared`: 120 files, 1817 tests passed.
- `pnpm pre-pr`: 67 passed, 0 failed, 0 skipped.
- The six lists in Chromium at 390, 1024 and 1280 px with made-up API answers: no page scrolls sideways, and the row actions stay visible.

Not verified:

- No run against a real API; no download, e-mail or consent was run.
- The two changed Playwright specs were not run.
- The rest of the web unit tests, the API unit tests and the integration suites are left to CI.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included
- [x] Page type: list pages. Shared parts: `ObjectList`, `SearchBox`, `ActionMenu`, `EntityLink`, `OrgName`, the shared states and dialogs. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0. Hand-written tables removed: 6.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MjCYtWL8EQcw5ax4UX
```
