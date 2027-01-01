| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | Audit Trail, and an organization's Activity tab | `audit/AuditLogViewer.tsx`, hand-drawn table | fixed | A card opens its details in place ("Full Details") and the detail view ("View details"). Newest first only, as before. |
| 2 | Event Logs | `logs/LogSearch.tsx`, hand-drawn table | fixed | The whole message is the title of the card; long words break. |
| 3 | DNS security, Events tab | `dnsSecurity/DnsSecurityEventsTab.tsx`, hand-drawn table | fixed | Allow or Block is on the card, for the same people as in the table. |
| 4 | Device, Change History tab | `devices/DeviceChangeHistoryTab.tsx`, hand-drawn table | fixed | No second, narrower form exists; see Deviations. |
| 5 | Device, IP History tab | `devices/DeviceIpHistoryTab.tsx`, hand-drawn table | fixed | A long interface name also made the interface filter wider than the phone; fixed here. |
| 6 | Device, Effective Configuration tab | `devices/DeviceEffectiveConfigTab.tsx`, Precedence table | fixed | Its table only. |
| 7 | Device, Boot Performance tab | `devices/DeviceBootPerformanceTab.tsx`, two hand-drawn tables | fixed | Startup items keep their sorts; on a phone they are in a "Sort by" select above the cards. |

On `main` of this session's day all seven files still drew their own table, so none was fixed already.

## What was asked and where it stands

- Seven lists readable on a phone with `ListTable`/`ListCards`, no `ObjectList`: done.
- Filters, "load more", texts, order and requests as before: done, with the exceptions under Deviations.
- Characterization tests first: done. Four files (`*.phone.test.tsx`) describe the columns, links, offered actions and requests, and the cards.
- No list was left out; no "two most important columns first" fallback was needed.
- Branch `fix/histories-on-a-phone`, from `origin/fix/shared-parts-joined-4`. Pushed. No pull request opened.

## Deviations

1. **A small helper outside the shared folder.** `components/history/HistoryTable.tsx` holds what the seven lists need beyond the shared parts: a scrolling box with a head that stays, a line below an opened row, a click on the whole row, text that breaks on cards, and a separate cell for the card. It draws no table of its own; `ListTable` and `ListCards` do.
2. **Change History has no second, narrower form.** It is mounted once, in `devices/DeviceDetails.tsx`, and nothing else reads its endpoint. There was nothing else to keep, so there is one form.
3. **Heads are in sentence case**, no longer in capitals, because `ListTable` owns its head.
4. **The audit head says "Newest first" in words** (tooltip and screen readers) in place of `aria-sort="descending"`: `ListTable` gives `aria-sort` only to a head that sorts. New text in all 8 languages. The test that looked for `aria-sort` now looks for the words.
5. **The action column of the DNS events has the shared head** "Row actions" (screen readers only), and stays in sight at the right edge.
6. **A missing value is the shared dash** ("Not reported" for screen readers) where a cell was empty or a hand-written dash.
7. **On a phone, change history and IP history scroll with the page.** Startup items keep a box of their own, because Boot History follows below.
8. **A boot is opened by a real button too.** Before, only a click on the row opened it, so the keyboard could not.
9. **Older tests look inside the table** (`history/tableScreen.testUtils.ts`), since each line is now in the DOM as a row and as a card.
10. Device cards on a phone have a narrower margin (`max-md:p-4`), to leave room for the list.
11. An unused text was removed in all 8 languages (`deviceBootPerformanceTab.text`).

## What the shared parts lack

Nothing under `components/shared/**` was changed. These lines would let most of `HistoryTable` go:

- `ListColumn`: `fixedSort?: 'ascending' | 'descending'`, drawn as `aria-sort` on a head without a button. Restores the audit head's `aria-sort`.
- `ListTable`: `maxHeight?: string`, which puts the height on its scrolling box and makes its `thead` sticky.
- `ListTable`/`ListCards`: `onRowClick?(row)`.
- `ListColumn`: `cardCell?(row)`, a cell for the card where the one of the table is made for a column's width.
- `ListCards`: `wrap-anywhere` on its cards, so that no list has to ask for it.

## Steps in the browser

At 390 and 320 wide unless a step says otherwise. Nothing may scroll sideways.

1. Audit Trail, with entries by a person, by a device, one failed, one with a correction: each is a card. "Full Details" opens below the card, "View details" opens the view. "Load more" adds cards.
2. An organization, Activity tab: the same list, for that organization only.
3. Event Logs, with a message longer than three lines and one with a long path: the message is whole. With all organizations selected, a card names the organization.
4. DNS security, Events, as a person who may change rules: Block and Allow on the cards, then the confirmation as before. As a person who may not: no such button.
5. Device, Change History, with more than 100 changes: filters, "Load more".
6. Device, IP History, with more than 25 addresses and one IPv6 address: filters, next page, last page.
7. Device, Effective Configuration, with policies on two levels: Precedence shows one card per policy, and a replaced one says by which.
8. Device, Boot Performance, with at least two boots: change "Sort by" above the startup items; tap a boot to open and close it.
9. At 1024 and 1280: steps 5, 6 and 8 with enough lines to scroll. The head of the table stays in sight. In steps 1 and 4 the row actions are in sight without scrolling sideways.

## Pages to look at

`/audit`, `/logs`, the DNS security page (Events tab), an organization's Activity tab, and a device's Change History, IP History, Effective Configuration and Boot Performance tabs. Each with lines, with no lines, and with a filter that matches nothing.

## What the next waves must know

- A list with `ListTable` is in the DOM twice. Use `tableScreen` in tests, or the test ids `<list>-table-row-<id>` and `<list>-cards-card-<id>`.
- The test id `change-history-row` is gone; use `change-history-table-row-<id>`.
- `HistoryTable` is for histories and logs without selection. A list of objects with selection belongs in `ObjectList`.

## Pull request text

fix(web): histories and logs are readable on a phone

```
## Summary

- Seven histories and logs showed one or two columns on a phone. They now show each line as a card: Audit Trail (also an organization's Activity tab), Event Logs, DNS events, and a device's Change History, IP History, Effective Configuration and Boot Performance.
- All seven use the shared `ListTable` and `ListCards`. Filters, "Load more", order and requests are unchanged.
- A log message is the title of its card and is never cut off. Audit entries open in place and in the detail view from a card too. Allow and Block are on a DNS event's card. Startup items keep their sorts on a phone.

Small visible changes on a wide screen: column names are in sentence case, a missing value is the shared dash, and a boot can be opened with the keyboard.

`components/history/HistoryTable.tsx` is a thin wrapper over the shared parts: a scrolling box with a head that stays, a line below an opened row, and text that breaks on cards.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** seven read-only lists in the web app

## Type of Change

- [x] Bug fix

## UI coherence (section 6)

- Page type: no new page. Four tabs of a device's record, one tab of an organization's record, two list pages (Audit Trail, Event Logs) and one tab of the DNS security page.
- Shared parts: `ListTable`, `ListCards`, `MissingValue`, `EntityLink`, `DeviceCell`. Filters, paging and overlays are the existing ones.
- Hand-written tables, overlays, tab strips, search boxes and formatters added: 0. Hand-written tables removed: 8.
- New nouns: none.

## Testing

- [x] Existing tests pass
- [x] Added new tests
- [x] Manual testing (described below)

Commands, all in `apps/web` unless noted:

- `vitest run` on the changed folders, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales`, every web test that reads source from disk, and every test that names one of the changed components: 821 of 821 selected files ran; 820 passed, 1 failed (14,449 tests passed, 1 failed, 1 todo). The failure was the search box guard, which did not know the new helper as a list. Fixed; the guard and every test file edited afterwards passed on re-run (3 files, 27 tests; 30 files, 371 tests).
- `pnpm lint`: no findings.
- `astro check`: 6,754 files, 0 errors.
- `pnpm pre-pr` (repo root), on the final commit: 67 passed, 0 failed, 0 skipped.
- New tests: 5 files. Before the change, the card tests failed because there were no cards; the tests of the table passed.
- Chromium with made-up data: nothing wider than the screen at 320, 390, 1024 and 1280 on all seven lists, also with 120-character words. The heads of change history, IP history and startup items stay in sight while their box scrolls.

**Not verified**

- No running Breeze stack: the browser check used made-up data, not the API.
- No real phone, no Safari, no screen reader.
- Only English in the browser. The other seven languages are covered by tests only.
- Playwright E2E was not run. No spec selects these lists.

Left to CI: the whole web suite, the API, agent and integration suites.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included
- [x] Settings: n/a, no setting is added or changed
- [x] UI coherence: see above
- [x] Operations on several devices: n/a, no table is added

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MgwaArarfQvoev3saG
```

## Release note

On a phone, the audit trail, event logs, DNS events and a device's change, IP, configuration and boot histories now show each entry as a card you can read whole. Row actions and sorting work from the cards too.

## Decisions for the owner

1. **Should a list without sortable heads tell a screen reader how it is sorted?** Now: the audit head says "Newest first" in words. Recommended: add `fixedSort` to the shared `ListColumn` and give `aria-sort` back.
2. **Should startup items scroll in a box of their own on a phone?** Now: yes, as before, because Boot History follows. The other choice is one long page.
3. **Should `HistoryTable` move into the shared folder?** Recommended, in a wave that may change shared parts.

## Review

Review run: in-session reviewer subagent

It compared old and new cell by cell, by reading only. No high or medium finding, four low ones:

1. The audit head lost `aria-sort`: left, needs a shared part (decision 1).
2. The position of a row on page 2 of the IP history, and an unknown total, had no test: tests added.
3. A test named the keyboard but used a click: it now uses the keyboard.
4. Typing in the log search form redraws every loaded line, now as a row and as a card: suspected, not measured, left.

## Checks

| check | result |
|---|---|
| Selected web tests | 821 of 821 files ran: 820 passed, 1 failed; 14,449 tests passed, 1 failed, 1 todo |
| Re-run after the last test edits | 3 files, 27 tests passed; `audit` and `logs`: 30 files, 371 tests passed |
| `pnpm lint` in `apps/web` | no findings |
| `astro check` | 6,754 files, 0 errors, 0 warnings, 510 hints |
| `pnpm pre-pr` on the final commit | 67 passed, 0 failed, 0 skipped |
| Browser, made-up data, 320, 390, 1024, 1280 | nothing pushes the page sideways on any of the seven lists |

The 821-file run was not repeated in full. After it came changes to test files only, and each of those was re-run.

The first two full `pre-pr` and type runs were not green: six type errors in tests, all from one wrong type in `tableScreen.testUtils.ts` (fixed), and an API type check that was interrupted without an error of its own. It passed on the next run.

## What was seen red

- The card tests, on the old code: no cards in the DOM (16 tests). The tests of the table, filters and requests were green on the old code.
- After the change, older tests that found each text twice. They now look inside the table.
- `no-handwritten-list-search`: it asked to delete Event Logs and IP History from its baseline, because it did not see `HistoryTable` as a list. Their search boxes are still hand-written, so the entries stay and the guard now knows `HistoryTable`.
- `HistoryTable.test.tsx` and the tests added after the review were written after the code, and were not seen red.

## Refused calls

None that mattered to the work.

## NOT verified

- A running Breeze stack with real data, and the links and dialogs in a browser.
- A real phone, Safari, a screen reader.
- The seven other languages in a browser.
- Playwright E2E: not run. No spec selects these lists, so none was changed.
- Whether typing in the log search form feels slower with many lines loaded.
- The whole web suite, and the API, agent and integration suites: left to CI.

## Pull request

None opened; the orchestrator opens it from `fix/histories-on-a-phone`.
