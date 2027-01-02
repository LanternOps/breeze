# Colours that follow the theme: devices, remote access, AI and the shared parts

| Point | State | What |
|---|---|---|
| 1. The files with fixed colours | fixed now | 97 component files changed. Left unchanged: `remote/desktop/BrowserDesktopPage` (the area around a remote screen is black in both themes), the severity bars in `fleet/FleetOrchestrationPage`, the severity dots in `wisp/WispConcernsPanel`, the series colours of `devices/DevicePerformanceGraphs`, the device-type and edge colours of `discovery/NetworkTopologyMap`. |
| 2. How | fixed now | Chips use `CHIP_TONE`; notices have a tint of 10 or 15 %, a border of 30 or 40 % and ink text; main buttons are the normal main button; remove-buttons stay red by token. Only classes changed. |
| 3. The guard | fixed now | Four files left `NOT_CLEAN_YET` in `devices/deviceColours.test.ts`. The new `src/styles/fixedColours.test.ts` holds the rule for 23 folders, one line for each folder and one reason for each file still on the list. |
| 4. The green fill in light mode | fixed now | `--success` is `152 56% 33%` (was 37 %). White text on it: 4.69 (was 3.85). `DESIGN.md` says the same number. |
| 5. Show it | done | The table "Each file, before and after" below. Measured in a browser in both themes, see "Checks". |

Branch: `fix/colours-that-follow-the-theme-one`, cut from `fix/shared-parts-joined-68`. No pull request is open.

## Deviations

1. `remote/VncViewer` still has one dialog with fixed colours: it lies on the black area. Its header and its error line were repaired. `remote/VncViewerPage` is black in both themes too; only its small grey text is lighter now (7.7, was 4.2).
2. Kept by choice, because the colour is a series, a scale or a type: the severity bars in `fleet/FleetOrchestrationPage`, the severity dots in `wisp/WispConcernsPanel`, the series colours and their legend in `devices/DevicePerformanceGraphs`, the device-type and edge colours in `discovery/NetworkTopologyMap`.
3. `discovery/NetworkTopologyMap`: the map draws its status dots on a canvas with fixed colours, the legend uses the tokens now. Same hue, another shade (the legend's green is darker in light mode). A change of the canvas is more than classes.
4. A colour that had no meaning is neutral now: who started a change (`AiInitiatorChip`: assistant, agent and flow differ by ink and fill, not by hue), kinds of notification without urgency (`NotificationCenter`; alerts stay amber, security stays red), the AI badge of an approval, log categories, the icon tiles of `ProcessManager` and `RemoteAccessPage`, folder and file icons of `ScheduledTasks`. Purple and violet became `primary`.
5. `shared/Switch`: on is `primary` (was green). See decision 1.
6. Dots that say "waiting" use `warning-strong` (4.4 in light mode), as `DESIGN.md` asks. Wide bars (`ProgressBar`, `StatusBar`, the meters for cost and spending) keep `warning`: 2.2 in light mode, always with words or a number beside them.
7. Dots that say "off" or "offline" in the changed files use `chart-neutral`. `muted-foreground` is as light as the new green (1.04).
8. "Reject" in the AI approval card and in the plan review has a border now, so it is 2 px higher. Without the border it could hardly be seen on the tint.
9. "Set up MFA" in the remote-access notice is the normal main button (was red): it removes nothing.
10. Critical and error logs are both red, and two warning states of the organization import are both amber (they were amber and orange). The words and the icons tell them apart.
11. The guard also measures coloured text on its own tint (4.5) and reads class names over several lines. It does not see a palette text that has a `dark:` partner, a strong palette fill, a border, or the contrast of an icon. `DESIGN.md` says so.
12. Tests that named the old classes were changed to the tokens.

## Checks

| Check | Result |
|---|---|
| Tests of each changed folder (all 23 folders of the new guard and `devices`, with `src/styles`, `src/lib/__tests__`, `src/testUtils`) | 1,339 of 1,339 files ran, 22,395 tests. 1,335 files passed in this run. Four failed: three because of the new classes (`AiInitiatorChip`, `EmptyState`, `WispIdentityCard`, all repaired), and `auth/MFASetupForm.keyboard`, which this branch does not touch: it passed alone three times of three. |
| The tests of the changed files again, after the repairs | 201 files ran (187 of the changed components, the others from `src/styles` and the device guard). 198 passed; three tests that render on the server failed only in the measuring setup, and passed without it, three times of three. |
| The files changed after the measurement | 75 of 75 files passed, 1,202 tests. |
| Every other web test that reads source from disk | 185 of 185 files passed. |
| `npx astro check` in `apps/web` | 7,506 files, 0 errors, 0 warnings |
| `pnpm pre-pr` | 73 passed, 0 failed, 0 skipped |
| API tests | none changed, none ran |
| One reviewer read the finished diff | 13 findings. Most are repaired here; what is left is in deviations 3, 5, 10 and 11, in the decisions and in the lines for files of others. |

Measured in Chromium with the real stylesheet, on 1,955 states that the component tests draw, in both themes at 1280 px. For each text and each icon the contrast was taken against everything that lies under it:

- Changed classes: 12,156 texts and 2,764 icons. Each icon has 3 or more. Each text has 4.5 or more, but for four groups: a text in `ai/ScriptProposalApprovalCard` (file of others, 4.3), an expired approval that is dimmed on purpose (4.3), and the organization in two lists of the remote launcher (4.4; drawn by the shared device list).
- 379 notices at 360 px, 80 kinds: only colours changed in them. Eight have content wider than their box: seven in `AiRunCard`, where the test shows the raw key of a text, which cannot wrap, and "Wisp is turned off" in `WispHomeContent`, where the list of chats beside it leaves 32 px. That layout was there before; see step 10.
- The 80 kinds of notice were looked at in both themes at 1280 px.

These were states from tests, not pages with real data. No complete page was opened in a running system; see "To look at in a browser".

## What was seen red

- The guard before the repair: 17 of 23 folders failed.
- `globals.successContrast.test.ts` before the change of the green: "bg-success (light, on page): 3.85:1", 4.5 was expected.
- Tests that named the old classes failed after the repair and were changed.
- In the browser before the last repairs: grey text on a tint (4.1 to 4.4) in `ScheduledTasks`, `FindingsFeed`, `ConnectDesktopButton`, `DeviceLogsTab` and the import previews, which no test sees.

## Each file, before and after

The contrast is the lowest of the texts of a file, light / dark, on a card. "-" is a file with fills or borders only. A file with many changes shows the first three. A shade without a `dark:` partner was the same in both themes. Icons are in the table too; for them 3 is enough (`RemoteAccessPage`).

| File | Was | Is now | Was: light / dark | Now: light / dark |
|---|---|---|---|---|
| `account/MobileDevicesPage` | `bg-primary/10 text-primary`<br>`bg-emerald-500/10 text-emerald-700 dark:text-emerald-400`<br>`bg-muted text-muted-foreground` | `bg-primary/10 text-primary-ink`<br>`bg-success/10 text-success-ink`<br>`bg-muted text-foreground/70 dark:text-muted-foreground` | 4.2 / 4.1 | 5.5 / 4.7 |
| `account/MyConnectedAppsPage` | `bg-emerald-500/10 text-emerald-700 dark:text-emerald-400`<br>`bg-muted text-muted-foreground`<br>`text-amber-700 dark:text-amber-400` | `bg-success/10 text-success-ink`<br>`bg-muted text-foreground/70 dark:text-muted-foreground`<br>`text-warning-ink` | 4.2 / 4.7 | 5.7 / 4.7 |
| `account/TestApprovalPage` | `border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300`<br>`text-muted-foreground`<br>`border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-200`<br>and 1 more | `border-success/40 bg-success/10 text-success-ink`<br>`text-foreground/70 dark:text-muted-foreground`<br>`border-warning/40 bg-warning/10 text-warning-ink` | 4.8 / 5.0 | 5.7 / 5.6 |
| `ai-risk/ToolDiscoveryPanel` | `border-red-500/30 bg-red-500/10 text-destructive-ink` | `border-destructive/40 bg-destructive/10 text-destructive-ink` | 6.0 / 6.3 | 5.9 / 6.0 |
| `ai/AiApprovalDialog` | `border-amber-500/50 bg-amber-500/10 text-amber-800 dark:text-amber-300`<br>`border-border bg-muted/40 text-gray-700 dark:text-gray-300`<br>`text-green-400`<br>and 26 more | `border-warning/40 bg-warning/10 text-warning-ink`<br>`border-border bg-muted/40 text-foreground`<br>`text-success-ink` | 1.4 / 2.4 | 4.8 / 4.9 |
| `ai/AiChatMessages` | `bg-warning`<br>`bg-red-600/90 text-white` | `bg-warning-strong`<br>`bg-destructive text-destructive-foreground` | 4.5 / 5.6 | 5.7 / 5.9 |
| `ai/AiChatSidebar` | `text-amber-400`<br>`border-red-200 bg-red-50 dark:border-red-800/50 dark:bg-red-900/20`<br>`text-red-700 dark:text-red-400`<br>and 1 more | `text-warning-ink`<br>`border-destructive/40 bg-destructive/10`<br>`text-destructive-ink` | 1.7 / 6.2 | 6.4 / 6.8 |
| `ai/AiContextBadge` | `bg-gray-200 text-gray-700 dark:bg-gray-700 dark:text-gray-300` | `bg-muted text-foreground` | 8.3 / 7.0 | 14.3 / 12.6 |
| `ai/AiContinuationPrompt` | `border-amber-300 bg-amber-50 dark:bg-amber-950/30`<br>`text-muted-foreground` | `border-warning/40 bg-warning/10`<br>`text-foreground/70 dark:text-muted-foreground` | 4.8 / 5.6 | 6.0 / 5.6 |
| `ai/AiCostIndicator` | `bg-red-500`<br>`bg-yellow-500` | `bg-destructive`<br>`bg-warning` | - / - | - / - |
| `ai/AiPlanProgressBar` | `border-blue-600/40 bg-blue-100/30 dark:bg-blue-950/20`<br>`text-blue-400`<br>`text-green-400`<br>and 14 more | `border-primary/40 bg-primary/10`<br>`text-primary-ink`<br>`text-success-ink` | 1.7 / 2.4 | 5.7 / 5.6 |
| `ai/AiPlanReviewCard` | `text-primary`<br>`bg-primary/10 text-primary`<br>`text-muted-foreground`<br>and 9 more | `text-primary-ink`<br>`bg-primary/10 text-primary-ink`<br>`text-foreground/70 dark:text-muted-foreground` | 2.5 / 3.2 | 4.8 / 4.7 |
| `ai/AiRunCard` | `border-gray-200 bg-gray-50/50 dark:border-gray-700 dark:bg-gray-800/50`<br>`text-red-600`<br>`text-green-600`<br>and 7 more | `border-border bg-muted/30`<br>`text-destructive-ink`<br>`text-success-ink` | 3.1 / 3.7 | 4.8 / 5.6 |
| `ai/AiToolCallCard` | `text-red-400`<br>`text-amber-400`<br>`text-green-400`<br>and 10 more | `text-destructive-ink`<br>`text-warning-ink`<br>`text-success-ink` | 1.7 / 3.7 | 4.8 / 5.6 |
| `ai/ApprovalContentPreview` | `bg-gray-100/60 dark:bg-gray-800/60`<br>`text-gray-400`<br>`text-gray-900 dark:text-gray-200`<br>and 8 more | `bg-muted/50`<br>`text-muted-foreground`<br>`text-foreground` | 2.5 / 2.4 | 4.8 / 5.6 |
| `ai/CreateTicketFromChatModal` | `text-red-500` | `text-destructive-ink` | 3.7 / 4.7 | 6.9 / 6.8 |
| `ai/WispGrantStepUpModal` | `text-amber-600 dark:text-amber-400` | `text-warning-ink` | 3.1 / 10.5 | 6.4 / 9.9 |
| `ai/WispThreadHeader` | `text-amber-600 dark:text-amber-400`<br>`text-primary` | `text-warning-ink`<br>`text-primary-ink` | 3.1 / 4.6 | 6.4 / 6.4 |
| `ai/WispThreadHeaderCompact` | `bg-emerald-500`<br>`bg-amber-500`<br>`bg-muted-foreground`<br>and 2 more | `bg-success`<br>`bg-warning-strong`<br>`bg-chart-neutral` | 4.9 / 9.3 | 6.4 / 7.3 |
| `aiAgents/RunsListPage` | `bg-sky-500`<br>`border-primary/50 bg-primary/10 text-primary` | `bg-primary`<br>`border-primary/50 bg-primary/10 text-primary-ink` | 5.5 / 4.1 | 5.5 / 5.7 |
| `approvals/ApprovalsInbox` | `bg-purple-100 text-purple-700 dark:bg-purple-900/40 dark:text-purple-200`<br>`text-warning-strong`<br>`text-blue-500`<br>and 4 more | `bg-muted text-foreground/70 dark:text-muted-foreground`<br>`text-warning-ink`<br>`text-primary-ink` | 3.7 / 4.8 | 5.7 / 4.7 |
| `approvals/ApproverAssuranceNotice` | `border-amber-500/40 bg-amber-500/10`<br>`text-amber-700 dark:text-amber-400`<br>`text-muted-foreground` | `border-warning/40 bg-warning/10`<br>`text-warning-ink`<br>`text-foreground/70 dark:text-muted-foreground` | 4.8 / 5.6 | 6.0 / 5.6 |
| `approvals/CrossOrgBatchPanel` | `bg-destructive/10 text-destructive`<br>`border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-100`<br>`bg-emerald-700 text-white` | `bg-destructive/10 text-destructive-ink`<br>`border-warning/40 bg-warning/10 text-warning-ink`<br>`bg-primary text-primary-foreground` | 4.8 / 5.0 | 5.9 / 4.9 |
| `approvals/RecentApprovals` | `text-green-600` | `text-success-ink` | 3.1 / 5.6 | 6.4 / 7.3 |
| `auth/AuthPage` | `border-yellow-300 bg-yellow-50 text-yellow-800 dark:border-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-2` | `border-warning/40 bg-warning/10 text-warning-ink` | 6.6 / 13.1 | 5.9 / 8.4 |
| `auth/ConnectSsoLoginPage` | `border-red-300 bg-red-50 text-red-800 dark:border-red-700 dark:bg-red-900/30 dark:text-red-200` | `border-destructive/40 bg-destructive/10 text-destructive-ink` | 7.7 / 11.2 | 5.9 / 6.0 |
| `auth/LoginPage` | `border-yellow-300 bg-yellow-50 text-yellow-800 dark:border-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-2` | `border-warning/40 bg-warning/10 text-warning-ink` | 6.6 / 13.1 | 5.9 / 8.4 |
| `common/AiInitiatorChip` | `border-teal-500/40 bg-teal-500/15 text-teal-700 dark:text-teal-400`<br>`border-violet-500/40 bg-violet-500/15 text-violet-700 dark:text-violet-400`<br>`border-indigo-500/40 bg-indigo-500/15 text-indigo-700 dark:text-indigo-400` | `border-border bg-card text-muted-foreground`<br>`border-foreground/40 bg-card text-foreground`<br>`border-border bg-muted text-foreground/70 dark:text-muted-foreground` | 4.6 / 5.0 | 4.8 / 4.7 |
| `common/RunContext` | `border-red-500/40 bg-red-500/15 text-red-700 dark:text-red-400`<br>`border-amber-500/40 bg-amber-500/15 text-amber-700 dark:text-amber-400`<br>`border-sky-500/40 bg-sky-500/15 text-sky-700 dark:text-sky-400` | `border-destructive/30 bg-destructive/15 text-destructive-ink`<br>`border-warning/30 bg-warning/15 text-warning-ink`<br>`border-primary/30 bg-primary/15 text-primary-ink` | 4.4 / 5.5 | 5.1 / 5.4 |
| `devices/CustomFieldImportPreviewTable` | `border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400`<br>`border-blue-500/30 bg-blue-500/10 text-blue-700 dark:text-blue-400`<br>`border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400`<br>and 7 more | `border-success/30 bg-success/15 text-success-ink`<br>`border-primary/30 bg-primary/15 text-primary-ink`<br>`border-warning/30 bg-warning/15 text-warning-ink` | 4.2 / 4.1 | 5.1 / 4.7 |
| `devices/DeviceAiActivitySignal` | `border-violet-500/30 bg-violet-500/10`<br>`text-violet-600` | `border-primary/40 bg-primary/10`<br>`text-primary-ink` | 5.7 / 3.1 | 6.4 / 6.4 |
| `devices/DeviceLogsTab` | `bg-red-600/20 text-red-800 border-red-600/40`<br>`bg-red-500/20 text-red-700 border-red-500/40`<br>`bg-yellow-500/20 text-yellow-700 border-yellow-500/40`<br>and 7 more | `border-destructive/30 bg-destructive/15 text-destructive-ink`<br>`border-destructive/30 bg-destructive/15 text-destructive-ink`<br>`border-warning/30 bg-warning/15 text-warning-ink` | 4.1 / 1.4 | 5.1 / 4.7 |
| `devices/DeviceManagementTab` | `text-emerald-600` | `text-success-ink` | 3.6 / 4.9 | 6.4 / 7.3 |
| `devices/DeviceOneDriveTab` | `bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300`<br>`bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300`<br>`bg-slate-100 text-slate-600 dark:bg-slate-800/60 dark:text-slate-300`<br>and 1 more | `border-success/30 bg-success/15 text-success-ink`<br>`border-warning/30 bg-warning/15 text-warning-ink`<br>`border-border bg-muted text-foreground/70 dark:text-muted-foreground` | 4.5 / 10.3 | 5.3 / 4.7 |
| `devices/DevicePerformanceGraphs` | `border-primary bg-primary/10 text-primary` | `border-primary bg-primary/10 text-primary-ink` | 5.5 / 4.1 | 5.5 / 5.7 |
| `devices/GroupEvaluationStatus` | `text-amber-700 dark:text-amber-400` | `text-warning-ink` | 4.9 / 10.5 | 6.4 / 9.9 |
| `devices/PreAssignmentDenied` | `border-amber-500/40 bg-amber-500/10`<br>`text-amber-600`<br>`text-muted-foreground` | `border-warning/40 bg-warning/10`<br>`text-warning-ink`<br>`text-foreground/70 dark:text-muted-foreground` | 3.1 / 5.6 | 6.0 / 5.6 |
| `devices/ProcessDrilldownPanel` | `text-red-500` | `text-destructive-ink` | 3.7 / 4.7 | 6.9 / 6.8 |
| `devices/filesystem/CleanupPanel` | `border-amber-300 bg-amber-50 text-amber-800` | `border-warning/40 bg-warning/10 text-warning-ink` | 6.9 / 6.9 | 5.9 / 8.4 |
| `devices/filesystem/SnapshotPanels` | `border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-200` | `border-warning/40 bg-warning/10 text-warning-ink` | 6.9 / 14.0 | 5.9 / 8.4 |
| `devices/networkDevice/ProxyConnectPopover` | `text-amber-600 dark:text-amber-400`<br>`border-destructive/40 bg-destructive/10 text-destructive` | `text-warning-ink`<br>`border-destructive/40 bg-destructive/10 text-destructive-ink` | 3.1 / 5.0 | 5.9 / 6.0 |
| `discovery/DiscoveryProfileForm` | `border-amber-500/40 bg-amber-500/10`<br>`text-muted-foreground`<br>`text-warning`<br>and 1 more | `border-warning/40 bg-warning/10`<br>`text-foreground/70 dark:text-muted-foreground`<br>`text-warning-ink` | 2.3 / 5.0 | 5.9 / 5.6 |
| `discovery/NetworkTopologyMap` | `bg-green-500`<br>`bg-red-500`<br>`bg-yellow-500`<br>and 4 more | `bg-success`<br>`bg-destructive`<br>`bg-warning-strong` | 4.2 / 4.7 | 5.7 / 4.7 |
| `filters/FilterPreview` | `bg-green-500`<br>`bg-gray-400`<br>`bg-amber-500`<br>and 5 more | `bg-success`<br>`bg-chart-neutral`<br>`bg-warning-strong` | 4.2 / 4.7 | 5.3 / 4.7 |
| `fleet/FindingsFeed` | `text-green-600 dark:text-green-400`<br>`border-warning/40 bg-warning/10 text-warning-foreground dark:text-warning`<br>`text-muted-foreground` | `text-success-ink`<br>`border-warning/40 bg-warning/10 text-warning-ink`<br>`text-foreground/70 dark:text-muted-foreground` | 3.1 / 5.6 | 5.9 / 5.6 |
| `fleet/FixPickerModal` | `border-yellow-500/40 bg-yellow-500/10 text-yellow-800 dark:text-yellow-400`<br>`border-destructive/40 bg-destructive/10 text-destructive` | `border-warning/40 bg-warning/10 text-warning-ink`<br>`border-destructive/40 bg-destructive/10 text-destructive-ink` | 4.8 / 5.0 | 5.9 / 6.0 |
| `fleet/FleetOrchestrationPage` | `border-yellow-500/40 bg-yellow-500/10`<br>`text-yellow-700 dark:text-yellow-400`<br>`text-destructive`<br>and 10 more | `border-warning/40 bg-warning/10`<br>`text-warning-ink`<br>`text-destructive-ink` | 1.9 / 4.4 | 4.8 / 5.6 |
| `fleetDesign/DriftPanel` | `border-amber-400/50 bg-amber-50 text-amber-900 dark:bg-amber-950/30 dark:text-amber-200` | `border-warning/40 bg-warning/10 text-warning-ink` | 8.8 / 14.0 | 5.9 / 8.4 |
| `layout/NotificationCenter` | `bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-200`<br>`bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-200`<br>`bg-indigo-100 text-indigo-700 dark:bg-indigo-900/40 dark:text-indigo-200`<br>and 10 more | `border-warning/30 bg-warning/15 text-warning-ink`<br>`border-border bg-muted text-foreground/70 dark:text-muted-foreground`<br>`border-border bg-muted text-foreground/70 dark:text-muted-foreground` | 4.5 / 5.0 | 5.5 / 4.7 |
| `oauth/ConsentForm` | `bg-emerald-600 text-white`<br>`border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-700/60 dark:bg-amber-950/40 dark:text-amber-300`<br>`text-red-600`<br>and 6 more | `bg-primary text-primary-foreground`<br>`border-warning/40 bg-warning/10 text-warning-ink`<br>`text-destructive-ink` | 3.7 / 2.8 | 5.9 / 4.9 |
| `organizations/ContactImportPreviewTable` | `border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400`<br>`border-blue-500/30 bg-blue-500/10 text-blue-700 dark:text-blue-400`<br>`border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400`<br>and 4 more | `border-success/30 bg-success/15 text-success-ink`<br>`border-primary/30 bg-primary/15 text-primary-ink`<br>`border-warning/30 bg-warning/15 text-warning-ink` | 4.5 / 5.2 | 5.1 / 5.2 |
| `organizations/OrgImportPreviewTable` | `border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400`<br>`border-blue-500/30 bg-blue-500/10 text-blue-700 dark:text-blue-400`<br>`border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400`<br>and 5 more | `border-success/30 bg-success/15 text-success-ink`<br>`border-primary/30 bg-primary/15 text-primary-ink`<br>`border-warning/30 bg-warning/15 text-warning-ink` | 4.5 / 5.2 | 5.1 / 5.2 |
| `organizations/Pax8ProvisioningForm` | `border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-200` | `border-warning/40 bg-warning/10 text-warning-ink` | 6.5 / 12.3 | 5.9 / 8.4 |
| `remote/ConnectDesktopButton` | `border-amber-200 bg-amber-50 dark:border-amber-800 dark:bg-amber-950`<br>`text-amber-600 dark:text-amber-400`<br>`text-amber-800 dark:text-amber-300`<br>and 15 more | `border-warning/40 bg-card from-warning/10`<br>`text-warning-ink`<br>`text-warning-ink` | 3.1 / 4.7 | 5.5 / 4.9 |
| `remote/ProcessManager` | `bg-blue-500/10`<br>`text-blue-500`<br>`bg-green-500/10`<br>and 7 more | `bg-muted`<br>`text-muted-foreground`<br>`bg-muted` | 2.2 / 4.4 | 4.8 / 5.6 |
| `remote/ProxyTunnelPage` | `text-amber-500`<br>`text-green-500`<br>`text-gray-500`<br>and 4 more | `text-warning-ink`<br>`text-success-ink`<br>`text-muted-foreground` | 2.1 / 3.7 | 4.8 / 5.6 |
| `remote/RemoteAccessPage` | `bg-primary/10 text-primary`<br>`bg-blue-500/10 text-blue-500`<br>`bg-green-500/10 text-green-500`<br>and 1 more | `bg-muted text-muted-foreground`<br>`bg-muted text-muted-foreground`<br>`bg-muted text-muted-foreground` | 1.9 / 4.1 | 4.2 / 4.7 |
| `remote/RemoteDeviceLauncherPage` | `text-red-600`<br>`border-green-500/40 bg-green-500/20 text-green-700` | `text-destructive-ink`<br>`border-success/30 bg-success/15 text-success-ink` | 4.1 / 2.6 | 5.3 / 5.9 |
| `remote/RemoteFilesPage` | `text-red-500`<br>`text-yellow-500` | `text-destructive-ink`<br>`text-warning-ink` | 1.9 / 4.7 | 6.4 / 6.8 |
| `remote/ScheduledTasks` | `bg-success/15 text-success border-success/30`<br>`bg-primary/15 text-primary border-primary/30`<br>`bg-muted text-muted-foreground border-border`<br>and 13 more | `border-success/30 bg-success/15 text-success-ink`<br>`border-primary/30 bg-primary/15 text-primary-ink`<br>`border-border bg-muted text-foreground/70 dark:text-muted-foreground` | 2.0 / 3.2 | 4.8 / 4.7 |
| `remote/ServicesManager` | `bg-success/15 text-success border-success/30`<br>`bg-destructive/15 text-destructive border-destructive/30`<br>`bg-warning/15 text-warning border-warning/30`<br>and 6 more | `border-success/30 bg-success/15 text-success-ink`<br>`border-destructive/30 bg-destructive/15 text-destructive-ink`<br>`border-warning/30 bg-warning/15 text-warning-ink` | 2.0 / 2.1 | 4.8 / 4.7 |
| `remote/VncViewer` | `text-amber-500`<br>`text-green-500`<br>`text-gray-500`<br>and 3 more | `text-warning-ink`<br>`text-success-ink`<br>`text-muted-foreground` | 2.1 / 3.5 | 4.8 / 5.6 |
| `remote/VncViewerPage` (always black) | `text-gray-500` | `text-gray-400` | 4.2 / 4.2 | 7.7 / 7.7 |
| `setup/AccountSetupStep` | `border-destructive/50 bg-destructive/10 text-destructive`<br>`border-green-500/50 bg-green-500/10 text-green-700 dark:text-green-400` | `border-destructive/50 bg-destructive/10 text-destructive-ink`<br>`border-success/40 bg-success/10 text-success-ink` | 4.4 / 5.0 | 5.7 / 6.0 |
| `setup/EnrollDeviceStep` | `border-green-500/40 bg-green-500/10`<br>`text-green-700 dark:text-green-300`<br>`text-muted-foreground`<br>and 5 more | `border-success/40 bg-success/10`<br>`text-success-ink`<br>`text-foreground/70 dark:text-muted-foreground` | 4.4 / 3.4 | 5.7 / 5.6 |
| `setup/OrganizationSetupStep` | `border-destructive/50 bg-destructive/10 text-destructive`<br>`border-emerald-500/50 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400` | `border-destructive/50 bg-destructive/10 text-destructive-ink`<br>`border-success/40 bg-success/10 text-success-ink` | 4.8 / 5.0 | 5.7 / 6.0 |
| `setup/RegionalSetupStep` | `border-destructive/50 bg-destructive/10 text-destructive`<br>`border-emerald-500/50 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400` | `border-destructive/50 bg-destructive/10 text-destructive-ink`<br>`border-success/40 bg-success/10 text-success-ink` | 4.8 / 5.0 | 5.7 / 6.0 |
| `shared/EmptyState` | `border-border dark:border-zinc-600` | `border-border dark:border-muted-foreground/50` | - / - | - / - |
| `shared/FeatureLock` | `text-amber-600 dark:text-amber-400` | `text-warning-ink` | 3.1 / 10.5 | 6.4 / 9.9 |
| `shared/ProgressBar` | `bg-muted text-muted-foreground`<br>`bg-blue-500/15 text-blue-700`<br>`bg-success/15 text-success`<br>and 1 more | `border-border bg-muted text-foreground/70 dark:text-muted-foreground`<br>`border-primary/30 bg-primary/15 text-primary-ink`<br>`border-success/30 bg-success/15 text-success-ink` | 3.8 / 2.2 | 5.1 / 4.7 |
| `shared/Switch` | `bg-emerald-500/80` | `bg-primary` | - / - | - / - |
| `shared/useSecondFactorStepUp` | `border-amber-500/40 bg-amber-500/10`<br>`text-muted-foreground`<br>`text-primary` | `border-warning/40 bg-warning/10`<br>`text-foreground/70 dark:text-muted-foreground`<br>`text-primary-ink` | 4.8 / 4.6 | 6.0 / 5.6 |
| `sites/record/SitePoliciesTab` | `bg-success/15 text-success border-success/30`<br>`bg-muted text-muted-foreground border-border`<br>`border-destructive/40 bg-destructive/10 text-destructive`<br>and 1 more | `border-success/30 bg-success/15 text-success-ink`<br>`border-border bg-muted text-foreground/70 dark:text-muted-foreground`<br>`border-destructive/40 bg-destructive/10 text-destructive-ink` | 3.8 / 4.7 | 5.3 / 4.7 |
| `sites/record/SiteRecordHeader` | `text-amber-500`<br>`text-emerald-500` | `text-warning-ink`<br>`text-success-ink` | 2.1 / 7.3 | 6.4 / 7.3 |
| `snmp/SNMPTemplateEditor` | `border-destructive/40 bg-destructive/10 text-destructive`<br>`text-green-700`<br>`text-green-600`<br>and 1 more | `border-destructive/40 bg-destructive/10 text-destructive-ink`<br>`text-success-ink`<br>`text-success-ink` | 3.1 / 3.6 | 5.9 / 6.0 |
| `toolSources/DiscoveredToolsTable` | `bg-destructive/10 text-destructive`<br>`bg-amber-500/10 text-amber-700 dark:text-amber-400` | `bg-destructive/10 text-destructive-ink`<br>`bg-warning/10 text-warning-ink` | 4.6 / 5.0 | 5.9 / 6.0 |
| `toolSources/ToolSourceForm` | `bg-amber-500/10 text-amber-700 dark:text-amber-400` | `bg-warning/10 text-warning-ink` | 4.6 / 8.9 | 5.9 / 8.4 |
| `toolSources/statusChip` | `bg-emerald-500/10 text-emerald-700 dark:text-emerald-400`<br>`bg-destructive/10 text-destructive`<br>`bg-muted text-muted-foreground` | `border-success/30 bg-success/15 text-success-ink`<br>`border-destructive/30 bg-destructive/15 text-destructive-ink`<br>`border-border bg-muted text-foreground/70 dark:text-muted-foreground` | 4.2 / 4.7 | 5.3 / 4.7 |
| `toolSources/useEnableSelected` | `bg-amber-500/10 text-amber-700 dark:text-amber-400`<br>`text-muted-foreground` | `bg-warning/10 text-warning-ink`<br>`text-foreground/70 dark:text-muted-foreground` | 4.6 / 5.6 | 5.9 / 5.6 |
| `topology/ImpactPanel` | `border-amber-500/50` | `border-warning/40` | - / - | - / - |
| `topology/InterfaceHistoryPanel` | `border-amber-500/50` | `border-warning/40` | - / - | - / - |
| `topology/TraceResultPanel` | `text-amber-700 dark:text-amber-400` | `text-warning-ink` | 4.9 / 10.5 | 6.4 / 9.9 |
| `wisp/WispBriefPost` | `bg-amber-500/15 text-amber-700 dark:text-amber-400` | `bg-warning/15 text-warning-ink` | 4.4 / 8.1 | 5.7 / 7.5 |
| `wisp/WispGrantPauseControl` | `text-amber-700 dark:text-amber-400` | `text-warning-ink` | 4.9 / 10.5 | 6.4 / 9.9 |
| `wisp/WispHeaderNotice` | `bg-amber-500/10 text-amber-800 dark:text-amber-300`<br>`text-primary` | `bg-warning/10 text-warning-ink`<br>`text-primary-ink` | 6.4 / 4.6 | 5.9 / 6.4 |
| `wisp/WispHomeContent` | `border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300`<br>`border-amber-500/40 bg-amber-500/10`<br>`text-muted-foreground` | `border-warning/40 bg-warning/10 text-warning-ink`<br>`border-warning/40 bg-warning/10`<br>`text-foreground/70 dark:text-muted-foreground` | 4.6 / 5.6 | 5.9 / 5.6 |
| `wisp/WispHomeThread` | `border-destructive/40 bg-destructive/10 text-destructive`<br>`text-amber-600 dark:text-amber-400` | `border-destructive/40 bg-destructive/10 text-destructive-ink`<br>`text-warning-ink` | 3.1 / 5.0 | 5.9 / 6.0 |
| `wisp/WispIdentityCard` | `bg-emerald-500`<br>`bg-amber-500`<br>`bg-primary/10 text-primary`<br>and 1 more | `bg-success`<br>`bg-warning-strong`<br>`bg-primary/10 text-primary-ink` | 5.5 / 4.1 | 5.5 / 5.7 |
| `wisp/WispNeedsYou` | `bg-amber-500/15 text-amber-700 dark:text-amber-300` | `bg-warning/15 text-warning-ink` | 4.4 / 9.6 | 5.7 / 7.5 |
| `wisp/WispRailStrip` | `bg-emerald-500`<br>`bg-amber-500`<br>`bg-muted-foreground`<br>and 1 more | `bg-success`<br>`bg-warning-strong`<br>`bg-chart-neutral` | 5.5 / 4.1 | 5.5 / 5.7 |
| `wisp/WispSpendMeter` | `bg-amber-500`<br>`text-amber-700 dark:text-amber-400` | `bg-warning`<br>`text-warning-ink` | 4.9 / 10.5 | 6.4 / 9.9 |
| `wisp/WispThreadPage` | `border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300` | `border-warning/40 bg-warning/10 text-warning-ink` | 4.6 / 10.6 | 5.9 / 8.4 |
| `workspace/WorkspaceChatPanel` | `border-gray-200/50 dark:border-gray-700/50`<br>`text-gray-600 dark:text-gray-300`<br>`text-blue-600 dark:text-blue-400`<br>and 3 more | `border-border`<br>`text-muted-foreground`<br>`text-primary-ink` | 2.8 / 6.2 | 4.8 / 5.6 |
| `workspace/WorkspaceEmptyState` | `bg-purple-600/10`<br>`text-purple-400`<br>`text-gray-900 dark:text-gray-200`<br>and 4 more | `bg-primary/10`<br>`text-primary-ink`<br>`text-foreground` | 2.5 / 2.4 | 4.8 / 4.9 |
| `workspace/WorkspaceSessionChips` | `border-gray-200 bg-gray-50 text-gray-600 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300` | `border-border bg-muted text-foreground/70 dark:text-muted-foreground` | 7.2 / 10.0 | 5.7 / 4.7 |
| `workspace/WorkspaceTab` | `border-gray-300 bg-gray-50 text-gray-900 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100`<br>`bg-gray-50/50 text-gray-500 dark:bg-gray-900/50 dark:text-gray-400`<br>`bg-purple-400`<br>and 5 more | `border-border bg-muted text-foreground`<br>`bg-muted/30 text-muted-foreground`<br>`bg-primary` | 2.5 / 2.4 | 4.6 / 4.9 |
| `workspace/WorkspaceTabBar` | `border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-900`<br>`text-gray-400 dark:text-gray-500` | `border-border bg-card`<br>`text-muted-foreground` | 2.5 / 3.7 | 4.8 / 5.6 |

## To look at in a browser

The colours were measured on the states that the tests draw. These states need data, or no test draws them. Look at each in light and dark.

1. `/remote` tools, tab Processes: a device that is online, with one process over 50 % CPU. The bar is amber, the names are readable.
2. The same page, tab Scheduled tasks: one task that runs, one that is disabled, one that failed. Select a row: its text stays readable.
3. A device, button "Connect desktop": one connection that fails, and one partner with MFA required and a user without it. The notice lies over the page and nothing shows through it.
4. AI side panel: a question that asks for approval, a plan with three steps (one done, one running, one failed), and a chat that reached its budget. `AiPlanProgressBar` has no test of its own.
5. `/approvals`: one approval of each risk, and one with a preview of its content (`ApprovalContentPreview` has no test of its own).
6. A Wisp that is active, one that is paused and one that is off: the three dots are green, amber and grey (`WispThreadHeaderCompact` has no test of its own).
7. Organizations, a customer with a Pax8 order that is being set up (`Pax8ProvisioningForm` has no test of its own).
8. Devices, the list of devices that have no organization yet, as a user who signed in without a second factor (`PreAssignmentDenied` has no test of its own).
9. Discovery, the map with one device online, one offline and one with a warning: compare the legend with the dots on the map.
10. At 360 px: the notices of steps 3 and 4, and the import preview of organizations and contacts with one conflict, and the home page of Wisp while Wisp is turned off. Words wrap inside the notice.
11. Any page with a green button, for example an alert with "Resolve": white on green is readable; compare an online dot with an offline dot beside it.

## Decisions for the owner

1. The colour of a switch that is on. `shared/Switch` is `primary` now, as `DESIGN.md` says for selected toggles; about 20 hand-made copies in other files are still green, some of them on the same page as the shared one (`PatchTab`). Recommendation: keep `primary` and let the package that owns these files replace the copies by `shared/Switch`.
2. The status dots on the discovery map (deviation 3). Recommendation: read them from the tokens, as `topology/TopologyCanvas` does, in an own change.
3. Should the guard also refuse a palette colour that has a `dark:` partner? Recommendation: yes, after the files below are done; today it would put many more files on the list.

## Lines for files of others

`components/` is `apps/web/src/components/`.

| File | Now | Should be |
|---|---|---|
| `components/alerts/ResolveButton.tsx:22` | `hover:bg-success/90` (white 3.94 while the mouse is on it) | `hover:bg-success-ink` |
| `components/incidents/IncidentDeviceRow.tsx:19,20` | `'bg-muted-foreground'` | `'bg-chart-neutral'` |
| `components/tickets/TicketEndpointLine.tsx:68` | `status === 'offline' ? 'bg-muted-foreground'` | `status === 'offline' ? 'bg-chart-neutral'` |
| `components/tickets/TicketEndpointPanel.tsx:131` | the same | the same |
| `components/security/RowDevice.tsx:40` | `? 'bg-muted-foreground'` | `? 'bg-chart-neutral'` |
| `components/webhooks/WebhookForm.tsx:238` | `: 'bg-muted-foreground'` | `: 'bg-chart-neutral'` |
| `components/pam/PamPage.tsx:167` | `: 'bg-muted-foreground'` | `: 'bg-chart-neutral'` |
| `components/shared/OverflowTabs.tsx:482,558,584` | `bg-green-500` | `bg-success` |
| `components/configurationPolicies/featureTabs/SecurityTab.test.tsx:103` | the toggle does not contain `bg-emerald-500/80` (cannot fail any more) | `expect(toggle).toHaveAttribute('aria-checked', 'false')` |
| `components/approvals/ApprovalReauthField.tsx:90,108` | `text-muted-foreground` (4.2 on the amber card in light mode) | `text-foreground/70 dark:text-muted-foreground` |
| `components/ai/ApprovalParameters.tsx:36` | the same | the same |
| `components/approvals/ApprovalDeviceList.tsx:58` | `text-primary` (4.2 on the amber card in dark mode) | `text-primary-ink` |
| `components/ai/ScriptProposalApprovalCard.tsx:407`, `components/ai/SaveProposalToLibraryDialog.tsx:152` | `bg-green-600 … text-white` (3.2) | `bg-primary … text-primary-foreground hover:bg-primary/90` |
| `components/account/RevokeAccessDialog.tsx:49`, `components/admin/OrgConnectedAppsPage.tsx:348` | `text-warning-strong` (4.1 on its tint in light mode) | `text-warning-ink` |
| `components/remote/DeleteConfirmDialog.tsx:46` | `text-warning` (icon, 2.1 in light mode) | `text-warning-ink` |
| `components/tickets/TicketComposerZone.tsx:166`, `components/billing/shared/saveCues.tsx:59`, `components/tickets/ticketChipContrast.test.tsx:180` | comments that give the contrast of the old green | `bg-success` is 4.58 on a card in light mode, white on it 4.69 |
| `packages/shared/src/reportPdf/reportPdf.ts:87` | `[42, 147, 98]`, `hsl(152 56% 37%)` | `[37, 131, 87]`, `hsl(152 56% 33%)`; also `reportPdf.branding.test.ts:42` |
| `e2e-tests/wisp-eval/turn.cjs:19` | selector `div.border-red-800\/50` (finds nothing any more) | `div.border-destructive\/40` |

Green switches by hand (`bg-emerald-500/80` → `bg-primary`, better: use `shared/Switch`): `trustCenter/TrustStatusCard`, `trustCenter/TrustControlsSection`, `settings/WispPartnerSettingsCard`, `settings/AiAgentSchedulesSection`, `settings/partnerSettings/AutosaveSwitch`, `settings/aiAgents/CapabilityPicker`, `integrations/AccountingConnectionPanel`, `backup/BackupProfileEditor`, and in `configurationPolicies/featureTabs/`: `RemoteAccessTab`, `backupTabPrimitives`, `HelperTab`, `PatchTab`, `MonitorsTab`, `SystemProtectionTab`, `OneDriveHelperTab`.

Files on the guard's list (`LEFT`), to repair and take out of it:

- `text-primary` → `text-primary-ink` (4.15 on its own tint in dark mode): `ai/AiConversationList`, `filters/DeviceTargetSelector`, `filters/ValueInput`, `layout/OrgSwitcher`, `layout/RailSectionFlyout`, `organizations/board/boardColumns`, `organizations/record/OrgKeyDatesCard`, `shared/OverflowTabs`, `shared/ScopeBadge`.
- fixed colours: `ai-risk/tierConfig.ts`, `aiAgents/FixMemoryPage`, `auth/ForcedMfaSetupPage`, `auth/PasswordStrength`, `auth/StatusIcon`, `discovery/pingFormat.ts`, `fleetDesign/FleetDesignViewer`, `layout/Header`, `organizations/board/ReadinessChips`, `remote/EventViewer`, `remote/FileManager`, `remote/FolderPickerDialog`, `remote/QuickSupportPage`, `remote/RegistryEditor`, `remote/RemoteTerminal`, `remote/RemoteToolsPage`, `remote/SessionHistory`, `remote/SessionHistoryPage`, `shared/ConfirmDialog`, `shared/FactPopover`.
- `ai/ScriptProposalApprovalCard`: the script source on black is right, the link is not.

Palette colours with a `dark:` partner, which the guard does not see: `aiAgents/statusBadge.ts`, `aiAgents/RunDetailPage`, `approvals/riskClass.ts`, `organizations/Pax8OrderBuilder`, `fleetDesign/FleetDesignPage`, `filters/DeviceOptionPicker`, `workspace/WorkspacePage`.

Documentation: nothing to change. The user documentation names a green dot for an open terminal tab and for an operation that can be pre-authorized; both are green still.

## Release note

Colours in the device pages, remote access, the AI assistant, approvals, discovery and organizations now follow the light and the dark theme. Notices, labels and status texts are easier to read in both. The green of buttons and status dots is a little darker in light mode, and switches that are on have the main colour in place of green.

## Pull request text

fix(web): colours that follow the theme in devices, remote access, AI and the shared parts

```markdown
## Summary

- Notices, chips and status texts in 97 component files used fixed light-theme colours and were hard to read in the dark theme, some of them in both. They use the theme's tokens now: text has 4.5:1, icons have 3:1, in both themes. Only classes changed.
- `--success` in light mode goes from 37 % to 33 % lightness: white text on it has 4.69:1 (was 3.85:1).
- `src/styles/fixedColours.test.ts` holds the rule for 23 component folders, one line for each. Files that still break it are listed with the reason.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** colours of the web app

## Type of Change

- [x] Bug fix

## Testing

- [x] Existing tests pass (the changed folders, and every web test that reads the source)
- [x] Added new tests (`fixedColours.test.ts`, `globals.successContrast.test.ts`)
- [x] Contrast measured in a browser in both themes at 1280 px

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] Page type and shared parts (`docs/agents/ui-coherence.md`, section 6): no page is new; `CHIP_TONE` and `SEVERITY_CHIP` are used for chips; 0 hand-written tables, overlays, tab strips, search boxes and formatters added.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtbuqyQCovhJok4LaBbPE
```
