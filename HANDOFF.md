# Handoff: last searches and choices

No pull request was opened, as asked. Branch: `fix/last-searches-and-choices`, head `d11b9d09f2`, last merged with `origin/main` at `03408eb975`.

## Findings

| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1a | AI governance, Denials tab | `RejectionDenialLog.tsx`, own search box | fixed | Looks through the loaded rows, each key. While the log is cut, the hint and the "no match" text say that only the newest entries are searched. A search over the whole log needs the API, see below. |
| 1b | Webhooks (Integrations) | `WebhookList.tsx`, own search box | fixed | Looks through the loaded rows, each key. The page loads every webhook, so the search covers all of them. |
| 1c | Settings, Product catalog | `CatalogItemsTab.tsx`, own search box | fixed | Goes to the server 300 ms after the last key, as before. |
| 1d | TD SYNNEX price file | `TdSynnexSftpPanel.tsx`, own search box | fixed | Goes to our server on Enter or the button only, as before. |
| 2 | TD SYNNEX Digital Bridge | `TdSynnexCatalogPanel.tsx`, search at the distributor | fixed | One request on Enter or the button, none while typing, on leaving the box or on clearing it. A test holds this. |
| 3 | Account menu, Contact support | `SupportModal.tsx`, window drawn by hand | fixed | `Dialog`, with a question before typed text is lost. |
| 4 | Software Library, Add package | `role="tablist"` on the source (`AddPackageModal.tsx`) and the platform (`PackageManagerPicker.tsx`) | fixed | Native radios in a named `radiogroup`, with the look of before. |

Nothing was fixed already: all eight files were still in the baselines. Their lines were taken out first and the three guards failed for exactly these eight files.

## Asked for, and where it stands

- Shared search box in five files: done.
- Requests of the distributor search unchanged: done, tested.
- Support window as `Dialog` with a question: done.
- Two radio groups, one tab stop, arrow keys, group name read out: done, tested.
- Baselines: eight lines out, none in.
- One commit for each finding: done, plus one commit with the fixes from the review.

## Deviations

- The five lists use `SearchBox`, the part that `FilterBar` draws for `search`, and not a whole `FilterBar`. Settings, reports and other pages do the same. The existing filters beside the boxes stay as they are, so there is no new `...FilterFields` function. The two TD SYNNEX panels have no filter at all, and a full bar would have shown an empty "Add filter" menu there.
- Escape now clears each search box (the shared box does that). It sends nothing to the distributor.
- The support request now goes through `runAction`. "No answer" shows the same text as an unknown error; the text that only that case used is gone from all 8 locales.
- After Discard or after sending, the support window starts empty. Before, text stayed in it after closing.
- While a support request is being sent, the window stays open.
- On a narrow screen the pills beside the search of the Denials tab wrap.

## Needs the API

- Denials tab: the reads behind it return at most 200 tool calls and 100 security events for the period, and the web searches only those. A search over the whole period needs a search parameter on the tool execution, action request and security event reads.

## Review summary

Review run: in-session reviewer subagent.

Five findings. Four fixed: a 401 passed on from the support service showed nothing; the search did not fill its frame on a phone; the catalog search could be wider than its frame; Enter on a radio sent the Add package form. One left: after the support window closes, the keyboard focus goes to the page and not to the account menu, because the menu item that opened it is gone. It was so before. The place is `components/layout/Header.tsx`, which this task must not change.

## Checks

| check | result |
|---|---|
| Web tests: `settings` (whole folder) | 284 of 284 files, 4,918 passed |
| Web tests: `ai-risk`, `webhooks`, `support`, `software`, `shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, `pageFilterFieldLabels`, and every web test that reads the source from disk | 471 of 471 files, 7,939 passed, 1 todo |
| Together | 755 of 755 files, 12,857 passed, 1 todo |
| ESLint | clean (changed files, and `@breeze/web` in `pre-pr`) |
| `astro check` | 0 errors, 0 warnings |
| `pnpm pre-pr`, after the last code change | 61 passed, 0 failed, 0 skipped |
| Docs search for the changed controls | nothing to change |

Seen red:
- The three guards, before the files were changed.
- Searches: 8 tests failed with the old components (box not found by its name or test id).
- Support window and radio groups: 36 tests failed with the old components. Most of them are existing tests whose role was changed from `tab` to `radio`.
- Review fixes: the 401 test and the Enter test failed before their fix.

Refused calls: none.

## Not verified

- Nothing was looked at in a browser. The layout at 390, 1024 and 1280 px was checked in the classes only.
- `e2e-tests/tests/software_deploy_ui.spec.ts` was adapted (`tab` to `radio`) and not run.
- The whole web suite and the API suites were left to CI. Nothing under `apps/api` or `packages/` changed.
- No live distributor or support service was called.

## Look at in a browser

1. AI governance, Denials, with a search: the box, the pills beside it at 390 px. With more than 200 entries in the period, the hint starts with "Search the newest entries" and a search without a match says so too.
2. Integrations, Webhooks: type a name, then a part of a URL; Escape shows all again.
3. Settings, Product catalog: the toolbar at 1024 and 1280 px with both import buttons shown; the list follows after a short pause.
4. TD SYNNEX price file and Digital Bridge: type and wait, no request in the network tab; Enter sends one.
5. Account menu, Contact support (needs the support feature switched on): type, press Escape, answer no, then Discard; open again, it is empty.
6. Software Library, Add package: Tab to the source, arrow keys, the focus ring; then Package manager and the platform. Also with uploads not configured: "Upload file" is greyed out and the arrow keys skip it.

## For the next waves

- `SearchBox` keeps its base width inside a wider frame. These five frames add `[&>div]:w-full [&>div]:max-w-none`. Other pages that use it in a frame have the same gap on a phone; a fix in `components/shared/filter/SearchBox.tsx` would serve all of them.
- For a search that must wait for Enter: `SearchBox` with `wait={false}` and a key handler on the frame, as in `TdSynnexCatalogPanel.tsx`.
- `WebhooksPage` draws its loading state in place of the list when the ownership filter changes, so the words in the search and the status filter are lost then. It was so before, and the file was not in this task.

## Decisions for the owner

- `SearchBox` alone, or a full `FilterBar` with the filters of these lists as its fields? I took the smaller step.
- Enter on a source or platform choice does nothing, as before. Native radios in a form would send it.
- Should `WebhooksPage` keep the search when the ownership filter changes?

## Release note

Search boxes on the AI governance denials, webhooks, product catalog and TD SYNNEX pages now look and behave like those on other lists, and Escape clears them. The Contact support window asks before it discards what you typed, and the source and platform choices in Add package work with the arrow keys.

## Pull request text

fix(web): the last list searches, the support window and two choices use shared parts

```markdown
Refs #15009, #14905

## What changes

- **Searches.** The search boxes of the AI governance denials, webhooks, the product catalog, the TD SYNNEX price file and TD SYNNEX Digital Bridge are the shared `SearchBox`. When each one sends a request stays the same: the first two look through the loaded rows, the catalog asks the server after a pause of 300 ms, and the two TD SYNNEX searches send only on Enter or their button. Escape now clears the box.
- **Denials.** While the log holds only the newest entries, the search box and the "no match" text say so.
- **Contact support.** The window is a shared `Dialog`. It asks before typed text is lost, stays open while it sends, and sends through `runAction`. Every refusal shows a message.
- **Add package.** The source and the platform are radio groups with native radios: one tab stop, the arrow keys choose, and the name of the group is read out. The look stays. Enter on a choice does not send the form.
- Eight lines leave the baselines of `no-handwritten-list-search`, `no-fixed-inset-overlay` and `no-handwritten-tablist`.

The existing filters beside the searches stay as they are. No setting, route or address key is added.

## Evidence

| check | result |
|---|---|
| Web tests: `settings` (whole folder) | 284 of 284 files, 4,918 passed |
| Web tests: `ai-risk`, `webhooks`, `support`, `software`, `shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, `pageFilterFieldLabels`, and every web test that reads the source from disk | 471 of 471 files, 7,939 passed, 1 todo |
| Together | 755 of 755 files, 12,857 passed, 1 todo |
| ESLint | clean (changed files, and `@breeze/web` in `pre-pr`) |
| `astro check` | 0 errors, 0 warnings |
| `pnpm pre-pr`, after the last code change | 61 passed, 0 failed, 0 skipped |
| Docs search for the changed controls | nothing to change |

The three guards failed for exactly the eight files once their baseline lines were gone. The new tests failed with the old components.

Review run: in-session reviewer subagent. Four of its five findings are fixed. The fifth was there before: after the support window closes, the keyboard focus does not return to the account menu (`Header.tsx`).

## Not verified

- Not looked at in a browser; the layout at 390, 1024 and 1280 px was checked in the classes only.
- The adapted Playwright spec `software_deploy_ui.spec.ts` was not run.
- The whole web suite and the API suites are left to CI. Nothing under `apps/api` or `packages/` changed.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXFLUF5KdzeJQWQGLxE
```
