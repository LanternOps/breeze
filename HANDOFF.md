# Handoff: plan "Open threats in one place" (round 3)

- **PR:** #15632 (draft), https://github.com/LanternOps/breeze/pull/15632, branch `docs/spec-one-threat-list`, `Refs #14971`
- **Spec:** `docs/superpowers/specs/2026-12-28-open-threats-in-one-place-design.md`, status approved (2026-12-28), owner questions are decisions in §10
- **Plan:** `docs/superpowers/plans/2026-12-28-open-threats-in-one-place.md`, 27 waves

## Waves that can start at once

**W01** (contract), **W02** (locale files) and **W03** (switch in the shared list). They share no file and wait for nothing.
When W01 and W02 are on `main`, the next three can start: W04, W09a, W16. After W04 and W09a, nine waves can run side by side.

**Needed from outside:** the pull request that corrects the SentinelOne states (`api/jobs/s1Sync.ts`) is not on `main` yet. W05a waits for it, and W05b, W06, W08 and W17 wait for W05a.

## Wave table

| Wave | What | Files it owns (short) | After | Size | Area | Rigor |
|---|---|---|---|---|---|---|
| **W01** | Contract: states, row, answer, request | `packages/shared`: `types/securityFindings.ts`, `validators/securityFindings.ts`, both `index.ts` | none | 400 | shared | normal |
| **W02** | Locale files and their register | 9 new `locales/*/<name>.json`, `translationCoverage.test.ts` | none | 450 | web | normal |
| **W03** | Shared list: switch for "select all matching" | `shared/list/ObjectList.tsx` and its test | none | 100 | web | normal |
| **W04** | Rule: what a caller sees, active connections | `securityFindings/rule.ts`, `connections.ts`, `securityIntegrationDisconnect.ts`, `edrProviders/readScope.ts`, `incidents.helpers.ts` | W01 | 750 | API | **high** |
| **W05a** | The union, its filters and counts | `securityFindings/query.ts` | W04, P0 | 650 | API | **high** |
| **W05b** | Rows, actions, route | `routes/security/{findings,index}.ts`, `securityFindings/{rows,actions}.ts`, `mcpCoverage.ts` | W05a | 700 | API | **high** |
| **W06** | One finding, and what was looked at | `securityFindings/{detail,sources}.ts`, `routes/security/findings.ts` | W05b | 600 | API | **high** |
| **W07** | Incident from a finding | `routes/incidents.ts`, `incidents.validation.ts`, `securityFindings/incidentLink.ts` | W04 | 400 | API | **high** |
| **W08** | Dashboard number and score | `routes/security/{dashboard,scoreAnswers,helpers}.ts`, `aiToolsSecurityCompliance.ts` | W05a | 500 | API | **high** |
| **W09a** | List groundwork and the empty places | `threats/`: filters, labels, links, `offeredActions`, test kit, five placeholders; `threatFilters.json` | W01, W02 | 750 | web | normal |
| **W09b** | Reading the list | `threats/findingsSource.ts` | W09a | 250 | web | normal |
| **W10** | Old addresses | `threats/oldThreatLinks.ts` | W09a | 400 | web | normal |
| **W11** | Sending actions | `threats/sendFindingActions.ts`, `lib/edr.ts`, `no-silent-mutations.test.ts` | W09a | 450 | web | **high** |
| **W12** | Action menu, bulk bar, question, result | `threats/findingActions.tsx`, `ThreatActionDialog.tsx`, `threatActions.json` | W09a | 600 | web | **high** |
| **W13** | Incident action and link back | `threats/incidentAction.tsx`, `usePromotion.tsx`, `lib/incidents.ts`, `incidentRecord.ts`, `IncidentDetailPage.tsx`, `threatIncident.json` | W09a | 550 | web | normal |
| **W14** | Drawer | `threats/FindingDrawer.tsx`, `ThreatDetail.tsx`, `ThreatRulePanel.tsx`, `threatDrawer.json` | W09a | 600 | web | normal |
| **W15a** | Source notes and empty text | `threats/FindingSourceNotes.tsx`, `threatSources.json` | W09a | 400 | web | normal |
| **W15b** | The list and the page component | `threats/{FindingList,ThreatsPage,findingColumns}.tsx`, `threats.json` | W03, W09b, W15a | 700 | web | normal |
| **W16** | Provider numbers on the overview | `EdrSummaryPanel.tsx`, `EdrProviderStrip.tsx`, `edrOverview.json` | W02 | 450 | web | normal |
| **W17** | Switch on: address, navigation | `pages/security/{threats,vulnerabilities}.astro`, `Sidebar.tsx`, palette files, `{common,pages}.json` | W06, W07, W10 to W14, W15b | 300 | web | normal |
| **W18** | Dashboard card | `dashboard/{dashboardLinks,types}.ts`, `SecurityPostureCard.tsx` | W08, W17 | 300 | web | normal |
| **W19** | EDR page becomes a redirect | `pages/security/edr.astro`, `EdrRedirect.tsx`, `EdrSummaryPanel.tsx`, `Sidebar.tsx`, `paletteIndex.ts`, `docsMapping.ts` | W16, W17 | 350 | web | normal |
| **W20** | IOC Scans without the Threats tab | `SecurityScansPage.tsx`, `FleetScans.tsx`, two address suites | W17 | 350 | web | normal |
| **W21** | Security Response: incidents only | `IncidentsPage.tsx`, `incidentsPage.json` | W17 | 350 | web | normal |
| **W22** | Device record: one threat list | `DeviceSecurityTab.tsx`, `DeviceEdrPanel.tsx`, `DeviceEdrGenericSection.tsx`, `threats/DeviceThreats.tsx`, `deviceThreats.json` | W17 | 650 | web | **high** |
| **W23** | Remove what nobody mounts | deletions, `components/security/index.ts`, guards and shared suites, `security.json` | W18 to W22 | 450 | web | normal |
| **W24** | Documentation | `apps/docs`, `docsIndex.json`, `docs/agents/ui-coherence.md` | W17 to W22 | 350 | docs | normal |

| Step | Waves | Condition |
|---|---|---|
| 1 | W01, W02, W03 | none: **these three start at once** |
| 2 | W04, W09a, W16 | W04 needs W01; W09a needs W01 and W02; W16 needs W02 |
| 3 | W05a, W07 (after W04); W09b, W10, W11, W12, W13, W14, W15a (after W09a) | nine waves side by side |
| 4 | W05b, W08 (after W05a); W15b (after W03, W09b, W15a) | |
| 5 | W06 | W05b |
| 6 | W17 alone | the switch |
| 7 | W18, W19, W20, W21, W22 | W17 |
| 8 | W23, W24 | step 7 |

**Release:** W17 to W22 go into one release, with W04 to W08 in it or in an earlier one.

## Decided without asking

- **Stage 1 is all of spec §6.** The spec has no numbered stages, so all its parts are planned in full. What spec §8 leaves for later (Defender, "select all matching", the same file as one line, an AI tool) has one short paragraph each.
- **The wave table replaces the part table of the spec.** Same work, cut finer: 27 waves in place of 16 parts. The page is built unmounted and switched on by one small wave (W17). The spec would have put it at the old address first.
- **A small wave for the locale files (W02).** One test lists every locale file by name, so without it all web waves would edit that test. It allows six words per file and language that are the same as in English; W23 lowers this to the real count.
- **Deletions come last, in one wave (W23).** So the waves before it do not meet in shared tests and guards.
- A system caller names an organization or a partner with a parameter; without one the list answers 400, and the dashboard number is empty.
- A source type without a reference answers 400 when an incident is created. A finding the caller cannot see answers "not found", for all sources.
- Sync time and state of a connection are shown only to those who may manage it; others see connected or not.
- No index is planned. W05a measures; if one is needed, it is a pull request of its own.
- The skill `superpowers:writing-plans` is not installed here. The plan follows the form of the recent plans in the repository.

Observation: one rule for all sources.

one private note for the orchestrator: `apps/api/src/routes/incidents.ts`

## Changes to the spec

Status, §10 as decisions, and three places that spoke of open questions. No file the spec names had moved.

## Review

"Review run: in-session reviewer subagent", 20 findings, all worked in: tests and guards without an owner, gaps in the contract, an old bookmark that lost its filter after the redirect, three waves that were too big. The corrected text was not reviewed again.

## Checks

| Check | Result |
|---|---|
| `pnpm pre-pr` on the final commit | 58 passed, 0 failed, 0 skipped (no package changed, so no typecheck or lint was selected) |
| Files named in the plan | every existing one found on `main`; the others are new files of a wave |
| Files of waves that can run at the same time | compared by script, no file in two of them |
| `origin/main` | merged (`76a09809d9`), not moved since |

Seen red: nothing. Refused calls: none.

## Not verified

- The code of the contract was not compiled, and no test of the plan was tried.
- Nothing was checked in a browser or against a vendor's API. No query was run or timed.
- Sizes of the waves are estimates.
- API, web, agent and integration suites are left to CI; its result was not checked.

## Decisions for the owner

None open.

## Release note

None for this pull request. Each wave of the plan holds its own draft.
