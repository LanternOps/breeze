# Handoff: discovery, network monitoring and printers keep what was not edited and say what could not be read

**PR:** #15036, https://github.com/LanternOps/breeze/pull/15036 (branch `fix/monitoring-discovery-true-states`, base `main`)

## What was asked, and the answer

| Item | Answer |
|---|---|
| 1. Discovery profile F1, F3 | Done. An edit sends the changed fields only. Manual stays manual; an interval or cron without fields in the form stays and is shown. Stored SNMP secrets are said to be stored, never shown. Kept settings are named. Tests go through the route with profiles made by the API. |
| 2. Discovery F4, F6 | Done. The route has a total, so the Changes tab shows it and loads more. Chips go by the address of the asset; "No address" and "Other subnets" are chips of their own. |
| 3. Network asset F1, SF1 | Done for the record and for all five tabs (Changes, Baselines, Assets, Results, SNMP Templates). |
| 4. Printers F1 | Done. `supplyHistoryTruncated` is a new field of the response. One bounded statement gives the estimate: it works on the daily rows in the database and returns one row per supply. The cap on daily supply rows is now 1,000,000 (it was 500,000, loaded into the API). |
| 5. Templates F1, F2 | Done. "Import from file" is removed. An unread usage is "Unknown" and holds the delete. |
| 6. Printer rows, SF2 | Done for printer rows. No change in `tunnels.ts` or another tunnel file was needed. |

## Review

Review run: in-session reviewer subagent. It reported eight findings; all are fixed, with a test for each (the first two are the important ones):

1. A first SNMPv3 passphrase was sent without the protocol the form showed.
2. A removed privacy passphrase left its protocol behind.
3. Kept template rows could show an old usage after a refresh that failed in part.
4. After a change to SNMPv3 the form did not say that stored communities are still tried. It says so now.
5. A stored subnet larger than the form allows blocked any other edit.
6. A read of several pages of changes could miss an event when the list moved between two pages.
7. Changes and Baselines showed the rows of the organization before while the next one loaded.
8. The keyboard: the web UI panel took it from a user who had moved on, and Replace, Remove and Keep lost it.

## Checks

| Check | Result |
|---|---|
| Web: discovery, monitoring (with printers), locales, all guards of `src/lib/__tests__`, on the tree merged with `main` | 2248 passed, 1 todo (138 files) |
| Web: monitors, SNMP | 82 passed; the SNMP folder ran again after the review fixes |
| Web: network device folder and record, shared parts, `pageFilterFieldLabels`, locales | 1867 passed, 1 failed (a leftover entry in `humanizedKeyBaseline.json` for a removed text); fixed, and the locale tests pass |
| Web: network device folder and record, after the review fixes | in a run of 1368, all passed |
| API unit: discovery, monitoring, monitors, SNMP, printers | 859 passed (54 files) |
| API contract tests (`vitest run contract`), before `main` was merged | 9464 passed, 3 skipped (284 files) |
| API integration: printers (5 suites) and the profile PATCH | 57 passed (6 files) |
| API integration: discovery, discovered assets, network monitors, SNMP, monitoring assets | 178 passed (18 files) |
| Shared: printer derivations | 57 passed |
| ESLint, API and web | clean |
| `astro check` and `tsc`, web | 0 errors |
| `tsc`, API runtime code (`tsconfig.src.json`) | 0 errors |
| `tsc`, API test code | not finished: out of memory here, left to CI. The three test files next to this change were checked alone: 0 errors |
| `pnpm pre-pr` | 58 passed, 2 failed: the API typecheck (out of memory, see above) and the web typecheck (one missing type annotation, fixed, then checked as above) |

## Seen red

- Discovery profile: 22 web tests. Changes, Baselines and subnet chips: 20. Network asset: 4. Printers page: 8 web and 3 integration tests. Monitoring tabs: 16. Review findings: 12.
- After the change, four monitoring tests still failed because the tests named the Retry button wrongly; the name in the tests was corrected.
- The paging test and the Baselines test of the review findings were corrected after their first run, and then seen red again with the fix taken out.
- **Not seen red:** `discoveryProfilePartialEdit` (6 integration tests), because the API already kept what was left out; and the test that compares the new estimate statement with the shared rules over 60 generated histories, which passed on the old code too, as it should.

## Refused calls

None. The PR and both comments went through REST.

## Not verified

- The pages in a browser: no local stack was brought up. Look at the place of the "Open Web UI" panel on a printer row (first and last row, and on a phone).
- A real connection to a printer's web page, and a real scan with an edited profile.
- The whole API and web unit suites and the other integration suites: left to CI.
- The typecheck of the API test code as a whole: it needs more memory than was available; left to CI.

## Decisions for the owner

1. "Import from file" was removed and no format was invented. If templates should be importable, that is a feature with an export beside it.
2. Replacing SNMP communities replaces all of them: the page never has the stored values, so it cannot add one.
3. A new subnet or another site asks for the stored SNMP secrets again. The API already required it; the form now says so before the save.
4. A profile whose own read fails is not opened for editing.
5. From SNMPv3 to v2c drops the v3 login, as before. From v2c to v3 keeps the communities and says that they are still tried.
6. Assets outside every scanned subnet got a chip "Other subnets"; the brief asked only for the chip without an address.
7. A bulk acknowledgement of more than 200 events goes out in parts of 200.
8. "Runs out in 14 days" is not a filter while the estimates are missing. "Low supplies" then counts by level alone, and the notice says so.
9. "Open Web UI" is shown on rows with an address only, and reads the asset on the first press.
10. The Baselines tab still reads at most 200 baselines; that was not part of the brief.
11. SF2 also names the asset lists of Network monitoring and Discovery. The button is ready for them (`NetworkAssetWebUiButton`), but they were not asked for.

One private note for the orchestrator.
