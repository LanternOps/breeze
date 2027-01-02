# Handoff: what the browser tests found on the pages of devices

Branch `fix/browser-tests-found-pages`, made from `origin/fix/shared-parts-joined-37`. No pull request is open. No API file, no migration.

| Point | Result | Where |
|---|---|---|
| 1. Reattach and Assign dialogs cannot be scrolled | **fixed now** | `ReattachDeviceDialog.tsx`, `AssignParkedDeviceDialog.tsx`; the other dialogs are in "Lines for files of others" |
| 2. Empty "OIDs" on a network device without SNMP | **fixed now** | `networkDevice/MonitoringTab.tsx`. The answer already has the field: `snmpDevice` is `null` when there is no SNMP device. No server change is needed |
| 3. Source column shows the stored word | **fixed now** | `list/deviceColumns.tsx`, 8 languages |
| 4. No Edit on a manual asset | **left: `DevicesPage.tsx` is not mine.** The change is below, tried on a copy. The same is true for View of a network row, and Delete of one manual asset asks by number, not by name | patch below |
| 5. Trust card before publishing | **fixed now** | `TrustStatusCard.tsx`, 8 languages |
| 6. A message that stays covers a menu | **fixed now**: two classes, one line of code | `shared/Toast.tsx` |
| 7. Test ids | **fixed now** | `ProfilePage.tsx`, `Toast.tsx`, `TicketFocusHeader.tsx` |

## Deviations

- **Point 6 has two commits.** The review found that F8 puts the keyboard into a message that lies under the menu. The second commit (`f850873012`) raises the stack while the keyboard is in it.
- **Point 7:** `id="passkey-password"` is in `ProfilePage.tsx` twice, in the window to add a passkey and in the window to delete one. Both got the test id. Only one is open at a time.
- **Point 2** has a second commit too, which corrects a fixture in `NetworkDeviceDetailPage.test.tsx` (see Checks).
- **Point 3:** the baseline of equal words for `tr-TR` `devices.json` went from 99 to 100 ("UniFi" is a name). The other languages had room.
- **Point 2:** an SNMP device whose template has no OIDs still shows the heading with no rows. That is set up, so "Not configured" would be wrong there. Left as it is.
- **Point 6:** while a menu is open inside a dialog, a message lies behind that dialog until the menu closes.

## Checks

| Check | Result |
|---|---|
| Web tests: the folders of the changed files (devices, trustCenter, settings, tickets, shared, locales, lib/i18n) and every web test that reads the source from disk | 1206 of 1206 files ran: 1204 passed, 2 failed; 22198 tests passed, 2 failed, 1 todo |
| - first failure, **caused by point 2**, repaired | `NetworkDeviceDetailPage.test.tsx`: its fixture had working polling without an SNMP device, which the server never sends. The fixture got the device, the assertions stay. After that `NetworkDeviceDetailPage*` and `networkDevice/`: 39 files, 567 tests passed. The full run was not repeated, because only this test file changed |
| - second failure, **not from this branch** | `src/lib/i18n/keyUsage.test.ts`, see `Pax8OrderBuilder.tsx` below |
| `npx astro check` in `apps/web`, on the finished branch | 7166 files, 0 errors, 0 warnings |
| `pnpm pre-pr` | 78 passed, **1 failed**: `golangci-lint` needs the system header `pcap.h`, which is not installed here. It runs because of agent files of the base branch; this branch changes none, so the Go lint is unchecked |
| API, contract and integration tests | not run: no API file changed |
| Review by one subagent, one round | points 1, 2, 3, 5, 7 without a finding; what was right is in the second commit of point 6 and in the patch of point 4 |

## Seen red

- Points 1, 2, 3, 5, 6, 7, before the code: 8 test files, 12 of 347 tests failed, each because the thing asked for was not there.
- F8 with an open menu: 1 of 31 failed before the second commit of point 6.
- Point 4, on the copy: 3 of 58 failed without the patch. The two tests added after the review failed (2 of 60) without their two additions.

## Measured in Chromium

Test pages with the real components and the real stylesheet, test data, no server. Numbers are pixels.

| What | Window | Before | After |
|---|---|---|---|
| Reattach, top and bottom edge | 1280 x 720 | -36 to 757 | 36 to 684, buttons end at 659 after scrolling |
| | 360 x 640 | -251 to 892 | 32 to 608, buttons end at 583 |
| Assign, with "reattach" chosen (content 924 and 1294 high) | both | not reachable | 36 to 684 and 32 to 608, buttons reached by wheel and by Tab |
| Menu entries under the message, Users tab of an organization | 1280 / 360 | 5 of 11 / 6 of 11 | 0 / 0 |
| Same, a list with four entries in each menu | 1280 / 360 | 11 of 44 / 9 of 44 | 0 / 0 |

The message still lies above a dialog when no menu is open (layer 70, with a menu 10, then 70 again). F8 with a menu open raises it to 70.

## To look at in a browser

1. **Reattach.** Data: a device that was removed and came back as a new device, so that the reattach dialog opens. At 1280 x 720, scroll the dialog to Cancel and Reattach, and reach them by Tab.
2. **Assign a parked device.** Data: a parked device that matches an existing one. Choose the reattach way; at 360 x 640 the buttons are reached by scrolling.
3. **Network device without SNMP.** Data: one discovered asset without an SNMP device. Tab Monitoring: "Poll status" and the OID table both say "Not configured".
4. **Network device with SNMP, not polled yet.** "Poll status" still says "Never polled".
5. **Source column.** Data: a manual asset, a scanned asset, a UniFi asset. Turn on the column Source, change the language to German: translated words. Export: the file still holds `manual`, `scan`, `unifi`.
6. **Trust page, not published.** Data: an organization with a trust page that has an address. The address is plain text with "Works after you publish", no Copy. Publish: link and Copy appear. Unpublish: they go away.
7. **Invite link over a menu.** Data: a server that cannot send mail. On the Users tab of an organization, invite `new.user@example.com`, leave the message open, open the menu of the new row at 1280 x 720 and press "Send the invite again". Then press F8 with the menu open: the message comes to the front with its button focused.
8. **After the patch of point 4.** Data: a manual asset, a network row, an organization switcher on "all". The manual row has Edit, the network row has View; Delete of one manual asset names it and its organization.

## Decisions for the owner

1. **"Works after you publish" is also read by people who may not publish.** The wording is the one asked for. *Recommendation:* "Works once the page is published", when the text is touched next.
2. **A message behind a dialog while a menu in that dialog is open.** *Recommendation:* accept it. The menu closes with the next click or key, and the message stays or waits its time.
3. **A height limit in `Dialog.tsx` itself.** 124 of 217 uses had neither a limit nor `alignTop`, and about 28 of them can become higher than a phone window. *Recommendation:* give `Dialog` the limit as its default in a change of its own, instead of 28 lines. Dialogs with their own inner scroll area need a look first, and the limit has to give way where the caller passes one.

## Lines for files of others

### `W/devices/DevicesPage.tsx` (point 4)

Edit of a manual row and View of a network row are defined in `deviceActions.ts`, but the page hands over no handler, so neither is ever drawn. Both open what the name in the row opens. The patch also contains:

- the name in the question for one manual asset (`ASKED_BY_NAME`), with its organization when several are in view;
- a counter in `openManualAsset`: with a button, two rows are quickly asked for one after the other, and a late answer replaced the form or opened it again after closing.

On the copy: 7 files of `DevicesPage*`, 332 tests passed; `npx astro check` 0 errors. Apply with `git apply`.

```diff
diff --git a/apps/web/src/components/devices/DevicesPage.listV2.test.tsx b/apps/web/src/components/devices/DevicesPage.listV2.test.tsx
index b267090f8b..0b1eb791d5 100644
--- a/apps/web/src/components/devices/DevicesPage.listV2.test.tsx
+++ b/apps/web/src/components/devices/DevicesPage.listV2.test.tsx
@@ -720,6 +720,71 @@ describe('DevicesPage — device_list_v2 on', () => {
     expect(navigateTo).toHaveBeenCalledWith(path);
   });
 
+  it('Edit of a manual row opens its full record, and View of a network row its page', async () => {
+    const MANUAL = '33333333-3333-4333-8333-333333333333';
+    const manual: DeviceSummary = { ...summary(MANUAL, 'UPS closet'), rowId: `manual:${MANUAL}`, class: 'manual', agentId: null };
+    const network: DeviceSummary = { ...summary(DEV_1, 'printer-1'), rowId: `network:${DEV_1}`, class: 'network', agentId: null };
+    vi.mocked(fetchWithAuth).mockImplementation(async (url: string) =>
+      jsonResponse({ data: url.startsWith('/devices/manual?') ? [{ id: MANUAL, notes: 'battery swapped' }] : [] }));
+    setPreview('on');
+    render(<DevicesPage />);
+    await screen.findByTestId('device-list-v2-stub');
+    await act(async () => { await listView.props!.handlers.edit!([manual]); });
+    expect(await screen.findByTestId('manual-asset-modal-stub')).toHaveAttribute('data-notes', 'battery swapped');
+    await act(async () => { await listView.props!.handlers.view!([network]); });
+    expect(navigateTo).toHaveBeenCalledWith(`/devices/network/${DEV_1}`);
+    expect(showToast).not.toHaveBeenCalled();
+  });
+
+  it('asks about one manual asset by its name, and about several by their number', async () => {
+    const manual = (id: string, name: string): DeviceSummary => ({ ...summary(id, name), rowId: `manual:${id}`, class: 'manual', agentId: null });
+    const rows = [manual('33333333-3333-4333-8333-333333333333', 'UPS closet'), manual(DEV_1, 'Label printer')];
+    setPreview('on');
+    render(<DevicesPage />);
+    await screen.findByTestId('device-list-v2-stub');
+    act(() => listView.props!.onRowsLoaded!(rows));
+    await act(async () => { await listView.props!.handlers['delete-manual']!([rows[0]!]); });
+    expect(await screen.findByRole('dialog', { name: 'Delete UPS closet?' })).toBeInTheDocument();
+    expect(screen.queryByTestId('confirm-bulk-delete-manual')).toBeNull();
+    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
+    await act(async () => { await listView.props!.handlers['delete-manual']!(rows); });
+    expect(await screen.findByTestId('confirm-bulk-delete-manual')).toBeInTheDocument();
+  });
+
+  it('the question about one manual asset says whose it is while several organizations are in view', async () => {
+    orgStoreState.organizations = [{ id: 'org-1', name: 'Org One' }, { id: 'org-2', name: 'Org Two' }];
+    try {
+      const id = '33333333-3333-4333-8333-333333333333';
+      const manual: DeviceSummary = { ...summary(id, 'UPS closet'), rowId: `manual:${id}`, class: 'manual', agentId: null };
+      setPreview('on');
+      render(<DevicesPage />);
+      await screen.findByTestId('device-list-v2-stub');
+      act(() => listView.props!.onRowsLoaded!([manual]));
+      await act(async () => { await listView.props!.handlers['delete-manual']!([manual]); });
+      expect(await screen.findByRole('dialog', { name: 'Delete UPS closet (Org One)?' })).toBeInTheDocument();
+    } finally {
+      orgStoreState.organizations = [];
+    }
+  });
+
+  it('opens the manual asset asked for last, whichever record arrives first', async () => {
+    const [first, last] = ['33333333-3333-4333-8333-333333333333', DEV_1];
+    const manual = (id: string): DeviceSummary => ({ ...summary(id, id), rowId: `manual:${id}`, class: 'manual', agentId: null });
+    const answers: Array<(response: Response) => void> = [];
+    vi.mocked(fetchWithAuth).mockImplementation((url: string) => url.startsWith('/devices/manual?')
+      ? new Promise<Response>((resolve) => { answers.push(resolve); })
+      : Promise.resolve(jsonResponse({ data: [] })));
+    setPreview('on');
+    render(<DevicesPage />);
+    await screen.findByTestId('device-list-v2-stub');
+    act(() => { void listView.props!.handlers.edit!([manual(first)]); void listView.props!.handlers.edit!([manual(last)]); });
+    await waitFor(() => expect(answers).toHaveLength(2));
+    const both = { data: [{ id: first, notes: 'asked first' }, { id: last, notes: 'asked last' }] };
+    await act(async () => { answers[1]!(jsonResponse(both)); });
+    await act(async () => { answers[0]!(jsonResponse(both)); });
+    expect(await screen.findByTestId('manual-asset-modal-stub')).toHaveAttribute('data-notes', 'asked last');
+  });
+
   it('does not act on a row the new list never handed over', async () => {
     setPreview('on');
     render(<DevicesPage />);
@@ -841,7 +906,7 @@ describe('DevicesPage — device_list_v2 on', () => {
     render(<DevicesPage />);
     const stub = await screen.findByTestId('device-list-v2-stub');
     expect(stub.getAttribute('data-handlers')!.split(',')).toEqual(
-      [...DEVICE_STANDARD_BULK_ACTION_IDS, 'terminal', 'edit-details', 'connect', 'connect-with'].sort(),
+      [...DEVICE_STANDARD_BULK_ACTION_IDS, 'terminal', 'edit-details', 'connect', 'connect-with', 'view', 'edit'].sort(),
     );
   });
 
diff --git a/apps/web/src/components/devices/DevicesPage.tsx b/apps/web/src/components/devices/DevicesPage.tsx
index b47750531c..a0d9fd03b0 100644
--- a/apps/web/src/components/devices/DevicesPage.tsx
+++ b/apps/web/src/components/devices/DevicesPage.tsx
@@ -158,7 +158,7 @@ function shortenDeviceNames(names: string[], t: TFunction<'devices'>): string {
 const CONFIRM_REQUIRED_ACTIONS = new Set(['reboot', 'reboot_safe_mode', 'shutdown', 'decommission', 'permanent-delete', 'delete-manual']);
 
 /** Asked about one device by its name, also when the list or its bulk bar starts them. */
-const ASKED_BY_NAME: ReadonlySet<string> = new Set(['shutdown', 'decommission', 'permanent-delete']);
+const ASKED_BY_NAME: ReadonlySet<string> = new Set(['shutdown', 'decommission', 'permanent-delete', 'delete-manual']);
 
 // ConfirmDialog encodes severity by SHAPE as well as colour (stop-octagon vs
 // caution-triangle), so the grading has to match the detail page rather than
@@ -676,13 +676,17 @@ function DevicesPageContent({ pinned, hosted }: DevicesPageContentProps) {
 
   // A list row lacks fields the edit dialog saves (notes, purchase date, contact),
   // so the dialog opens on the asset's full record, never on the row (#14531).
+  // Only the newest question opens it: a late answer neither replaces nor reopens the form.
+  const manualAssetOpening = useRef(0);
   const openManualAsset = async (device: Device) => {
+    const opening = ++manualAssetOpening.current;
     let full: Partial<Device> | null = null;
     try {
       full = await fetchManualAssetForEdit(device);
     } catch (err) {
       console.error('[DevicesPage] manual asset read failed:', err);
     }
+    if (opening !== manualAssetOpening.current) return;
     if (!full) {
       showToast({ type: 'error', message: t('deviceCompare.failedToLoadDeviceDetails') });
       return;
@@ -2021,6 +2025,10 @@ function DevicesPageContent({ pinned, hosted }: DevicesPageContentProps) {
   for (const id of ['connect', 'connect-with', 'terminal', 'edit-details'] as const) {
     listV2Handlers[id] = ([row]) => handleDeviceAction(id, deviceRowToLegacyDevice(row));
   }
+  // Edit of a manual row and View of a network row open what the row's name opens.
+  for (const id of ['edit', 'view'] as const) {
+    listV2Handlers[id] = ([row]) => handleSelectDevice(deviceRowToLegacyDevice(row));
+  }
   // "All matching" on the new list: the server resolved and the user confirmed
   // the ids, so they go to this page's handlers as rows. A device on a page the
   // list never showed is described only by what the resolution guarantees: its
@@ -2214,7 +2222,7 @@ function DevicesPageContent({ pinned, hosted }: DevicesPageContentProps) {
             <AddAssetMenu
               testIdPrefix="devices-page-add-menu"
               onInstallAgent={() => { setDevicesDialogHash('add-device'); setShowAddDevice(true); }}
-              onAddManualAsset={() => { setDevicesDialogHash('add-manual-asset'); setShowAddManualAsset(true); }}
+              onAddManualAsset={() => { manualAssetOpening.current += 1; setDevicesDialogHash('add-manual-asset'); setShowAddManualAsset(true); }}
               onAddNetworkAsset={() => {
                 setDevicesDialogHash('add-network-asset');
                 setShowAddNetworkAsset(true);
@@ -2298,7 +2306,7 @@ function DevicesPageContent({ pinned, hosted }: DevicesPageContentProps) {
               <AddAssetMenu
                 testIdPrefix="devices-list-v2-empty-add-menu"
                 onInstallAgent={() => { setDevicesDialogHash('add-device'); setShowAddDevice(true); }}
-                onAddManualAsset={() => { setDevicesDialogHash('add-manual-asset'); setShowAddManualAsset(true); }}
+                onAddManualAsset={() => { manualAssetOpening.current += 1; setDevicesDialogHash('add-manual-asset'); setShowAddManualAsset(true); }}
                 onAddNetworkAsset={() => {
                   setDevicesDialogHash('add-network-asset');
                   setShowAddNetworkAsset(true);
@@ -2321,6 +2329,7 @@ function DevicesPageContent({ pinned, hosted }: DevicesPageContentProps) {
       <ManualAssetModal
         isOpen={(showAddManualAsset && canWriteDevices && !inHost) || editingManualAsset != null}
         onClose={() => {
+          manualAssetOpening.current += 1;
           setShowAddManualAsset(false);
           setEditingManualAsset(null);
           if (dialogInHash(window.location.hash) === 'add-manual-asset') setDevicesDialogHash(null);
@@ -2534,7 +2543,7 @@ function DevicesPageContent({ pinned, hosted }: DevicesPageContentProps) {
         // #14905: a reboot asks the question of the device's status now, with the text of its own page.
         const { action, device } = pendingDeviceAction;
         const confirmKey = action === 'reboot' ? REBOOT_QUESTION[timingOf(device)] : confirmKeyFor(action);
-        const hostname = action === 'permanent-delete' ? removalName(device)
+        const hostname = action === 'permanent-delete' || action === 'delete-manual' ? removalName(device)
           : action === 'reboot' && confirmKey !== 'reboot' ? deviceLabelWithHostname(device.displayName, device.hostname) : device.hostname;
         return (
         <ConfirmDialog
```

### `W/devices/NetworkDeviceDetailPage.tsx`, about line 227

The Overview tab has the same mistake as point 2: without SNMP its reachability card says "Never polled". In `<ReachabilityCard`:

```tsx
collection={!snmpDevice && collection?.oids.length === 0 ? null : collection}
```

The same fixture correction is needed in `NetworkDeviceDetailPage.a11y.test.tsx`, line 87: `snmpDevice: { lastError: null, lastErrorAt: null }` instead of `snmpDevice: null`. Tried on a copy: 39 files, 567 tests passed.

### `W/devices/list/deviceColumnCells.tsx` and `A/routes/monitoring.ts`

Nothing is needed.

### `W/organizations/Pax8OrderBuilder.tsx`, line 314

`src/lib/i18n/keyUsage.test.ts` is red on the base branch as well: "dynamic translation key requires /* i18n-dynamic */". Put `/* i18n-dynamic */` in front of the argument of that `t(`.

### Dialogs that become higher than the window

Panel heights measured with test data at 1280 x 720 / 360 x 640. Unless another line is given, put `max-h-[90vh] overflow-y-auto` in front of the padding in `className`; where the dialog passes none, add `className="max-h-[90vh] overflow-y-auto"`. These lines were not tried.

**Already too high on a laptop:**

| File and line (`W/`) | Height | Note |
|---|---|---|
| `dr/DRExecutionView.tsx:532` | 1686 / 2960 | **the worst**: `overflow-hidden` without a limit, so the rest cannot be reached at all. `className="flex max-h-[90vh] flex-col overflow-hidden"`; its inner area scrolls already |
| `deliverables/DeliverableTable.tsx:370` | 1056 / 1435 | the same form is in `contracts/ContractDeliverablesSection.tsx:88` |
| `toolSources/ToolSourceForm.tsx:54` | 892 / 924 | with the longest choice of each select |
| `layout/KeyboardShortcutsHelp.tsx:83` | 790 / 1474 | |
| `pam/PamRespondModal.tsx:349` | 788 / 852 | |
| `reports/series/CombineDialog.tsx:131` | 770 / 1062 | |
| `devices/AddNetworkAssetModal.tsx:180` | 766 / 800 | |
| `devices/deployKeys/DeployKeyIssueDialog.tsx:200` | 732 / 960 | |

**Only on a phone:**

| File and line (`W/`) | Height |
|---|---|
| `discovery/NetworkChangeDetailModal.tsx:122` | 697 / 1066 |
| `patches/PatchApprovalModal.tsx:269` | 695 / 756 |
| `trustCenter/TrustDeclarationsSection.tsx:408` | 674 / 843 |
| `devices/MaintenanceModeDialog.tsx:205` | 671 / 758 |
| `devices/ForceRebootDialog.tsx:180` | 661 / 804 |
| `backup/AttentionItemsDialog.tsx:57` | 645 / 709 |
| `security/detectionRules/RuleEditorDialog.tsx:67` | 637 / 801 |
| `billing/quotes/AcceptOnBehalfDialog.tsx:245` and `:292` | 635 / 728 (the higher of the two) |
| `devices/MoveDeviceOrgDialog.tsx:375` | 623 / 733 |
| `dnsSecurity/EditDnsRetentionModal.tsx:132` | 610 / 709 |
| `sensitiveData/CreateScanModal.tsx:122` | 606 / 657 |
| `billing/ChangeCurrencyDialog.tsx:66` | 581 / 714 |
| `configurationPolicies/page/CopyPolicyDialog.tsx:160` | 580 / 656 |
| `billing/quotes/QuoteActions.tsx:1338` and `:1664` | 573 / 687 (the higher of the two) |
| `clientAi/TemplatesTab.tsx:512` | 552 / 765 |
| `devices/RunVendorUpdatesDialog.tsx:173` | 524 / 714 |
| `billing/AccountingPushQuestionDialog.tsx:60` | 414 / 652 |

`devices/networkIsolation/IsolationActionDialog.tsx:54` just fits (599 / 637) and will not with longer words.

**Fit with the test data, but hold a list without an end:** `billing/quotes/QuoteOrderTracking.tsx:154`, `devices/ProcessDrilldownPanel.tsx:110`, `dnsSecurity/DomainRuleDialog.tsx:92`, `flows/FlowRunDialog.tsx:155`, `settings/aiModels/ResidencySwitch.tsx:98`, `tickets/TicketInvoiceAction.tsx:132`.

**Read, not measured:** `backup/BackupOverviewContent.tsx:665`, `billing/useTimeChangesQuestion.tsx:114`, `devices/GroupScriptRun.tsx:382`, `scripts/scriptListActions.tsx:165`.

**The whole list without height limit and without `alignTop`** (the 122 that are not mine; those not named above were measured and fit):

`admin/PatchAdvisoriesAdmin.tsx:325`, `agreements/AgreementRequestsTable.tsx:367`, `agreements/SignedAgreementsList.tsx:309`, `agreements/TemplateDetailsDialog.tsx:47`, `agreements/TemplateVersionDialog.tsx:37`, `ai/CreateTicketFromChatModal.tsx:75`, `ai/WispGrantStepUpModal.tsx:314`, `aiAgents/WispTrustAcknowledgeDialog.tsx:183`, `aiAgents/WispTrustPromotion.tsx:273`, `alerts/AlertActionDialogs.tsx:73`, `alerts/SuppressAlertDialog.tsx:51`, `automations/conversion/ConversionPanel.tsx:248`, `backup/AttentionItemsDialog.tsx:57`, `backup/BackupOverviewContent.tsx:665`, `backup/BackupProfilesTab.tsx:66`, `backup/OverdueDevicesDialog.tsx:53`, `billing/AccountingPushQuestionDialog.tsx:60`, `billing/ChangeCurrencyDialog.tsx:66`, `billing/InvoiceDetail.tsx:1105`, `billing/InvoiceDetail.tsx:1125`, `billing/InvoiceSendComposer.tsx:277`, `billing/InvoicesPage.tsx:652`, `billing/InvoicesPage.tsx:717`, `billing/quotes/AcceptOnBehalfDialog.tsx:245`, `billing/quotes/AcceptOnBehalfDialog.tsx:292`, `billing/quotes/DeclineOnBehalfDialog.tsx:73`, `billing/quotes/QuoteActions.tsx:1338`, `billing/quotes/QuoteActions.tsx:1664`, `billing/quotes/QuoteOrderTracking.tsx:154`, `billing/quotes/QuotesPage.tsx:511`, `billing/useTimeChangesQuestion.tsx:114`, `callerVerification/VerifyCallerModal.tsx:53`, `clientAi/SessionsTab.tsx:680`, `clientAi/TemplatesTab.tsx:512`, `configurationPolicies/featureTabs/OneDriveLibraryPicker.tsx:158`, `configurationPolicies/page/CopyPolicyDialog.tsx:160`, `contracts/ContractDeliverablesSection.tsx:88`, `deliverables/DeliverableTable.tsx:370`, `deliverables/MoveDeliverablesDialogs.tsx:79`, `deliverables/MoveDeliverablesDialogs.tsx:159`, `deliverables/RescheduleDeliverablesDialog.tsx:69`, `devices/AddNetworkAssetModal.tsx:180`, `devices/BulkGroupMembershipDialog.tsx:173`, `devices/ChangeSiteModal.tsx:195`, `devices/ChangeSiteModal.tsx:406`, `devices/DeviceCompare.tsx:633`, `devices/DeviceVulnerabilitiesTab.tsx:613`, `devices/ForceRebootDialog.tsx:180`, `devices/GroupPolicyDialog.tsx:48`, `devices/GroupScriptRun.tsx:382`, `devices/LinkGroupAddMemberDialog.tsx:116`, `devices/LinkVmHostModal.tsx:34`, `devices/MaintenanceModeDialog.tsx:205`, `devices/MoveDeviceOrgDialog.tsx:375`, `devices/ProcessDrilldownPanel.tsx:110`, `devices/ReliabilityBaselineDialog.tsx:131`, `devices/RunVendorUpdatesDialog.tsx:173`, `devices/deployKeys/DeployKeyIssueDialog.tsx:200`, `devices/networkIsolation/IsolationActionDialog.tsx:54`, `devices/startChat/StartChatDialog.tsx:203`, `discovery/AcknowledgeChangesDialog.tsx:25`, `discovery/AssetDetailModal.tsx:115`, `discovery/DiscoveryPage.tsx:766`, `discovery/DiscoveryPage.tsx:782`, `discovery/NetworkChangeDetailModal.tsx:122`, `dnsSecurity/DomainRuleDialog.tsx:92`, `dnsSecurity/EditDnsRetentionModal.tsx:132`, `dr/DRExecuteDialog.tsx:257`, `dr/DRExecutionView.tsx:532`, `flows/FlowRunDialog.tsx:155`, `flows/FlowWebhookSecretDialog.tsx:39`, `integrations/BackupProvidersIntegration.tsx:268`, `integrations/EdrProvidersIntegration.tsx:350`, `integrations/EdrUnlinkedEndpoints.tsx:216`, `layout/KeyboardShortcutsHelp.tsx:83`, `logs/SaveLogSearchDialog.tsx:26`, `monitoring/MonitorPoliciesDialog.tsx:32`, `monitors/NetworkCheckConversionBanner.tsx:103`, `organizations/record/OrgMemberRoleDialog.tsx:27`, `pam/PamRespondModal.tsx:349`, `pam/PamRevokeModal.tsx:79`, `patches/HoldVersionDialog.tsx:50`, `patches/PatchApprovalModal.tsx:269`, `remote/DeleteConfirmDialog.tsx:42`, `remote/DeviceSessionDialog.tsx:45`, `remote/NewFolderDialog.tsx:46`, `remote/ReplaceNamesDialog.tsx:28`, `reports/series/CombineDialog.tsx:131`, `reports/series/TransferOwnerDialog.tsx:78`, `scripts/ScriptCategoryTree.tsx:616`, `scripts/ScriptCategoryTree.tsx:647`, `scripts/ScriptsPage.tsx:569`, `scripts/scriptListActions.tsx:165`, `security/RecoveryKeysPanel.tsx:453`, `security/detectionRules/RuleEditorDialog.tsx:67`, `security/threats/findingActions.tsx:159`, `sensitiveData/CreateScanModal.tsx:122`, `sensitiveData/RemediationModal.tsx:157`, `settings/ApiKeyForm.tsx:126`, `settings/ApiKeysPage.tsx:392`, `settings/ApiKeysPage.tsx:432`, `settings/DeliverableTemplatesPage.tsx:783`, `settings/InstallerDownloadDialog.tsx:68`, `settings/MFASettings.tsx:979`, `settings/PartnerServicePrincipalsPage.tsx:422`, `settings/PartnerServicePrincipalsPage.tsx:483`, `settings/PartnerServicePrincipalsPage.tsx:505`, `settings/ProfilePage.tsx:2256`, `settings/ProfilePage.tsx:2323`, `settings/RoleManager.tsx:977`, `settings/aiModels/ResidencySwitch.tsx:98`, `tickets/RecordApprovalDialog.tsx:103`, `tickets/TicketInvoiceAction.tsx:132`, `tickets/TicketLinksCard.tsx:393`, `tickets/TicketMoveOrgDialog.tsx:101`, `toolSources/ToolSourceForm.tsx:54`, `toolSources/ToolTestDrawer.tsx:71`, `trustCenter/TrustDeclarationsSection.tsx:408`, `trustCenter/TrustPublishDialog.tsx:94`, `vulnerabilities/CreateVulnTicketModal.tsx:49`, `vulnerabilities/VulnBulkActionModal.tsx:95`, `webhooks/WebhooksPage.tsx:740`.

### Documentation

- `D/security/trust-center.mdx`, after line 11: "The card shows the address of the page before you publish it. The address works, and can be copied, once the page is published."
- `D/features/devices.mdx`, "Editing, linking, and deleting", only together with the patch of point 4: "Select a manual asset's row, or choose **Edit** in its actions, to reopen the same modal for editing."
- `apps/web/DESIGN.md`, "Layers" (line 382) and "Toasts" (line 488): "While a menu is open, the toast stack lies under it, except while the keyboard is in a toast." Line 382 also still says that toasts are at z-50; they are at z-70.

## Release note

- The dialogs to reattach a device and to assign a parked device scroll on small screens, so their buttons can always be reached.
- A network device without SNMP says "Not configured" on its Monitoring tab instead of showing an empty OID table and "Never polled".
- The Source column of the Devices list is shown in your language.
- The Trust Center shows the address of an unpublished page as plain text and offers Copy once the page is published.
- A message that stays open no longer covers an open menu.

## Pull request text

**fix(web): dialogs, menus and labels the browser tests found on the pages of devices**

Refs #14905

What changes:

- **Reattach and Assign dialogs** have a height limit and scroll. At 1280 x 720 the buttons of Reattach lay below the window.
- **Network device, Monitoring tab:** no SNMP device and no OIDs is "Not configured", in "Poll status" and in the OID table. The page reads it from `snmpDevice: null`, which the server already sends.
- **Devices list, Source column:** a translated word; the export keeps the raw value.
- **Trust Center card:** before publishing, the address is plain text with "Works after you publish", without link and Copy.
- **Messages:** an open menu lies above the message stack, so a message that stays no longer covers its entries. F8 brings the message to the front.
- **Test ids** for the browser tests: `passkey-password`, `toast-dismiss`, `data-core-status`, `device-<id>-source`.

How it was checked: unit tests for each change, seen red first; the dialogs and the menus measured in Chromium at 1280 x 720 and 360 x 640. No API change, no migration, no new setting.
