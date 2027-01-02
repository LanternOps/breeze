## State

Finished. The web app on a tablet, with fingers, read at `origin/fix/shared-parts-joined-69` (82465f199d). No product code is changed on any branch.

`W/` is `apps/web/src/components/`, `L/` is `apps/web/src/`, `R/` is `packages/remote-desktop-ui/src/`.

## In short

- The app can be used on a tablet. No page except `/backup` is wider than the screen, and on the 69 addresses opened no control is there only on hover. Most windows, menus and forms survive turning.
- Five things stop or badly slow down a person: the "Add filter" panel opens out of sight (1), the remote desktop has no scroll, drag or right click for fingers (2), the quote and invoice editors leave a strip of 32 to 64 px above the screen keyboard in landscape (3), the field of the docked chat is out of sight there (4), and three lists can be put in order only by a drag or an arrow key (5).
- The common cause is that the phone layout ends at 640 px. A tablet gets the mouse layout, and finger rules exist only where somebody wrote them by hand.
- Repairs were tried in a scratch copy for faults 1, 3, 4, 6, 7, 8 and 9. Each one that was looked at did what it should; what was only added and not looked at is named there.

## How it was looked at

- Built web app with the made-up API of `e2e-tests/narrow-windows`; Chromium, `hasTouch`, `isMobile`, 820 by 1180 (portrait) and 1180 by 820 (landscape). 69 addresses in both directions, then by hand with taps, long presses and finger moves. Names of ordinary length were used for the numbers on tables.
- The screen keyboard is played by a window of half the height (590 and 410 px), as ordered. **This is stricter than some real browsers:** some keep the page layout and move the picture to the focused field instead. Faults 3, 4, 10 and 11 therefore need one look on a real tablet. They are sure for a window of that height, for example two apps one above the other.
- **WebKit was not run.** Its download is refused on this machine. Nothing here is proven for Safari on a tablet.
- "Sure" = seen in the browser. "Likely" = read in the code, with a part of it seen. "Open" = needs a real device.

## Faults, the worst for a person's day first

### 1. Panels tied to the right edge of their button open out of the page

- **Where:** `W/shared/filter/AddFilter.tsx:84` (`absolute right-0 … w-80`), `W/devices/DeviceGroupMenu.tsx:278` (the same).
- **See it:** portrait, `/devices`, `/patches`, `/alerts`, `/tickets`, `/scripts` or `/organizations`; landscape, `/tickets`. Tap "Add filter". The panel is 320 px wide and starts at -134 px, so 198 px of it lie behind the side rail: the search field and the start of the field names cannot be reached. In landscape on `/tickets` it is also 198 px. "Groups" on `/devices` in portrait loses 111 px.
- **Today's way round:** "Advanced" opens correctly.
- **How sure:** sure.
- **Repair, tried:** measure the button when the panel opens and on resize, and open to the right when the left has no room. `W/shared/ActionMenu.tsx:150` already measures this way. All seven places then lie inside the page; the invoice list, where the left has room, is unchanged.

```tsx
const [fromLeft, setFromLeft] = useState(false);
useLayoutEffect(() => {
  if (!open) return;
  const place = () => {
    const button = trigger.current;
    if (!button) return;
    const contentLeft = button.closest('main')?.getBoundingClientRect().left ?? 0;
    setFromLeft(button.getBoundingClientRect().right - 320 < contentLeft);
  };
  place();
  window.addEventListener('resize', place);
  return () => window.removeEventListener('resize', place);
}, [open]);
// class: `absolute ${fromLeft ? 'left-0' : 'right-0'} top-full …`
```

### 2. Remote desktop: fingers can only make a left click

- **Where:** `R/components/DesktopViewer.tsx:3961-3971`. The picture listens to mouse events, and to `wheel` at 2875. There is no touch handling and no `touch-action` in the package or in the web app.
- **What follows:** no scrolling on the remote computer, no dragging of a window or a selection, no right click, no double click other than two quick taps. A long press arrives as a left click.
- **See it:** a video element with the same listeners in Chromium: a tap gives `mousemove, mousedown, mouseup`; a finger moved over it gives nothing; a press of one second gives the same left click as a tap.
- **Other way today:** none for scroll, drag and right click. "Send keys" in the bar covers some key combinations.
- **Keyboard:** the default mode "Type what I see" puts the focus into a hidden text field on a tap (`R/components/DesktopViewer.tsx:654`, `R/components/ImeCaptureInput.tsx`), so a screen keyboard should come. With an agent that cannot take typed text, or in "Physical keys", the focus goes to the video and no screen keyboard can come. No button calls the keyboard or puts it away.
- **The bar:** reasons for blocked controls stand only in `title` (`R/components/ViewerToolbar.tsx:775`, `R/components/KeyboardModeControl.tsx:58,79`), which a finger cannot read.
- **How sure:** likely. The listeners were proven on a bare page, not in a running session. The pages before the session (connect, could not connect) were seen and are fine.
- **Repair, not tried:** pointer events for `pointerType === 'touch'` with `touch-action: none` on the picture: a tap is a click, a long press a right click, two fingers scroll, press and move a drag. Add a keyboard button in the bar. This is a day's work, not a small repair.

### 3. Quote and invoice editors: the fixed head and the fixed total eat the room above the keyboard

- **Where:** `W/shared/record/RecordPage.tsx:204` (head, `sticky -top-4`, released only below 640 px wide), `W/billing/InvoiceEditor.tsx:1145` and `W/billing/quotes/QuoteEditor.tsx:3479` (total, `sticky bottom-2`).
- **See it:** open a draft, tap a line field, window half as high. Landscape (410 px): on a quote the head ends at 304 and the total starts at 336, so **32 px** remain for the work; on an invoice 268 to 336, **68 px**. Portrait (590 px): the quote head alone is 286 px high. In one run the name field of a new invoice line lay wholly under the total bar.
- **How sure:** sure for that height; open on a real keyboard (see above).
- **Repair, tried:** `[@media(max-height:600px)]:static` on the head and on the invoice total. The head then scrolls away and the bar stands at the end of the page. On the quote editor only the head was tried, and the room grows from 32 to about 270 px. Its bottom stack also holds the bar for chosen lines, so there only the total should be released.

### 4. Docked chat: the text field is below the edge in landscape

- **Where:** `W/ai/AiChatMessages.tsx:537`. The empty chat is a centred box that cannot shrink or scroll, so it pushes the text field down.
- **See it:** landscape, open the assistant from the top bar, window half as high: the field is at 536 to 568 in a window of 410. Portrait just fits. On a page with a long context line it is cut in portrait too (573 to 605 of 590).
- **How sure:** sure for that height; a chat that already has messages scrolls correctly by its code.
- **Repair, tried:** `min-h-0 overflow-y-auto` and `justify-center-safe` instead of `justify-center`. The field is then at 357 to 389 of 410.

### 5. Order that can be changed only by a drag or an arrow key

| List | Where | Ways today |
|---|---|---|
| Compliance rules in a policy | `W/configurationPolicies/featureTabs/ComplianceTab.tsx:768-777` | drag only, no key either |
| Ticket routing rules | `W/settings/TicketRoutingTab.tsx:239`, keys at 270 | drag, arrow keys |
| Organizations board | `W/organizations/board/boardColumns.tsx:58-84` | drag, arrow keys |

- **See it:** a finger moved over the handle on the organizations board changes nothing. A screen keyboard has no arrow keys on most tablets.
- **How sure:** sure that no button exists; the two settings lists were read in the code, not tried by hand. Whether a long press starts a browser drag on a real tablet is open: the test browser cannot show it.
- **Repair, not tried:** "Move up" and "Move down", as the quote lines, `W/devices/StaticGroupMembers.tsx` and the ticket status settings already have. The functions exist for two of them (`moveStep` with `reorder`, and `onMove`).
- **Next to it:** the lines of a draft **invoice** cannot be put in another order at all, by mouse neither (`W/billing/InvoiceEditor.tsx`). That is a missing function, not a tablet fault, and needs a decision.

### 6. Files on a device: the box that selects a file cannot be seen

- **Where:** `W/remote/FileManager.tsx:1441` (`opacity-0 … group-hover:opacity-100`). The same in `W/workspace/WorkspaceTab.tsx:172` and `:187`, where the menu and the close sign of a tab that is not active are invisible.
- **See it:** `/remote/files/:id`. The boxes of all rows have opacity 0. Only the box in the head is visible, and it takes all. Folders open with one tap, which is right.
- **Way round:** tapping a file row selects it, but a second tap on another row replaces the choice, so **several files cannot be chosen without the invisible boxes**, and a folder row opens instead of being selected. A long press opens the file menu in Chromium; Safari on a tablet is known not to send that event, which was not tested.
- **How sure:** sure for the files; likely for the tabs (code only).
- **Repair, tried:** add `[@media(hover:none)]:opacity-100`. The boxes are then visible. In the tabs the same class was added, but not looked at.

### 7. The help sign shows nothing at the first tap

- **Where:** `W/shared/HelpTooltip.tsx:84-88`. A tap makes the browser send "mouse enter" and "focus", both open the text, and the click that follows closes it. More than ten files use it. The sign is also only 18 px wide.
- **See it:** device overview, tap a "?": nothing; second tap: text; third: nothing.
- **How sure:** sure in Chromium.
- **Repair, tried:** remember in `onPointerDown` that it was a touch, and let "mouse enter" and "focus" do nothing then; the click clears the mark. Taps then give text, nothing, text, nothing. Its tests pass.

### 8. Shared small controls lie side by side

The repair belongs in the shared parts, not in the pages. Only one place per row is needed, and `pointer-coarse:` is the rule the app already uses elsewhere.

| Control | Size, distance | Where |
|---|---|---|
| Filter chips, "Add filter", "Advanced" | 24 px high, 6 px | `W/shared/filter/ChipStrip.tsx:169`, `AddFilter.tsx:72`, `FilterBar.tsx:194` |
| Sign that removes a set filter | 24 by 24 px | `W/shared/filter/ActiveChips.tsx:52` |
| Pin beside a page name | 28 by 28 px, no distance to the 30 px row | `W/layout/Sidebar.tsx:1489` |
| Row menu and the button beside it | 32 px, 4 px | `W/shared/list/RowActions.tsx:51` |
| Pager | 36 px, 4 px | `W/shared/list/ListPager.tsx:51` |
| Quote: drag sign and menu of a section, of a line | 24 and 28 px | `W/billing/quotes/QuoteEditor.tsx:3013,3030`, `QuoteLineRows.tsx:1426,1454` |
| Order sign of the organizations board | 24 by 24 px | `W/organizations/board/boardColumns.tsx:80` |

- The worst pair is the pin: a finger that wants "Patches" in the side bar can unpin it instead.
- **How sure:** sure (measured). That people hit the wrong one is a judgement.
- **Repair, tried for the filter bar:** `pointer-coarse:min-h-10`; "Add filter" grows from 24 to 40 px and the bar keeps its shape.
- **Wording:** "Point to a page below to pin it." (`L/locales/en/common.json:1033`, used at `W/layout/Sidebar.tsx:1569`) makes no sense without a mouse.

### 9. An open menu stays where its button was when the tablet is turned

- **Where:** `W/shared/ActionMenu.tsx:172-178`. The menu is placed on `resize`, but the side bar changes its width after that.
- **See it:** device page, open "Power", turn. To landscape: button at 964 to 1087, menu at 549 to 895. To portrait: button at 113 to 236, menu at 305 to 651. It still works, but hangs in the air.
- The row menu on `/tickets` turned correctly.
- **How sure:** sure.
- **Repair, tried:** also watch `<main>` with a `ResizeObserver` that calls `place`. The edges then agree in both directions.

### 10. Script window: one row of scripts above the keyboard

- **Where:** `W/devices/ScriptPickerModal.tsx:534` (`max-h-[80vh] overflow-hidden`, fixed head and foot).
- **See it:** landscape, device, "Run script", tap the search field, half height. About 60 px of list remain, one row. Each row runs its script at a tap, as with a mouse (653).
- **How sure:** sure for that height; open on a real keyboard.
- **Repair, not tried:** below 600 px of height let the whole window scroll, as the other dialogs do.

### 11. Script editor: higher than the screen that is left

- **Where:** `W/scripts/ScriptForm.tsx:1028` (`height="600px"`).
- **See it:** the editor is 600 px high in a window of 590 or 410. A finger on it scrolls the script, not the page, so the way to the fields below leads along the narrow edge. Its hint on leaving with Tab (`L/locales/en/scripts.json:999`) names keys that a screen keyboard lacks; a tap elsewhere leaves the editor as well.
- **How sure:** likely; whether the writing mark stays in view is open.
- **Repair, not tried:** `height="min(600px, 60dvh)"`.

### 12. Tables that hide columns without a sign

The shared lists turn into cards below 640 px, so a tablet always gets the table. The row menu stays in view, which is good. But nothing shows that there is more to the side. Hidden width with ordinary names, portrait / landscape:

| List | px | List | px |
|---|---|---|---|
| Backup health | 837 / 669 | `/pam` | 334 / 166 |
| Patches | 691 / 523 | Scripts | 320 / 152 |
| Devices | 573 / 405 | Sites | 250 / 82 |
| Alerts | 394 / 226 | Config policies | 243 / 75 |
| Users | 384 / 216 | Invoices | 215 / 47 |
| Custom fields | 383 / 215 | Jobs, quotes, contracts | 92 to 150 / 0 |

- **For a day's work the invoices matter most:** in portrait the balance and the status are the hidden part.
- **Where:** `W/shared/ResponsiveTable.tsx:47,52`, `W/shared/list/ListTable.tsx:105`.
- **Worse, outside the shared list:** the last column with its buttons is not held in view in the software table of a device (`W/devices/DeviceSoftwareInventory.tsx:589`) and in its patch tables (`W/devices/DevicePatchStatusTab.tsx:1843`). With 50-letter names the buttons lie 428 to 1096 px outside in portrait.
- **The other way round:** the organizations board fits, but its rows are 311 px high in portrait. Cards would be better there.
- **How sure:** sure for the widths. The two device tables were measured only with very long names.
- **Decision:** keep the table, show a shadow at the cut edge, and choose the columns for 640 to 1024 px by their use. Cards for everybody below 1024 px would take the comparison away from the technician.
- **Repair, not tried:** the shadow in `ResponsiveTable`, the held last column in the two device tables.

### 13. The terminal has no Ctrl, Tab, Esc or arrows

- **Where:** `W/remote/RemoteTerminal.tsx`. A tap focuses the terminal (1101), and no row of keys is offered.
- **What follows:** with a screen keyboard a running command cannot be stopped, a name cannot be completed and the last command cannot be called back.
- **Also:** in portrait the last tab, "File Browser", is cut at the edge of the tab strip without a sign, and an error message covers the lower part of the terminal. The page is `100vh` high (`L/pages/remote/terminal/[deviceId].astro:20`), which ignores the browser's own bars; `dvh` does not.
- **How sure:** sure that the keys are missing in the app; a live terminal was not reached.
- **Repair, not tried:** a row of six keys for `pointer: coarse` that writes the same characters into the session.

### 14. Small things

- **Reason only in `title`:** "Connect" on a device row is grey because "Device is offline" (`W/remote/ConnectDesktopButton.tsx:1471,1504,1553`). A finger never sees the reason. Sure. Repair: keep the button pressable with `aria-disabled` and say the reason in a message.
- **Message over the total:** a failed save on a draft invoice puts the message over the tax amount in the lower right for its time (`W/shared/Toast.tsx:405`). The quote editor already lifts its messages with `useToastRailOffset()`, but that rule works only from 1024 px on. Sure, minor.
- **Text below 12 px:** small signs and counts of 10 and 11 px, against the 12 px floor in `DESIGN.md`. Most of them in `W/ai/WispConcernsPanel.tsx`, `W/configurationPolicies/featureTabs/BackupTab.tsx`, `W/devices/DevicePatchStatusTab.tsx`, `W/devices/DeviceEventLogViewer.tsx`, `W/alerts/AlertsSummary.tsx`, and the rule `chart-legend-xs` in `L/styles/globals.css:33212`. Sure.
- **`/backup` in landscape** is 142 px wider than its page with 50-letter names. This one is already on the list of known pages of the narrow-window check.

## Is there another way?

| Needs a mouse or a special key | Other way |
|---|---|
| Drag a quote line or section | yes, menu with "move" |
| Drag a device into another static group | yes, "Move" menu |
| Order of columns in a list | yes, buttons in the column choice |
| Order of compliance rules, routing rules, organizations | **no** (5) |
| Double click on a folder | yes, one tap opens it |
| Double click on a registry value | yes, an edit button (28 px) |
| Double click to rename a workspace tab | yes, in its menu, which is invisible on tabs that are not active (6) |
| Right click on a file | the bar above the list, once a file is selected (6) |
| Wheel on the network map | not reached by hand |
| Wheel, drag, right click on the remote desktop | **no** (2) |
| Ctrl, Tab, Esc, arrows in the terminal | **no** (13) |
| Values of the device charts on hover | yes, a tap or a finger moved along the line shows them |

## Looked at and fine

- Approve a request: one tap on a 40 px button sends it.
- Ticket: answer, the picker for a picture (sending was not possible without a server), "Log time". After a failed answer the text stays and the reason stands at the field. In landscape the "Send" button ends just below the keyboard edge, and the page scrolls to it.
- Draft invoice: add a line by hand, in both directions. What failed stays in the fields.
- Choosing many rows and the bar for them; the column choice; the date field of the browser.
- Windows "Invite user", "Add site", "Add custom field", "Create enrollment key", "New contact" with the keyboard open: they scroll, the field stays in view, the last button can be reached.
- Turning with a half-filled ticket or time entry: the text stays. Turning with the filter panel open on the invoice list: it follows its button.
- No calendar to drag in was found. No ticket board was found.

## Packages

No product file is in two packages. Each is about one worker's day. A also carries the tests of its parts; each package adds its texts only to the language files named.

- **A. Panels, menus and the filter bar** (1, 7, 9, filter part of 8). `AddFilter.tsx`, `FilterBar.tsx`, `ChipStrip.tsx`, `ActiveChips.tsx`, `DeviceGroupMenu.tsx`, `ActionMenu.tsx`, `HelpTooltip.tsx`. Nearly all of it is tried. **Do this first.** No new texts.
- **B. Remote desktop with fingers** (2). `R/components/DesktopViewer.tsx`, `ViewerToolbar.tsx`, `KeyboardModeControl.tsx`, a new file for the finger rules, the texts of that package. Needs one real tablet and one real session at the end.
- **C. Room above the keyboard** (3, 4, 10, 11, quote part of 8, message over the total). `RecordPage.tsx`, `InvoiceEditor.tsx`, `QuoteEditor.tsx`, `QuoteLineRows.tsx`, `AiChatMessages.tsx`, `ScriptPickerModal.tsx`, `ScriptForm.tsx`. Texts: `scripts.json`.
- **D. Order by buttons** (5). `ComplianceTab.tsx`, `TicketRoutingTab.tsx`, `boardColumns.tsx`, `OrganizationsBoardPage.tsx`. Texts: `policies.json`, `organizations.json`, `settings.json`.
- **E. Files, terminal, workspace tabs, connect** (6, 13, reason from 14). `FileManager.tsx`, `WorkspaceTab.tsx`, `RemoteTerminal.tsx`, `ConnectDesktopButton.tsx`, the terminal page. Texts: `remote.json`.
- **F. Tables at tablet width** (12, list part of 8). `ResponsiveTable.tsx`, `ListTable.tsx`, `ListPager.tsx`, `RowActions.tsx`, `DeviceSoftwareInventory.tsx`, `DevicePatchStatusTab.tsx` with its small text, and the column choice for the invoice list. Needs the decision in 12.
- **G. Side bar and the 12 px floor** (rest of 8 and 14). `Sidebar.tsx`, `globals.css`, and the files with small text named in 14 except `DevicePatchStatusTab.tsx`. Texts: `common.json`.

A check worth adding to A: the narrow-window tool opens "Add filter" and "Groups" at 820 px and asks that the panel lies inside `<main>`.

## The repairs that were tried

Faults 1 (two files), 3 (two files), 4, 6 (two files), 7, 8 (filter bar) and 9, in a scratch copy that is deleted. The web app built with them, the browser readings above were taken before and after, and the tests beside the changed parts pass (683 tests in 42 files, and 224 of the record page). The type check of the web app passes with them. The whole web test suite, other languages and dark colours were not run.

## Not reached

- WebKit, a real tablet, a real screen keyboard, a browser drag started by a long press.
- A live session of the remote desktop or the terminal, and the answer to a command on a device. Scripts and power actions were followed up to the request.
- The network map: the page stood empty with the made-up answers.
- The compliance and ticket routing lists by hand, the registry by hand, workspace tabs by hand.
- The customer portal, the mobile app, and pages that `pages.ts` does not list.

## Record

- This branch holds only this file. It was pushed while the work went on, so it has several commits instead of the one in the brief; joining them would have needed a forced push.
