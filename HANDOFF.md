# Networks, printers and monitors: handoff

Code branch: `fix/networks-printers-and-monitors`, from `origin/fix/shared-parts-joined-43`. No pull request was opened.

| Point | Result | What was done |
|---|---|---|
| RN1 | fixed now | `derivePrinterState` answers `not_monitored` with the reason `paused` for a printer that was paused before it ever reported. Its row says "Monitoring paused" without "Set up monitoring", and its menu has "Resume polling". |
| RN19 | fixed now | "Not applicable" in place of "No OIDs in this template" when the asset has no template. |
| RE9 | fixed now | The note stands above the map, outside the part that the legend and "Add node" lie over. |
| RE11 | fixed now | The device's status stands right after the monitor's state. The monitor's state has its own word in German, and also in Spanish, Italian and Turkish, where both heads had the same word too. |
| N1 | fixed now | The preview and the result show the site's name, else "Site" and the first 8 characters of its id. The revision numbers stay. |
| N2 | fixed now, one case left for the page | The list draws "New check" only when it shows the checks of one asset. The link in the empty list stays. See "Lines for files of others", 1. |
| N3 | fixed now | `_one` and `_other` in all 8 languages for the hours (two places) and the acknowledged events. |

No point was repaired already on this base.

## Deviations

- **RE11, more languages than named.** Spanish (Estado/Estado), Italian (Stato/Stato) and Turkish (Durum/Durum) had the same double head as German, so they were changed too. The filter of the monitor's state uses the same key and takes the new word.
- **RE11, saved columns.** The new order is the default order. Somebody who saved an own choice of columns for this list may keep the old order until they reset it. This was read in the code, not tried.
- **N2, the list of one asset.** As decided, that list keeps its button. But `MonitoringPage` is the only place that mounts the list, and its head draws the button for one asset too. So two buttons remain in that one case.
- **N3, the singular of the hours has no number:** "Every hour", "Jede Stunde". "Every 1 hour" reads badly in most of the languages.
- **RN1, the count does not change.** A printer paused before it reported still counts, and is filtered, as "Not monitored". Only its row and its menu are different.
- RN1, the other readers: the state is derived in one place, `apps/api/src/services/networkPrinterFleet.ts`. Only the printer columns and the row menu read the reason. Counts, filters, order and the CSV file use the state, which is the same as before.
- RN19: the second sentence of the finding ("Nothing is being monitored yet" before the first result) asked for no change, and none was made.

## Numbers from a browser

The built web application before and after, with made-up answers of the API, Chromium, window height 800. Measured with a small Playwright page that is not committed.

**RE9: how much of the note can be read** (share of points on the note that are not covered)

| Width | en, view | en, editing | de, view | de, editing | after, all four |
|---|---|---|---|---|---|
| 360 | 26 % | 22 % | 24 % | 20 % | 100 % |
| 768 | 70 % | 28 % | 70 % | 28 % | 100 % |
| 1024 | 73 % | 28 % | 73 % | 28 % | 100 % |
| 1280 | 81 % | 39 % | 81 % | 28 % | 100 % |

The map has the same size before and after (height 420 px at each width).

**RE11: how much of the device's status can be seen** without scrolling the table

| Width | en before | en after | de before | de after |
|---|---|---|---|---|
| 360 | cards, no table | the same | cards, no table | the same |
| 768 | 0 % | 100 % | 0 % | 100 % |
| 1024 | 0 % | 100 % | 0 % | 100 % |
| 1280 | 44 % | 100 % | 0 % | 100 % |

Heads in German: before "Status … Status", after "Monitorstatus, Status". The width of the table is the same (1176 px en, 1319 px de).

## Checks

| Check | Files | Tests |
|---|---|---|
| Web: every test of the six changed component folders and `lib/i18n` (240 files), and every web test that reads the source from disk (226 files), together without doubles | 446 run, 445 passed | 8400 passed, 10 failed, 1 todo |
| `packages/shared`, all | 438 of 438 | 10372 passed, 1 skipped |
| API unit: `monitoringPrinters.test.ts` and `services/networkAssetList` | 6 of 6 | 137 passed |
| API integration on real Postgres and Redis: printer fleet service, printer routes, network asset scope | 3 of 3 | 45 passed |
| Narrow windows, built application: `/alerts/monitors` at 360 and 1280 px (the only address of that list that fits these points) | 1 | 2 passed |
| `npx astro check` in `apps/web` | | 0 errors, 0 warnings |
| `pnpm pre-pr` | 80 steps | 79 passed. `golangci-lint` failed because this machine had no `pcap.h`. After installing `libpcap-dev` that step alone was run again with the same options: 0 issues. The whole command was not run a second time. |

**The 10 failures are not from this branch.** All are in `W/monitors/NetworkCheckConversionBanner.test.tsx`: its mock of `stores/auth` has no `useAuthStore`. The same 10 fail on the untouched base. See "Lines for files of others", 4.

Not run: the whole web and API suites, and the RLS, cascade and export contract suites. No API source, table or route was changed.

## Seen red, each for its own reason

- RN1: the shared test (reason `null` in place of `paused`), the menu without `resume`, the row with "Not monitored". The new integration test was run against the old line: `stateReason: null`.
- RN19: "No OIDs in this template" in place of "Not applicable".
- RE9: the note was inside the map's wrapper.
- RE11: "State, Open since" in place of "State, Status, Open since"; the same word for both in de, es, it, tr. For en, fr-CA, fr-FR and pt-BR this word test was green before too: it only guards them.
- N1: the ids in place of the names.
- N2: two buttons on the page in place of one. The tests for the empty list and for the list of one asset were green before: they hold what must stay.
- N3: "Every 1 hours" and its like in all 8 languages.
- Two older assertions in `NetworkChangesPanel.pages.test.tsx` held "event(s)". The reviewer found them; they have the new words now.

## To look at in a browser

1. Monitoring, Printers. Data: a printer with SNMP set up that never answered. Row menu, "Pause polling": the row says "Monitoring paused" and the menu has "Resume polling". Press it: the row says that it was not polled yet.
2. The same page with a printer that was never set up: still "Not monitored" with "Set up monitoring", and no "Resume polling".
3. The record of a network asset with SNMP but without a template: Collection says "Not applicable".
4. Discovery, Topology, for a site where the new explorer is off, with assets and no measured links: the note above the map, also while editing and at 360 px, light and dark.
5. A monitor with at least two devices, tab Activity, at 1280 px in English and German: the device's status is next to the monitor's state. Once with the monitor of one organization and once with one for all of them.
6. Topology settings of a site in an organization with two or more sites: choose both, "Preview changes", apply. Both parts show names.
7. Monitoring, Network checks: one "New check" with checks, and the link when there are none. Then with `?assetId=<id>`: two buttons until the line below is in.
8. Discovery, a profile with a scan each hour: "Every hour" in its form and in the list. Network changes: acknowledge one event, then two.

## Decisions for the owner

1. **Which "New check" goes when one asset is shown?** Recommendation: the one in the head of the page, with the line below. The list's button stays as decided and takes the asset with it.
2. **Should a printer paused before it reported count as "Not monitored"?** Recommendation: leave it. Nothing is read from it, and the row now says why.
3. **Should English, French and Portuguese also say "Monitor state"?** Recommendation: leave it. The words differ already ("State" and "Status"), though they are close.

## Lines for files of others

1. `apps/web/src/components/monitoring/MonitoringPage.tsx`, about line 179:
   ```tsx
   {activeTab === 'results' && mayCreateCheck && !initialAssetId && (
   ```
   and its `onClick`: `() => void navigateTo('/alerts/monitors/new#kind=network_check')`. `MonitoringPage.assets.test.tsx`, about line 122, expects the asset in the address of the head's button and must press the button of the list instead.
2. `apps/docs/src/content/docs/features/printer-supplies.mdx`
   - after line 22, in the same paragraph: `A printer whose polling was paused before it ever reported says **Monitoring paused** in place of that link. Choose **Resume polling** in the row's menu to start it again.`
   - line 46: `| **Not monitored** | Discovered printers with no SNMP monitoring, or with polling paused before the first reading. |`
   - line 59: `| **Not monitored** | Discovered, but SNMP monitoring is not turned on, or it was paused before the first reading. |`
3. Seen in `discovery.json`, not named by a point and not changed: `networkChangesPanel.eventsLoaded` ("1 events loaded") has no plural forms, and `networkTopologyMap.canvasAriaWithDevices` builds its plural with an added "s", also in German and French.
4. `apps/web/src/components/monitors/NetworkCheckConversionBanner.test.tsx`, red on the base already. Three lines; tried here (10 of 10 pass) and taken out again:
   ```tsx
   import { fetchWithAuth, useAuthStore } from '../../stores/auth';
   vi.mock('../../stores/auth', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../stores/auth')>()), fetchWithAuth: vi.fn() }));
   beforeEach(() => {
     vi.resetAllMocks();
     useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } as never });
   });
   ```

## Release note

- Printers: a printer whose polling was paused before it ever reported now says so in the list, and its menu offers **Resume polling**.
- Network map: the note that explains missing connection lines is no longer covered by the legend and the editing tools.
- Monitors: on the Activity tab the device's status is next to the monitor's state, where it can be seen without scrolling.
- Topology templates: the preview and the result name the sites.
- Network checks: one **New check** button in place of two. Hours and acknowledged events have correct singular and plural forms, and an asset without an SNMP template no longer speaks of one.

## Pull request text

**Title:** fix(web): networks, printers and monitors say the right word and offer the right button

**Body:**

Refs #14905

- **Printers:** a printer paused before it ever reported now has the reason `paused`. The list says "Monitoring paused" and offers "Resume polling", as the lists on Discovery and Network do. The state, the counts and the filters are the same as before.
- **Network record:** Collection says "Not applicable" when the asset has no SNMP template.
- **Network map:** the note on missing lines stands above the map. Before, 20 to 81 % of it could be read, depending on the window; now all of it.
- **Monitor, Activity:** the device's status stands beside the monitor's state. At 1280 px it was 44 % visible in English and hidden in German; now it is fully visible from 768 px up. The two heads have different words in every language.
- **Topology templates:** the preview and the result show the names of the sites, or "Site" and a short id when the name is not known.
- **Network checks:** the list leaves "New check" to the head of the page, and keeps it when it shows one asset.
- **Words:** singular and plural for hours and acknowledged events in all 8 languages.

No migration, no new setting, no new table. One API integration test was added; no API code changed, but the API's answer for such a printer now has `stateReason: "paused"` in place of `null`.
