# Handoff: remove the old threat lists, and the documentation (W23, W24)

Branch `feature/15677-open-threats/wave-15688`, started from `feature/15677-open-threats/waves-web-joined` (`a242f2c36a`). `origin/main` was not merged. No pull request was opened, as ordered.

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | `/security/vulnerabilities`, `/security/edr`, lists of `/security/scans` | W23: old lists, filters, hash files and requests without a caller | fixed | The addresses still lead to the new list |
| 2 | `/incidents` | W23: finding branch of `IncidentsPage.tsx` (source link, promote link, badge) and its texts | fixed | The page asks only for tracked incidents, so nothing visible changes |
| 3 | all | W23: unused texts in 8 locales | fixed | 202 keys a locale: security 154, devices 37, common 10, pages 1. 14 lines left `humanizedKeyBaseline.json` |
| 4 | all | W23: ceilings of the nine new locale files | fixed | Down to the real counts. `security`, `devices` and `common` went down by what the removed texts counted |
| 5 | guards | W23: exceptions that named the old lists | fixed | `no-new-handwritten-selection.txt`, `no-bare-hash-anchor`, `no-silent-mutations`. `no-handwritten-list-search.txt` had no security line any more |
| 6 | navigation | W23: pins of the names | fixed | `common:nav.threats`, `pages:titles.securityThreats`; `titles.securityVulnerabilities` is gone |
| 7 | shared suites | W23: the old lists in six suites and in `usePageHistory` | fixed | `ThreatsPage` is mounted in their place; two differences, see "Differences of the new list" |
| 8 | `oldThreatLinks.test.ts` | the EDR addresses came from a helper | fixed | They are written out |
| 9 | incident record, `IncidentSourceFinding.tsx:22` | still builds a `/security/edr#…` address | left | The fallback for a server without `finding`. The address redirects. `edr/edrFilter.ts` and `edr/sourceMatch.ts` stay for it |
| 10 | docs | W24: old addresses, sources, states, actions, limits | fixed | New section "The Threats Page" in `features/security.mdx` |
| 11 | docs | W24: GravityZone detections "do not appear" on the Security tab | fixed | `features/edr-integrations.mdx` |
| 12 | `docs/agents/ui-coherence.md` | W24: glossary row **Threats** | fixed | |
| 13 | `apps/api/src/data/docsIndex.json` | W24 lists it | left | Not rebuilt, as ordered. Until it is, the assistant's documentation search describes the old pages |
| 14 | `features/incident-response.mdx` | near 109 and 111 | was fixed already | It names the Threats page and `/security/threats` at lines 100, 111 and 113 |

## Differences of the new list

1 to 4 are rules that tests of the old lists held. 5 was met while writing the docs. 2 and 4 were fixed in round 2 (at the end); 1, 3 and 5 stay, decided elsewhere.

1. `components/shared/list/ObjectList.tsx:977`: no pager is drawn beside a failed page. The way back is Retry (or Back of the browser). `pagedLists.test.tsx` tests that.
2. Fixed in round 2: the question names the file's path.
3. `components/security/threats/findingColumns.tsx:85`: the whole path is in a `title` only, so the keyboard does not reach it in the row. The details show it.
4. Fixed in round 2: an open question closes when the organization is switched.
5. `components/security/DeviceSecurityStatus.tsx:256`: in a build without `PUBLIC_ENABLE_ENDPOINT_AV_FEATURES` the status card draws no "Review threats", although `DeviceSecurityTab.tsx` passes it. The docs say what the code does.

One private note for the orchestrator: look at `apps/web/src/components/shared/list/useListData.ts` (the quiet re-read, near line 228). `refreshKeepsRows.test.tsx` leaves Threats out of its second case for it.

## Where the rules of the removed tests are tested now

Under `apps/web/src/components/security/`. `threats/` is short for `components/security/threats/`.

| Removed test file | Its rules are now in |
|---|---|
| `VulnerabilitiesPage.test.tsx` | `threats/ThreatsPage.test.tsx`, `threats/FindingList.test.tsx`, `threats/findingActions.test.tsx`, `threats/findingResult.test.tsx` |
| `VulnerabilitiesPage.hash.test.tsx` | `threats/oldThreatLinks.test.ts`, `threats/ThreatsPage.test.tsx`, `threats/findingLinks.test.ts` |
| `VulnerabilitiesPage.rows.test.tsx` | `threats/FindingList.test.tsx`, `threats/findingActions.test.tsx`; not: the path by keyboard (3 above) |
| `EdrPage.test.tsx` | `threats/ThreatsPage.test.tsx`, `EdrRedirect.test.tsx`, `threats/oldThreatLinks.test.ts` |
| `S1ThreatList.test.tsx` | `threats/findingActions.test.tsx`, `threats/sendFindingActions.test.ts`, `threats/offeredActions.test.ts`, `threats/incidentAction.test.tsx` |
| `HuntressIncidentList.test.tsx` | `threats/FindingList.test.tsx`, `threats/incidentAction.test.tsx`, `lib/incidents.test.ts` (`findingToIncident`) |
| `OtherEdrDetectionList.test.tsx` | `threats/FindingList.test.tsx`, `threats/FindingSourceNotes.test.tsx`, `threats/incidentAction.test.tsx` |
| `ThreatList.test.tsx` | `threats/FindingList.test.tsx`, `threats/findingActions.test.tsx`, `threats/DeviceThreats.test.tsx` |
| `threatsHash.test.ts`, `threatAddress.test.tsx` | `threats/findingLinks.test.ts`, `threats/oldThreatLinks.test.ts`, `RecommendationsPage.test.tsx` |
| `threatFilterQuery.test.ts`, `threatFilterBar.test.tsx` | `threats/findingFilters.test.ts`, `threats/FindingList.test.tsx` |
| `threatListReadStates.test.tsx` | `threats/findingsSource.test.ts`, `pageReadStates.test.tsx`, `refreshKeepsRows.test.tsx`, `shared/list/ObjectList.test.tsx` |
| `edrListConnection.test.tsx` | `threats/FindingSourceNotes.test.tsx` |
| `edrListPages.test.tsx` | `pagedLists.test.tsx`, `shared/list/ObjectList.test.tsx` |
| `edr/edrFindings.test.tsx` | `threats/FindingDrawer.test.tsx`, `threats/findingLabels.test.ts`, `threats/findingActions.test.tsx`, `threats/findingResult.test.tsx` (the question after a switch of the organization) |
| `edr/edrPage.server.test.tsx` | `threatsPage.server.test.tsx`, `EdrRedirect.server.test.tsx` |

## Deviations from the plan

- Files outside the plan's list, each needed by the removal: `recommendationLinks.ts` (it imported the old hash file; its link equals where the old address ended, and a test pins that), `ThreatPath.tsx` and `edr/useS1Quarantine.tsx` (no caller left, removed), `readStatesTestKit.ts`, two scan tests that import `follow` from there, `scripts/docs-review/mapping.json` (named `ThreatList.tsx`, names the new page now).
- `threats/linkImports.test.ts` read the deleted `useThreatFilter.ts` as its control. It reads `threats/FindingList.tsx` now. With `oldThreatLinks.test.ts` it was the only change below `threats/` in round 1.
- `locales/yaraCopyRule.test.ts` lost its two lines on `security:securityEdrPage.iocScansLink`, a text of the removed page.
- `/security/scans#threats` marks the Scans tab for the moment before the page moves on; before, no tab was marked.
- Left without a caller: `renderAction` in `usePromotion.tsx:93` (the plan says not to touch the file) with two texts, `SecurityPolicyEditor.tsx` (exported, mounted nowhere, as before).

## Look at in a browser

1. `/security/threats`, all organizations: list, quick filters, a row's details, Quarantine on a Breeze threat.
2. `/security/vulnerabilities#status=active`, `/security/edr#huntress`, `/security/scans#threats`, `/incidents#kind=finding`: each ends in the list with its filter.
3. `/security/recommendations`: the recommendation on active threats opens the open Breeze threats, newest first.
4. `/incidents`: tracked incidents as before. An incident made from a finding still links to it.
5. A device, Security tab, with and without the EDR and antivirus build flags.

## For the next waves

- `docsIndex.json` has to be built once before the release.
- The docs describe the server part (`actions[]`, site limit, hidden findings of disconnected sources). It is not on this branch, so those sentences were checked against the shared types and the web code only.

## Checks of round 1

| Check | Result |
|---|---|
| Web tests: `components/security`, `components/incidents`, `components/dashboard`, `components/devices/Device*`, `lib`, `locales` | 669 files: 668 passed, 1 failed (`linkImports.test.ts`, its control was deleted). Fixed, 7 of 7 pass |
| Web tests: `components/shared`, `components/devices`, and all tests that read source from disk (201 of 201 files that the search finds) | 720 files, 12915 passed, 1 todo |
| `refreshKeepsRows`, `linkImports` after the last edit | passed |
| `astro check` in `apps/web` | 6606 files, 0 errors, 0 warnings |
| `eslint` on the changed web files | clean |
| `pnpm pre-pr` after the last change | 64 passed, 0 failed, 0 skipped |
| Docs build | 220 pages |
| Links in the built pages that changed | 1144 followed with their anchors, 0 bad |
| `aiToolsDocs.test.ts` | 44 passed |
| Search for the two old addresses | redirects, their tests, the fallback of an incident, the table of old addresses in the docs, and history |

**Seen red.** With their exceptions taken out and the old files still there, `no-new-handwritten-selection` failed on `ThreatList.tsx` and `no-bare-hash-anchor` on `EdrListEmpty.tsx:36`. `navigationNames` passed then; its new pins were not seen red.

**Refused calls:** none.

**Not verified:** nothing was opened in a browser or run against a server. Playwright was not run; no spec uses a removed control (searched; `VulnerabilitiesPage.ts` there is the page of CVEs). The whole web suite and the whole API suite were not run.

Review run: in-session reviewer subagent. No blocking finding. Fixed: a sentence on the status card, two on Create incident without the build flag, and a test comment. Left then and listed above: 2, 3, 4 and the private note.

## Pull request text

Title: `refactor(web): remove the old threat lists, and document the Threats page`

```markdown
> **May only reach `main` after the server part of #15677.**

## Summary

- Removes the former threat lists (Threats, EDR with its three tabs, the Threats tab of IOC Scans, the list on a device) with their filters, requests and texts. All of it is in the one list on **Security → Threats**.
- The guards lose the exceptions that named those files, and the shared suites for failed, refused and repeated reads mount the new list.
- The question before Quarantine, Remove and Restore names the file's path, so two threats with one name on one device can be told apart.
- An open question closes when the organization is switched, and nothing is sent.
- Documents the Threats page: five sources, four states, what each source can do, what a site limit and a disconnected source mean for the list, and where the old addresses lead.

Apart from these two points, what a person sees on the remaining pages does not change. The old addresses go on working.

## Linked Issues

Closes #15688
Refs #15677

## Merge Danger

**Door:** two-way

**Blast radius:** the security pages of the web app, and the docs

## Type of Change

- [x] Bug fix (the two points on the question)
- [x] Refactor (no behavior change)
- [x] Documentation

## Testing

- Web: `components/security`, `incidents`, `devices/Device*`, `lib`, `locales`, and every test that reads source from disk: 733 files, 13396 tests passed, 1 todo. Before the last two commits also `components/dashboard`, `shared` and all of `devices`.
- New tests for the path in the question and for the switch of the organization, each seen red first.
- `astro check`: 6606 files, 0 errors. `eslint` on the changed files: clean. `pnpm pre-pr`: 64 passed, 0 failed, 0 skipped
- Docs build: 220 pages; 1144 links of the changed pages followed, 0 bad. `aiToolsDocs.test.ts`: 44 passed.

**Left to CI:** the whole web suite and the whole API suite.

**Not verified**
- Nothing was opened in a browser or run against a server.
- Playwright was not run. No spec uses a removed control.
- Sentences in the docs about what the server answers were checked against the shared types and the web code.

`apps/api/src/data/docsIndex.json` is not rebuilt here. It is built once before the release.

## UI coherence (section 6)

No page, list, table, filter, tab strip or overlay is added. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0. No new noun; the glossary row **Threats** names the new address.

Review run: in-session reviewer subagent (not for the last two commits)

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtbuvCZ6V9F98NecDynEW
```

## Release note

None, as the plan says for W23 and W24.

## Decisions for the owner

1. Is Retry enough beside a failed page of the threat list, or should the shared list keep its pager there (difference 1)? Taken: left as it is.
2. Answered: the question names the path again (round 2).
3. Should "Review threats" also be on the status card without the antivirus build flag (difference 5)? Taken: left, and documented as it is.
4. `apps/docs/src/content/docs/features/incident-response.mdx:119`: does this sentence still hold?

## Round 2

Work branch: two new commits, `1146d8c977` and `5e8c89eaef`. The sections above and the pull request text are corrected where a point changed them.

| # | Point | What changed |
|---|---|---|
| 1 | The file path in the question | `requestOf` in `threats/findingActions.tsx` gives each target the `filePath` of its row. One line serves every action, so Quarantine, Remove and Restore name it, and so do Kill and Roll back where the row has a path |
| 2 | A question and a switch of the organization | `useFindingActions` closes its question when the organization it was asked in is left. The rule is in the hook, so the page list, the details drawer and the list of a device are alike. An organization that only becomes known after the question is no switch |
| 3 | Code without a caller | `fetchEdrDetections`, `EdrDetectionQuery`, `EdrDetectionPage`, the re-export of `EdrDetectionDto`, three type imports and two tests are gone. Nothing in `apps/web`, `apps/mobile` or `ee/` called them |
| 4 | The other differences | Left, as ordered. `components/shared/list/**` was not edited |

**Seen red before the code** (8 cases)

- `threats/findingActions.test.tsx`: two threats with one name on one device, for Remove, Quarantine and Restore (3); a switch to another organization, to all, and from all to one (3).
- `threats/findingResult.test.tsx`, with the real list and the real drawer: the question of the list and that of the drawer (2). The drawer's case was corrected once after the code: it looked for the request of the new organization in the wrong place. The line that was red is unchanged.

**Guards, green before the code as well**

- The question stays when another action is answered, and when the organization becomes known later. Both went red with a trial change that closed it too often.
- The question of the real list stays over a re-read in place and over another page. That trial change did not turn this one red, so it was never seen red.
- A threat without a path is named without one.

**Checks**

| Check | Result |
|---|---|
| Web tests: `components/security`, `components/incidents`, `components/devices/Device*`, `lib`, `locales`, and the 201 files that read source from disk | 733 files of 733 that the filters select passed (the web app has 3313); 13396 tests passed, 1 todo |
| `astro check` in `apps/web` | 6606 files, 0 errors, 0 warnings |
| `eslint` on the 5 changed files | clean |
| `pnpm pre-pr` | 64 passed, 0 failed, 0 skipped |

**Not verified:** nothing was opened in a browser. No second review was run.

**Left open:** the question of Create incident is not one of `useFindingActions`. It comes from `usePromotion.tsx`, which was to be left alone, and nothing there closes it when the organization is switched. Found by reading, not tried.
