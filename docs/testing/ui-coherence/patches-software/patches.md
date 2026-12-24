# `/patches`: Patches

- Component: `components/patches/PatchesPage.tsx`. Type: List.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: the inside of the ring editor's per-app rules (`RingAppRulesSection`); what each role sees; the live behaviour of a scan, an install or a vendor refresh. The shared device list is marked on `/devices`; here only how three tabs mount it.

The marks are for the shell and its tabs together. Paths are under `apps/web/src/` unless they start with `apps/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Partial | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Partial | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Fail | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Partial | code |

## Tabs

| Tab | Where it differs |
|---|---|
| Compliance (opens first) | The shared device list with patch columns, quick filters and paging on the server. The best tab for rules 1, 5, 6, 10, 12 and 13. When its totals fail, the only way to try again is Refresh (F16). |
| Patches | The patch catalog, loaded whole into the browser. Most findings are here: F1 to F7, F10 to F14 and F23. |
| Held versions | A hand-written table without search, sorting or paging (F20). Its first load has a Retry; a later refresh has none (F16). |
| Vendor updates | The shared device list. Loading, error with a retry, pending and organization required are all built. Shown only while the server has the feature on. |
| Jobs | A hand-written table; no organization is named and nothing can be filtered (F8, F9, F14, F17, F21, F22). |
| Missing apps | The shared device list with a fixed filter. The actions on a missing app are only on the device (F18). |
| Update rings | A hand-written table with its own search and pages, for partner users only (F2, F15, F19). |

## Shared faults

Described once in the [area's inventory](README.md#shared-faults).

- SF1, page header and tabs are written by hand (rule 13): `components/patches/PatchesPage.tsx:878-937`.
- SF2, some messages are English in every language (rule 4): `components/patches/patchHelpers.ts:75`.
- SF3, dates are formatted in the component (rule 4): `components/patches/PatchDetailsDrawer.tsx:67`.
- SF4, empty and error states are written by hand (rule 15): `components/patches/PatchList.tsx:852`.

## Findings

### F1. Deploy on an approved patch deploys nothing: it changes to the Compliance tab with a green success message, and the patch that was chosen is lost.
- Rule: 8. Mark: Fail.
- Evidence: `components/patches/PatchesPage.tsx:866-872`; the row button is `components/patches/PatchList.tsx:511-519`, and "Deploy N" calls the same handler once for every ticked patch (`:713-727`), verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: open the install step with the patch, or the ticked patches, already chosen. Until then, drop the button and do not show a success message. Filed: . Fixed: .

### F2. When the update rings cannot be read, the patch details say "No update rings configured.", and the ring choice offers only "all rings" without an error.
- Rule: 15. Mark: Partial.
- Evidence: The error is drawn only on the Update rings tab (`components/patches/PatchesPage.tsx:969-979`); the selector gets no error (`:942-947`), and the drawer reads an empty list as "none" (`components/patches/PatchDetailsDrawer.tsx:115-116`, rings passed at `components/patches/PatchesPage.tsx:1093-1097`), verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: pass the read error to the selector and the drawer, and draw the shared error state with Retry. Filed: . Fixed: #15225.

### F3. Approving or declining many patches starts on the first click, while approving one patch asks first and says that it covers every organization.
- Rule: 9. Mark: Partial.
- Evidence: `components/patches/PatchList.tsx:319-345` and `:687-712`, against `components/patches/PatchApprovalModal.tsx:392-418`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: the same confirmation for many patches, with the number of patches and the scope. Filed: . Fixed: .

### F4. Declining ticked patches that are approved clears their approval in every ring, also the rings that are not in view, and nothing says so.
- Rule: 9. Mark: Partial.
- Evidence: `components/patches/PatchesPage.tsx:633-646` sends `allRings` for each approved patch; for one patch the same thing is a separate, explained choice (`components/patches/PatchApprovalModal.tsx:301-321`), verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: say it in the confirmation of F3, with the same choice as for one patch. Filed: . Fixed: .

### F5. After a bulk approve or decline that works there is no message; the badges change and the selection clears.
- Rule: 9. Mark: Partial.
- Evidence: `components/patches/PatchList.tsx:324-325` and `:338-339`; `components/patches/PatchesPage.tsx:590-600` and `:656-665` report only failures, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: one result message with the number that changed. Filed: . Fixed: .

### F6. A link to a patch that is not in the loaded list opens the page without the patch and says nothing.
- Rule: 15. Mark: Partial.
- Evidence: `components/patches/PatchesPage.tsx:1091-1098` hands the drawer nothing, and the drawer then draws nothing (`components/patches/PatchDetailsDrawer.tsx:87`), verified in code.
- Cost: B. Size: S.
- Belongs to: S1.
- Fix: open the drawer with a "not found" state, as the job drawer has. Filed: . Fixed: #15225.

### F7. Search, severity, status, OS, source, sort, page and the chosen ring are lost on reload and are not in a link.
- Rule: 12. Mark: Partial.
- Evidence: `components/patches/PatchList.tsx:207-216`; `components/patches/PatchesPage.tsx:241` and `:304`, verified in code.
- Cost: B. Size: M.
- Belongs to: F4f.
- Fix: the shared filter bar with its hash state; the ring needs a key of its own. Filed: . Fixed: .

### F8. An open patch job is not in the URL, so the result of a job cannot be sent to a colleague; the page of the job list is lost as well.
- Rule: 12. Mark: Partial.
- Evidence: `components/patches/PatchesPage.tsx:268` and `:1089`; `components/patches/PatchJobsList.tsx:63`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: `#jobs/<id>`, in the way the patch drawer already does it. Filed: . Fixed: .

### F9. The Jobs tab never says which organization a job is for, also with all organizations selected.
- Rule: 10. Mark: Partial.
- Evidence: The row type and the columns: `components/patches/PatchJobsList.tsx:38-51` and `:144-153`; the server does send the organization's id with each job (`apps/api/src/routes/patches/operations.ts:214-216`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: an Organization column while all organizations are selected. Filed: . Fixed: .

### F10. One list has two source filters that do not know of each other: the chips above it and the source choice under "More filters". Together they can leave an empty list.
- Rule: 6. Mark: Partial.
- Evidence: `components/patches/PatchesPage.tsx:1002-1006` and `:1059-1060`; `components/patches/PatchList.tsx:629-644`, verified in code.
- Cost: B. Size: S.
- Belongs to: F4f.
- Fix: one source filter in the shared filter bar. Filed: . Fixed: .

### F11. Patch search does not find a patch by its package id or CVE, although the row shows its CVEs and the drawer its package id.
- Rule: 6. Mark: Partial.
- Evidence: `components/patches/PatchList.tsx:247-252`; CVEs on the row `:393-406`; package id `components/patches/PatchDetailsDrawer.tsx:95`, verified in code.
- Cost: B. Size: S.
- Belongs to: F4f.
- Fix: include both in the search. Filed: . Fixed: .

### F12. With no patches at all, the list says "Try adjusting your search or filters", although no filter is set.
- Rule: 15. Mark: Partial.
- Evidence: One text for both cases: `components/patches/PatchList.tsx:849-854` and `:919-924`, verified in code.
- Cost: B. Size: S.
- Belongs to: S1.
- Fix: the shared states: "no patches yet, run a scan" and "nothing matches, clear the filters". Filed: . Fixed: #15225.

### F13. The number of devices behind a patch opens a small popup of names; those devices cannot be selected or installed on together, or opened as a list.
- Rule: 5. Mark: Partial.
- Evidence: `components/patches/PatchDevicesPopover.tsx:157-229`; used at `components/patches/PatchList.tsx:498-505`, verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: open the Compliance tab filtered to the patch. The device list needs a "missing patch X" filter for that. Filed: . Fixed: this branch (#14905).

### F14. The devices behind a patch and in a job are drawn as rows of their own, without the columns, status chip or menu of the device list.
- Rule: 1. Mark: Partial.
- Evidence: `components/patches/PatchDevicesPopover.tsx:183-200`; `components/patches/PatchJobDetail.tsx:243-288`, verified in code.
- Cost: C. Size: M.
- Belongs to: this area.
- Fix: use the shared device list, or at least its device cell. Filed: . Fixed: .

### F15. The Compliance column of the update rings is always empty: the page reads a value that nothing sends.
- Rule: 9. Mark: Partial.
- Evidence: `components/patches/UpdateRingList.tsx:94-95` and `:306` read `compliancePercent`; `components/patches/patchHelpers.ts:229-252` never sets it, and the list endpoint returns the ring with a device count only (`apps/api/src/routes/updateRings.ts:277-287`), verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: return the figure with the ring, or remove the column. Filed: . Fixed: .

### F16. When held versions cannot be refreshed there is no way to try again; when the compliance totals fail, there is only the Refresh in the bar above the error.
- Rule: 15. Mark: Partial.
- Evidence: `components/patches/PatchComplianceDeviceList.tsx:268-272`; `components/patches/HeldVersionsTab.tsx:159-161`, verified in code.
- Cost: B. Size: S.
- Belongs to: S1.
- Fix: the shared error state. Filed: . Fixed: #15225.

### F17. In a patch job the device names and patch titles are plain text, so the technician looks up each failed device by hand.
- Rule: 2. Mark: Partial.
- Evidence: `components/patches/PatchJobDetail.tsx:246`, `:252` and `:265`; the policies named when a ring is deleted are plain text too (`components/patches/PatchesPage.tsx:1139-1145`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: `EntityLink` for the device and the policy; the patch opens its drawer. Filed: . Fixed: .

### F18. Reinstall, Re-check and Dismiss are not on the Missing apps list; for each device the technician opens its record first.
- Rule: 3. Mark: Partial.
- Evidence: `components/patches/MissingAppsTab.tsx:19-24` says where they live, and the mount passes no actions (`:32-45`), verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: pass them as page actions for a row and for ticked rows. Filed: . Fixed: this branch (#14905).

### F19. The update ring editor, with well over ten fields and a list of overrides, is a dialog; it cannot be linked.
- Rule: 14. Mark: Partial.
- Evidence: `components/patches/PatchesPage.tsx:1179-1232`; the fields start at `components/patches/UpdateRingForm.tsx:484`, the overrides at `:726`, verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: a page of its own. Filed: . Fixed: .

### F20. Three tabs draw tables of their own, and the patch list is loaded whole and then filtered, sorted and paged in the browser; above 5,000 patches the rest cannot be reached. The page does say so.
- Rule: 13. Mark: Partial.
- Evidence: `components/patches/PatchesPage.tsx:102-109` and `:1023-1048`; `components/patches/HeldVersionsTab.tsx:168-218`; `components/patches/PatchJobsList.tsx:143-177`; `components/patches/UpdateRingList.tsx:198-211`, verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: the shared list with paging on the server; F4f changes the filters only. Filed: . Fixed: .

### F21. In a job, a device's status is the stored English word, in every language.
- Rule: 4. Mark: Partial.
- Evidence: `components/patches/PatchJobDetail.tsx:262`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: use the translated status names, as the jobs list does. Filed: . Fixed: .

### F22. A skipped device in a job gives no reason when the reason is not on a fixed list; it just reads "skipped".
- Rule: 9. Mark: Partial.
- Evidence: `components/patches/PatchJobDetail.tsx:13-20` and `:271-275`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: a general line for an unknown reason, as the restart holds have (`:182-184`). Filed: . Fixed: .

### F23. The suggested "defer until" time is wrong outside UTC: 9:00 local time is written into the field as the UTC time.
- Rule: 9. Mark: Partial.
- Evidence: `components/patches/PatchApprovalModal.tsx:56-61`; read back as local time at `:189`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: format the default as local time. Filed: . Fixed: .

### F24. Held versions, Vendor updates, Jobs and Missing apps are not found in search by name; only the page is.
- Rule: 11. Mark: Partial.
- Evidence: `lib/paletteIndex.ts:38` holds the words of the page; a search for `#held-versions`, `#vendor-updates`, `#missing-apps` and `#jobs` in `lib/` finds no palette entry, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: register each tab with its own words. Filed: . Fixed: .
