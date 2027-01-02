# Backup pages after the walk

Branch `fix/backup-pages-after-the-walk`, made from `origin/fix/shared-parts-joined-44`. No pull request is open.

| Point | Result | What changed |
|---|---|---|
| SB4 Enter in the code field | **fixed now** | Enter sends the code of "Confirm this restore", once whatever is pressed. The focus stays in the field, and a code that was answered leaves it. The other code question used in `backup/` (`shared/useSecondFactorStepUp.tsx`) sends on Enter already. |
| SB10 scope of an SLA | **fixed now** | Devices and groups are both shown, each with its number, and both are kept. An edit sends only the half that changed. Each half has "Clear selection". |
| SB11 recovery code | **fixed now** | The code is shown only while it is valid. Its life is counted from its arrival, so a wrong browser clock does not matter. |
| SB13 release question | **fixed now** | The question names the snapshot with its time. |
| SB20 one way to write a date | **fixed now** in the three own files | `UnusedRecoveryCode`, `RestoreSnapshotStep`, `VerificationHistoryList`. Lines for the other files are below. |
| SB21 numbers of a backup job | **fixed now** | Grouped numbers; "0" only when the agent reported 0, otherwise "—" with "Not reported" for a screen reader. |
| SB28 question of the profile editor | **fixed now** | It speaks of leaving the page, not of closing a window. |
| WA19 two buttons named "Add" | **left**: the button is in a file of others | It is drawn by `PathList` in `configurationPolicies/featureTabs/backupTabPrimitives.tsx`. Not repaired there yet. The line is below; it was tried here and taken back. There are up to four such buttons, not two. |
| Long device name in the list of backup jobs | **fixed now** | At 1280 px the device column went from 438 to 216 px and the table from 1261 to 1038 px (German 1360 to 1137) in 932 px. Before, the fixed column covered part of "Started" and all of "Duration", "Size" and "Errors"; after, all of "Errors" and the edge of "Size" in a running job. |

## Deviations

- **SB28:** there is no sentence "Leaving this page…" on this base. The existing shared question is used: "You have unsaved changes. Leave this page and discard them?" (`settings:partnerSettingsPage.unsavedConfirm`).
- **No new language keys** in the whole branch, so no count in `translationCoverage.test.ts` changes.
- **SB10:** an SLA can now be renamed, or its groups changed, while the device list cannot be read. An unchanged device list is not sent.
- **SB10:** "Clear selection" was added after the review. A chosen device that is no longer listed has no row to untick and blocks saving once the devices change; before, switching to groups cleared it. The button clears all devices, also the listed ones.
- **SB10:** a group name without a break made the form 173 px too wide at 360; it breaks now.
- **SB11:** a code that somebody *used* stays on screen. An existing test asks for that.
- **SB11:** the notice below still compares with the browser clock, as before. With a clock ahead it can say "ran out" while the code above is still shown and valid.
- **SB13:** the question before immutability is *applied* uses the same name, so it has the time too.
- **SB20:** the verification list names the zone it uses. On the device page that is still the zone of the browser, while the restore points above use the zone of the device. It needs two files of others (below).
- One line of `RestoreWizard.test.tsx` changed: it checked the old date format of `RestoreSnapshotStep`.
- `InstantBootStatus.tsx` was in the list of files, but no point names it. Unchanged.

## Checks

| Check | Result |
|---|---|
| `src/components/backup`, the whole folder, on the last commit | 77 of 77 files, 2394 tests passed |
| Web tests that read the source from disk | 229 of 229 files, 5388 passed, 1 todo; run before the last commit (the one class for the long device name) |
| `npx astro check`, on the last commit | 7217 files, 0 errors, 0 warnings |
| `pnpm pre-pr`, on the last commit | 79 passed, 1 failed: `golangci-lint` did not find the system header `pcap.h`. With the header installed, that lint alone gave 0 issues. `pre-pr` as a whole was not run again. |

No file under `apps/api` changed, so no API, contract or integration suite was run. The browser suite `e2e-tests/narrow-windows` was not run.

### Seen red first

- SB4: no request after Enter; later the field was disabled while sending; later a second Enter sent the refused code again (2 requests, not 1).
- SB10: no group named "Devices"; the body held `targetDevices` when only groups changed; no button "Clear selection: Devices".
- SB11: the code was still there after its end; with the clock 10 minutes ahead it went too early; 10 minutes behind, too late; the notice had no `status` role.
- SB13, SB20, SB28: the expected text was not found. SB21: `12000` instead of `12,000`, `0` instead of "Not reported".
- WA19: no button "Add: Paths" (tried only, not in the branch).
- Not testable without layout: the long group name and the long device name. They were measured in the browser.

### Review

One reviewer read the difference up to the focus repair of SB4. It named six points. Fixed: the SLA with an unlisted device, the browser clock, the silent end of a code, Enter held down. Left for other files: the zone of the verification list, the formats in the restore wizard. The commits made after the review were not reviewed again.

### Measured in the browser

Built web app, made-up answers, 360/768/1280/1440 px, English and German, light and dark, before and after. Browser zone America/Denver. I looked at a selection of the pictures, not at each one; the texts and widths were read by script for all.

| Page | Before | After |
|---|---|---|
| Confirm a restore | Enter: 0 requests | 1 request after three presses, 0 with five digits; focus in the field |
| SLA form | one half; 173 px too wide at 360 | both halves with numbers; 0 px |
| Release question | "Backup 2026-10-13 loses…" | "Backup 2026-10-13, Oct 13, 2026, 02:15 AM loses…" |
| Recovery code, 16 minutes later | code still shown | code gone, focus on "Snapshot" |
| Job details | `12000`, `12000 / 1843211 files`, `0` | `12,000`, `12,000 / 1,843,211 files`, "—" |
| Restore, step 1 | `10/13/2026, 2:15:00 AM` | `Oct 13, 2026, 02:15 AM` |
| Verification history (German) | `12.10.2026, 14:27:32` | `12. Okt. 2026, 14:27 GMT-6` |
| Profile editor | "Closing the window discards it." | "Leave this page and discard them?" |

Too wide before and after, not caused by this work: the overview at 360 (186 px English, 200 px German), the device page in German at 360 (28 px), the profile page in German at 360 (7 px). In German, the page behind the SLA form was 42 px too wide at 1280 and 14 px at 1440, and the device page 35 px at 1440, in some runs of both builds and not in others; the cause was not looked for.

## To look at in a browser

1. Restore wizard with a real second factor. Data: a snapshot without an integrity record, a user with an authenticator app. Type a wrong code, press Enter, type the right one, press Enter: the restore starts once.
2. SLA with a decommissioned device. Data: an SLA with two devices, one of them decommissioned. Open Edit: the form says that a device cannot be resolved. "Clear selection", tick another device, save.
3. Recovery code with a screen reader. Data: a bare-metal restorable snapshot. Create a code and wait 15 minutes: the code goes and the end is announced.
4. Backup job from an agent that reports no number of files: its details show "—".

## Decisions for the owner

1. **Should a used recovery code leave the screen too?** Recommendation: yes, it is worth nothing any more. It was left because an existing test asks for the opposite.
2. **German "Target Scope" reads "Zielfernrohr"** (a rifle scope) in the SLA form. Recommendation: "Geltungsbereich" (`backup:sLAConfigDialog.targetScope`). Not changed, as no point asked for it.

## Lines for files of others

Paths are under `apps/web/src/components/`. `SHORT` stands for `{ year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }`.

**WA19**, `configurationPolicies/featureTabs/backupTabPrimitives.tsx`, in `PathList`, after `onClick={handleAdd}`:

```tsx
aria-label={inputLabel ? `${i18n.t("common:actions.add")}: ${inputLabel}` : undefined}
```

and the test for `backup/BackupProfileEditor.test.tsx` (red without the line; with it, 5 files / 197 tests passed):

```tsx
it('names what each Add button adds (WA19)', () => {
  open();
  for (const name of ['Paths', 'Exclusion patterns', 'Exclude databases', 'Exclude VMs']) {
    expect(screen.getByRole('button', { name: `Add: ${name}` })).toBeInTheDocument();
  }
  expect(screen.queryByRole('button', { name: 'Add' })).toBeNull();
});
```

The lines below were not tried.

- **SB21** `backup/HypervDashboard.tsx:629`: `` cell: (vm) => plain(vm.memoryMb != null ? `${formatNumber(vm.memoryMb)} MB` : null), `` and `import { formatNumber } from '@/lib/i18n/format';`
- **SB20** `backup/HypervDashboard.tsx:581`: `formatDateTime(vm.lastDiscoveredAt, SHORT)`
- **SB20** `backup/RecoveryBootstrapTab.tsx:1319`: `formatDateTime(snapshot.timestamp, SHORT)`
- **SB20** `backup/RestoreWizard.tsx:168`: `formatDateTime(value, { ...SHORT, fallback: '--' })`; `:1065`: `formatDateTime(selectedSnapshot.createdAt, SHORT)`
- **SB20** `backup/snapshotCards.tsx`, `snapshotTitle`: `formatDateTime(snapshot.createdAt, SHORT)`. Until then a card without a label shows the old format beside the new one.
- **SB20, zone** `backup/BackupVerificationTab.tsx`: accept `timezone?: string | null` and pass `timezone={timezone}` to `<VerificationHistoryList …>`; `backup/DeviceBackupTab.tsx:1418`: `<BackupVerificationTab deviceId={deviceId} deviceStatus={deviceStatus} timezone={effectiveZone} />`
- **SB4** `shared/useSecondFactorStepUp.tsx:397`: `readOnly={busy}` in place of `disabled={busy}`, and `setCode('')` once the code was answered. Otherwise the focus is lost after a wrong code.

Documentation, under `apps/docs/src/content/docs/backup/`:

- `bare-metal-recovery.mdx:53`, last sentence: "The code stays on the page until it expires, you leave the tab, or you click **Close this code and create another**, which clears it and starts an empty form for the next machine."
- `sla.mdx`, **Target Scope**: "tick at least one device or device group; an SLA can cover both. **Clear selection** unticks all devices or all groups."

## Release note

**Backup pages.** The form of a backup SLA shows its devices and its device groups together and keeps both when you save. A bare-metal recovery code leaves the screen when it expires. Enter sends the code that confirms a restore. The question about a snapshot's protection names the time of the snapshot. Dates and numbers read the same way on more backup pages, and a job whose agent reported no number of files no longer shows 0.

## Pull request text

fix(web): backup pages after a walk in the browser

- SLA form: devices and groups are shown together, each with its number, and both are kept. An edit sends only the half that changed. Each half can be cleared, also when a chosen device is no longer listed.
- Bare-metal recovery: the code is shown only while it is valid, counted from its arrival so that a wrong browser clock does not matter. Its end is announced, and the focus goes to the form.
- Confirm a restore: Enter sends the code once, the focus stays in the field, and an answered code leaves it.
- The question about the protection of a snapshot names its time.
- Dates of recoveries, restore snapshots and verifications use the shared helper; verifications name their zone.
- Backup jobs: grouped numbers, "Not reported" in place of a wrong 0, and a long device name no longer covers the other columns.
- Profile editor: the question speaks of leaving the page.

No new language keys, nothing under `apps/api`. What is restored, deleted or released, and who may do it, is unchanged.

Refs #14905
