# A look before 1.0: the keyboard and the screen reader on the pages of the daily work
## State
Finished

Base: `origin/fix/shared-parts-joined-22` at `99a0e6ac1e`. Read only: nothing in the product was changed, and the scratch tests are deleted.

**In short:** The newer shared parts (list, dialog, record page, row menu) are good with the keyboard. The traps are where a page does not use them, and most are of three kinds: a control is switched off or replaced while it saves, and the focus is lost; an Enter does something other than the focused control says; a result is shown and not read out. The worst are the search with Ctrl+K (1), writing in a ticket (2), and software and update rings (3, 4), because there something else happens than the person asked for. Nothing needs the API.

How it was proved: small tests of the real components (Vitest, jsdom, real key presses), three small pages in Chromium for what the browser does with the focus, and quoted code. One reviewer then tried to refute each finding from the code; what came of it stands at the end of the findings.

## What I looked at
"Good" means: read in the code by me or by a reading helper, and good there; it was not tried in a running Breeze. Numbers are findings; "n. p." means the list "Not proven".

| Page | Good | Not good |
|---|---|---|
| `/` dashboard | Widgets open with real links; the alert feed renews itself without taking the focus | Same names and missing headings (n. p.) |
| Header | The organization list has arrow keys; help for shortcuts is a real dialog | Timer window (22); notifications, theme, switcher (n. p.) |
| Menu | Sidebar, drawer and narrow rail: real links, arrow keys, state is told | No way past it (11) |
| Ctrl+K | Arrow keys and Alt+number work | 1 |
| Help and AI chat (dock) | Closed, it is out of the Tab order | 19 |
| `/devices` | The shared list: one Tab stop for the rows, arrow keys, the focus stays after actions | Asset window (16); Undo after removal (9); results not read out (24) |
| `/devices/[id]` | Good: linked profiles, hardware, scripts, connections, files, workloads, system restore, peripherals. Nothing found, only searched: backup, tickets, operator tasks | Details (16); Software and Anomalies (23, 17); IP history, Patches, Compliance, Effective configuration, Management, Boot performance (17); Performance (25); Alerts (14) |
| `/devices/groups` | Groups open with real buttons; there is a way without dragging | Focus after a move, names in the group form (n. p.) |
| `/organizations` | The shared list | 24 |
| `/organizations/[id]` | Tickets and Users; archiving asks in a real dialog | Sites, Contacts, key dates (18); Documents (n. p.) |
| `/sites/[id]` | The tabs of the site have the tab pattern and keep the focus | Nothing of its own; it has 11 and 24 |
| `/discovery` | The list of assets and most of the new map | Forms and errors (n. p.) |
| `/alerts` | Row actions carry the name of the alert | 14; Undo after suppressing (9) |
| `/alerts/[id]` | Actions, names and questions are good | Only 11 and 9 |
| `/alerts/monitors` | The list and the templates | The editor (12); the deploy window (n. p.) |
| `/alerts/delivery` | The search has a name; windows are real dialogs | 21 |
| `/monitoring` | The list of checks; adding a network device | SNMP templates (n. p.) |
| `/tickets` | One Tab stop, arrow keys and letters in the queue; the focus is back on the row after Escape | 2, 7 |
| `/tickets/[id]` | Editing the subject; previous and next | 2, 5, 15; parts and feed (n. p.) |
| `/timesheet` | The best page of the round: the focus goes to the next entry after each step, names say which entry | Nothing of its own; the timer in the header (22) |
| `/scripts` | The list and its row menu | Run (20) |
| `/scripts/[id]` | A missing field in a closed section opens it and gets the focus | 10, 20; leaving the editor (n. p.) |
| `/flows` | The list; switching on asks in a real dialog | Nothing of its own |
| `/flows/[id]` and editor | The record page and its tabs | What is read out after Run now, leaving the editor (n. p.) |
| `/patches` | The lists of patches and rings | The ring editor (4) |
| `/software` | Deployments | 3, 10; Add package (n. p.) |
| `/remote/tools` | New folder in the file browser is a real dialog; Event Log says what it has loaded | 6, 8; terminal, tasks, files (n. p.) |
| `/approvals` | The order and the filters stand in the address; the question for "always allow" gives the focus back | 13 |

Shared parts: `ObjectList`, `Dialog`, `Drawer`, `ActionMenu`, `OverflowTabs`, `RecordPage`, `TimezoneSelect` and `BulkBar` were read in full or in their keyboard parts and are the examples to follow. Their two gaps are 9 and 24.

## Findings

All paths are under `apps/web/src/components/` unless they start with another folder. "Body" means: the focus is on no control at all, so nothing is marked, a screen reader has no current control, and the next key goes to the page. In Chromium the next Tab then goes on near the place of the lost control, not at the top: after the control that was removed or switched off, or at the first control of the content that was replaced (tried on a small page). "Test" means a scratch test that was run and deleted; the values are its output.

### 1. Ctrl+K opens another page than the one that has the focus
- **Where:** the search box of Breeze, on every page. `layout/CommandPalette.tsx`
- **Person:** presses Ctrl+K, types, walks with Tab to the third result and presses Enter. The first result opens, because Enter always opens the row marked with the arrow keys. With the arrow keys a screen reader hears nothing of the marked row, the window has no name, Tab walks out of it to the page behind, and Escape leaves the focus nowhere.
- **Proof:** test: focus on "Devices & Assets", Enter went to `/patches`; no `aria-activedescendant`; Tab went from the window to a button behind it; after Escape the focus was on Body. Lines 1072-1078 (Enter on `window` opens `activeIndex` and prevents the button's own Enter), 1118-1122 (`role="dialog"` without a name, no trap), 1192-1212 (the mark is a CSS class only).
- **Fixed by:** `shared/Dialog.tsx` for name, trap and return of the focus; `shared/TimezoneSelect.tsx` for a search field with a marked row that is read out.
- **Files:** `layout/CommandPalette.tsx`. **Size:** M. Client only.

### 2. After Ctrl+Enter in a ticket, the next letters are commands
- **Where:** `/tickets`, `/tickets/[id]`, and the reply in the dock. `tickets/TicketComposer.tsx`
- **Person:** writes a reply, sends it with Ctrl+Enter and writes on. The text field is switched off while it sends, so the focus falls out of it and does not come back. The next letters go to the page. On the ticket pages `j` goes to the next ticket at once; after a pause of 0.6 seconds `a` assigns the ticket to the person and `e` starts to resolve it. In the dock on other pages only the focus is lost.
- **Proof:** line 460 `disabled={disabled || sending}`; nothing in `send` (289-331) puts the focus back. Chromium: a text field with the focus that is disabled for 100 ms leaves the focus on Body also after it is enabled, and the next `e` was sent to Body. `tickets/useQueueKeyboard.ts` 51-80 listens on `window` and takes keys that come from Body; `lib/keyboard/bareKeyGuard.ts` has the 0.6 seconds, from which `j` and `k` are free. The send waits for the answer of the server (`stores/ticketSessionStore.ts` 401).
- **Fixed by:** `readOnly` with `aria-disabled` while sending, as `shared/ConfirmDialog.tsx` does for its buttons. The field also has no name but its placeholder: give it an `aria-label`.
- **Files:** `tickets/TicketComposer.tsx`. **Size:** S. Client only.

### 3. Deploy on a software card with the keyboard opens two windows
- **Where:** `/software`, the library. `software/SoftwareCatalog.tsx`
- **Person:** walks to Deploy on a card and presses Enter or Space. The details of the package open and the deployment wizard opens over them; with the mouse only the wizard opens. After the wizard, the person stands in a window they did not ask for.
- **Proof:** test: Enter on Deploy gives two dialogs, "TestApp" and "Deploy Software", and the address `#catalog&package=cat-1`; a mouse click gives one. Lines 959-961: the card opens on any Enter that bubbles up. The Edit button stops the key (1060), Deploy (1067-1088) does not.
- **Fixed by:** the name of the package as the one link or button of the card (`shared/list/ListCards.tsx`); the card itself is then no `role="button"` with buttons inside. Smallest step: stop the key on Deploy as on Edit.
- **Files:** `software/SoftwareCatalog.tsx`. **Size:** S. Client only.

### 4. Enter in "add an application" saves the whole update ring, without the application
- **Where:** `/patches`, the editor of a ring. `patches/RingAppRulesSection.tsx`, `patches/UpdateRingForm.tsx`
- **Person:** types the id of a package to block or pin and presses Enter to add it. The ring is saved and the rule is not in it. The person believes that the application is blocked.
- **Proof:** test: name "Ring A", id "Vendor.App", Enter: `onSubmit` ran once, the list of rules had 0 rows and the text was still in the field. The inputs stand inside the `<form>` of `UpdateRingForm.tsx` 531; `RingAppRulesSection.tsx` 213-222 and 290-297 have no key handler.
- **Fixed by:** Enter in these two fields adds (or searches) and prevents the submit, as `devices/DeviceTagsCard.tsx` 130-136 does.
- **Files:** `patches/RingAppRulesSection.tsx`. **Size:** S. Client only.

### 5. The due date of a ticket is saved with the years 2, 20 and 202
- **Where:** `/tickets/[id]`, and the ticket beside the queue. `tickets/TicketDetailsSections.tsx`
- **Person:** types 06/15/2027 into Due date. Each digit of the year is a full date for the browser and is saved at once: five or six saves, and for a moment the ticket is due in the year 2. A person who stops halfway leaves a ticket that is overdue by centuries.
- **Proof:** Chromium: typing `06152027` into a date field that holds a date gives `0002-06-15`, `0020-06-15`, `0202-06-15`, `2027-06-15`. Test: each of these values called the save, the first as `0002-06-15T00:00:00.000Z`. Lines 161-162 save in `onChange`, without a delay. The API takes any date (`packages/shared/src/validators/tickets.ts` 155).
- **Fixed by:** save on blur and Enter, and refuse a year before 2000. `devices/PurchaseDateRow.tsx` saves with Enter or a button and not while typing; the limit for the year is new.
- **Files:** `tickets/TicketDetailsSections.tsx`. **Size:** S. Client only (a limit in the API would be a second guard).

### 6. Registry: the windows are not windows for the keyboard
- **Where:** `/remote/tools`, Registry. `remote/RegistryEditor.tsx`
- **Person:** presses Edit on a value. The editor is drawn over the page, but the focus stays on Edit behind it, Tab goes to Delete of the same value behind it, and Escape does nothing. The fields have no names and the X has none. The keys of the tree cannot be chosen without the mouse.
- **Proof:** test: 0 dialogs; focus on `registry-edit-value`; Tab went to `registry-delete-value`; still open after Escape; 3 fields and 1 button without a name; the row of a key has neither role nor `tabindex`, and its arrow button has no name. Lines 245-262, 426-470.
- **Fixed by:** `shared/Dialog.tsx`, `ConfirmDialog`, `htmlFor`; for the tree plain nested buttons, as the folders in `remote/ScheduledTasks.tsx` 191.
- **Files:** `remote/RegistryEditor.tsx`. **Size:** M. Client only.

### 7. With the letter shortcuts switched off, the ticket queue cannot be walked
- **Where:** `/tickets`. `tickets/useQueueKeyboard.ts`
- **Person:** switched the one-letter shortcuts off in the profile, which people do who use speech input or a screen reader. The queue is one stop for Tab, and now the arrow keys do nothing either. From the list only that one row can be opened; the others only one by one with Previous and Next inside a ticket.
- **Proof:** test on the page with three tickets: shortcuts on, ArrowDown goes from the first row to the second; shortcuts off, the focus stays on the first. Rows have `tabindex` 0, -1, -1. `lib/keyboard/bareKeyGuard.ts` 91-95 refuses every key when the setting is off; `TicketsPage.tsx` 1265 tells the list not to move by itself.
- **Fixed by:** the setting is for letters: let the arrows and Enter through (Home and End do nothing today in either case). The text of the setting speaks of "single-key shortcuts" and not of arrows. `tickets/TicketQueueList.tsx` 64-77 already has the keys for the other case.
- **Files:** `tickets/useQueueKeyboard.ts`, `tickets/TicketsPage.tsx`, `tickets/TicketQueueList.tsx`. **Size:** S. Client only.

### 8. Event log: an event can be opened only with the mouse. Services and processes: the same for the details, and the focus goes when the list is read again
- **Where:** `/remote/tools`, Event Log, Services, Processes. `remote/EventViewer.tsx`, `remote/ServicesManager.tsx`, `remote/ProcessManager.tsx`
- **Person:** wants the full text of an error in the event log; the table shows it cut. No key reaches the row. In Services and Processes a click on the row shows path, command line and more, and there is no button for it. After a refresh the rows are drawn anew and the focus is gone; with Auto Refresh in Processes this can happen every five seconds. The event log has a file export, and no other way to a single event.
- **Proof:** test: event row without `tabindex`, role or control; 30 times Tab never reached it, a click opened a dialog. Service and process rows the same, with the arrow only a picture. Services: the focus on a row button is on Body while it loads. Processes: after an answer in another order the focus is on Body. `EventViewer.tsx` 776-783, 810; `ServicesManager.tsx` 436, 480-493; `ProcessManager.tsx` 420-440 (rows in a fragment without a key).
- **Fixed by:** `shared/list/ListTable.tsx` with the first cell as the button; keep the rows while it reads.
- **Files:** the three named. **Size:** M. Client only.

### 9. Undo runs out while the person has the focus on it
- **Where:** the shared message. Pages: `/devices`, `/devices/[id]` (remove), `/scripts` (delete), the alert pages (suppress), and the editors of quotes and invoices. `shared/Toast.tsx`
- **Person:** removes a device and wants it back. Undo is there for five seconds and stands near the end of the page in the Tab order. Who gets there in time can still lose it: the message goes while the button has the focus, and the focus falls to nothing.
- **Proof:** test: with the focus and the mouse on Undo the message was gone after 5,001 ms, the focus on Body. Lines 138-140: one `setTimeout`, never stopped. `UNDO_MS = 5000` in `devices/useDeviceRemoval.tsx` 29 and `scripts/sendAfterUndo.ts` 1.
- **Fixed by:** stop the time while the focus or the mouse is in the message, keep a message with an action for longer, and give a key that goes to it. **Not in `Toast.tsx` alone:** removing a device and deleting a script or a line of a quote or invoice are sent by a second timer. A message that stays longer than this timer would offer an Undo that is too late. Both must stop together.
- **Files:** `shared/Toast.tsx`, `scripts/sendAfterUndo.ts`, `scripts/ScriptsPage.tsx`, `devices/useDeviceRemoval.tsx`, `billing/quotes/QuoteEditor.tsx`, `billing/InvoiceEditor.tsx`. **Size:** M. Client only.

### 10. "Insert variable" opens a menu that the keyboard cannot enter
- **Where:** `/software` (Add package, versions) and `/scripts` (the editor and its parameters). `software/VariableInput.tsx`, `scripts/TenantVariableMenu.tsx`
- **Person:** opens the menu with Enter. The focus stays on the button, the arrow keys do nothing. Inside the window of a package Tab never comes to the menu, so a variable must be typed from memory.
- **Proof:** test inside a `Dialog`: the menu is open, ArrowDown leaves the focus on the button, 12 times Tab never reached it. `VariableInput.tsx` 289-330 puts the menu beside the dialog in the page, `role="menu"` without keys; `TenantVariableMenu.tsx` 119-160 has the role without keys too (Tab reaches it there).
- **Fixed by:** `shared/ActionMenu.tsx`, or its key handling.
- **Files:** the two named. **Size:** M. Client only.

### 11. No way past the menu, and after a change of page the focus is at the very top
- **Where:** every page with the frame. `layouts/DashboardLayout.astro`
- **Person:** opens a device from a list with Enter. The new page is there, the focus is on nothing, and each Tab goes first through the menu and the header again. There is no "Skip to content" to jump over them.
- **Proof:** `DashboardLayout.astro` has no skip link, and its `<main>` has neither `id` nor `tabindex`; no "skip to content" text exists in `src`. Astro's page change puts the focus back only when it was in a part that stays (menu, header); for anything else it restores nothing (`@astrojs/runtime`, `transitions/swap-functions.js` 222-241, `restoreFocus({ activeElement: null })`).
- **Fixed by:** a skip link as the first control, `id` and `tabIndex={-1}` on `<main>`, and the focus on `<main>` after `astro:page-load` when it is on Body (not when a page has taken it itself, as the back step of `/tickets` does).
- **Files:** `layouts/DashboardLayout.astro`, a new small script in `lib/`, the namespace `common`. **Size:** M. Client only.

### 12. Saving a monitor takes the whole form away
- **Where:** `/alerts/monitors/[id]`. `monitoring/MonitorEditor.tsx`
- **Person:** changes the name and presses Save monitor. The form goes, a spinner without words stands there, the form comes back, and the focus is nowhere; the next Tab is at the start of the form. Only the message "saved" is read out. The result of "Test" is not read out either.
- **Proof:** test: before "Save monitor" had the focus; while it reads again there is no form, the focus is on Body and there are 0 live regions; after it the focus is still on Body. Line 806 reads again, 923-929 replaces everything while `loading`; 1059-1063 the test result has no role.
- **Fixed by:** `useRead` with `ReadRegion` of `shared/states/`, which keep what stands while it reads again; `role="status"` on the result.
- **Files:** `monitoring/MonitorEditor.tsx`. **Size:** S. Client only.

### 13. Every decision in Approvals drops the focus, and all buttons have the same name
- **Where:** `/approvals`. `approvals/ApprovalsInbox.tsx`
- **Person:** approves the first of ten requests with the keyboard. A message says that it was approved, the card goes, and the focus is on nothing: not on the next request. In the list of buttons a screen reader reads "Deny, Approve, Deny, Approve" and does not say for what.
- **Proof:** test with two requests: names "Deny / Approve / Deny / Approve"; while it decides, the pressed button is `disabled`; afterwards the focus is on Body. Lines 2021-2049. The hook that is there for the focus (1423) serves only the window "always allow".
- **Fixed by:** `useListFocus` with `data-focus-row`, as `time/TimesheetPage.tsx` does; `aria-disabled` in place of `disabled`; names as in `alerts/AlertList.tsx` 530 ("Acknowledge: <title>").
- **Files:** `approvals/ApprovalsInbox.tsx`. **Size:** M. Client only.

### 14. After Acknowledge the person has lost the place in the alerts
- **Where:** `/alerts`, and the tab Alerts of a device. `alerts/AlertList.tsx`, `devices/DeviceAlertHistory.tsx`
- **Person:** works through the alerts of the morning with Enter on Ack. The buttons of the row give way to a spinner, and the focus is on nothing after each alert.
- **Proof:** test: before the focus on "Acknowledge: CPU high", while it saves on Body, afterwards still on Body. `AlertList.tsx` 520-522, `DeviceAlertHistory.tsx` 512-514: the buttons are taken out of the page.
- **Fixed by:** leave the buttons, `aria-disabled` while saving; `data-focus-row` with `useListFocus` for the row that changes or goes.
- **Files:** `alerts/AlertList.tsx`; `devices/DeviceAlertHistory.tsx`. **Size:** S. Client only.

### 15. The checklist of a ticket loses the focus with each tick
- **Where:** `/tickets/[id]`. `tickets/TicketChecklistCard.tsx`, `tickets/TicketComposerZone.tsx`
- **Person:** ticks step one with Space and wants step two. The box is switched off while it saves, and the focus is gone: a second Space does not take the tick back, and nothing marks where the person is. The boxes carry the name of the step, the buttons beside them read only "Move up, Move down, Edit, Delete". Who then sets the ticket to Resolved with open steps gets a question in the page that is not read out.
- **Proof:** test with two steps: while it saves 9 controls are disabled, the pressed box too (line 499); after Edit the focus is on Body; names as quoted. In Chromium a control that is disabled loses the focus for good (see 2). The question: `TicketComposerZone.tsx` 336-365, a plain `div` without a role; `TicketWorkbench.tsx` 669-676 does not move the focus to it.
- **Fixed by:** `aria-disabled`, `shared/record/useFocusAfterAction.ts`, names with the label of the step; `ConfirmDialog` for the question.
- **Files:** the two named. **Size:** M. Client only.

### 16. Changing a device by keyboard: fields without a name, the focus gone after each change
- **Where:** `/devices/[id]` Details, and the window for an asset added by hand on `/devices`. `devices/DeviceInfoTab.tsx`, `devices/DeviceFunctionField.tsx`, `devices/ManualAssetModal.tsx`
- **Person:** presses the pencil at a field of the device. A screen reader says "Edit" for every custom field and then "edit, blank" in the field. After Cancel or Save the focus is nowhere. In the window for an asset none of the fields says its name: thirteen times "edit" or "combo box".
- **Proof:** test for Details: the pencils of two custom fields are both "Edit" from the `title`; the open field has no name; after Cancel the focus is on Body. Test for the asset window: 13 of 13 fields without a name. `DeviceInfoTab.tsx` 868-925, 1003-1040, 1683-1722; `DeviceFunctionField.tsx` 141-178; `ManualAssetModal.tsx` 388-590: each `<label>` stands beside its field without `htmlFor`.
- **Fixed by:** `devices/PurchaseDateRow.tsx` for the names (it loses the focus too and goes with this work); `htmlFor` and `id`; `shared/record/useFocusAfterAction.ts`.
- **Files:** the three named and `devices/PurchaseDateRow.tsx`, the namespace `devices`. **Size:** M. Client only.

### 17. Filters and Refresh on the tabs of a device take the whole tab away
- **Where:** `/devices/[id]`, tabs IP history, Anomalies, Software, Patches, Compliance, Effective configuration, Management, Boot performance.
- **Person:** ticks "Active only" on IP history. The tab is replaced by a spinner, the filters come back, and the focus is on nothing. The status filter of Anomalies does the same, and Refresh does it on all eight tabs.
- **Proof:** test for IP history: after the tick no controls are there and the focus is on Body, and it is still there when the answer has come. The same `if (loading) return <spinner>` after the same `setLoading(true)` from a control inside the tab: `DeviceIpHistoryTab.tsx` 356; `DeviceAnomaliesPanel.tsx` 91, 187; `DeviceSoftwareInventory.tsx` 196, 444; `DevicePatchStatusTab.tsx` 1019, 1572, 1589; `DeviceComplianceTab.tsx` 63, 104; `DeviceEffectiveConfigTab.tsx` 499, 522; `DeviceManagementTab.tsx` 159, 182; `DeviceBootPerformanceTab.tsx` 130, 358.
- **Fixed by:** `useRead` with `ReadRegion` of `shared/states/`, which keep the last content while it reads again.
- **Files:** the eight named in `devices/`. **Size:** M. Client only.

### 18. Organization: after deleting a site, a key date or editing a contact the focus is gone
- **Where:** `/organizations/[id]`, tabs Sites, Contacts and Overview (key dates). `settings/useSiteCrud.ts`, `organizations/record/OrgSitesTab.tsx`, `settings/ContactsCard.tsx`, `organizations/record/OrgKeyDatesCard.tsx`
- **Person:** deletes a site: the list is replaced by a spinner and the focus is nowhere. Presses Edit at a contact: the form opens above the list, out of sight, and the focus stays on Edit, so it seems that nothing happened. The buttons of the contacts all read "Confirm, Edit, Delete", those of the dates "Edit key date, Delete".
- **Proof:** tests: site: while it reads again there are no rows, and after the answer the focus is on Body. Contact: after Edit the focus is on `org-contacts-edit-c-alan`, the form stands before it in the page and has no role; after Cancel it is on Body. Date: after the confirmed delete on Body. Names as quoted.
- **Fixed by:** keep the list while it reads (`ObjectList` does); the contact form in a `Drawer`; `useListFocus`; names with the object.
- **Files:** the four named, the namespace `settings`. **Size:** M. Client only.

### 19. Help and the AI chat open without the keyboard
- **Where:** the dock on every page. `layout/DockShell.tsx`, `ai/AiChatSidebar.tsx`, `ai/AiModelPicker.tsx`, `ai/AiErrorBanner.tsx`
- **Person:** opens the chat from the header. The button says that it is pressed, and the focus stays in the header; the chat is at the end of the Tab order. Close leaves the focus inside the closed panel. The model cannot be chosen without the mouse, and an answer that failed is not read out.
- **Proof:** test: after opening the focus is on the opener; the panel has neither role nor name; after Close the focus is inside the part that is `inert`. Model list: ArrowDown and Enter choose nothing, Tab skips the options, Escape does not close it; `AiModelPicker.tsx` 52-69 has `onClick` only. `AiErrorBanner.tsx` 45-52 has no role; the back button in `AiChatSidebar.tsx` 476-481 has no name.
- **Fixed by:** a name and `role="complementary"` for the panel, the focus to its first field on opening and back on closing (`DockShell.tsx` `dismiss` does the second already, but the X does not use it; the chat has a request for the focus in `stores/aiStore.ts` that the header does not use); a `<select>` like the one for effort beside it, or `ActionMenu`; `role="alert"`.
- **Files:** the four named, the namespace `ai`. **Size:** M. Client only.

### 20. Scripts: an empty script does not save and does not say so; the question before a run is not heard
- **Where:** `/scripts/[id]`, `/scripts/new` and the window Run. `scripts/ScriptForm.tsx`, `scripts/ScriptExecutionModal.tsx`
- **Person:** saves a script without text. Nothing is read out, the focus stays on Save, and the message stands far up under the editor. In Run, Execute turns into Confirm Execute; that the script will run as System on so many devices stands in a box that is not read out, and so does the result. The button for the AI panel, Ctrl+Shift+I, does not work on Windows and Linux, because with Shift the key is `I` and the code asks for `i`.
- **Proof:** test: 0 saves, focus on "Save script", "Script content is required" without a role, the editor was not focused. Test of Run: the question is in no live region and not tied to the button; after the run the sentence "All selected devices were admitted and queued." is in no live region; 1 button and 2 selects without a name. `ScriptForm.tsx` 440, 541-560, 922; `ScriptExecutionModal.tsx` 749-756, 1066-1074, 1145-1190.
- **Fixed by:** `role="alert"` and the focus to the editor; `role="status"` for question and result; names.
- **Files:** the two named, the namespace `scripts`. **Size:** M. Client only.

### 21. Notification channels: the error of the form is not heard, the bins have no name
- **Where:** `/alerts/delivery`. `alerts/NotificationChannelForm.tsx`, `alerts/NotificationChannelList.tsx`, `alerts/delivery/RoutingSection.tsx`, `alerts/delivery/EscalationPoliciesSection.tsx`
- **Person:** saves an email channel without an address. Nothing is read out and the focus stays on Save, so it seems that nothing happened. The button that removes an address says only "button". In the lists each row reads "Test, Edit channel, Delete channel" or "Edit, Delete".
- **Proof:** test: the error text has no role, 0 live regions, 0 fields with `aria-invalid`, the focus on Save; the address field has only its placeholder; with two addresses 2 buttons without a name. Lines 388-401, 405-407, 679-685, 781-787. Lists: `NotificationChannelList.tsx` 424-459, `RoutingSection.tsx` 174-175, `EscalationPoliciesSection.tsx` 106-107.
- **Fixed by:** `role="alert"` and `aria-describedby`, focus on the first wrong field; names with the object as in `alerts/AlertList.tsx` 530.
- **Files:** the four named, the namespace `alerts`. **Size:** M. Client only.

### 22. The window "Stop timer" goes while the person types
- **Where:** the header, every page with a running timer. `time/TimerWidget.tsx`
- **Person:** writes what the time was for. In the background the timer is read again; if this one read fails, the whole window goes with the text, and the next letters go to the page.
- **Proof:** test: one failed read, and the text field is gone and the focus on Body. Line 40 `.catch(() => setTimer(null))`, line 87 `if (!timer) return null`.
- **Fixed by:** keep the last timer when a read fails; only an answer "no timer" removes it.
- **Files:** `time/TimerWidget.tsx`. **Size:** S. Client only.

### 23. Buttons in the rows of a device do not say what they are for
- **Where:** `/devices/[id]`, tabs Software and Anomalies. `devices/DeviceSoftwareInventory.tsx`, `devices/AnomalyEpisodeCard.tsx`
- **Person:** jumps from button to button with the screen reader and hears "Update, Uninstall, Update, Uninstall" a hundred times. To know which program Uninstall removes, the person leaves the button and reads back through the row.
- **Proof:** `DeviceSoftwareInventory.tsx` 672-707: the text is only `actions.update` and `actions.uninstall`, no `aria-label`; the `title` has no name of the program either. `AnomalyEpisodeCard.tsx` 172-190: the same for "Dismiss for 7 days", "Resolve", "Promote to alert".
- **Fixed by:** a name with the object, as `devices/DeviceAlertHistory.tsx` 521 and `alerts/AlertList.tsx` 530.
- **Files:** the two named, the namespace `devices`. **Size:** S. Client only.

### 24. Shared parts that say too little: the question before a dangerous step, and the result of a list
- **Where:** `shared/ConfirmDialog.tsx` (every page that deletes or confirms something) and `shared/list/ObjectList.tsx` (among others `/devices`, `/organizations`, and the lists of sites, monitors and flows; not `/alerts`).
- **Person:** presses Delete. The screen reader says the title and "Cancel, button"; that the step cannot be undone, or that five devices are still there, is not said. In a list the person goes to another page or changes a filter, and hears neither "51-100 of 120" nor that nothing was found. That it loads or failed is read out.
- **Proof:** test: the dialog has `aria-describedby` null and the focus on Cancel. Test of `ObjectList`: after an answer with no rows the "empty" state is on the page and the only live region holds "". `ObjectList.tsx` 890-892: this region carries only the selection.
- **Fixed by:** `aria-describedby` from the dialog to its message; the range or the "nothing found" sentence in the live region that is already there.
- **Files:** `shared/ConfirmDialog.tsx`, `shared/Dialog.tsx` (a prop), `shared/list/ObjectList.tsx`, the namespace `common`. **Size:** S. Client only.

### 25. Which processes used the processor: only a click on the chart answers it
- **Where:** `/devices/[id]`, Performance. `devices/DevicePerformanceGraphs.tsx`
- **Person:** sees a peak and wants the processes of that moment. Only a click on the line opens the table. The arrow keys move the mark in the chart, but Enter does not open anything.
- **Proof:** lines 295, 349 and 430: `onClick={handleChartClick}` is the only way to `setDrilldownAt`, which shows `ProcessDrilldownPanel` (513-515). The chart library uses Enter only to show or hide its own mark (`recharts` 3.9.2, `state/keyboardEventsMiddleware.js`, 52-63).
- **Fixed by:** a field "Processes at" with the moments of the chart and a button, above the chart.
- **Files:** `devices/DevicePerformanceGraphs.tsx`, the namespace `devices`. **Size:** S. Client only.

### What the reviewer changed
One reviewer read all 25 against the code. None was refuted, so none was taken out; 14 were corrected, and the corrections are in the text above. The larger ones: the Undo needs more than the shared message; a lost focus does not send the next Tab to the top of the page; the letters after Ctrl+Enter act only after a short pause (except `j`); `/alerts` does not use the shared list. The order was changed after that.

## Packages
No file is in two packages. Each package owns the text files (`locales/*/<name>.json`) that it names. Packages can run side by side; A first is best, because B to J can then use its parts.

| Package | Findings | Files | Text files | Size |
|---|---|---|---|---|
| A. Frame and shared parts | 9, 11, 24 | `layouts/DashboardLayout.astro`, a new script in `lib/`, `shared/Toast.tsx`, `shared/Dialog.tsx`, `shared/ConfirmDialog.tsx`, `shared/list/ObjectList.tsx`, `scripts/sendAfterUndo.ts`, `scripts/ScriptsPage.tsx`, `devices/useDeviceRemoval.tsx`, `billing/quotes/QuoteEditor.tsx`, `billing/InvoiceEditor.tsx` | `common` | L |
| B. Search, chat, help, timer | 1, 19, 22 | `layout/CommandPalette.tsx`, `layout/DockShell.tsx`, `ai/AiChatSidebar.tsx`, `ai/AiModelPicker.tsx`, `ai/AiErrorBanner.tsx`, `time/TimerWidget.tsx` | `ai` | M |
| C. Tickets | 2, 5, 7, 15 | `tickets/TicketComposer.tsx`, `tickets/useQueueKeyboard.ts`, `tickets/TicketsPage.tsx`, `tickets/TicketQueueList.tsx`, `tickets/TicketChecklistCard.tsx`, `tickets/TicketComposerZone.tsx`, `tickets/TicketDetailsSections.tsx` | `tickets`, `checklists` | M |
| D. Approvals | 13 | `approvals/ApprovalsInbox.tsx` | `approvals` | M |
| E. Alerts and monitors | 12, 14, 21 | `monitoring/MonitorEditor.tsx`, `alerts/AlertList.tsx`, `devices/DeviceAlertHistory.tsx`, `alerts/NotificationChannelForm.tsx`, `alerts/NotificationChannelList.tsx`, `alerts/delivery/RoutingSection.tsx`, `alerts/delivery/EscalationPoliciesSection.tsx` | `alerts`, `monitoring` | M |
| F. The device record | 16, 17, 23, 25 | `devices/DeviceInfoTab.tsx`, `DeviceFunctionField.tsx`, `ManualAssetModal.tsx`, `DeviceIpHistoryTab.tsx`, `DeviceAnomaliesPanel.tsx`, `AnomalyEpisodeCard.tsx`, `DeviceSoftwareInventory.tsx`, `DevicePatchStatusTab.tsx`, `DeviceComplianceTab.tsx`, `DeviceEffectiveConfigTab.tsx`, `DeviceManagementTab.tsx`, `DeviceBootPerformanceTab.tsx`, `DevicePerformanceGraphs.tsx`, `PurchaseDateRow.tsx` | `devices` | L |
| G. Software, rings, variables | 3, 4, 10 | `software/SoftwareCatalog.tsx`, `software/VariableInput.tsx`, `scripts/TenantVariableMenu.tsx`, `patches/RingAppRulesSection.tsx` | none | M |
| H. Remote tools | 6, 8 | `remote/EventViewer.tsx`, `remote/ServicesManager.tsx`, `remote/ProcessManager.tsx`, `remote/RegistryEditor.tsx` | `remote` | L |
| I. Scripts | 20 | `scripts/ScriptForm.tsx`, `scripts/ScriptExecutionModal.tsx` | `scripts` | M |
| J. Organizations | 18 | `settings/useSiteCrud.ts`, `organizations/record/OrgSitesTab.tsx`, `settings/ContactsCard.tsx`, `organizations/record/OrgKeyDatesCard.tsx` | `settings` | M |

If one person has one day: 2, 3, 4, 5, 7 and 22 are small and each takes a daily trap away.

## Not proven
Seen while reading the code, by a helper or by me, and not checked with a test. Each needs a look before somebody builds.
- **Terminal** (`remote/RemoteTerminal.tsx` 249-280, 494, 574): the page does not say how to leave the terminal with the keyboard, the terminal library's mode for screen readers is not switched on, and a connection that comes back takes the focus.
- **Code editors** (`scripts/ScriptForm.tsx` 876, `flows/editor/FlowDocumentTab.tsx` 163): the page does not say how to leave the editor with Tab.
- **Other tools**: Scheduled Tasks and the File Browser replace their rows while they read (`ScheduledTasks.tsx` 864, `FileManager.tsx` 1385), and transfers of files end without a word (`FileManager.tsx` 1504-1595).
- **Tabs that show the open one only by colour**: `remote/RemoteToolsPage.tsx` 1148-1165, `software/SoftwareCatalog.tsx` 806-823.
- **Add package** (`software/PackageManagerPicker.tsx` 423-443): Enter in "Package ID" may save the whole package, as in finding 4.
- **Notifications** (`layout/NotificationCenter.tsx` 699-731, 805, 821-832): every row has "Mark read"; unread is a dot; "Clear all" replaces itself.
- **Theme and density** (`layout/Header.tsx` 541-571): the chosen one is a tick without words.
- **Organization switcher** (`layout/OrgSwitcher.tsx` 234): where the focus is after a choice.
- **First tour** (`onboarding/OnboardingTour.tsx`): Escape does not close it, and it has no role (test); how often a person meets it was not checked.
- **Dashboard**: the same button names in the card of the groups (`DashboardGroupsCard.tsx` 126-131, 204-214); cards without a heading.
- **Device groups** (`/devices/groups`): moving a device by mouse has another way, but where the focus goes after it was not seen. Script picker and group form: fields without names.
- **Monitors**: selects without names in the deploy window (`monitoring/DeployMonitorDialog.tsx` 391, 424, 446, 463).
- **SNMP template editor** (`snmp/SNMPTemplateEditor.tsx` 715 and on): labels not tied to their fields, errors silent.
- **Discovery**: form errors silent (`discovery/DiscoveryProfileForm.tsx` 373-384), labels not tied (`NetworkBaselinesPanel.tsx` 457-510), errors of a network change silent in its window (`NetworkChangeDetailModal.tsx` 162).
- **Organization documents** (`organizations/record/OrgDocumentsTab.tsx` 314): the box "visible in the portal" has the same name in each row.
- **Ticket parts and feed**: same names (`TicketPartsCard.tsx` 401-415, `TicketFeed.tsx` 332-350), new replies are not read out.
- **Flow editor**: after Run now and in the editor's list of problems, what is read out.
- **Selects that save on every arrow key** (status, priority and others): not tried in Windows, where this matters.

## Decisions for the owner
1. **How long an Undo lives.** Recommendation: messages with a button stay until they are closed or 20 seconds have passed, and the time stands still while the focus or the mouse is on them. Other messages stay at five seconds. The request that waits for Undo must wait as long as the message.
2. **Where the focus goes after a change of page (11).** Recommendation: to `<main>`, not to the heading, so that the first Tab reaches the first control of the page and the scroll position stays.
3. **What "letter shortcuts off" covers (7).** Recommendation: letters, digits and signs only; arrows and Enter always work.
4. **The card in the software library (3).** Recommendation: the name is the button and the card is only a surface for the mouse. The small step (Deploy stops the key) is enough for 1.0.
5. **Processes of a moment (25).** Recommendation: a field with the moments and a button, for everybody, and no special key in the chart.
6. **Due date (5).** Recommendation: save on leaving the field, and a lower limit for the year in the API too.
7. **A check in CI** for buttons without a name and fields without a label. Recommendation: yes, with a list of what exists today that may only become shorter.
8. **This branch has two commits**, the first version and this one, because the brief asks for a first push and for one commit, and a pushed branch is not rewritten without a question. Only `HANDOFF.md` is in them.

## What I did not look at
- No running Breeze: no stack, no real data, no real screen reader (NVDA, JAWS, VoiceOver), no phone. Proofs are component tests in jsdom, small pages in Chromium for the focus, and code.
- Visible focus and contrast: only classes in the code, nothing on a screen.
- Device tabs without a verdict: the map of the network, tabs of extensions. Backup, Tickets and Operator tasks were only searched, not read in full.
- Parts not opened: Start chat, Isolate, recovery keys, EDR section, map explorer of a device; the ticket conversation in the dock, plan review card, alert windows of the header; ticket budget card, page for a new ticket, cards for plans and script proposals in Approvals; import previews of Discovery; held patches, deployment review, built-in package details.
- `/scripts/[id]` and `/flows/[id]`: the run history of a script and the versions of a flow were read, not tried.
- Everything behind a flag that is off.
