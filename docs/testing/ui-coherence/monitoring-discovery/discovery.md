# `/discovery`: Network Discovery

- Component: `components/discovery/DiscoveryPage.tsx`. Type: List (a hub of tabs; opens on Assets).
- Marked in code at `d841adae485b0ac2cbb1b9b1ea3a5078aa800416`, 2026-12-22. In the app: not run.
- Not looked at: the site map explorer (`components/topology/TopologyExplorer.tsx` and its panels) and the drawing part of the older map (`components/discovery/NetworkTopologyMap.tsx`; only its loading, error and empty states were read); how the page behaves for each role.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Fail | code |
| 2 | Everything named is a link | Fail | code |
| 3 | An object carries its actions | Fail | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Fail | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | Partial | code |
| 8 | One action, one dialog | Partial | code |
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Fail | code |

## Tabs

| Tab | Where it differs |
|---|---|
| Assets | Opens first. The shared network asset list since #15709: search, filter bar, sort and pages (kept in the address), columns, bulk actions and row menu. The findings F6, F11, F12, F14 to F16 and F21 describe older tables. Since #15715 it lists the assets of every organization with All organizations (SF5 no longer applies to this tab). |
| Profiles | A list. Error with Try again. Status and schedule can be wrong (F1, F2, F3, F10). Delete asks first and names the profile. |
| Jobs | A log. Status and subnet filters; wrong progress (F7) and wrong empty text (F9). |
| Network map | None of the four types: a drawing of one site. A failed read shows an error; without the explorer the older map is drawn. Rules 5, 6 and 13 do not apply to it. |
| Network changes | A log cut at 200 (F4), with SF1. Filters are read by the server; the site is in the address, the other filters are not (F14). |
| Baselines | A list beside an always open form, with SF1. Cut at 200 like the changes (F5). Delete asks first. |

With All organizations the tabs are always shown. Every tab but Assets asks for an organization inside the tab and reads nothing; New Profile is disabled and says why (#15715).

Shared faults (see [the area README](README.md#shared-faults)): SF1 (rule 15), SF2 (rule 3), SF3 (rule 2), SF4 (rule 1, 7), SF5 (rule 10), SF6 (rule 13), SF7 (rule 4), SF8 (rule 4), SF9 (rule 11).

## Findings

### F1. Saving any edit of a profile that runs only by hand turns on a daily scan at 02:00 UTC.
- Rule: 9. Mark: Fail.
- Evidence: the form has no manual choice (`components/discovery/DiscoveryProfileForm.tsx:7`, `:382-386`); a manual schedule falls back to daily 02:00 (`components/discovery/DiscoveryPage.tsx:211` with `:116-124`) and is sent on save (`:568`). The API knows "manual" (`apps/api/src/routes/discovery.ts:404`) and a baseline makes such profiles itself (`apps/api/src/jobs/networkBaselineWorker.ts:363`), verified in code.
- Cost: A. Size: S.
- Fix: A "Manual" choice in the form, kept on edit. Filed: . Fixed: .
- Belongs to: this area.

### F2. A profile that is switched off shows "Active" with its schedule, though it never scans.
- Rule: 15. Mark: Fail.
- Evidence: the API sends `enabled` (`apps/api/src/routes/discovery.ts:669`) and the scheduler skips a profile without it (`apps/api/src/jobs/discoveryWorker.ts:582`); the page drops the field (`components/discovery/DiscoveryPage.tsx:99-114`) and makes the status from the schedule alone (`:288-296`), verified in code.
- Cost: B. Size: S.
- Fix: Show "Paused", and give the profile a switch. Filed: . Fixed: .
- Belongs to: this area.

### F3. Saving any edit of a profile keeps only its first SNMP community, and turns a schedule the form cannot express into a daily, weekly or monthly one.
- Rule: 9. Mark: Fail.
- Evidence: the form loads the first community and sends that one alone (`components/discovery/DiscoveryPage.tsx:495`, `:547`), and the API stores the list it gets (`apps/api/src/services/snmpSecrets.ts:58-63`); the schedule: `components/discovery/DiscoveryPage.tsx:158-177`. Both come from profiles made through the API, not in this form, verified in code.
- Cost: B. Size: M.
- Fix: Send only what the user changed; show a schedule the form cannot express as it is. Filed: . Fixed: .
- Belongs to: this area.

### F4. Network changes stop at the 200 newest and the page says "200 events loaded", with no word that there are more; older events are reached only by narrowing the filters.
- Rule: 13. Mark: Partial.
- Evidence: `components/discovery/NetworkChangesPanel.tsx:197` and `:648`; the API sends the total (`apps/api/src/routes/networkChanges.ts:205-209`), verified in code.
- Cost: A. Size: S.
- Fix: Show the total, and "load more". Filed: . Fixed: .
- Belongs to: this area.

### F5. Baselines stop at 200 and the page says "200 baselines configured".
- Rule: 13. Mark: Partial.
- Evidence: `components/discovery/NetworkBaselinesPanel.tsx:115` and `:431`; the API sends the total (`apps/api/src/routes/networkBaselines.ts:259-263`), verified in code.
- Cost: B. Size: S.
- Fix: Page the list and show the total. Filed: . Fixed: .
- Belongs to: this area.

### F6. The subnet chips count and show assets of other subnets: they go by the subnets of the profile, not by the address of the asset.
- Rule: 5. Mark: Fail.
- Evidence: `components/discovery/DiscoveredAssetList.tsx:305` and `:336-344`, drawn at `:644-657`. With two subnets in one profile each asset counts in both. A test by address exists: `components/discovery/topologySubnets.ts:72`, verified in code.
- Cost: A. Size: S.
- Fix: Count and filter by address. Filed: . Fixed: #15036.
- Belongs to: this area.

### F7. A failed scan shows a full bar and "100%".
- Rule: 15. Mark: Fail.
- Evidence: `components/discovery/DiscoveryJobList.tsx:103-104`, drawn at `:333-339`, verified in code.
- Cost: B. Size: S.
- Fix: Show how far the scan came, or no bar. Filed: . Fixed: .
- Belongs to: this area.

### F8. A paused baseline still names its next scan.
- Rule: 15. Mark: Fail.
- Evidence: `components/discovery/NetworkBaselinesPanel.tsx:369-378`; the API always sends a next time (`apps/api/src/services/networkBaseline.ts:198-205`), verified in code.
- Cost: B. Size: S.
- Fix: Leave the line out while the baseline is paused. Filed: . Fixed: .
- Belongs to: this area.

### F9. When the status and subnet filters together hide every job, the list says "No discovery jobs yet."
- Rule: 15. Mark: Fail.
- Evidence: `components/discovery/DiscoveryJobList.tsx:371`, drawn at `:489-494`; the filters are at `:251-261`, verified in code.
- Cost: B. Size: S.
- Fix: `NoMatchState` with Clear filters. Filed: . Fixed: .
- Belongs to: S1.

### F10. A profile's schedule shows a time without its time zone; the form offers five zones, and a profile in another zone cannot be shown right in it.
- Rule: 4. Mark: Partial.
- Evidence: `components/discovery/DiscoveryPage.tsx:235-242`; `components/discovery/DiscoveryProfileForm.tsx:552-556`, verified in code.
- Cost: B. Size: S.
- Fix: Add the zone to the label; the full time zone picker in the form. Filed: . Fixed: .
- Belongs to: this area.

### F11. The dot beside an asset says Online or Offline from the last scan, however old, while the dialog of the same asset gives state, source and age.
- Rule: 4. Mark: Partial.
- Evidence: `components/discovery/DiscoveredAssetList.tsx:472`; the API says what the value is (`apps/api/src/routes/discovery.ts:1549-1551`); the dialog: `components/discovery/AssetDetailModal.tsx:80-86`, verified in code.
- Cost: B. Size: S.
- Fix: The reachability line of the dialog, on the row. Filed: . Fixed: #15329.
- Belongs to: this area.

### F12. The assets cannot be searched, and the list does not show the site of an asset.
- Rule: 6. Mark: Partial.
- Evidence: the filters are status, type, profile and subnet (`components/discovery/DiscoveredAssetList.tsx:270-273`); the columns are at `:724-728`; a search for a text filter in the file finds nothing, verified in code.
- Cost: B. Size: S.
- Fix: A search by name, address and MAC; a Site column. Filed: . Fixed: #15476 (the search), #15709 (the Site column).
- Belongs to: this area.

### F13. "Assets" on a finished job opens all assets, the profile name on a job opens all profiles, and "Changes" on a baseline opens the changes of every baseline.
- Rule: 5. Mark: Fail.
- Evidence: `components/discovery/DiscoveryJobList.tsx:298-306`, `:357-366` with `components/discovery/DiscoveryPage.tsx:750-756`; `components/discovery/NetworkBaselinesPanel.tsx:387` with `components/discovery/DiscoveryPage.tsx:898-901`, which drops the baseline. The API can filter by it (`apps/api/src/routes/networkChanges.ts:28`), verified in code.
- Cost: B. Size: S.
- Fix: Pass the job's profile and the baseline on as the filter of the next tab. Filed: . Fixed: .
- Belongs to: this area.

### F14. Reload or Back loses the filters of the Assets, Jobs and Network changes tabs.
- Rule: 12. Mark: Partial.
- Evidence: `components/discovery/DiscoveredAssetList.tsx:270-273`; `components/discovery/DiscoveryJobList.tsx:165-166`; `components/discovery/DiscoveryPage.tsx:370`; `components/discovery/NetworkChangesPanel.tsx:187-191` reads the filters from the component, verified in code.
- Cost: B. Size: S.
- Fix: `useHashState`, as the site already is. Filed: . Fixed: #15329.
- Belongs to: this area.

### F15. A click on an asset opens a dialog that can only be read; the record is one more click away.
- Rule: 2. Mark: Fail.
- Evidence: `components/discovery/DiscoveredAssetList.tsx:740-742`; `components/discovery/AssetDetailModal.tsx:300-307`, verified in code.
- Cost: B. Size: S.
- Fix: The name opens the record. Filed: . Fixed: #15476.
- Belongs to: this area.

### F16. Approving or dismissing the selected assets gives no message; the ticks just vanish.
- Rule: 9. Mark: Fail.
- Evidence: `components/discovery/DiscoveredAssetList.tsx:399-441`, without `runAction`, verified in code.
- Cost: B. Size: S.
- Fix: `runAction` with the number of assets in the message. Filed: . Fixed: #15329.
- Belongs to: this area.

### F17. Cancelling a running scan happens at once, without a question or a message.
- Rule: 9. Mark: Fail.
- Evidence: `components/discovery/DiscoveryJobList.tsx:190-205`, `:346-355`, verified in code.
- Cost: B. Size: S.
- Fix: `ConfirmDialog` and `runAction`. Filed: . Fixed: .
- Belongs to: this area.

### F18. The dialog of a network change shows the alert as a bare id and the two states as raw data.
- Rule: 2. Mark: Fail.
- Evidence: `components/discovery/NetworkChangeDetailModal.tsx:159-160` and `:180-188`, verified in code.
- Cost: B. Size: S.
- Fix: A link to the alert, and a list of what changed. Filed: . Fixed: .
- Belongs to: this area.

### F19. The profile form, with four sections, is in a panel made by hand over the page.
- Rule: 14. Mark: Partial.
- Evidence: `components/discovery/DiscoveryPage.tsx:907-947`; the guard lists it as known (`lib/__tests__/baselines/no-fixed-inset-overlay.txt`), verified in code.
- Cost: B. Size: M.
- Fix: A page of its own for the form. Filed: . Fixed: .
- Belongs to: this area.

### F20. "Details" and "Link" on a network change open the same dialog.
- Rule: 8. Mark: Partial.
- Evidence: `components/discovery/NetworkChangesPanel.tsx:448-455` and `:470-479`, verified in code.
- Cost: C. Size: S.
- Fix: One button, or Link opens on the device picker. Filed: . Fixed: .
- Belongs to: this area.

### F21. An asset without a "last seen" time shows the time its row was last changed under "Last seen".
- Rule: 15. Mark: Fail.
- Evidence: `components/discovery/DiscoveredAssetList.tsx:179`, drawn at `:758`, verified in code.
- Cost: C. Size: S.
- Fix: `MissingValue`. Filed: . Fixed: #15329.
- Belongs to: S1.

### F22. A user who may not act reads the internal names of permissions, such as `devices:write`.
- Rule: 4. Mark: Partial.
- Evidence: `components/discovery/NetworkBaselinesPanel.tsx:443-446`; `components/discovery/NetworkChangesPanel.tsx:651-660`; the texts are in `locales/en/discovery.json`, verified in code.
- Cost: C. Size: S.
- Fix: Say in words what the role lacks. Filed: . Fixed: .
- Belongs to: this area.
