# Handoff: network checks, SNMP templates, peripherals and update rings use the shared list

Branch `fix/monitoring-shared-lists`, on top of `origin/fix/shared-parts-joined-3`. No pull request was opened, as asked; its title and text are under "Pull request text". `origin/main` was not merged.

| # | page | finding (its code, then a few words) | result | note |
|---|---|---|---|---|
| 1 | Network, Results | network monitors: eleven columns, "check now", detail window; does the page get all? | fixed | The page gets every check of the organization, so there is no "cut" line. |
| 2 | Network, SNMP Templates | built-in templates cannot be changed or deleted, and the list says so | fixed | A line above the list says it, a chip marks each one, the row offers View instead of Edit and no Delete. |
| 3 | Peripheral Control, Policies | a fixed most is asked for; the list says when it is cut | fixed | Cut: a line above says "first N of M", sorting is off with its reason, the search is named "the policies shown here". There is no delete in the product today (see Deviations). |
| 4 | Peripheral Control, Activity Log | paged by the server; search and filters in the filter bar and the address | fixed | The vendor search is a filter of the server over all events, for a whole name, and is named so. |
| 5 | Patches, Update Rings | number of devices opens the list it counts; the order of rings is the default | fixed, the device link left | The number of devices is plain text today and no page lists exactly the devices of a ring. See "Decisions for the owner". The number of patches held indefinitely keeps its link. |

Nothing of the five was fixed already, and nothing needs the API.

## What was asked for and where it stands

- Tests of the old behaviour first, green on the old code: done for all five lists (`*.baseline.test.tsx`; they still pass).
- One commit for each list: done; two more commits hold what the review and the repository's own guards found.
- Web only, nothing under `apps/api`, `packages/` or `components/shared/**`: kept.
- `PatchesPage.tsx`: one line changed.
- Texts in 8 locales, unused keys removed: done.
- Docs pages (`network-monitors`, `snmp`, `peripheral-control`, `update-rings`, `patch-management`, `discovery`): searched; no text there is wrong now, so none was changed.
- Playwright: `e2e-tests/tests/patch-held-versions.spec.ts` uses the new test id of a ring's Edit. It was not run.

## Deviations, and why

- **Policies, "disable and delete ask as today":** the list has no delete today, so none was added. Switching off and on asks with the same texts as before.
- **Activity:** no sort is offered, because the endpoint takes no order; the headers say so. The page size stays 50. A period that is too long or the wrong way round is not asked for; the page says what is wrong, as before.
- **Update rings:** the list had 8 rings on a page. It now has the shared page sizes, 50 by default.
- **Update rings:** Delete moved from a button in the row to the row menu; Edit stays beside it.
- **Update rings:** the explanation of "Held indefinitely" was the tooltip of the column header. It is now the tooltip of the number.
- **Network checks:** a paused check has an "Inactive" chip instead of a dimmed row. "Run check now" is not offered for checks that belong to all organizations, and only with `devices:execute`; "New check" needs `alerts:write`.
- **SNMP templates:** a refused delete is a toast now, not a line in the page. The open template is marked at its name, because the shared list cannot highlight a row.
- **SNMP templates:** with unsaved changes in the editor and another tab open, only the editor stays mounted. Before, the hidden list stayed too.
- **Old addresses** (`checkType`, `checkStatus`, `event`, `type`, `vendor`, `deviceClass` and so on) still open the same rows. They are rewritten to the shared `filters=` form.
- **Other files touched:** `MonitoringPage.tsx`, `monitoringHash.ts`, `MonitorDetailModal.tsx`, `PeripheralPage.tsx`, `RingEditor.tsx` and `patchesHash.ts`, so that each list keeps its keys only on its own tab and across an open record.
- The Spanish and Turkish words for "update rings" were wrong and are corrected.

## What the shared list lacks (for the next waves)

The lines below are proposals; nothing in `components/shared/**` was changed.

- `ListColumn` has no explanation for a header. Proposed: `hint?: string`, set as `title` on the header's button.
- No way to mark the open record. Proposed: `isCurrentRow?: (row) => boolean`, which sets `aria-current` and the background.
- Under a failed page the list draws no pager, so a person on page 2 or later could not go back. The activity log draws its own `ListPager` there. Proposed: keep the pager under `error` when `page > 1`.
- The timeout state cannot be given a page's own text; `states.timeout` is missing.
- A static source has no notice for "these rows are old, the last read failed". Each page draws its own above the list. Proposed: `staleError?: LoadError` on the static source.
- `ObjectList` has no `knownTabs`, as `useListFilterHash` has. A list that mounts before the page has read its tab writes its keys into the wrong tab. `PeripheralPage` and `MonitoringPage` therefore wait for the address before they mount a list.

## What the next waves must know

- The shared list draws each row twice in a test, in the table and in a phone's card. `components/patches/ringListTestKit.ts` shows a small helper for it.
- A new page's filter fields come from an exported `…FilterFields(t)` and are listed in `components/devices/pageFilterFieldLabels.test.tsx`.
- Another pull request that changes `PatchesPage.tsx` meets one changed line here, and changed queries in `PatchesPage.*.test.tsx`.
- A test that presses a ring's Delete must open the row menu first.

## What to look at in a browser

Look at each page at 390, 1024 and 1280 px: nothing may push the page sideways, and the row actions stay visible.

1. **Network, Results** (`/monitoring#results`). Data: one organization with more than 50 checks, one of them paused, one managed by a monitor, one that belongs to all organizations. Sort by status, go to page 2, run a check from the row menu: the page and the sort stay, and the row shows the new state. The check of all organizations has no "Run check now".
2. **Results from an asset.** Data: an asset with more than 50 checks. Open `/monitoring?assetId=<id>#results&checks.page=2`: page 2 of that asset's checks opens.
3. **Network, SNMP Templates** (`/monitoring#templates`). Data: built-in and custom templates, one custom one in use. The line about built-in ones stands above the list. View on a built-in one, Edit and Delete on a custom one; deleting the one in use is refused with a message that names it.
4. **SNMP templates, unsaved.** Type into the editor, open Results, come back: the text is still there, and the address of Results has no `templates.` keys.
5. **Peripheral Control, Policies** (`/peripherals#policies`). Data: several policies, one of all organizations. Open one by its name, type a search and choose an order in the list below, close the form: both stay. Switch a policy off and on: each asks first, and the row changes in place.
6. **Policies, cut.** Data: more than 500 policies. The line above the list, the disabled sort with its reason, and the renamed search.
7. **Peripheral Control, Activity Log** (`/peripherals#activity`). Data: more than 100 events in the last 24 hours, some blocked. Filter by event type, go to page 2, press Refresh: the page stays. Open "Allow…" on a blocked event, press Refresh: the form stays.
8. **Activity, failed page.** Make the read of page 2 fail. The failure names the activity, a pager leads back, and Retry reads page 2 again.
9. **Patches, Update Rings** (`/patches#rings`). Data: at least three rings with different orders, one with patches held indefinitely, one that no policy uses. They start in rollout order. Search, sort, open a ring with Edit, cancel: search and sort stay. The held number opens the Patches tab with those patches.
10. **Update rings for a technician without access to all organizations.** Edit and Delete are there but disabled, and say why.
11. **Switch the organization** on each of the five pages while a row's question is open: the question and the old rows are gone at once.

## Review

One reviewer subagent read the whole diff. Review run: in-session reviewer subagent. It found nothing of high severity. Its eight findings were all real and are fixed in `fix(web): monitoring lists keep the page, the search and the address`:

1. Retry and Refresh after a failed activity page went to page 1.
2. Closing a policy dropped the search, order and page chosen while it was open.
3. The hidden list of templates could write its keys into another tab's address.
4. A late stored copy of a policy could ask about a policy of the former organization.
5. A failed refresh of an empty activity list showed a general message.
6. On the way back from a failed page two pagers were shown, and "Allow…" did nothing until the answer came.
7. A link to page 2 of an asset's checks opened page 1.
8. Two tests claimed an open form without opening one.

## Seen red

- New tests of the lists on the old components: network checks 14 to 15, SNMP templates 13, policies 9, activity 9, update rings 7.
- New tests for the review findings, before the fixes: 8 (6 in peripherals, 2 in monitoring).

## Checks

- Folders changed (`npx vitest run src/components/{patches,peripherals,snmp,monitors,monitoring,security}/`): 224 of 224 files, 4,291 tests passed.
- `src/components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales` and every other web test that reads the source from disk: 345 files, 344 passed and 1 failed (`pageFilterFieldLabels.test.tsx`, which wants each page's filter fields listed). Fixed, and that file passes since. The web tests that read the source from disk are 204 files; all 204 ran.
- After that last code change again: `peripherals`, `monitors`, `snmp` 19 of 19 files (248 tests); `src/lib/i18n`, `src/locales` and the `no-*` guards 81 of 81 files (1,714 tests); `pageFilterFieldLabels` passed.
- `pnpm pre-pr`, complete, on the last commit: 67 passed, 0 failed, 0 skipped. It includes lint, `astro check` of the web app and the API typecheck.
- No API file was changed here, so no API tests were run.

## Not verified

- Nothing was looked at in a browser, so the layout at 390, 1024 and 1280 px is not checked.
- The Playwright spec was adapted and not run.
- The whole web suite was not run; it is left to the CI of the pull request.

## Refused calls

None.

## Private note

One private note for the orchestrator: look at `apps/api/src/routes/monitors.ts`.

## Decisions for the owner

1. **The number of devices of a ring.** The brief says it opens the list it counts "as today", but today it is plain text. The ring filter of the Compliance tab shows the patches approved in the ring, not its devices, so a link there would count something else. Left as plain text. A device filter for the ring would need the API. Recommended: a wave of its own.
2. **Page size of the rings,** 8 before and 50 now like every shared list. Recommended: keep.

## Release note

Network checks, SNMP templates, peripheral policies, the peripheral activity log and update rings now have the same list as the rest of Breeze: choose and sort columns, filter and search, and share or bookmark the view, which stays when you open and close a record. Delete for an update ring is now in the row's menu.

## Pull request text

Title: `feat(web): network checks, SNMP templates, peripherals and update rings use the shared list`

```markdown
Refs #14941, #14968, #14971, #15038, #14905

Five lists now use the shared list: columns and their chooser, sort, pages, filters and search in the address, a menu on each row, cards on a phone and the shared states.

- **Network checks** (Network, Results): sorted, searched and paged over all checks of the organization. A link with an asset and a page opens that page.
- **SNMP templates:** a line above the list says that built-in templates cannot be changed or deleted; they offer View only.
- **Peripheral policies:** when the server sends only the first ones, the list says how many of how many, offers no order, and names its search after what is shown.
- **Peripheral activity:** paged by the server. Filters and the vendor search look at all events. Retry after a failed page reads that page again.
- **Update rings:** the rollout order is the default. The search and the order stay when a ring is opened and closed. Edit stands beside the row, Delete in its menu.

Old links keep opening the same rows. Each list writes into the address only on its own tab. Requests, questions before an action and the links that lead here are unchanged, held by baseline tests that were green on the old code.

Web only. `components/shared/**` is unchanged.

## Settings

No setting is added.

## Evidence

- Folders changed (`npx vitest run src/components/{patches,peripherals,snmp,monitors,monitoring,security}/`): 224 of 224 files, 4,291 tests passed.
- `src/components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales` and every other web test that reads the source from disk: 345 files, 344 passed and 1 failed (`pageFilterFieldLabels.test.tsx`, which wants each page's filter fields listed). Fixed, and that file passes since. The web tests that read the source from disk are 204 files; all 204 ran.
- After that last code change again: `peripherals`, `monitors`, `snmp` 19 of 19 files (248 tests); `src/lib/i18n`, `src/locales` and the `no-*` guards 81 of 81 files (1,714 tests); `pageFilterFieldLabels` passed.
- `pnpm pre-pr`, complete, on the last commit: 67 passed, 0 failed, 0 skipped. It includes lint, `astro check` of the web app and the API typecheck.
- No API file was changed here, so no API tests were run.

## Not verified

- Not looked at in a browser; the layout at 390, 1024 and 1280 px needs a look.
- `e2e-tests/tests/patch-held-versions.spec.ts` was adapted and not run.
- The whole web suite is left to CI.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MkD8tKcxLmZXWADtpm
```
