# Security pages after the walk: handoff

Branch `fix/security-pages-after-the-walk`, from `origin/fix/shared-parts-joined-44`. No pull request is open. Only `apps/web` changed.

| Point | State | What was done |
|---|---|---|
| SB3 User Risk: numbers stay "—" after Retry | fixed now | Retry reads the policy, the numbers and the list again. |
| SB5 CIS remediations | fixed now | Cards on a phone: check, device, baseline and status above Approve and Reject. In the table the reason has a line of its own under the row, and the device column stays in view while the table is moved sideways. |
| SB7 Time synchronization: Health and Findings | fixed now | Directly behind the device. Organization and site are cut, with the whole name on hover and for screen readers. |
| SB8 Sensitive Data findings | fixed now | The path is cut in the middle and keeps the whole file name; the device stands behind the path; its name has the first line to itself, on a phone and in the table. |
| SB25 `/fleet`: two nearly equal sentences, two Refresh | fixed now | The list says what its rows are; its button is "Refresh findings". |
| SB26 Stripe: space before the full stop | fixed now | Removed in the seven languages that had it; `es-419` had none. |
| SB27 User Risk switched off on the server | fixed now | The title no longer says "for this organization". |
| SB28 CIS search hint is cut | fixed now | Wider field, and a shorter hint in the seven other languages. |
| WA3 Clock report: Refresh drops the ticks | fixed now | Ticks stay over Refresh and over Retry; a device that left the filter loses its tick, also when it is on another page. |
| WA14 Clock report: last column under the fixed buttons | fixed now | Role and Source are hidden at first and can be chosen under Columns; "Last received" may take two lines. |

## Deviations

1. **WA14 hides two columns at first, Role and Source.** With Source alone hidden, the last column was still covered in German. People who have saved a choice of columns for this list keep it until they press Reset, so SB7 and WA14 do not reach them by themselves.
2. **SB8: Risk now stands before Pattern.** With the device in front, Risk would have gone under the fixed "Accept risk" button at 1280 px. Now Pattern is the one that is partly covered there.
3. **SB8: the rows of the table are taller** (about 73 px, before about 49 px), because state, Connect and the menu stand under the device name.
4. **WA3: Refresh does not read the sites again**, unless they could not be read before: that would be a second request.
5. **WA3: Retry keeps the ticks too.** The brief allowed it to stay as it was; the review showed that it dropped every tick after a page that could not be read.
6. **WA3: one case left.** When the check after Refresh itself fails, ticked devices on other pages lose their tick, with an error message. This rule is old, and errs on the side of sending no command. See the decisions.
7. **SB5: the reason why a request was returned** moved to the line under the row as well. Long device names go on in a second line.
8. **SB26: one wrong word repaired in the same key:** pt-BR said "Painel de listras" (a panel of stripes) for the Stripe dashboard.

## Measured in a browser

Chromium, with made-up API answers (no real API), at 360, 768, 1280 and 1440 px, English and German, light and dark, before and after. "In view" is the share of the element that is neither outside the list nor under a fixed column. The "before" pictures did not cover every width and theme for the Fleet, Stripe and User Risk pages; the "after" pictures do.

| Page | Before | After |
|---|---|---|
| CIS, 360 px | check, device, status 0 %; the German page 79 px too wide | check, device, status, Approve, reason 100 %; not too wide |
| CIS, 768 px | device 70 % (German), 95 % (English) | device, Approve, reason 100 % |
| CIS, 1280 px | reason 0 % | device, Approve, reason 100 % |
| CIS search hint | 228 px (English), 253 px (German) in a field of 190 px | 200 to 229 px in 244 px (360 px wide) and 270 px (1280 px wide), all 8 languages |
| Clock report, 1280 px | Health 35 to 40 % | every column shown at first 100 %, in en, de, es, fr, it, pt, tr |
| Sensitive Data, 1280 px | device and Connect 0 % | path, device, Connect, Type, Risk 100 %; Pattern 20 % (German), 65 % (English) |
| Sensitive Data, 360 px | device name about 60 px wide | the whole width of the card, 262 px |
| User Risk after Retry | "—" three times | three numbers |
| Fleet, 360 px | 54 px too wide, measured while it was still loading | not too wide, with rows |

Still not in view without moving the table sideways: the CIS Status column at 1280 px (0 % before too); at 768 px the last columns of the clock report, and Type, Pattern and partly Risk of Sensitive Data.

## Checks

- Tests of the changed folders (`cisHardening`, `devices/time`, `sensitiveData`, `security`, `fleet`, `integrations`) and of the languages: 289 of 289 files, 5718 tests passed. This ran before the last commit (the review fixes); after it, `cisHardening`, `devices/time`, Stripe, User Risk and the path (31 of 31 files, 502 tests), and `sensitiveData` with the languages (82 of 82 files, 1648 tests).
- Web tests that read the source from disk: 228 of 228 files, 5314 tests passed (1 is a `todo`), after the last commit.
- `npx astro check`: 0 errors, 0 warnings in 7220 files, on the last commit.
- `pnpm pre-pr`: 79 of 80 passed, 0 skipped. `golangci-lint` failed because a C header (`pcap.h`) was missing on this machine; with the header installed, the same lint ran alone with 0 issues. No Go file changed.
- No API tests: nothing under `apps/api` changed.
- One reviewer read the finished difference: no blocking defect, seven remarks. Six repaired; the seventh is deviation 6.

## Seen red first

- SB3: the numbers stay "—"; the thresholds are not asked for again (checked by taking that one call out).
- SB5, SB28: 15 tests on the old source: no cards, no line for the reason, device column not fixed, hint too long.
- SB7: order of the columns; no cut organization and site. WA14: 4 tests, Role and Source still shown.
- SB8: order of the columns; paths not told apart by the file name; device without a line of its own.
- SB25, SB26, SB27: old sentence and button; space before the full stop; "for this organization".
- WA3: ticks gone after Refresh and after Retry; sites read again.
- Not shown by a test: widths, and that the keyboard focus on a CIS baseline link stops beside the fixed device column (`scroll-margin`).

## To look at in a browser

1. `/security/cis-hardening`, Remediations, on a phone, with a pending request, one that was refused and one that failed with a long text: the card names the device above Approve and Reject, and shows the whole text.
2. The same list at 1280 px, moved to the right: the device stays. Then Shift+Tab from Approve to the baseline link: it is not under the device column (not tried).
3. `/devices/time` with more than 50 devices: tick on two pages, Refresh: the ticks stay. Move one ticked device to another site while a site filter is set, Refresh: only that one loses its tick.
4. `/devices/time` at 1280 px with an account that saved its columns earlier: old columns, until Reset.
5. `/sensitive-data#findings` with long paths in the same folder: hover shows the whole path; select and copy a row: the real path, without "…" (not tried in a browser).
6. `/security/user-risk` with the API stopped, then started, then Retry: three numbers.

## Decisions for the owner

1. Role and Source hidden at first in the clock report? **Recommended: yes.** Both can be chosen, and Role is also a filter above the list.
2. Ticks when the check after Refresh fails: drop them (today) or keep them and block the commands until a check succeeds? **Recommended: leave it**, until somebody reports it; a dropped tick is safe.
3. Read the sites again at every Refresh, for one more request? **Recommended: no.** It is one line in `FleetTimeSyncReport.tsx` (`refreshList`: leave out `if (siteError)`).

## Lines for files of others

Documentation (`apps/docs/src/content/docs/features/`):

- `time-sync.mdx`, around line 197, where it says that the selection is cleared when you select **Refresh**: "The selection is cleared when the search or a filter changes. **Refresh** keeps it; only a device that is no longer in the list loses its tick." Add: "**Role** and **Source** are hidden at first; choose them under **Columns**."
- `fleet-hygiene.mdx`, line 10, quotes the old sentence: now it is "One row for each finding, with the number of devices it affects. Open a row to see the evidence and what can be done."
- `cis-hardening.mdx`, line 37, "says why on its row": "says why under its row".
- `sensitive-data.mdx`, line 21, says that the search looks only through the file paths of the page on screen: "The search looks through the file paths and devices of all findings."

Web:

- `fleet/FleetOrchestrationPage.tsx`: its Refresh reads only the counts. To say so, use a key of its own ("Refresh counts") in place of `common:actions.refresh`.
- `security/ThreatPath.tsx` also shortens paths, but cuts a file name of more than 30 characters. It could use `shortFindingPath` from `sensitiveData/FindingPath.tsx`.
- de-DE `cisHardeningCisRemediationsTab.table.checkId` is "Ausweis prüfen" (to check an identity card); "Prüfungs-ID" is meant. The Spanish and Turkish words have the same mistake.
- The coloured badges for type, risk and status have little contrast in the dark theme. Not new.

## Release note

- **CIS remediations** are cards on a phone, with the device above Approve and Reject. On a wide screen the reason has its own line, and the device stays in view.
- **Time synchronization** shows health and findings next to the device, and keeps your selection when you refresh. Role and Source can be switched on under Columns.
- **Sensitive Data** findings keep the file name of a long path and show the device next to it.
- **User Risk** fills its numbers again after Retry.

## Pull request text

fix(web): security pages keep the device and the decision in view

The security lists hid what a row is about: on a phone a CIS request showed only Approve and Reject, and at 1280 px the device of a sensitive file and the health of a clock were out of view.

- CIS remediations: cards on a phone; in the table a fixed device column and a line for the reason; a search hint that fits.
- Time synchronization: health and findings behind the device, the last column in view (Role and Source are hidden at first), ticks stay over Refresh and Retry.
- Sensitive Data: paths are cut in the middle and keep the file name; device and risk stand before the pattern.
- User Risk: Retry fills the numbers; one message when the server has it switched off.
- Fleet Findings: a sentence of its own and "Refresh findings".
- Payments: no space before the full stop.

Nothing changes about what is approved, restored or deleted, or about who may do it. Web only; no migration, no new setting.

Tested with the web tests of the changed folders, the tests that read the source, `astro check`, and in a browser at 360, 768, 1280 and 1440 px in English and German, light and dark, with made-up API answers.

Refs #14905
