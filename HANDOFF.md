# An entry of the audit trail says whose it is

Branch `fix/audit-entries-organization`, on top of `origin/fix/shared-parts-joined-10`. No pull request was opened.

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | Audit answers | list, search, one entry, reports and JSON export did not say whose an entry is | fixed | `orgId` in every answer, `null` for the whole partner. Who may read and what is read are unchanged. |
| 2 | Exported CSV | the file did not say it either | fixed | `orgId` and `orgName`, always the last two columns. All others keep their order and names. |
| 3 | Audit trail | rows, phone card and details did not name the organization | fixed | Column after the time, only with all organizations in view, never on an organization's Activity tab. |
| 4 | Dashboard, Recent activity | no organization with all organizations in view | fixed | Small, below the target. |
| 5 | Recently viewed | tickets, alerts and sites were remembered without an organization | fixed | No extra request. Entries saved earlier stay valid. |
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
- The new helper `usePageItemOrg` stands in `layout/usePageItemName.ts`, beside the one for names.

## Browser steps

Data: a partner with two organizations, one with a long name; an audit entry of each and one of the whole partner; one ticket, one alert and one site.

1. All organizations in view, open `/audit`: "Organization" stands after the time. The entry of the whole partner reads "Partner-wide". A name links to the organization if you may open organizations, otherwise it is text.
2. Open "View details" on a row: "Organization" stands after the time.
3. At 390 px: the card has the organization, and the page does not move sideways.
4. Choose one organization: the column is gone. Open that organization's Activity tab with all organizations in view: no column either.
5. Export the log as CSV: the last two columns are `orgId` and `orgName`.
6. All organizations in view, open the dashboard: the organization stands small below the target in Recent activity. Choose one organization: the line is gone.
7. Open a ticket, an alert and a site, then the dashboard: each has its organization in "Pick up where you left off".

## Release note

With all organizations in view, the audit trail and the dashboard's recent activity now say which organization each entry belongs to, and the exported CSV has it in its last two columns. Recently viewed tickets, alerts and sites show their organization too.

## Decisions for the owner

1. **Quick Support entries.** Their organization is not listed anywhere, so the page reads "Unknown" and the file has the id with an empty name. Recommend: keep; a wording of their own could come later.
2. **Entries of the platform itself.** An administrator of the whole installation also sees these without an organization, and they read "Partner-wide". Recommend: accept until such a view is designed.
3. **Dashboard, organization not known.** The line is left out, as in the alerts card, where the audit trail says "Unknown". Recommend: keep.
4. **`AuditExport.tsx`.** It offers no organization column. Recommend: remove the component if nothing is going to mount it, else add the column there.
5. **Width.** The organization is cut at 128 px in the table (192 px on very wide screens), with the whole name as its title. That keeps "View details" in view at 1280 px. Recommend: keep.

## Shared part

`components/shared/record/RecordPage.tsx`, after `usePageItemName(anchor?.label ?? spec?.title);`, add:

    usePageItemOrg(anchor?.orgId);

It then replaces the call in `SiteRecordPage.tsx`, which passes a `context` with the organization. The alert page passes none, so it keeps its call until it does. The ticket page is not built on it and keeps its own call.

## What the next waves must know

- `orgId` in an audit answer: `null` is the whole partner; absent means that the answer does not say, and must never read "Partner-wide".
- `AuditOrganization` is the one place that turns it into words.
- The file's last two columns are always the organization. Put new columns before them.
- A test that renders the audit trail needs `registerOrgIdProvider` in its mock of the auth store.

## Checks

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

- The browser check used made-up answers, not a running API.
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

- **API answers.** Every audit entry carries `orgId`: in the list, the search, a single entry, the entries of a report and the JSON export. `null` is an entry of the whole partner. Who may read, and what is read, stay the same.
- **Exported CSV.** Two new columns, `orgId` and `orgName`, always last. The other columns keep their order and names. The names are read with one query in the caller's own database context; an organization without a name the caller can read has its id and an empty name.
- **Audit trail.** An Organization column after the time, only with all organizations in view and not on an organization's Activity tab. It links to the organization for a person who may open it. An entry of the whole partner reads "Partner-wide", an organization that is not known reads "Unknown", and no id is ever shown. The phone card and the details have it too.
- **Dashboard.** Recent activity has the organization, small, below the target, with all organizations in view.
- **Recently viewed.** A ticket, an alert and a site are remembered with their organization, from the record the page has already read. Entries saved earlier stay valid.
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

### Not verified

- The browser check used made-up answers, not a running API.
- The Organization column in languages other than English was not looked at in a browser; the key exists in all 8 languages.
- No Playwright test was run. None was found that uses the changed parts.
- Left to CI: the full API suite, the full web suite and the remaining integration suites.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] No setting is added or changed.
- [x] UI: no new page. The column is one more in the existing `HistoryTable` of the audit trail (list page) and uses `EntityLink` and `MissingValue`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0. No new noun.

## Review summary

Review run: in-session reviewer subagent

Four findings, all handled before this text:

1. The page and the file differed on an organization that is not listed to the caller: both now go without the name.
2. With Back, a page could be remembered with the organization of the page before it: fixed, with a test that failed first.
3. A comment and the docs were wrong about deleted organizations: reworded.
4. When the list of organizations cannot be read, the organization reads "Unknown": kept, documented and tested.

The widths at 1024 and 1280 px were changed after that review, from the browser check.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MjnnuuiChrqwBDbUxh
~~~

