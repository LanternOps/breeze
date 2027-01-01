# Handoff: audit details and activity errors

Branch: `fix/audit-details-and-activity-errors`, on top of `origin/fix/shared-parts-joined-23` (4324d8bb). No pull request was opened, as the brief asks. `origin/main` was not merged.

| # | page | finding | result | note |
|---|---|---|---|---|
| A1 | Audit log, details of an entry | person and object are plain text | fixed | List and details now draw both with the same two parts, `AuditActorName` and `AuditResourceName` in `AuditLogDetail.tsx`. Deleted objects, types without a page and objects the person may not open stay text. |
| A1 | Organization, Activity tab, details | the same | fixed | Same component (`OrgActivityTab.tsx` mounts `AuditLogViewer`). |
| A2 | Audit log, list | a name links to a page without that person | fixed | `useLinkableUsers` in `AuditLogViewer.tsx`. |
| A2 | Audit log, details | the same | fixed | The list hands its set to the details, so `/users` is read once and not at each opening. |
| A2 | Organization, Activity tab, list and details | the same | fixed | Same component. |
| A3 | Audit log and Activity tab, filters, User | the list offers an entry that Apply refuses | fixed | The entry reads: Keep the text “Nobody”. It stays first, and the closed field shows only the text. |
| A4 | Audit log and Activity tab, filters, User | two people with one name look alike | fixed | The email stands on a line of its own and wraps; it is never cut. Done from the picker, see "Lines for files that are not mine". |
| A5 | Device, Activities | an error takes the place of the filters | fixed (half was fixed already) | On the base the filters already stayed: `DeviceEventLogViewer.tsx` 457 drew the error below them, and 377 hid the total. New: the error stands inside the list's card in a `StateRegion`, before the check for loading, and Retry keeps the focus. |
| A6 | Device, Activities | an older answer can replace a newer one | fixed (the visible fault was gone already) | On the base `setFilter` (265) already reset the page in the same step, and `newestRead` (294) dropped late answers. New: it reads with `useRead`, which also ends the older request. |

Per point:

- A1: **closed**
- A2: **closed**
- A3: **closed**
- A4: **closed**
- A5: **closed**
- A6: **closed**

## Pull request text

```
fix(web): audit details link as the list does, and an error leaves the activity filters in place
```

```markdown
Refs #14905

## What changes

**Audit log, and the Activity tab of an organization**
- The details of an entry link the person and the object, by the same functions as the list. An object that is gone, has no page or cannot be opened stays text.
- A person's name is a link only when that person stands on Settings, Users (`useLinkableUsers`), in the list and in the details.
- In the User filter, a typed text that finds nobody is offered as: Keep the text “Nobody”. The closed field shows the text alone. The entry stays first, so Enter never takes somebody else.
- In the list of that filter the email stands on a line of its own and is never cut, so two people with one name can be told apart.

**Activities of a device**
- A failed read is drawn inside the card of the list, with Retry. Filters and search stay, and no total is shown.
- It reads with `useRead`: changing a filter ends the older request. A server that never answers still ends in an error with Retry after 30 seconds.

New text `audit.auditFilters.keepText` in all 8 locales. No API change, no new setting.

## Evidence

- `npx vitest run` over the changed folders, `components/alerts`, `components/organizations/record`, `components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales` and every web test that reads the source from disk: 923 of 923 files, 16,289 tests passed, 1 todo.
- `pnpm pre-pr`: 69 passed, 0 failed (lint, contracts, and the typechecks of API, docs, web with `astro check`, and shared). An earlier run on the same code had one contract, `scripts/ci-shepherd/facts.test.mjs`, stop at its time limit. That file is not touched here; alone it passes 20 of 20.
- In Chromium, both components with made-up answers at 390, 1024 and 1280 px: links, the whole email, the kept text, the error card and the focus after Retry. Nothing pushes the page sideways.

## Not verified

- Not run against a real API or a seeded stack.
- The rest of the web suite is left to CI.
- No Playwright spec uses these controls, so none was changed and none was run.

Review run: in-session reviewer subagent

🤖 Generated with [Claude Code](https://claude.com/claude-code)
```

## Release note

In the audit log, the details of an entry now link to the person and the object, and a name is a link only when that person is on your Users page. When a device's activities cannot be loaded, the filters stay on the page, so you can change them or retry.

## Decisions for the owner

1. **The closed User field now reads `Sam Lee (sam@example.com)`** instead of `Sam Lee · sam@example.com`. The shared list takes one text per entry, and brackets read well on one line and on two. Recommendation: keep it until the shared list has a second line of its own.
2. **Names turn into links a moment after the list appears**, because `/users` is read after the entries. Until then, and when that read fails, they are text. The alerts do the same. Recommendation: keep it.
3. **While activities load, the card shows the shared skeleton** in place of the page's own spinner. It appears after 300 ms, and at once after Retry. Recommendation: keep it.

## Deviations

- The sentence at the top of the details ("Updated device on …") keeps the object's name as text. The link stands below it in the line "Resource".
- Long names wrap inside the details; in the list the link still cuts them.

## Lines for files that are not mine

1. `components/billing/shared/OrgCombobox.tsx`: give `OrgComboboxOption` a `detail?: string`, and draw it inside the option's button as `{o.detail && <span className="block break-all text-xs text-muted-foreground">{o.detail}</span>}`, with the `truncate` on a span around the name. `AuditUserPicker` can then drop `LIST_LINES`, which today reaches into the list by CSS.
2. `stores/auth.ts`, `fetchWithAuth`: its limit of 30 seconds applies only when the caller passes no `signal`, so a `useRead` loader that passes one can wait without end. I set the limit in `DeviceEventLogViewer.tsx`. `readUsers` in `AuditUserPicker.tsx` had the gap before and still has it. One place for all: `const signal = externalSignal ? AbortSignal.any([externalSignal, AbortSignal.timeout(timeoutMs)]) : controller!.signal;`
3. `components/alerts/useLinkableUsers.ts` now serves the audit log too, and its warning still starts with `[alerts]`. A move to `components/shared` would fit.

## Review

Review run: in-session reviewer subagent. Two findings, both fixed:

1. The change to `useRead` had lost the 30 second limit of the activities read. Fixed, with a test that was seen red.
2. The test for Retry did not prove "at once". It now asks without waiting.

## Checks

- `npx vitest run` over the changed folders, `components/alerts`, `components/organizations/record`, `components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales` and every web test that reads the source from disk: 923 of 923 files, 16,289 tests passed, 1 todo.
- `pnpm pre-pr`: 69 passed, 0 failed (lint, contracts, and the typechecks of API, docs, web with `astro check`, and shared). An earlier run on the same code had one contract, `scripts/ci-shepherd/facts.test.mjs`, stop at its time limit. That file is not touched here; alone it passes 20 of 20.
- In Chromium, both components with made-up answers at 390, 1024 and 1280 px: links, the whole email, the kept text, the error card and the focus after Retry. Nothing pushes the page sideways.
- Docs search for changed controls and texts: nothing to change.
- All of this ran on the last code commit, except the browser check. That one came before the 30 second limit was added.

## Seen red first

- A1: 3 tests (links in the details; the "Resource" line of a deleted object and of one without a page).
- A2: 2 tests (a person who is not listed; a list of users that cannot be read).
- A3: 1, A4: 1, and the name of the closed field: 1.
- A5: 2 tests (error inside the card; Retry shows loading at once).
- A6: 1 test. Only its part "the older request is ended" was red. One request, page 1 and the dropped late answer were right already.
- The 30 second limit: 1 test.

One test was green from the start, as a guard: an object the person may not open, and an agent, stay text in the details.

Four older test files were changed because the behaviour they describe changed or `/users` is now read: `AuditLogViewer.phone`, `AuditLogViewer.hash`, `AuditLogDetail` and `AuditLogDetail.correcting`.

## What to look at in a browser

1. **Audit log**, with an entry by a person on Settings, Users about a device that exists. Open "View details": name and device are links, and open the same pages as in the list.
2. **Audit log**, with an entry by a person of a customer organization, or whose account was removed. The name is text in the list and in the details.
3. The same two on an **organization's Activity tab**.
4. **Audit log, Filters, User**: type a name nobody has. The first entry reads Keep the text “…”. Press Enter: the field shows only the text. Apply says "Pick the user from the list."
5. The same field with **two users of one name**, one with a long email. Both emails can be read in full, also at 390 px.
6. **Device, Activities**, with the events request blocked or answered with 500 in the browser tools, and a category chosen. The error stands in the card, the filters stay, there is no total, and Retry keeps the focus. Unblock and change the category: the rows come back.
7. **Device, Activities** with more than 100 events: go to page 3 and change the category. One request leaves, for page 1.

## For the next waves

- `AuditActorName` needs the set from `useLinkableUsers`. Call that hook once per page, not per row.
- A loader for `useRead` that passes its `signal` on needs a time limit of its own (see above).

## Not verified

- Not run against a real API or a seeded stack; the browser check used made-up answers.
- The whole web suite was not run. No API test was run, since nothing there changed.
- No Playwright spec uses these controls; none was changed or run.
- The docs pages do not quote any text that changed.

## Refused calls

None.
