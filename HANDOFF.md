| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | Header, notifications bell (every page) | rule 15: a failed read wiped the rows and the number and the panel said "No notifications yet." | fixed | was `NotificationCenter.tsx:414` and `:710-720` in the base. The rows and the number stay, with "This could not be refreshed. What is shown may be out of date."; a bell that never got an answer says "Could not check for notifications" |
| 1 | Header, notifications bell | rule 15: every 30 s refresh replaced the rows with the loading text | fixed | was `NotificationCenter.tsx:380` |
| 4 | Organization switcher, Alerts line | rule 5: "N critical" opened all alerts | fixed | opens Alerts filtered to critical, active and acknowledged: what `apps/api/src/services/orgSummary.ts` counts |
| 4 | Organization switcher, Tickets line | rule 5: "N open" must open those tickets | was fixed already | `/tickets` opens on the Open queue, whose request is `statusGroup=open`. A test holds it now |
| 4 | Organization switcher, Devices line | rule 5: "N" must open those devices | was fixed already | `/devices` opens on the devices with an agent, without the removed ones. A test holds it now |
| 4 | Organization switcher, Sites line and the lines without a number | open the page | was fixed already | `orgSwitcherDestinations.ts`, `destinationTarget` |
| 4b | Sidebar | entries open the whole page | left | by the decision in the brief; `Sidebar.tsx` is unchanged |
| 22 | Command palette, "New device" | rule 8: opened the list, not the dialog | fixed | was `CommandPalette.tsx:196`. Opens `/devices#add-device`; on Devices itself the dialog opens over the list and its filters stay |
| 22 | Recent, Time Sync page | rule 11: never appeared | fixed | was `recentsStore.ts:69` |
| 22 | Fixed pages under `/devices` | three lists of the same names | fixed | one list, `lib/deviceStaticPages.ts`, read by all three; a test compares it with `pages/devices` on disk |
| 25 | Header, account menu | "Activity Log" opened a page named "Audit Trail" | fixed | was `Header.tsx:746` |
| 25 | Software Inventory, Software Policies | both browser titles said "Software" | fixed | `locales/*/pages.json`, all 8 languages; a test compares them with the sidebar |

# Handoff: the top bar, the switcher and the palette open what they say

- Work branch: `fix/shell-says-what-it-counts`, based on `origin/fix/shared-parts-joined-15`, pushed.
- **PR number and URL:** none. No pull request was opened, as instructed. Its text is below.

## Pull request text

Title: `fix(web): the top bar, the switcher and the palette open what they say`

```markdown
## Summary

- **Bell:** when a refresh fails, the rows and the unread number stay, and the panel says that they may be out of date. A bell that never got an answer says so and offers Retry; it does not call the inbox empty. A refresh no longer swaps the rows for a loading text. Of two answers the newer one counts, and a change that fails takes back only itself and then reads the list again.
- **Organization switcher:** "3 critical" opens those three alerts (critical, active and acknowledged).
- **Command palette:** "New device" opens the Add device dialog, also on the Devices page, where the filters of the list stay. It is offered with the grant that the dialog asks for.
- **Recent:** Time Sync is kept like the other fixed pages under Devices. Recent, the switch of the organization and the switcher read one list of these pages, and a test compares it with the files on disk.
- **Names:** the account menu says "Audit Trail", the name of the page, and shows it with the grant of that page. Software Inventory and Software Policies have their own browser titles.

## Linked Issues

Refs #14905

This is one part of the issue: the findings 1, 4, 22, and from 25 the account menu and the two Software titles.

## Merge Danger

**Door:** two-way

**Blast radius:** the header of every web page

## Type of Change

- [x] Bug fix

## Testing

- [x] Existing tests pass
- [x] Added new tests
- [ ] Manual testing

- `vitest run` on `src/components/layout`, `src/components/shared`, `src/stores`, `src/lib`, `src/locales` and every web test that reads source from disk: 708 of 708 files, 11936 tests passed, 1 todo. That is 708 of the 3487 web test files.
- `pnpm pre-pr`: 68 passed, 0 failed, 0 skipped
- The new tests were seen failing before each fix.

Left to CI: the rest of the web suite, the API, agent and integration suites, E2E. Nothing outside `apps/web` changed.

### UI coherence

No new page, table, filter, overlay or tab strip. The states of the bell are the shared `StateRegion`, `LoadErrorState`, `ErrorState`, `LoadingState` and `ReadFailed`; its changes go through `runAction`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0. No new noun.

### Not verified

- Nothing was looked at in a browser, at any width.
- The translations were not read by a native speaker.
- No Playwright spec was run. None uses a control that changed.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included
- [x] UI coherence statement: see above

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MhCwe6VBLNcFs4v5TU
```

## What was asked and where it stands

- Point 1, bell: done.
- Point 4, switcher: done for alerts; tickets and devices were right and are now held by tests.
- Point 4b, sidebar: nothing changed, as decided.
- Point 22, palette and Recent: done.
- Point 25, only the account menu and the two titles: done.
- One list of the fixed pages under `/devices`, tested against the disk: done.

## Deviations

1. `src/lib/deviceStaticPages.ts` is a new file. The brief asked for one list and named no place.
2. `src/locales/humanizedKeyBaseline.json` lost one line, because its test fails on a key that is gone (`layout.header.activityLog`).
3. `src/lib/i18n/translationCoverage.test.ts`: four languages had an allowance for "Software" twice. The titles are translated now, so each allowance is 2 lower.
4. The bell's changes (mark read, mark all, clear) now go through `runAction`. A failure used to put an English sentence in the place of the whole list; it is a translated toast now.
5. Four existing tests of the bell got `registerOrgIdProvider` in their mock of `stores/auth`, because the shared states import the organization store.
6. The palette's "New device" and the account menu's "Audit Trail" are shown with the grant that their target asks for.

## What to look at in a browser

1. Bell with rows, one unread. Block `/notifications` in the browser's developer tools, wait 30 s: the rows and the number stay, with the notice and Retry. Unblock, press Retry: the notice goes.
2. Reload with the request still blocked: a small mark on the bell instead of a number; the panel says that the notifications could not be loaded.
3. Keep the panel open for more than 30 s: the rows do not flicker.
4. Two organizations, one with critical alerts. In the switcher highlight that one and click "N critical" from Devices, from Alerts under the other organization, and a second time after clearing the filter on Alerts. Each time the list shows N rows.
5. Palette, "New device": from the dashboard, and from Devices with a filter set (the filter must stay).
6. Open Devices > Time Sync, then the palette: Time Sync is under Recent.
7. Account menu: "Audit Trail". Browser tabs of Software Inventory and Software Policies.
8. The panel at 390, 1024 and 1280 px in German, with the notice of step 1.

## What the next waves must know

- A new file or folder under `pages/devices` must be added to `lib/deviceStaticPages.ts`; its test fails until it is.
- A link to a list page with `?orgId=` and a hash works once per visit. The page takes `orgId` off the address, but the router still remembers it, so the same link clicked again on that page swaps nothing. `OrgSwitcherPane` therefore leaves `orgId` out when the page of that organization is already open. Other places that build such links from the header need the same.
- A test that mocks `stores/auth` and draws the header or the bell needs `registerOrgIdProvider: vi.fn()`.

## Release note

The notification bell keeps your notifications on screen when a refresh fails, and tells you that they may be out of date. "Critical" in the organization switcher now opens exactly those alerts, and "New device" in the command palette opens the Add device dialog.

## Decisions for the owner

1. The Devices line of the switcher shows two numbers ("42 · 3 offline") and one click opens the 42. Recommendation: leave it; the line is named after the devices, and a second target inside one button is hard to use.
2. Clearing or marking notifications shows no toast when it works, because the rows themselves change. Recommendation: leave it.

## Review

Review run: in-session reviewer subagent. It found three things, all fixed:

- A second click on the same critical number, on Alerts, changed nothing.
- A bell change that failed took back another change made meanwhile.
- A test claimed that Alerts is loaded anew but only checked the address. It now checks the second click on the real page.

The fixes were made after that review and were not reviewed again.

## Checks

| check | result |
|---|---|
| `vitest run`, folders changed, `components/shared`, `src/locales` and all tests that read source from disk | 708 of 708 files, 11936 passed, 0 failed, 1 todo |
| `translationCoverage.test.ts` again, after its allowances were lowered (after the run above) | 48 passed |
| `vitest run` of the palette and the feature maturity contract again, on the last commit (a type-only change after the big run) | passed |
| `pnpm pre-pr`, after the last code change | 68 passed, 0 failed, 0 skipped |
| `pnpm pre-pr`, the run before that | 67 passed, 1 failed: `astro check` found one type error in the new palette code (`CommandPalette.tsx`), fixed in the last commit |
| Docs (`apps/docs/src/content/docs`) for the renamed controls | nothing to change; "Activity Log" there is the peripheral page |
| E2E specs for the changed controls | none uses them; none was run |

Seen red before the fix: the rows and number after 403, 500, 503 and a broken request; the loading text over the rows; the older answer; an answer from before a click; two changes at once; the read after a failed change; the alerts target and the second click on it; "New device" elsewhere and on Devices; "Audit Trail"; the titles; the list of fixed pages (its file did not exist). Green from the start, because the code was right: the tickets and devices lines, the lines without a number, the server render of the bell.

Refused calls: none.

Not verified: anything in a browser; the translations by a native speaker; the rest of the web suite; API, agent, integration and E2E suites.

## Per point

- 1: **closed**
- 4: **closed**
- 4b: **closed**
- 22: **closed**
- 25: **open**: only the account menu and the two Software titles were in this package; the other parts of the point were not looked at.
