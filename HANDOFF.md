# Handoff: cloud backup pages

PR: #15647, https://github.com/LanternOps/breeze/pull/15647 (branch `fix/saas-backup-pages-say-more`, base `main`)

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

Review run: in-session reviewer subagent. Six findings.

- Fixed: a link to a later page could fall back to page 1 when the list before it was shorter; "were not read" while the connections were still loading; no reason for a person who may not edit a linked configuration; a late answer could take another configuration out of the address; three German and Turkish texts.
- Not fixed: the inline button of a row is called only "Test" or "Edit" for a screen reader, without the name of the row. The cause is the shared `RowActions.tsx`, see Decisions.
- Test gaps it named, all added: Back with Discard and Cancel, Back with an open wizard, a wizard save that ends after the wizard was left, and a switch of the organization with an unsaved form.

## Checks

- After merging `origin/main`: `npx vitest run src/components/c2c src/lib/__tests__ src/lib/i18n src/locales src/components/shared src/components/devices/pageFilterFieldLabels.test.tsx`: 219 files, 3664 passed, 1 todo, 0 failed.
- After merging `origin/main`: `npx eslint src/components/c2c src/locales`: clean.
- `pnpm pre-pr`, after the last code change and before that merge: 60 passed, 0 failed, 0 skipped. It includes `eslint` and `astro check` of `@breeze/web`.
- Docs search: no renamed control in `apps/docs/src/content/docs`.
- Browser look with made-up answers at 390, 1024 and 1280 px: four tabs, browse window, wizard with its question; nothing wider than the page.
- Diff: about 2,100 changed lines without locale files.

## Seen red

- First version of `C2CDashboard.address.test.tsx`: 14 of 14 failed against the former source, as did the two new wizard tests. The code was written before these tests, so red was seen by putting the former source back.
- After the review, before each fix: later page, no permission, still loading, late save. Green from the start, because the behaviour was right already: an untouched wizard closes on Back, a new wizard stays open when the save of a former one ends, the question at a switch of the organization, and the server render test.

## Refused calls

None.

## Not verified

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
5. A row name for the inline buttons of `RowActions` would help every list. Shared code, so not changed here.

## Release note

Cloud Backup (preview): links and reloads keep the tab, filters and page; types and scopes are shown by name; lists can be ordered and their columns chosen; unsaved entries are not dropped without a question.
