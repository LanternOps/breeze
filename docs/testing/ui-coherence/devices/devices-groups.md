# `/devices/groups`: Device Groups

- Component: `components/devices/DeviceGroupsPage.tsx`. Type: List.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: the review counts and the "used by reports" list, seen only as mounted; which groups each role sees; how a rule is evaluated after a save; whether every feature that takes a group accepts one that covers all customers.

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
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Partial | code |

## Findings

### F1. Running a script on a group uses a dialog of its own: no parameters, no run-as choice, no time.
- Rule: 8. Mark: Fail.
- Evidence: `components/devices/DeviceGroupsPage.tsx:1289-1349`; the request carries only device ids (`:642-647`), verified in code.
- Cost: A. Size: M.
- Fix: `ScriptPickerModal`, as on the device list; the time choice is F2. Filed: . Fixed: .

### F2. A script cannot be scheduled from the dialog that runs it; the technician starts over in Automations.
- Rule: 8. Mark: Fail.
- Evidence: `components/devices/DeviceGroupsPage.tsx:1306-1347` has a script and a Run button; a search for `chedul` in the file finds nothing, verified in code.
- Cost: A. Size: L.
- Fix: add a "when" choice to the one script dialog; scenario S8. Needs a spec: schedule choices are outside the shared-parts plan. Filed: . Fixed: .

### F3. The script dialog for groups offers only the first 50 scripts, and an empty choice when the read fails.
- Rule: 15. Mark: Partial.
- Evidence: `components/devices/DeviceGroupsPage.tsx:392-399`; the default page is 50 (`apps/api/src/routes/scripts.ts:96`), verified in code.
- Cost: A. Size: S.
- Fix: `fetchAllScripts`, which `ScriptPickerModal` already uses, and an error with Retry. Filed: . Fixed: .

### F4. A static group shows only members that are among the first 500 devices; the rest are missing without a word, and a group can say "Drop devices here" next to a count above zero.
- Rule: 15. Mark: Partial.
- Evidence: `components/devices/DeviceGroupsPage.tsx:357` and `:972-974`; the text is at `:1158-1163`; the default page is 500 (`apps/api/src/routes/devices/cursor.ts:39`), verified in code.
- Cost: B. Size: S.
- Fix: read the group's own members, as `components/devices/PartnerGroupDetails.tsx:71-83` does with the shared list. Filed: . Fixed: .

### F5. The devices of a static group are drawn as chips without a link or an action.
- Rule: 1. Mark: Partial.
- Evidence: `components/devices/DeviceGroupsPage.tsx:1165-1188`; the name is plain text at `:1183-1185`, verified in code.
- Cost: B. Size: S.
- Fix: `DeviceListView` scoped to the group. Filed: . Fixed: .

### F6. The devices of a group for all customers are in the shared list, but without row actions or selection.
- Rule: 3. Mark: Partial.
- Evidence: `components/devices/PartnerGroupDetails.tsx:78-79`, verified in code.
- Cost: B. Size: M.
- Fix: pass the device action handlers, or offer them through Open in Devices only and say so. Filed: . Fixed: .

### F7. The chooser of a static group's members offers only the first 500 devices and is silently empty when the read fails.
- Rule: 15. Mark: Partial.
- Evidence: the page hands over its own first page (`components/devices/DeviceGroupsPage.tsx:355-365` and `:1224`), and the search looks only in that (`components/devices/DeviceGroupFormDialog.tsx:426-433`), verified in code.
- Cost: B. Size: M.
- Fix: the shared device picker, which searches on the server. Filed: . Fixed: .

### F8. On the page, a device is moved between groups only by dragging, and a move that worked says nothing.
- Rule: 9. Mark: Partial.
- Evidence: `components/devices/DeviceGroupsPage.tsx:1138-1181`; the move is at `:783-804` and shows only its error, verified in code.
- Cost: B. Size: M.
- Fix: a Move to group action with a dialog, on `runAction`. Filed: . Fixed: .

### F9. There is no search, sorting or paging over the groups.
- Rule: 13. Mark: Partial.
- Evidence: `components/devices/DeviceGroupsPage.tsx:957-960` starts a stack of cards; a search for `type="search"` and `SortableTh` in the file finds nothing, verified in code.
- Cost: B. Size: M.
- Fix: `ObjectList`, with the rule and members in a drawer or the group record. Filed: . Fixed: .

### F10. The owner and review filters are buttons of their own instead of the filter bar.
- Rule: 6. Mark: Partial.
- Evidence: `components/devices/DeviceGroupsPage.tsx:886-906`, verified in code.
- Cost: C. Size: M.
- Fix: the shared filter bar. Filed: . Fixed: .

### F11. The policy dialog does not say which features refuse the chosen group; that comes only after Apply.
- Rule: 6. Mark: Partial.
- Evidence: `components/devices/DeviceGroupsPage.tsx:1368-1385`; the refusal is read at `:720-727`, verified in code.
- Cost: B. Size: M.
- Fix: the assignment preview that the policy's own Applies to panel has. Filed: . Fixed: .

### F12. A group's name does not open anything.
- Rule: 2. Mark: Partial.
- Evidence: `components/devices/DeviceGroupsPage.tsx:1017-1019`, verified in code.
- Cost: B. Size: L.
- Fix: the device group record (open decision OD-6). Filed: . Fixed: .

### F13. The device count is plain text; the way to the devices is a separate button.
- Rule: 5. Mark: Partial.
- Evidence: `components/devices/DeviceGroupsPage.tsx:1031-1033`; the button is at `:1055-1062`, verified in code.
- Cost: C. Size: S.
- Fix: link the count to the same address. Filed: . Fixed: .

### F14. With all customers in view, a group does not say whose it is.
- Rule: 10. Mark: Partial.
- Evidence: `components/devices/DeviceGroupsPage.tsx:1016-1026` shows the name, the kind and, for a shared group, a badge; a search for `orgName` in the file finds nothing, verified in code.
- Cost: B. Size: S.
- Fix: the organization link on each group. Filed: . Fixed: .

### F15. The policy line reads "Group assignment: None", which is not the name of the thing and is English in every language.
- Rule: 4. Mark: Partial.
- Evidence: `components/devices/DeviceGroupsPage.tsx:1035-1037`, verified in code.
- Cost: C. Size: S.
- Fix: "Configuration policy" as a translated label. Filed: . Fixed: .

### F16. Some text on the page is English in every language.
- Rule: 4. Mark: Partial.
- Evidence: `components/devices/DeviceGroupsPage.tsx:325`; the breadcrumbs are fixed text in `pages/devices/groups.astro`, verified in code.
- Cost: C. Size: S.
- Fix: translation keys. Filed: . Fixed: .

### F17. The message after a queued script has no link to where the run waits.
- Rule: 9. Mark: Partial.
- Evidence: `components/devices/DeviceGroupsPage.tsx:677-683`, verified in code.
- Cost: C. Size: S.
- Fix: a link to the runs in the message. Filed: . Fixed: .

### F18. Searching for "smart group" or "custom view" does not find the page.
- Rule: 11. Mark: Partial.
- Evidence: `lib/paletteIndex.ts:44`; the glossary lists both (`docs/agents/ui-coherence.md:259`), verified in code.
- Cost: C. Size: S.
- Fix: add the two words. Filed: . Fixed: .

### F19. Opening the create or edit dialog does not change the address, although `#create` opens one.
- Rule: 12. Mark: Partial.
- Evidence: `components/devices/DeviceGroupsPage.tsx:442-445`, read once, verified in code.
- Cost: C. Size: S.
- Fix: write the hash when a dialog opens. Filed: . Fixed: .

### F20. A read without permission looks like any other error, and a filter without a match offers no way to clear it.
- Rule: 15. Mark: Partial.
- Evidence: `components/devices/DeviceGroupsPage.tsx:844-857` and `:941-942`, verified in code.
- Cost: C. Size: S.
- Fix: the shared error and no-match states. Filed: . Fixed: .

### F21. The page header is written by hand instead of `PageHeader`.
- Rule: 13. Mark: Partial.
- Evidence: `components/devices/DeviceGroupsPage.tsx:861-878`, verified in code.
- Cost: C. Size: S.
- Fix: `PageHeader`. Filed: . Fixed: .

### F22. A group shows the name of its configuration policy but does not link it.
- Rule: 2. Mark: Partial.
- Evidence: `components/devices/DeviceGroupsPage.tsx:1036`, verified in code.
- Cost: C. Size: S.
- Fix: a link to the policy. Filed: . Fixed: .
