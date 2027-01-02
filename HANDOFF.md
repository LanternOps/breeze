# Handoff: the page of a device for people who may only read or run

Branch `fix/device-page-for-readers`, from `origin/fix/shared-parts-joined-39`. No pull request is open. Only the page (web) changes: no API, no migration, no role.

| Point | State | Notes |
|---|---|---|
| 7 Details: pencils, warranty Refresh / Look up | **fixed now** | `devices:write`, as the routes ask: tags, custom fields, purchase date, function, warranty. |
| 11 Time section | **was fixed already** | The gate was there. Fixed now: its line about the missing permission no longer shows while the permissions are unknown. |
| 11 Remove old device (possible replacement) | **fixed now** | `devices:delete`. The banner itself stays. |
| 11 Linked profiles | **fixed now** | Add and unlink: `devices:write`. Remove link: `devices:delete`. |
| 11 Run backup now | **fixed now** | `devices:execute`. Without it the button and the reason it is off are both absent. "Assign a backup policy…" stays, because it says something about the device. |
| 8 Anomalies of a device | **fixed now** | Dismiss, Resolve, Promote and Stop snoozing: `alerts:write`. "Open alert": `alerts:read` (found in the review). |
| 21 Tabs AI Tasks, Topology, Scripts | **fixed now** | `permission` of the record tab: `ai_agents:read`, `topology:read`, `scripts:read`. |
| 22 Names that lead to a record | **fixed now** | Device page (header, crumbs), Start chat and `RemoteDeviceLine` follow `useOpensRecords`. The sentence about switched off anomaly detection links only for a person who can open and change those settings. |
| 11 Security, quarantine, isolate | **left** | Not part of this work; see "Lines for files of others". |

## Deviations

- The commit for "Open alert" (`alerts:read`) is an extra one, made after the review, as is a small one with types of test fixtures. It also makes the backup suites grant the exact permission `devices:execute`.
- A link to a tab that is absent opens the overview, not "no access". That is the rule of the shared record tabs, and the device itself does open for this person.
- The Devices crumb leads to `/devices` for a person who cannot open the organization. It led to the organization's page, which refuses them.
- Point 22 goes one step past `useOpensRecords`: a person with `organizations:read` only could open the organization's settings, but finds the setting locked. They now read "Only somebody who may change the organization settings can turn it on."
- `OperatorTaskActivityFeed.tsx` is unchanged: its tab is absent without the right.
- 44 existing test files changed. Their stand-in session had no permissions or no token; they now have a person with the right. No expectation was removed or weakened. One became stricter: `DeviceDetails.recordOrganization.test.tsx` also asserts that the address is still on the tab it tests.

## Checks

| Check | Result |
|---|---|
| Folders `devices`, `backup`, `remote`, `aiOperator` | 643 of 643 files ran; 621 passed, 22 failed, all because of the stand-in sessions above or because a new test was still red |
| Those 22 and everything changed since | 31 of 31 files, 1021 tests passed |
| On the final code: every `DeviceDetail*` and anomaly suite, every new suite, `SessionHistory.actions` | 69 of 69 files, 762 tests passed |
| Web tests that read source from disk, and all of `src/lib/i18n` | 235 of 235 files, 5378 tests passed (1 todo) |
| `npx astro check` in `apps/web` | 0 errors on the final code, as the web type check of `pnpm pre-pr`. The first run found 2, both in my test fixtures; fixed |
| `pnpm pre-pr` | 77 of 78 checks passed. `golangci-lint` failed because this container had no `pcap.h`, on Go files of the base branch. With the header installed, that check alone: 0 issues |
| API, contract and integration tests | not run: no route, schema or migration changed |
| A browser | not used; see the list below |

The four folders were not run again as a whole after the last fixes.

Seen red before the code was changed, each because a control or link was offered that is refused:

| Point | Red |
|---|---|
| 7 | 4 of 4 (one of them also had a wrong text of mine at first) |
| 11 | 6 of 9 (the other three are the persons who have the right) |
| 8 | 3, and later 1 for "Open alert" |
| 21 | 6 |
| 22 | 14 of 19, and later 1 for the sentence about the settings |

One reviewer read the difference. It found every new gate to be the one its route asks for, and the eight translations right. Of its 8 findings, 2 and part of a third were fixed here; the rest is below.

## To look at in a browser

Data: one device with an organization, a site, tags, a warranty record, a backup policy, an open anomaly and a linked profile. Persons: **A** partner administrator, **B** partner viewer, **C** viewer of one organization.

1. As B, open Details: no pencil and no Refresh or Look up, and no gap or lone "·" where they were.
2. As C, open the device: organization is plain text in the header and the crumb, the Devices crumb opens `/devices`.
3. As B, open Linked Profiles: no buttons, and no odd space above the table.
4. As B, open Backup with the device offline: no "Run backup now" and no reason beside it.
5. As B, open Anomalies with one open anomaly: only the detections button. At 375 px wide the card looks finished.
6. As a person with `devices:read` only (custom role), open `#scripts`, `#topology` and `#operator-tasks`: each ends on the overview. AI Tasks needs the feature switched on to be there for A.
7. As A, repeat 1 to 6: everything is as it was. Reload each page once and look that nothing appears and goes away again.
8. With anomaly detection switched off for the organization: A finds the link to the settings; B and C find the new sentence. Read it in two other languages.
9. A device with a possible replacement (two records of the same hardware): B sees the banner without "Remove old device".
10. As C, open remote tools of the device: the organization above the tool is plain text.

## Decisions for the owner

1. **Should the tabs Tickets and Backup also be absent without their right?** Both are offered to a person with `devices:read` whose lists are refused: `GET /tickets` asks for `tickets:read`; the backup reads ask for `organizations:read` or `backup:read`. *Recommendation: yes, as a follow-up.* For Tickets, also make the "open tickets" link of `DeviceOverviewState.tsx` text, otherwise it leads back to the overview. Backup needs a closer look: its reads do not all ask for the same.
2. **Should legal hold and immutability in the Backup tab need `backup:write`?** Their routes ask for it, the page does not. *Recommendation: yes, in the same follow-up.*
3. **Should the suggested fixes under an anomaly be gated?** With the remediation feature on, a reader is offered Accept, Edit, Reject and Execute (`scripts:execute`), Research deeper (`ai_sessions:use`), Draft script and Save as reviewed (`scripts:write`). *Recommendation: yes, as its own change in `components/remediation`.*
4. **Is the wording "Only somebody who may change the organization settings can turn it on." right?** *Recommendation: keep it.*

## Lines for files of others

`apps/web/src/lib/palettePages.ts`: the command palette still offers tabs that are now absent. Topology has its gate there already.

```ts
  device('operator-tasks', 'operatorTasks', 'AI Tasks', undefined, { requiresAiOperatorTasks: true, requiredPermission: { resource: 'ai_agents', action: 'read' } }),
  device('scripts', 'scripts', 'Scripts', undefined, { requiredPermission: { resource: 'scripts', action: 'read' } }),
```

`apps/web/src/components/devices/DeviceSecurityTab.tsx`: Run full scan, Cancel scan, Quarantine, Remove and Restore have no gate; their routes ask for `devices:execute`.

```ts
  const mayRun = usePermissions().can('devices', 'execute');
```

`apps/web/src/components/devices/DeviceHeaderFacts.tsx` ("Manage contacts") and `DeviceAssetRecord.tsx` (`assignHref`): the link leads to the organization's page, which a person of one organization cannot open. In the second file:

```ts
  assignHref={opens.org && device.orgId ? `/organizations/${device.orgId}#contacts` : undefined}   // const opens = useOpensRecords();
```

`DeviceOverviewState.tsx` (title of an alert) and `DeviceMonitoringTab.tsx` (link to an alert): text instead of a link without `alerts:read`.

Documentation, `apps/docs/src/content/docs/features/`:

- `devices.mdx`, paragraph "The action is offered only to partner users…", replace its second sentence: "Others still see the banner, without **Reattach**. Its **Remove old device** action needs `devices:delete`."
- `devices.mdx`, paragraph "The device's display name, tags and purchase date…", add: "Editing there, and **Refresh** or **Look up** of the warranty, need `devices:write`; without it the values are shown without those controls."
- `linked-profiles.mdx`, after the two actions: "You see only the actions that your role allows."
- `ml-insights.mdx`, the aside about "Anomaly detection is disabled for this organization", add: "This needs `organizations:write`." And where the actions of an anomaly are described: "**Dismiss**, **Resolve** and **Promote to alert** need `alerts:write`."

## Release note

The page of a device no longer offers buttons, tabs and links that your role does not allow. People who may only read see the values on Details without edit controls; AI Tasks, Topology and Scripts are there for whoever may read them; and the names of an organization or site are links only for people who can open them. Nothing changes for people who have those permissions.

## Pull request text

**fix(web): a device's page offers only what the person's role allows**

Readers of a device were offered controls that the server refuses. The page now asks for the same permission as the route behind each control. The server is unchanged.

- **Details:** the pencils and the warranty's Refresh and Look up need `devices:write`.
- **Buttons:** Run backup now needs `devices:execute`, Remove old device and Remove link need `devices:delete`, adding and unlinking a profile need `devices:write`.
- **Anomalies:** Dismiss, Resolve, Promote and Stop snoozing need `alerts:write`; Open alert needs `alerts:read`.
- **Tabs:** AI Tasks, Topology and Scripts are there with `ai_agents:read`, `topology:read` and `scripts:read`. A link to an absent tab opens the overview.
- **Names:** organization and site in the header, the crumbs, Start chat and the line above a remote tool are links only for a person who can open the record. The sentence about switched off anomaly detection links to the settings only for a person who can change them.

Nothing is shown and then taken away while the permissions are still unknown.

**Tests:** each point has a test with a person who has the right and one who has not, seen red first. New: `DeviceInfoTab.readers`, `deviceButtons.readers`, `DeviceBackupTab.readers`, `AnomalyEpisodeCard.readers`, `DeviceDetails.readers`, `deviceLinks.readers`, `RemoteDeviceLine`. Existing suites got a signed-in person where their stand-in had none.

Settings: none added. Migration: none.

Refs #14905
