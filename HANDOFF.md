# Handoff: device record, messages and heads of lists after the second walk

Branch `fix/device-record-and-shared-second-walk`, from `origin/fix/shared-parts-joined-52`. One commit for each point. No pull request is open.

| Point | State | What |
|---|---|---|
| 1. Keydown without `key` | fixed now | `bareKeyGuard.ts`, and the same guard in `AiChatSidebar`, `CommandPalette` and `HelpPanel`. The other window and document listeners only compare `key`, so they cannot throw. |
| 2. Head above the row buttons, tint of a ticked row | fixed now | One constant, `STICKY_HEAD_SHADE` in `shared/list/parts.ts`, used in `ListTable` and the three named pages. The tint goes through to the end and covers what scrolls under it. |
| 3. Message with a button | fixed now | Undo follows the rule that the other buttons already had: below a long text, beside a short one. |
| 4. Program words | anomaly kinds: fixed now. Cores: was fixed already | Seven kinds in 8 languages; an unknown kind is shown with spaces. "8 cores / 16 threads" already has its keys `coreCount` and `threadCount` (`DeviceInfoTab.tsx`, about 1321). |
| 5. Filter with an empty version | request: fixed now. Enter: left | Enter needs two files that are not mine. The lines were tried and are below. |
| 6. "Assign" for a reader | fixed now | Only with `organizations:write`, which the contact routes ask for. |
| 7. Two sentences run together | fixed now | One sentence, 8 languages. |
| 8. Cleanup of the system | fixed now | The focus goes to the running line, then to the result. "C: 1 KB freed". |
| 9. Card of a group | fixed now | `gap-2`. |
| 10. Details of an execution | fixed now | Starts on Close. |
| 11. Requests that are always refused | fixed now | None of them is sent from the device page for a person with only `devices:read`. |

## Deviations

1. **Point 11 names no files.** I took the files that send the requests: `DeviceBackupActivityBadge`, `AdminSessionManager`, `Sidebar`, `CommandPalette` and `stores/orgStore.ts`, and added `lib/refusedRead.ts`.
2. **Point 11, `/backup/jobs`.** The route asks a partner user for `organizations:read`, and an organization user for that or `backup:read`. The gate follows the route, not the wording of the point.
3. **Point 11, old rights.** The browser keeps the list of rights from the sign-in. So that a changed role is not missed, `AdminSessionManager` and `fetchSites` have a "no" confirmed by one `GET /users/me` for each page. That request is new for people without the right. Without an answer the request goes out as before. `Sidebar`, `CommandPalette` and the backup badge use the stored list and follow when it is renewed.
4. **Point 11, Backup tab.** Its own reads stay: their refusal produces the text that says there is no permission.
5. **Point 11, tests.** Six older sidebar tests and two palette tests described a person without `organizations:read` who still got an answer from `partners/me`. Their rights now match the route; one of them no longer waits for the request.
6. **Point 5.** A version that does not start with a number is still sent, and the server refuses it.
7. **Point 8.** If the start is refused, or the reading of a run breaks off, the focus stays where it falls today. The error itself is announced.
8. **Point 10.** Close, not the heading: Shift+Tab from a heading would leave the window.
9. **Point 2.** `OrgConnectedAppsPage` has no test file. Its head was measured in the browser.
10. **History.** After the review I folded the fixes into the commits of points 8 and 11, corrected the message of point 9, and force-pushed this branch once.

## Checks

| Check | Result |
|---|---|
| All web tests, in two batches | 3,758 of 3,758 files ran: first 1,564 (the changed folders and every test that reads source from disk), then the other 2,194 |
| First batch | 1,560 files passed, 4 failed. Three sidebar files were old test data (deviation 5) and pass now. The fourth is described below. |
| Second batch, on the final code | 2,193 passed, 1 failed (below) |
| First batch again, on the final code | 92 files of point 11 and point 8, and 516 files that use the store, the rights or the changed parts: all pass |
| `npx astro check` | 7,266 files, 0 errors, 0 warnings |
| `pnpm pre-pr` | 82 passed, 0 failed (its first run failed in `golangci-lint` only, because a system header was missing) |
| API, contract and integration tests | not run: no route, service or table changed |
| Reviewer | one round. Fixed: old rights (point 11), the cold page load (point 11), rights that arrive late (`fetchSites`), and a page that could jump (point 8). Not taken: the other tables and the focus after a broken-off run, both noted here. |

**Two tests fail on the starting branch as well**, run there alone. I did not change them:
- `components/devices/deviceTabFilters.address.test.tsx`: "gives up on a server that never answers, and offers Retry"
- `components/callerVerification/CallerVerificationPolicyForm.typingRace.test.tsx`

## Measured in the browser

The built application with the made-up answers of `e2e-tests/narrow-windows`, before and after.

| Point | Before | After |
|---|---|---|
| 2, head, light | 237,239,242 beside 246,247,249 | the same colour, all four lists |
| 2, head, dark | 33,37,48 beside 24,28,38 | 25,29,38 beside 24,28,38 (one step of rounding) |
| 2, ticked row, light | 252,252,253 beside 241,243,250 | the same colour |
| 2, ticked row, dark | 19,23,32 beside 23,27,42 | 22,28,41 beside 23,27,42 |
| 2, text that scrolls under | hidden | hidden: the same picture at 4 scroll places |
| 3, long text at 360 px | beside; 4 lines (English), 5 (German) | below; 2 lines (English), 3 (German) |
| 3, long text at 1280 px | beside; 3 and 4 lines | below; 2 and 3 lines |
| 3, short text | beside | beside, unchanged |
| 9, gap at 360 px | 0 px, English and German | 8 px |
| 8, focus after confirming by keyboard | top of the page | the running line, then the result |
| 10, first focus | the window itself, with Stop as the first button | Close; Escape goes back to the button that opened it |
| 11, only `devices:read` | `effective-settings` 2×, `partners/me` 2×, `backup/jobs` 1× | none; the text of the page is the same |

- Widths: points 3 and 9 at 360, 768, 1024 and 1280 px in English and German. Point 2 in both themes: the devices list at all four widths (in German at 1024; at 360 px it shows cards, so there is no table), the other three lists at 768 and 1280 px in English.
- `/orgs/sites` did not go out on this stage, before or after. Its gate is shown by the store tests only.

## Seen red

28 of the new and changed cases failed before the fix, for the expected reason: "Cannot read properties of undefined (reading 'length')", a missing class, the button in the row, the English kind, a request too many, the link that was there, the two sentences, the focus elsewhere, the double colon. Points 2 and 9 are layout: point 2 has class tests and measurements, point 9 only measurements. The tests of `lib/refusedRead.ts` were written together with it, after the review, and were not seen red.

## To look at in a browser

1. Filter "Software Version" on the devices list, with real suggestions of the browser: choose one. No error in the console. Needs software in the inventory.
2. The same filter: type a name only. The line below asks for a complete condition, and no request goes out.
3. Devices list in both themes with two ticked rows: scroll sideways and compare the last column. Needs a window in which the table is wider than its card.
4. Resolve an alert with a long name, then look at the message with Undo at 360 px. Needs an open alert.
5. Anomalies of a device in German. Needs an open anomaly.
6. Details tab and Backup tab as a person with only `devices:read`. Needs a device without responsible contacts, and an external backup provider.
7. System cleanup on a Windows device, by keyboard only, with a screen reader: the running line and the result are read. Needs an online device and `devices:execute`.
8. Details of a running script: the focus is on Close. Needs a run that takes a while.

## Decisions for the owner

1. **The tint of a row under the pointer also stops before the buttons** (`ListTable.tsx`, about 246). The point spoke of ticked rows only. Recommendation: fix it with the next change of that file, in the same way.
2. **The stored list of rights is not renewed before the next sign-in.** Navigation and buttons depend on it as well. Recommendation: renew it once for each page in the shell; the confirmation in `lib/refusedRead.ts` could then go.

One private note for the orchestrator: `AdminSessionManager.tsx`

## Lines for files of others

**Point 5, Enter in the version field.** Tried here with the 32 test files of both filter folders (573 tests, all pass); the new test is red without the two lines. `data-single-value` is not used, because it also decides where the first focus goes.

```diff
--- a/apps/web/src/components/filters/ValueInput.tsx
@@ software.version, the input of the version
             data-testid="software-version-value-input"
+            data-enter-applies=""
--- a/apps/web/src/components/filters/enterKey.ts
-  return event.target.hasAttribute('data-single-value');
+  return event.target.hasAttribute('data-single-value') || event.target.hasAttribute('data-enter-applies');
--- a/apps/web/src/components/shared/filter/enterApplies.test.tsx
+  it('applies a software version from the box of its version, not from the one of its name', async () => {
+    const seen = show();
+    await add('software.version');
+    const editor = within(get('chip-software.version-editor'));
+    await userEvent.type(editor.getByTestId('software-version-name-input'), 'Example Reader{Enter}');
+    expect(seen.sets).toEqual([]);
+    await userEvent.type(editor.getByTestId('software-version-value-input'), '1.2{Enter}');
+    expect(seen.sets).toHaveLength(1);
+    expect(query('chip-software.version-editor')).toBeNull();
+  });
```

**A name without a version can still be applied.** `lib/filterConditionCompleteness.ts`, about 94, accepts a name alone, and its own test says so. If that is not wanted: `if ('name' in o) return !isBlank(o.name) && (!('version' in o) || !isBlank(o.version));`. Not tried. `withoutMissingVersions` in `FilterPreviewFooter.tsx` could then go.

**The same dark head (point 2)** stands in these files. Put `${STICKY_HEAD_SHADE}` from `components/shared/list/parts` in place of `bg-muted`. Not tried.
- `settings/OfficeAddinBindingsPage.tsx:109`
- `security/VulnerabilitiesPage.tsx:614`
- `cisHardening/CisListView.tsx:27`
- `configurationPolicies/ComplianceStatusTab.tsx:178`
- `pam/ui.tsx:37`
- `remote/ProcessManager.tsx:339` and `remote/ServicesManager.tsx:378`: these have `sm:max-xl:bg-muted`. Write the class in full with that prefix, because a class put together at run time is not built.
- `admin/LlmProviderCatalog.tsx:649`: its head is `bg-muted/50`, so the mix there is 50%.

**The English kind of an anomaly (point 4)** also stands in `fleet/FindingEvidence.tsx:45`: use `anomalyKindLabel(kind, t)` from `devices/AnomalyEpisodeCard`. Not tried.

**Documentation:** no lines. Nothing that it describes changed.

## Release note

- Choosing a suggestion of the browser in a filter no longer causes an error.
- In lists, the column with the row buttons has the same shade as the rest of the head and of a ticked row.
- A long message shows its Undo button below the text.
- The kinds of anomalies on a device appear in your language.
- The system cleanup and the details of a script run are easier to use with the keyboard.

## Pull request text

fix(web): device record, messages and heads of lists after the second walk

A walk through the running product found eleven small faults around the device record, the messages and the lists. This changes only the web application: no route, table or permission changes.

- A `keydown` without `key`, which browsers send when a suggestion is taken, no longer breaks the keyboard shortcuts.
- The fixed last column of a list has the shade of its row, in the head and in a ticked row.
- Undo stands below a long message.
- The kinds of anomalies are translated into 8 languages.
- The filter preview waits for the version of a software.
- "Assign" on the Details tab shows only with `organizations:write`.
- The external backup card says in one sentence that it may not be read.
- The focus follows a system cleanup, and a drive has one colon.
- The line above the members of a static group has a gap.
- The details of a run open with the focus on Close.
- The device page no longer sends requests that the API always refuses. A stored "no" is confirmed by one `GET /users/me` before the session timeout or the list of sites relies on it.

**Tests:** all 3,758 web test files ran, `astro check` has 0 errors, and `pnpm pre-pr` passes. Two test files fail on the base branch as well. Colours, widths, focus and requests were measured in a browser before and after.

Refs #14905
