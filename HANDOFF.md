# Administrator accounts and scans: numbers open their devices, failures have names

Branch `fix/admin-audit-and-scans`, made from `fix/shared-parts-joined-16`. PR: none, as instructed; the text for it is below.

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | `/security/admin-audit`, accounts panel | Y5: no organization on a row | fixed | Column "Organization" while all organizations are in view |
| 2 | `/pam` | Y5: no organization on a row | left | Belongs to somebody else |
| 3 | `/cis-hardening` | Y5: no organization on a row | left | Belongs to somebody else |
| 4 | `/security/admin-audit`, tiles | Y11: "With Issues" opens nothing | fixed | Opens the accounts with any issue: `#accounts=any_issue` |
| 5 | `/security` overview | Y11: "+N more" leads to the unfiltered page | left | Belongs to somebody else; the address to use is below |
| 6 | `/cis-hardening` | Y11: numbers that open nothing | left | Belongs to somebody else |
| 7 | `/security/scans`, Scans tab | Y12: custom scan without a folder | fixed | Refused in the form, the schema and the service with one sentence |
| 8 | `/security/scans`, Sweeps tab | Y12: "3 failed" opens nothing | fixed | Opens exactly that sweep's failed scans |
| 9 | `/security/scans`, Scan History | Y12: a failed scan gives no reason | fixed | Shows the recorded reason; nothing where there is none |
| 10 | `/security/scans`, Sweeps tab | Y12: the empty tab does not say where to start | fixed | Links to Detection Rules for a person who may start a sweep |

No point was already fixed.

- **Y5: open.** Administrator accounts are done; `/pam` and `/cis-hardening` remain.
- **Y11: open.** "With Issues" is done; the overview's "+N more" and `/cis-hardening` remain.
- **Y12: closed.** All four decided parts are done. The sweep's other counts (expired, cancelled, degraded, threats) are still plain text, because only "failed" was decided.

## What was asked and where it stands

- **One condition for number and list.** `hasAnyAdminIssue` in `routes/security/compliance.ts` is used by the number, by `issue=any_issue` and by `no_issues`. A database test with two organizations compares the number with the list.
- **The failed scans of a sweep.** `GET /security/scans` takes `sweepId` and `status`, both added to the conditions the list already had. The address is `/security/scans#scans&scans.failedOf=<sweep id>`. A banner says what is shown and "Show all scans" leads back.
- **The reason.** `failureReason` on each scan of that list, at most 500 characters. A scan that failed because its rules changed uses the sentence the Sweeps tab already has.

## Deviations

- The list of a sweep's failed scans leaves out scans of devices that were removed since, as the scan list always does, while the sweep's number still counts them. The banner says so.
- `scans.failedOf` lives in `useFleetScans.ts`, because `scansHash.ts` was not ours.
- "With Issues" counts devices and its panel lists accounts. The panel therefore always shows "3 of 3 devices read" for this choice.
- The progress bar role moved from the whole progress cell to the bar itself: a link may not stand inside a progress bar.
- A blank folder sent straight to the API (`paths: [" "]`) is refused with the older sentence about absolute paths. A missing or empty list gets the new one. The form never sends a blank folder.

## Browser checklist

Nothing here was looked at in a browser.

1. Two organizations, each with a device that sent administrators. All organizations in view: `/security/admin-audit`, **Total Admins**. Each row names its organization. Choose one organization: the column is gone.
2. Devices with a default account, a stale account, both, and none. **With Issues**: the devices in the panel are as many as the tile says, and none without an issue is there.
3. The same panel, "Any issue", with an operating system and a search; reload the page: the choice stays.
4. More than 100 devices with administrators. **Read more**: names of organizations already shown stay.
5. `/security/scans`, one device ticked, type Custom, no folder, **Start scan**: the sentence stands at the field, the field has the focus and nothing starts. Type a folder: the sentence goes and the scan starts.
6. A sweep with at least three failed scans, one of them with a reason. Sweeps tab, "3 failed": only those three, the reason under "Failed", no active scans. **Show all scans** leads back.
7. In that view choose a device without a failed scan: the text speaks of this device, not of the sweep.
8. In that view start a scan: the page changes to all scans and the new one is seen.
9. No sweeps: the empty Sweeps tab links to Detection Rules for a person with `devices:execute`, and not for one without.
10. Steps 1, 2 and 6 at 390, 1024 and 1280 pixels: the page never moves sideways. Use a long reason without spaces.
11. Steps 5 and 6 in German and French.

## What the next waves must know

- **For the overview:** "+N more" in `SecurityDashboard.tsx` (the link around line 1432) should go to `/security/admin-audit#accounts=any_issue`. It opens the devices that the number counts.
- `useDeviceOrganizations` gives a name without a link and asks by hostname, 100 devices at most in an answer. Rows are asked for in groups of 50 devices. Where more than 100 devices share hostnames, a row can say "Unknown"; it never shows a wrong name.
- `sweepProgress.ts` returns one joined sentence. `SweepsPanel.tsx` splits it at " · " to find the failed part.
- The scan list of a single device (`GET /security/scans/:deviceId`, `scans.ts`) does not have `failureReason`.
- Sweep scans that the server stopped before they reached the device show only "Failed", except for changed rules: their other codes have no sentence yet.
- No Playwright spec uses the changed controls (searched, none run).

### Lines I would add to shared or foreign files

- `scansHash.ts`: add `'failedOf'` to `OWN_KEYS`, the field to `ScansView` and the grammar comment, and move `failedScansHash` and `parseFailedOf` there. Then a change of tab also drops the filter, like `state` and `device`. Today it stays when you go to Sweeps and back; the banner says so.
- `sweepProgress.ts`: return `parts: Array<{ state, text }>` beside `label`, so that the panel need not split the sentence.
- `SecurityDashboard.tsx`: `href="/security/admin-audit#accounts=any_issue"` on the "+N more" link.

One private note for the orchestrator: `apps/api/src/routes/security/fleetScans.ts`.

## Decisions for the owner

1. **Should the audit's answer carry the organization?** Recommendation: yes, `orgId` and `orgName` on each device of `GET /security/admin-audit`, then `RowOrganization` as on other lists. It removes the lookup by hostname and adds the link.
2. **Should a sweep's other counts open their scans too?** Recommendation: yes for expired and cancelled, the API can already be asked for them by `status`. Degraded and threats need their own condition.
3. **Should the page of one device show the reason as well?** Recommendation: yes, with the same helper (`scanFailureReasons`).

## Release note

In Security, "With Issues" on the administrator audit opens the accounts it counts, and accounts name their organization while you look at all organizations. The number of failed scans of an IOC sweep opens those scans with the reason for each, and a custom scan no longer starts without a folder.

## Review

Review run: in-session reviewer subagent. It read the code and ran nothing. Nothing had to be fixed before a merge; eleven smaller findings.

- **Fixed, test first where behaviour changed:** a wrong empty text with a device chosen; docs that called every reason the device's own; a scan started in the failed view was not seen; names of organizations disappeared during "Read more"; keyboard focus was lost at "Show all scans"; ambiguous Portuguese wording.
- **Left, described above:** the filter that stays on a change of tab, the sentence for a blank folder sent to the API, hostnames shared by more than 100 devices.
- **Left:** coming back from "3 failed" by the Sweeps tab starts at the first page of sweeps; the browser's Back keeps the page.
- **Left:** one finding is in the private note.

## Checks

Last code commit: `231f960335`. "Last" means run on that commit.

| check | result |
|---|---|
| API unit: `src/routes/security`, `securityScanStart`, `aiToolsSecurity*` (last) | 34 files, 662 tests passed |
| API integration, real Postgres: fleet scans, any issue, unmeasured values | 3 files, 22 tests passed |
| API integration: fleet site scope and every `securityScan*` suite | 7 files, 74 tests passed |
| API contract tests, all | 296 files, 9,716 passed, 3 skipped |
| API typecheck, sources then tests | both clean |
| Web: security folder, `lib/i18n`, `locales` (last) | 142 files, 3,041 tests passed |
| Web: the above plus `components/shared`, `lib/__tests__` and every test that reads source files | 444 files: 443 passed, 1 failed (`keyUsage.test.ts`). Fixed; that file passed afterwards. The whole set was not repeated |
| `pnpm pre-pr`, with the web `astro check` and eslint (last) | 68 passed, 0 failed, 0 skipped |

The integration and contract tests ran before the last web commits; no API file changed after them. The test database was taken down.

### Seen red first

- API, unit: 5 tests (202 instead of 400 for a custom scan without a folder; the service accepted it).
- API, database: `any_issue` answered 400; `sweepId` and `status` were ignored (50 rows instead of 3); no `failureReason`; a malformed `sweepId` answered 200.
- Web: 14 tests of 5 files before the code, then 4 more for the findings of the review.
- One more real fault was found by a test while building: before the address was read, the page asked for all scans. Fixed.
- `keyUsage.test.ts` was red once for a translation key chosen inside `t()`. Fixed.

### Refused calls

None.

### NOT verified

- Nothing in a browser: no layout at 390, 1024 or 1280 pixels, no screenshots, no keyboard or screen reader.
- No real agent: the reasons come from test data.
- No Playwright run and no CI run.
- The translations were written by the author of the change and not read by a native speaker.
- The Node version here was 22.24.0; the repository pins 22.23.4.
- `origin/main` was not merged in, as instructed.

## Pull request text

Administrator accounts and scans: numbers open their devices, failures have names

```
## Summary

- **Administrator accounts:** each account names the organization of its device while all organizations are in view. "With Issues" opens the accounts it counts; the number and `issue=any_issue` use one condition.
- **Scans:** the number of failed scans of a sweep opens exactly those scans. A failed scan shows the reason recorded for it. An empty Sweeps tab links to where a sweep starts.
- **Custom scan:** without a folder it is refused in the form, the request schema and the service, with the same sentence.

API: `GET /security/scans` takes `sweepId` and `status` and gives `failureReason`. `GET /security/admin-audit` takes `issue=any_issue`. `POST /security/scan/:deviceId` answers 400 for a `custom` scan without `paths`.

## Linked Issues

Refs #14905

This ships the administrator accounts and the scans. The security overview, `/cis-hardening` and `/pam` are done separately.

## Merge Danger

**Door:** two-way. No migration.

**Blast radius:** the administrator audit page and the IOC Scans page. API callers that start a `custom` scan without `paths` now get 400 at once, where the device refused the scan later.

## Type of Change

- [x] Bug fix

## Testing

- [x] Added new tests, written first and seen failing
- [ ] Manual testing: none

- API unit (security routes, scan start, AI security tools): 34 files, 662 tests passed
- API integration on real Postgres, with two organizations for each changed read: 10 files, 96 tests passed
- API contract tests: 296 files, 9,716 passed, 3 skipped
- Web (security folder, translations): 142 files, 3,041 tests passed. Shared parts and source-reading tests passed as well
- `pnpm pre-pr`: 68 passed, 0 failed
- One in-session review; its findings were fixed or are listed in the handoff

Not verified:
- Nothing was looked at in a browser, so the layouts at 390, 1024 and 1280 pixels are not checked.
- No real agent: the reasons of failed scans come from test data.
- No Playwright run. No spec uses the changed controls.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] `docs/agents/ui-coherence.md`, section 6: page types are unchanged. Shared parts used: `HashLink`, `FilterSelect`, `ListPager`, `MissingValue`, `Drawer`, `useHashState`, `useDeviceOrganizations`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtbutXybPc5fzd4oLc1Rp
```

## Round 2

Work branch: `0b256bf2f9`. All six points were true in the code and are fixed. Where this section and the text above differ, this section counts.

| # | point | result | what changed |
|---|---|---|---|
| 1 | Back to a sweep shows foreign rows | fixed | `useFleetScans.ts`: each answer knows the sweep it was asked for. When the sweep in the address changes, also to none, the former rows and their number go and the list shows that it loads. Holds for the history and the running scans. Another page or device of the same list still dims the former rows, as before |
| 2 | A started scan clears a newer view | fixed | `SecurityScanManager.tsx`: the answer leaves the view only when the scan was started in a sweep's failed scans and that same sweep is still shown on the Scans tab. The Threats and Sweeps tabs keep their address too |
| 3 | Pages of one status move | fixed | `fleetScans.ts`: for every status that ends a scan, `asOf` compares with the moment it ended, with or without `state=ended` |
| 4 | Names of organizations with the answer | fixed | `GET /security/admin-audit` gives `orgId` and `orgName` on each device. The panel draws them with `RowOrganization`, now with a link to the organization; the lookup by hostname is gone from it. Without `orgId` in the answer there is no column |
| 5 | A file is allowed too | fixed | One sentence in form, schema and service: "A custom scan needs a file or folder. Enter the file or folder to scan." In 8 languages, and in four places of `security.mdx` |
| 6 | French "Avec des numéros" | fixed | "Avec des problèmes" in `fr-FR` and `fr-CA` |

### Good to know

- `RowOrganization` has a new optional `orgName`, the name that came with the row. Without it the component works as before, so its other users are unchanged.
- An organization whose name cannot be read shows "Unknown", as elsewhere.
- Renamed: the translation key `folderNeeded` is now `pathNeeded`; on the server `CUSTOM_SCAN_PATH_MESSAGE` and `lacksScanPath`.
- `useDeviceOrganizations` stays for the overview. What is said above about its 50 and 100 devices no longer concerns the accounts panel.
- Decision 1 above is carried out. Decisions 2 and 3: later, as decided.

### Seen red first

- Database: with `status=failed` and no `state`, the scan that failed between two pages came into the list (6 rows instead of 5); `orgId` and `orgName` were missing. The same pages with `state=ended` added, and the test of `state` and `status` together, are guards: that behaviour was right already.
- API unit: 5 tests for the sentence.
- Web: 12 tests: 3 for the former rows, 3 for the started scan, 5 for the organizations, 1 for the sentence. Two of them were corrected after that: the loading sign comes after a short delay, and the Threats list drops a page that it does not have. The corrected test of the other tab was seen red again on the old code; so were the three corrected tests of the former rows.
- The French label and the docs have no test of their own.

### Checks, all on `0b256bf2f9`

| check | result |
|---|---|
| Web: security folder, `components/shared`, translations, `lib/__tests__` and every test that reads source files | 444 files, 8,739 tests passed, 1 todo |
| API unit: `src/routes/security`, `securityScanStart`, `aiToolsSecurity*` | 34 files, 663 tests passed |
| API integration, real Postgres, the suites of round 1 | 10 files, 99 tests passed |
| API typecheck, sources then tests | both clean |
| `pnpm pre-pr` | 68 passed, 0 failed |
| API contract tests, all, in two halves | 296 files, 9,716 tests passed, 3 skipped |

An earlier run of all contract tests at once ended early: one test process died, 295 of 296 files had passed and no test had failed. Why it died is not known; the system reported no kill for lack of memory. The run in halves was complete.

Not run: a browser, Playwright, CI, a second review. The test database was taken down.

### Browser checklist, changed steps

- Step 1: each organization is a link. Two customers with a device of the same hostname each show their own name.
- Step 4: names come together with the rows.
- Step 5: the sentence says "file or folder". Also start a scan of a single file.
- New: open all scans, then "3 failed" of a sweep, then Back and Forward on a slow connection. The former rows never stand under the other heading.
- New: start a scan and open another sweep's failed scans before the answer comes. That view stays.

### Pull request text, corrected sentences

In "Summary", replace the first and the third point:

```
- **Administrator accounts:** each account names the organization of its device, with a link, while all organizations are in view. "With Issues" opens the accounts it counts; the number and `issue=any_issue` use one condition.
- **Custom scan:** without a file or folder it is refused in the form, the request schema and the service, with the same sentence.
```

Replace the paragraph that begins with "API:":

```
API: `GET /security/scans` takes `sweepId` and `status` and gives `failureReason`; with `asOf`, a list of an ended status keeps its pages while scans end. `GET /security/admin-audit` takes `issue=any_issue` and gives `orgId` and `orgName` on each device. `POST /security/scan/:deviceId` answers 400 for a `custom` scan without `paths`.
```

In "Testing", replace the list of counts:

```
- API unit (security routes, scan start, AI security tools): 34 files, 663 tests passed
- API integration on real Postgres, with two organizations for each changed read: 10 files, 99 tests passed
- API contract tests: 296 files, 9,716 passed, 3 skipped
- Web (security folder, shared parts, translations, source-reading tests): 444 files, 8,739 tests passed
- `pnpm pre-pr`: 68 passed, 0 failed
- One in-session review and one independent review; the findings of both were fixed or are listed in the handoff
```

In "Checklist", replace `useDeviceOrganizations` with `RowOrganization`.

### Release note, corrected

In Security, "With Issues" on the administrator audit opens the accounts it counts, and accounts name their organization while you look at all organizations. The number of failed scans of an IOC sweep opens those scans with the reason recorded for each, and a custom scan no longer starts without a file or folder.
