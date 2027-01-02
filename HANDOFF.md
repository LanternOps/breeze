| Point | Result |
|---|---|
| 1. `formatNumber` of `lib/utils.ts` | fixed now |
| 2. `formatSafeDate` | fixed now; `lib/utils.ts` left the list of `no-locale-date-time` |
| 3. Bare `toLocaleString()`, eight files | fixed now, all eight |
| 4. Seven functions for a size | fixed now: one `formatBytes` in `lib/utils.ts` |
| 5. Other numbers with a point, seven files | fixed now, all seven |
| 6. A test that holds it | fixed now: `lib/__tests__/no-locale-date-time.test.ts` extended |
| 7. Charts on paper | fixed now for Analytics, AI impact, Script proposals, Security overview and Trends. `AntivirusPage.tsx` left: its chart has a fixed width of 112 px, and measured 112 px in its box of 112 px on paper, with all its parts |

Branch: `fix/numbers-in-the-persons-language`, from `origin/fix/shared-parts-joined-60`.

## Deviations

- **No new file in `lib/i18n/`.** `formatBytes` stood in `lib/utils.ts` with most of its users, so the one function is there.
- **The sizes look different in English too**, because the rule of Backup applies: "1.00 KB" for "1 KB" and "1.0 KB", "393 MB" for "392.91 MB", "0 B" for "0 Bytes". The limit of a file field reads "larger than 10.0 MB". Tests with the old text were changed to this rule.
- **No page keeps fixed digits for a column.** Seconds, the score of an anomaly, and the percentages of SLA and margins keep their one digit after the point, as before.
- **The storage card of a device keeps its own rule** ("408.5 GB", "0 Bytes"). It takes its text from `packages/shared` `formatStorageBytes`, which the API uses as well. `storageFormatParity.test.ts` compared it with the function that changed; it now holds the exact texts of the card in four languages.
- **`C2CItemsTable.tsx`: an unknown size still reads "0 B"**, as before.
- **Seconds have the unit of the language** ("1.8s", "1,8 Sek.", "1,8s"), as in `AiToolActivityGroup.tsx`.
- **`usePrinting.ts` is in `hooks/` now.** `DeviceCompare.tsx`, `DevicePerformanceGraphs.tsx` and `storage/StorageVolumeBlock.tsx` changed only their import. A branch that imports the old path needs `@/hooks/usePrinting`.
- **The round chart of Analytics takes its own height as its width on paper** and stands in the middle: with the width of a sheet it would run over its card when the sheet is landscape.
- **Script proposals is one column on paper** (`print:grid-cols-1`): without margins the sheet is wide enough for two, and the chart would run into the second.
- The charts no longer grow in on the screen (`isAnimationActive={false}`), as those of the devices.
- The guard also finds `Intl.DateTimeFormat(undefined, …)`, which the brief did not name. It counts every `.toFixed(`, not only that in drawn text: `HourBlockPanel.tsx` showed that a function in between hides what is drawn.
- Three commits beside the one for each point: a local build had written `public/scripts/SHA256SUMS` into the commit of point 7, and the next commit puts it back; one holds what the review found, and the last one corrects a type in a test. The message of the commit of point 7 says "AI governance" and means its tab Script proposals only.

## Checks

- Web tests, folders with a change and every test that reads the source from disk, in two runs: **658 files of 658** (12,256 tests, 1 todo) and **1,723 files of 1,723** (30,349 tests, 1 skipped). No failure; a few files that read the source ran in both. After the second run only the props in one test of `AiRunCard.test.tsx` changed; that file ran again: 68 of 68.
- `npx astro check`: 7,343 files, 0 errors, 0 warnings. The first run found one wrong type in that new test; fixed.
- `pnpm pre-pr`: 81 checks of 82 passed. `golangci-lint` failed because the header `pcap.h` was missing; no Go file changed. With the header installed, that check alone ran again: 0 issues.
- Narrow windows, built web app with made-up answers and long names. English, 360 and 1280 px: 144 of 144. German, 360, 768, 1024 and 1280 px: 271 passed, 5 skipped, **4 failed**: `/tickets` and the Tickets tab of an organization, at 768 and 1024 px, where quick filters lie under the button that scrolls them. The same four fail on `fix/shared-parts-joined-60` without this branch, so it is left.
- The walk covers the pages of its own list. Of the changed windows and tabs, those that are not in it were not measured: see "To look at in a browser".
- API tests, contract and integration tests: not run; nothing in the API changed.

### Seen red, for the right reason

- 1: `1,234,567` for `1.234.567`. 2: `3/9/2026` for `9.3.2026`.
- 3: one test for each of the eight files, with the English date or number in the answer.
- 4: four tests of files ("39.2 KB" for "39,2 KB"), eight of the function.
- 5: nine tests over the seven files ("6.5 of 10 hours", "2.5 Gbps", "(60.0%)", "90.0%" …).
- 6: with the source of the starting branch the guard names all 20 places of points 1 to 5.
- 7: nine tests (`100%` for `620`; `100%` for `180`; a line that is drawn in steps).

### Charts on paper, measured

Chromium, window of 1900 px, A4, margins of 10 mm, made-up answers. Width of the chart / width of its box, in px:

| Page | before | after, portrait | after, landscape |
|---|---|---|---|
| Trends | 1546 / 998 | 620 / 639 | 620 / 952 |
| Security overview | 1006 / 964 | 620 / 639 | 620 / 610 |
| AI impact | 1562 / 1014 | 620 / 655 | 620 / 968 |
| Script proposals | 756 / 771 | 620 / 771 | 620 / 968 |
| Analytics, line | not measured | 620 / 647 | 620 / 618 |
| Analytics, round | 474 / 647, not in the middle | 180 / 647 | 180 / 276 |
| Antivirus | 112 / 112 | 112 / 112 | 112 / 112 |

Before, the browser also made the whole page of Trends, Security overview and AI impact smaller to fit the chart. In landscape the chart of the Security overview is 10 px wider than its box and stays inside the padding of its card. The line of Analytics was not measured before, because the made-up answer had the wrong form in that run.

## To look at in a browser

Choose German in the profile, with a browser in English.

1. `/security`, `/analytics`, `/incidents`: counts read "1.234". Needs more than 1,000 devices or findings.
2. `/devices/<id>`, Disk cleanup: sizes read "1,50 GB". Needs a snapshot of a device.
3. A ticket with an attachment of more than 1 MB, and the Documents tab of an organization with such a file: "1,50 MB".
4. A contract with block hours and 6.5 hours used: "6,5". Then invoice a ticket whose work waits for the block: the message has the hours with a comma.
5. A quote with costs, costs and margin shown: "(37,5 %)". Edit a price there: the field keeps its point.
6. The preview of the report on SLA performance: "90,0 %".
7. Analytics, AI impact, Security, Trends and AI governance > Script proposals, in a wide window: print to PDF, portrait and landscape. Needs 30 days of data.

## Decisions for the owner

1. **Shall the storage card follow the same rule for sizes?** It says "408.5 GB" where the cleanup tab of the same device says "409 GB". Recommendation: yes, in `packages/shared/src/utils/storageFormat.ts`, together with the reports and e-mails of the API.
2. **Shall a round limit be written without zeros** ("larger than 10 MB")? Recommendation: leave it; one rule is worth more.
3. **Shall an unknown size of a cloud backup item read "Not reported" instead of "0 B"?** Recommendation: yes, with `MissingValue`, in `C2CItemsTable.tsx`.

## Lines for files of others

Paths are under `apps/web/src/`. Where a place leaves the list of the guard, its line in `lib/__tests__/no-locale-date-time.test.ts` goes too (the test says so).

- `components/backup/backupDashboardHelpers.ts`: its `formatBytes` is the same as the shared one. Replace the function with `export { formatBytes } from '@/lib/utils';` and drop the import of `formatNumber` if nothing else uses it.
- `components/ai-risk/ToolExecutionAnalytics.tsx` (four charts) and `components/devices/DeviceBootPerformanceTab.tsx` (line 400) still print with the width of the screen: `import { useChartWidth } from '@/hooks/usePrinting';`, `const chartWidth = useChartWidth();` before the first `return`, `<ResponsiveContainer width={chartWidth} height="100%">`, `isAnimationActive={false}` on each `Bar`, `Line`, `Area` and `Pie`. The grid of the first one needs `print:grid-cols-1`.
- Sizes with an own function: `components/remote/{FileManager,TrashView,DeleteConfirmDialog,RemoteTerminal,SessionHistory,SessionHistoryPage}.tsx` and `components/settings/ProfilePage.tsx`. Use `formatBytes(bytes, '-')` of `@/lib/utils`; `SessionHistory` keeps its `MissingValue` in front of it.
- `components/automations/AutomationRunHistory.tsx:311` and `components/software/SoftwareVersionManager.tsx:82`: `return formatDate(date, { timeZone: timezone });` with `formatDate` of `@/lib/dateTimeFormat` (in the second file the local function has the same name: import it as `formatUserDate`). Both also leave `baselines/no-locale-date-time.txt`.
- `components/wisp/WispCheckInChip.tsx:6-7`, `components/wisp/WispInstructionChip.tsx:9`, `components/settings/AiAgentSchedulesSection.tsx:189`: `Intl.DateTimeFormat(undefined, …)` takes the language of the browser. Use `formatTime(date, {…})` or `formatDateTime(date, {…})` where the text is drawn, not when the file loads.
- `components/devices/list/deviceColumnCells.tsx:311` and `components/devices/DeviceCard.tsx:467` draw `{percent}%`: `formatPercent(percent / 100, { maximumFractionDigits: 1 })`.
- `components/billing/quotes/QuoteLineRows.tsx:1756` (markup in the folded summary), and the tax rate in `components/billing/InvoiceDetail.tsx:744`, `components/billing/quotes/QuoteDetail.tsx:392` and `components/billing/quotes/QuoteEditor.tsx:3173`: `formatPercent` instead of the text of the field.
- `components/topology/topologyOperationsFormat.ts:13` (`trim`): `return formatNumber(value, { maximumFractionDigits: digits });`.
- `components/ai/modelPickerFormat.ts:4,11` and `components/admin/AiModels.tsx:158` (`dollarsPerM`): `formatNumber` and `formatCurrency` of `@/lib/i18n/format`.
- Documentation: nothing to change; no page of `apps/docs` names a size in the old form.
- `components/tickets/` filter strip (`tickets-filter-bar-quick-right`), German at 768 and 1024 px: four quick filters lie under the scroll button. Either make room for it in the strip, or list the words in `e2e-tests/narrow-windows/knownTooWide.ts`.

## Release note

Numbers, sizes, percentages and dates now follow the language you chose in Breeze on many more pages, also when your browser is set to another language. File sizes are written the same way on more pages. The charts of Analytics, AI impact, Script proposals and Security fit the sheet when you print.

## Pull request text

fix(web): numbers, sizes and dates in the language of the person, and charts that fit the printed sheet

Refs #14905

A person who reads Breeze in German saw "1,234" and "1.5 MB" on many pages, because the language of the browser decided, or none did.

- `formatNumber` and `formatSafeDate` of `lib/utils.ts` use the language that the person chose. About 25 pages of security, analytics, incidents and privileged access take their counts from the first.
- Eight places that called `toLocaleString()` bare use the shared functions for numbers and dates.
- One `formatBytes` replaces seven. It keeps three digits that count ("1.96 GB", "12.3 GB", "384 MB"), as the pages of Backup do, and the caller says what stands for a size that is not known. English texts change as well: "1.00 KB" for "1 KB", "0 B" for "0 Bytes".
- Seconds, hours, scores, bandwidth, SLA percentages and margins follow the language. Values that are edited, sent or compared keep their form.
- `no-locale-date-time.test.ts` now finds a formatter without a language and every `.toFixed(`. What stays is in an exact list with a reason.
- The charts of Analytics, AI impact, Script proposals, Security overview and Trends have the width of a sheet while the browser prints. `usePrinting.ts` moved to `hooks/`.

Tests: the web tests of every changed folder and every test that reads the source from disk, `astro check` and `pnpm pre-pr` pass. The printed pages were measured in Chromium before and after, portrait and landscape.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXFAYSXYc5nSMuxrVra
