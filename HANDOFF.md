# Handoff: a list keeps a person's saved settings on a full page load

PR #15814, https://github.com/LanternOps/breeze/pull/15814 (ready, to `main`, `Refs #13119`). Branch `fix/list-settings-first-load`.

## Round 3

One push, only the three points. Where this section and the rest differ, this section is right.

1. **A refused write of the session.** The tab remembers whose entry it last loaded or stored. A refused write removes the stored entry only when it is that person's and this tab replaces them or signs them out. Any other entry stays. Once this tab has replaced someone, a later entry of the same person counts as another tab's.
2. **A change that waits after its list was left.** Built: the preferred version. Waiting changes belong to the person and the list. A list that opens again shows and takes over the change, later changes go on top, and everything is stored once. This lasts as long as the page does: a full reload still drops a change that waits.
3. **An account that answers `preferences: null`.** The stored preferences are cleared and count as read. **A missing field changes nothing**, and I read that to include the mark: such an answer does not count as having read the preferences, so the list shows the defaults and stores nothing. The API always sends the field.
   Clearing changes neither theme nor language on the screen. Something else does, and is as on `main`: when the account names no language, the screen goes to the partner's default. That stops one person's language from staying for the next, so it was left alone.

| Check | Result |
|---|---|
| `src/stores`, `shared/list`, `DeviceListView` | 98 files, 2,065 tests; 3 failed in the first run (see below), then `shared/list` and `DeviceListView` again: 899 passed |
| `src/lib/__tests__` | 54 files, 869 passed, 1 todo |
| `pnpm pre-pr`, web typecheck included | 60 passed, 0 failed, 0 skipped |

The 3 failures came from the tests, not the code: a change that one test left waiting was taken over by the list of the next one. The setup now clears it; no product code changed for that.

**Seen red:** 9 tests on the code of round 2: 4 for point 1, 3 for point 2, 2 for point 3. The steps of point 2 were also run on the old hook to the end: 25 stored while the screen shows 100.

**Not verified:** no browser run in this round; the three points are covered by tests only. CI is paused and was not started or waited for. No review round, as asked.

## Round 2

One push, on top of round 1. Where this section and the rest differ, this section is right.

**The four points**

1. **No new version of the stored session.** Back to version 2, with `preferencesRead` (missing = not read). An old entry loads without a write. **Going back to version 2 was not enough:** `main` writes the entry on every page load too, and hangs on "Loading" in the same way when the browser refuses the write (seen with the new tests on `main`'s store). What a page load sets is now set in the middleware's `merge`, which writes nothing. After that the page still hung on "Reconnecting", because every renewal of the session writes the entry as well. A refused write of this entry therefore no longer throws; it is noted once in the console. An entry that cannot be parsed no longer hangs the page either.
2. **The list waits five seconds** for the whole account read, then shows the defaults (nothing stored, `owner` null). A later answer is taken over. A change does not make the wait longer. A read older than five seconds is no longer joined, so the next change or Retry asks anew.
3. **Two tabs.** Each change is applied to the newest browser copy, read at that moment. A damaged or missing copy: what the tab shows. The same when the browser refused the last write, because its copy is then older than the tab; without that, the change before would be taken back.
4. **The message** has its own text in all 8 locales, `list.preferences.accountUnread`: "Your saved list settings could not be read. This change only applies until you leave the page." The seven translations were not read by a native speaker.

**Conflict with #15728** (still the only one in the list files). Keep every condition:

```ts
const loadedData = useListData({ source, state: queryState, columns, dataKey, enabled: settingsReady && filterReady && !givesWay && !orgRequired && !held, refreshToken });
const data: ListData<Row, Q> = held || !filterReady || !settingsReady ? { ...loadedData, ...NOTHING_LOADED } : loadedData;
```

Git does not mark the second place: `reportsRows`, further down in `ObjectList.tsx`, must wait for both too. Otherwise the list reports "no rows" to the page while the settings are being read.

```ts
const reportsRows = onSortedRows !== undefined && source.kind === 'static' && settingsReady && filterReady;
```

#15727: no conflict. #15803: none in the list files; its conflicts in `components/flows` are with `main`, not with this branch.

**Checks**

| Check | Result |
|---|---|
| Suites of round 1, part 1, and the locale tests | 514 files, 9,121 passed |
| Part 2 | 650 files, 11,661 passed, 1 todo |
| `pnpm pre-pr` | 60 passed, 0 failed, 0 skipped (before the last merge of `main`) |
| After the last merge of `main`: lists, session store, locales, Monitors | 2,315 passed; web typecheck passed |
| Browser, production build, mocked answers, 390 and 1440 px: the cases of round 1 | 18 of 18 |
| The same: hanging read, late answer, two tabs, storage that refuses every write; on Monitors, Sites, Devices | 24 of 24 |

The browser runs were on the code before the last merge of `main`. That merge touched `ListPager` but no other file of this change. CI is paused and was not started by hand or waited for.

**Seen red:** 13 tests before the four points, 1 for the renewed session, 6 for the review findings.

**Review:** one in-session reviewer subagent, nothing blocking. Six findings fixed (in the PR comment). Not changed:

- Two tabs send their settings to the server on their own. If the first request arrives last, the account's copy lacks the second tab's change until the next change. This browser has both.
- After a refused write and a reload, the older browser copy wins over the newer account copy.
- A column moved here while another tab changed the order swaps places with the one it passes, so that one can move further than expected.
- A browser copy with an empty column list counts as settings: the default columns with its page size.
- When another tab's settings were taken over and then another person signs in on the open list, the first person's page size can stay in the address.

**Not verified:** a real sign-in and a real API, Safari, Firefox, a real phone. A storage that is really full (it was made to refuse every write).

**Correction to round 1:** "10 more tests after the review" were 9; the tenth failed for a wrong test id.

**Decision for the owner:** none new. The one below, about browsers that already hold the overwritten defaults, is still open.

## What changed for whom

- **Everyone who saved list settings:** Monitors and Sites open with them on a full page load, and the next change no longer replaces them with the defaults.
- **Everyone who signs in in a browser without its own copy:** every list, Devices included, waits for the account's settings. This was the wider half of the fault: the sign-in answer carries no preferences, so the lists opened with the defaults and the next change saved those.
- **People without saved settings:** the defaults, as before.

## The points of the brief

1. **Saved settings on a full load.** Yes, for all lists. The list draws no rows and asks for none until the settings are known, so there is no change from default columns to saved ones. A list whose rows come from the server sends one request. Monitors and Sites read their rows in the page itself, twice on `main` and here (before and after the organization is known); no setting is part of those requests, so this was left alone.
2. **The address.** A sort, page or size in it still wins. Nothing is written into it before the settings are known.
3. **Nothing is stored before the read.** A change made meanwhile is shown at once, applied on top of what was saved, and stored then, also when the person has left the list. When the account cannot be read, the defaults show, nothing is stored, and the person is told once.
4. **Other person, refresh, late preferences.** Each shows and stores that person's settings only. A session refresh changes nothing on the screen.
5. **Two copies.** A browser copy still wins. **Finding: yes, a browser that holds defaults written by this fault keeps hiding a better account copy.** Mostly there is no better one, because the fault wrote the same defaults to both places. There is one when another browser saved good settings afterwards, or when the write to the account failed. The stored text does not say whether the defaults were chosen or came from the fault, so the two cannot be told apart. Nothing was built for it. The person repairs it by setting the list once more.
6. **First render.** Server and browser agree at 390 and 1440 px; no hydration error.

## Callers

`useListPreferences` is used by `ObjectList` only. "Gains the wait" means: nothing changes on a normal load; after a sign-in the list waits for the account, and it stores nothing before.

| Caller of `ObjectList` | Does the server draw the list? | What changes |
|---|---|---|
| `MonitorsListPage` (`monitors`) | yes | the full fault: columns, order, sort and size are now kept |
| `SitesPage` → `SiteList` (`settings.sites`) | yes | the size is now kept (the page remounted its list, which hid the rest) |
| `OrgSitesTab` → `SiteList` | no | gains the wait |
| `DeviceListView` and every page that mounts it | no, it draws nothing until it is ready | gains the wait; the old list's local settings are taken over only after the account was read |
| `ScriptList` (`scripts`) | no, the link is read first | gains the wait |
| `FlowsPage` (`flows`) | no, the feature flag is read first | gains the wait |
| `RoleManager` (`settings.roles`) | no, loading state first | gains the wait |
| `CustomFieldsPage` (`settings.custom-fields`) | no, loading state first | gains the wait |
| `AccessReviewList` (two lists) | no, loading state first | gains the wait |
| `OrganizationsBoardPage` (`organizations`) | no, ready state first | gains the wait |
| `OrgDocumentsTab` (`organizations.documents`) | no | gains the wait |
| `SoftwareInventory` (`software-titles`) | no | gains the wait |
| `BackupJobList` (`backup-jobs`) | no | gains the wait |
| `UnassignedDevicesList` | no | gains the wait |
| `SitePoliciesTab`, `SiteAppliedPoliciesList` | no | gains the wait |

## The three neighbours

Tried with `git merge-tree` against this branch.

- **#15727** (`wave-15694`): no conflict. Its visit columns go through this hook's `toggleColumn` and `resetColumns`; read together, that works.
- **#15803** (`wave-15675`): no conflict. It restores ticks once rows are loaded; while the settings are read, the list says it has none, so it waits by itself.
- **#15728** (`wave-15697`): one conflict, in `ObjectList.tsx`, at the call of `useListData` and the line after it. Keep both conditions:

  ```ts
  const loadedData = useListData({ source, state: queryState, columns, dataKey, enabled: settingsReady && filterReady && !givesWay && !orgRequired && !held, refreshToken });
  const data: ListData<Row, Q> = held || !filterReady || !settingsReady ? { ...loadedData, ...NOTHING_LOADED } : loadedData;
  ```

  (`settingsReady` contains `hashReady`.) Its `ready` is the right idea and this uses the same name and meaning: nothing is known to load or draw yet. It is not the same place: that one belongs to the page's filter (`useListState`), this one to the settings (`useListPreferences`). A page can have either.

The three merges were not built or tested, only read.

## Checks

| Check | Result |
|---|---|
| Suites of `shared` (with `shared/list`), `devices/list`, `devices/DevicesPage` and callers, part 1 | 457 files, 8,062 of 8,063 passed; the one was a test fixture, corrected, then 4 of 4 in its file |
| Callers part 2, `src/lib/__tests__`, `src/stores` | 650 files, 11,651 passed, 1 todo |
| `pnpm pre-pr` | 60 passed, 0 failed, 0 skipped (before the last merge of `main`) |
| After the last merge of `main`: `shared/list`, `stores/auth*`, `DeviceListView` | 1,144 passed |
| Browser, production build, 390 and 1440 px, 3 lists, 3 places the settings come from | 18 of 18; the build of `main` run the same way shows the fault |

Left to CI: the whole web suite and all API suites. No API file changed.

## Seen red

- 11 of the first 13 tests of `ObjectList.firstLoad`, on the old code. The one for the loss: stored 50 rows and no sort where 100 rows and the sort had been saved. The other two (no saved settings, a renewed session) guard what must stay.
- 10 more tests after the review, before the fixes.
- Browser on `main`: Monitors with saved 25 rows and a sort opened with `size=50`; after one change 50 rows and no sort were stored and sent.

## Refused calls

None.

## Review

One in-session reviewer subagent: nothing blocking, two medium and five low findings, all fixed. The list is in the PR comment. The finding about a late answer for a person who had left has no test of its own.

## Not verified

- A real phone, Safari, Firefox.
- A real sign-in against a real API; the answers were mocked.
- Two people in one tab, a failed account read and the message about an unsaved change: tests only, not in a browser.
- CI results of the PR.

## Deviations and things to know

- The stored session has a new field and moves from version 2 to 3. Every session stored before that reads the account once more.
- Four test files that expect the default size in the address now sign a person in. With nobody signed in, the list no longer writes it there.
- A browser copy that is damaged now gives way to the account's copy; before, the defaults showed.
- A change that waits for the account is lost when the tab is closed or reloaded before the answer.

## What to look at in a browser

1. Monitors: choose 25 rows, a sort and hide a column. Reload: all three are there, and the address says 25. Change one column, reload: the rest is unchanged.
2. The same on Sites and Devices.
3. Sign in in a private window: the lists open with the saved settings, not with the defaults first.
4. Open a list with `#size=100` in the address: 100 wins.

## Decisions for the owner

1. **Browsers that already hold the overwritten defaults (point 5).** Recommended: leave it; people set the list once more. The alternative is to let the account's copy win once per browser, which would also discard a browser copy that was meant.

## Release note

Lists keep your saved columns, sort order and page size when a page is loaded or reloaded and after you sign in, and changing one of them no longer resets the others.
