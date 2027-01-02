# Handoff: the record of a device and the lists read what they show

Branch: `fix/device-record-reads-what-it-shows`, from `origin/fix/shared-parts-joined-60` (`498b778c33`). No pull request was opened.

| Point | State | Short |
|---|---|---|
| 1 Overview's reads on every tab | **fixed now** | Still stood. The overview is mounted only once the address was read, so none of its reads goes out for another tab. |
| 2 `tab-counts` two to three times | **fixed now** | Still stood. The record reads it once and hands the number to the activity feed. |
| 3 ML flags two to four times | **fixed now** | Still stood. A read under way is shared. Two stay two on the performance tab, see "Deviations". |
| 4 Network isolation in a hidden window | **fixed now** | Still stood. |
| 5 Lists for the filter menu | **left** | Still stands. No file named for this point has to change: both hooks can already be switched off, and the places that must switch them are all files of others. `/alerts`: lines written and tested below. `/devices`: much larger than it reads, see "Deviations". |
| 6 Agent versions in the partner settings | **fixed now** | Still stood. |
| 7 Billing tab reads all organizations | **fixed now in the four lists; needs the host's lines** | Still stood. The lists take `lockedOrgName`. Until the record passes it (lines below), the billing tab asks as often as before. |

One commit for each point, and two after the review: one for what it found in point 6, one test for point 2.

## Requests counted in the built application

Chromium against the built application with stubbed answers, one load of each address. "With the lines" is the branch with the lines for points 5 and 7 below.

| Address | What | Before | Branch | With the lines |
|---|---|---|---|---|
| `/devices/:id#hardware` | all requests | 46 | 36 | 36 |
| | tab-counts / ML flags | 3 / 2 | 1 / 1 | 1 / 1 |
| `/devices/:id#software` | all requests | 48 | 37 | 37 |
| `/devices/:id#performance` | all requests | 49 | 38 | 38 |
| | tab-counts / ML flags | 3 / 4 | 1 / 2 | 1 / 2 |
| `/devices/:id#overview` | all requests | 45 | 44 | 43 |
| | tab-counts / ML flags | 2 / 2 | 1 / 1 | 1 / 1 |
| `/settings/partner` | agent versions | 1 | 0 | 0 |
| `/settings/partner#defaults` | agent versions | 1 | 1 | 1 |
| `/organizations/:id#billing` | all organizations (one of them is the shell's) | 5 | 5 | 1 |
| `/alerts` | custom fields / device options / ML flags | 1 / 1 / 2 | 1 / 1 / 1 | 0 / 0 / 1 |
| `/devices` | custom fields | 1 | 1 | 1 |

The totals move by one or two from run to run, because the shell sometimes asks for the session or the organization's settings once more; the numbers of the single requests did not move. That network isolation is not asked for in a hidden window is counted in a test only.

## Deviations

1. **Point 3, performance tab: two reads stay.** The second part arrives after the first answer is there. The brief shares a read *under way*; keeping the answer longer would let an old one stay after a change in the settings.
2. **Point 5, `/alerts`: the device list is not only for the menu.** It also tells the page whether there are devices at all: the empty list says so, and device fields and Groups go when there are none (an existing test holds this). So it cannot wait for the menu. The lines below ask for it only when no alert shown has a device, or a chip names one.
3. **Point 5, `/devices`: left, larger than it reads.** One answer serves the filter bar *and* the columns (`devices/list/DeviceListView.tsx` ~750). Holding back the bar's part alone saves no request. The columns part needs the shared list to say which saved columns it does not know yet: `useListPreferences` keeps a saved `custom.*` column hidden until its definition arrives, so a list that reads nothing before the menu opens would silently lose the column and a sort on it. It also needs a signal from the column menu, and the export reads the same columns. That is a change in `shared/list/ObjectList.tsx`, `ColumnChooser.tsx`, `useListPreferences.ts`, `DeviceListView.tsx`, `DeviceFilterToolbar.tsx` and `customFilterFieldsSync.ts`, and it touches every list.
4. **Point 2: the count is still read at each change of the tab**, as today. This is what keeps the number right for an action on a tab that does not report itself.
5. **Point 1: an address that names a tab the page cannot know yet** (a tab of an extension, or one whose permission is not read yet) shows the overview for a moment, as today, and then the overview's reads do go out. Holding the page back would take away something a person sees.
6. **Point 2, collapsed activity bar:** events and number no longer come in one answer. On a device with open alerts and no recent action it can show "0" for the moment until the counts are there. Found by the reviewer as cosmetic; a third state "not known yet" would be needed. If the counts cannot be read, it shows 0, as today.
7. **Point 3, a change made in the settings elsewhere:** a part that mounts while a read from before that change is still under way takes its answer. This is limited to the time of one request; the record of the ML settings does not use this hook.

## That no old answer stays

| Point | After an action | After a change of organization or device | After "Retry" |
|---|---|---|---|
| 1 | The overview is mounted anew each time it is opened and reads again, as today (test: shown later, asks for all of it) | Another device reads again (effects by `device.id`, unchanged) | Retries of the overview's cards are untouched |
| 2 | Test: an action on Alerts asks again and the tab shows the new number; a change of tab asks again | Test: the numbers of the device before are gone when those of the next cannot be read | Test: "Retry" of the activity asks again and shows the new number |
| 3 | The read shared is only one under way; the next mount asks again (test) | Shared by organization only; flags of the former one are forgotten until the new answer is there (test) | `reload` never joins an older read (test) |
| 4 | The release and apply actions ask again as today; an older answer is dropped (test) | Unchanged | On coming back it asks at once (test) |
| 6 | Saving reads the page's settings as today | Test: another partner asks again, also when Defaults is opened only later, also when the address names no tab | Test: "Retry" after a failed load asks for them |
| 7 | The lists' own rows are read again as today; only the name comes from the record | The name is a property: it changes with the record. Without it the list reads as before (tests) | The lists' "Retry" is untouched |

## Checks

| Check | Result |
|---|---|
| Web tests of every changed folder (`components/devices`, `hooks`, `components/settings`, `components/contracts`, `components/billing`, `components/agreements`, and `components/organizations/record`), and every web test that reads source from disk (248) | 1,314 of 1,314 files passed (of 3,813 in `apps/web`); 23,972 tests passed, 1 skipped, 1 todo |
| The files touched after the review, with the partner settings around them | 42 of 42 files, 598 tests passed |
| `npx astro check` in `apps/web` | 0 errors, 0 warnings (7,343 files) |
| `pnpm pre-pr` | 81 of 82 checks passed. The one that failed, `golangci-lint`, lacked a system header (`pcap.h`) on this machine; with the header installed the same command, run alone, gave 0 issues |
| API, contract and integration tests | none run: no API file, route or service changed |
| Counts in the built application | 10 addresses, before and after (table above). The counting script is not committed |

No text was added, so no language file changed. No migration.

The wide run began before the two small changes from the review; those files were run again afterwards (second row).

## Seen red

| Point | Without the change |
|---|---|
| 1 | another tab: the five to six reads of the overview went out, none expected |
| 2 | 2 and 3 questions for the numbers in place of 1, and 3 in place of 2 after a change of tab |
| 3 | 3 requests in place of 1 |
| 4 | 10 requests in place of 2 over two hidden minutes |
| 5 (lines below) | 1 in place of 0 for the custom fields, 1 in place of 0 for the device options |
| 6 | 1 in place of 0 on another tab, 2 in place of 1; from the review: the saved pin read "unregistered", and the next partner's versions were missing |
| 7 | 1 in place of 0 requests for all organizations, in each of the four lists; the lines below: the name did not reach the lists |

The test "an action on Alerts asks again" holds what was there already; it was added because the reviewer found it missing, and was not seen red.

## Review

One subagent read the finished difference, one round. Four findings, none severe: the saved pin shown as unregistered until the answer, and an address without a tab (both **fixed**, point 6); the overview's reads for a tab not known yet, and the "0" of the collapsed bar (both **recorded**, deviations 5 and 6).

## To look at in a browser

1. A device with open alerts and some events. Open `/devices/<id>#hardware` with the network panel open: one `tab-counts`, one `ml-feature-flags`, none of `events`, `metrics`, `ai-activity`, `reliability`, `sessions/active`. Then open Overview: they go out, and the page looks as before.
2. The same device, Alerts tab: acknowledge or resolve one alert. The number on the tab goes down without a reload. Back on Overview the activity names the same number.
3. A Windows device whose network isolation can be used, and a person who may run it: switch to another browser tab for a minute. No `network-isolation` request goes out; on coming back one goes out at once. Repeat with an isolation released by someone else meanwhile: the state is right on coming back.
4. A partner with a pinned agent version that is still registered: open `/settings/partner`, then Defaults. The pin never reads "(unregistered)", and the other versions appear.
5. A device with no events and one open alert, on a slow connection: the collapsed activity bar may show "0" for a moment before it shows 1 (deviation 6).
6. Once the lines for point 7 are in: an organization with a contract, an invoice, a quote and a signed agreement. Billing tab: each row names the organization as before, "New" in each list has it chosen, and one request at most goes to `/orgs/organizations`.
7. Once the lines for point 5 are in: a partner with a custom field on devices, `/alerts`: "Add filter" shows the custom field a moment after it opens; an address with a filter on that field names it at once; at phone width the same from the Filters drawer. Then an organization with no device at all: the empty list still says so.

## Decisions for the owner

1. **Who applies the lines for point 7?** Recommendation: the owner of `organizations/record/**`, in the same release. Without them the point saves nothing.
2. **Take the lines for point 5 on `/alerts`?** Recommendation: yes. They save two requests on each load with device alerts; the price is that custom fields appear in the menu a moment after it opens the first time.
3. **Custom fields on `/devices`?** Recommendation: leave it. It is one small request, and the way to save it goes through the shared list and the saved columns (deviation 3). If it is wanted, as a piece of work of its own.

## Lines for files of others

Both were applied to this branch in a working copy, tested, counted in the built application (table above) and taken out again. Each applies with `git apply` from the root of the repository. Tests with them: alerts and point 5, 19 of 19 files (319 tests); `organizations/record` passed in the run before it (53 files, 4 of them failed on point 5's first version, none on point 7); `shared/filter` the same. `tsc` without an error.

### Point 7: `organizations/record/OrgBillingTab.tsx`, `OrganizationRecordPage.tsx` and the test

```diff
diff --git a/apps/web/src/components/organizations/record/OrgBillingTab.test.tsx b/apps/web/src/components/organizations/record/OrgBillingTab.test.tsx
index 405943899f..71fc9cb22c 100644
--- a/apps/web/src/components/organizations/record/OrgBillingTab.test.tsx
+++ b/apps/web/src/components/organizations/record/OrgBillingTab.test.tsx
@@ -11,23 +11,23 @@ import type { QuotesPageProps } from '../../billing/quotes/QuotesPage';
 // OrgBillingTab itself is responsible for: mounting all three, locked to the
 // record's org, gated on each one's own read grant.
 vi.mock('../../contracts/ContractsList', () => ({
-  default: ({ lockedOrgId }: { lockedOrgId?: string }) => (
-    <div data-testid="stub-contracts-list">contracts:{lockedOrgId}</div>
+  default: ({ lockedOrgId, lockedOrgName }: { lockedOrgId?: string; lockedOrgName?: string }) => (
+    <div data-testid="stub-contracts-list" data-name={lockedOrgName}>contracts:{lockedOrgId}</div>
   ),
 }));
 vi.mock('../../billing/InvoicesPage', () => ({
-  default: ({ lockedOrgId }: InvoicesPageProps) => (
-    <div data-testid="stub-invoices-page">invoices:{lockedOrgId}</div>
+  default: ({ lockedOrgId, lockedOrgName }: InvoicesPageProps) => (
+    <div data-testid="stub-invoices-page" data-name={lockedOrgName}>invoices:{lockedOrgId}</div>
   ),
 }));
 vi.mock('../../billing/quotes/QuotesPage', () => ({
-  default: ({ lockedOrgId }: QuotesPageProps) => (
-    <div data-testid="stub-quotes-page">quotes:{lockedOrgId}</div>
+  default: ({ lockedOrgId, lockedOrgName }: QuotesPageProps) => (
+    <div data-testid="stub-quotes-page" data-name={lockedOrgName}>quotes:{lockedOrgId}</div>
   ),
 }));
 vi.mock('../../agreements/SignedAgreementsPage', () => ({
-  default: ({ lockedOrgId, defaultUnlinkedOnly }: { lockedOrgId?: string; defaultUnlinkedOnly?: boolean }) => (
-    <div data-testid="stub-signed-agreements">agreements:{lockedOrgId}:{String(defaultUnlinkedOnly)}</div>
+  default: ({ lockedOrgId, lockedOrgName, defaultUnlinkedOnly }: { lockedOrgId?: string; lockedOrgName?: string; defaultUnlinkedOnly?: boolean }) => (
+    <div data-testid="stub-signed-agreements" data-name={lockedOrgName}>agreements:{lockedOrgId}:{String(defaultUnlinkedOnly)}</div>
   ),
 }));
 
@@ -58,6 +58,14 @@ describe('OrgBillingTab', () => {
     expect(screen.getByTestId('stub-signed-agreements')).toHaveTextContent(`agreements:${ORG_ID}:undefined`);
   });
 
+  it('gives every list the name of the organization, so that none reads them all', () => {
+    grantedPermissions.current = [{ resource: '*', action: '*' }];
+    render(<OrgBillingTab orgId={ORG_ID} orgName="Acme" />);
+    for (const id of ['stub-contracts-list', 'stub-invoices-page', 'stub-quotes-page', 'stub-signed-agreements']) {
+      expect(screen.getByTestId(id)).toHaveAttribute('data-name', 'Acme');
+    }
+  });
+
   it('renders Contracts first, then Invoices, then Quotes, then Agreements', () => {
     grantedPermissions.current = [{ resource: '*', action: '*' }];
     render(<OrgBillingTab orgId={ORG_ID} />);
diff --git a/apps/web/src/components/organizations/record/OrgBillingTab.tsx b/apps/web/src/components/organizations/record/OrgBillingTab.tsx
index d30beb05bf..80285a3ebc 100644
--- a/apps/web/src/components/organizations/record/OrgBillingTab.tsx
+++ b/apps/web/src/components/organizations/record/OrgBillingTab.tsx
@@ -10,6 +10,8 @@ import { ORG_RECORD_TABS } from './orgRecordTabs';
 
 export interface OrgBillingTabProps {
   orgId: string;
+  /** The record's own name for it, so that no list reads every organization for one name. */
+  orgName?: string;
 }
 
 /** In the order they are drawn. Each name is also the hash prefix of its list. */
@@ -48,7 +50,7 @@ const NONE: readonly Section[] = [];
  * embedded pages' own gating. Checking `can(...)` here before mounting a
  * section avoids ever rendering that combination.
  */
-export default function OrgBillingTab({ orgId }: OrgBillingTabProps) {
+export default function OrgBillingTab({ orgId, orgName }: OrgBillingTabProps) {
   const { t } = useTranslation('organizations');
   const { can } = usePermissions();
 
@@ -71,7 +73,7 @@ export default function OrgBillingTab({ orgId }: OrgBillingTabProps) {
             {t('orgRecord.billing.sections.contracts')}
           </summary>
           <div className="border-t px-4 py-4">
-            <ContractsList lockedOrgId={orgId} />
+            <ContractsList lockedOrgId={orgId} lockedOrgName={orgName} />
           </div>
         </details>
       )}
@@ -81,7 +83,7 @@ export default function OrgBillingTab({ orgId }: OrgBillingTabProps) {
             {t('orgRecord.billing.sections.invoices')}
           </summary>
           <div className="border-t px-4 py-4">
-            <InvoicesPage lockedOrgId={orgId} />
+            <InvoicesPage lockedOrgId={orgId} lockedOrgName={orgName} />
           </div>
         </details>
       )}
@@ -91,7 +93,7 @@ export default function OrgBillingTab({ orgId }: OrgBillingTabProps) {
             {t('orgRecord.billing.sections.quotes')}
           </summary>
           <div className="border-t px-4 py-4">
-            <QuotesPage lockedOrgId={orgId} />
+            <QuotesPage lockedOrgId={orgId} lockedOrgName={orgName} />
           </div>
         </details>
       )}
@@ -105,7 +107,7 @@ export default function OrgBillingTab({ orgId }: OrgBillingTabProps) {
                 "Unlinked only" chip is a triage tool for the standalone page
                 (spec §6 + W03 scope decision 2); on a customer record the
                 question is "what has this customer agreed to". */}
-            <SignedAgreementsPage lockedOrgId={orgId} />
+            <SignedAgreementsPage lockedOrgId={orgId} lockedOrgName={orgName} />
           </div>
         </details>
       )}
diff --git a/apps/web/src/components/organizations/record/OrganizationRecordPage.tsx b/apps/web/src/components/organizations/record/OrganizationRecordPage.tsx
index 4b1cf46c7d..1708c414f6 100644
--- a/apps/web/src/components/organizations/record/OrganizationRecordPage.tsx
+++ b/apps/web/src/components/organizations/record/OrganizationRecordPage.tsx
@@ -349,7 +349,7 @@ function OrganizationRecord({ orgId, scope }: { orgId: string; scope: 'system' |
       case 'tickets':
         return <OrgTicketsTab orgId={orgId} orgFetch={orgFetch} mode={mode} />;
       case 'billing':
-        return <OrgBillingTab orgId={orgId} />;
+        return <OrgBillingTab orgId={orgId} orgName={orgName} />;
       case 'service':
         return <OrgServiceTab orgId={orgId} orgFetch={orgFetch} />;
       case 'documents':
```

### Point 5, `/alerts`: `shared/filter/{types.ts,AddFilter.tsx,FilterBar.tsx}`, `alerts/{AlertFilterBar,AlertsPage}.tsx`, `alerts/alertFilterQuery.ts` and tests

One existing test waits for the custom fields' request as a sign that the page is settled; it now waits for the page itself.

```diff
diff --git a/apps/web/src/components/alerts/AlertFilterBar.reads.test.tsx b/apps/web/src/components/alerts/AlertFilterBar.reads.test.tsx
new file mode 100644
index 0000000000..242577046e
--- /dev/null
+++ b/apps/web/src/components/alerts/AlertFilterBar.reads.test.tsx
@@ -0,0 +1,67 @@
+// The custom fields name what the filter can take: read when a menu lists them or a chip shows one.
+import '@/lib/i18n';
+import { act, fireEvent, render, screen } from '@testing-library/react';
+import { beforeEach, expect, it, vi } from 'vitest';
+import type { FilterCondition } from '@breeze/shared';
+import { AlertFilterBar } from './AlertFilterBar';
+import { supportsAnyFilter } from '../shared/filter/types';
+import { fetchWithAuth, useAuthStore } from '../../stores/auth';
+import { useCustomFieldDefinitionsStore } from '../../stores/customFieldDefinitions';
+
+vi.mock('../../stores/auth', async (importOriginal) => ({
+  ...(await importOriginal<typeof import('../../stores/auth')>()),
+  fetchWithAuth: vi.fn(),
+}));
+const fetchMock = vi.mocked(fetchWithAuth);
+const reads = () => fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/custom-fields')).length;
+
+async function mount(conditions: FilterCondition[] = []) {
+  render(
+    <AlertFilterBar
+      state={{ filter: conditions.length ? { operator: 'AND', conditions } : null, search: '', unreadable: false, setFilter: vi.fn(), setSearch: vi.fn(), clearFilters: vi.fn() }}
+      supports={supportsAnyFilter}
+      canReadDevices
+      offersDevices
+      rowsCurrent
+      devices={[]}
+    />,
+  );
+  await act(async () => {});
+}
+
+beforeEach(() => {
+  vi.clearAllMocks();
+  useAuthStore.setState({ user: { permissions: [{ resource: '*', action: '*' }] } as never });
+  useCustomFieldDefinitionsStore.setState({ definitions: [], status: 'idle' });
+  fetchMock.mockImplementation(async (url) => ({
+    ok: true,
+    status: 200,
+    json: async () => (String(url).startsWith('/custom-fields')
+      ? { data: [{ id: 'cf-1', orgId: null, partnerId: 'p1', name: 'Rack number', fieldKey: 'rack_no', type: 'text', options: null, required: false, defaultValue: null, deviceTypes: null }], total: 1 }
+      : { data: [] }),
+  }) as unknown as Response);
+});
+
+it('reads no custom field until a menu opens, then once, and lists it', async () => {
+  await mount();
+  expect(reads()).toBe(0);
+  fireEvent.click(screen.getByTestId('alert-filter-add'));
+  expect(await screen.findByTestId('alert-filter-field-device.custom.rack_no')).toBeInTheDocument();
+  fireEvent.click(screen.getByTestId('alert-filter-add'));
+  fireEvent.click(screen.getByTestId('alert-filter-add'));
+  await act(async () => {});
+  expect(reads()).toBe(1);
+});
+
+it('reads them when Advanced opens', async () => {
+  await mount();
+  fireEvent.click(screen.getByTestId('alert-filter-advanced'));
+  await act(async () => {});
+  expect(reads()).toBe(1);
+});
+
+it('reads them at once for a filter that names one', async () => {
+  await mount([{ field: 'device.custom.rack_no', operator: 'contains', value: '12' }]);
+  expect(reads()).toBe(1);
+  expect(screen.getByTestId('alert-filter-chip-device.custom.rack_no')).toHaveTextContent('Rack number');
+});
diff --git a/apps/web/src/components/alerts/AlertFilterBar.test.tsx b/apps/web/src/components/alerts/AlertFilterBar.test.tsx
index ce68abd73f..d30faa213f 100644
--- a/apps/web/src/components/alerts/AlertFilterBar.test.tsx
+++ b/apps/web/src/components/alerts/AlertFilterBar.test.tsx
@@ -1,6 +1,6 @@
 // What the Alerts page brings to the shared filter bar (#14888): its editors and the device fields.
 import '@/lib/i18n';
-import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
+import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
 import { beforeEach, describe, expect, it, vi } from 'vitest';
 import type { DeviceOption, FilterCondition, FilterConditionGroup } from '@breeze/shared';
 import { useTranslation } from 'react-i18next';
@@ -79,7 +79,7 @@ describe('AlertFilterBar', () => {
     render(<Host conditions={[condition]} />);
     fireEvent.click(screen.getByTestId(`alert-filter-chip-${condition.field}`));
     expect(await screen.findByRole('dialog')).toBeInTheDocument();
-    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u).startsWith('/custom-fields'))).toBe(true));
+    await act(async () => {});
     expect(setFilter).not.toHaveBeenCalled();
   });
 
diff --git a/apps/web/src/components/alerts/AlertFilterBar.tsx b/apps/web/src/components/alerts/AlertFilterBar.tsx
index 6fc06c96a6..f4fbfac09b 100644
--- a/apps/web/src/components/alerts/AlertFilterBar.tsx
+++ b/apps/web/src/components/alerts/AlertFilterBar.tsx
@@ -19,7 +19,7 @@ import { conditionText } from '../shared/filter/conditionText';
 import type { FilterBarProps, FilterBarState, FilterSupports } from '../shared/filter/types';
 import { DeviceConditionPicker } from '../shared/DeviceConditionPicker';
 import { alertDeviceFields, alertFilterFields, alertQuickFilters } from './alertFilterCatalog';
-import { alertConditionsOf, bareDeviceCondition, DEVICE_PREFIX, devicePartOf, withDevicePart } from './alertFilterQuery';
+import { alertConditionsOf, bareDeviceCondition, DEVICE_PREFIX, devicePartOf, namesCustomField, withDevicePart } from './alertFilterQuery';
 import { useAlertSites } from './useAlertSites';
 
 export interface AlertFilterBarProps {
@@ -54,7 +54,9 @@ const isDeviceField = (field: FilterFieldDefinition) => field.key.startsWith(DEV
 export function AlertFilterBar({ state, supports, canReadDevices, offersDevices, rowsCurrent, devices, orgId, site }: AlertFilterBarProps) {
   const { filter, setFilter } = state;
   const { t } = useTranslation('alerts');
-  const catalog = useDeviceFilterFields({ customFields: canReadDevices });
+  // Their names are read when a menu lists them, or a chip shows one.
+  const [fieldsWanted, setFieldsWanted] = useState(false);
+  const catalog = useDeviceFilterFields({ customFields: canReadDevices && (fieldsWanted || (filter !== null && namesCustomField(filter))) });
   const hidden = !canReadDevices || !offersDevices;
   const part = useMemo(() => devicePartOf(filter), [filter]);
   const [groupsReloadKey, setGroupsReloadKey] = useState(0);
@@ -197,6 +199,7 @@ export function AlertFilterBar({ state, supports, canReadDevices, offersDevices,
           search={{ scope: t('alertFilters.search') }}
           describe={describe}
           conditionEditor={conditionEditor}
+          onFieldsOpen={() => setFieldsWanted(true)}
           groups={hidden ? undefined : {
             menu: (menu) => (
               <DeviceGroupMenu
diff --git a/apps/web/src/components/alerts/AlertsPage.filterStates.test.tsx b/apps/web/src/components/alerts/AlertsPage.filterStates.test.tsx
index 555709d8d7..c21dc7c215 100644
--- a/apps/web/src/components/alerts/AlertsPage.filterStates.test.tsx
+++ b/apps/web/src/components/alerts/AlertsPage.filterStates.test.tsx
@@ -313,6 +313,20 @@ describe('Groups and device fields (#14888)', () => {
     await waitFor(() => expect(screen.queryByTestId('device-group-menu-button')).toBeNull());
   });
 
+  it('count the devices only when no alert shown has one', async () => {
+    const asked = () => fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/devices/options')).length;
+    mockApi(() => ({ data: NOISE, total: 60 }));
+    const first = render(<AlertsPage />);
+    await screen.findByText('Noise 0');
+    await act(async () => {});
+    expect(asked()).toBe(0);
+    first.unmount();
+    mockApi(() => ({ data: [NO_DEVICE], total: 1 }));
+    render(<AlertsPage />);
+    await screen.findByText('Link down');
+    await waitFor(() => expect(asked()).toBe(1));
+  });
+
   it('Save as group waits while the rows are not those of the filter', async () => {
     mockApi(() => ({ data: NOISE, total: 60 }));
     window.location.hash = link(HOST);
diff --git a/apps/web/src/components/alerts/AlertsPage.tsx b/apps/web/src/components/alerts/AlertsPage.tsx
index a8c6475035..df4d99fa39 100644
--- a/apps/web/src/components/alerts/AlertsPage.tsx
+++ b/apps/web/src/components/alerts/AlertsPage.tsx
@@ -281,18 +281,6 @@ export default function AlertsPage() {
   const orgIdParamPending = useOrgIdParamSwitch('/alerts', {
     skip: () => parseAlertsHash(window.location.hash).site !== null,
   });
-  const fleetDeviceOptions = useDeviceOptions({
-    orgId: currentOrgId ?? undefined,
-    siteId,
-    // Named on the filter's chip also when it is not among the first ones.
-    includeIds: typeof filterDeviceId === 'string' ? [filterDeviceId] : undefined,
-    enabled: readsAllowed,
-  });
-  const deviceStatus = fleetDeviceOptions.state === 'error'
-    ? 'error'
-    : fleetDeviceOptions.state === 'loading' || fleetDeviceOptions.state === 'stale'
-      ? 'loading'
-      : 'success';
   // Fleet (All-organizations) view — the list shows an Organization column so
   // cross-org rows stay legible (mirrors the Devices list).
   const isFleetView = !currentOrgId && allOrgs;
@@ -582,6 +570,24 @@ export default function AlertsPage() {
   // devices"); only make it when no filter narrows the list and the scope
   // holds no alert in any status.
   const showEmptyState = rowsCurrent && !filtersActive && alerts.length === 0 && !(scopeAlertTotal !== null && scopeAlertTotal > 0);
+  // Asked only when the page needs the answer: no alert shown has a device, so whether there are devices at
+  // all is open (the empty list says so, and Groups go with them), or a chip names one. Kept up from then on.
+  const wantsDevicesNow = (rowsCurrent && !alerts.some(isDeviceAlert)) || typeof filterDeviceId === 'string';
+  const [devicesWanted, setDevicesWanted] = useState(wantsDevicesNow);
+  if (wantsDevicesNow && !devicesWanted) setDevicesWanted(true);
+  const fleetDeviceOptions = useDeviceOptions({
+    orgId: currentOrgId ?? undefined,
+    siteId,
+    // Named on the filter's chip also when it is not among the first ones.
+    includeIds: typeof filterDeviceId === 'string' ? [filterDeviceId] : undefined,
+    enabled: readsAllowed && devicesWanted,
+  });
+  const deviceStatus = fleetDeviceOptions.state === 'error'
+    ? 'error'
+    // No page yet: not asked, or asked and not answered.
+    : fleetDeviceOptions.state === 'loading' || fleetDeviceOptions.state === 'stale' || fleetDeviceOptions.page === null
+      ? 'loading'
+      : 'success';
   const handleSelect = (alert: Alert) => {
     activeDetailIdRef.current = alert.id;
     // The open alert is in the address beside the filter, so a reload or a copied address opens it.
diff --git a/apps/web/src/components/alerts/alertFilterQuery.ts b/apps/web/src/components/alerts/alertFilterQuery.ts
index 88c2265164..bc4c63a392 100644
--- a/apps/web/src/components/alerts/alertFilterQuery.ts
+++ b/apps/web/src/components/alerts/alertFilterQuery.ts
@@ -29,6 +29,9 @@ const isDeviceEntry = (entry: Entry): boolean =>
 /** Whether a condition on a device is in the entry at any depth; `deviceId` names one too. */
 export const namesDevice = (entry: Entry): boolean =>
   isGroup(entry) ? entry.conditions.some(namesDevice) : isDeviceField(entry.field) || entry.field === 'deviceId';
+/** A condition on a custom field: its chip needs the field's name at once. */
+export const namesCustomField = (entry: Entry): boolean =>
+  isGroup(entry) ? entry.conditions.some(namesCustomField) : isDeviceField(entry.field) && entry.field.startsWith(`${DEVICE_PREFIX}custom.`);
 
 function mapFields<T extends Entry>(entry: T, map: (field: string) => string): T {
   if (Array.isArray((entry as Partial<FilterConditionGroup> | null)?.conditions)) {
diff --git a/apps/web/src/components/shared/filter/AddFilter.tsx b/apps/web/src/components/shared/filter/AddFilter.tsx
index cf592ab7c1..1b00e0a0c9 100644
--- a/apps/web/src/components/shared/filter/AddFilter.tsx
+++ b/apps/web/src/components/shared/filter/AddFilter.tsx
@@ -10,6 +10,7 @@ import type { FilterBarGroups } from './types';
 export interface AddFilterProps {
   fields: readonly FilterFieldDefinition[];
   onSelect(field: FilterFieldDefinition): void;
+  onOpen?(): void;
   triggerRef?: RefObject<HTMLButtonElement | null>;
   /** In a drawer the fields open in the flow, where a popover would be cut off. */
   inline?: boolean;
@@ -19,7 +20,7 @@ export interface AddFilterProps {
 }
 
 /** "Add filter": the fields that may be added, by category, with a search. */
-export function AddFilter({ fields, onSelect, triggerRef, inline = false, create, idOf }: AddFilterProps) {
+export function AddFilter({ fields, onSelect, onOpen, triggerRef, inline = false, create, idOf }: AddFilterProps) {
   const { t } = useTranslation('common');
   const [open, setOpen] = useState(false);
   const [query, setQuery] = useState('');
@@ -61,7 +62,11 @@ export function AddFilter({ fields, onSelect, triggerRef, inline = false, create
         type="button"
         aria-haspopup="dialog"
         aria-expanded={open}
-        onClick={() => (open ? close() : setOpen(true))}
+        onClick={() => {
+          if (open) return close();
+          setOpen(true);
+          onOpen?.();
+        }}
         data-testid={idOf('add')}
         className={`inline-flex shrink-0 items-center gap-1 rounded-full border border-dashed px-2.5 text-xs transition-colors hover:border-solid hover:bg-muted hover:text-foreground ${
           inline ? 'min-h-10' : 'min-h-6'
diff --git a/apps/web/src/components/shared/filter/FilterBar.tsx b/apps/web/src/components/shared/filter/FilterBar.tsx
index 1d39f5d4e2..a87d576c89 100644
--- a/apps/web/src/components/shared/filter/FilterBar.tsx
+++ b/apps/web/src/components/shared/filter/FilterBar.tsx
@@ -44,6 +44,7 @@ export function FilterBar({
   describe,
   valueFooter,
   filterFooter,
+  onFieldsOpen,
   end,
   foldEnd,
   testId,
@@ -83,6 +84,12 @@ export function FilterBar({
   const draft = started?.on === filterKey ? started.condition : null;
   const [advancedOpen, setAdvancedOpen] = useState(false);
   const [drawerOpen, setDrawerOpen] = useState(false);
+  // Opened from four places: the button, a chip, a group's rule and a link that cannot be read.
+  const fieldsOpen = useRef(onFieldsOpen);
+  fieldsOpen.current = onFieldsOpen;
+  useEffect(() => {
+    if (advancedOpen) fieldsOpen.current?.();
+  }, [advancedOpen]);
   const addRef = useRef<HTMLButtonElement>(null);
   const filtersRef = useRef<HTMLButtonElement>(null);
   const focusNext = useRef<number | FilterCondition | null>(null);
@@ -159,6 +166,7 @@ export function FilterBar({
     <AddFilter
       fields={addable}
       onSelect={startAdding}
+      onOpen={onFieldsOpen}
       triggerRef={addRef}
       inline={narrow}
       create={create && { ...create, onSelect: closingDrawer(create.onSelect) }}
diff --git a/apps/web/src/components/shared/filter/types.ts b/apps/web/src/components/shared/filter/types.ts
index c776437f96..c9d0c95bc4 100644
--- a/apps/web/src/components/shared/filter/types.ts
+++ b/apps/web/src/components/shared/filter/types.ts
@@ -134,6 +134,8 @@ export interface FilterBarProps {
   valueFooter?: (field: FilterFieldDefinition, condition: FilterCondition) => ReactNode;
   /** Drawn under the rows of Advanced, for the whole filter. */
   filterFooter?: (filter: FilterConditionGroup | null) => ReactNode;
+  /** Called when Add filter or Advanced opens: a page that reads names for the fields only then reads them now. */
+  onFieldsOpen?(): void;
   /** Controls of the page's own at the end of the bar. */
   end?: ReactNode;
   /** In a narrow window `end` is in the drawer with the filters, not in the bar. `on`: how many of its controls are on, for the number on the Filters button. */
```

### Documentation

None. No page under `apps/docs` says when these requests go out.

## Release note

The page of a device asks the server for much less: a tab other than Overview no longer loads what only Overview shows, the numbers on the tabs and the feature settings are read once instead of two to four times, and the network isolation is no longer asked for while the browser tab is hidden. The partner settings read the list of agent versions only when Defaults is opened.

## Pull request text

**Title:** fix(web): the record of a device and the lists read what they show

**Body:**

## Summary

- A device's record reads what only Overview shows when Overview is shown. The numbers on its tabs are read once and handed to the activity feed, and parts that ask for the ML flags at the same time share one read. Another tab than Overview makes 10 to 11 requests fewer (Hardware: 46 before, 36 now).
- Network isolation is asked for only while the window is seen, and at once when the person comes back.
- The partner settings read the agent versions when Defaults is opened. The four billing lists take the name of a fixed organization (`lockedOrgName`) in place of reading all organizations for it.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** the record of a device; Defaults in the partner settings

## Type of Change

- [x] Bug fix

## Testing

- [x] Existing tests pass: 1,314 web test files (every changed folder and every test that reads source from disk), `astro check`, `pnpm pre-pr`
- [x] Added new tests: each saved request is counted, and each read that has to come again (an action, another device, organization or partner, Retry) is tested
- [x] Requests counted in the built application, before and after

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included
- [x] Settings: no setting is added or moved
- [x] Lists: no new table, overlay, tab strip, search box or formatter

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01Pmtbut5BXbTZFf8EecCMVi
