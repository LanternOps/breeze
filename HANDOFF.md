# Handoff: web files that no page reaches

Branch `chore/unreachable-web-files`, made from `origin/fix/shared-parts-joined-42`. No pull request is open.

| Point | State | What |
|---|---|---|
| 1. The 14 `index.ts` files | fixed now | Nothing imported any of them. All deleted. Each held only re-exports. One test read two of them from disk (see "Deviations"). |
| 2. The 12 components and helpers | fixed now | No page reached any of them. All deleted with 5 test files and 177 texts in each of the 8 languages. Three texts of `RemoteTerminalPage` stay, because tests of others name them (see "Lines for files of others"). |
| 3. The four functions in `lib/utils.ts` | fixed now | `gridColStartClass`, `gridColSpanClass`, `gridRowStartClass`, `gridRowSpanClass` are deleted. |
| 4. The guard | fixed now | `lib/__tests__/no-unreachable-files.test.ts` with `baselines/no-unreachable-files.txt` (19 lines). |

No listed file turned out to be reached, so none of them stays.

## How the files were checked

The guard was written first and run on the unchanged code. It named all 26 files of the brief, and a text search for imports, `import()`, `vi.mock`, Astro pages, `ee/`, `packages/`, `e2e-tests/` and `scripts/` found no other user. The reviewer's own separate scan gave the same 19 remaining files.

## What the guard does

- It starts from the 249 starting files: everything in `pages/` and `layouts/`, the middleware, and the build files of `apps/web` (`astro.config.mjs`, the two Sentry files, `scripts/`).
- It follows imports, `export … from`, `import()`, types behind `import()`, `new URL(…, import.meta.url)` (workers), the head and the scripts of Astro files, and `@import` in style files.
- It saw 3,467 files. 68 of these are helpers for tests and are not reported. The check takes 2.3 seconds, the whole test file about 4.
- It also fails when it cannot follow an import, so that it does not go blind without notice. One file is excused from that: `lib/extensions/registry.ts` loads an extension from an address the server gives.

The 19 lines of the baseline:

| Files | Why they stay |
|---|---|
| 13 in `components/security/threats/` | The new threats list. No page mounts `ThreatsPage` yet. |
| `lib/executionRefusedFields.ts` | Named in the brief. Only its own test imports it. |
| `lib/runActionAllowlist.ts`, `components/topology/topologyFetchAllowlist.ts`, `components/shared/record/recordRoots.ts` | Lists that guard tests read. |
| `components/configurationPolicies/breezeDefaultsTexts.ts`, `components/monitoring/printers/oldPrinterRules.ts` | Only tests import them, and their headers say so. |

## Deviations

- **The build files are starting points too.** The brief names pages, layouts and middleware. Without the build files the guard would report `lib/decimalJsLightAlias.mjs` and `lib/copyDirWithFallback.ts`, which the build needs.
- **Four files outside the list changed, because the deletions need it:**
  - `components/devices/deviceColours.test.ts`: the line of `DeviceMetricsChart.tsx` is gone. The test reads that file from disk.
  - `components/security/security403Sweep.test.tsx`: the case of `SecurityPolicyEditor` is gone (one of the "two tests" of the brief), and a comment that named it.
  - `components/reports/noHardcodedComplianceReports.test.ts`: two of its three cases read `audit/index.ts` and `software/index.ts` from disk, to see that these do not export two retired reports. They are gone with the index files. The third case, that the reports themselves do not come back, stays. The search for imports did not show this reader; the test run did.
  - `locales/humanizedKeyBaseline.json`: 58 lines of deleted texts are gone. Its test fails otherwise.
- **`lib/i18n/translationCoverage.test.ts`:** 34 counts are lower, each by exactly the number of deleted texts that were equal to English. The package before did the same.
- **Six commits, not four.** Each point has its own commit. Two more hold what the review and the full test run found.

## Checks

| Check | Result |
|---|---|
| `npx astro check` in `apps/web` | 7,132 files, 0 errors, 0 warnings. Later edits touched only test files; the web type check of `pnpm pre-pr` ran after all but the last. |
| Web tests: every test of the folders that changed, with `lib` and `locales`, and every web test that reads the source from disk | 2,020 files of 3,654 chosen. All passed but one file with 2 cases, which read two deleted index files. It is corrected and passes alone. |
| API tests that name files of `apps/web` (no API code changed) | 45 files, 2,391 tests, all passed. API integration and contract tests: not run. |
| `pnpm pre-pr` | 78 of 79 passed. The Go lint failed because the machine had no `pcap.h`. |
| The Go lint again, after installing that header, with the same command | 0 issues |

## Seen red

- The guard on the unchanged code: all 26 files of the brief, for the reason "No page reaches these files".
- The guard with an invented file `lib/inventedFile.ts` and the line `lib/utils.ts` added to the baseline: it named both, each with its own sentence.
- In the guard's own cases, an index that nothing imports, two files that import only each other, an import in a comment and an import in a text all count as not reached.

## To look at in a browser

Nothing that a person sees changes, so this is only a check that the pages beside the deleted files still open.

1. `/alerts/correlations`: the page opens. Data: one organization with a few alerts.
2. `/audit`: the list opens and the export gives a file. Data: some audit entries.
3. `/devices`: the list opens, and the filter "Untagged" narrows it. Data: one device with a tag, one without.
4. `/remote/terminal/<device id>`: the terminal opens. Data: one device that is online.
5. The settings of an organization, section Branding: the form opens and a logo can be chosen. Data: one organization.

## Decisions for the owner

1. **`components/security/threats/`: mount it or leave it?** No page shows the list. Recommendation: leave it in the baseline while that work goes on. The guard asks for the lines to go when a page mounts it.
2. **`lib/executionRefusedFields.ts`: use it or delete it?** Its header says a picker uses it to warn early, but none does. Recommendation: let the pickers of device groups use it, because `docs/agents/ui-coherence.md` rule 6 asks for that warning. Otherwise delete it with its test.
3. **The header of the terminal can say "Title".** `RemoteTerminal.tsx:1027` falls back to the text `remote:remoteTerminalPage.title`, which is "Title" in English and the same in the other languages, when it gets no device name. `RemoteToolsPage.tsx:474` gives none until the device is read, or when that read fails. Read in the code, not seen in a browser. Recommendation: change the text to "Terminal" in all 8 languages.

## Lines for files of others

**`apps/web/src/lib/runActionAllowlist.ts`**
- Delete line 22: `'apps/web/src/components/alerts/AlertCorrelationView.tsx',`
- Replace lines 17 and 18 with: `// DeviceList.tsx removed: no mutating calls remain.`

**Three texts of `RemoteTerminalPage`**, which now only tests name:
- `apps/web/src/components/remote/remoteTexts.test.tsx:21`: delete `'remoteTerminalPage.errorTitle', `
- `apps/web/src/locales/shippedPlaceholderCopy.test.ts:27-28`: delete both lines (`remoteTerminalPage.deviceNotFoundTitle` and `remoteTerminalPage.deviceNotFoundDescription`).
- Then delete `errorTitle`, `deviceNotFoundTitle` and `deviceNotFoundDescription` from `remoteTerminalPage` in `remote.json` of all 8 languages. `title` stays.

**`apps/web/src/styles/globals.css`**: 272 rules that only the four deleted functions named.
- Delete lines 140-143, `@source inline("u-col-start-{1..24}");` to `@source inline("u-row-span-{1..24}");`
- Delete the blocks from `@utility u-col-start-1` (line 33140) to the end of `@utility u-row-span-24` (line 34226).

**`apps/web/src/lib/utils.ts`**: `UiColorToken`, `UI_COLOR_TOKENS`, `hexToRgb` and `resolveUiColorToken` lost their only user, `BrandingEditor`. Delete them, and keep `sanitizeHexColor`. The brief allowed only the four grid functions in this file. `heightPercentClass`, `gridColsClass`, `gridAutoRowsPxClass` and `gapPxClass` had no user before either.

**`scripts/docs-review/mapping.json:3461`**: change `apps/web/src/components/settings/BrandingEditor.tsx` to `apps/web/src/components/settings/OrgBrandingEditor.tsx`. That file has no entry of its own.

**Comments that name a deleted file**
- `apps/web/src/components/devices/orgHash.ts:31-35`: it gives the fetch of `useAdvancedFilterIds` as the reason for the layout effect. Suggested: "A LAYOUT effect: React runs every layout effect in a commit before any passive effect, so the list's first read, a passive effect, already has the organization of the address." Whoever owns the file should confirm that this is how the list reads today.
- `apps/web/src/components/remote/RemoteTerminal.tsx:1015`: delete "(e.g. RemoteTerminalPage, which sizes this via the `className` prop instead)".
- `apps/web/src/components/devices/DevicesPage.listV2.test.tsx:36` and `DevicesPage.listV2.ported.test.tsx:34`: delete "(including the real useAdvancedFilterIds hook)".
- `apps/api/src/routes/auditLogs.ts:1079`: `// POST /export — used by AuditLogViewer`

**Documentation, `docs/agents/ui-coherence.md`**, beside the other guard tests: "`no-unreachable-files.test.ts` fails for a file under `apps/web/src` that no page reaches. Delete such a file with its tests and texts, or use it on a page. Do not write an `index.ts` that nothing imports."

## Release note

None. Nothing changes for users.

## Pull request text

**Title:** chore(web): delete web files that no page reaches, and a guard that finds them

Refs #14905

Fourteen `index.ts` files that nothing imported kept unused components out of sight of a search. This deletes them, and twelve components and helpers that no page reached, with their tests and their texts in all 8 languages. Four grid class functions in `lib/utils.ts` without a user are gone too. Nothing that a person sees changes.

A new guard, `no-unreachable-files.test.ts`, keeps it so. It starts from the pages, layouts, middleware and build files, follows every import, also dynamic ones and workers, and fails for a file under `apps/web/src` that nothing reaches. It also fails when it meets an import it cannot follow. What is not reached today and stays is in a baseline of 19 lines that only gets shorter, most of it the threats list that no page mounts yet. It reads about 3,500 files in under 3 seconds.

This adds no table, no setting and no migration.

**Checks**

| Check | Result |
|---|---|
| `npx astro check` in `apps/web` | 7,132 files, 0 errors, 0 warnings. Later edits touched only test files; the web type check of `pnpm pre-pr` ran after all but the last. |
| Web tests: every test of the folders that changed, with `lib` and `locales`, and every web test that reads the source from disk | 2,020 files of 3,654 chosen. All passed but one file with 2 cases, which read two deleted index files. It is corrected and passes alone. |
| API tests that name files of `apps/web` (no API code changed) | 45 files, 2,391 tests, all passed. API integration and contract tests: not run. |
| `pnpm pre-pr` | 78 of 79 passed. The Go lint failed because the machine had no `pcap.h`. |
| The Go lint again, after installing that header, with the same command | 0 issues |
