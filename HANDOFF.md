# Handoff: components of the web application that nothing shows any more

| # | page | finding (its code, then a few words) | result | note |
|---|---|---|---|---|
| 1 | sign-in area | U1 `auth/RecoveryCodes.tsx` | fixed now: deleted | Recovery codes are shown by `ForcedMfaSetupPage.tsx` and `MFASettings.tsx`. The text `recoveryCodes.title` stays, the first one uses it. |
| 2 | billing lists | U1 `billing/bulk/useBulkSelection.ts` | fixed now: deleted, with its test | The folder `billing/bulk` is empty now and gone. |
| 3 | Breeze defaults | U1 `configurationPolicies/breezeDefaultsTexts.ts` | left: kept on purpose | Exists only for a test (`BreezeDefaultsPage.test.tsx`); its header says so. |
| 4 | policy editor | U1 `featureTabs/LegacyFreezeNotice.tsx` | fixed now: deleted | Its cases in `notices.test.tsx` and `shared/samePageLinks.test.tsx` went with it. |
| 5 | policy editor | U1 `featureTabs/disclosureKeyboard.ts` | fixed now: deleted | No importer at all, not even a test. |
| 6 | dashboard | U1 `dashboard/DashboardCustomizer.tsx` | fixed now: deleted | `docs/testing/ui-coherence/dashboard-reports/home.md` says "which nothing mounts". |
| 7 | Devices list | U1 `devices/customFieldColumnVisibility.ts` | fixed now: deleted, with its test | Belonged to the old Devices list. |
| 8 | Devices list | U1 `devices/deviceCsvExport.ts` | fixed now: deleted, with its test | The list exports through the server (`devices/list/deviceListExport.ts:82`). Three comments in `apps/api` still name the file, see "Lines for others". |
| 9 | Printers | U1 `monitoring/printers/oldPrinterRules.ts` | left: kept on purpose | Added 2027-01-01, only for tests; its header says so. |
| 10 | customer portal parts in `web` | U1 `portal/{AssetCheckout,AssetHistory,CustomerDeviceList,PortalHeader,PortalLoginForm,PortalSidebar}.tsx` | fixed now: deleted | And what only they used: `portal/BrandingProvider.tsx`, `portal/DeviceStatusCard.tsx`, the whole `portal.json` in 8 languages. The real portal is `apps/portal`, untouched. |
| 11 | customer portal parts in `web` | `portal/PasswordResetForm.tsx` (not ours) | was fixed already | Gone in `fix/shared-parts-joined-38` (2ba8d756b2). |
| 12 | remote access | U1 `remote/ConnectVncButton.tsx` | fixed now: deleted, with its test | The VNC way that people use is in `remote/ConnectDesktopButton.tsx`, untouched. |
| 13 | settings | U1 `settings/PartnerSettingsCard.tsx` | fixed now: deleted | The text `partnerSettingsCard.description` stays: `lib/settingsCatalog.ts:75` uses it. Not the same as `WispPartnerSettingsCard.tsx`, which is in use. |
| 14 | record pages | U1 `shared/record/recordRoots.ts` | left: kept on purpose | Exists for the guard `record-pages-use-record-layout.test.ts`; `docs/agents/ui-coherence.md` rule 13 tells people to register pages there. |
| 15 | Scripts | U2 `ScriptTagManager.tsx`, `ScriptCategoryTree.tsx` | fixed now: deleted, with their tests | Only `scripts/index.ts` named them, and nothing imports that file. |
| 16 | Scripts | U2 `ScriptTemplateGallery.tsx` | fixed now: deleted | As above. |
| 17 | other folders | U2 two of a page: what else no page reaches | left: not named in the brief | 10 components, 3 helpers and 14 `index.ts` files, listed below. |

## State

Done. The work is on `chore/unused-web-components`. **No pull request was opened**, as asked. No command is left running.

Base: started on `fix/shared-parts-joined-22`, then merged `fix/shared-parts-joined-38` once, as the later message asked. There were no conflicts.

In numbers, against `fix/shared-parts-joined-38`: 26 code and test files and 8 `portal.json` deleted, 183 text keys gone from each of the 8 languages, 6,596 lines less.

## The proof for each deleted file

A script (not committed) parsed all code of `apps/web/src` and followed imports, exports, type imports, dynamic imports and `new URL(…, import.meta.url)` from `src/pages`, `src/layouts`, the middleware, the workers, the Sentry configuration and the scripts of `apps/web`. The globs outside tests read only `locales/*/*.json`. The only dynamic import with a computed address loads extensions (`lib/extensions/registry.ts`), not files of `src`.

For **every** file in the table marked "deleted", and for `BrandingProvider` and `DeviceStatusCard`, all of this holds:

- no import from a file that stays, static or dynamic, and no glob that matches it;
- the name was searched in the whole repository (every workspace, `e2e-tests`, `ee`, `scripts`, `.github`, `docs`). What is left are the comments and the mapping line under "Lines for others", finished plans and test notes under `docs/`, and files of the same name in `apps/portal`;
- no text in `docs/` says that it is kept for later;
- `git log`: none was added in the last 60 days. `deviceCsvExport.ts` is the youngest (2026-11-01). It was a working part of the old Devices list, not a part for later.

Kept: **only for tests** `breezeDefaultsTexts.ts`, `oldPrinterRules.ts`, `recordRoots.ts`. **Added for something later** (last 60 days): none of the named files. `components/security/threats/**` (13 files and a test kit) is still reached from no page in the new base; the brief says that it is going to be shown soon, so it was not touched.

After the deletions the script ran again on the new base: nothing that only the deleted files used is left as a file.

**Text keys:** 183 keys in each of the 8 languages (`auth` 8, `common` 48, `policies` 3, `portal` 47 with the file itself, `remote` 15, `scripts` 61, `settings` 1). For each key: no use of the key, of `namespace:key` or of its parent as a composed key, in any workspace.

**Baselines, all made tighter:** `humanizedKeyBaseline.json` (33 entries less), `controls-have-names.txt` (6 lines less), one line of `no-bare-hash-anchor.test.ts`, and in `translationCoverage.test.ts` the limits for `common` and `scripts` go down by exactly the removed duplicates; the `portal.json` rows are gone.

## What else no page reaches (not deleted)

The brief limits the package to the named files while others work in the same folders, so these stay. Paths are under `apps/web/src`.

| File | Who still names it |
|---|---|
| `components/alerts/AlertCorrelationView.tsx` | `alerts/index.ts` |
| `components/audit/AuditExport.tsx` | `audit/index.ts`, its test |
| `components/devices/DeviceFilters.tsx`, `DeviceMetricsChart.tsx` | `devices/index.ts` |
| `components/filters/ModeToggle.tsx` | `filters/index.ts` |
| `components/remote/RemoteTerminalPage.tsx` | `remote/index.ts` |
| `components/reports/DashboardWidgets.tsx` | `reports/index.ts`, its test |
| `components/security/SecurityPolicyEditor.tsx` | `security/index.ts`, two tests |
| `components/settings/BrandingEditor.tsx`, `RoleSelector.tsx` | `settings/index.ts`; `BrandingEditor` has a test |
| `hooks/useAdvancedFilterIds.ts` | its test |
| `lib/hydration-safe.ts` | nobody |
| `lib/executionRefusedFields.ts` (added 2026-10-13) | its test, which compares it with the API; `.github/scripts/classify-pr-paths.sh:280` names that test |
| `index.ts` in `alerts`, `audit`, `automations`, `backup`, `devices`, `filters`, `integrations`, `remote`, `reports`, `scripts`, `security`, `settings`, `snmp`, `software` | nobody imports these files |

Not waste: `lib/runActionAllowlist.ts` and `topology/topologyFetchAllowlist.ts` (guard tests read them), and the test kits and fixtures.

## Lines for others

- `scripts/docs-review/mapping.json:3473`: remove the entry for `apps/web/src/components/portal/BrandingProvider.tsx`. `features/branding.mdx` stays covered by the other entries.
- `apps/api/src/services/deviceAttentionCounts.ts:118`, `deviceListQuery/export.ts:24`, `deviceListQuery/export.parity.test.ts:8`: comments name `deviceCsvExport.ts` as today's exporter. Say "the former web exporter". Nothing reads the file.
- `components/remote/ConnectDesktopButton.tsx` (about line 1151): the comment says "matching ConnectVncButton".
- `lib/utils.ts`: `gridColStartClass`, `gridColSpanClass`, `gridRowStartClass`, `gridRowSpanClass` have no user now. `components/devices/diskUsage.tsx`: `displayedDiskPercent` is used only inside its own file, so `export` can go.

## Deviations

- `shared/samePageLinks.test.tsx` and `scripts/index.ts` are not named in the brief. Each lost only the lines that named deleted files; without that they do not compile.
- No new test. The package only removes code, so there was no new behaviour to see red. The existing guards did the checking.

## Checks

| Check | Result |
|---|---|
| Web tests `src/lib/i18n`, `src/locales` | 60 of 61 files pass; 1,440 of 1,441 tests. Red: `keyUsage.test.ts`, see below |
| Web tests of `auth`, `configurationPolicies`, `dashboard`, `devices`, `remote`, `scripts`, `settings`, `shared`, all of `src/lib/__tests__`, and every web test that reads the source from disk | 1,393 of 1,394 files pass; 24,903 of 24,905 tests, 1 todo. Red: one test of `ScriptEditPage.saved.test.tsx`, see below |
| `controls-have-names` and `no-bare-hash-anchor`, again after the last change | 2 of 2 files, 99 tests |
| `pnpm pre-pr`, complete, after the last change | 79 pass, **2 fail**, see below. It compares with `main`, so it also covers what the base branch changed |
| In it: ESLint and `astro check` of the web application | pass |
| Docs search (`apps/docs/src/content/docs`) | nothing describes a deleted control; no change |

All of these were run on the merged state. `billing/bulk` and `portal` have no tests left, because the folders are gone.

**What was red:**

- `src/lib/i18n/keyUsage.test.ts`: `Pax8OrderBuilder.tsx:314` has a composed key without the `/* i18n-dynamic */` mark. **The plain base branch fails in the same way** (run there, too). The file is not ours, so it was not changed. CI will be red until somebody adds the mark directly before the argument of that `t(…)`.
- `ScriptEditPage.saved.test.tsx`, "the person chose to stay for other work on the page: the edits are guarded again at once": red once in the long run, then green three times of three alone. This branch changes neither the test nor the script editor. It looks like a test that depends on timing; that was not proved.
- `pre-pr`, typecheck of `@breeze/api`: stopped by the system for lack of memory. **Not passed, left to CI.** This branch changes nothing in `apps/api` or `packages/`.
- `pre-pr`, `golangci-lint`: cannot compile because the system header `pcap.h` is not installed. Left to CI; no Go file changed here.

Refused calls: none.

## Review

Review run: in-session reviewer subagent, on the diff against `fix/shared-parts-joined-38`. One real finding, fixed: six stale lines in `controls-have-names.txt`. Its smaller points are under "Lines for others". It found no remaining import, no used key removed, no lost coverage of code that ships, and no baseline loosened. The six-line fix itself was not reviewed again.

## What was not verified

- Nothing was looked at in a browser.
- No Playwright spec was run. No spec names a deleted file or a test id of one, so none was changed.
- The whole web suite, the production build and the API suites are left to CI. Nothing under `apps/api` or `packages/` changed.

## What to look at in a browser

Each page must look exactly as before, and no raw key such as `scriptList.filters.allLanguages` may appear.

1. `/scripts` with a few scripts, some with tags and categories: filters, tags and categories work.
2. `/settings`: the card "Partner" still has its description (the one text of the deleted card that stays).
3. Sign in as a user who must set up MFA: after the setup the title over the recovery codes is there.
4. `/devices` with a custom field defined: choose columns, then export to CSV.
5. A device that is online: the Connect button and its menu, and the VNC fallback on a Mac if one is at hand.
6. `/` (dashboard), and a configuration policy with its Monitors tab.
7. Repeat 1 and 2 in German.

## Decisions for the owner

1. **Delete the other unreachable files too?** Recommended: yes, as one small follow-up when the folders are quiet, with the `index.ts` files first (nobody imports them, and they are what hides the unused components from a search). `executionRefusedFields.ts` needs a look first: it was written so that a picker can say early why a group is refused.
2. **A guard against new unreachable files?** Recommended: yes, a test with a baseline like the other guards. This list would be its first baseline.

## What the next waves must know

- `apps/web` has no text namespace `portal` any more. Customer portal texts belong in `apps/portal`.
- A branch that changes one of the deleted files will conflict. Take the deletion.

## For each point

- **U1: closed.** Every named file is deleted or kept for a stated reason.
- **U2: open.** The three named Scripts components are gone; the unreachable files listed above, which the brief does not name, are still there.

## Release note

Nothing changes for people who use Breeze: this removes web code that no page showed.

## Pull request text

Title: `chore(web): delete components that no page shows`

```
## Summary

- Deletes 20 components and helpers of the web application that no page reaches, with the tests that covered only them.
- Deletes the texts that only they used, in all 8 languages, among them the whole `portal` namespace (the customer portal is `apps/portal` and has its own texts).
- Makes the guard baselines tighter to match. No page changes.

Deleted in `apps/web/src/components`: `auth/RecoveryCodes`, `billing/bulk/useBulkSelection`, `configurationPolicies/featureTabs/LegacyFreezeNotice` and `disclosureKeyboard`, `dashboard/DashboardCustomizer`, `devices/customFieldColumnVisibility` and `deviceCsvExport` (the list exports through the server), eight files in `portal/`, `remote/ConnectVncButton`, `scripts/ScriptTagManager`, `ScriptCategoryTree` and `ScriptTemplateGallery`, `settings/PartnerSettingsCard`.

Kept on purpose, because tests read them: `breezeDefaultsTexts.ts`, `oldPrinterRules.ts`, `shared/record/recordRoots.ts`.

## Linked Issues

Refs #14905

More files that no page reaches are still there; they are not part of this change.

## Merge Danger

**Door:** two-way

**Blast radius:** web console

## Type of Change

- [x] Refactor (no behavior change)

## Testing

- [x] Existing tests pass, with the exceptions below
- [ ] Added new tests
- [ ] Manual testing

The import graph was built from pages, layouts, middleware and workers, with dynamic imports and globs. Each name was also searched in the whole repository, and each text key in every workspace, composed keys included.

- `npx vitest run` on `src/lib/i18n` and `src/locales`: 60 of 61 files. `keyUsage.test.ts` is red for `Pax8OrderBuilder.tsx:314`, in the same way on the base branch.
- `npx vitest run` on the changed folders, `components/shared`, `src/lib/__tests__` and every web test that reads the source from disk: 1,393 of 1,394 files. One test in `ScriptEditPage.saved.test.tsx` was red once and green in three runs alone.
- `pnpm pre-pr`: 79 pass, including ESLint and `astro check` for the web application. 2 fail for reasons of the local machine: the API typecheck ran out of memory, and `golangci-lint` lacks a system header.

**Not verified**

- No page was looked at in a browser, and no Playwright spec was run.
- Left to CI: the whole web suite, the production build, the API typecheck and suites, the Go lint.

## Checklist

- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] Settings: one component that nothing showed is removed; no setting is added, moved or removed (places before and after: the same).
- [x] Pages and lists: nothing is added; 0 new hand-written tables, overlays, tab strips, search boxes or formatters.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtbuuXYZgvDtEF9SqXPz5
```
