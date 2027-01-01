| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | AI chat history, Analytics charts, Automations, Invoice send, caller verification (ticket badge and dialog), restore point badge, Archive organization, Partner settings, Entra tenant panel | F1: ten files wrote dates with the browser's locale | fixed | All ten lines left `no-locale-date-time.txt`. The invoice due date stays in English on purpose: see "Decisions for the owner". |
| 2 | AI impact, Quote order breakdown, circuit and placement cards, device reattach, Fleet posture, network device page, fleet finding drawer, UniFi telemetry, printer usage, Patches (Compliance and Vendor updates), Session history, AI quality | F2: sixteen files drew their own empty mark | fixed; one value needs the API | All sixteen lines left `no-local-missing-value.txt`. The bytes of a session row need the API: see below. |

# Dates follow the language, and an empty value says why it is empty

**Asked:** dates in ten files follow the console language and clock setting; sixteen files use `MissingValue` with the reason the API means.
**Stands:** both findings done and pushed on `fix/dates-and-missing-values`. No pull request was opened, as asked, so there is no PR number. Nothing was "fixed already": all 26 files still had the defect on the `main` this branch started from.

## What an empty value means, and the reason chosen

| file | value | what null (or empty) means | reason |
|---|---|---|---|
| `aiAgents/ImpactHelpdeskBand` | sent unchanged; cards per ticket; minutes to a decision | no decided draft; no ticket; no decision by a person | notApplicable |
| `billing/quotes/QuoteOrderBreakdown` | vendor, SKU, part number, unit and extended cost | nobody entered it on the line | notReported |
| | markup | no cost entered / cost is zero | notReported / notApplicable |
| `devices/AssetCircuitCard` | bandwidth, service type, provider, circuit ID | nobody entered it | notReported |
| | additional sites served | the list came empty, which does not prove there are none | notReported |
| | termination: interface name / asset name | not recorded / the asset is bound but its name did not come | "Not reported" / "Unknown" in the sentence |
| | interface with no name and no kind | the device did not say | notReported |
| `devices/PhysicalPlacementCard` | room, rack, rack unit, height | nobody entered it | notReported |
| `devices/ReattachDeviceForm` | hostname, OS, model, serial, UUID, agent version, enrolled, last seen; place of a source that is not parked | the device did not send it; the answer does not hold that place | notReported; unreadable time: unknown |
| `devices/fleetPostureList` | all three columns on a network or manual row | no posture scan for this class | notApplicable |
| | status, version | never scanned, or found without a version / scanned and not found | notReported / none |
| | last scan | never scanned / unreadable | notReported / unknown |
| `networkDevice/IdentityCard` | IP, MAC, manufacturer, model, names, OS, object ID, first seen | the scan did not get it (unreadable first seen: unknown) | notReported |
| | site, discovery profile | no id / an id whose name did not come | none / unknown |
| | discovery methods | empty list | none |
| `networkDevice/PollConfigSummary` | template | nothing polls the asset / a poller without a template / a template that is not in the list | notApplicable / none / unknown |
| | interval, transport | nothing polls the asset | notApplicable |
| `networkDevice/primitives` | `Field` and `UnknownValue` (also used by the SNMP section) | the scan or poller did not send it | notReported |
| `fleet/findingMembers` | source, last seen in finding | not a member, or not an agent device (unreadable: unknown) | notApplicable |
| `unifi/TelemetryViewerCard` | MAC, state, controller state, uptime, CPU, memory, uplink, radio values, client host and IP | the controller did not send it | notReported |
| | PoE ports | not read / an empty list | notReported / none |
| | client counts | a device without Wi-Fi counts none / not sent | notApplicable / notReported |
| | signal | wired client / Wi-Fi client without a value | notApplicable / notReported |
| `printers/PrinterUsageTable` | serial, start and end count, pages per day | no reading, or readings that do not cover the period | notReported |
| | site | every printer has a site, so only its name can be missing | unknown |
| | replaced | nothing found | none |
| `patches/patchDeviceList` | every column on a network or manual row | takes no patches | notApplicable |
| | the six counts | never scanned / scanned and zero | notReported / **0 is shown** |
| | reboot | false / false on a Mac, where the agent cannot tell, or null | none / notReported |
| | last installed, last activity | no patch data / unreadable | notReported / unknown |
| `patches/vendorUpdatesList` | every column on a network or manual row | no vendor updates | notApplicable |
| | vendor | no vendor tool is offered, also when the maker is not known / still being evaluated | notApplicable / notReported |
| | last run, last success | unreadable ("Never" stays for no run) | unknown |
| `remote/SessionHistory` | duration | not recorded | notReported |
| | bytes of a row | 0 bytes **or** no count: the API sends null for both | unknown |
| | total and average with no session | nothing to add up / nothing to divide by | none / notApplicable |
| | total bytes with sessions | no session had a count | notReported |
| | start; user | unreadable; the user's record did not come | unknown |
| `aiModels/AiQualityTable` | cost, rates, turns, agent completion | nothing to divide by | notApplicable |
| | failover rate | this server does not record it | notReported, with the existing hint |

No column of these files has a "Not reported" filter, so `filterable` is not used.

## Needs the API (left, web only)

- `apps/api/src/routes/remote/sessions.ts` sends null for a session that moved 0 bytes. Once it sends 0, the row shows "0 B" with no web change (a test already holds that); then change the null case to `notReported`.
- Printer usage: when the report is cut, replacements are not computed and each row gets an empty list, which reads "None" (and "0 replaced" in the organization line, as before). The page shows its notice that the report is partial, but the table is not told.
- Fleet posture: the list does not get the scan's errors, so "None" means "the last scan did not find it", also if that scan was partly blocked.

## Pull request text

fix(web): dates follow the language, and an empty value says why it is empty

```markdown
## Summary

- Dates and times in ten more places follow the console language and the clock setting instead of the browser's locale. A day without a time is the same day in every time zone, and a date that cannot be read says "Unknown", never "Invalid Date".
- Sixteen more places no longer draw their own dash. They use `MissingValue` with the reason the API's null stands for: not reported, not applicable, unknown or none. A zero is shown as a value.
- Both guard baselines get shorter: 10 lines out of `no-locale-date-time.txt`, 16 out of `no-local-missing-value.txt`.

Small changes a reader can see: the patch counts of a scanned device show `0` instead of a dash, a session total of 0 bytes shows "0 B", and the restore point badge follows the person's 12 or 24 hour clock.

The invoice due date in the send preview stays in English, because the email it previews is always in English.

## Linked Issues

Refs #14941, #14905

## Merge Danger

**Door:** two-way

**Blast radius:** how dates and empty cells read in 26 web components; no request, API or data change

## Type of Change

- [x] Bug fix

## Testing

- [x] Added new tests, each seen red first (exceptions are named below)
- `vitest run` over every test of the changed folders, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales` and every web test that reads source from disk (200 files): 1310 files passed, 22883 tests passed, 1 todo
- `pnpm lint` in `apps/web`: no problem
- `pnpm pre-pr`: 61 passed, 0 failed, 0 skipped (includes the web typecheck, `astro check`)
- Review run: in-session reviewer subagent. It found reasons that claimed more than the API knows; six were fixed.

**Not verified**

- No browser run: layouts at 390, 1024 and 1280 px were not looked at.
- Playwright specs were not run. No spec or page object reads a changed text.
- The whole web suite, and the API and integration suites, were not run here and are left to CI.
- Two tests passed before the change and only hold what was right already: the day of the invoice due date, and a restore point time that cannot be read.

## Checklist

- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] Settings rule 9: no setting is added or moved. `PartnerSettingsStatus` and `ArchiveOrgModal` only format a date; the count of places a setting is configured is unchanged.
- [x] UI coherence: no page, table, filter, tab strip or overlay is added. Shared parts used: `MissingValue`, `lib/dateTimeFormat`. Hand-written formatters and empty marks added: 0.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtbuuXzrN1WBQnUfUFUwy
```

## Release note

Dates and times in more parts of the console now follow your language and clock setting. Empty cells in patch, network device, printer, UniFi, session and AI lists now say whether a value was not reported, does not apply, is unknown or is none, and a count of zero shows as 0.

## Decisions for the owner

1. **Invoice due date in the send preview.** It is the text of the email, and the API always writes that email's date in English. I kept English so that the preview matches. If invoices should follow the customer's language, the API has to change first.
2. **Restore point time.** It was always 24 hours; it now follows the person's clock setting, like every other time.
3. **Reboot on a Mac.** The agent cannot detect a pending reboot there and sends "no". Patches > Compliance now says "Not reported". The Devices list (not in this brief) still says "None" for the same Mac.
4. **Vendor column.** A device no vendor tool is offered to reads as "not applicable", also when its maker is not known yet. A separate word for "maker not known" needs the API.

## Pages to look at in a browser

- **AI chat history** (the list in the chat sidebar), **Analytics** charts, **Automations** with a last run older than a week: console language German, dates read the German way.
- **Organizations > Archive**, the message after archiving; **Partner settings**, "saved at"; **portal access > Entra tenant**, proven date and link expiry; **Ticket > verify caller**, badge and "expires" time: switch the 12/24 hour setting.
- **Billing > Invoice > Send**: the due date is the same day with the computer's zone set to Los Angeles.
- **Fleet > Patches > Compliance**: a scanned device shows 0, a device never scanned a dash (point a screen reader at it: "Not reported"); change the class to network: "Not applicable". **Vendor updates**: a device without a vendor tool.
- **Fleet posture**: open a product, and the "Never scanned" count. **Fleet > a finding**: members list.
- **A network device**: Overview > scan details, and Monitoring with and without SNMP polling; an asset with circuits and no placement.
- **Monitoring > Printers > Usage**: a printer without readings. **Integrations > UniFi > Deep telemetry**: a switch and a wired client.
- **Remote > Session history**: no sessions (None, and a dash for the average), and a session without bytes (Unknown).
- **AI usage > Quality** and **AI agents > Impact**: a row with no conversations or no decided draft.
- **Quotes**: an accepted quote with a line without cost, margin shown.
- **Devices > reattach**: a source without a serial number.
- At 390, 1024 and 1280 px: "None" and "Unknown" are wider than the dash they replace.

## Deviations

- Three commits, not two: one for each finding, and a third with the review fixes of finding 2, so that pushed history was not rewritten.
- `RemoteSession` has a new optional field `userMissing`. `SessionHistoryPage.tsx` was not in the brief, so the strings its dialog and CSV read stay as they were, with their `-`.
- `patchActivity.ts` and its "—" stay: the list no longer reaches that text, but the function is not in the brief.
- A chart's axis label that is no date stays the raw text: many axes are not dates.
- No locale text was added or removed; every word was there already.
- `HEAVY_POOL=4 PRE_PR_JOBS=2`; heavy commands ran one after another.

## For the next waves

- Import `MissingValue` from `shared/states/MissingValue`, not from the barrel, in files whose tests mock `stores/auth` without `registerOrgIdProvider`: the barrel loads the store and breaks those tests.
- `src/__tests__/readerSettings.ts` (`readAs({ locale, zone, clock })`) sets language, zone and clock for a test.
- The guard finds constants and helpers that hold only a dash. An inline `?? '—'` passes it; `SessionHistoryPage.tsx` and the mapper in `networkAssets/assetTypes.ts` still have such marks.
- `formatRelativeTime` in `lib/utils.ts` writes English and the browser's date; `findingMembers` still uses it, because that file belongs to others.

## Review

Review run: in-session reviewer subagent. Eight findings, none in the dates. Fixed: sites of a circuit, reboot on a Mac, bytes of a session row, vendor not offered, client count of a UniFi device without Wi-Fi, site name of a printer. Left, because they need the API or a page outside the brief: a cut printer report, a partly blocked posture scan. The affected tests were changed first and seen red (7 failed), then green.

## Checks

All after the last code change, with `origin/main` merged (it had nothing new):

| check | result |
|---|---|
| tests of the 19 changed folders, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales`, and the source-reading tests | 1310 files passed, 22883 tests passed, 1 todo |
| of these, web tests that read source from disk | 200 of 200 files |
| `pnpm lint` in `apps/web` | passed |
| `pnpm pre-pr` | 61 passed, 0 failed, 0 skipped; includes eslint and the typecheck of web |

An earlier `astro check` found one type error, in a new test; it was fixed before the run above.

**Seen red first**

- `no-locale-date-time` without its ten lines: failed, and named exactly the ten files. `no-local-missing-value` without its sixteen: failed, and named exactly the sixteen.
- Finding 1: 17 tests failed before the fix. Taking the time zone out of the invoice date made its test fail as well, so that test can catch the shifted day.
- Finding 2: 48 tests failed before the fix (one of them partly for a wrong fixture, corrected). One showed "Invalid Date" in the finding members list.

**Refused calls:** none.

**Not verified:** a browser, the layouts at the three widths, a screen reader, the Playwright specs, the whole web suite, and the API and integration suites (no API change). The documentation was searched for dashes and renamed controls; the pages on patches, UniFi, printers and AI stay true, so none changed.

One private note for the orchestrator: look at `apps/api/src/services/circuits.ts`.

# Round 2

Four points from the independent review, in one commit on the same branch: `fix(web): four empty values claim only what the answer proves`. `main` was not merged and no pull request was opened. Where this section differs from the text above, this section holds.

| point | file | what changed |
|---|---|---|
| 1 | `printers/PrinterUsageTable.tsx`, `PrintersPage.tsx` | The table gets `truncated` of the **usage** answer. When it is set, an empty list reads "Unknown", a list with entries stays as it is, and the organization line leaves out "N supplies replaced". Without the cut, "None" and the sum stay. |
| 2 | `networkDevice/IdentityCard.tsx` | No discovery methods: "Not reported". No profile: always "Unknown". |
| 3 | `patches/patchDeviceList.tsx` | Zero counts of a device that is open for a container image alone, with no patch data: "Unknown". Never scanned stays "Not reported"; compliant stays 0. |
| 4 | `remote/SessionHistory.trueStates.test.tsx` | Rows and sums as the route sends them. No product code changed. |

**Why, where it was a choice**

- Point 1: `supplyHistoryTruncated` belongs to the other read (the fleet of printers, for the estimates) and says nothing about `replaced`. The usage answer has one flag for two cuts: too many rows, or too much supply history. When only the rows were cut, the replacements of the rows shown are complete, and the table still says "Unknown". That is careful, not wrong; a flag of its own needs the API. The CSV of a cut report leaves the cell empty, and its file name and a warning already say it is cut.
- Point 2: the answer for one asset does not say whether it was entered by hand or found by a scan, so the two cannot be told apart. Sending the asset's `source` would allow "None".
- Point 3: a device with an install time has a patch row, which the API takes as proof of a scan, so its zeros stay 0 also without a scan time.
- Point 4: when no session has a duration, the sum and the average arrive as 0 and the page shows "<1s" for both. The test now holds that as it is. When some sessions have one, the average is over those only.

**For the list of API wishes:** 0 bytes of a session row as 0; null for the sum and average of durations when no session has one; a flag for cut replacements alone; `source` in the answer for one asset; whether a device was ever scanned for patches. The earlier remark that a test already holds "0 B" for a row no longer applies: that test used an answer the API does not send. The code still shows "0 B" once the API sends 0.

**Seen red**

- Points 1, 2 and 3: one test each failed before the fix, 3 failed and 255 passed: "None" instead of "Unknown" (replaced), "None" instead of "Not reported" (methods), "Not reported" instead of "Unknown" (counts). In the first two the run stopped at the first wrong value, so the sum of replacements and the profile were not seen red on their own.
- Point 4: the code was already right, so the two tests could not fail. With the code made wrong on purpose (null and 0 bytes as "Not reported") both failed; the code was then put back.
- Not seen red, they hold what was right: a whole report keeps "None", and a zero beside an outstanding patch is a count.

**Checks, after the last code change**

| check | result |
|---|---|
| tests of `monitoring/printers`, `devices/networkDevice`, `patches` and `remote` (top level of each), the `NetworkDevice*` tests, and the source-reading tests | 338 of 338 files passed, 7258 tests passed, 1 todo |
| of these, web tests that read source from disk | 200 of 200 files |
| `pnpm lint` in `apps/web` | passed |
| `pnpm pre-pr` | 61 passed, 0 failed, 0 skipped |

Not verified: a browser, the Playwright specs, the whole web suite, and the API and integration suites. No second reviewer subagent ran for this round.

**Look at in a browser:** Monitoring > Printers > Usage with a cut report (notice above the table); a network device entered by hand, scan details; Patches > Compliance with a device whose only open item is a container image.

## Pull request text, corrected

fix(web): dates follow the language, and an empty value says why it is empty

```markdown
## Summary

- Dates and times in ten more places follow the console language and the clock setting instead of the browser's locale. A day without a time is the same day in every time zone, and a date that cannot be read says "Unknown", never "Invalid Date".
- Sixteen more places no longer draw their own dash. They use `MissingValue` with the reason the API's null stands for: not reported, not applicable, unknown or none. A zero is shown as a value.
- Both guard baselines get shorter: 10 lines out of `no-locale-date-time.txt`, 16 out of `no-local-missing-value.txt`.

Small changes a reader can see: the patch counts of a scanned device show `0` instead of a dash, a printer usage report that was cut gives no sum of replaced supplies, a session total of 0 bytes shows "0 B", and the restore point badge follows the person's 12 or 24 hour clock.

The invoice due date in the send preview stays in English, because the email it previews is always in English.

## Linked Issues

Refs #14941, #14905

## Merge Danger

**Door:** two-way

**Blast radius:** how dates and empty cells read in 26 web components; no request, API or data change

## Type of Change

- [x] Bug fix

## Testing

- [x] Added new tests, each seen red first (exceptions are named below)
- First round, `vitest run` over every test of the changed folders, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales` and every web test that reads source from disk: 1310 files passed, 22883 tests passed, 1 todo
- After the last code change, `vitest run` over the folders it touched and every web test that reads source from disk (200 files): 338 files passed, 7258 tests passed, 1 todo
- `pnpm lint` in `apps/web`: no problem
- `pnpm pre-pr`: 61 passed, 0 failed, 0 skipped (includes the web typecheck, `astro check`)
- Review run: in-session reviewer subagent. It found reasons that claimed more than the API knows; six were fixed. A second, independent review led to four more corrections.

**Not verified**

- No browser run: layouts at 390, 1024 and 1280 px were not looked at.
- Playwright specs were not run. No spec or page object reads a changed text.
- The whole web suite, and the API and integration suites, were not run here and are left to CI.
- These tests passed before the change and only hold what was right already: the day of the invoice due date, a restore point time that cannot be read, the printer usage report that was not cut, and a zero beside an outstanding patch. The two session history tests for missing and zero bytes were adapted to what the API sends and seen red against a deliberately wrong version.

## Checklist

- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] Settings rule 9: no setting is added or moved. `PartnerSettingsStatus` and `ArchiveOrgModal` only format a date; the count of places a setting is configured is unchanged.
- [x] UI coherence: no page, table, filter, tab strip or overlay is added. Shared parts used: `MissingValue`, `lib/dateTimeFormat`. Hand-written formatters and empty marks added: 0.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtbuuXzrN1WBQnUfUFUwy
```
