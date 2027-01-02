# Handoff: remote tools on a phone

Branch: `fix/remote-tools-on-a-phone`, from `origin/fix/shared-parts-joined-43`. No pull request is open.

**Apply this first:** one test that belongs to others fails until its lines are changed, because RN18 takes away what it looks for. The lines are under "Lines for files of others", 1.

| Point | Result | Where |
|---|---|---|
| RN4 | fixed now | `remote/ServicesManager.tsx` |
| RN5 | buttons: fixed now. Tabs of the panel: were fixed already (`overflow-x-auto` is on their row in the base) | `remote/ScheduledTasks.tsx` |
| RN8 | was fixed already, by `68c86c7229`. Nothing changed | `remote/RemoteTerminal.tsx`; lines for `FileManager.tsx` below |
| RN18 | fixed now | `remote/ServicesManager.tsx` |
| DV7 | fixed now | `remote/TrashView.tsx` |
| DV5 | fixed now, for all seven cards of the button | `remote/ConnectDesktopButton.tsx` |
| DV23, active sessions | fixed now | `remote/ActiveSessionsBanner.tsx` (it stands in `remote/`, not in `devices/`) |
| DV23, `/.well-known/oauth-authorization-server` | left: nothing that the web can read says whether the server has this address, so it needs a field from the API. Lines below | `shared/McpUrlCard.tsx` |
| RN20 | fixed now: the line is left out | `remote/RegistryEditor.tsx`, `remote/ScheduledTasks.tsx`, 8 languages |

## Numbers from a browser

The real pages of `astro dev` with made-up API answers (`e2e-tests/narrow-windows/stage.ts` and answers for the remote tools). Pixels from the left edge of the window. Before and after on the same data.

RN4, Services, first row:

| Window | Name | Buttons before, en / de | Buttons after, en / de |
|---|---|---|---|
| 360 | 98-256 | 138-310 / 138-310 (over the name) | 834-1006 / 861-1033; 138-310 after scrolling the table to its end |
| 768 | 98-256 | 546-718 / 546-718 | the same |
| 1024 | 98-256 | 802-974 / 802-974 | the same |
| 1280 | 98-271 / 98-263 | 1041-1230 / 1051-1230 | the same |

RN5, Scheduled Tasks with a task open:

| Window | Panel | Buttons before, en / de | Buttons after, en / de |
|---|---|---|---|
| 360 | below the list | 244-336 / 240-336 | the same |
| 768 | 464-744 | 372-464 / 368-464 | the same |
| 1024 | 720-1000 | 628-720 / 624-720 | the same |
| 1280 | 948-1256 | 1034-1126 / 1110-1206 (under the panel) | 856-948 / 852-948 |

With no task open nothing moved at any width.

DV5, ticket, card "Viewer didn't open?". The pane of the ticket cuts at 16 px on a window of 360:

| Window | Button | Card before | Card after |
|---|---|---|---|
| 360, line in the head, en and de | 259-291 | 3-291 (13 px cut) | 24-312 |
| 360, tab Details, en / de | 122-296 / 113-296 | 8-296 (8 px cut) | 24-312 |
| 768, line | 659-691 | 403-691 | the same |
| 768, Details, en / de | 522-696 / 513-696 | 408-696 | the same |
| 1024, Details, en / de | 778-952 / 769-952 | 664-952 | the same |
| 1280, Details, en / de | 1034-1208 / 1025-1208 | 920-1208 | the same |

The line in the head is not drawn at 1024 and 1280.

RN8: the head of the terminal is as wide as its box at 360 (310 of 310 px), in English and German. With a terminal that is connected, "Disconnect" stands from 183 to 307 px in English and "Trennen" from 183 to 282 in German, inside the head (25 to 335). At 768, 1024 and 1280 px it is inside as well.

DV7: text on its real background, worst case of the two themes, measured by the test: at least 4.5:1 after. Before, in the light theme: "2 items in trash" 2.35:1, the error 2.83:1, "Empty" 2.54:1.

## Deviations

- **RN5:** the two classes alone would have changed how the table looks from 1280 px up: the cell of the buttons is opaque, so the chosen and the hovered row would have lost their tint there. The cell now carries the tint of its row, and the head has the colour of the head.
- **DV5:** `max-w-[calc(100vw-2rem)]` does not help, because the pane cuts the card and not the window. The card measures the edge that cuts it and moves to the right only when something is cut. The seven copies of the card's frame are one part now (`ConnectCard`, in the same file).
- **DV23:** while the rights of a person are not known yet, the banner still asks, as the Connect button does. Otherwise a warning about a colleague could be lost when `/users/me` fails.
- **RN20:** left out and not replaced by the name, because the head of both tools shows the name already. Two keys are gone from all 8 languages. `deviceId` stays in the props of both parts, because `RemoteToolsPage.tsx` passes it.
- **DV7:** three older tests looked for the class name `amber`. They look for the warning token now.

## Checks

| Check | Result |
|---|---|
| Web tests in `components/remote` | 71 of 72 files pass, 1542 of 1543 tests. The one failure is `RemoteToolsPage.trueStates.test.tsx`, "services: shows no zeros" (lines below, 1). After that run only two hover classes and one assertion changed, in the trash; its file was run again: 32 of 32 |
| Web tests that read the source from disk, outside that folder | 224 of 224 files, 5239 tests, 1 todo |
| `src/locales` | 36 of 36 files, 1058 tests |
| The rest of `src/lib/i18n`, with the ticket endpoint and `DeviceActions` tests | 21 of 21 files, 376 tests |
| `npx astro check` | 0 errors, 0 warnings in 7207 files |
| `pnpm pre-pr` | 79 of 80 checks pass. `golangci-lint` fails because the C header `pcap.h` is not installed where this ran. The branch changes nothing under `agent` |
| API, contract and integration tests | not run: no route or service changed |
| The narrow-window spec | not run: it opens none of the remote tools |


Seen red first, for the right reason:
- RN18: two cases found the line with the name of the device.
- RN20: both tools contained the id.
- DV7: the contrasts above. The three older tests were red against the new class name.
- DV5: the card was at 3 and not at 24.
- DV23: the request was made twice without `remote:access` and without `devices:read`, and the warning stayed after the right was gone.
- RN4 and RN5 have no unit test. The numbers above are their evidence.

The reviewer found no defect in what the code does. Taken over: the hover of two buttons in the trash (DESIGN.md forbids `hover:opacity-90`) and a count that one test did not check. Not taken over: a pane narrower than 296 px could cut the card at the right; no such place was found.

## To look at in a browser

1. Services at 360 px, a Windows device that is online with about ten services: the names can be read, and scrolling the table to the right brings Start, Stop and Restart.
2. Services of a device that is offline: only the message that it is offline, and no line with dashes.
3. Scheduled Tasks at 1280 px, one task open: Run and Disable of every row are left of the panel. Point at another row: its tint goes through to the right edge.
4. File Browser, Trash with some items, one of them ticked, in the light and in the dark theme. Also the message after a purge that left something behind.
5. A ticket at 360 px whose device is online, on a computer without the viewer: press Connect Desktop and wait 8 seconds. The card is whole. Again from the tab Details.
6. A device page at 360 px, same steps, and the card after a person at the device said no.
7. A device page as a person without `remote:access`: no request for `active-sessions` in the network list.

## Decisions for the owner

1. **Shall `GET /config` say whether OAuth sign-in for programs is on?** That endpoint can be read without signing in. Recommendation: yes. Anybody can learn the same today by asking for the address that answers 404.
2. **Processes and Registry have the same held column as Services had** (`max-xl:sticky` in `ProcessManager.tsx:339` and `:422`, `RegistryEditor.tsx:1310` and `:1370`). No point named them, so nothing was changed and nothing was measured. Recommendation: look at both at 360 px, and take the same change if names are covered.

## Lines for files of others

**1. `apps/web/src/components/remote/RemoteToolsPage.trueStates.test.tsx`** (needed; tried: 87 of 87 pass with it)

```diff
diff --git a/apps/web/src/components/remote/RemoteToolsPage.trueStates.test.tsx b/apps/web/src/components/remote/RemoteToolsPage.trueStates.test.tsx
index c6fe4fee9d..7380aa343c 100644
--- a/apps/web/src/components/remote/RemoteToolsPage.trueStates.test.tsx
+++ b/apps/web/src/components/remote/RemoteToolsPage.trueStates.test.tsx
@@ -544,7 +544,6 @@ describe('RemoteToolsPage while a list is read', () => {
 
   it.each([
     ['processes', '/processes', () => screen.getByTestId('processes-tiles')],
-    ['services', '/services', () => screen.getByText(/services on host-1/)],
   ])('%s: shows no zeros', async (tab, path, counts) => {
     on((url) => (url.pathname.endsWith(path) ? never() : undefined));
     open(tab);
@@ -553,6 +552,14 @@ describe('RemoteToolsPage while a list is read', () => {
     expect(screen.queryByText(/Showing 0/)).toBeNull();
   });
 
+  it('services: no count at all', async () => {
+    on((url) => (url.pathname.endsWith('/services') ? never() : undefined));
+    open('services');
+    await screen.findByTestId('remote-device-line');
+    expect(screen.queryByText(/services on host-1/)).toBeNull();
+    expect(screen.queryByText(/Showing 0/)).toBeNull();
+  });
+
   it('tasks: no "0 tasks"', async () => {
     on((url) => (url.pathname.endsWith('/tasks') ? never() : undefined));
     open('tasks');
```

**2. `apps/web/src/components/remote/FileManager.tsx`, about line 1036** (RN8; not tried here)

```diff
-      <div className="flex items-center justify-between border-b bg-muted/40 px-4 py-2">
-        <div className="flex items-center gap-3">
+      <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/40 px-4 py-2">
+        <div className="flex min-w-0 items-center gap-3">
```
and the group of buttons below it:
```diff
-        <div className="flex items-center gap-2">
+        <div className="flex flex-wrap items-center gap-2">
```

**3. DV23, the address of the OAuth sign-in** (three files together; not tried)

`apps/api/src/routes/config.ts`, in `features` (the same test as the mount in `index.ts`):
```ts
      // MCP OAuth: off means that /.well-known/oauth-authorization-server is not mounted.
      mcpOAuth: process.env.MCP_OAUTH_ENABLED === 'true',
```
`apps/web/src/stores/featuresStore.ts`: in `Features`, and in `readConfig`. It stays undefined for an older API.
```ts
  /** False: the server has no OAuth sign-in for programs. Undefined: it does not say. */
  mcpOAuth?: boolean;
```
```ts
          mcpOAuth: data.features?.mcpOAuth,
```
`apps/web/src/components/shared/McpUrlCard.tsx`, in the effect, in place of the bare `fetch(...)`:
```ts
    void useFeaturesStore.getState().load().then(() => {
      if (cancelled) return;
      if (useFeaturesStore.getState().features.mcpOAuth === false) { setOauth('off'); return; }
      return fetch(`${base}/.well-known/oauth-authorization-server`, { method: 'GET' })
        .then((res) => { if (!cancelled) setOauth(res.ok ? 'ready' : res.status === 404 ? 'off' : 'failed'); });
    }).catch(() => { if (!cancelled) setOauth('failed'); });
```

Documentation: no lines.

## Release note

Remote tools are easier to use in narrow windows. Service names are no longer covered by the Start, Stop and Restart buttons on a phone, the buttons of a scheduled task stay visible while a task is open, and the "Viewer didn't open?" card is shown in full. The trash in the file browser follows the light and dark theme. Registry and Scheduled Tasks no longer show the internal device ID.

## Pull request text

**Title:** fix(web): remote tools keep names and buttons visible, and the trash follows the theme

Refs #14905

On a phone the Actions column of Services lay over the service names, so the wrong service could be stopped. Below `sm` the column now scrolls with the table.

- **Scheduled Tasks:** the row buttons stay in view beside an open task at 1280 px and wider. Before, they were under the panel.
- **Services of an offline device:** the line "- of - services on …" is gone. The message below it says what is the matter.
- **Trash:** theme tokens in place of fixed dark colours. A test measures the contrast of the text in both themes.
- **Connect Desktop:** the card under the button moves to the right when the pane around it would cut it. The seven cards share one frame.
- **Active sessions:** the device page does not ask who is connected for a person without `remote:access` or `devices:read`.
- **Registry and Scheduled Tasks:** the raw device ID at the foot is removed. The head shows the name.

What a button sends to a device, and what asks first, is unchanged.

**Tests:** new cases for the services line, the foot, the trash, the card and the banner. The layout changes were measured in a browser at 360, 768, 1024 and 1280 px, in English and German.
