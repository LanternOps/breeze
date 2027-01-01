# An entry of the audit trail says whose it is

Branch `fix/audit-entries-organization`, on top of `origin/fix/shared-parts-joined-10`. No pull request was opened.

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | Audit answers | list, search, one entry, reports and JSON export did not say whose an entry is | fixed | `orgId` in every answer, `null` for an entry without an organization; beside it `scope` says `partner` or `platform`. Who may read and what is read are unchanged. |
| 2 | Exported CSV | the file did not say it either | fixed | `orgId` and `orgName`, always the last two columns. All others keep their order and names. |
| 3 | Audit trail | rows, phone card and details did not name the organization | fixed | Column after the time, only with all organizations in view, never on an organization's Activity tab. |
| 4 | Dashboard, Recent activity | no organization with all organizations in view | fixed | Small, below the target. |
| 5 | Recently viewed | tickets, alerts and sites were remembered without an organization | fixed | No extra request. Name and organization are written together. Entries saved earlier stay valid. |
| 6 | Recently viewed card | does it need a change? | was fixed already | It already shows the organization of an entry that has one. |
| 7 | Record pages (shared part) | the shared page could report the organization for every record | left | One line, see "Shared part". |

## What was built for the file

`orgId` and `orgName`. The names take one query, in the caller's own database context, and only when the column is in the file and there is an id to name. An organization without a name the caller can read has its id and an empty name.

Who reads the file in this repository:

- The Export button of the audit trail, also on an organization's Activity tab: it saves the file and parses nothing.
- `components/audit/AuditExport.tsx` sends its own list of columns, so its file has no organization. It is exported from `components/audit/index.ts`; no page that mounts it was found.
- No code that parses the columns by position was found. Anyone outside the repository who counts from the right will find `correction` third from last, no longer last.

## Deviations from the brief

- The documentation `apps/docs/.../reference/audit-logs.mdx` was updated with the new field and columns.
- Six existing audit tests needed one more function in their mock of the auth store. What they assert is unchanged.
- The new helpers `usePageItem` and `useOpenedRecord` stand in `layout/usePageItemName.ts`, beside the one for names.

## Browser steps

Data: a partner with two organizations, one with a long name; an audit entry of each and one of the whole partner; one ticket, one alert and one site.

1. All organizations in view, open `/audit`: "Organization" stands after the time. The entry of the whole partner reads "Partner-wide". A name links to the organization if you may open organizations, otherwise it is text.
2. Open "View details" on a row: "Organization" stands after the time.
3. At 390 px: the card has the organization, and the page does not move sideways.
4. Choose one organization: the column is gone. Open that organization's Activity tab with all organizations in view: no column either.
5. Export the log as CSV: the last two columns are `orgId` and `orgName`.
6. All organizations in view, open the dashboard: the organization stands small below the target in Recent activity. Choose one organization: the line is gone.
7. Open a ticket, an alert and a site, then the dashboard: each has its organization in "Pick up where you left off".
8. All organizations in view, open `/audit` and the details of a row, then choose an organization: the details close, the former rows go at once, and "load more" brings entries of the chosen one only.
9. Open the board `/tickets`, open a ticket and press J, then open the dashboard: both tickets stand in "Pick up where you left off", each with its own name and organization, and each opens at `/tickets/<id>`.
10. Open an alert that was viewed before, go from it to another alert and press Back before that one has loaded: the first keeps its name and organization.
11. On the dashboard, make the audit read fail and choose another organization: the card loads, then says that it failed, with Retry. No row of the former choice is shown.
12. As an administrator of the installation, all organizations in view: an entry of the platform itself reads "Platform" in the row, the card, the details and on the dashboard. In the CSV both columns are empty.

## Release note

With all organizations in view, the audit trail and the dashboard's recent activity now say which organization each entry belongs to, and the exported CSV has it in its last two columns. Recently viewed tickets, alerts and sites show their organization too, and a ticket opened on the board is remembered as that ticket.

## Decisions for the owner

1. **Quick Support entries.** Their organization is not listed anywhere, so the page reads "Unknown" and the file has the id with an empty name. Recommend: keep; a wording of their own could come later.
2. **Entries of the platform itself.** Decided in round 2: they read "Platform". Still open: an older entry of a partner, written before entries recorded their partner, has neither an organization nor a partner, so it reads "Platform" too. The documentation says so. Recommend: accept.
3. **Dashboard, organization not known.** The line is left out, as in the alerts card, where the audit trail says "Unknown". Recommend: keep.
4. **`AuditExport.tsx`.** Decided in round 2: left as it is.
5. **Width.** The organization is cut at 128 px in the table (192 px on very wide screens), with the whole name as its title. That keeps "View details" in view at 1280 px. Recommend: keep.

## Shared part

`components/shared/record/RecordPage.tsx`, after `usePageItemName(anchor?.label ?? spec?.title);`, add:

    usePageItem(anchor?.label ?? spec?.title, anchor?.orgId);

It then replaces the call in `SiteRecordPage.tsx`, which passes a `context` with the organization. The alert page passes none, so it keeps its call until it does. The ticket page is not built on it and keeps `useOpenedRecord`.

## What the next waves must know

- `orgId` in an audit answer: `null` is an entry without an organization; absent means that the answer does not say, and must never read "Partner-wide".
- `scope` stands only beside a null `orgId`: `partner` or `platform`. Without it, as from an older server, the entry reads "Partner-wide".
- A record opened at the address of its list is remembered with `useOpenedRecord`, under its own address. A name and an organization are always written in one call, `namePage(path, name, orgId)`.
- `AuditOrganization` is the one place that turns it into words.
- The file's last two columns are always the organization. Put new columns before them.
- A test that renders the audit trail needs `registerOrgIdProvider` in its mock of the auth store.

## Checks

These are the checks of round 1. Those of round 2 stand under "Round 2".

All on the branch. Files are test files; the folder filters match by part of a path, so a few files of neighbouring folders ran too.

- API, every test file of the audit routes: 7 files, 138 tests passed.
- API contract suites (`vitest run contract`): 296 files, 9716 tests passed, 3 skipped.
- Integration with a real database and row security, every file that mentions the audit routes: 9 files, 67 tests passed.
- Web, folders `audit`, `dashboard`, `layout`, `alerts`, `sites`, `tickets`, `stores`: 342 files, 5553 tests passed.
- Web, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales`: 240 files, 3990 tests passed, 1 todo.
- Web, every test that reads source files: 204 files, 4630 tests passed, 1 todo.
- `eslint src` for the web: no findings. `astro check`: 0 errors, 0 warnings.
- `pnpm pre-pr`: 66 passed, 0 failed, 0 skipped, with the API typecheck.
- Seen red before the change: 21 API tests and 20 web tests, and later one test each for Back, the name of an organization that is not listed, and the title of a name that is cut off.
- Real browser with made-up answers, at 390, 1024, 1280 and 1440 px: the page never moves sideways, and "View details" is in view at 390, 1280 and 1440 px. At 1024 px the table scrolls inside its own frame, as it does without the new column.

The API typecheck ran out of memory when run alone with the default heap. It passed inside `pnpm pre-pr`, which gives it more.

The API and integration suites of the audit routes last ran after the last API change. The web suites and `pnpm pre-pr` ran after the last web change; `pnpm pre-pr` also after the last change to the docs.

Refused calls: none recorded.

## NOT verified

- The browser check used made-up answers, not a running API. It was made in round 1 and not repeated in round 2.
- The Organization column in languages other than English was not looked at in a browser; the key exists in all 8 languages.
- No Playwright test was run. None was found that uses the changed parts.
- Left to CI: the full API suite, the full web suite and the remaining integration suites.

## Pull request text

Title: `feat(audit): an entry of the audit trail says whose it is`

Base: `fix/shared-parts-joined-10`

~~~markdown
Refs #14998, #14905

## Summary

With all organizations in view, a line of the audit trail now says which organization it belongs to.

- **API answers.** Every audit entry carries `orgId`: in the list, the search, a single entry, the entries of a report and the JSON export. Where it is `null`, `scope` says whether the entry is of the whole partner (`partner`) or of the platform itself (`platform`). JSON with chosen columns gives `null` too. Who may read, and what is read, stay the same.
- **Exported CSV.** Two new columns, `orgId` and `orgName`, always last. The other columns keep their order and names. The names are read with one query in the caller's own database context; an organization without a name the caller can read has its id and an empty name. An entry without an organization has both empty. The audit entry of an export names the columns that were sent.
- **Audit trail.** An Organization column after the time, only with all organizations in view and not on an organization's Activity tab. It links to the organization for a person who may open it. An entry of the whole partner reads "Partner-wide", one of the platform itself "Platform", an organization that is not known reads "Unknown", and no id is ever shown. The phone card and the details have it too. Rows, "load more" and open details belong to the organization they were asked for, and go when another one is chosen.
- **Dashboard.** Recent activity has the organization, small, below the target, with all organizations in view. After another choice it shows loading, then the rows or a failure with Retry.
- **Recently viewed.** A ticket, an alert and a site are remembered with their name and organization, written together, from the record the page has already read. A ticket is remembered under its own address also when it was opened on the board, and the board stays the board. Entries saved earlier stay valid.
- **Docs.** The audit log reference has the field, the columns and the new column of the page.

### For readers of the file

`correction` was the last column and is now third from last. The Export button is the only reader of the default columns found in this repository, and it saves the file without parsing it.

## Linked Issues

Refs #14998, #14905. This is one part of each; the rest stays open.

## Merge Danger

**Door:** two-way

**Blast radius:** the audit trail, its exported file, and two dashboard cards

## Type of Change

- [x] New feature

## Testing

- [ ] Existing tests pass (`pnpm test` / `make test`): the suites below ran, the full ones are left to CI
- [x] Added new tests
- [x] Manual testing (browser, described below)

- API, every test file of the audit routes: 7 of 7 files, 145 tests passed.
- API contract suites (`vitest run contract`): 296 files, 9716 tests passed, 3 skipped.
- Integration with a real database and row security, every file that mentions the audit routes: 10 of 10 files, 81 tests passed.
- API type check, sources and tests: passed.
- Web, folders `audit`, `dashboard`, `layout`, `alerts`, `sites`, `tickets`, `stores`, `locales`, together with every test that reads source files: 537 of 537 files, 9849 tests passed, 1 todo.
- `pnpm pre-pr`: 66 passed, 0 failed, 0 skipped, with the API typecheck.
- Seen red before the change: 33 API tests and 37 web tests, and later one test each for Back, the name of an organization that is not listed, and the title of a name that is cut off.
- Real browser with made-up answers, at 390, 1024, 1280 and 1440 px: the page never moves sideways, and "View details" is in view at 390, 1280 and 1440 px. At 1024 px the table scrolls inside its own frame, as it does without the new column.

### Not verified

- The browser check used made-up answers, not a running API. It was made in round 1 and not repeated in round 2.
- The Organization column in languages other than English was not looked at in a browser; the keys exist in all 8 languages.
- No Playwright test was run. None was found that uses the changed parts.
- Left to CI: the full API suite, the full web suite and the remaining integration suites.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] No setting is added or changed.
- [x] UI: no new page. The column is one more in the existing `HistoryTable` of the audit trail (list page) and uses `EntityLink` and `MissingValue`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0. One new word, "Platform", as the admin pages already use it. The reviewed count of Turkish words equal to English goes up by one for it.

## Review summary

Review run: in-session reviewer subagent

Four findings, all handled before this text:

1. The page and the file differed on an organization that is not listed to the caller: both now go without the name.
2. With Back, a page could be remembered with the organization of the page before it: fixed, with a test that failed first.
3. A comment and the docs were wrong about deleted organizations: reworded.
4. When the list of organizations cannot be read, the organization reads "Unknown": kept, documented and tested.

The widths at 1024 and 1280 px were changed after that review, from the browser check.

A second review of the later changes had four findings:

1. After an older failure, a new choice showed the failure and not that it was loading: fixed, with a test that failed first.
2. An older entry of a partner, from before entries recorded their partner, reads "Platform": kept and documented.
3. A part of a page drawn only after Back was pressed could still write its name to the other address: fixed, with a test that failed first.
4. A test of a page that changes its own address did more than the page does: corrected.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MjnnuuiChrqwBDbUxh
~~~

## Round 2

Counts of red tests are from runs before the change of each point.

| point | what changed | seen red |
|---|---|---|
| 1 | `AuditLogViewer.tsx`: rows, requests, "load more", export and open details carry the organization they were asked for. A change drops the former ones and ignores late answers. | 4 web tests: the former rows or the open details were still there. A fifth, for the Activity tab, was green already. |
| 2 | `usePageItemName.ts`, `recentsStore.ts`: one write for name and organization, behind one guard for Back and Forward. `setPageOrg` and `usePageItemOrg` are gone. | 3 tests, later 1 more for a part of a page that is drawn after Back. |
| 3 | `TicketWorkbench.tsx`: a ticket is remembered under `/tickets/<id>` however it was opened, once, with its own name and organization. The board has neither, and loses a name saved with it earlier. | 4 tests: the name stood at the board, or the former organization stayed. |
| 4 | `RecentActivity.tsx`: uses `staleScope` as the other cards do: loading, then the failure with Retry. | 1 test, later 1 more for a choice made after an older failure. |
| 5 | `scope` beside a null `orgId`; "Platform" in row, phone card, details and dashboard, in 8 languages; documentation corrected. | Part of the 12 API tests below, and 3 web tests. |
| 6 | The audit entry of an export names the columns that were sent. | Part of the 12 API tests. |
| 7 | JSON with chosen columns gives `orgId: null`. | Part of the 12 API tests. |

Red in numbers: 12 API tests for points 5, 6 and 7, and 17 web tests for points 1 to 5 (8, then 7, then 2).

The test of the file with an organization's name that holds a comma, a quote and a line break is in `auditLogs_organization.test.ts`. The integration case for point 5 was written after the change and was not seen red; the API tests of the same behaviour were.

Checks of round 2:

- API, audit routes: 7 of 7 files, 145 tests passed.
- API, `npx vitest run contract`: 296 files, 9716 tests passed, 3 skipped. It ran before the last API edit, which is one line of comment.
- Integration, files that name the audit routes: 10 of 10 files, 81 tests passed. Round 1 counted 9.
- API type check: sources and tests each passed, run alone with a larger heap.
- Web, the folders asked for, `src/stores`, `src/locales` and all 204 files that read the source from disk, in one run on the final state: 537 of 537 files, 9849 tests passed, 1 todo.
- `pnpm pre-pr` on the final state: 66 passed, 0 failed, 0 skipped, with the API typecheck.

An earlier run of the tests that read the source had 2 failures: a translation key that was not written out, and the count of Turkish words equal to English. The key is now written out. For the count, the reviewed limit for `common.json` went from 42 to 43, because "Platform" is the Turkish word too.

To know:

- On the board, the open ticket can itself stand in the sidebar's "Recently viewed", since it now has an address of its own. The sidebar was not changed.
- An older entry of a partner can read "Platform", see decision 2.
- No browser check was made in round 2.
