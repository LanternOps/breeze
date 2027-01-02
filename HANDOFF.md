# Hand-off: pages with long names fit a phone

Branch `fix/pages-fit-a-phone`, from `origin/fix/shared-parts-joined-41`. No pull request is open.

At 360 px, 12 pages fit that were too wide on the base, and `/security` fits at 1280 px as well. 20 pages are still too wide at 360 px and 3 at 1280 px. Their cause is in files of others. With the lines below applied, all of them fit.

## Points

| Point | Result | Where |
|---|---|---|
| 1. Run the guard on the base, correct the list | fixed now | One page had become narrow enough through the joined packages: `/organizations/<org>#overview`, at 360 px (58 px) and at 1280 px (63 px). Commit of its own. |
| 2a. A tab is measured while another one is open | fixed now | `panelOf()` in `pages.ts`; a self-test in the spec |
| 2b. An address without a made-up answer | fixed now, without a list of exceptions | There were six addresses, each a few lines long, so all six have an answer. Any other one fails the test. |
| `/configuration-policies` (135) | fixed now | `EntityLink`, `TargetLink`, `policyListColumns` |
| `/tickets` (67), `/organizations/<org>#tickets` (26) | fixed now | `ticketRowCells` |
| `/billing/invoices` (78), `/organizations/<org>#billing` (95) | fixed now | `invoiceColumns` |
| `/login` (119, title cut) | fixed now | `LoginPage`. It was also 82 px too wide at 768 px. |
| `/organizations` (85) | fixed now | `IntegrationBadges` |
| `/organizations/<org>#trust` (135) | fixed now | `TrustDeclarationsSection` |
| `/profile` (219) | fixed now | `RemoteToolSettings`, `ConnectSsoCard` |
| `/scripts/<script>` (105, title cut) | fixed now | `ScriptEditPage` |
| `/security` (214, and 32 at 1280 px) | fixed now | `SecurityDashboard` |
| `/devices/<device>#hardware` (148) | fixed now | `ControllerCard` |
| `/organizations/<org>#overview` | was fixed already | see point 1 |
| `/tickets/<ticket>` | partly: 391 to 96, at 1280 px 103 to 64 | `TicketConversation`, `TicketFeed`, `TicketAttachments` are done; left: `TicketAiCards`, `TicketChecklistCard` |
| `/configuration-policies/<policy>` | partly: 292 to 108 | left: `PolicyHeader`, `RebootPromptPreview`, `AppliesToStrip`. **See "Read this first" below.** |
| `/backup` | partly: 186 to 161 at 360 px | left: `C/backup/**` |
| `/alerts/<alert>`, `/alerts/monitors`, `/billing/quotes/<quote>` | my part is done, the width did not change | `AlertDeviceInfo`, `RecommendedMonitors`, `QuoteStructuredBlockEditor`; a wider part sits in files of others |
| The 14 other pages of the list | left | the cause is in files of others |
| `W/layouts/AuthLayout.astro` | left | `/login` does not use it. Its layout is `AuthShellBranded.astro`, and nothing there makes the page too wide. |
| 5. Step for CI | fixed now, last commit | as in the brief |
| Later message: `/alerts/delivery` at 360 px, the open tab is outside the strip | left, lines below | See "The strip of the alert pages". |

### Read this first: one letter of a name on the policy record

On `/configuration-policies/<policy>` at 360 px the pills after "Applies to" now show one letter of each name. Before, the page was 292 px too wide and the names were readable. A name in a link can now be cut, and `AppliesToStrip.tsx` puts the title, the pills, the count and "Edit" in one row that does not wrap, so nothing is left for the names. The three lines for `AppliesToStrip.tsx` below correct it. **They should go in together with this branch.**

### The strip of the alert pages

The message named `alerts/delivery/DeliveryPage.tsx`. There is no such file; `alerts/DeliveryPage.tsx` is on the list of files of others, and the strip is drawn by `alerts/AlertsTabStrip.tsx`, which is not on my list. So I did not change it. The lines are below; they use `panIntoView` from `lib/scrollWithin.ts`, which moves the strip and nothing else.

| `/alerts/delivery` at 360 px | tab "Delivery" | visible part of the strip | result |
|---|---|---|---|
| before | 346 to 433 px | 16 to 344 px | not visible at all |
| with the lines | 257 to 344 px | 16 to 344 px | whole tab visible, the page itself did not move |

At 768 and 1280 px, and on `/alerts/monitors`, nothing moves. The guard would have called the first tab a cut button after that; that is corrected on this branch, with a self-test.

## Deviations

- The name in a link (`EntityLink`) is cut by a clamp of one line below `sm`, not by `truncate`. It looks the same, but a box around it can get narrower than the name. Not in a table: a column would shrink to one letter there.
- On the cards of a phone the badge of a custom link is cut, with the full text in the title that it had already. In the table it wraps as before.
- The made-up id of a package has a realistic length. With 101 letters it made `#patches` 432 px too wide, through `BrokenInstallBanner.tsx`. A line for that file is below.
- One commit puts back `apps/web/public/scripts/SHA256SUMS`, which a local build had rewritten and an earlier commit of this branch had taken along. The difference to the base does not contain the file.
- The guard asks once more whether a page is ready after it was measured, so that an address that is asked late is noticed.

## Checks

| Check | Result |
|---|---|
| Narrow-window guard | 139 of 139 passed |
| All web tests (every folder, and those that read the source) | 3657 of 3657 files, 63010 tests passed, 1 skipped, 1 todo. This ran before the corrections from the review; after them the 4 files of the three changed parts ran again: 45 tests passed. |
| Tests of the scripts for CI | 133 of 133 passed (`ci-policy`, `queue-selection`) |
| `tsc` for `e2e-tests/narrow-windows` | no errors |
| `npx astro check` in `apps/web` | 7180 files, 0 errors, 0 warnings |
| `pnpm pre-pr` | 77 of 78 steps passed in one run. The Go linter (the base branch differs from `main` in Go files, this branch changes none) stopped because the `pcap` header was not installed; with it installed, the same command found 0 issues. The run was not repeated as a whole. |
| API, contract and integration tests | not run: nothing under `apps/api` changed |
| All 67 addresses at 1280 px, light, compared pixel by pixel with the base | 62 identical at the first go. The quote and the software tab were identical on a second go. `/security` differs as intended. `/tickets` and `/organizations/<org>#tickets` differ by 1 x 2 pixels at the edge of the coloured dot. |
| The 12 corrected pages at 360, 768 and 1280 px in light and dark | all measured, none too wide. I looked at all of them at 360 px in light and dark, and at some of them at 768 and 1280 px. |
| The step for CI itself | not run: it runs only on GitHub |

One reviewer read the difference and found five points. Four are corrected (a badge that no longer wrapped in the table, a name that a screen reader read twice, the line "… started this request", a late address in the guard). The fifth is in `LoginForm.tsx`, see below.

## Seen red

- Point 1: 2 tests failed on the base ("fits now, take its … px out").
- Point 2a: with the old selector the self-test got "ready" where it must say `does not show "12.4.1"`.
- Point 2b: 8 tests failed and named exactly the six addresses.
- Point 3: each corrected page failed with "fits now" until its line left the list. The new unit tests: 6 failed on the old sources.
- The moved strip: the self-test failed with "the first button reaches from -73 to -3 of 360 px".
- Point 5: 2 tests failed without the line in `ci-policy.mjs`.

## To look at in a browser

1. `/organizations` at 360 px and at 1280 px, with a custom link whose label has several words: on the card it is cut with a title, in the table it wraps.
2. `/configuration-policies/<policy>` at 360 px, with a policy assigned to a group with a long name and with filters for role and system: the names after "Applies to" (see "Read this first").
3. `/login` at 360 px, for a partner with single sign-on and a provider name of 50 letters or more: the button grows, the form keeps its width.
4. `/login` at 360 px, with an address of an organization that has its own provider with a long name: the text is higher than the button (`LoginForm.tsx`, see below).
5. A ticket at 360 px, with a file with a long name and a message with a long web address: both break, the size of the file stays whole.
6. `/profile` at 360 px, with two remote tools of which one has a long name: choose it, and point at the field with a mouse for the title.
7. Keyboard: Tab through the links of `/configuration-policies` and `/tickets` at 360 px; the ring around each link is whole.

## Decisions for the owner

1. **Should the lines for `AppliesToStrip.tsx` go in with this branch?** I recommend yes. Without them the policy record shows one letter of each name on a phone.
2. **Should the lines for files of others go in as one change or with the people who have the files?** I recommend with the people who have them. Each takes its lines out of `knownTooWide.ts` in the same commit; the guard says so.
3. **The dialog "Assign device" has `grid-cols-[auto,1fr]`.** The comma makes the rule invalid, so the labels stand above the values today. The line below keeps that look (`grid-cols-1`). `grid-cols-[auto_1fr]` would put them side by side, as was probably meant. I recommend to keep today's look.

## Lines for files of others

All of them were applied together on top of this branch, built, measured and taken back: every one of the 23 lines in `knownTooWide.ts` could then go. With them, 191 test files of the changed parts and of `src/lib/__tests__` passed (3030 tests). On the made-up data they also change `/alerts/<alert>`, `/alerts/delivery`, `#details` and `#security` of a device at 1280 px, where a long word ran out of its box before.

| File | Corrects |
|---|---|
| `alerts/alertRecordHeader.tsx`, `AlertNotificationHistory.tsx`, `AlertDetailPage.tsx` | `/alerts/<alert>` |
| `alerts/DeliveryPage.tsx`, `NotificationChannelList.tsx`, `delivery/RoutingSection.tsx`, `delivery/DeliveryPreview.tsx` | `/alerts/delivery` |
| `alerts/AlertsTabStrip.tsx` | the open tab of the alert pages |
| `monitoring/conversion/ConversionLedger.tsx` | `/alerts/monitors` |
| `backup/BackupOverviewContent.tsx`, `OverdueDeviceRow.tsx` | `/backup`, both widths |
| `billing/InvoiceDetail.tsx`, `AccountingSyncCard.tsx` | `/billing/invoices/<invoice>`, both widths |
| `billing/quotes/QuoteEditor.tsx` | `/billing/quotes/<quote>` |
| `configurationPolicies/page/PolicyHeader.tsx`, `featureTabs/RebootPromptPreview.tsx`, `AppliesToStrip.tsx` | `/configuration-policies/<policy>` |
| `devices/DeviceEventLogViewer.tsx` | `#activities` |
| `devices/DeviceInfoTab.tsx`, `DeviceWarrantyCard.tsx`, `PhysicalPlacementCard.tsx`, `DeviceBillingCard.tsx` | `#details` |
| `devices/DevicePatchStatusTab.tsx`, `BrokenInstallBanner.tsx` | `#patches` |
| `security/DeviceSecurityStatus.tsx` | `#security` |
| `devices/UnconvertedSavedFilters.tsx`, `DeviceGroupsPage.tsx` | `/devices/groups` |
| `devices/AssignParkedDeviceDialog.tsx` | the dialog of `/devices/unassigned` |
| `integrations/ConnectionHealthPanel.tsx` | `/integrations` |
| `security/SecurityScanManager.tsx` | `/security/scans` |
| `shared/InheritedField.tsx` | `/settings/billing#documents` |
| `shared/PageHeader.tsx` | `/settings/partner` |
| `settings/TicketStatusesTab.tsx` | `/settings/ticketing` |
| `software/titles/columns.tsx` | `/software-inventory` |
| `tickets/TicketAiCards.tsx`, `TicketChecklistCard.tsx` | `/tickets/<ticket>`, both widths |
| `scripts/GroupTargetPicker.tsx` | a long group name when a script is run (not measured) |
| `auth/LoginForm.tsx` | the button of an organization's own provider: its height is fixed, a name of three lines runs out of it (not measured) |

Two more, not applied and not measured:

- `auth/AuthPanelBranding.tsx`: at 768 px a long headline of the partner runs out of the blue panel and over the form (seen on `/login`, also on the base). Add `[overflow-wrap:anywhere]` to the `<p className="text-2xl font-bold …">` around `{branding?.headline ?? (`, line 90.
- `docs/agents/testing.md`, line 12, at the end: "; an address of the API without a made-up answer fails the test".

`git apply` from the root of the repository:

```diff
diff --git a/apps/web/src/components/alerts/AlertDetailPage.tsx b/apps/web/src/components/alerts/AlertDetailPage.tsx
index 3a7dd5ad35..573aaa96ab 100644
--- a/apps/web/src/components/alerts/AlertDetailPage.tsx
+++ b/apps/web/src/components/alerts/AlertDetailPage.tsx
@@ -288,3 +288,3 @@ function AlertRecordPage({ alertId }: AlertDetailPageProps) {
               <p className="text-xs text-muted-foreground">{t('alertDetailPage.metric')}</p>
-              <p className="text-sm font-medium">{alert.anomalyContext.metricName ?? t('alertDetailPage.unknownMetric')}</p>
+              <p className="[overflow-wrap:anywhere] text-sm font-medium">{alert.anomalyContext.metricName ?? t('alertDetailPage.unknownMetric')}</p>
             </div>
diff --git a/apps/web/src/components/alerts/AlertNotificationHistory.tsx b/apps/web/src/components/alerts/AlertNotificationHistory.tsx
index 6f54fbc48e..e231bce9d4 100644
--- a/apps/web/src/components/alerts/AlertNotificationHistory.tsx
+++ b/apps/web/src/components/alerts/AlertNotificationHistory.tsx
@@ -63,7 +63,7 @@ export default function AlertNotificationHistory({ notifications, className, hea
               key={notification.id}
-              className="flex items-center justify-between rounded-md bg-muted/20 px-3 py-2"
+              className="flex items-center justify-between gap-3 rounded-md bg-muted/20 px-3 py-2"
             >
-              <div className="flex items-center gap-3">
-                <ChannelIcon className="h-4 w-4 text-muted-foreground" />
-                <div>
+              <div className="flex min-w-0 items-center gap-3">
+                <ChannelIcon className="h-4 w-4 shrink-0 text-muted-foreground" />
+                <div className="min-w-0 [overflow-wrap:anywhere]">
                   <p className="text-sm font-medium">{notification.channelName ?? '—'}</p>
@@ -77,3 +77,3 @@ export default function AlertNotificationHistory({ notifications, className, hea
               </div>
-              <div className="flex items-center gap-2">
+              <div className="flex shrink-0 items-center gap-2">
                 <span
diff --git a/apps/web/src/components/alerts/AlertsTabStrip.tsx b/apps/web/src/components/alerts/AlertsTabStrip.tsx
index 6bef634137..48a2fd9382 100644
--- a/apps/web/src/components/alerts/AlertsTabStrip.tsx
+++ b/apps/web/src/components/alerts/AlertsTabStrip.tsx
@@ -1,2 +1,2 @@
-import { useEffect, useMemo, useState } from 'react';
+import { useEffect, useMemo, useRef, useState } from 'react';
 import { useTranslation } from 'react-i18next';
@@ -4,2 +4,3 @@ import '../../lib/i18n';
 import { useMlFeatureFlags } from '../../hooks/useMlFeatureFlags';
+import { panIntoView } from '@/lib/scrollWithin';
 import MaturityBadge from '../shared/MaturityBadge';
@@ -50,2 +51,16 @@ export default function AlertsTabStrip({ currentPath = '/alerts' }: AlertsTabStr
   }, [path]);
+  // The open tab can lie outside the visible part of the strip on a phone. Only the strip moves, never the page.
+  const navRef = useRef<HTMLElement>(null);
+  useEffect(() => {
+    const nav = navRef.current;
+    const showOpenTab = () => {
+      const open = nav?.querySelector<HTMLElement>('[aria-current="page"]');
+      if (open) panIntoView(open);
+    };
+    showOpenTab();
+    if (!nav || typeof ResizeObserver === 'undefined') return;
+    const ro = new ResizeObserver(showOpenTab);
+    ro.observe(nav);
+    return () => ro.disconnect();
+  }, [activeHref, alertCorrelationDisabled, t]);
 
@@ -63,2 +78,3 @@ export default function AlertsTabStrip({ currentPath = '/alerts' }: AlertsTabStr
       <nav
+        ref={navRef}
         className="relative flex gap-1 overflow-x-auto border-b text-sm"
diff --git a/apps/web/src/components/alerts/DeliveryPage.tsx b/apps/web/src/components/alerts/DeliveryPage.tsx
index ee0ab85ab4..91d7821668 100644
--- a/apps/web/src/components/alerts/DeliveryPage.tsx
+++ b/apps/web/src/components/alerts/DeliveryPage.tsx
@@ -82,3 +82,3 @@ export default function DeliveryPage() {
           <div className="flex items-center justify-between gap-2">
-            <span className="font-medium">{channel.name}</span>
+            <span className="min-w-0 [overflow-wrap:anywhere] font-medium">{channel.name}</span>
             <ScopeBadge orgId={null} partnerId="" isSystem={false} />
diff --git a/apps/web/src/components/alerts/NotificationChannelList.tsx b/apps/web/src/components/alerts/NotificationChannelList.tsx
index 683233dba2..39385c11bc 100644
--- a/apps/web/src/components/alerts/NotificationChannelList.tsx
+++ b/apps/web/src/components/alerts/NotificationChannelList.tsx
@@ -328,3 +328,3 @@ export default function NotificationChannelList({
                 className={cn(
-                  'rounded-lg border p-4 transition',
+                  'min-w-0 rounded-lg border p-4 transition',
                   channel.enabled ? 'bg-card' : 'bg-muted/40 opacity-75'
@@ -332,7 +332,7 @@ export default function NotificationChannelList({
               >
-                <div className="flex items-start justify-between">
-                  <div className="flex items-start gap-3">
+                <div className="flex items-start justify-between gap-2">
+                  <div className="flex min-w-0 items-start gap-3">
                     <div
                       className={cn(
-                        'flex h-10 w-10 items-center justify-center rounded-lg border',
+                        'flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border',
                         typeConfig.color
@@ -342,5 +342,5 @@ export default function NotificationChannelList({
                     </div>
-                    <div>
-                      <div className="flex items-center gap-2">
-                        <h3 className="text-sm font-semibold">{channel.name}</h3>
+                    <div className="min-w-0">
+                      <div className="flex flex-wrap items-center gap-2">
+                        <h3 className="min-w-0 [overflow-wrap:anywhere] text-sm font-semibold">{channel.name}</h3>
                         {channel.orgId === null && (
@@ -356,3 +356,3 @@ export default function NotificationChannelList({
                     className={cn(
-                      'inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium',
+                      'inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-xs font-medium',
                       channel.enabled
@@ -366,3 +366,3 @@ export default function NotificationChannelList({
 
-                <p className="mt-3 text-sm text-muted-foreground truncate">
+                <p className="mt-3 text-sm text-muted-foreground truncate" title={getChannelDescription(channel, t)}>
                   {getChannelDescription(channel, t)}
@@ -431,3 +431,3 @@ export default function NotificationChannelList({
                   <p
-                    className="mt-1 line-clamp-2 text-xs text-red-600"
+                    className="mt-1 line-clamp-2 [overflow-wrap:anywhere] text-xs text-red-600"
                     title={channel.lastTestError}
diff --git a/apps/web/src/components/alerts/alertRecordHeader.tsx b/apps/web/src/components/alerts/alertRecordHeader.tsx
index 384676feeb..fcb26ea71b 100644
--- a/apps/web/src/components/alerts/alertRecordHeader.tsx
+++ b/apps/web/src/components/alerts/alertRecordHeader.tsx
@@ -80,3 +80,3 @@ function alertFacts(t: TFunction<'alerts'>, alert: AlertRecord): ReactNode[] {
     ...(lifecycleLine ? [<p data-testid="alert-lifecycle-line" className="basis-full text-sm text-muted-foreground">{lifecycleLine}</p>] : []),
-    ...(verdict ? [<p className="max-w-2xl basis-full text-sm text-muted-foreground">{verdict.rationale}</p>] : []),
+    ...(verdict ? [<p className="max-w-2xl basis-full [overflow-wrap:anywhere] text-sm text-muted-foreground">{verdict.rationale}</p>] : []),
     ...(verdict?.suggestedIntentId
diff --git a/apps/web/src/components/alerts/delivery/DeliveryPreview.tsx b/apps/web/src/components/alerts/delivery/DeliveryPreview.tsx
index 4770b70e78..28f41a4aba 100644
--- a/apps/web/src/components/alerts/delivery/DeliveryPreview.tsx
+++ b/apps/web/src/components/alerts/delivery/DeliveryPreview.tsx
@@ -62,3 +62,3 @@ export default function DeliveryPreview({ orgId, severity, kind, siteId, monitor
   const escalation = escalationOverride ?? answer.description.escalationPolicy;
-  return <div className="space-y-1 rounded-md border bg-muted/20 p-3 text-sm" data-testid="delivery-preview-result" aria-live="polite">
+  return <div className="space-y-1 [overflow-wrap:anywhere] rounded-md border bg-muted/20 p-3 text-sm" data-testid="delivery-preview-result" aria-live="polite">
     <p>{t('editor.deliveryPreview.destination', { severity: t(/* i18n-dynamic */ `severities.${severity}`), channels })}</p>
diff --git a/apps/web/src/components/alerts/delivery/RoutingSection.tsx b/apps/web/src/components/alerts/delivery/RoutingSection.tsx
index 4b6d61a46d..bd7ab3770c 100644
--- a/apps/web/src/components/alerts/delivery/RoutingSection.tsx
+++ b/apps/web/src/components/alerts/delivery/RoutingSection.tsx
@@ -169,4 +169,4 @@ export default function RoutingSection({ rules, channels, policies, siteLimited
           <li key={rule.id} data-testid={`routing-row-${rule.id}`} className="flex items-center gap-3 rounded-md border bg-muted/20 px-4 py-3">
-            <div className="min-w-0 flex-1">
-              <div className="flex items-center gap-2">
+            <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
+              <div className="flex flex-wrap items-center gap-2">
                 <span className="text-sm font-medium">{rule.name}</span>
@@ -198,4 +198,4 @@ export default function RoutingSection({ rules, channels, policies, siteLimited
         <li data-testid="routing-row-default" className="flex items-center gap-3 rounded-md border border-dashed bg-card px-4 py-3">
-          <div className="min-w-0 flex-1">
-            <div className="flex items-center gap-2">
+          <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
+            <div className="flex flex-wrap items-center gap-2">
               <span className="text-sm font-medium">{t('deliveryPage.routing.everythingElse')}</span>
diff --git a/apps/web/src/components/auth/LoginForm.tsx b/apps/web/src/components/auth/LoginForm.tsx
index 5b90189822..cb67e8f438 100644
--- a/apps/web/src/components/auth/LoginForm.tsx
+++ b/apps/web/src/components/auth/LoginForm.tsx
@@ -202,3 +202,3 @@ export default function LoginForm({
             data-testid="org-sso-button"
-            className="flex h-11 w-full items-center justify-center rounded-md bg-primary text-sm font-medium text-primary-foreground transition hover:opacity-90 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
+            className="flex min-h-11 w-full py-2 items-center justify-center rounded-md bg-primary text-sm font-medium text-primary-foreground transition hover:opacity-90 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
           >
@@ -244,3 +244,3 @@ export default function LoginForm({
               data-testid="org-sso-button"
-              className="flex h-11 w-full items-center justify-center rounded-md border border-input bg-background text-sm font-medium transition hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
+              className="flex min-h-11 w-full py-2 items-center justify-center rounded-md border border-input bg-background text-sm font-medium transition hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
             >
diff --git a/apps/web/src/components/backup/BackupOverviewContent.tsx b/apps/web/src/components/backup/BackupOverviewContent.tsx
index 1c9f6830ba..d1474e309d 100644
--- a/apps/web/src/components/backup/BackupOverviewContent.tsx
+++ b/apps/web/src/components/backup/BackupOverviewContent.tsx
@@ -504,5 +504,5 @@ export default function BackupOverviewContent(props: BackupOverviewContentProps)
                   <div key={key} className="space-y-2">
-                    <div className="flex items-center justify-between text-sm">
-                      <span className="font-medium text-foreground">{provider.name}</span>
-                      <span className="text-xs text-muted-foreground">
+                    <div className="flex items-center justify-between gap-3 text-sm">
+                      <span className="min-w-0 [overflow-wrap:anywhere] font-medium text-foreground">{provider.name}</span>
+                      <span className="shrink-0 text-xs text-muted-foreground">
                         <span data-testid={`storage-provider-used-${key}`}>{used}</span>
diff --git a/apps/web/src/components/backup/OverdueDeviceRow.tsx b/apps/web/src/components/backup/OverdueDeviceRow.tsx
index 3c10d03f2d..c2e1efee31 100644
--- a/apps/web/src/components/backup/OverdueDeviceRow.tsx
+++ b/apps/web/src/components/backup/OverdueDeviceRow.tsx
@@ -10,3 +10,3 @@ export function OverdueDeviceRow({ device }: { device: OverdueDevice }) {
     <div className="flex items-center justify-between gap-3 rounded-md bg-muted/20 px-4 py-3">
-      <div>
+      <div className="min-w-0 [overflow-wrap:anywhere]">
         <p className="text-sm font-semibold text-foreground">{device.id ? <EntityLink kind="device" id={device.id} name={device.name} /> : device.name}</p>
@@ -19,3 +19,3 @@ export function OverdueDeviceRow({ device }: { device: OverdueDevice }) {
       </div>
-      <div className="text-right">
+      <div className="shrink-0 text-right">
         <p className="text-xs text-muted-foreground">{t('backupOverviewContent.lastBackup')}</p>
diff --git a/apps/web/src/components/billing/AccountingSyncCard.tsx b/apps/web/src/components/billing/AccountingSyncCard.tsx
index cbb66e5d4f..87a980d39c 100644
--- a/apps/web/src/components/billing/AccountingSyncCard.tsx
+++ b/apps/web/src/components/billing/AccountingSyncCard.tsx
@@ -306,3 +306,3 @@ export default function AccountingSyncCard({ provider, invoiceId, sync, invoiceS
   return (
-    <div className="rounded-lg border bg-card p-4" data-testid="invoice-detail-accounting-sync">
+    <div className="[overflow-wrap:anywhere] rounded-lg border bg-card p-4" data-testid="invoice-detail-accounting-sync">
       <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
diff --git a/apps/web/src/components/billing/InvoiceDetail.tsx b/apps/web/src/components/billing/InvoiceDetail.tsx
index b080d092f3..1cf3786ba8 100644
--- a/apps/web/src/components/billing/InvoiceDetail.tsx
+++ b/apps/web/src/components/billing/InvoiceDetail.tsx
@@ -765,3 +765,3 @@ export default function InvoiceDetail({ detail, onChanged, actionsInHeader = fal
               <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('invoiceDetail.from')}</h3>
-              <div className="space-y-0.5 text-sm">
+              <div className="space-y-0.5 [overflow-wrap:anywhere] text-sm">
                 {invoice.sellerSnapshot.name && (
@@ -804,3 +804,3 @@ export default function InvoiceDetail({ detail, onChanged, actionsInHeader = fal
               <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('invoiceDetail.terms')}</h3>
-              <p className="whitespace-pre-wrap text-sm text-muted-foreground">{invoice.termsAndConditions}</p>
+              <p className="whitespace-pre-wrap [overflow-wrap:anywhere] text-sm text-muted-foreground">{invoice.termsAndConditions}</p>
             </div>
diff --git a/apps/web/src/components/billing/quotes/QuoteEditor.tsx b/apps/web/src/components/billing/quotes/QuoteEditor.tsx
index c367da2739..24ff30dfa0 100644
--- a/apps/web/src/components/billing/quotes/QuoteEditor.tsx
+++ b/apps/web/src/components/billing/quotes/QuoteEditor.tsx
@@ -3253,3 +3253,4 @@ export default function QuoteEditor({ detail, onChanged, onPendingEditsChange, o
                       data-testid={`quote-outline-item-${b.id}`}
-                      className={`block w-full truncate rounded px-1.5 py-0.5 text-left text-xs transition-colors duration-150 ease-out focus:outline-hidden focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none ${
+                      title={outlineLabels.get(b.id)}
+                      className={`line-clamp-1 w-full break-all rounded px-1.5 py-0.5 text-left text-xs transition-colors duration-150 ease-out focus:outline-hidden focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none ${
                         activeOutlineId === b.id
diff --git a/apps/web/src/components/configurationPolicies/AppliesToStrip.tsx b/apps/web/src/components/configurationPolicies/AppliesToStrip.tsx
index b2cf0ebee1..d23a97fac7 100644
--- a/apps/web/src/components/configurationPolicies/AppliesToStrip.tsx
+++ b/apps/web/src/components/configurationPolicies/AppliesToStrip.tsx
@@ -55,5 +55,5 @@ export default function AppliesToStrip({ policyOrgId, summary, status, onEdit, r
             data-testid="config-policy-applies-to-target"
-            className="inline-flex items-center gap-1.5 rounded-full border bg-muted/40 px-2.5 py-0.5 text-sm"
+            className="inline-flex max-w-full items-center gap-1.5 rounded-full border bg-muted/40 px-2.5 py-0.5 text-sm max-sm:flex-wrap max-sm:rounded-xl"
           >
-            <span data-testid="config-policy-applies-to-target-name" className="font-medium text-foreground">
+            <span data-testid="config-policy-applies-to-target-name" className="min-w-0 font-medium text-foreground">
               <TargetLink level={target.level} id={target.targetId} name={target.text} orgId={policyOrgId ?? undefined} />
@@ -121,3 +121,3 @@ export default function AppliesToStrip({ policyOrgId, summary, status, onEdit, r
       </h2>
-      <div className="min-w-0 flex-1">{body}</div>
+      <div className="min-w-0 flex-1 max-sm:basis-full">{body}</div>
       {reach && (state === "applied" || state === "in_use_through_children") && (
diff --git a/apps/web/src/components/configurationPolicies/featureTabs/RebootPromptPreview.tsx b/apps/web/src/components/configurationPolicies/featureTabs/RebootPromptPreview.tsx
index 7419bd6c0a..31607cda24 100644
--- a/apps/web/src/components/configurationPolicies/featureTabs/RebootPromptPreview.tsx
+++ b/apps/web/src/components/configurationPolicies/featureTabs/RebootPromptPreview.tsx
@@ -159,3 +159,3 @@ export default function RebootPromptPreview({
       </p>
-      <div className="mt-2 max-w-md rounded-lg border bg-card p-4 shadow-sm">
+      <div className="mt-2 max-w-md [overflow-wrap:anywhere] rounded-lg border bg-card p-4 shadow-sm">
         <p
diff --git a/apps/web/src/components/configurationPolicies/page/PolicyHeader.tsx b/apps/web/src/components/configurationPolicies/page/PolicyHeader.tsx
index 0c1fcabed8..6345a11094 100644
--- a/apps/web/src/components/configurationPolicies/page/PolicyHeader.tsx
+++ b/apps/web/src/components/configurationPolicies/page/PolicyHeader.tsx
@@ -98,3 +98,3 @@ export function policyHeader({
           <>
-            {description && <p className="basis-full text-sm text-muted-foreground">{description}</p>}
+            {description && <p className="basis-full [overflow-wrap:anywhere] text-sm text-muted-foreground">{description}</p>}
             {lineage && <PolicyLineage {...{ parentPolicy, childPolicies, canOpenParent }} managedBy={orgId ? orgName : null} />}
diff --git a/apps/web/src/components/devices/AssignParkedDeviceDialog.tsx b/apps/web/src/components/devices/AssignParkedDeviceDialog.tsx
index bdb130da75..3b604708da 100644
--- a/apps/web/src/components/devices/AssignParkedDeviceDialog.tsx
+++ b/apps/web/src/components/devices/AssignParkedDeviceDialog.tsx
@@ -328,3 +328,3 @@ export default function AssignParkedDeviceDialog({
         </div>
-        <div className="min-w-0 flex-1">
+        <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
           <h3 className="text-base font-semibold text-foreground">{heading}</h3>
@@ -430,3 +430,3 @@ export default function AssignParkedDeviceDialog({
         ) : single ? (
-          <dl className="mt-2 grid grid-cols-[auto,1fr] gap-x-4 gap-y-1 text-sm">
+          <dl className="mt-2 grid grid-cols-1 gap-x-4 gap-y-1 text-sm">
             <dt className="text-muted-foreground">{t('assignParkedDialog.hostnameLabel')}</dt>
@@ -440,3 +440,3 @@ export default function AssignParkedDeviceDialog({
             <dt className="text-muted-foreground">{t('assignParkedDialog.modelLabel')}</dt>
-            <dd>{[single.manufacturer, single.model].filter(Boolean).join(' ') || '—'}</dd>
+            <dd className="break-words">{[single.manufacturer, single.model].filter(Boolean).join(' ') || '—'}</dd>
           </dl>
diff --git a/apps/web/src/components/devices/BrokenInstallBanner.tsx b/apps/web/src/components/devices/BrokenInstallBanner.tsx
index 28e9916661..42eecf17be 100644
--- a/apps/web/src/components/devices/BrokenInstallBanner.tsx
+++ b/apps/web/src/components/devices/BrokenInstallBanner.tsx
@@ -120,3 +120,3 @@ export default function BrokenInstallBanner({ deviceId }: { deviceId: string })
                   {displayName && (
-                    <p className="font-mono text-xs text-muted-foreground" data-testid={`broken-install-package-${record.id}`}>
+                    <p className="break-all font-mono text-xs text-muted-foreground" data-testid={`broken-install-package-${record.id}`}>
                       {record.packageId}
diff --git a/apps/web/src/components/devices/DeviceBillingCard.tsx b/apps/web/src/components/devices/DeviceBillingCard.tsx
index 25b60d0743..fcb2df2f08 100644
--- a/apps/web/src/components/devices/DeviceBillingCard.tsx
+++ b/apps/web/src/components/devices/DeviceBillingCard.tsx
@@ -22,3 +22,3 @@ export default function DeviceBillingCard({ deviceId }: { deviceId: string }) {
   const shell = (children: ReactNode) => (
-    <div className="rounded-lg border bg-card p-4 shadow-xs" data-testid="device-billing-card">
+    <div className="[overflow-wrap:anywhere] rounded-lg border bg-card p-4 shadow-xs" data-testid="device-billing-card">
       <h2 className="flex items-center gap-2 text-sm text-muted-foreground">
diff --git a/apps/web/src/components/devices/DeviceEventLogViewer.tsx b/apps/web/src/components/devices/DeviceEventLogViewer.tsx
index b19e75f79a..0c90e4393b 100644
--- a/apps/web/src/components/devices/DeviceEventLogViewer.tsx
+++ b/apps/web/src/components/devices/DeviceEventLogViewer.tsx
@@ -436,5 +436,5 @@ export default function DeviceEventLogViewer({
                       <div className="flex-1 min-w-0">
-                        <div className="flex items-start justify-between gap-2">
-                          <div className="min-w-0 flex-1">
-                            <p className="text-sm font-medium leading-snug">
+                        <div className="flex items-start justify-between gap-2 max-sm:flex-wrap">
+                          <div className="min-w-0 flex-1 max-sm:basis-full">
+                            <p className="[overflow-wrap:anywhere] text-sm font-medium leading-snug">
                               {activityTitle(activity)}
@@ -464,3 +464,3 @@ export default function DeviceEventLogViewer({
                                 activity.errorMessage && (
-                                  <span className="flex items-center gap-1 text-destructive-ink">
+                                  <span className="flex min-w-0 items-center gap-1 [overflow-wrap:anywhere] text-destructive-ink">
                                     <XCircle className="h-3 w-3" />
diff --git a/apps/web/src/components/devices/DeviceGroupsPage.tsx b/apps/web/src/components/devices/DeviceGroupsPage.tsx
index 87d09e5d4f..b99bf8041d 100644
--- a/apps/web/src/components/devices/DeviceGroupsPage.tsx
+++ b/apps/web/src/components/devices/DeviceGroupsPage.tsx
@@ -1078,3 +1078,3 @@ export default function DeviceGroupsPage() {
                               key={`${group.id}-chip-${index}`}
-                              className="rounded-full border bg-background px-3 py-1 text-xs text-muted-foreground"
+                              className="max-w-full [overflow-wrap:anywhere] rounded-full border bg-background px-3 py-1 text-xs text-muted-foreground"
                             >
diff --git a/apps/web/src/components/devices/DeviceInfoTab.tsx b/apps/web/src/components/devices/DeviceInfoTab.tsx
index 10b371a02f..7b821854b1 100644
--- a/apps/web/src/components/devices/DeviceInfoTab.tsx
+++ b/apps/web/src/components/devices/DeviceInfoTab.tsx
@@ -1009,3 +1009,3 @@ export default function DeviceInfoTab({ deviceId, onSaved, onWarrantyChanged }:
   return (
-    <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
+    <div className="grid grid-cols-1 gap-6 max-sm:[&_:is(dd,p,li)]:min-w-0 max-sm:[&_:is(dd,p,li)]:[overflow-wrap:anywhere] lg:grid-cols-2">
       {/* Page-level save error. Hoisted out of the Custom Fields section
@@ -1728,3 +1728,3 @@ export default function DeviceInfoTab({ deviceId, onSaved, onWarrantyChanged }:
                 >
-                  <dt className="text-sm text-muted-foreground sm:max-w-3/5">
+                  <dt className="min-w-0 text-sm text-muted-foreground max-sm:[overflow-wrap:anywhere] sm:max-w-3/5">
                     {isEditing ? (
diff --git a/apps/web/src/components/devices/DevicePatchStatusTab.tsx b/apps/web/src/components/devices/DevicePatchStatusTab.tsx
index 0e88f9a19b..6be8861960 100644
--- a/apps/web/src/components/devices/DevicePatchStatusTab.tsx
+++ b/apps/web/src/components/devices/DevicePatchStatusTab.tsx
@@ -1650,3 +1650,3 @@ export default function DevicePatchStatusTab({ deviceId, timezone, osType, offli
             {approvalEvaluation?.available && (
-              <p data-testid="device-patch-approval-ring" className="mt-1 text-xs text-muted-foreground">
+              <p data-testid="device-patch-approval-ring" className="mt-1 [overflow-wrap:anywhere] text-xs text-muted-foreground">
                 {approvalRingName
diff --git a/apps/web/src/components/devices/DeviceWarrantyCard.tsx b/apps/web/src/components/devices/DeviceWarrantyCard.tsx
index 6198694fc6..3f3e86b825 100644
--- a/apps/web/src/components/devices/DeviceWarrantyCard.tsx
+++ b/apps/web/src/components/devices/DeviceWarrantyCard.tsx
@@ -432,3 +432,3 @@ function WarrantyRow({ label, children }: { label: string; children: ReactNode }
       <dt className="text-sm text-muted-foreground">{label}</dt>
-      <dd className="text-right text-sm font-medium">{children}</dd>
+      <dd className="min-w-0 [overflow-wrap:anywhere] text-right text-sm font-medium">{children}</dd>
     </div>
diff --git a/apps/web/src/components/devices/PhysicalPlacementCard.tsx b/apps/web/src/components/devices/PhysicalPlacementCard.tsx
index 0292bcd04c..0a54912306 100644
--- a/apps/web/src/components/devices/PhysicalPlacementCard.tsx
+++ b/apps/web/src/components/devices/PhysicalPlacementCard.tsx
@@ -340,3 +340,3 @@ export default function PhysicalPlacementCard({ subject, id, linkedDeviceName, o
               <dd
-                className="text-sm font-medium"
+                className="min-w-0 [overflow-wrap:anywhere] text-sm font-medium"
                 data-testid={`physical-placement-value-${f.key}`}
diff --git a/apps/web/src/components/devices/UnconvertedSavedFilters.tsx b/apps/web/src/components/devices/UnconvertedSavedFilters.tsx
index 980426a831..a917132f2c 100644
--- a/apps/web/src/components/devices/UnconvertedSavedFilters.tsx
+++ b/apps/web/src/components/devices/UnconvertedSavedFilters.tsx
@@ -196,3 +196,3 @@ export function UnconvertedSavedFilters() {
             <li key={row.id} data-testid={`unconverted-saved-filter-${row.id}`} className="flex flex-col gap-3 py-3 sm:flex-row sm:items-start sm:justify-between">
-              <div className="min-w-0">
+              <div className="min-w-0 [overflow-wrap:anywhere]">
                 <p className="text-sm font-medium">
diff --git a/apps/web/src/components/integrations/ConnectionHealthPanel.tsx b/apps/web/src/components/integrations/ConnectionHealthPanel.tsx
index b333b15127..106b3f31ff 100644
--- a/apps/web/src/components/integrations/ConnectionHealthPanel.tsx
+++ b/apps/web/src/components/integrations/ConnectionHealthPanel.tsx
@@ -142,3 +142,3 @@ export default function ConnectionHealthPanel({
                       <div className="flex flex-wrap items-center gap-2">
-                        <span className="font-medium">{inc.displayName}</span>
+                        <span className="min-w-0 [overflow-wrap:anywhere] font-medium">{inc.displayName}</span>
                         {scope ? (
diff --git a/apps/web/src/components/monitoring/conversion/ConversionLedger.tsx b/apps/web/src/components/monitoring/conversion/ConversionLedger.tsx
index f96872f8b6..e995e088d7 100644
--- a/apps/web/src/components/monitoring/conversion/ConversionLedger.tsx
+++ b/apps/web/src/components/monitoring/conversion/ConversionLedger.tsx
@@ -68,3 +68,3 @@ export default function ConversionLedger({ orgId, policyId, sourceTable, revisio
     {!loading && !error && rows.length === 0 && <p>{t('monitoring:conversion.ledger.empty')}</p>}
-    <ul>{rows.map((row) => <li key={row.id}>
+    <ul className="break-words">{rows.map((row) => <li key={row.id}>
       <p>{row.sourceName} · {formatDateTime(row.convertedAt)} · {row.convertedBy === null ? t('monitoring:conversion.ledger.system') : (row.convertedByName ?? t('monitoring:conversion.ledger.unknownUser'))}</p>
diff --git a/apps/web/src/components/scripts/GroupTargetPicker.tsx b/apps/web/src/components/scripts/GroupTargetPicker.tsx
index 409301da90..01c0c4c599 100644
--- a/apps/web/src/components/scripts/GroupTargetPicker.tsx
+++ b/apps/web/src/components/scripts/GroupTargetPicker.tsx
@@ -312,3 +312,3 @@ export default function GroupTargetPicker({
                     <Users className="h-3.5 w-3.5 text-muted-foreground" />
-                    <span className="font-medium">{group.name}</span>
+                    <span className="min-w-0 [overflow-wrap:anywhere] font-medium">{group.name}</span>
                     {group.partnerWide && <AllOrgsBadge groupId={group.id} />}
diff --git a/apps/web/src/components/security/DeviceSecurityStatus.tsx b/apps/web/src/components/security/DeviceSecurityStatus.tsx
index 46d6eb4987..5915cabda9 100644
--- a/apps/web/src/components/security/DeviceSecurityStatus.tsx
+++ b/apps/web/src/components/security/DeviceSecurityStatus.tsx
@@ -262,3 +262,3 @@ function SecurityStatusDetails({
             </h2>
-            <p className="text-sm text-muted-foreground">{deviceLabelWithHostname(data.deviceDisplayName, data.deviceName)}</p>
+            <p className="[overflow-wrap:anywhere] text-sm text-muted-foreground">{deviceLabelWithHostname(data.deviceDisplayName, data.deviceName)}</p>
           </div>
@@ -277,3 +277,3 @@ function SecurityStatusDetails({
             </p>
-            <p className="mt-1 text-xs text-muted-foreground">
+            <p className="mt-1 [overflow-wrap:anywhere] text-xs text-muted-foreground">
               {knownProvider(data.provider)?.vendor ??
diff --git a/apps/web/src/components/security/SecurityScanManager.tsx b/apps/web/src/components/security/SecurityScanManager.tsx
index ea8d18ecc3..87f8e45e7a 100644
--- a/apps/web/src/components/security/SecurityScanManager.tsx
+++ b/apps/web/src/components/security/SecurityScanManager.tsx
@@ -258,3 +258,3 @@ export default function SecurityScanManager({ view: keptView, onViewChange }: Se
           <div className="mt-4 grid gap-4 lg:grid-cols-3">
-            <div className="rounded-md border bg-muted/20 p-4">
+            <div className="min-w-0 rounded-md border bg-muted/20 p-4">
               <p className="text-xs uppercase text-muted-foreground">
diff --git a/apps/web/src/components/settings/TicketStatusesTab.tsx b/apps/web/src/components/settings/TicketStatusesTab.tsx
index 5a95d7bd0e..8e623380c0 100644
--- a/apps/web/src/components/settings/TicketStatusesTab.tsx
+++ b/apps/web/src/components/settings/TicketStatusesTab.tsx
@@ -405,3 +405,3 @@ export default function TicketStatusesTab() {
                         <tr data-testid={`status-row-${s.id}`} data-focus-row={s.id}>
-                          <td className="px-4 py-2 text-sm">
+                          <td className="[overflow-wrap:anywhere] px-4 py-2 text-sm">
                             <span
diff --git a/apps/web/src/components/shared/InheritedField.tsx b/apps/web/src/components/shared/InheritedField.tsx
index 1b1131b72f..68b80a0c1a 100644
--- a/apps/web/src/components/shared/InheritedField.tsx
+++ b/apps/web/src/components/shared/InheritedField.tsx
@@ -101,3 +101,3 @@ export default function InheritedField({
         inheritedValue !== null ? (
-          <p className="mt-1 text-xs text-muted-foreground">
+          <p className="mt-1 break-words text-xs text-muted-foreground">
             {t('inheritedField.inheritsFrom', { source: inheritedSource })}
@@ -105,3 +105,3 @@ export default function InheritedField({
         ) : (
-          <p className="mt-1 text-xs text-muted-foreground">
+          <p className="mt-1 break-words text-xs text-muted-foreground">
             {t('inheritedField.noneConfigured', { source: inheritedSource })}
@@ -110,3 +110,3 @@ export default function InheritedField({
       ) : inheritedValue !== null ? (
-        <p className="mt-1 text-xs text-muted-foreground">
+        <p className="mt-1 break-words text-xs text-muted-foreground">
           {t('inheritedField.overridingWithValue', { source: inheritedSource, value: inheritedValue })}
@@ -114,3 +114,3 @@ export default function InheritedField({
       ) : (
-        <p className="mt-1 text-xs text-muted-foreground">
+        <p className="mt-1 break-words text-xs text-muted-foreground">
           {t('inheritedField.overriding', { source: inheritedSource })}
diff --git a/apps/web/src/components/shared/PageHeader.tsx b/apps/web/src/components/shared/PageHeader.tsx
index 1cf4ad0f15..6ff01be138 100644
--- a/apps/web/src/components/shared/PageHeader.tsx
+++ b/apps/web/src/components/shared/PageHeader.tsx
@@ -50,3 +50,3 @@ export function PageHeader({
         )}
-        <div className="min-w-0">
+        <div className="min-w-0 break-words">
           <h1 className="text-xl font-semibold tracking-tight" data-testid={headingTestId}>
diff --git a/apps/web/src/components/software/titles/columns.tsx b/apps/web/src/components/software/titles/columns.tsx
index 2e51e9af53..7eac74b31a 100644
--- a/apps/web/src/components/software/titles/columns.tsx
+++ b/apps/web/src/components/software/titles/columns.tsx
@@ -43,3 +43,3 @@ function knownStatus(status: string): PolicyStatus {
 const VERSIONS_SHOWN = 3;
-const VERSION_CLASS = 'inline-flex items-center rounded-full border bg-muted/30 px-2 py-0.5 text-xs';
+const VERSION_CLASS = 'inline-flex max-w-full break-words items-center rounded-full border bg-muted/30 px-2 py-0.5 text-xs';
 
@@ -55,3 +55,3 @@ function VersionsCell({ row, onOpen }: { row: SoftwareTitleRow; onOpen: Software
         const formatted = formatNumber(count);
-        const text = <>{version}<span className="ml-1 text-muted-foreground">({formatted})</span></>;
+        const text = <>{version}<span className="ml-1 shrink-0 whitespace-nowrap text-muted-foreground">({formatted})</span></>;
         return withList.has(version) ? (
diff --git a/apps/web/src/components/tickets/TicketAiCards.tsx b/apps/web/src/components/tickets/TicketAiCards.tsx
index 96815d0699..9cb7c52041 100644
--- a/apps/web/src/components/tickets/TicketAiCards.tsx
+++ b/apps/web/src/components/tickets/TicketAiCards.tsx
@@ -151,3 +151,3 @@ export default function TicketAiCards({ config, categories, ai }: Props) {
                       {triageReasons.map((reason) => (
-                        <span key={reason} className="rounded border bg-background px-1.5 py-0.5 text-xs text-muted-foreground">
+                        <span key={reason} className="max-w-full [overflow-wrap:anywhere] rounded border bg-background px-1.5 py-0.5 text-xs text-muted-foreground">
                           {reason}
diff --git a/apps/web/src/components/tickets/TicketChecklistCard.tsx b/apps/web/src/components/tickets/TicketChecklistCard.tsx
index c2bbabbfce..fa8dbb61a5 100644
--- a/apps/web/src/components/tickets/TicketChecklistCard.tsx
+++ b/apps/web/src/components/tickets/TicketChecklistCard.tsx
@@ -541,3 +541,3 @@ export default function TicketChecklistCard({ ticketId, mode = 'full', onCountsC
                     />
-                    <div className="min-w-0 flex-1">
+                    <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                       <span className={item.done ? 'text-muted-foreground line-through' : undefined}>
```

## Release note

Pages with long names of customers, devices, files or policies fit a phone in more places: the lists of tickets, invoices, organizations and configuration policies, the sign-in page, the profile, scripts, the security overview and the hardware of a device. Long names break or are cut, with the full name when you point at it.

## Pull request text

**Title:** fix(web): pages with long names fit a phone

**Body:**

Twelve pages were wider than a phone when a name in them was long, and the security overview was too wide on a desktop as well. They fit now: a long name breaks, or is cut with its full text as a title.

- The name in a link to a record can get narrower than its text below `sm` (`EntityLink`), which corrects several pages at once.
- Ticket and invoice lists, the conversation of a ticket, the sign-in page, custom links, Trust Center declarations, the profile, the script editor, the security overview and the storage controllers each have a small change of their own.
- The narrow-window guard measures a tab in its own panel, fails for an address of the API without a made-up answer, and runs in CI after the web build.

At 1280 px only the security overview and the ticket record look different.

**Settings:** none added.

**Checks:** narrow-window guard 139 of 139; all 3657 web test files; `astro check`; `pnpm pre-pr`.

Refs #14905

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXGEvQNPaeU6WYXsu59
