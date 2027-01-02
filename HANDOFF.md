# Handoff: administration, AI and backup lists in view, readable, in the language of the page

Branch `fix/admin-and-ai-lists-in-view`, from `origin/fix/shared-parts-joined-59`. One commit for each point, one for the review and two small ones that correct tests. No pull request is open.

| Point | Result | Where |
|---|---|---|
| 1. Lists on a phone | fixed now | `W/admin/LlmProviderCatalog.tsx`, `W/admin/AiModels.tsx`, `W/dashboard/RecentActivity.tsx`: cards through `ResponsiveTable`; main buttons `bg-primary` |
| 2. Long names push the state away | fixed now; the storage runway still scrolls at 768 and 1024 px | `W/backup/HypervDashboard.tsx`, `W/analytics/StorageRunway.tsx`, `W/monitors/networkCheckColumns.tsx` |
| 3. Marks in the dark theme | fixed now | `W/cisHardening/CisRemediationRow.tsx`, `W/ai-risk/ApprovalHistoryFeed.tsx`, `W/ai-risk/RejectionDenialLog.tsx`, `W/configurationPolicies/AssignmentRoleOsFilters.tsx`: `CHIP_TONE` |
| 4. Names of the tools | fixed now in the three named files; two sister tabs left (lines below) | new `W/ai-risk/useToolName.ts` |
| 5. Date of the next run | fixed now | `W/settings/AiAgentSchedulesSection.tsx` |
| 6. Tier under the switch, reason of Test | fixed now | `W/toolSources/DiscoveredToolsTable.tsx` |
| 7. Server health | fixed now | `W/admin/system/HealthTab.tsx` |
| 8. Small ones | fixed now, all seven | see "Point 8" below |

Point 8, one by one: tiles of Analytics wrap (`W/analytics/AnalyticsPage.tsx`); `/fleet` says "Befunde" in the navigation, the tab, the heading and the empty text; the title of a finding breaks (`W/fleet/FindingsFeed.tsx`); the sign of an organization keeps its size (`W/shared/OrgRequiredState.tsx`); the title of an AI for Office policy stands below the button on a phone (`W/clientAi/PolicyEditor.tsx`); `no_rules`, and the codes of sensitive data, stand in words; "Datenbanken" is in view at 1280 px (`W/backup/MssqlInstanceList.tsx`).

No point was found already fixed or wrong.

## Deviations

- **Point 1.** The other buttons of the same two pages that had the same fixed blue (create, activate, save) got the same classes as "Add provider". In Recent Activity the widths of the columns for the user and the target are smaller below 1280 px: with the long name the time was also out of view at 768 and 1024 px.
- **Point 2, storage runway.** The line that was tried (`xl:max-w-72`) left the day of the full disk out of view at 1280 px (1241 to 1401 of 1231). So the name stays at `max-w-40` up to 1536 px, and the column of the organization is `max-w-40` there too. At 768 and 1024 px six columns do not fit: the table still scrolls. A test of the repository holds the day on one line, so it was not wrapped.
- **Point 3.** The same colours stood in the Denials list, so it got the same tones. A role and an operating system of a policy target are both neutral now, as `chipTones.ts` says for a category that is not a state; before they were purple and blue.
- **Point 4.** English changes a little too: "Run Script" is now "Run a script", the name that the agent builder and Approvals use.
- **Point 4, charts.** German names are longer, and the chart of the most used tools left out every second one. A name over 24 letters is cut on the axis; the tooltip has it whole. At the left edge of the chart of the durations the first long name can still lose its first letters.
- **Point 6.** `w-36` was enough at 1280 px only. Below 1280 px the choice is `w-30` and the column of the description `max-w-24`; its full text is the title, as before. The cut choice has its full text as a title.
- **Point 8, codes.** The words for `no_rules` were there already in 8 languages; the code stood beside them. It is shown now only for a reason that has no words. Two tests that expected the code beside the words were changed. The code of a sensitive-data pattern is the title of its name. The agent sends `pii_ssn` and `financial_account_reference`; `ssn` and `bank_account` are understood too, and the other ids of the agent got names as well.
- `W/shared/OrgRequiredState.tsx` and `W/monitoring/conversion/*` are not named by path in the brief, but they are the places of the two named defects.

## Measured before and after

Name of a computer with 49 letters, organization with 69, in Chromium against `astro dev` with fixed answers. Left and right edge in px; "hidden" means under a fixed column or out of its box.

| What | 360 | 768 | 1024 | 1280 |
|---|---|---|---|---|
| Name of a provider | 201–307 hidden → 57–238 | in view | in view | in view |
| Edit of a model | 746–803 hidden → 270–327 | in view | in view | in view |
| Time of an activity | 423–452 hidden → 272–327 | 719–748 hidden → 658–744 | 911–940 hidden → 700–752 | in view |
| Hyper-V state | card | 684–750 hidden → 444–510 | 876–942 hidden → 636–702 | 876–942 → 709–776 |
| Runway, day of the full disk | card | 1198 hidden → 857 (scrolls) | 1390 hidden → 1049 (scrolls) | 1390–1551 hidden → 1055–1215 |
| Name of a network check | card | 82 wide, 6 lines → 160, 3 lines | same | same |
| Tier of a tool, English | in view | scrolls | 892–1201 hidden → 668–788 (switch from 830) | 892–1201 hidden → 892–1036 (switch from 1086) |
| Tier of a tool, German | in view | scrolls | 922–1382 hidden → 699–819 (switch from 829) | 922–1382 hidden → 922–1066 (switch from 1085) |
| Status of a queue | 299–384 hidden → 53–138 | in view | in view | in view |
| German tiles of Analytics | both cut → two lines | in view | in view | one cut → two lines |
| Title of a finding | 88 wide, cut → breaks | cut → two lines | cut → two lines | in view |
| Sign of an organization | 7 wide → 14 | 14 | 14 | 14 |
| Title of an AI for Office policy | 185 wide → 328 | same | same | same |
| Heading "Datenbanken" | card | scrolls | scrolls | 1055–1150 hidden → 976–1071 |

The tier of a tool was measured in all 8 languages at 1024 and 1280 px: beside the switch in each. Its longest text is German, 460 px.

## Checks

- Web tests: 1145 of 3790 files: every test of the 15 changed folders, the 244 files that read the source from disk, and those of the languages. 1143 files passed; 2 failed (10 tests of 22 222): `W/dashboard/dashboardNames.test.tsx` and `W/admin/adminActionRequests.test.tsx` looked for a text that now stands in the table and in the card. They were changed to read the table or to accept both; then both folders and the corrected language test ran again: 68 files, 1263 tests, all passed. The 1145 files were not run a second time in one go; only tests changed after that run.
- `npx astro check`: 7312 files, 0 errors, on the final state.
- `pnpm pre-pr`: 82 passed, 0 failed, 0 skipped, on the final state. Its first run failed in `golangci-lint` only, because the header `pcap.h` was missing on the machine; it was installed.
- No route and no service was changed, so no API, contract or integration test was run.
- One reviewer read the difference, one round, nothing severe. Fixed: the reason of List and Activate in words on a card, the size of two buttons there, a long target without a link on a card, the former words of a tool in the search of Denials, names on the axes of two charts. Left, because they are files of others: the two sister tabs (lines below).

## Seen red

Each new test ran against the code from before its point.

- Point 1: 4 tests (no cards in the three lists; `bg-primary` missing).
- Point 3: 20 tests, contrast below 4.5 to 1. For the CIS marks the two maps were exported in the old file first, so that the red is the contrast and not a missing export.
- Point 4: 6 tests ("Patches verwalten", "Geräte abfragen", "Skript ausführen" not found).
- Point 5: 1 test (the date was not "01.12.2026, 06:00").
- Point 6: 2 tests (no reason on the card). The widths: measured.
- Point 7: 1 test ("in 0 minutes" in place of "now"). The layout: measured.
- Review: 2 tests (no reason on the provider card; "run script" found nothing). The names on the axes: seen in the browser before and after.
- Point 8: 6 tests (raw codes, "Erkenntnisse", no German name). The layout: measured.
- Point 2: classes only, measured.

## To look at in a browser

1. `/admin/llm-provider-catalog` at 360 px, as a platform administrator, with one listed provider (one revision) and one draft: name, state and buttons are in view; the arrow beside "Revisions" opens the revisions inside the card; "Delist" asks first. In the dark theme "Add provider" has the blue of the other pages.
2. `/admin/ai-models` at 360 px with a priced and an unpriced model: "Offered" and "Edit" are in view; after Save the focus is back on Edit.
3. Dashboard at 360, 768 and 1024 px with an activity on a computer with a name of 49 letters, one of them failed: the time is in view.
4. `/backup#hyperv` at 1024 px with a host name of 49 letters: the state is beside "Manage".
5. `/analytics#capacity` at 1280 px with a growing disk of the same computer: the day is in view. At 1024 px the table scrolls.
6. `/monitoring#results` at 1024 px with a check whose name has 60 letters: three lines, not six.
7. `/cis-hardening#remediations`, `/ai-risk#approvals`, `/ai-risk#denials` and a configuration policy with a target limited to a role and a system, all in the dark theme: every mark is readable.
8. `/ai-risk#analytics`, `#approvals` and `#denials` in German with calls of `manage_patches` and `run_script`: German names, also in the chart "most used"; the search of Denials finds "Patches verwalten".
9. An agent with a schedule in German: "Nächster Lauf" with a German date.
10. A tool source with a tool that is off, tier 1, at 1280, 1024 and 360 px: the tier is beside the switch; on a phone the reason stands under "Test".
11. `/admin/system#health` at 360 px right after a run: the status is inside its card, "Last run: now".
12. `/analytics` and `/fleet` in German at 360 px: both tiles whole, "Befunde" above and below, the title of a finding whole.
13. `/ai-risk` with all organizations in view at 360 px, an organization with a name of 69 letters: the sign keeps its size.
14. `/ai-for-office#policy/<organization>` at 360 px: the title is below the button.
15. The window that converts network checks with one check without rules: words, no code.
16. `/sensitive-data#findings` in German with a finding of `pii_ssn`: "US-Sozialversicherungsnummer"; pointing at it shows the code.
17. `/backup#mssql` in German at 1280 px: "Datenbanken" is whole.

## Decisions for the owner

1. **Storage runway at 768 and 1024 px still scrolls.** Recommendation: draw the cards up to 1024 px in a later change; six columns with long names do not fit.
2. **Role and operating system of a policy target have the same neutral colour.** Recommendation: keep it, the words tell them apart and it is the rule of `chipTones.ts`.
3. **On a phone the title of a fleet finding has a column of 88 px**, because the tick box, the sign and the state stand beside it; a long title takes up to eight lines. Recommendation: put the state below the title on a phone in a later change.

## Lines for files of others

- `W/ai-risk/RateLimitStatus.tsx` 232 and `W/ai-risk/TierOverviewMatrix.tsx` 88 and 174 still take the code name apart. In each component `const toolName = useToolName();` (from `./useToolName`), then `{toolName(cfg.toolName)}`, `toolName(t.name).toLowerCase().includes(search)` (and `toolName` in the list of that `useMemo`) and `{toolName(tool.name)}`. `TierOverviewMatrix.test.tsx` 52 and `aiGovernanceMaturity.test.tsx` 27 and 42 compare with `formatToolName` and change with it. Names such as `manage_c2c_configs (create/update/delete)` are not in the catalog and keep their own words.
- `W/ai-risk/RateLimitStatus.tsx` 12 to 14, dark theme: `1: CHIP_TONE.success, 2: CHIP_TONE.info, 3: CHIP_TONE.warning` (from `../shared/chipTones`).
- `W/ai-risk/ToolDiscoveryPanel.tsx` 134, dark theme: `text-destructive-ink` in place of `text-red-700`.
- `W/admin/ThirdPartyCatalogEditor.tsx` 254: `bg-primary text-primary-foreground … hover:bg-primary/90` in place of `bg-blue-600 text-white … hover:bg-blue-700`.
- `L/locales/*/security.json`, `aiRiskToolExecutionAnalytics`: the series of the chart "most used" is called "Executions" in every language. Add `"executions"`: en "Executions", de-DE "Ausführungen", es-419 "Ejecuciones", fr-CA and fr-FR "Exécutions", it-IT "Esecuzioni", pt-BR "Execuções", tr-TR "Yürütmeler"; then in `W/ai-risk/ToolExecutionAnalytics.tsx` `name={t("aiRiskToolExecutionAnalytics.executions")}` in place of `name="Executions"`.
- `D/features/sensitive-data.mdx` 298, `patternId`: add "The list of findings shows it by name, for example *US Social Security number*. Point at the name to see the identifier, which `suppressPatternIds` takes."

## Release note

**Administration, AI and backup lists are easier to read on small screens, in the dark theme and in other languages.** AI providers, AI models and Recent Activity are shown as cards on a phone. Long computer names no longer hide the state of a Hyper-V machine, the day a disk is full or the tier of a tool. Marks in CIS hardening and AI governance are readable in the dark theme. Tools in AI governance, findings of a sensitive-data scan and reasons why a monitor cannot be converted have names in your language.

## Pull request text

**fix(web): administration, AI and backup lists are in view, readable and in the language of the page**

Lists of administration, AI and backup hid on a phone or beside a long name what a person needs, had marks that could not be read in the dark theme, and showed English words or codes in other languages.

- AI providers, AI models and the dashboard's Recent Activity are cards on a phone (`ResponsiveTable`). Their main buttons use the primary colour.
- A computer name of 49 letters no longer pushes away the state of a Hyper-V machine, the day a disk is full or the number of databases. A network check's name has a readable width. The tier of a discovered tool is beside its switch at 1024 and 1280 px in all languages.
- CIS remediations, AI governance and policy targets use the shared chip tones, at least 4.5 to 1 in both themes.
- AI governance (Analytics, Approvals, Denials) names tools as the agent builder and Approvals do. The search of Denials finds a tool by the name shown.
- The next run of an agent has its date in the language of the page. A run of some seconds ago is "now" in server health.
- Findings of a sensitive-data scan and reasons of a refused conversion stand in words in 8 languages.
- On a phone a card says in words why Test is off.

No change to who may do what, no API change, no migration.

Tests: new tests for each change of behaviour, each seen failing first; layout measured at 360, 768, 1024 and 1280 px before and after.

Refs #14905
