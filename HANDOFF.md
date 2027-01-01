## State
Finished. All four points are on `fix/keys-device-record`, last commit `7f49418d87`.

# Keyboard: changing and reading a device

Branch `fix/keys-device-record`, from `origin/fix/shared-parts-joined-23`. No pull request is open.

| Point | Result |
|---|---|
| T16 Names of fields and the focus when changing a device (Details tab, asset window) | **Fixed now**, in `DeviceInfoTab`, `DeviceFunctionField`, `PurchaseDateRow`, `ManualAssetModal`. Left: `DeviceTagsCard` and `ManualAssetLinkPicker`, which show on the same screens but are not in "Yours" (lines below). |
| T17 Filters and Refresh take the tab away | **Fixed now** for Anomalies, Management and Boot performance (`useRead` with `ReadRegion`). The other tabs of the finding are left: others work there. |
| T23 Buttons of an anomaly do not say what they are for | **Fixed now** for the anomalies. |
| T25 Processes of a moment only by a click on the chart | **Fixed now**: field "Processes at" and button "Show processes" above the chart of the Performance tab. |

## Deviations
1. **`useListFocus` instead of `useFocusAfterAction`** for T16. `useFocusAfterAction` can only go to the page's `h1`; the decided pattern wants the control or the next useful place. `useListFocus` is the other example of the brief and goes back to the pencil of the same row.
2. **An inline error is no longer `role="alert"`** on the Details tab, and the duplicate-serial warning in the asset window no longer has `role="status"`. `runAction` shows a toast with the same words, so both were read out twice. The text stays visible; on the purchase date it also describes the field.
3. **After an action on an anomaly the list is always read again**, not only when it was cut. A read that was under way could be older than the change and bring the anomaly back.
4. **The 60-second refresh of the anomalies now says when it fails** (it was silent). This follows "a failed second read keeps what was shown and says so". See the decisions.
5. **The asset window cannot be closed while it saves** (Escape, Cancel, backdrop). Otherwise a late answer could close the window of the asset opened next.
6. **The contact list of the asset window** now closes after a choice, on Escape and when the focus leaves it. Before, it stayed over the next fields. A click or Arrow down opens it again.
7. More names than T23 lists: "Stop snoozing", "Open alert" and the detections button also name the anomaly, and the detections button says whether it is open.
8. Existing translations corrected, as they are read out beside the new names: French "Ouvrir l’alerte" (was "Alerte ouverte", an open alert) and "Actualiser les anomalies"; Spanish "Abrir alerta" (was "Alerta abierta").
9. Five texts that nothing shows any more were removed in all 8 languages: `deviceManagementTab.{loadingManagementPosture,retry}`, `deviceBootPerformanceTab.{loadingBootPerformanceData,retry}`, `deviceAnomaliesPanel.retry`.
10. Existing tests changed because names or behaviour changed: `DeviceInfoTab.editRecord.test.tsx`, `DeviceInfoTab.test.tsx` (names, the text instead of the alert role), `DeviceAnomaliesPanel.test.tsx`, `AnomalyEpisodeCard.test.tsx` (names); in `AnomalyEpisodeCard.test.tsx` also a check that a button is absent, which could no longer fail under the old name; `DeviceDetails.tabLayout.test.tsx` (name). In "splices an updated episode…" the fake server kept listing an anomaly after it was resolved; it now drops it, as the real one does.

## Checks
| Check | Result |
|---|---|
| All tests under `src/components/devices` plus every web test that reads source from disk (213 files, partly the same) | 654 of 654 files ran: 653 passed, 1 failed; 12289 tests passed, 1 failed, 1 todo |
| The failed file, `DeviceDetails.tabLayout.test.tsx` | It looked for the button "Resolve" by its old name. Name corrected, run again on its own with the `AnomalyEpisodeCard` test: 2 of 2 files, 25 of 25 tests passed. The whole set was not run a second time; only these two test files changed since. |
| `npx astro check` in `apps/web` | 6995 files, 0 errors, 0 warnings |
| `pnpm pre-pr` | 70 passed, 0 failed, 0 skipped |
| Translations | The language tests are in the first row; no new text equals the English one, so no count changed |

No route, service, schema or migration changed, so no API, contract or integration tests were run.

### Seen red first
- T16: all 35 tests of the three new keyboard files failed before the change (no name, no label, focus on Body, an inline alert beside the toast). With only the focus and `aria-disabled` parts taken out again, 23 of the 35 failed.
- T17, T23, T25: 27 of 28 new tests failed before the change. The one that passed checks that the new field is absent from the Overview and from an empty chart.
- After the review: 3 new tests failed before the fix (contact by mouse, window while it saves, Cancel of a second field).

### Review
One reviewer read the difference, one round. Fixed: contact by mouse in Safari, opening the contact list again, Cancel of one custom field while another is saved, late save of the asset window, five translations of "Processes at", the unused texts. Passed on below: `DeviceTagsCard`, `ManualAssetLinkPicker`, the toast region, the failed 60-second refresh.

## To look at in a browser
Nothing was looked at in a browser.

1. **Details tab, keyboard only.** Data: a device with a text, number, yes/no, list and date custom field. Tab to each pencil, Enter, change, Save; then the same with Cancel and Escape. The focus ring returns to the pencil each time.
2. **Details tab with a screen reader.** Same data, plus a field with a length limit. Each field is announced with its name; a refused save is heard once.
3. **Manual asset window.** Data: an organization with two or more contacts, and a linked asset. All 13 fields are announced; choose a contact with the mouse in **Safari** and by touch on a phone, and drag the scrollbar of a long contact list; Escape closes the list first, then the window.
4. **Anomalies tab.** Data: two or more open anomalies and one closed in the last 7 days. Switch filters and press Refresh: title and controls stay. Resolve one by keyboard: the focus goes to the next anomaly.
5. **Failed refresh.** Data: as in 4; turn the network off, press Refresh on Anomalies, Management and Boot performance. The content stays with one notice and Retry.
6. **Management tab.** Data: a device with reported management data. Refresh turns its icon; nothing jumps.
7. **Boot performance tab.** Data: one device with boots and one without, and an account with and without the right to run commands. Collect now keeps the focus; the message appears above the content and is read out.
8. **Performance tab.** Data: a device with metrics over 30 days and process samples. Choose a moment, press "Show processes", close with Escape: the focus is back on the button. Repeat for 24h (close to 300 moments in the list), 7d and 30d.
9. **Small screen (360 px)**, in German and French: the row "Processes at", the filters of the anomalies, the buttons of an anomaly.

## Decisions for the owner
1. **Failed 60-second refresh of the anomalies.** Today one failed refresh shows the notice and moves the cards down. Alternative: only after a Refresh by hand or after two failures in a row. **Recommend keeping it**: the list is then known to be old, and it is the decided rule.
2. **"Processes at" on the small chart of the Overview.** It is only on the Performance tab; on the Overview a click on the chart is still the only way. **Recommend leaving it**: the card is small and the tab gives the same answer.
3. **Duplicate serial number.** After a create with the duplicate warning the window stays open, still as "Create" (as before this work); pressing it again creates a second asset. **Recommend a separate change** that turns the window into the edit window of the new asset.

## Lines for files of others
**`apps/web/src/components/devices/ManualAssetLinkPicker.tsx`**, the link button. It is `disabled` while the link runs and so loses the focus:
```tsx
onClick={() => { if (!busy) onLink(chosen); }}
disabled={!chosen || state !== 'ready'}
aria-disabled={busy || undefined}
className="rounded-md border px-3 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
```

**`apps/web/src/components/devices/DeviceTagsCard.tsx`**. Focus goes to Body after Save, Cancel, Escape and removing a tag; Save and Cancel do not say "Tags"; a refusal is read twice.
```tsx
// imports
import { useRef, useState } from 'react';
import { useListFocus } from '../shared/list/useListFocus';
// in the component
const rootRef = useRef<HTMLElement>(null);
useListFocus(rootRef, t('deviceInfoTab.tags'));
// first line of save()
if (saving) return;
// on the <section>, and on the pencil
ref={rootRef}            // section
data-focus-row="tags"    // a <div> inside the section, around all of its content
data-focus-first         // pencil
// Escape in the field
if (e.key === 'Escape' && !saving) setEditing(false);
// Cancel
onClick={() => { if (!saving) setEditing(false); }}
aria-disabled={saving}   // in place of disabled={saving}
aria-label={t('deviceInfoTab.cancelNamed', { name: t('deviceInfoTab.tags') })}
// Save
aria-disabled={saving}   // in place of disabled={saving}
aria-label={t('deviceInfoTab.saveNamed', { name: t('deviceInfoTab.tags') })}
// both classes: disabled:opacity-60 becomes
aria-disabled:cursor-not-allowed aria-disabled:opacity-60
// the error: the toast has said it
{error && <p className="text-sm text-destructive">{error}</p>}
```
These lines are not tested. After a tag is removed the focus should be checked: the next "Remove" button, or the field when none is left.

**`apps/web/src/components/shared/Toast.tsx`**. `ToastContainer` returns null without toasts, so the region comes into the page together with its text; a success or a warning may then not be read out. Keep an empty `role="status"` and an empty `role="alert"` region mounted and draw the toasts into them.

**`apps/docs/src/content/docs/features/performance-metrics.mdx`**, section "Process drill-down", after the first paragraph:
```md
You can also do this without clicking the chart: on the **Performance** tab, choose a time in **Processes at** above the chart and select **Show processes**.
```

## Release note
Changing a device by keyboard is easier: every field on the Details tab and in the asset window has a name for screen readers, and the focus stays where you were after saving or cancelling. Filters and Refresh on the Anomalies, Management and Boot performance tabs no longer make the tab disappear, and a failed refresh keeps what was shown. On the Performance tab, **Processes at** shows which processes were running at a chosen time without clicking the chart.

## Pull request text
**Title:** fix(web): change and read a device by keyboard

**Body:**

Refs #14905

**What changes**
- Details tab and asset window: every field has a label, and every pencil, Save and Cancel says which field it is for. While a change is saved the button stays and keeps the focus; afterwards the focus goes back to the pencil.
- Anomalies, Management and Boot performance read with `useRead` and `ReadRegion`. Filters and Refresh keep the tab in place, an older answer never replaces a newer one, and a failed refresh keeps what was shown and says so.
- The buttons of an anomaly name the anomaly.
- Performance tab: a field "Processes at" with the moments of the chart and a button open the processes of that moment.

**Worth knowing**
- After an action on an anomaly the list is always read again.
- A failed 60-second refresh of the anomalies is now shown.
- The asset window cannot be closed while it saves.
- Inline errors that repeat a toast are no longer announced a second time.

**Tests**
New keyboard and refresh tests with real key presses for each part, seen failing before the change. New texts are in all 8 languages. No API, schema or setting changes.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MmA3coR3r4ikjBRS9K
