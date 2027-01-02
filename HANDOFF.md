# Handoff: the device page and the application drawer say it first

Branch: `fix/device-and-drawer-say-it-first`, from `origin/fix/shared-parts-joined-40` (`c9ad78ba1b`). No pull request opened, no migration.

| Point | Result |
|---|---|
| 4. Device page says "queued" when nobody knows | **Fixed now.** For `indeterminate` it shows `devicesPage.toasts.scriptDeliveryUnknownOne` as a warning, with the link to the runs, as the Devices list does. |
| 14. Drawer does not say that a device is offline | **Fixed now.** The question counts the offline devices. |
| 17. Back from "Schedule…" loses the ticks in the drawer | **Left: needs a file of others.** `C/devices/useTicksForReturn.ts` works only on the path `/devices`. The whole fix, tested, is the patch under "Lines for files of others". |
| 18. Queued scripts all read "Script" | **Fixed now.** The row has the script's name and links to its run. |
| 19. Drawer offers scripts of other customers | **Fixed now.** The picker asks for the scripts of the devices' organization. |
| 22. Links open the header's customer | **Fixed now for Patches and Compliance.** The lines for `DeviceEffectiveConfigTab.tsx` are below. |

One commit for each fixed point, and one for the review. No text was added to a language file.

## Deviations

- **17:** the finding names `ApplicationDevicesDrawer.tsx` and `listReturn.ts`. These two are not enough: the hook that reads and writes the ticks has the path `/devices` built in. A second hook in the drawer would have been a copy of it. Changing only the two named files would leave a key in the address that nothing reads, so the branch has none of it.
- **18, the link with an older API:** the run id is in today's answer already, so a person who may read scripts gets the link also when no name comes. The words of the row are then the ones of today.
- **18, second line:** with a name, the kind moves into the second line ("Script · Requested by a user"), so that a script called "Reboot" is not taken for a reboot. It uses the word that is there today.
- **18, Cancel:** each Cancel button is now described by the name in its row, for screen readers. Nothing about cancelling changed.
- **18, what has no name:** a script that was erased, a script that the person cannot see, and a run without a library script. The row stays as today.
- **4:** the page still opens the run afterwards, because the run exists.
- **22, Patches:** the click switches the header to the device's organization and says so, also when the header stands on all organizations. This is what the hook does on the site and organization records.

## Checks

| Check | Result |
|---|---|
| Web: all tests in `C/devices/` and `C/software/`, folders below included | 585 of 585 files, 9925 tests passed |
| Web: every other test that reads the source from disk, and the tests of the three link helpers | 216 files, 215 passed. `no-bare-hash-anchor.test.ts` failed: the new policies link did not claim its click. Fixed. |
| Web: after that fix and the review, that guard and the tests of the two changed tabs | 7 of 7 files, 88 tests passed |
| `npx astro check` | 7179 files, 0 errors, 0 warnings |
| API: `routes/devices/`, `devices.endpoints`, `commandAudit` | 108 of 108 files, 2386 tests passed |
| API: every unit test file with "contract" in its path | 296 of 296 files, 9718 passed, 3 skipped |
| API integration: every suite that loads the device routes, on a real database | 40 of 40 files, 404 tests passed |
| `pnpm pre-pr` | 78 steps: 77 passed in the run, 1 failed (`golangci-lint`: the C header `pcap.h` was not installed where the check ran; this branch changes no Go file). With the header installed, that step alone was run again: 0 issues. The whole command was not run a second time |
| Point 17, patch: drawer, `listReturn`, ticks of the Devices list, flow editor | 24 files passed (the two cases of the new test that compared the whole address were corrected and run again: 13 of 13) |

The folder run came before the last commit (`45d5dd262b`), which changes two files; their tests are the third row.

Review: one subagent read the difference. No serious finding. Fixed: the focus ring of a run link was cut off. Left: see "Decisions for the owner", 2. Left as well: while the list of organizations is not read, the message after "Manage patches" has the id in place of the name; this is how the shared hook does it.

## Seen red

- 4: "expected 'success' to be 'warning'".
- 14: no `confirm-script-offline` in the question, for one and for two offline devices.
- 18, web: no link with the script's name; no link to the run. 18, API: `scriptName` undefined for each script.
- 19: the picker asked with no organization for devices of one organization.
- 22: the address was `/configuration-policies`; the click on "Manage patches" left the header on the other organization.
- 17, patch: all four cases of `ApplicationDevicesDrawer.ticks.test.tsx` without the change of the drawer.
- The integration case for the names (own, partner-wide, of another organization, erased, no valid id, and without `scripts:read`) was written beside the code and not seen red.

## To look at in a browser

Nothing was looked at in a browser. Two organizations are needed: "Alpha Org" and "Beta Org".

1. **Point 4.** Device page of an online device, **Run script**, with the answer of `POST /scripts/:id/execute` made up: `{"requestId":"r1","status":"queued","targets":[{"requestedDeviceId":"<device>","admission":"admitted","executionId":"<run>","delivery":"indeterminate"}]}`. Expected: an amber message "The connection broke while…" with "Open the list of runs", and the page goes to the run on the Scripts tab.
2. **Point 14.** Software inventory, an application on ten devices of Alpha, one of them offline. Tick all, **Run script**, choose one. Expected: "1 device is offline and runs it only if…" in the question.
3. **Point 19.** Header on all organizations, one script owned by Alpha and one by Beta. In the drawer tick devices of Alpha only. Expected: no script of Beta in the picker. Then tick devices of both. Expected: the same list as on the Devices page for the same devices.
4. **Point 18.** An offline device with three waiting scripts, one of them with a very long name, and one waiting reboot. Overview tab, **Queued actions**. Expected: three names as links, the long one cut with its full text in the tooltip, "Script · Requested by a user" below; "Reboot" as before. At 390 px wide, Cancel stays visible.
5. **Point 18, keyboard.** Tab to a name: the focus ring is whole. Enter opens the run on the Scripts tab. A screen reader says the script's name with each Cancel button.
6. **Point 18, rights.** The same device as a person without `scripts:read`. Expected: "Script", no link, no name.
7. **Point 22.** Header on Alpha, a device of Beta, tab Patches, **Manage patches**. Expected: the header changes to Beta, "Switched to Beta Org", and the patches of Beta. Back leads to the device.
8. **Point 22.** The same header, a device of Beta without compliance results, tab Compliance, the link to assign a configuration policy. Expected: the policies of Beta; the header stays on Alpha.

## Decisions for the owner

1. **Point 17: who applies the patch?** Recommendation: apply it as it is, after this branch. It changes how the hook is called, not what it does for the Devices list, and the tests of that list pass with it.
2. **"Manage patches" in a new tab** (Ctrl or middle click) still opens the patches of the header's organization, because the address of that page names no organization. The site and organization records have the same limit. Recommendation: leave it, and give `/patches` an organization in its address when somebody works on that page.
3. **The device page does not say that an offline device gets the script later.** For `queued_offline` the Devices list says "runs if the device reconnects before the run expires"; the device page says only "queued". It was not in the finding, so it is as before. Recommendation: use `devicesPage.toasts.scriptQueuedOneOffline` there as well; it is one condition in the same place.

## Lines for files of others

### `C/devices/DeviceEffectiveConfigTab.tsx` (point 22)

`claimSamePageHashClick` is imported there already; the guard `no-bare-hash-anchor.test.ts` asks for it.

```tsx
// line 36, in place of the import of useRecordFetch
import { useRecordFetch, useRecordOrgId } from "@/hooks/useRecordOrg";
import { orgPolicies } from "@/lib/siteLinks";

// after `const fetchWithAuth = useRecordFetch();`
const recordOrgId = useRecordOrgId();

// line 573, in place of href="/configuration-policies"
href={(recordOrgId && orgPolicies(recordOrgId)) || "/configuration-policies"}
onClick={(event) => claimSamePageHashClick(event)}
```

The link to `/configuration-policies/defaults` stays: that page is the same for every organization.

### `A/openapi.ts`, schema `DeviceCommand` (point 18)

```ts
scriptName: { type: 'string', description: 'In the list only: the name of the script that a script command runs. Sent to callers with scripts:read, and left out when the script is gone or not visible to the caller.' },
```

### `apps/docs/src/content/docs/features/devices.mdx`, "Queued Actions", after "Anything in the list can be **cancelled** from there if you no longer want it to run."

```md
A waiting script shows its name, which opens its run on the **Scripts** tab, if your role may read scripts.
```

### `docs/agents/ui-coherence.md`, section 4, S8

"Back returns to the list with the same devices ticked" is true for the Devices list. It is true for the devices of an application only once the patch below is in.

### `C/devices/useTicksForReturn.ts` and the rest of point 17

One patch on the head of this branch: `git apply`, then commit. `useTicksForReturn` gets the paths of its list as an argument, with `/devices` as the default, so `DevicesPage.tsx` stays as it is. Closing the drawer ends the ticks, so they do not come back when the same application is opened later.

~~~~diff
diff --git a/apps/web/src/components/devices/useTicksForReturn.ts b/apps/web/src/components/devices/useTicksForReturn.ts
index 767420e133..9b1f95ab72 100644
--- a/apps/web/src/components/devices/useTicksForReturn.ts
+++ b/apps/web/src/components/devices/useTicksForReturn.ts
@@ -7,22 +7,28 @@ import type { DeviceListViewProps } from './list/DeviceListView';
 
 type SelectionStore = NonNullable<DeviceListViewProps['selectionStore']>;
 
-/** Back shows the address of the next page while this one is still on screen: that one is never read or written. */
-const onOwnPage = () => window.location.pathname.replace(/\/$/, '') === DEVICES_LIST_PATH;
+const DEVICES_LIST_PATHS: readonly string[] = [DEVICES_LIST_PATH];
 
-/** The key in the address of the list; null when there is none, or when the address is another page's. */
-const keyInAddress = () => (onOwnPage() ? flowPrefillKeyOf(window.location.hash) : null);
-
-/** Puts the key into the address of the list, or takes it out. */
-function writeKey(key: string | null): void {
-  if (!onOwnPage()) return;
-  const now = `${window.location.pathname}${window.location.search}${window.location.hash}`;
-  const next = withReturnKey(now, key);
-  if (next !== now) replaceUrl(next);
-}
+/** The address of the list on the page with one of these paths. */
+const addressOf = (paths: readonly string[]) => {
+  /** Back shows the address of the next page while this one is still on screen: that one is never read or written. */
+  const onOwnPage = () => paths.includes(window.location.pathname.replace(/\/$/, ''));
+  return {
+    onOwnPage,
+    /** The key in the address of the list; null when there is none, or when the address is another page's. */
+    keyInAddress: () => (onOwnPage() ? flowPrefillKeyOf(window.location.hash) : null),
+    /** Puts the key into the address of the list, or takes it out. */
+    writeKey: (key: string | null): void => {
+      if (!onOwnPage()) return;
+      const now = `${window.location.pathname}${window.location.search}${window.location.hash}`;
+      const next = withReturnKey(now, key);
+      if (next !== now) replaceUrl(next);
+    },
+  };
+};
 
 /**
- * The Devices page's ticks over a visit to the flow editor (#15675): **Schedule…**
+ * The ticks of a list of devices (the Devices page's, unless `paths` names another page) over a visit to the flow editor (#15675): **Schedule…**
  * leaves them in the entry of its choice and the entry's key in the address of
  * the list; the list reads them there when it is opened again.
  *
@@ -34,12 +40,15 @@ function writeKey(key: string | null): void {
  *   or none, or another person has signed in.
  * - An entry that is gone (saved, too old, another person's) gives no ticks and
  *   its key leaves the address.
+ *
+ * `paths`: where the list stands; a constant of the module, not a new array on each render.
  */
-export function useTicksForReturn(enabled: boolean): {
+export function useTicksForReturn(enabled: boolean, paths: readonly string[] = DEVICES_LIST_PATHS): {
   store: SelectionStore | undefined;
   leaving: { selection: () => unknown; keepKey: (key: string) => void } | undefined;
 } {
   const userId = useAuthStore((s) => s.user?.id);
+  const { onOwnPage, keyInAddress, writeKey } = useMemo(() => addressOf(paths), [paths]);
   const ref: SelectionStore['ref'] = useRef(null);
   /** The list mounts again on each refresh: what came back once, or was changed, does not come back then. */
   const done = useRef(false);
@@ -84,7 +93,7 @@ export function useTicksForReturn(enabled: boolean): {
       onRestored: () => { done.current = true; },
       onChanged: over,
     };
-  }, [enabled, userId]);
+  }, [enabled, userId, onOwnPage, keyInAddress, writeKey]);
 
   const leaving = useMemo(() => {
     if (!enabled || !userId) return undefined;
@@ -99,7 +108,7 @@ export function useTicksForReturn(enabled: boolean): {
         writeKey(kept ? key : null);
       },
     };
-  }, [enabled, userId]);
+  }, [enabled, userId, writeKey]);
 
   return { store, leaving };
 }
diff --git a/apps/web/src/components/software/ApplicationDevicesDrawer.ticks.test.tsx b/apps/web/src/components/software/ApplicationDevicesDrawer.ticks.test.tsx
new file mode 100644
index 0000000000..4c44ebe1ff
--- /dev/null
+++ b/apps/web/src/components/software/ApplicationDevicesDrawer.ticks.test.tsx
@@ -0,0 +1,111 @@
+/** Back from the flow editor shows the drawer of an application with its ticks (#14905), as the Devices list does (#15675). */
+import '@/lib/i18n';
+import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
+import { beforeEach, describe, expect, it, vi } from 'vitest';
+import { flowPrefillKeyOf, readFlowPrefill, readListSelection } from '@/lib/flowPrefill';
+import { returnAddress } from '@/lib/listReturn';
+import { navigateTo } from '@/lib/navigation';
+import { fetchWithAuth, useAuthStore } from '@/stores/auth';
+import { useFeaturesStore } from '@/stores/featuresStore';
+import { useOrgStore } from '@/stores/orgStore';
+import { json, serveDeviceList, summary, uuid } from '../devices/list/deviceListTestKit';
+import ApplicationDevicesDrawer from './ApplicationDevicesDrawer';
+
+vi.mock('@/stores/auth', async (importOriginal) => ({
+  ...(await importOriginal<typeof import('@/stores/auth')>()),
+  fetchWithAuth: vi.fn(),
+}));
+vi.mock('@/lib/navigation', async (importOriginal) => ({
+  ...(await importOriginal<typeof import('@/lib/navigation')>()),
+  navigateTo: vi.fn(async () => 'soft'),
+}));
+vi.mock('@/lib/listPreferences', () => ({ saveListPreferences: vi.fn((_id: string, prefs: unknown) => Promise.resolve(prefs)) }));
+
+const LIST = 'software-app-devices-list';
+const SCRIPT = { id: 's1', name: 'Cleanup', language: 'powershell', category: 'General', osTypes: ['windows'], runAs: 'system', orgId: null };
+const onClose = vi.fn();
+const show = (softwareName = 'Chrome') => render(<ApplicationDevicesDrawer softwareName={softwareName} vendor="Google LLC" onClose={onClose} />);
+const box = (n: number) => screen.findByTestId(`${LIST}-table-select-agent:${uuid(n)}`);
+const count = () => screen.queryByTestId(`${LIST}-bulk-count`)?.textContent ?? null;
+const address = () => window.location.pathname + window.location.hash;
+const schedule = async () => {
+  await act(async () => { fireEvent.click(screen.getByTestId(`${LIST}-bulk-action-run-script`)); });
+  const button = await screen.findByTestId('script-picker-schedule-s1');
+  await act(async () => { fireEvent.click(button); });
+  await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
+  return flowPrefillKeyOf(String(vi.mocked(navigateTo).mock.calls[0]![0]).split('#')[1]!)!;
+};
+/** The page goes and comes back with this address: what Back does. */
+const back = async (to = address()) => {
+  cleanup();
+  window.history.replaceState(null, '', to);
+  show();
+  await box(1);
+};
+
+beforeEach(() => {
+  cleanup();
+  sessionStorage.clear();
+  localStorage.clear();
+  onClose.mockReset();
+  vi.mocked(navigateTo).mockReset().mockResolvedValue('soft');
+  window.history.replaceState(null, '', '/software-inventory#inventory&app=Chrome&vendor=Google%20LLC');
+  serveDeviceList(
+    vi.mocked(fetchWithAuth) as never,
+    () => ({ rows: [1, 2, 3].map((n) => summary(n, { orgId: uuid(900), projections: { software: { installed: true, versions: ['1.0'], lastSeen: null } } })), total: 3 }),
+    (url) => json({ data: url.startsWith('/scripts') ? [SCRIPT] : [] }),
+  );
+  useOrgStore.setState({ currentOrgId: uuid(900), allOrgs: false, organizations: [{ id: uuid(900), name: 'Acme' }], organizationsLoaded: true, error: null } as never);
+  useAuthStore.setState({ user: { id: 'user-1', permissions: [{ resource: '*', action: '*' }], canManagePartnerWide: true } } as never);
+  useFeaturesStore.setState((s) => ({ features: { ...s.features, flows: true }, loaded: true, load: async () => {} }));
+});
+
+describe('Back from the flow editor to the devices of an application', () => {
+  it.each([['/software-inventory'], ['/software-policies']])('ticks the devices again on %s, by Back and by the link of the editor', async (path) => {
+    window.history.replaceState(null, '', `${path}#inventory&app=Chrome&vendor=Google%20LLC`);
+    show();
+    fireEvent.click(await box(1));
+    fireEvent.click(await box(3));
+    const key = await schedule();
+    expect(address()).toContain(`${path}#inventory&app=Chrome&vendor=Google%20LLC&`);
+    expect(flowPrefillKeyOf(window.location.hash)).toBe(key);
+    await back();
+    await waitFor(() => expect(count()).toBe('2 selected'));
+    expect(await box(1)).toBeChecked();
+    expect(await box(2)).not.toBeChecked();
+    expect(await box(3)).toBeChecked();
+    await back(returnAddress(readFlowPrefill(key, 'user-1')!.prefill.from, key));
+    await waitFor(() => expect(count()).toBe('2 selected'));
+  });
+
+  it('does not tick them for another application, nor after the person closed the drawer', async () => {
+    show();
+    fireEvent.click(await box(1));
+    const key = await schedule();
+    cleanup();
+    show('Firefox');
+    await box(1);
+    await act(async () => {});
+    expect(count()).toBeNull();
+    await back();
+    await waitFor(() => expect(count()).toBe('1 selected'));
+    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
+    expect(onClose).toHaveBeenCalledTimes(1);
+    expect(address()).not.toContain('from=');
+    expect(readListSelection(key, 'user-1')).toBeNull();
+    await back();
+    expect(count()).toBeNull();
+  });
+
+  it('does not tick again what was unticked', async () => {
+    show();
+    fireEvent.click(await box(1));
+    await schedule();
+    await back();
+    await waitFor(() => expect(count()).toBe('1 selected'));
+    fireEvent.click(await box(1));
+    expect(address()).not.toContain('from=');
+    await back();
+    expect(count()).toBeNull();
+  });
+});
diff --git a/apps/web/src/components/software/ApplicationDevicesDrawer.tsx b/apps/web/src/components/software/ApplicationDevicesDrawer.tsx
index ebedaabe0e..a95e068e26 100644
--- a/apps/web/src/components/software/ApplicationDevicesDrawer.tsx
+++ b/apps/web/src/components/software/ApplicationDevicesDrawer.tsx
@@ -4,6 +4,7 @@ import { softwareRemovalTitleKey, type FilterConditionGroup, type SoftwareRemova
 import { ENABLE_ENDPOINT_MESSAGING } from '@/lib/featureFlags';
 import { usePermissions } from '@/lib/permissions';
 import { ActionError, runAction } from '@/lib/runAction';
+import { SOFTWARE_LIST_PATHS } from '@/lib/listReturn';
 import { fetchWithAuth } from '@/stores/auth';
 import { useOrgStore } from '@/stores/orgStore';
 import type { DeviceListContext } from '@/lib/deviceList/deviceListClient';
@@ -12,6 +13,7 @@ import { ConfirmDialog } from '../shared/ConfirmDialog';
 import { Drawer } from '../shared/Drawer';
 import { showToast } from '../shared/Toast';
 import { useRemovedDeviceSkip } from '../devices/useRemovedDeviceSkip';
+import { useTicksForReturn } from '../devices/useTicksForReturn';
 import { useScriptRun, type ScriptTarget } from '../devices/useScriptRun';
 import { DeviceListView, type DeviceMatchingHandler, type DeviceRowsHandler } from '../devices/list/DeviceListView';
 import {
@@ -232,11 +234,18 @@ export default function ApplicationDevicesDrawer({ softwareName, vendor, siteId,
   // Scripts are offered for the one organization of the devices, as on the Devices page:
   // `null` when they have several, `undefined` when it is not known.
   const [scriptOrgId, setScriptOrgId] = useState<string | null>();
+  // Back from the flow editor ticks the devices again (#15675); a drawer that the person closed is over.
+  const ticksForReturn = useTicksForReturn(true, SOFTWARE_LIST_PATHS);
+  const close = () => {
+    ticksForReturn.store?.onChanged?.();
+    onClose();
+  };
   const scriptRun = useScriptRun({
     scopeKey: scriptScope,
     orgId: scriptOrgId,
     busy: scriptBusy,
     setBusy: setScriptBusy,
+    leaving: ticksForReturn.leaving,
   });
   const openScriptRun = (targets: ScriptTarget[]) => {
     const [orgId, ...others] = new Set(targets.map((target) => target.orgId));
@@ -296,7 +305,7 @@ export default function ApplicationDevicesDrawer({ softwareName, vendor, siteId,
   return (
     <Drawer
       open
-      onClose={onClose}
+      onClose={close}
       width="max-w-5xl"
       dataTestId="software-app-devices-drawer"
       title={
@@ -361,6 +370,7 @@ export default function ApplicationDevicesDrawer({ softwareName, vendor, siteId,
           handlers={handlers}
           pageActions={pageActions}
           onMatchingTargets={handleMatching}
+          selectionStore={ticksForReturn.store}
           onRowsLoaded={handleRowsLoaded}
           messagingEnabled={ENABLE_ENDPOINT_MESSAGING}
           emptyState={
diff --git a/apps/web/src/lib/listReturn.test.ts b/apps/web/src/lib/listReturn.test.ts
index 8ad4c2d11f..b2f221e170 100644
--- a/apps/web/src/lib/listReturn.test.ts
+++ b/apps/web/src/lib/listReturn.test.ts
@@ -29,7 +29,13 @@ describe('withReturnKey', () => {
 });
 
 describe('returnAddress', () => {
-  it('gives the key to the Devices list only', () => {
+  it('gives the key to the inventory, for the drawer of an application', () => {
+    for (const path of ['/software-inventory', '/software-inventory/', '/software-policies']) {
+      expect(returnAddress(`${path}#inventory&app=Chrome`, KEY)).toBe(`${path}#inventory&app=Chrome&from=@${KEY}`);
+    }
+  });
+
+  it('gives the key to no other page', () => {
     expect(returnAddress(`${DEVICES_LIST_PATH}#q=pc`, KEY)).toBe(`/devices#q=pc&from=@${KEY}`);
     expect(returnAddress('/devices', KEY)).toBe(`/devices#from=@${KEY}`);
     for (const other of ['/devices/abc#scripts', '/devices/groups', '/software#devices', '/flows']) {
diff --git a/apps/web/src/lib/listReturn.ts b/apps/web/src/lib/listReturn.ts
index 9c1568d81e..595d2b99a6 100644
--- a/apps/web/src/lib/listReturn.ts
+++ b/apps/web/src/lib/listReturn.ts
@@ -6,8 +6,12 @@
  */
 import { flowPrefillKeyOf } from './flowPrefill';
 
-/** The one list that ticks its rows again. */
+/** The Devices list. */
 export const DEVICES_LIST_PATH = '/devices';
+/** The page of the software inventory, where the drawer of an application lists its devices; its two tabs have an address each. */
+export const SOFTWARE_LIST_PATHS: readonly string[] = ['/software-inventory', '/software-policies'];
+/** The lists that tick their rows again. */
+const TICKING_PATHS: readonly string[] = [DEVICES_LIST_PATH, ...SOFTWARE_LIST_PATHS];
 
 /**
  * The longest selection, as text, that goes into the entry. A browser keeps
@@ -27,9 +31,9 @@ export function withReturnKey(address: string, key: string | null): string {
   return parts.length > 0 ? `${page}#${parts.join('&')}` : page;
 }
 
-/** Where the editor's link back leads: to the Devices list with the key, so that it ticks its rows as after Back. */
+/** Where the editor's link back leads: to a list that ticks its rows with the key, so that it does as after Back. */
 export function returnAddress(from: string, key: string): string {
-  return from.split(/[?#]/)[0] === DEVICES_LIST_PATH ? withReturnKey(from, key) : from;
+  return TICKING_PATHS.includes(from.split(/[?#]/)[0]!.replace(/\/$/, '')) ? withReturnKey(from, key) : from;
 }
 
 /**
~~~~

## Release note

- **Devices:** after **Run script** on a device's page, Breeze says when the connection broke and it is not known whether the script runs there, in place of "queued". Under **Queued actions** each waiting script shows its name and opens its run, for people who may read scripts. **Manage patches** and the link to the configuration policies on a device of another organization open that organization. (#14905)
- **Software inventory:** before a script runs on the devices of an application, the question says how many of them are offline, and only scripts that can run for the organization of those devices are offered. (#14905)

## Pull request text

**Title:** fix: a device and the drawer of an application say what will happen before a script runs (#14905)

```md
## Summary

- **Device page:** when the connection breaks while a script is sent, the message says that it is not known whether the script runs, and links to the runs. It said "queued".
- **Devices of an application:** the question before Run counts the offline devices, and the picker asks for the scripts of the devices' organization, as the Devices list does.
- **Queued actions:** a waiting script shows its name and opens its run. `GET /devices/:id/commands` adds `scriptName` for callers with `scripts:read`, read in one query under row-level security. Permission, site check and order are unchanged.
- **Device tabs:** "Manage patches" and the policies link of the Compliance tab open the device's organization, not the one in the header.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** the device page and the devices of an application

## Type of Change

- [x] Bug fix

## Testing

- [x] Added new tests
- [x] Existing tests of the changed folders, the API routes and the integration suites that load the device routes pass
- [ ] Manual testing: not done in a browser

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] Pages: a record (device) and a list in a drawer. Shared parts: `useScriptRun`, `useSwitchToOrgFirst`, `orgPolicies`, `deviceScriptsHref`, `ENTITY_LINK_CLASS`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtburQmSxNANMfoAts5NH
```
