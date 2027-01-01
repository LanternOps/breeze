# Handoff: the documentation of devices and what is read from them
## State
Finished. Branch `docs/true-devices`, made from `origin/fix/shared-parts-joined-22` as it was at the start; the base has one commit more since (`f9901ec495`, one test file), which merges without a conflict. Only the 24 pages and the generated `apps/api/src/data/docsIndex.json` are changed.

## Pages

2668 statements checked, 573 corrections (one correction can hold several statements). Every page has its subject in the product; none is a candidate for removal.

| page | statements checked | corrected | left, why |
|---|---|---|---|
| agent-diagnostics | 74 | 17 | behaviour of an old version (0.110.0) cannot be proved from today's code |
| bandwidth-monitoring | 88 | 16 | nothing left; whether samples of failed heartbeats are sent later was not traced in full |
| boot-performance | 132 | 40 | one general sentence on virtual machines without BIOS time; no code for it |
| change-tracking | 118 | 31 | `CHANGE_INGEST_*` variables are named as the API reads them; the compose files do not pass them on |
| custom-fields | 165 | 45 | nothing left; the API of the report builder was not read in full |
| devices | 330 | 51 | not traced step by step: uninstall warnings on Windows, tunnel ownership on macOS, restart delay after an identity update; one private note |
| disk-space-over-time | 135 | 11 | sentences with "this release" stay true but name no version |
| end-user-experience | 112 | 12 | which kinds are on in which region and the Assist build of each kind are not in the code |
| filesystem-analysis | 190 | 51 | an example path that no cleanup rule matches stays as an illustration; two private notes |
| fleet-hygiene | 78 | 15 | one private note |
| hardware-monitoring | 125 | 15 | lab results, vendor links and version numbers cannot be proved from the code |
| ip-history | 112 | 32 | nothing left |
| linked-profiles | 44 | 16 | nothing left |
| maintenance-windows | 118 | 31 | one private note |
| management-posture | 78 | 18 | what other vendors' uninstallers leave behind is not in the code |
| onedrive-helper | 71 | 18 | two sentences on Microsoft's own behaviour |
| performance-metrics | 52 | 8 | nothing left |
| reliability | 118 | 42 | the shorter first window on macOS is only in a code comment |
| tags | 62 | 5 | one private note |
| time-sync | 118 | 30 | Windows defaults in the findings table are Microsoft's behaviour |
| user-sessions | 96 | 30 | nothing left |
| warranty-tracking | 52 | 8 | HP collection on the device is a hidden feature, not described |
| watchdog | 96 | 20 | version numbers and the 30-second stop timeout need a running system |
| workload-inventory | 104 | 11 | one private note |
| **all 24** | **2668** | **573** | |

## The 30 most important corrections

The file and line in the code that prove each.

1. **change-tracking** — Uploads of changes above 1 MB are refused; the page promised 5 MB and a variable that raises it. `apps/api/src/middleware/bodyLimit.ts:364`, `apps/api/src/middleware/bodyLimit.ts:361`, `apps/api/src/index.ts:666`
2. **change-tracking** — The snapshot is taken about every 15 minutes, and the first one records every existing item as `added`. `agent/internal/heartbeat/heartbeat.go:3132`, `agent/internal/collectors/change_tracker.go:195`, `agent/internal/collectors/change_tracker.go:269`
3. **change-tracking** — Columns of the **Change History** tab: **Category**, **Operation**, **Subject**, **Change**. `apps/web/src/locales/en/devices.json:296`, `apps/web/src/locales/en/devices.json:297`, `apps/web/src/locales/en/devices.json:299`
4. **boot-performance** — **Collect Now** does not add to the boot history. `apps/api/src/routes/agents/bootPerformance.ts:50`, `agent/internal/heartbeat/handlers.go:463`, `apps/api/src/routes/devices/bootMetrics.ts:124`
5. **boot-performance** — Where the **Boot performance** tab is and what it holds. `apps/web/src/components/devices/DeviceDetails.tsx:728`, `apps/web/src/locales/en/devices.json:986`, `apps/web/src/locales/en/devices.json:1020`
6. **boot-performance** — Startup items are switched off through the API or the AI assistant; the device page only shows them. `apps/web/src/components/devices/DeviceBootPerformanceTab.tsx:209`, `apps/api/src/routes/devices/bootMetrics.ts:185`
7. **boot-performance** — There is no monitor for boot time. `packages/shared/src/validators/monitors.ts:41`
8. **boot-performance** — When a disabled startup item can no longer be switched on from Breeze. `agent/internal/collectors/boot_performance_windows.go:302`, `agent/internal/collectors/boot_performance_windows.go:554`, `agent/internal/collectors/boot_performance_windows.go:575`
9. **bandwidth-monitoring** — The device page shows totals, no breakdown per interface; the ranges are 24h, 7d and 30d. `apps/web/src/components/devices/DevicePerformanceGraphs.tsx:342`, `apps/web/src/components/devices/DevicePerformanceGraphs.tsx:72`, `apps/web/src/locales/en/devices.json:2532`
10. **performance-metrics** — **Read Ops** and **Write Ops** are counts per interval, not per second. `apps/web/src/components/devices/DevicePerformanceGraphs.tsx:194`, `apps/api/src/routes/devices/metrics.ts:154`, `agent/internal/collectors/metrics.go:307`
11. **ip-history** — Addresses no longer in use are kept for 90 days by default. `apps/api/src/jobs/ipHistoryRetention.ts:32`, `apps/api/src/jobs/ipHistoryRetention.ts:70`
12. **ip-history** — Which interfaces the agent leaves out (no MAC address, `veth`, `docker`, `br-`). `agent/internal/collectors/inventory.go:147`, `agent/internal/collectors/inventory.go:151`, `agent/internal/collectors/inventory.go:177`
13. **ip-history** — The table covers the 500 newest records, and the filters search only those. `apps/web/src/components/devices/DeviceIpHistoryTab.tsx:246`, `apps/web/src/components/devices/DeviceIpHistoryTab.tsx:108`, `apps/web/src/components/devices/DeviceIpHistoryTab.tsx:118`
14. **custom-fields** — Steps to create a field on **Settings → Custom Fields**. `apps/web/src/components/settings/CustomFieldsPage.tsx:532`, `apps/web/src/locales/en/settings.json:8345`, `apps/web/src/locales/en/settings.json:8349`
15. **custom-fields** — Where a value is set on the device. `apps/web/src/components/devices/DeviceInfoTab.tsx:1656`, `apps/web/src/components/devices/DeviceInfoTab.tsx:798`, `apps/web/src/components/devices/DeviceInfoTab.tsx:1713`
16. **custom-fields** — The list endpoint reads only `type` and `search`; four parameters taken out. `apps/api/src/routes/customFields.ts:106`
17. **custom-fields** — **Export CSV** holds the custom-field columns that are shown. `apps/web/src/locales/en/common.json:3487`, `apps/web/src/components/devices/list/deviceListExport.ts:22`, `apps/web/src/locales/en/devices.json:6057`
18. **tags** — How to set tags in the console. `apps/web/src/components/devices/DeviceInfoTab.tsx:1636`, `apps/web/src/locales/en/devices.json:1960`, `apps/web/src/components/devices/DeviceTagsCard.tsx:13`
19. **devices** — What moving a device to another organization removes, and the steps. `apps/web/src/locales/en/devices.json:3524`, `apps/web/src/locales/en/devices.json:3541`, `apps/api/src/services/deviceOrgMove/moveDeviceOrgInTransaction.ts:163`
20. **linked-profiles** — The **Linked Profiles** tab is there only for a device in a group. `apps/web/src/components/devices/DeviceDetails.tsx:414`, `apps/web/src/components/devices/DeviceDetails.tsx:476`
21. **linked-profiles** — How to add a device to an existing group; the limit of 10. `apps/web/src/locales/en/devices.json:2056`, `apps/web/src/locales/en/devices.json:2055`, `apps/api/src/services/deviceLinkGroups.ts:34`
22. **fleet-hygiene** — Where the **Findings** page is, and the permission its menu entry needs. `apps/web/src/components/layout/Sidebar.tsx:463`, `apps/web/src/components/layout/Sidebar.tsx:441`
23. **filesystem-analysis** — Where the **Disk Cleanup** tab is. `apps/web/src/components/devices/DeviceDetails.tsx:719`, `apps/web/src/locales/en/devices.json:1020`, `apps/web/src/locales/en/remote.json:278`
24. **filesystem-analysis** — What the question before a cleanup says. `apps/web/src/locales/en/devices.json:1476`, `apps/web/src/locales/en/devices.json:1479`, `apps/web/src/components/devices/filesystem/CleanupPanel.tsx:387`
25. **onedrive-helper** — Only a policy managed by one organization can set OneDrive Helper. `packages/shared/src/constants/configFeatureTypes.ts:76`, `apps/api/src/routes/agents/helpers.ts:4334`, `apps/web/src/locales/en/policies.json:142`
26. **onedrive-helper** — A blank tenant ID takes the tenant of the first library, not "any tenant". `agent/internal/onedrivehelper/onedrivehelper_windows.go:297`, `agent/internal/onedrivehelper/onedrivehelper_windows.go:322`
27. **onedrive-helper** — An Entra group needs its **Group ID**; with a name alone the library is mounted for nobody. `apps/api/src/routes/agents/helpers.ts:4371`, `agent/internal/onedrivehelper/onedrivehelper.go:116`
28. **agent-diagnostics** — The log level is changed through Breeze AI, not through the commands endpoint. `apps/api/src/routes/devices/schemas.ts:394`, `apps/api/src/services/aiToolsAgentLogs.ts:404`, `apps/api/src/services/aiToolsAgentLogs.ts:355`
29. **user-sessions** — Every Windows session is stored as `console`, an RDP session too. `agent/internal/collectors/sessions.go:425`, `agent/internal/sessionbroker/logind_props.go:29`
30. **watchdog** — Which watchdog entries reach the server, and the endpoint that returns them. `apps/api/src/routes/agents/heartbeat.ts:1067`, `apps/api/src/routes/devices/watchdogLogs.ts:38`

## Private notes

- one private note for the orchestrator: `apps/api/src/routes/maintenance.ts`
- one private note for the orchestrator: `agent/internal/collectors/workloads/docker.go`
- one private note for the orchestrator: `apps/web/src/locales/en/devices.json`
- one private note for the orchestrator: `apps/api/src/routes/devices/function.ts`
- one private note for the orchestrator: `apps/api/src/routes/devices/filesystem.ts`
- one private note for the orchestrator: `apps/api/src/jobs/filesystemCleanupRunRetention.ts`
- one private note for the orchestrator: `apps/api/src/routes/fleetFindings.ts`
- one private note for the orchestrator: `apps/api/src/services/policyEvaluationService.ts`

## Faults of the product (usability)

Read from the code; nobody saw them in a running system. The first five matter most.

1. **Network Bandwidth shows figures 8 times too low.** The agent sends bytes per second, the chart labels them Kbps or Mbps without converting. The Bandwidth monitor does convert, so chart and alert disagree. `apps/web/src/components/devices/DevicePerformanceGraphs.tsx:40`, `agent/internal/collectors/metrics.go:30`, `apps/api/src/services/alertConditions/handlers/bandwidthHigh.ts:29`
2. **A device with a large first inventory can stay without change history.** Uploads of changes above 1 MB are refused, although the route itself allows 5 MB, and the agent sends them uncompressed. `apps/api/src/middleware/bodyLimit.ts:364`, `apps/api/src/routes/agents/changes.ts:25`
3. **Collect Now (Boot performance) shows nothing.** The notice says that data will appear; the result is not stored. `apps/web/src/components/devices/DeviceBootPerformanceTab.tsx:156`, `apps/api/src/routes/devices/bootMetrics.ts:122`
4. **OneDrive Helper accepts settings that do nothing.** A group by name only is saved and the library mounted for nobody (`apps/api/src/routes/agents/helpers.ts:4371`). The hint "Leave blank to allow any." is not what happens (`apps/web/src/locales/en/policies.json:977`, `agent/internal/onedrivehelper/onedrivehelper_windows.go:297`). A switch turned off leaves its value on the device (`agent/internal/onedrivehelper/onedrivehelper_windows.go:289`).
5. **The watchdog log endpoint returns no rows.** It looks for another component name than the one that is written. `apps/api/src/routes/devices/watchdogLogs.ts:38`, `apps/api/src/routes/agents/heartbeat.ts:1067`

Startup items
- Breeze AI cannot switch an item on again that it has just switched off: "already enabled". `apps/api/src/services/aiToolsPerformance.ts:992`
- On Windows a machine-wide Run entry comes back under the account of the agent, so users do not get it back. `agent/internal/collectors/boot_performance_windows.go:575`
- On macOS, switching a launch agent on passes the program where the `.plist` is needed. `agent/internal/collectors/boot_performance_darwin.go:505`

Sessions and maintenance
- An RDP session on Windows is shown as `console`. `agent/internal/collectors/sessions.go:425`
- The screen can show a locked session, but no agent reports one. `apps/web/src/components/devices/DeviceUserIdleStat.tsx:34`
- Login and logout are not in the list of events for an automation. `apps/web/src/components/automations/eventTypeOptions.ts:11`
- Maintenance cannot be extended from the device's own menu. `apps/web/src/components/devices/list/deviceActions.ts:449`
- A maintenance window stays `scheduled` after its end. `apps/api/src/routes/maintenance.ts:762`

Device page and list
- After **Create** with a serial number that exists, the dialog of a manual asset stays open, and a second click makes a second asset. `apps/web/src/components/devices/ManualAssetModal.tsx:264`
- Change History: the columns are called Category and Operation, the filters Types and Actions. `apps/web/src/locales/en/devices.json:296`
- Change History shows raw field names, and only "not reported" for a removed service. `apps/web/src/components/devices/DeviceChangeHistoryTab.tsx:145`, `agent/internal/collectors/change_tracker.go:799`
- IP History: most VPN tunnels are missing, because interfaces without a MAC address are left out. `agent/internal/collectors/inventory.go:147`
- IP History: **Clear filters** leaves **Active only** ticked, and the filters search only the 500 newest records. `apps/web/src/components/devices/DeviceIpHistoryTab.tsx:246`
- The billing card says "decommissioned", the rest of the product "Removed". `apps/web/src/locales/en/devices.json:725`
- A group of linked profiles can get a name only through the API. `apps/web/src/components/devices/DeviceLinkedProfilesTab.tsx:259`
- Statistics per network interface are stored but shown nowhere. `apps/api/src/routes/agents/heartbeat.ts:2147`
- The **Time** section offers its actions also to a person without `devices:execute`; the request is then refused. `apps/web/src/components/devices/time/DeviceTimeSection.tsx:221`
- The person's answer to a restart prompt is missing in the recent actions on **Overview**. `apps/web/src/components/devices/DeviceActivityFeed.tsx:122`
- The **Watchdog Status** filter offers "Offline", which no device ever has. `apps/web/src/components/filters/filterFields.ts:47`

Disk cleanup
- **Cleanup Preview** is shown to people who get a refusal when they choose it. `apps/web/src/components/devices/DeviceFilesystemTab.tsx:222`
- **Analyze Now** can choose a partial scan that replaces the picture of the whole volume, and the tab cannot ask for a full one. `apps/web/src/components/devices/DeviceFilesystemTab.tsx:99`
- A running OS cleanup cannot be cancelled in the panel, and its results show raw ids. `apps/web/src/components/devices/filesystem/SystemCleanupPanel.tsx:437`

Custom fields and tags
- The help of a field says that a value written by a script stays in the saved output; the agent takes it out. `apps/web/src/locales/en/settings.json:8365`, `agent/internal/executor/customfields.go:85`
- The form has no default value, and saving it drops a placeholder set through the API. `apps/web/src/components/settings/CustomFieldsPage.tsx:158`, `:343`
- Tags of a manual asset keep their casing, tags on the device page do not, so "VIP" and "vip" are two tags. `apps/web/src/components/devices/ManualAssetModal.tsx:212`

Reports, findings and monitors
- Fleet Posture: ScreenConnect never appears under "Remote-access agents found". `apps/web/src/components/devices/FleetPostureReport.tsx:269`
- Reliability: "N recovered" is always 0, because the agent never reports a recovery. `agent/internal/collectors/reliability.go:453`
- Findings: a device that was not online shows the raw word `unreachable`. `apps/web/src/components/fleet/findingLabels.ts:92`
- Findings needs only `devices:read`, but its menu entry needs `ai_agents:read`. `apps/web/src/components/layout/Sidebar.tsx:463`
- **Attach all built-in monitors** also attaches the hardware monitors, which the text beside it does not name. `apps/web/src/components/configurationPolicies/featureTabs/MonitorsTab.tsx:212`
- The **Monitors** tab of a policy has no field for two overrides that the API takes: the days of **Disk projected to fill** and the snapshots of **Time synchronization**. `apps/web/src/components/configurationPolicies/featureTabs/MonitorsTab.tsx:66`
- Variables that the API reads but the compose files do not pass on: `CHANGE_INGEST_*`, `FILESYSTEM_CLEANUP_PREVIEW_RETENTION_DAYS`, `FILESYSTEM_CLEANUP_PLAN_RETENTION_DAYS`. `apps/api/src/jobs/filesystemCleanupRunRetention.ts:55`

## Checks

| check | result |
|---|---|
| Links and anchors | 239 links to or from the 24 pages, 0 broken. Own script: `apps/docs/package.json` has no link check |
| `apps/docs`: `pnpm check` | 0 errors, 0 warnings, 0 hints |
| `apps/docs`: `pnpm build` | passed, 220 pages, on the last commit |
| `npx tsx scripts/build-docs-index.ts` | 204 of 218 pages indexed, built last |
| `cd apps/api && npx vitest run src/services/aiToolsDocs.test.ts` | passed, 44 tests |
| `pnpm pre-pr` | 69 passed, 0 failed, 0 skipped, on the last commit |
| One subagent tried to refute ten corrected statements chosen at random | 10 of 10 stand. It proposed clearer wording for two of them, and found a wrong time in an example beside a third; all three are in the pages |

Nobody opened the pages beside a running product: all proof is from reading the code.

## Decisions for the owner

1. **Change uploads: 1 MB or 5 MB?** The page says 1 MB, as the code does. Recommendation: correct the code (fault 2), then the page again.
2. **Collect Now.** The page says that the result is not kept. Recommendation: store it, then shorten the page.
3. **Self-supervision of the agent.** A paragraph in `watchdog` said that the agent restarts itself when its main loop stands still. No such code was found in `agent/`, so the paragraph is out. Recommendation: confirm with who knows the agent.
4. **Move to Organization.** The page now names what the move removes, as the dialog does. Recommendation: keep.
5. **HP warranty dates read on the device** are a hidden feature and are not described. Recommendation: describe them when the feature is shown.
6. **MFA wording.** The pages say "a session signed in with MFA"; that an installation can switch this off is not repeated on each page. Recommendation: keep.
7. **Pages of other people** that look outdated and were not touched: `deploy/environment.mdx` (`TPM_ATTESTATION_ENABLED`: "nothing acts on the result"), `features/ml-insights.mdx` (the old capacity chart). Recommendation: give them to who has those pages.
8. **Files of the documentation skill** (`mapping.json`, `last-reviewed.json`) were not updated, because the brief allows no other file. Recommendation: update them once for all six parts.
9. **Branch name.** The brief's `docs/true-devices` was used, not the name that the environment proposed.

## Release note

none

## Pull request text

Title: `docs: the device pages say what the product does`

```
Refs #14905

The 24 documentation pages on devices and what is read from them now follow the
product: where each page, tab and button is, the names as on the screen, the
steps, permissions, limits, defaults and API routes.

What changed
- 24 pages under apps/docs/src/content/docs/features: 573 corrections after
  checking 2668 statements against the code.
- apps/api/src/data/docsIndex.json is generated again.
- No code changes.

Evidence
- Each correction was proved by a file and line in the web application, the API
  or the agent. The 30 most important are listed in the handoff.
- Ten corrected statements chosen at random were given to a second reader who
  tried to refute them from the code: all ten stand.
- Links and anchors: 239 links to or from these pages, none broken.
- apps/docs check: 0 errors. apps/docs build: passed.
- apps/api aiToolsDocs test: passed.
- pnpm pre-pr: 69 passed, 0 failed, 0 skipped.

Not verified
- Nobody followed the steps in a running product; all proof is from the code.
- Behaviour of Windows, macOS, Linux and other vendors' products.
- Version numbers in the pages, where today's code does not show them.
- Lab results and links to vendors on the hardware monitoring page.
- The limit of 1 MB for change uploads is read from the code, not tried.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
```
