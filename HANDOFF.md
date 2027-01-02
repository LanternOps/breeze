# Reads know the organization at once

Branch `fix/reads-know-the-organization-at-once`, from `origin/fix/shared-parts-joined-60`. No pull request was opened.

| Point | Result |
|---|---|
| 1. The organization on the first render | **Fixed now**, in all eight files, with `hooks/useReadOrgId.ts`. `UnassignedDevicesPage.tsx` had another cause (see Deviations). `/` comes to 31 requests, not 29: the rest is in `DashboardPage.tsx`, lines below. |
| 2. The security overview counts three times | **Fixed now**: two requests, a failed card says so alone and has Retry. |
| 3. Privileged access reads the overview for somebody who opens the requests | **Fixed now**. |
| 4. The backup page waits for the usage of 14 days | **Fixed now**, with one rest: the chart's place says "No provider timeline available yet." while it is read. The word "Loading..." needs `BackupOverviewContent.tsx`, lines below. |

## Requests for each page

Built application, made-up answers, before → after.

| Page | One organization | All organizations |
|---|---|---|
| `/` | 36 → 31 | 28 → 28 |
| `/alerts/monitors` | 33 → 30 | 27 → 27 |
| `/alerts/delivery` | 29 → 26 | 20 → 20 |
| `/security` | 31 → 24 (counts 6 → 2) | 24 → 23 (counts 3 → 2) |
| `/billing/invoices` | 26 → 25 | the same |
| `/billing/quotes` | 25 → 24 | the same |
| `/contracts` | 26 → 25 | the same |
| `/patches#compliance` | 29 → 28 | 26 → 26 |
| `/devices/unassigned`, German | 23 → 22 | 21 → 20 |
| `/pam` | 38 → 29 | 36 → 27 |
| `/pam#requests` | 30 → 21 | 28 → 19 |
| `/backup` | 23 → 23, now side by side | 19 → 19 |

One page moves by one from run to run with the poll of the notifications. No page threw an error.

## How it was checked that no old answer stays

1. **Organization.** `useReadOrgId.test.tsx` has the server draw each page, then opens it with the real store. It counts the reads for one organization, for all, after each later choice, and when the stored organization is gone: each time every read goes out again, and none names the old one. This covers the dashboard part, monitors, delivery, security with its counts, billing totals and patch compliance. Late answers of an earlier organization are dropped by the code as before (`useDashboardQuery.test.tsx`). The unassigned devices still read again when the partner changes and on Retry (`UnassignedDevicesPage.list.test.tsx`).
2. **Counts.** Refresh asks both requests again; a change of the organization too; Retry asks only for the request that failed. A refresh that fails keeps the numbers and says that they are older.
3. **Privileged access.** The overview is read once when it is opened, and again each time it is opened again.
4. **Backup.** "Try again" reads both again. A usage answer that arrives after a newer load was started is dropped; a failed usage read stays said until the next answer.

## Deviations

- **The unassigned devices** read twice for another reason: the read depended on the translation function, which changes when the saved language arrives. It no longer depends on it, and the message of a failure now follows the language. The new hook is not used there.
- **The security overview asks 12 counts for 11 numbers**, in two requests (7 and 5). Encryption asks "not reported" itself, so that its card stands by one answer. Antivirus and firewall share a request, so they now fail and come back together.
- **Retry on a card of the security overview is new**, also for a first read that failed. A refusal has none.
- **The hook accepts a stand-in store without `getState`.** At least 16 test files of the alert list, which are not mine, have one.
- **Stand-in stores corrected:** the six `DeliveryPage*.test.tsx`, not only the permissions one, `MonitorsListPage.test.tsx` and `unknownProtectionState.test.tsx`.
- **Six commits, not four:** one for each point, one for what the review found, one for the stand-in stores.
- This handoff branch has an earlier commit with the working state; it was not force-pushed.

## Checks

| Check | Result |
|---|---|
| Web tests: every folder that was changed and every test that reads the source from disk | 1,427 of 3,812 test files ran. All passed: 25,856 tests, 1 skipped, 1 todo |
| `npx astro check` | 7,343 files, 0 errors, 0 warnings |
| `pnpm pre-pr` | 81 of 82 passed. `golangci-lint` failed because the machine had no `pcap.h`; with the header installed it was run alone: 0 issues. No Go file is changed |
| Build for production, and requests counted in it | done on the last state |
| API, contract and integration tests | not run: no route and no service is changed |
| `e2e-tests/narrow-windows` itself | **not run**: its packages are not installed here. Its made-up answers were used for the counts |
| Somebody looking at the pages | **not done**, see the list below |

One reviewer read the finished difference. It had six findings: four fixed, one is in the lines for others, one is the private note.

## Seen red

- Point 1: with the store asked as before, 10 of 22 tests failed: 2 reads instead of 1, 6 rails instead of 3. Later, with only the encryption counts put back, 2 of 25 failed: 3 requests instead of 2.
- Unassigned devices: read twice after the German words arrived.
- Point 2: 4 failed: 3 requests instead of 2, and no Retry.
- Point 3: nine requests of the overview at `#requests`, and no loading state in the page from the server.
- Point 4: 5 failed: the usage was not asked for beside the overview. Later, with the message cleared early again, the test for it failed.

## To look at in a browser

1. `/security`, one organization with devices: three cards with numbers; the network list shows two `POST /devices/query/counts`.
2. `/security`, with the second of these requests blocked: only its cards say that the data is missing. Press Retry with the keyboard: the focus stays in the card. A screen reader says the name of the card with the failure.
3. `/pam#requests`, a person who may see requests: the requests open with no flash of the overview. Also at the width of a phone.
4. `/pam`: a short grey list, then the overview. Nothing jumps.
5. `/backup`, an organization with backups, usage answer slowed to five seconds: the overview is there at once, the chart comes later.
6. `/backup`, an organization with no backup yet: "Usage history will appear after the first few backup runs." comes only after the answer.
7. `/`, `/alerts/monitors`, `/alerts/delivery`, two organizations: reload with one chosen, change to the other, then to all. The content follows each time.
8. `/devices/unassigned`, a person whose language is German, with the list request blocked: the failure is said in German.

## Decisions for the owner

1. **Take the lines for `DashboardPage.tsx`?** Recommendation: yes. They save another `POST /devices/query` at each opening of `/`.
2. **Take the lines for `BackupOverviewContent.tsx`?** Recommendation: yes. "Loading..." is truer than the sentence that stands there until then.
3. **Keep the hook's tolerance for stand-in stores?** Recommendation: yes for now, and drop it when the stand-ins of the alert list have a `getState`.

## Private

- `apps/web/src/components/backup/BackupDashboard.tsx`: one private note for the orchestrator

## Lines for files of others

**`apps/web/src/components/dashboard/DashboardPage.tsx`.** The body of the offline query is still made from the store. Tried here and taken back: 31 files, 444 tests of the dashboard passed.

```diff
diff --git a/apps/web/src/components/dashboard/DashboardPage.tsx b/apps/web/src/components/dashboard/DashboardPage.tsx
index b6473b7fe6..0418038d9b 100644
--- a/apps/web/src/components/dashboard/DashboardPage.tsx
+++ b/apps/web/src/components/dashboard/DashboardPage.tsx
@@ -13,6 +13,7 @@ import { useTranslation } from 'react-i18next';
 // would otherwise render raw keys (and mismatch the SSR markup).
 import '../../lib/i18n';
 import { useDashboardQuery, type DashboardQueryState } from '../../hooks/useDashboardQuery';
+import { useReadOrgId } from '../../hooks/useReadOrgId';
 import { useNavViewer } from '../../lib/navVisibility';
 import { isNavGateVisible, navItemHref } from '../../lib/navGates';
 import { isNavEntryVisible } from '../../lib/paletteIndex';
@@ -167,6 +168,7 @@ export default function DashboardPage() {
   const { t } = useTranslation('common');
   const { user } = useAuthStore();
   const currentOrgId = useOrgStore((s) => s.currentOrgId);
+  const readOrgId = useReadOrgId();
   const [greeting, setGreeting] = useState(t('dashboard.greeting.welcome'));
   const [tick, setTick] = useState(0);
   const [updatedText, setUpdatedText] = useState('');
@@ -207,7 +209,7 @@ export default function DashboardPage() {
       { enabled: rights.enabled('alerts') },
     ),
   );
-  const offlineBody = useMemo(() => JSON.stringify(offlineDevicesQuery(currentOrgId)), [currentOrgId]);
+  const offlineBody = useMemo(() => JSON.stringify(offlineDevicesQuery(readOrgId)), [readOrgId]);
   const offline = useDashboardQuery<OfflineDevice[]>(
     '/devices/query',
     tick,
```

**`apps/web/src/components/backup/BackupOverviewContent.tsx`**, with the two files of mine that go with it. No new words. Tried here and taken back: 11 files, 275 tests passed.

```diff
diff --git a/apps/web/src/components/backup/BackupDashboard.test.tsx b/apps/web/src/components/backup/BackupDashboard.test.tsx
index 4026334b16..557605d5af 100644
--- a/apps/web/src/components/backup/BackupDashboard.test.tsx
+++ b/apps/web/src/components/backup/BackupDashboard.test.tsx
@@ -122,7 +122,7 @@ describe('BackupDashboard usage history chart', () => {
       expect(screen.getByText('edge-01')).toBeInTheDocument();
       // Nothing is known of the usage yet, so the page does not say that there is none.
       expect(screen.queryByText(WILL_APPEAR)).toBeNull();
-      expect(screen.getByText('No provider timeline available yet.')).toBeInTheDocument();
+      expect(screen.getByText('Loading...')).toBeInTheDocument();
       await usage().answer(makeJsonResponse(DAYS));
       expect(chart()).toBeInTheDocument();
       expect(waiting).toHaveLength(2);
diff --git a/apps/web/src/components/backup/BackupDashboard.tsx b/apps/web/src/components/backup/BackupDashboard.tsx
index 2c95e996ad..0a382bcde6 100644
--- a/apps/web/src/components/backup/BackupDashboard.tsx
+++ b/apps/web/src/components/backup/BackupDashboard.tsx
@@ -158,8 +158,6 @@ async function readUsageHistory(): Promise<UsageHistoryPoint[] | null> {
     return null;
   }
 }
-/** A day without a provider: the chart says that there is no timeline yet, not that nothing was ever backed up. */
-const USAGE_NOT_READ: UsageHistoryPoint[] = [{ timestamp: '', totalBytes: 0, providers: [] }];
 
 function BackupDashboardInner() {
   const { t } = useTranslation('backup');
@@ -513,7 +511,8 @@ function BackupDashboardInner() {
           recentJobs={recentJobs}
           overdueDevices={overdueDevices}
           storageProviders={storageProviders}
-          usageHistory={usageKnown ? usageHistory : USAGE_NOT_READ}
+          usageHistory={usageHistory}
+          usageKnown={usageKnown}
           usageHistoryError={usageHistoryError}
           attentionItems={attentionItems}
           overdueUnknown={overdueUnknown}
diff --git a/apps/web/src/components/backup/BackupOverviewContent.tsx b/apps/web/src/components/backup/BackupOverviewContent.tsx
index 1c9f6830ba..6a0a183a82 100644
--- a/apps/web/src/components/backup/BackupOverviewContent.tsx
+++ b/apps/web/src/components/backup/BackupOverviewContent.tsx
@@ -179,6 +179,8 @@ export type BackupOverviewContentProps = {
   storageProviders: StorageProvider[];
   usageHistory: UsageHistoryPoint[];
   usageHistoryError?: string;
+  /** False until the usage was read: an empty history then says nothing. */
+  usageKnown: boolean;
   attentionItems: AttentionItem[];
   /** The list could not be worked out, so an empty one says nothing. */
   overdueUnknown: boolean;
@@ -234,7 +236,7 @@ export default function BackupOverviewContent(props: BackupOverviewContentProps)
   const { t } = useTranslation('backup');
   const {
     stats, recentJobs, overdueDevices, storageProviders, usageHistory,
-    usageHistoryError, attentionItems, overdueUnknown, attentionUnknown, nothingBackedUp, showAllJobs, setShowAllJobs, onJobsFirstRead, error,
+    usageHistoryError, usageKnown, attentionItems, overdueUnknown, attentionUnknown, nothingBackedUp, showAllJobs, setShowAllJobs, onJobsFirstRead, error,
     runAllResult, runAllLoading, runAllPreview, overdueRun,
     handleRunAllClick, handleRunAllConfirm, handleRunAllCancel,
     resolveChangeType, resolveStatIcon, resolveJobStatus, resolveProviderPercent,
@@ -522,6 +524,10 @@ export default function BackupOverviewContent(props: BackupOverviewContentProps)
               <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive-ink">
                 {usageHistoryError}
               </div>
+            ) : !usageKnown ? (
+              <div role="status" data-state-loading="" className="rounded-md border border-dashed p-3 text-xs text-muted-foreground">
+                {t('backupDashboard.loading')}
+              </div>
             ) : usageHistory.length === 0 ? (
               <div className="rounded-md border border-dashed p-3 text-xs text-muted-foreground">
                 {t('backupOverviewContent.usageHistoryWillAppearAfterTheFirstFew')} </div>
```

**`apps/web/src/components/pam/PamRequestsTab.tsx`.** At `#requests&status=denied` it reads `pending` first and `denied` after it: its filter starts from a default before the address is read. No lines, only the place.

**Seen, no part of this brief:** `/orgs/partners/me` is read three times on each page, the effective settings of an organization twice, `/orgs/sites` twice on `/alerts/delivery`.

**Documentation:** nothing to change.

## Release note

Pages open with fewer requests when one organization is chosen: the dashboard, monitors, alert delivery, security, billing lists, patch compliance and privileged access. The backup overview no longer waits for its usage chart. On the security overview, a card whose numbers could not be read says so by itself and has a Retry.

## Pull request text

**fix(web): reads know the organization at once**

Pages read twice when one organization was chosen: the store gives none on the first render after loading, and the stored one right after. Some pages also asked for more than they showed, or waited for a part that could come later.

- **Organization:** `useReadOrgId` gives the stored organization on the first render, for reads only. The dashboard, monitors, alert delivery, the security overview, the billing totals and patch compliance use it. `/` goes from 36 to 31 requests.
- **Unassigned devices:** the list is read once also when the saved language arrives after the page.
- **Security overview:** the device counts need two requests, not three (six with one organization). A card whose counts failed says so alone, and Retry asks again for it.
- **Privileged access:** no tab is mounted before the address was read. `/pam#requests` goes from 30 to 21 requests.
- **Backup:** the overview and the usage of 14 days are read side by side, and the overview is shown as soon as it is there.

Tests count the requests: for one organization, for all, after a change, and when the stored organization is gone.

Checked: 1,427 web test files, `astro check`, `pnpm pre-pr`, and the requests of each page in the built application. Nobody has looked at the pages in a browser yet.

Refs #14905
