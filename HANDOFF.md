# Handoff: #15691, plan wave 16 (#15711), Monitoring on the shared list

PR: #15791, https://github.com/LanternOps/breeze/pull/15791 (ready, not draft)
Branch: `feature/15691-one-network-asset-list/wave-15711`. Comes after #15761.

## Read first

- No name, type or text of the contract was changed, and nothing of the earlier parts is missing.
- Not to be merged before the API of plan waves 6, 6b, 8 and 9, and only together with Discovery.
- Three things in shared parts that this page now shows. Those files are not of this wave and were not changed:
  1. **Phone width: the tab strip of `/monitoring` is blank** (the names Assets, SNMP Templates and Results are not visible).
     It also happens on the SNMP Templates tab, which this wave does not touch. `OverflowTabs` is as on `main`: the
     class `invisible` drawn by the server stays after hydration (React logs a mismatch). Seen with the dev server;
     not tried with a production build. `/discovery` did not show it.
  2. **"Open Web UI" in a row wraps to two lines** and is higher than its button at 1440 px with the default columns.
  3. **A re-read of the list after a row action that fails is silent** (`useListData`, console only). The write has
     worked and said so, but the row still shows the old state. The old page showed an error above the rows.
     The re-read is also left out when another read of the list is running at that moment.

## What the plan asked, and where it stands

| Asked | State |
|---|---|
| `MonitoringAssetsDashboard.tsx` a thin mount of the shared list | Done |
| `network-assets.monitoring`, no prefix, `lastSeen desc`, monitored unless `all=1` | Done |
| Four tiles from the summary, each number equal to its list | Done, `loading` while the summary is read |
| Old links `state`, `type`, `q`, `sort`, `all`, `site` | Done, through `useListFilterHash` and the old sort keys |
| `?assetId=` goes to the asset's settings; with `#checks` its checks | Done |
| After adding an asset: All discovered, no filter, page 1, newest first | Done, first row |
| Results and Assets do not read each other's keys | Done |
| `networkMonitoring` on a site's record from `monitoring.configured` | Done, a failed read shows no number |
| 404 from the new route | Error with Retry; Results and Templates work |
| `monitoring.md` in ui-coherence | Done |
| All organizations | Not in this wave (plan wave 19): the page still asks for one organization |

## Today's page and the new one

| Before | Now |
|---|---|
| Tile Configured (`state=configured`) | Tile Monitored; the old link presses it |
| Tile Active (`state=active`) | Same |
| Tile Paused (`state=paused`) | Same |
| Tile SNMP Warnings (`state=attention`) | Tile Collection needs attention |
| Fifth tile, without filters | **Gone.** Press the active tile again, or Clear filters |
| `state=unconfigured` with `all=1` | Condition "Monitoring is Not monitored". Without `all=1` it finds nothing, as before |
| Leaving All discovered dropped `state=unconfigured` | The filter stays, so the list can be empty until it is cleared |
| Type select, `type=` | Condition Type in the filter bar, more types at once |
| State select, `state=` | Conditions Monitoring and Collection |
| A value nobody knows in `state=` or `type=` was ignored | The list waits and offers Clear filters |
| Search, `q=` | Same key, also host name, MAC, manufacturer and more |
| Sort by a header, `sort=asset`, `-ip`, `overall`, `collection`, … | Same links; now over all pages |
| Third press on a header: back to the server's order | **Gone.** A header changes between up and down |
| `site=` and the site chip | Same; the site is also a column and a condition |
| `?assetId=X`; `?assetId=X#checks` | Same |
| Show all / show monitored | Two buttons, Monitored and All discovered; `all=1` as before |
| Manage network checks | Same |
| Refresh | Same, keeps the page. **When it fails the old rows are not kept below the error** |
| Row: open, settings, pause or resume, disable (asks first) | Same, in the row menu |
| Not there | Pages and page size, columns to choose, Open Web UI, approve and dismiss, reachability |
| Heading and description above the table | **Gone**; the page and the tab name it |
| An asset with only retired network checks counted as monitored | Does not count any more (plan) |

What a person could do before and cannot now: the four **bold** lines. No action on an asset is lost.

## Deviations and choices

- No checkboxes: the plan gives Monitoring no bulk actions. So no `selectionKey` either.
- `monitoringWithoutSite` also drops `page`: without the site, page 3 is another page.
- Refresh draws the list anew, so that a failure is seen (the quiet re-read of the shared list says nothing).
- When the list loads after the summary had failed, the summary is asked again, once.
- `monitoring/networkAssetTestServer.ts` is new: the stand-in for the two reads. Discovery may want it.
- `useMonitoringFilters.ts` is unchanged; the list only uses `all` of it.
- `monitoring.md`: F5, F6, F7, F8, F12 and F13 were already fixed on `main` (#15476, #15204) and are marked so.
- The brief's branch name was used, not the default one of the session.

## Review

Review run: in-session reviewer subagent, one round. Nothing serious; 7 points.

| Point | Result |
|---|---|
| Refresh could read the summary twice after a failure | Fixed, test seen red |
| No test looked at the choices of the filter bar | Three tests added, seen red with empty choices |
| "One read" was counted before the wait of the search box was over | The tests wait it out now |
| `monitoring.md` not updated | Done |
| An asset added at another site than the one filtered by is not in the list | As before; see decision 1 |
| Failed re-read after a row action is silent | Shared list; see "Read first", 3 |
| Back to an entry with another `all` opens page 1 instead of its page | Shared list; left |

## Checks

| Check | Result |
|---|---|
| `src/components/monitoring src/components/monitors` | 62 files, 962 passed |
| `src/components/sites` | 16 files, 167 passed |
| `src/lib/__tests__` | 54 files, 870 passed, 1 todo |
| `src/lib/i18n` | 24 files, 374 passed |
| `src/locales` | 29 files, 617 passed |
| `pnpm pre-pr` | 61 passed, 1 not finished: contracts, ESLint and the typechecks of web and shared pass (before the last merge of `main`, which only removes an unrelated feature). **The API typecheck ran out of memory here and is left to CI** |

All suites above ran on the last commit, after the last merge of `main`. `pre-pr` ran just before that merge.

Seen red: the new list tests against the old component, 33 failed. The tests of page, address and site number were
written after the code; with the three old files put back 9 fail, with empty filter choices 3 more. The summary read
twice: 4 reads where 3 are right.

## Not verified

- The real reads (not on `main` yet), so also not the real numbers and speed.
- The site record's number in a browser.
- Dark mode, other languages in a browser, a screen reader, browsers other than Chromium.
- Whole web suite, API and integration suites: left to CI. Nothing in `apps/api` changed.

## What a person should look at in a browser

1. Fleet, Network: press each tile. Its number is the total below the list; press again to clear.
2. Press Collection in the header twice; reload; the order stays.
3. All discovered, then page 2, then reload.
4. Pause polling in a row menu: row and tiles change. Then Disable: it asks first.
5. Edit monitoring settings in a row menu opens the settings of the asset.
6. On page 2, in another order, add a network asset: it is the first row.
7. A site's record: compare "Network monitoring" with the list its link opens.
8. `/monitoring#assets&state=attention&type=router&sort=-asset`: tile, filter and order are set.
9. Phone width (see "Read first", 1), and a person who may only read: no change in the row menu.

## Decisions for the owner

1. An asset added at site B while the page is filtered by site A: keep the site (now, and before) or drop it?
2. Who takes the three points of "Read first"? Point 1 is on `main` today.
3. `apps/docs/src/content/docs/features/snmp.mdx` names the old tiles. Not in this wave's files; it should change when
   the page is merged.
4. The texts `longTail.monitoring.MonitoringAssetsDashboard.*` that nothing uses now stay for plan wave 21.

## Refused calls

None. But the platform added its footer to the comment `@strix-security review`, so the command is its first line and
not its whole body. If no Strix review starts, a person has to post the command again.

## Release note

Monitoring: the asset list now has pages, columns you can choose, a site column and the shared filter bar. An asset
whose network checks are all retired no longer counts as monitored.

Upgrade: the monitoring number on a site's record is missing until the API is updated.
