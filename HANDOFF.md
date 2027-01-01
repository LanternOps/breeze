# Handoff: a way past the menu, and an Undo that waits for the person

Branch `fix/keys-frame-and-undo`, from `origin/fix/shared-parts-joined-23`. No pull request is open.

| Point | State |
|---|---|
| **T9** Undo runs out under the focus | **Fixed now** for removing a device and for lines and blocks of quotes and invoices: 20 seconds, one clock for the message and its request, standing still under the focus or the mouse. **Partly for scripts:** the message and the request both wait 20 seconds, but they do not stand still until the two lines in `scripts/deleteScripts.tsx` are in (not in "Yours"; below, tried). Until then an Undo there is never too late, it only runs out. The alert pages get 20 seconds and the standing still from the shared message; their Undo is a request of its own and has no second timer |
| **T11** No way past the menu | **Fixed now** |
| **T24** The dialog's message | **Fixed now**, for every page that uses `ConfirmDialog`, also with a message that is not plain text |
| **T24** The result of a list | **Left:** `shared/list/ObjectList.tsx` belongs to somebody else. Lines and tests below; they were run here (seen red without the lines, green with them) and taken out again |

## What changed in short

- `lib/undoClock.ts` (new): one clock that can be held, finished or cancelled. The message draws from it and the request is sent by it, so they cannot end at different times.
- `shared/Toast.tsx`: a message with a button (Undo, an action, Copy) stays at least 20 seconds; focus and mouse hold its time. **F8** goes to the newest message with a button, pressed again to the one before. Escape, or the end of the message, gives the focus back to where it came from, else to the page's content.
- `layout/SkipLink.tsx` and `lib/mainFocus.ts` (new): "Skip to content" is the first control; after a change of page the focus goes to `<main>` if it is on no control. Nothing scrolls.
- `shared/Dialog.tsx` has a `describedBy` prop, `shared/ConfirmDialog.tsx` uses it.

What was asked to be looked at: leaving the page and closing the tab send what waits, as before; a second removal has its own clock and its own message; signing out sends what waits; an Undo in the last moment either stops the request or finds it sent, never both.

## Deviations

1. **`<main>` has no lasting `tabIndex={-1}`.** The review found that with it every press on nothing (in Safari a press on any button) focuses `<main>`. Lists that close when the focus leaves them, and dialogs that look whether it went nowhere, then behave differently. `focusMain()` lends the attribute and takes it back when the focus leaves or at the next press.
2. **Two new files more than "a new small script in `lib/`":** `lib/undoClock.ts`, and `layout/SkipLink.tsx`, because the namespace `common` is used in React parts only and the layout's security policy has no room for a processed script.
3. **Signing out now also sends** a waiting removal of a device and waiting deletions in quotes and invoices. Before, only scripts did; with 20 seconds a sign-out inside the wait is much more likely, and the request would be refused or lost.
4. **Closing a message with the X sends its request at once.** A closed message with a request still waiting would be two clocks again.
5. **Quotes and invoices waited 6 seconds** before the request, now 20 as all others.
6. **`/flows/new` opened from a run dialog is left out** of the focus on `<main>`: the page focuses its time field itself, later, and only if the focus is on Body. A line that makes this exception needless is below.
7. **A page loaded as a whole** (first open, reload) is left alone: the first Tab reaches the skip link.
8. **Messages without a button** keep five seconds and do not stand still, as decided. A message with only "Copy" counts as one with a button.
9. **More than four messages** scroll inside their stack, since they stay longer now.
10. **Waiting times in tests of other files** went from 5 or 6 seconds to 20: `scripts/ScriptEditPage.actions`, `scripts/ScriptsPage.delete`, `scripts/scriptListActions`, `devices/DeviceDetailPage.actionsTable`, `.permanentDelete`, `.removeDialog`, `devices/DevicesPage.listV2.ported`, `devices/useDeviceRemoval`, `devices/DeviceCompare.recordedData`, `scripts/ScriptList`, `scripts/ScriptList.filterBar`, `tickets/TicketDeviceActions`, `billing/quotes/QuoteEditor.removeblock`.
11. **One expectation in a test of others changed:** `security/threats/findingResult.test.tsx`. After "Show all" in a message and closing the report, the focus is now on the row of the finding, where it was before the message, and no longer on the list around it.

## Checks

| Check | Result |
|---|---|
| The whole web suite, in 8 parts | 3,528 of 3,528 files ran, 59,790 tests: 9 files with 10 failed tests in the first run. 8 files are fixed and green in a second run; the ninth fails on the starting branch too (below) |
| Once more on the final state: all tests that read the source from disk (`src/lib/__tests__`), languages, messages, dialogs, frame, scripts page, both editors, removal of a device | 248 of 248 files, 3,897 tests passed, 1 todo |
| `npx astro check` | 0 errors, 0 warnings. Run before the last two small commits; the type check of web in `pre-pr` ran after them |
| `pnpm pre-pr` | 70 passed, 0 failed, 0 skipped, on the final state |
| API, contract and integration tests | Not run: no route, service or table was changed |

**Fails without this work too:** `src/components/questionsCloseAfterTheChange.test.tsx`, "device groups: a list read before a second change does not bring back what that change took out" (1 of 87). It was run on `origin/fix/shared-parts-joined-23` and fails there as well. Not changed here.

The eight files that the whole run found: five waited for the old time, one wanted its marker on the skip link, one wanted the scrolling of the stack as a class, one is deviation 11.

**Seen red, for the right reason**

- Before the code: 27 tests in `Toast.undo`, `mainFocus`, `SkipLink` and `ConfirmDialog` (message gone at 5 seconds, no skip link, `aria-describedby` null).
- Against the former sources of the editors and of the removal: 11 failed, 21 passed (no shared clock, nothing sent at sign-out).
- Lent `tabindex`: 4 of 11 in `mainFocus.test.ts` with the former script.
- The `ObjectList` tests below: 2 of 2 without the lines (the region is empty).

**Review:** one reviewer read the finished difference, seven findings. Six are fixed (three of them by deviation 1, then the description that contained the buttons, the height of the stack, and a listener that throws and stopped the others). The seventh, the "5 seconds" in the question for scripts, is in a file of others, below.

## To look at in a browser

Nothing here was seen in a browser.

1. Any page, reload, press Tab once: "Skip to content" appears top left, readable in light and dark. Enter: the next Tab is the first control of the page, the address is unchanged. Data: none.
2. `/devices`, open a device with Enter, then Tab: the focus is at the start of the content, not in the menu; no ring around the page, no jump of the scroll position. Then Back: the former scroll position is kept. Data: enough devices to scroll.
3. Go to another page from the menu with Enter: the focus stays on the menu entry. Data: none.
4. `/tickets`, open a ticket and go back: the focus is on the row, as before. Data: two tickets.
5. `/devices`, remove a device, F8, wait over 20 seconds, Enter on Undo: the device is back and no request was sent. Then the same with the mouse resting on the message. Data: one device that may be removed.
6. Remove a device, leave the message alone: request and message end together at 20 seconds. Data: as 5.
7. Remove two devices one after the other; F8 twice; undo the older one: only the newer is removed. Data: two devices.
8. Remove a device and sign out within 20 seconds; sign in again: it is removed. The same with a line of a draft quote and of a draft invoice. Data: a device, a draft quote and a draft invoice with two lines each.
9. Delete a line of a draft quote, F8, Escape: the focus is back in the editor. Data: a draft quote with two lines.
10. On a touch screen: tap Undo; tap the message beside the button and then elsewhere: its time goes on afterwards. Data: as 5.
11. Narrow window (about 375 px): the message does not show "F8", Undo and X are reachable; five or more messages scroll in their stack. Data: six devices to remove one by one.
12. Safari: open the organization switcher and press on empty page, then on a button in it; open the web UI of a network device: both behave as before. Data: two organizations, a network device with a web page.
13. Screen reader: open a question before a deletion. Title, message and "Cancel" are read. Then remove a device: the message is read once. Data: one site without devices, one device.
14. `/flows/new` from the run dialog of a script: the focus is on the time field. Data: one script and one device.

## Decisions for the owner

1. **The key for messages.** F8 is not used elsewhere in the web app and is the usual key for this in other component libraries. *Recommended: keep F8.*
2. **Should messages without a button stand still too?** *Recommended: yes for errors, as a small change of its own; they can be long, and five seconds are short.*
3. **A live region that is always there.** A message and its region come into the page together, as before this change, and some screen readers miss the first one. *Recommended: a region that stays, as separate work, because it changes what is read for every message.*

## Lines for files of others

### `scripts/deleteScripts.tsx` (tried here with the tests of scripts and messages, green)

```diff
diff --git a/apps/web/src/components/scripts/deleteScripts.tsx b/apps/web/src/components/scripts/deleteScripts.tsx
index a4879859cd..53a90e3444 100644
--- a/apps/web/src/components/scripts/deleteScripts.tsx
+++ b/apps/web/src/components/scripts/deleteScripts.tsx
@@ -1,6 +1,6 @@
 /**
  * Deleting scripts, the same from the row, from ticked rows and from the page
- * of a script: one question, and five seconds in which Undo stops it. The
+ * of a script: one question, and 20 seconds in which Undo stops it. The
  * server has no way to bring a deleted script back, so the request waits.
  */
 import type { ReactNode } from 'react';
@@ -14,7 +14,7 @@ import { fetchWithAuth } from '../../stores/auth';
 import { ConfirmDialog } from '../shared/ConfirmDialog';
 import { showToast } from '../shared/Toast';
 import { showBulkResult } from '../shared/list/bulkResultToast';
-import { sendAfterUndo, UNDO_MS } from './sendAfterUndo';
+import { sendAfterUndo } from './sendAfterUndo';
 
 /** Said on `window` after a delete, for a list of scripts that is on screen: the page that asked can be gone by then. */
 export const SCRIPTS_DELETED_EVENT = 'breeze:scripts-deleted';
@@ -97,7 +97,7 @@ export function deleteScriptsAfterUndo(scripts: readonly ScriptToDelete[], { t,
   showToast({
     type: 'undo',
     message: t('scripts:scriptsPage.deletion.waiting', { ...words, count: mine.length }),
-    duration: UNDO_MS,
+    clock: undo.clock,
     onUndo: () => {
       if (!undo()) {
         showToast({ type: 'warning', message: t('scripts:scriptsPage.deletion.tooLate', { ...words, count: mine.length }) });
```

After that `countedElsewhere` in `shared/Toast.tsx`, and its test in `Toast.undo.test.tsx`, can go.

### `locales/*/scripts.json`, `scriptsPage.deletion.consequence_one` and `_other`

The question before deleting a script still promises 5 seconds; it is 20 now. In all 8 languages only the number changes: `5 seconds` / `5 Sekunden` / `5 segundos` / `5 secondes` / `5 secondi` / `5 saniye` become `20 …`. Three tests name the sentence: `ScriptEditPage.actions.test.tsx`, `ScriptsPage.delete.test.tsx`, `scriptListActions.test.tsx`.

**This one should go out together with this branch.**

### `shared/list/ObjectList.tsx` and its test (tried here: all 6 `ObjectList` files, 280 tests, green)

The region says the range or that nothing was found after a change of page, filter or search. It is silent at the first read and when the list reads again in the background. No new text is needed.

```diff
diff --git a/apps/web/src/components/shared/list/ObjectList.test.tsx b/apps/web/src/components/shared/list/ObjectList.test.tsx
index 27e9908d08..a937a9adc9 100644
--- a/apps/web/src/components/shared/list/ObjectList.test.tsx
+++ b/apps/web/src/components/shared/list/ObjectList.test.tsx
@@ -2266,3 +2266,29 @@ describe('ObjectList: ticks that come back (#15675)', () => {
     expect(store.read).not.toHaveBeenCalled();
   });
 });
+
+describe('what the live region says of the rows', () => {
+  const live = () => screen.getByTestId('fruit-list-live');
+
+  it('the range after a change of page, and not at the first read', async () => {
+    const user = userEvent.setup();
+    const { source, last } = serverSource();
+    renderList({ source });
+    await act(async () => last().resolve({ rows: fruits(50), total: 120 }));
+    expect(live()).toBeEmptyDOMElement();
+    await user.click(screen.getByRole('button', { name: 'Next page' }));
+    expect(live()).toBeEmptyDOMElement();
+    await act(async () => last().resolve({ rows: fruits(50, 50), total: 120 }));
+    expect(live()).toHaveTextContent('51–100 of 120');
+  });
+
+  it('that nothing was found after a search', async () => {
+    const { source, last } = serverSource();
+    renderList({ source });
+    await act(async () => last().resolve({ rows: fruits(3), total: 3 }));
+    act(() => { window.location.hash = '#q=kiwi'; window.dispatchEvent(new HashChangeEvent('hashchange')); });
+    await waitFor(() => expect(last().query.search).toBe('kiwi'));
+    await act(async () => last().resolve({ rows: [], total: 0 }));
+    expect(live()).toHaveTextContent('No fruits match');
+  });
+});
diff --git a/apps/web/src/components/shared/list/ObjectList.tsx b/apps/web/src/components/shared/list/ObjectList.tsx
index 888b31f7dc..fac4313c02 100644
--- a/apps/web/src/components/shared/list/ObjectList.tsx
+++ b/apps/web/src/components/shared/list/ObjectList.tsx
@@ -882,13 +882,39 @@ export function ObjectList<Row, Q = unknown>(props: ObjectListProps<Row, Q>) {
     await action.run(selection.targets());
   };
 
+  // What the last change of page, filter or search brought, for the live region. Not the first
+  // read, and not a read in the background: nobody asked for those.
+  let outcome: string | null = null;
+  if (data.loaded && rowsCurrent && !data.loading && data.shownState?.page === hash.page && data.shownState.pageSize === pageSize) {
+    if (view?.kind === 'noMatch') outcome = t('stateParts.noMatch.titleFor', { object });
+    else if (view?.kind === 'empty') outcome = t('list.states.emptyTitle');
+    else if (!view && data.total === null) outcome = t('list.pager.pageOnly', { page: formatNumber(hash.page) });
+    else if (!view && data.total !== null && data.total > 0) {
+      outcome = t('list.pager.range', {
+        from: formatNumber(Math.min((hash.page - 1) * pageSize + 1, data.total)),
+        to: formatNumber(Math.min(hash.page * pageSize, data.total)),
+        total: formatNumber(data.total),
+      });
+    }
+  }
+  const asked = JSON.stringify([hash.page, pageSize, hash.filter, hash.search, hash.cls, hash.groupIds]);
+  const askedBefore = useRef<string | null>(null);
+  const [spoken, setSpoken] = useState('');
+  useEffect(() => setSpoken(selection.announcement), [selection.announcement]);
+  useEffect(() => {
+    if (outcome === null || askedBefore.current === asked) return;
+    const first = askedBefore.current === null;
+    askedBefore.current = asked;
+    if (!first) setSpoken(outcome);
+  }, [outcome, asked]);
+
   const focusRoot = useRef<HTMLElement>(null);
   useListFocus(focusRoot, label);
 
   return (
     <section ref={focusRoot} className={selection.selectedCount > 0 ? 'space-y-3 pb-20 sm:pb-0' : 'space-y-3'} data-testid={testId}>
       <div role="status" aria-live="polite" className="sr-only" data-testid={`${testId}-live`}>
-        {selection.announcement}
+        {spoken}
       </div>
 
       {!forbidden && (
```

### Smaller ones

- `flows/editor/FlowEditorPage.tsx`, the effect that focuses the time field: `const active = document.activeElement; const elsewhere = active !== null && active !== document.body && active.id !== MAIN_ID;` with `MAIN_ID` from `@/lib/mainFocus`. Then `pageTakesFocus` in `lib/mainFocus.ts` can go.
- `layout/KeyboardShortcutsHelp.tsx`, in `general` before `Esc`: `{ keys: ['F8'], label: t('layout.shortcuts.message') },` with a new text in 8 languages (English: "Go to the latest message with a button").
- `alerts/useAlertActions.ts`: `duration: 5000` at the Undo can go; the shared message already raises it to 20 seconds.
- Comments that name the old time: `devices/DevicesPage.tsx` ("The 5s undo toast"), `devices/BulkPurgeDialog.tsx` ("no 5-second undo window"), `shared/toastDrawerOffset.ts` ("for its 5 s").
- `apps/web/DESIGN.md`, section Toasts, one more point: "A toast with a button stays 20 seconds and its time stands still under the focus or the mouse; all others stay five. F8 goes to the newest one with a button. A request that waits for Undo shares the toast's clock (`lib/undoClock.ts`), never a timer of its own."
- `apps/docs/src/content/docs/features/scripts.mdx`: "you have five seconds to press **Undo**" becomes "you have 20 seconds to press **Undo**".
- `apps/docs/src/content/docs/features/devices.mdx`, at **Remove** and at **Delete permanently**: "a few seconds" becomes "20 seconds"; add "The time stands still while the pointer or the keyboard focus is on the message; **F8** takes you to it. If you close the message, reload the page or sign out, it is sent at once."
- `apps/docs/src/content/docs/features/quotes.mdx`, **Undo delete**: add "You have 20 seconds, and the time stands still while the pointer or the keyboard focus is on the message."

## Release note

**Undo waits for you.** After you remove a device, delete a script or delete a line of a quote or invoice, you now have 20 seconds to undo it. For devices, quotes and invoices the time stands still while the pointer or the keyboard focus is on the message. Press F8 to go to the message. Closing the message carries the step out at once.

**Easier with the keyboard.** "Skip to content" is the first stop on every page, and after you open a page the keyboard starts at its content, not at the menu. Screen readers now read the whole question before a deletion, not only its title.

## Pull request text

**Title:** fix(web): an Undo that waits for the person, a skip link, and confirm dialogs that say their message

**Body:**

Refs #14905

**Undo.** A message with a button stays 20 seconds, and its time stands still while the focus or the mouse is on it. The request that waits for Undo runs on the same clock (`lib/undoClock.ts`), so an Undo that is on screen is never too late. F8 goes to the message; Escape, or the end of the message, gives the focus back. Leaving the page still sends what waits; signing out now does so for devices, quotes and invoices too. Other messages stay at five seconds.

**Frame.** "Skip to content" is the first control. After a change of page the focus goes to `<main>` if it is on no control; a page that takes the focus itself keeps it, and nothing scrolls. `<main>` has its `tabindex` only while it holds the focus, so that a press on the page does not focus it.

**Confirm dialog.** The message is tied to the dialog with `aria-describedby`, also when it is not plain text.

New texts are in all 8 languages. No change to the API and no migration.

**Tests:** the whole web suite (3,528 files), `astro check` and `pnpm pre-pr`. One test, `questionsCloseAfterTheChange` (device groups), fails on the base branch as well. Not yet looked at in a browser.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXDiXjRpLDBcH6kV8DD
