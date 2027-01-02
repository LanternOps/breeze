## State
Finished

# Last look before main: shared parts and frame

Read: `origin/fix/shared-parts-joined-56` at `b897b9acf5`, compared with `origin/main` (merge base `c14c36eb41`). Nothing but this file was changed.

**Result: 11 findings, 6 of them to be repaired before main. The first three turn required CI jobs red.** A separate reviewer tried to refute each finding from the code. None was refuted; what they corrected is worked in.

Short forms: `W/` = `apps/web/src/components/`, `L/` = `apps/web/src/`, `A/` = `apps/api/src/`. "Red here, green on main" = the same scratch test was run on both; the scratch files are deleted.

## To be repaired before main

### 1. The Lint job is red: the "spec that no job runs" is now run
- **Where:** `.github/scripts/queue-selection.test.mjs:97-99`; cause `.github/workflows/ci.yml:6040` (commit `479de6667a`).
- **Steps:** `node --test .github/scripts/queue-selection.test.mjs` (Lint step at `ci.yml:494`).
- **What happens:** the test takes `e2e-tests/tests/document-renderer.spec.ts` as a spec that no job names. The `portal-dev-e2e` command now names it, so the list is empty and the test fails. Jobs that need `lint` (`build-web`, `portal-dev-e2e`) are skipped.
- **Should happen:** green.
- **Smallest repair:** take a spec on line 97 that no job names, such as `e2e-tests/tests/dashboard.spec.ts`. It exists, and no workflow names it.
- **Proof:** here 123 pass, 1 fail; main 124 pass, 0 fail.

### 2. The Lint and Docs Check jobs are red: the nightly names a forbidden key
- **Where:** `.github/workflows/e2e-nightly.yml:84`; guard `.github/scripts/docs-automation-retirement.test.mjs:47-59`.
- **Steps:** `pnpm test:docs-automation` (`ci.yml:330` and `:591`).
- **What happens:** the guard allows no workflow to contain `ANTHROPIC_API_KEY`. The new nightly writes a placeholder under that name.
- **Should happen:** green, with the guard as it is.
- **Smallest repair:** put the placeholder under `ANTHROPIC_AUTH_TOKEN`. By reading: compose passes it on (`docker-compose.yml:841`), and the API takes either as the sign that a model is set up (`A/services/llm/llmAvailability.ts`). The nightly itself was not run with it.
- **Proof:** fails here with "e2e-nightly.yml must not reference ANTHROPIC_API_KEY"; main 6 pass, 0 fail.

### 3. The web tests are red: two corrected places are still on a list
- **Where:** `L/lib/__tests__/baselines/controls-have-names.txt:41` and `:45`.
- **Steps:** in `apps/web`: `npx vitest run src/lib/__tests__/controls-have-names.test.ts`.
- **What happens:** one package gave these switches a name, and the list of another package still holds them. The test asks to delete both lines.
- **Should happen:** green.
- **Smallest repair:** delete `…/SecurityTab.tsx ToggleRow control 1` and `…/WarrantyTab.tsx WarrantyTab control 2`.
- **Proof:** here 1 failed, 82 passed, twice. This test does not exist on main. All other tests of the area's web folders pass (10,825).

### 4. A draft PDF still holds the line the person has just removed, with the old total
- **Where:** `W/billing/quotes/QuoteActions.tsx:1223`, `W/billing/InvoiceActions.tsx:636`. The same in Preview: `W/billing/quotes/QuoteDocument.tsx:47,:86`, `W/billing/InvoiceDocument.tsx:44,:87`. Cause: `L/lib/undoClock.ts:2`, 20 seconds in place of 6, and the clock stands while the pointer or the focus is on the message.
- **Steps:** open a draft quote or invoice, remove a line, and press Download PDF 8 seconds later.
- **What happens:** the page no longer shows the line, but its removal has not been sent. The server builds the file from its stored lines, so the file has the line and the old amount. Nothing says so. Preview shows the same until the removal is sent, then corrects itself; a downloaded file does not.
- **Should happen:** the file shows what the page shows.
- **Smallest repair:** before the download and when Preview opens, send the waiting removals and wait for them, as Send and Issue already do with `onSendWhilePending` / `onIssueWhilePending`.
- **Proof:** scratch test on `QuoteWorkspace` and `InvoiceWorkspace`, 8 seconds after the removal: here only `GET …/pdf` is sent, with no `DELETE` before it. Red here, green on main. Main has the same gap within its 6 seconds. Preview is by reading.

### 5. The audit log says "restored", "rolled back" or "synced" for work that was only queued
- **Where:** `L/lib/auditActionRule.ts:41-42` (the words of completion), used by `L/lib/auditFormat.ts`.
- **Steps:** start a Hyper-V restore and open the audit log while it runs, or after it failed on the device.
- **What happens:** these rows are written when the work is handed over, and the Result beside them is "success" as a rule. They now read:

| Action | Text now | Written at |
|---|---|---|
| `hyperv.restore` | Hyper-V: restored | `A/routes/backup/hyperv.ts:851` |
| `patch.rollback` | Patch: rolled back | `A/routes/patches/operations.ts`, about 426 |
| `backup.vault.sync` | Backup › Vault: synced | `A/routes/backup/vault.ts:405` |
| `backup.verification.run` | Backup verification: executed | on queueing |
| `edr.connection.sync`, `huntress.integration.sync`, `pax8.integration.sync`, `backup_provider.connection.sync` | …: synced | on queueing |
| `vulnerability.manual_sync`, `patch.advisory.feed_sync` | …: synced | on queueing |

- **Should happen:** "Requested a Hyper-V restore", "Queued a patch rollback", and so on.
- **Smallest repair:** give these ten codes their own text in `ACTION_DISPLAY` and `audit.actions`, like the existing `device.patch.rollback.queue`. That also corrects old rows.
- **Proof:** scratch test on `formatAuditAction`: all ten red here, all ten green on main. That the rows are written on queueing is by reading.

### 6. After a list read of more than 60 seconds, Refresh or the row actions stay blocked
- **Where:** cause `W/shared/list/useListData.ts:201,:242` (new limit, `LIST_READ_LIMIT_MS`). Pages: `W/patches/PatchInstallHistory.tsx:106,:119`; `W/admin/PatchAdvisoriesAdmin.tsx:90`; `W/admin/ThirdPartyCatalog.tsx:235,:249`; `W/peripherals/PeripheralActivityLog.tsx:113`.
- **Steps:** open the patch install history while a job runs, and let one background read take more than 60 seconds.
- **What happens:** the list ends the read as failed. The page takes `signal.aborted` as "a newer read took over" and skips its clean-up.
  - Install history: Refresh stays disabled and the 30-second reading ends.
  - Patch advisories: if it was the read after Activate, Publish or Withdraw, all row actions stay blocked.
  - Third-party catalog: reading for a test result ends.
  - Peripheral activity: the page's Refresh does nothing.

  The list's own Retry frees the page; a reload does too.
- **Should happen:** as after any failed read: Refresh is free and the next background read comes.
- **Smallest repair:** one shared helper "replaced by a newer read" = `signal.aborted && signal.reason?.name !== 'TimeoutError'`, used in place of `signal.aborted` in these `catch` and `finally` blocks.
- **Proof:** scratch tests for the install history and the advisories with an answer after 90 seconds: red here, green on main. A control with a plain 500 is green on both. The other two pages are by reading.

## Small ones

### 7. Deleting a draft shows "Draft deleted" and then a red "not found"
- **Where:** `W/billing/quotes/QuoteEditor.tsx:2028`, `W/billing/InvoiceEditor.tsx:597`; the deletion is in `QuoteActions.tsx` (about 775) and `InvoiceActions.tsx` (about 458).
- **Steps:** remove a line from a draft, then delete the draft within the time for Undo.
- **What happens:** the page sends the waiting line removal as it closes. The document is gone, the server answers 404, and a red message says so.
- **Should happen:** only "Draft deleted".
- **Smallest repair:** drop the waiting removals once the draft is deleted, before leaving the page.
- **Proof:** scratch tests for both, 8 seconds after the line removal: `DELETE /quotes/q-1`, then `DELETE /quotes/q-1/lines/l-2`, and the messages "success: Draft deleted" and "error: Quote not found". Red here, green on main (there only within 6 seconds).

### 8. A device removed on its own page stays in the device list
- **Where:** `W/devices/useDeviceRemoval.tsx:133,:149,:212`; `W/devices/DevicesPage.tsx:724`.
- **Steps:** remove a device on its page, go to Devices within 20 seconds, and wait.
- **What happens:** the list is read while the device is still there. The removal goes out later, and the list is not told. The device stays until a filter, sort or page change or a reload. The same with Delete permanently.
- **Should happen:** the row goes when the removal is done.
- **Smallest repair:** an event on `window` after a removal, which the list answers with a new read, as `SCRIPTS_DELETED_EVENT` does for scripts.
- **Proof:** scratch test on `useDeviceRemoval`, leaving the record after 8 seconds: after the `DELETE` the newly opened page gets no call. Red here, green on main (there only within 5 seconds). No device event, focus or timer that reads the list again was found.

### 9. Clone and Accept on behalf are blocked for 20 seconds or longer, with an untrue reason
- **Where:** `W/billing/quotes/QuoteActions.tsx:1297` (Clone in the menu), `:1135` (Accept on behalf).
- **Steps:** remove a quote line and open the menu.
- **What happens:** Clone is off with "Wait for changes to finish saving before cloning.", but nothing is being saved: the removal waits for Undo. While the pointer rests on the message, the wait has no end.
- **Should happen:** one press sends the removal and then goes on, as with Send.
- **Smallest repair:** call `onSendWhilePending` and hold the press until the page is quiet. Do not simply free the buttons: the server would still have the line.
- **Proof:** scratch test for Clone, 8 seconds after the removal: red here, green on main. Accept on behalf is by reading.

### 10. "Enrollment key › Permanent deletion: expired"
- **Where:** `L/lib/auditActionRule.ts:137-144`.
- **Steps:** delete the expired enrollment keys and open the audit log.
- **What happens:** `enrollment_key.purge_expired` reads as if a deletion had expired.
- **Should happen:** "Deleted expired enrollment keys".
- **Smallest repair:** an own text for this code.
- **Proof:** scratch test, red here, green on main.

### 11. A change to the docs alone can break a test that it does not run
- **Where:** `.github/scripts/path-reader-map.txt` (row missing); `packages/shared/src/utils/docsMapping.test.ts:696`.
- **Steps:** rename a docs page that a help link leads to, such as `features/ai-tasks.mdx`, in a pull request that changes only docs.
- **What happens:** the test now reads the docs folder, but a docs change does not select it. The pull request is green, and the next one with code is red.
- **Should happen:** the docs change itself is red.
- **Smallest repair:** the row `packages/shared/src/utils/docsMapping.test.ts apps/docs/src/content/docs/*`, and the exact lists in `ci-pr-selection.test.mjs:230` and `classify-pr-paths.test.mjs:50,:270`.
- **Proof:** with the page moved away, 1 of 223 tests fails ("no page for /features/ai-tasks/"). `classify-pr-paths.sh` for that file gives `code=false` and does not name the test.

## Not proven

- `W/layout` dock: after a page change, focus that returns to the page may close an open dock.
- The selector `header [aria-pressed]` of the dock also fits the sound button of the notifications.
- The command palette and an open drawer or dialog have the same layer (`z-50`); which is on top was not seen in a browser.
- A dashboard without cards seems to lose its page links as soon as a "Recently viewed" entry exists.
- `L/lib/i18n` `startNewFrameInEnglish`: a possible race for other languages than English while the page starts.
- Questions that read in several steps with `useRead` now share 30 seconds in total, such as `AddToPolicyDialog`, `MoveUserToOrgDialog`, `OrgUsersTab`, `PamRuleModal`, `TargetSummary`.
- `W/sensitiveData/useFindingsSource.ts:72` and `W/flows/FlowsPage.tsx:123` have the pattern of finding 6 with a milder result: the page's own message is missing.
- `L/styles/globals.css` has no `u-min-h-px-420`, which `minHeightPxClass()` can return. No chart found today uses that height.
- The e2e nightly leaves out the Wisp and SNMP specs, and no step was found that tells anybody about a red night.
- `portal-dev-e2e`: 18 specs with two workers in 45 minutes was not timed.
- `e2e-tests/narrow-windows/stage.ts` passes over every React error 418, so also a real one.
- `flows/triggerIds.ts:35` and `configPolicyAutomationTriggers.ts:144` compare time zones by spelling; two names of one zone count as different if a trigger comes without an id.

## What was run

- The tests of the area's web folders (finding 3 is the only red one), all tests of `packages/shared` (green), and the tests of the three changed API jobs (green).
- All `.github/scripts/*.test.mjs` (findings 1 and 2 are the only red ones) and the scripts of the Lint job that need no stack.
- Keys used in the changed files against the English texts: none missing. Trial merge with `origin/main`: no conflict and no double key in the merged texts.
- Type check of `apps/web`: green. The other packages were not type checked.
- **Not run:** build, browser tests (also not the new narrow-window guard), integration tests, and the nightly.

## Not read, or only in part

No statement is made about these.

- Test files and their baselines in the area (about 160): only those named above.
- Language files: by script only.
- `L/styles/globals.css`: the generated classes by script only.
- `.github/workflows/ci.yml`: only the changed jobs.
- `e2e-tests/narrow-windows/answers/`: `operations.ts`, `service.ts` and `devices.ts` mostly not; the end of `organizations.ts` not.
- Only the changed places and excerpts:
  - `W/layout`: CommandPalette, Sidebar, OrgSwitcher, OrgSwitcherPane, orgSwitcherDestinations, Header, NotificationCenter, KeyboardShortcutsHelp, ChordIndicator, Breadcrumbs.
  - `W/dashboard`: DashboardPage, AlertsFeed, SecurityPostureCard, DashboardGroupsCard.
  - `L/lib`: intentApprovals, orgReadiness, dashboardGroups, palettePages, paletteIndex, settingsCatalog.
- Shared parts for which fewer than three pages that use them were read: keepSelectionOverSearch, selectAllRows, opensPage, BulkBar, SelectBoxes, ListTable, ListCards, ListSortSelect, ResponsiveTable, SortableTh, OrgRequiredState, ActiveChips, SiteLimitNotice, usePageOfSet, useSecondFactorStepUp, OverflowTabs, InheritedField, EntityLink, ActionMenu, PageHeader, titleWhileCut, ContactResponsibilitiesCard, Switch, TimezoneSelect.
- `apps/web/DESIGN.md`: in part.
- No change in this branch, so nothing to read: `W/common`, `packages/office-addin-core`, `A/utils`, `A/db`, `A/index.ts`.
