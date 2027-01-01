# Remote tools on a phone and with large text

Branch `fix/small-windows-remote-tools`, two commits on `origin/fix/shared-parts-joined-33` (53da2450b9). No pull request is open. No API, language file or migration was changed.

| Point | State | What |
|---|---|---|
| 3 Registry | **fixed now** (768 px and wider) | The tool is at least 480 px high, so the pane around it scrolls. Below 768 px it was fixed already in the base: 3 of 3 rows reached at 640 x 400. |
| 3 Scheduled Tasks | **fixed now** (768 px and wider) | The same. Below 768 px fixed already in the base. |
| 3 Event Log | **fixed now** | Logs above the events below `sm`. Below `lg` the list is at least 256 px high, also with the filters open. |
| 3 File Browser | **left, lines below** | The pane in `RemoteToolsPage.tsx` is ready, but it changes nothing until the lines for `FileManager.tsx` are in. |
| 18 Header, Registry, Scheduled Tasks, Event Log | **fixed now** | `min-w-0` in the header, bars that wrap, long words that break. |
| 18 File Browser | **left, lines below** | `FileManager.tsx` belongs to somebody else. |
| 21 Search field of Scheduled Tasks | **fixed now** | `border-input` is gone, so it has the edge of the other fields. |
| 7 Result column of Scheduled Tasks | **fixed now** | The four ink tokens. |

## Measured, before and after

Production build, headless Chromium. All API answers were made up: device, 60 processes, services, tasks, registry keys, values and files, 100 events, 4 logs (250 in the runs with long names). "Long" is a device and an organization name with one word of 50 letters. "Rows" means that rows 1, 5 and 10 were scrolled to and then looked for under the finger. 1280 px at 200 % is a window of 640 x 400; 800 x 450 is a 1600 x 900 screen at 200 %.

**Point 3** (rows reached, height of the scrolling box)

| Tool, window | Before | After |
|---|---|---|
| Registry 800 x 450, short / long | 0 of 3, 57 px / 0 of 3, 0 px | 3 of 3, 283 px / 3 of 3, 283 px |
| Registry 640 x 400, short | 3 of 3 (fixed already) | the same |
| Scheduled Tasks 800 x 450, short / long | 3 of 3, 144 px / 0 of 3, 22 px | 3 of 3, 370 px / 3 of 3, 320 px |
| Scheduled Tasks 640 x 400, short | 3 of 3 (fixed already) | the same |
| Event Log 360 x 740 | 0 of 3, 110 x 0 px | 3 of 3, 310 x 384 px |
| Event Log 640 x 400, filters open | 0 of 3, 15 px | 3 of 3, 256 px |
| Event Log 800 x 450, filters open, German, long | 0 of 3, 0 px | 3 of 3, 256 px |
| Event Log 768 x 1024, filters open, German, long | 0 of 3, 83 px | 3 of 3, 256 px |
| File Browser 640 x 400 / 800 x 450, short | 0 of 3, 7 px / 57 px | not changed; with the lines below 3 of 3, 256 px |

Every table head that stuck still sticks.

**Point 18** (360 px, long names, English and German)

| | Before | After |
|---|---|---|
| Width of the page, every tool measured | 717 px | 360 px |
| Registry "Refresh" | 383 to 415 px, outside | inside |
| Event Log arrows, short names | 299 to 326 and 394 to 421 px, outside | inside |
| Event Log search, Refresh, Auto, Export, level filters | cut off | inside |

Registry, Scheduled Tasks and Event Log: no button or field outside at any width. The one exception is a key name of 50 letters in the path of the registry, which scrolls in its own strip as before.

**Points 21 and 7** (contrast, computed colours at 1280 px)

| | Light before | Light after | Dark before | Dark after |
|---|---|---|---|---|
| Edge of the search field, inside / outside (3 needed) | 1.22 / 1.24 | 4.63 / 4.72 | 1.33 / 1.25 | 3.93 / 3.71 |
| Success (4.5 needed) | 3.14 | 6.41 | 5.57 | 7.27 |
| Incorrect function | 2.87 | 6.37 | 6.10 | 9.88 |
| Running now | 5.12 | 6.39 | 3.42 | 6.43 |
| Error | 4.65 | 6.92 | 3.76 | 6.74 |

**1024 and 1280 px, short names:** the heights are the same in every tool. Pixel for pixel the same: Registry at both widths, Event Log at 1280. Event Log at 1024 differs in pixels; side by side I saw no difference. Scheduled Tasks differs by the two colour points.

## Deviations

1. The least height stands on the tool (`md:min-h-120`), not on the inner list: the tool clips what does not fit, so a taller list alone would be cut off.
2. The open filters of the Event Log were not in the finding. They hid the list in the same way, so they are fixed below 1024 px.
3. Point 3 names 640 x 400 for the registry and the tasks. Today that size works; the same fault was left from 768 px on in low windows.
4. At 1280 px with *long* names the page header looks slightly different, because the text beside the icon may shrink now.

## Checks

All on the final code unless a line says otherwise:

- Tests of `components/remote`: 67 of 67 files, 1,467 tests, passed.
- Web tests that read the source from disk: 216 of 216 files passed (4,983 tests passed, 1 todo).
- `npx astro check`: 0 errors, 0 warnings in 7,075 files.
- `pnpm pre-pr`: 71 of 72 checks passed. **`typecheck @breeze/api` failed:** its process was killed (SIGKILL) without a type error, most likely for lack of memory on this small machine. The step that was killed, `tsc --build tsconfig.tests.json` in `apps/api`, then ran alone with a 12 GB heap and passed. This branch changes no file of the API. `pre-pr` as a whole was not run again.
- Measurements: on the final code, except the contrast table (first commit; the colours did not change after it).

Not run: API, contract and integration tests, because no route or service was changed.

One reviewer read the first commit. Taken over: hundreds of logs stretched the Event Log tool between 640 and 1023 px (14,093 px with 250 logs; 602 px after the second commit), the name from the address did not break, and a test name promised too much. Its finding about the terminal is under "Lines for files of others".

## Seen red

- `remoteTools.smallWindow.test.tsx`: the first version failed in all 14 cases, the contrast ones with the numbers of the old colours (success 3.14, incorrect function 2.86, running 3.42, error 3.77, edge 1.21). I then corrected two groups of cases: the three grey results failed only on a *selected* row (4.11 in light mode, like every grey word of that row), so that check now covers the coloured results only; and the least-height case for the Event Log was dropped, because it had one already.
- The case for the open filters was written after its fix and not seen red as a whole. Its line for the list of logs was seen red before the second commit.
- `RemoteToolsPage.test.tsx`: `min-w-0` in the header and the name from the address failed for the missing class. The pane case failed because its test id did not exist yet, not because of `overflow-auto`.

## To look at in a browser

1. A real phone, Event Log of a Windows device with hundreds of logs: scroll the list of logs, then the events, then the page. Three areas scroll; is that comfortable with a finger?
2. 1600 x 900 at 200 %, Registry: open a key with many values, edit one, close the window. The focus returns to the row and the row is in view.
3. The same window, Scheduled Tasks: open a task and its History tab, with a task that has run.
4. Event Log at 800 x 450 with the filters open and a log that could not be read (device offline): the message and "Retry" can be reached.
5. Safari on iOS: the height of the Event Log between 640 and 1023 px uses `min-height: fit-content`. Only Chromium was measured.

## Decisions for the owner

1. **Event Log at 1024 px and wider with the filters open.** In German, with a log name of 50 letters, the list is 35 px high at 1024 x 768 (0 before) and no row can be reached. English with short names has 193 px. The brief says that nothing changes from 1024 x 768 on, so I left it. **Recommend** lifting that limit here: in `EventViewer.tsx` remove `max-lg:` from `sm:max-lg:min-h-fit`, `sm:max-lg:u-min-h-px-600`, `sm:max-lg:min-h-64` and both `sm:max-lg:basis-0`, and remove `lg:u-min-h-px-600`. Not measured.
2. **Status column of Scheduled Tasks.** "Ready" and "Queued" still use `text-success` and `text-warning` on their own tint, which `DESIGN.md` gives as 3.2 and 2.0 in light mode. Only the result column was asked for. **Recommend** `CHIP_TONE` in `statusConfig`, in the next colour package.

## Lines for files of others

**`remote/FileManager.tsx`** and one line of `RemoteToolsPage.tsx`, for whoever rebuilds the file browser. Applied for a moment, measured and taken out again:

```diff
 // FileManager.tsx, header
-      <div className="flex items-center justify-between border-b bg-muted/40 px-4 py-2">
-        <div className="flex items-center gap-3">
-          <Folder className="h-5 w-5 text-muted-foreground" />
-          <div>
-            <h3 className="text-sm font-semibold">{deviceHostname}</h3>
+      <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/40 px-4 py-2">
+        <div className="flex min-w-0 items-center gap-3">
+          <Folder className="h-5 w-5 shrink-0 text-muted-foreground" />
+          <div className="min-w-0">
+            <h3 className="text-sm font-semibold wrap-break-word">{deviceHostname}</h3>
 // the buttons of the header
-        <div className="flex items-center gap-2">
+        <div className="flex flex-wrap items-center gap-2">
 // Disk Cleanup
-      <div className="flex items-center justify-between gap-2 border-b bg-muted/20 px-4 py-2">
+      <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/20 px-4 py-2">
 // File List + Activity sidebar
-      <div className="flex flex-1 min-h-0">
+      <div className="flex min-h-64 flex-1 basis-0">
 // RemoteToolsPage.tsx, where the tool is drawn
           <FileManager
+            className="min-h-fit"
```

| File Browser | Now | With these lines |
|---|---|---|
| 640 x 400, short / long | 0 of 3 rows, 7 / 0 px | 3 of 3, 256 / 256 px |
| 800 x 450, short / long | 0 of 3, 57 / 0 px | 3 of 3, 256 / 256 px |
| 360 x 740, short: "New folder", "Upload" | half outside, fully outside | inside |
| 768 x 1024, long: "Upload" | cut off | inside |
| German, long, one file selected, 360 to 1280 px | up to 8 buttons outside; at 1280 "Upload" fully | none outside |
| 1024 and 1280, short | | pixel for pixel the same |

`min-h-fit` is passed in by `RemoteToolsPage` because `RemoteFilesPage` passes its own least height of 600 px. That page was not measured with the lines.

**`remote/RemoteTerminal.tsx`** (header, about line 1023). Measured at 360 px with a long name: "Copy selection" stands at 463 to 495 px and "Fullscreen" at 503 to 535 px, outside and not reachable. These lines were not applied or measured:

```diff
-      <div className="flex items-center justify-between border-b bg-muted/40 px-4 py-2">
-        <div className="flex items-center gap-3">
-          <TerminalIcon className="h-5 w-5 text-muted-foreground" />
-          <div>
-            <h3 className="text-sm font-semibold">{deviceHostname ?? t('remoteTerminalPage.title')}</h3>
+      <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/40 px-4 py-2">
+        <div className="flex min-w-0 items-center gap-3">
+          <TerminalIcon className="h-5 w-5 shrink-0 text-muted-foreground" />
+          <div className="min-w-0">
+            <h3 className="text-sm font-semibold wrap-break-word">{deviceHostname ?? t('remoteTerminalPage.title')}</h3>
```

**`apps/docs/src/content/docs/features/system-tools.mdx`, line 390:**

```diff
-- **Select a log.** The left panel lists all available event logs
+- **Select a log.** The left panel (on a phone, the list above the events) lists all available event logs
```

Points 21 and 7 also name files outside this package (ticket status, device tabs, software, alert delivery). Nothing was looked at there.

## Release note

Remote Tools: Registry, Scheduled Tasks and Event Log can be used on a phone and with large text. Their lists no longer shrink to nothing in a low window, long device names no longer push buttons off the screen, and the results of scheduled tasks are readable in light and dark mode.

## Pull request text

**fix(web): remote tools can be used on a phone and with large text**

## Summary

- Registry and Scheduled Tasks keep a height to show rows in, and the pane around them scrolls. In a window of 800 x 450 (1600 x 900 at 200 %) the registry list was 0 to 57 px high; it is 283 px now.
- On a phone the Event Log shows its logs above the events. Its list keeps at least 256 px below 1024 px, also with the filters open and with hundreds of logs.
- Long device and organization names no longer make the page wider than the window (717 px before, 360 px now, at 360 px), and every button of these three tools is inside it, in German too.
- The search field of Scheduled Tasks has the edge of the other fields, and its result column uses the ink tokens, readable in both themes.

With ordinary names nothing changes at 1024 x 768 and wider, except the two colour points.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** the Remote Tools page

## Type of Change

- [x] Bug fix

## Testing

- [x] Added new tests: `remoteTools.smallWindow.test.tsx` measures the contrast of each result against the theme tokens and holds the classes of the layout; two cases are new in `RemoteToolsPage.test.tsx`
- [x] Manual testing: production build in headless Chromium with made-up answers at 360, 640, 768, 800, 1024 and 1280 px, light and dark, English and German

## Checklist

- [x] No secrets, credentials, or personal data included
- [x] UI coherence: page type is a tool page; it uses the shared `Drawer`, `ErrorState`, `STICKY_TABLE_HEAD` and the ink tokens as before; 0 hand-written tables, overlays, tab strips, search boxes or formatters added
