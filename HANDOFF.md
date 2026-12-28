# Handoff: cloud backup pages

PR: #15647, https://github.com/LanternOps/breeze/pull/15647 (branch `fix/saas-backup-pages-say-more`, base `main`)

## Round 2

All seven points held. Each was fixed with a test that failed first.

| Point | Result | Where | Test |
|---|---|---|---|
| 1. Another configuration in the address | Fixed. The open configuration is part of the guarded view and the key of the form. Entries are asked about first; then the other form opens, or the line about an unknown one. An address without a configuration closes the form. | `C2CConfigsTab.tsx`, `C2CDashboard.tsx`, `viewOf` in `c2cAddress.ts` | `C2CDashboard.address.test.tsx`, "another configuration in the address" (first four tests) |
| 2. Another provider in the wizard | Fixed. A question names the provider that the entries are for. Nothing entered: no question. | `C2CConnectionWizard.tsx` | `C2CDashboard.address.test.tsx`, "asks before another provider drops what was entered" |
| 3. A save that ends in another organization | Fixed for every write of the page: once another organization is open, the message starts with "In <name of the first one>:", or with "Another organization" when its name is not known. | `messageFor` in `c2cAction.ts` | `C2CDashboard.address.test.tsx`, "a save that ends in another organization" (two cases) and "a refused save of a configuration…" |
| 4. Numbers and ticks while a page loads | Fixed. Page and range come from the rows on screen. The pager waits, the row boxes are disabled with "Loading…", and "Select page" does nothing until the new rows are there. | `useC2cItems.ts`, `C2CItemsTable.tsx`, `C2CRestoreDialog.tsx` | `C2CDashboard.address.test.tsx`, "counts the rows on screen…"; `C2CRestoreDialog.test.tsx`, "ticks nothing while another page is read…" |
| 5. Unknown type in the address | Fixed. It is sent as it is, shown as "… (unknown type)" in the filter, and can be cleared. | `c2cAddress.ts`, `C2CItemsFilters.tsx` | `C2CDashboard.address.test.tsx`, "keeps an unknown type…" |
| 6. Order of "Job" | Fixed: configuration, connection, id, as shown. The status columns of jobs and connections now also sort by the shown word, in every language. | `C2CJobsTab.tsx`, `C2CConnectionsTab.tsx` | `C2CDashboard.address.test.tsx`, "sorts the jobs by what their column shows"; the status order has no test of its own |
| 7. Name of the row on Edit and Test | Fixed. New optional `accessibleName` of an action; lists that do not set it are unchanged. | `shared/list/RowActions.tsx`, `types.ts` | `RowActions.test.tsx`, "takes a longer accessible name only when…"; `C2CDashboard.address.test.tsx`, "names the row on its button…" |

Missing tests, all added: Back and Forward after "Cancel" (jsdom history, green from the start), a late save in another organization (red first), credentials in no address, storage, log, message or wizard opened again (green from the start), ticks while a page loads (red first). The old assertion in `C2CRestoreDialog.test.tsx` now asks for neither the empty nor the no-match state.

Two older wizard tests changed provider with entries and now answer the new question.

Known limits:
- After "Cancel" in the question on Back, the browser entry that Back went to holds the address of the form. This is how the shared `useUnsavedForms` works on every page; not changed here.
- "Select page" has no disabled look while a page loads, because the shared table has none for it. A press does nothing.

`no-handwritten-list-search.txt`: only the two lines of this page are removed. `main` had not moved, so there was no conflict.

## All findings

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | `/c2c` | F4, type filter for calendar and chat | fixed | One table, `c2cItemTypes.ts`, for the page and the browse window: `email`, `file`, `calendar_event`, `contact`, `chat_message`. A test compares both selects. |
| 2 | `/c2c` | F7, user filter finds a whole address only | needs the API | The page already says so (#15130, seen in `C2CItemsFilters`). `GET /c2c/items` compares `userEmail` exactly. |
| 3 | `/c2c` | F11, codes of the server | fixed | Types, scopes and the wizard summary by name. |
| 4 | shared SF1 | header by hand | fixed for `/c2c` | `/backup` left: other work. |
| 5 | shared SF5 | tables by hand | fixed for `/c2c` | Items cannot be ordered: needs the API. `/backup`, `/dr` left: other work. |
| 6 | shared SF6 | actions skip `runAction` | was fixed already for `/c2c` | Seen in `runC2cAction` (#15130), which every write of the page uses. Added: the wizard says that the connection was saved. Recovery tokens on `/backup` and stopping a run on `/dr` left: other work. |
| 7 | shared SF7 | place not in the address | fixed for `/c2c` | Tab, item filters, page and size, order, open configuration. The wizard step is left out on purpose, see Decisions. `/backup`, `/dr` left: other work. |
| 8 | shared SF8 | dialogs by hand | fixed for `/c2c` | The wizard is a shared `Dialog`. SLA and vault forms, "Run all" and the browser questions on `/backup` left: other work. |

- **Fixed:** F4, F11; SF1, SF5, SF7, SF8 for `/c2c`.
- **Was fixed already:** SF6 for `/c2c` (#15130).
- **Needs the API:** F7; the order of items (part of SF5).
- **Left:** every `/backup` and `/dr` part of SF1, SF5, SF6, SF7, SF8 (other work).

## Needs the API

- `GET /c2c/items`: find a part of an address in `userEmail` (F7).
- `GET /c2c/items`: a sort parameter, so that the items can be ordered over all pages.

## Preview switch in the tests

`useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: ['c2c_backup'] })`. On a server, `BREEZE_PREVIEW_FEATURES` must list `c2c_backup`. The test that renders on the server replaces `FeatureGate`.

## Look at in a browser

Only `/c2c`, with the preview on:

- `#items&items.type=file&items.page=2`, then reload and Back: filters and page stay.
- Items, "Browse items": the same types in both filters.
- `#configs&config=<id>`: the form opens; with an unknown id, a line says that it is not in the list.
- Change a name in the form, then press Back: a question, and "Cancel" keeps the text.
- "Add Connection", enter a secret, press Escape: a question.
- A connection list with two or more rows at 390 px (cards) and 1024 px (row actions visible).

## Review

Review run: in-session reviewer subagent. Six findings (round 1). Round 2 came from an independent review; no second subagent was run.

- Fixed: a link to a later page could fall back to page 1 when the list before it was shorter; "were not read" while the connections were still loading; no reason for a person who may not edit a linked configuration; a late answer could take another configuration out of the address; three German and Turkish texts.
- Fixed in round 2 (point 7): the name of the row on its inline button.
- Test gaps it named, all added: Back with Discard and Cancel, Back with an open wizard, a wizard save that ends after the wizard was left, and a switch of the organization with an unsaved form.

## Checks

After the last code change of round 2 (`main` had not moved since round 1):

- `npx vitest run src/components/c2c src/lib/__tests__ src/lib/i18n src/locales src/components/shared src/components/devices/pageFilterFieldLabels.test.tsx`: 219 files, 3680 passed, 1 todo, 0 failed.
- `pnpm pre-pr`, after the last code change: 60 passed, 0 failed, 0 skipped. It includes `eslint` and `astro check` of `@breeze/web`.
- Docs search: no renamed control in `apps/docs/src/content/docs`.
- One run in between failed two locale tests: the new text for another organization was the same as the English one in Spanish and Turkish. It is a phrase in each language now.
- Browser look at 390, 1024 and 1280 px with made-up answers: round 1 only.

## Seen red, round 1

- First version of `C2CDashboard.address.test.tsx`: 14 of 14 failed against the former source, as did the two new wizard tests. The code was written before these tests, so red was seen by putting the former source back.
- After the review, before each fix: later page, no permission, still loading, late save. Green from the start, because the behaviour was right already: an untouched wizard closes on Back, a new wizard stays open when the save of a former one ends, the question at a switch of the organization, and the server render test.

## Refused calls

None.

## Not verified

- Round 2 in a browser, above all the two questions (another configuration, another provider) and Back after "Cancel".
- A running API, real Microsoft 365 or Google accounts, the real page frame: the browser look used made-up answers in a temporary page that was removed.
- Whole web suite and API suites: left to CI. Contract tests not run, since nothing they read in the API changed.
- Playwright: no spec uses `/c2c`; none was run.
- Translations by native speakers.
- `backup/cloud-to-cloud.mdx` in the docs: no control was renamed. Some control names there did not match the page before this work either (for example "Run Now"); not changed.

## Decisions for the owner

1. Nothing in the API writes backed-up items yet, so the stored type names come from the design document of the backup phases. The writer must use the same five.
2. The wizard step is not in the address: it depends on typed credentials. A question guards them instead.
3. The page offers no restore, so there is no question that names what, from when and to whom. The restore request takes only item ids and a target connection.
4. The browse window repeats the Items tab, and its selection leads to no action. Keep or remove it until restore exists?
5. `accessibleName` of `RowActions` is there now. Should the other lists set it too?

## Release note

Cloud Backup (preview): links and reloads keep the tab, filters and page; types and scopes are shown by name; lists can be ordered and their columns chosen; unsaved entries are not dropped without a question.
