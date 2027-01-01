# Handoff: device record, confirm dialog and sign-in page details

Branch `fix/device-tab-details`, refs #13119. **No pull request was opened** (as the brief asks); its title and text are under "Pull request text".

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | Device record and others | Sticky table heads let the rows shine through | fixed | 17 heads in 14 files. New guard test, no exceptions. |
| 2 | Patches tab, topology card and others | Dates in US form with German chosen | fixed | Shared formatters in all named places and all of `components/topology`. The list of allowed files is 4 shorter. |
| 3 | Device record, Patches tab | Focus lost after Escape closes a dialog | fixed | The loss was in the second question (held version), and in browsers that do not focus a pressed button. |
| 4 | `ConfirmDialog` | `message` inside a `<p>` | fixed | Now a `<div>`. There was **no** `aria-describedby` to keep, see "Deviations". |
| 5 | `/login` | React hydration error | fixed | The cause is the copyright year in the left panel, not a store. |

None was fixed already, none needs the API, none was left out.

## What was asked for and where it stands

- **1:** same look, opaque, light and dark. `components/shared/stickyTableHead.ts` holds the class. Besides the named files: ComplianceStatusTab, RegistryEditor, FileManager, EventViewer, ScheduledTasks, TrashView, MonitorDetailModal and the software DeviceDrawer. Guard: `no-see-through-sticky-header.test.ts`.
- **2:** DevicePatchStatusTab, DeviceWarrantyCard, UnassignedDevicesPage, ManagementControllerCard, TimeSyncEnforcement, CustomFieldImportPreviewTable, and the topology inspector, evidence, diagnostics, explanation, template and operations parts. A date without a time stays on its day; the Patches tab keeps the device's time zone.
- **3:** `hooks/useDialogReturnFocus.ts`. The focus goes to the button that asked; if that is gone or disabled, to the heading of its table. A focus the person moved stays. The install buttons themselves are untouched, for the two other pull requests.
- **4:** every `ConfirmDialog` caller was listed with the TypeScript parser. Two pass block elements: the held-version question of the Patches tab and the UniFi key question. All others found pass text, `span`, `strong` or `code`.
- **5:** the panel read the year from the clock on both sides. Around New Year the server (UTC) and a browser in another time zone are in different years, and then every visit logs the error. The layout now reads the year once and passes it in.

## How point 5 was found

Local dev server, real Chromium. With the same year on both sides, `/login` and `/login/<slug>` logged no hydration error in English, German and Turkish, light and dark, with and without partner branding, on a first load and after a reload. With the browser in a zone that was still in the old year: "server rendered text didn't match", `+ 2026`, `- 2027`, in `AuthPanelBranding`. After the fix that case is clean. **If the error is still seen on a day when both sides are in the same year, there is a second cause that did not show here.**

## Review summary

Review run: in-session reviewer subagent. No high or medium findings, four low ones, all fixed:

1. FileManager: the "drop files" hint had the same layer as the new head. It is now above it.
2. The guard accepted `bg-muted/40 dark:bg-card`. It now refuses a see-through colour under any variant.
3. The sign-in hydration test rendered its server half with a `window`. It now has none there; checked by putting the old mistake back into `LoginPage`, which turned the test red.
4. The name of that test said "form" where the first render is the placeholder.

## Checks

| Check | Result |
|---|---|
| Changed folders, `shared`, `hooks`, `layouts`, `lib/__tests__`, `lib/i18n`, `locales`, and all 200 tests that read the source from disk | 1,120 of 3,291 web test files ran: 1,119 passed, 1 failed (18,689 tests passed, 1 failed) |
| That one failure, `DeviceGroupsPage.dynamicGroups`: it looked for the question in a `<p>` | test adapted; it and related folders ran again: 165 files, 2,560 tests passed |
| `astro check` | 0 errors, 0 warnings |
| ESLint on the changed files | clean |
| `pnpm pre-pr`, complete, after the last code change | 61 passed, 0 failed, 0 skipped |
| Head colours old against new, in Chromium | equal to within 1 of 255 per channel, light and dark |

Seen red before the fix: the guard (17 heads), the German date tests for all seven places, the focus tests (4 of 5 on the Patches tab and both of the hook; the fifth guards what already worked), the `ConfirmDialog` test (invalid nesting), the three panel hydration tests and the layout test. Two tests were first wrong themselves and were corrected, then seen red: the held-version focus tests (jsdom keeps the focus on a disabled button, a browser does not) and the field import test (its row was not opened).

Refused calls: none.

## Deviations

- `ConfirmDialog` has no `aria-describedby` on `main`, so there was nothing to keep. None was added.
- While an install request runs, the button is disabled and the focus now waits on the heading of the table. Before, it was lost there.
- For the two buttons that install all patches, the heading used when the button cannot take the focus is that of their own card, "Patch Controls": they are not in a table.
- The heads also got `z-10`. Without it, positioned cells were drawn over the head.
- One line was added to `apps/web/DESIGN.md` about the new head class.
- No text and no locale key changed. No documentation page names anything that changed.

## Not verified

- No running stack: the Patches tab, topology card, remote tools and other pages were not opened in a browser with data. The heads were checked as markup with the real styles.
- Keyboard focus was tested in jsdom only, not in Safari or Firefox.
- Production build of `/login` (the dev server was used).
- The other 2,171 web test files and the API suites: left to the CI.
- Playwright specs were not run. None uses a control that changed.

## Please look at in a browser

1. Device record with many pending patches, Patches tab, light and dark: scroll each table; no row shows behind its head. The same on Software, Change history, Compliance, IP history and Network connections.
2. Remote tools, Files: scroll, then drag a file over the list; the hint lies over the head. Also Registry, Event log, Scheduled tasks and the trash.
3. Console in German: Patches tab (released, installed, held until), a node on the topology card, the warranty card, Unassigned devices.
4. Patches tab, keyboard only: install a patch whose version is held, confirm the first question, press Escape on the second. The focus is on the install button of that row.
5. UniFi integration, remove a key that has mapped sites: the question shows its list as before.
6. `/login` with the browser set to a zone that is in another year than UTC, or with a shifted clock on the server: no error in the console.

## What the next waves must know

- A sticky table head uses `STICKY_TABLE_HEAD` (or `STICKY_TABLE_HEAD_ON_PAGE` off a card). The guard has no exception list.
- `AuthPanelBranding` requires `year`.
- `message` of `ConfirmDialog` is in a `<div>`; a test must not look for a `<p>`.
- `useDialogReturnFocus` is for a page where a second question follows from the answer to a first one.

## Release note

Table headers on the device record and in the remote tools no longer let scrolled rows show through, and dates on the Patches tab, the topology card, the warranty card and unassigned devices follow the language you chose. After you close a question on the Patches tab with Escape, the keyboard focus is back on the button you used.

## Decisions for the owner

- Should `ConfirmDialog` name its message with `aria-describedby`, so that screen readers read the question when it opens? It touches every confirm dialog, so it was not added here. Recommendation: yes, as its own change.

## Pull request text

fix(web): opaque sticky table heads, dates in the chosen language, and focus after a question

```
Refs #13119

Five small faults on the device record, the confirm dialog and the sign-in page.

**What changes**

- **Sticky table heads are opaque.** They look the same, light and dark, but scrolled rows are no longer read through them. 17 heads in 14 files. A new guard test refuses a see-through sticky head and has no exceptions.
- **Dates follow the console language** on the Patches tab, the topology card, the warranty card, unassigned devices, the management controller card, time sync and the custom field import. They use the shared formatters. A date without a time stays on its day, and the Patches tab keeps the device's time zone. The list of files allowed to format dates by themselves is four shorter.
- **Patches tab: the focus returns after a question closes.** It goes to the button that asked, or to the heading of its table if the button is gone or disabled. This also holds for the second question about a held version.
- **`ConfirmDialog` holds its message in a `<div>`**, so that a list in it is valid HTML.
- **`/login` no longer logs a hydration error when the server and the browser are in different years.** The left panel read the copyright year from both clocks. The server now reads it once and passes it on.

No setting, no text and no locale key changes.

**Evidence**

- Web tests of the changed folders, `shared`, `hooks`, `layouts`, `lib/__tests__`, `lib/i18n`, `locales` and every test that reads the source from disk: 1,120 files, 1,119 passed. The one failure looked for the confirm question in a `<p>`; it was adapted and ran again with related folders (165 files, 2,560 tests passed).
- New tests were seen failing before each fix.
- `astro check`: 0 errors, 0 warnings. `pnpm pre-pr`: 61 passed, 0 failed.
- In Chromium: the sign-in error was reproduced with the browser in the old year and is gone; old and new head colours differ by at most 1 of 255 per channel.

**Not verified**

- The changed pages with real data in a browser.
- Keyboard focus in Safari and Firefox (tested in jsdom).
- The remaining web test files and the API suites are left to CI. Playwright specs were not run; none uses a control that changed.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
```
