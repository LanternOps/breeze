# Handoff: the switch to the combined threat list (waves W17, W18, W19)

| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | `/security/threats` | W17, the combined list has an address | fixed | `pages/security/threats.astro` mounts `ThreatsPage`; the rows need `GET /security/findings` on `main` |
| 2 | `/security/vulnerabilities` | W17, the old address leads to the new one | fixed | 301; the browser keeps the hash and the list reads the old one |
| 3 | navigation | W17, first entry under Respond, `devices:read` | fixed | `nav.threats` in 8 locales |
| 4 | search palette | W17, found with "threats", "virus", "malware" | fixed | the separate palette entry of the old page is gone |
| 5 | pages without an entry | W17, baseline one line shorter | fixed | |
| 6 | dashboard | W18, the number counts all sources and opens the same rows | needs the API | built; until the server sends `openFindings` the card shows `activeThreats` and links to source Breeze |
| 7 | dashboard | W18, 0 is a number; `null` and a missing value fall back together | fixed | |
| 8 | dashboard | W18, parity test mounts `ThreatsPage` | fixed | three scopes, three server answers |
| 9 | `/security/edr` | W19, redirect, each old tab to its rows | fixed | no tab, `#sentinelone`, `#huntress`, `#other-edr` |
| 10 | `/security/edr` | W19, newer addresses with a filter, a search or an open finding after the tab | left | mistake in `threats/oldThreatLinks.ts`, see "A mistake in `threats/**`" |
| 11 | `/security/edr` | W19, no sign-in store, one navigation | fixed | import test and a mock that throws |
| 12 | `/security` | W19, overview links open the list with the source as filter | fixed | |
| 13 | navigation, palette | W19, the EDR entry goes, its words find Threats | fixed | |
| 14 | pages without an entry | W19, the guard knows `RedirectLayout.astro` | fixed | the line of `pages/automations/index.astro` is out |
| 15 | documentation links | W19, `/security/threats` opens the security page | fixed | `docsMapping.ts` |
| 16 | `ThreatsPage`, `oldThreatLinks.ts`, `findingLinks.ts`, `EdrSummaryPanel.tsx` | the parts these waves mount | was fixed already | seen on `main` under `apps/web/src/components/security/` |

## Where it stands

- **Pull request:** none, by instruction. Branch: `feature/15677-open-threats/wave-15686`. Title and text are below.
- **W17:** done, commit `460fb5f5ae`.
- **W18:** done, commit `d5d4b42157`.
- **W19:** done except row 10, commit `2965a63688`.
- **`origin/main`:** merged once more before the last push, commit `7848ebf7d4`, no conflict.
- **Order:** this branch may reach `main` only after the server part.

## A mistake in `threats/**` (not worked around)

`apps/web/src/components/security/threats/oldThreatLinks.ts`

- **Line 111, `fromEdr`:** it compares the whole hash with the name of a tab. The EDR page also wrote longer addresses, `#<tab>&filters=…&q=…&page=…&size=…&open=<id>` (`edrHash` in `security/edr/edrFilter.ts`). Such an address is read as one without a tab.
- **Line 134, `threatsHrefFromOld`:** it returns `null` for every hash with `open=`. That guard is meant for addresses of the new list, but the EDR page used the same key. The redirect then opens its view without a tab.
- **What a person sees:** a saved `/security/edr#sentinelone&filters=<status resolved>` or `#huntress&open=<id>` opens the open threats of the other products. The filter and the open finding are lost, and no message says so.
- **Who still writes such links:** `components/incidents/IncidentSourceFinding.tsx:22`, only for a server whose incident answer has no `finding`.
- **Suggested fix, in a pull request of its own:** read the tab with `parseHashGrammar`, carry over the filters, search, page and size, turn `open` into the key of its source, and exempt `/security/edr` from the guard in line 134. Then change the case `#open=1` in `EdrRedirect.test.tsx`, which pins the present fallback. Best merged before this branch.

## Pull request text

feat(web): one threat list at /security/threats, in the navigation, on the dashboard and behind the EDR page

~~~~markdown
> **This may reach `main` only after the server part** (`GET /security/findings`, `GET /security/findings/:kind/:id`, `POST /security/findings/incident`, and `openFindings` in the dashboard's answer). Against a server without it, the list shows its "server too old" text with Retry.

## Summary

- **Threats** opens at `/security/threats` and is the first entry under Respond. `/security/vulnerabilities` leads there and keeps its filters.
- The dashboard's threat number counts the open threats of all sources and opens exactly those rows. Where the server sends no such number, the card shows the Breeze number and its link filters on Breeze.
- `/security/edr` is a redirect: each old tab opens its rows in the list. The provider figures on the Security overview link to the list with the provider as filter.

## Linked Issues

Closes #15686
Refs #15677

## Merge Danger

**Door:** two-way (revert the PR; no data, no migration, no API change)

**Blast radius:** the threat pages, one navigation area and one dashboard card

## Type of Change

- [x] New feature

## UI statement (`docs/agents/ui-coherence.md`, section 6)

- Page type: list page. It mounts the existing `ThreatsPage` and replaces two lists; nothing new is a page of its own.
- Shared parts: those of `ThreatsPage` (`ObjectList`, `FilterBar`, `DeviceCell`, `Drawer`, `Dialog`), `RedirectLayout.astro`, `claimSamePageHashClick`.
- Hand-written tables, overlays, tab strips, search boxes, local formatters added: **0**.
- New noun: none. "Threats" has its row in the glossary; its address there is changed with the documentation wave.
- No setting is added, moved or read.

## Notes for the reader

- The card says "open threats" when the number covers all sources, and "active threats" when it covers Breeze only.
- `EdrProviderStrip.tsx` and two strings changed with the overview links, because their text named the EDR page.
- The `no-orphan-pages` guard now accepts a page on `RedirectLayout.astro` as a redirect, with a case of its own.
- One row of `edr-provider-framework.mdx` named the old tab and is corrected. The rest of the documentation follows in its own wave.
- The old pages stay in the code, unmounted, until the wave that deletes them.
- Known: an address of the EDR page with a filter or an open finding after the tab opens the list without them. The translation lives in `threats/oldThreatLinks.ts` and gets a pull request of its own.

## Testing

- [x] Added new tests, each seen failing first
- [ ] Manual testing (see "Not verified")

| Check | Result |
|---|---|
| `npx vitest run` in `apps/web`: `src/components/{security,layout,dashboard,shared}`, `src/lib`, `src/locales`, `src/pages`, and every web test that reads the source from disk | 731 files, 12501 tests passed, 1 todo |
| `npx vitest run src/utils/docsMapping` in `packages/shared` | 104 tests passed |
| `npx eslint src` in `apps/web` | no errors (exit 0) |
| `npx astro check` in `apps/web` | 0 errors, 0 warnings |
| `pnpm pre-pr` | 64 passed, 0 failed, 0 skipped |

Left to CI: the rest of the web suite, the API, agent and integration suites. Nothing in `apps/api` or `agent` changed.

Review run: in-session reviewer subagent

## Not verified

- No browser was used. The walk through the list ran as component tests against a stand-in for the server.
- The real answers of the server part: the tests use the shared types and the threats test kit.
- `e2e-tests/tests/dashboard-clickthrough.spec.ts` is adapted and was not run. It expects the link of a server that sends `openFindings`.

## Release note

**Threats** is a new entry under Security. It lists the open threats of Breeze scans, SentinelOne, Huntress, Bitdefender GravityZone and Emsisoft in one place, and the dashboard's threat number now counts all of them, so it can be higher after the update; the security score is calculated as before. The EDR page is now part of **Threats**, provider status is on the Security overview, and old links keep working.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXCMBpDDkEkfMhfffWK
~~~~

## Release note

**Threats** is a new entry under Security: it lists the open threats of Breeze scans, SentinelOne, Huntress, Bitdefender GravityZone and Emsisoft in one place, and the dashboard's threat number now counts all of them, so it can be higher after the update (the security score is calculated as before). The EDR page is now part of **Threats**, provider status is on the Security overview, and old links keep working; whoever had pinned EDR in the menu pins Threats once.

## Decisions for the owner

1. **Old EDR addresses with a filter or an open finding (row 10).** Recommended: fix `oldThreatLinks.ts` before this branch is merged, because the release note says that old links keep working.
2. **A pinned EDR entry.** Pins are saved by address, so a pinned EDR entry is no longer drawn; the saved pin stays and does no harm. Left as it is and named in the release note. The other choice is to show Threats in its place.
3. **The words on the dashboard card.** "N open threats" for all sources, "N active threats" for Breeze only. This is a new text that the plan does not name.
4. **A tenant with no devices.** The card shows its "no devices" text when it counts no device, also if a provider has findings. Unchanged.
5. **"huntress" in the palette** still shows Integrations first, which an existing test pins. Threats is among the results.

## Review

Review run: in-session reviewer subagent

| Finding | Result |
|---|---|
| Medium-high: old EDR addresses lose what stands after the tab | confirmed in the code; not ours to change, described above |
| Low: the e2e spec accepts only the link of a server with `openFindings` | left: this branch is merged after that server part |
| Low: a pinned EDR entry disappears | left, decision 2 |
| Low: the on/off cases of "no EDR entry" run the same code now | left: the plan asks for both, and the test fails if the entry returns |
| Low: `docs/agents/ui-coherence.md:261` names the old address | left to W24 |

The reviewer found nothing wrong in the card, the overview links, both redirects, server rendering, permissions of the entry, removed keys, translations and the parity test. No code changed after the review except the merge of `origin/main`.

## Checks

| Check | Result |
|---|---|
| Web tests: changed folders, `shared`, `src/lib` (with `__tests__` and `i18n`), `src/locales`, `src/pages`, tests that read the source from disk | 731 files, 12501 tests passed, 1 todo |
| Of these, tests that read the source from disk | 201 of 201 files ran |
| `packages/shared`, `docsMapping` | 1 file, 104 tests passed |
| `eslint src` in `apps/web` | no errors (exit 0) |
| `astro check` | 0 errors, 0 warnings |
| `pnpm pre-pr`, complete, after the last code change | 64 passed, 0 failed, 0 skipped |
| API checks, contract suites | not run: nothing in `apps/api` changed |

**Seen red first**

- W17: 8 tests (navigation entry, palette, baseline).
- W18: 18 tests (number, link, parity).
- W19: 12 tests, two test files that could not load the missing component, and 1 `docsMapping` test.
- The orphan guard: 2 tests fail when its `RedirectLayout` rule is taken out.
- `no-bare-hash-anchor` failed on the new overview links; they now use `claimSamePageHashClick`.

**Refused calls:** none.

**Not verified**

- Nothing was looked at in a browser, at no width.
- Playwright specs were not run.
- The real answers of the server part.

## Deviations from the plan

- `EdrProviderStrip.tsx`, its test, `security.json` and `edrOverview.json` changed: their links and texts named the EDR page.
- New key `dashboard.security.openThreatsCount` in 8 locales.
- `apps/docs/.../edr-provider-framework.mdx`: one table row was wrong after W19. The plan gives the documentation to W24.
- The title of the redirect page uses `titles.securityThreats`; `nav.edr` and `titles.securityEdr` are removed, nothing used them.
- Three tests more than planned: `threatsWalk.test.tsx`, `threatsPage.server.test.tsx`, `EdrRedirect.server.test.tsx`.
- "malware" stays a word of IOC Scans as well.

## Look at this in a browser

Needs a server with the server part. Data: two organizations; open findings of Breeze and of two providers in both; at least 60 open findings; one Huntress finding linked to a device. Look at pages 1 to 4 at 390, 1024 and 1280 px: nothing pushes the page sideways, row actions stay visible.

1. **`/security/threats` from the navigation.** Security, Respond, first entry "Threats" is lit. Open threats of all sources, worst first. With all organizations there is an Organization column, with one there is none.
2. **The same list.** Sort by another column, go to page 2, choose 200 rows, search, filter. Reload: all stays. Back: one step at a time.
3. **Several rows.** Tick five rows of three sources over two pages, Quarantine. One question with number and names, then one message. Covered by a component test with a stand-in server. Use test devices: this sends real commands.
4. **The drawer.** Open a Breeze and a Huntress finding, reload with the drawer open, close it. Covered by a component test.
5. **An incident.** Create one from a row, follow the link to the incident and back. Data: a finding without an incident, a user who may create incidents.
6. **The old address.** `/security/vulnerabilities` with nothing, with `#status=active`, with `#filters=…` copied from an older release, by hand and from a bookmark. Each opens the same threats under the new address. Needs a real browser: only it keeps the hash over the 301.
7. **Less access.** As a user limited to one site: only that site's rows. As one without `devices:execute`: rows, no actions. As one without `devices:read`: no entry in the navigation.
8. **The dashboard.** Note the number on the security card and click it: the list has the same total. Again with one organization picked, and with an organization without threats (0).
9. **`/security/edr`** with nothing, `#sentinelone`, `#huntress`, `#other-edr`, by hand and from a bookmark. Each opens its rows; Back leaves the list without a loop. With JavaScript off there is a plain link.
10. **`/security`**, with SentinelOne, Huntress and one further provider connected. Each "Show open … threats" opens the list with that source; the number beside it agrees.
11. **The navigation with the EDR switch on and off:** no EDR entry in either case.

## For the next waves

- **W20:** `SecurityScansPage.tsx:73` still links to `/security/vulnerabilities`; it works through the redirect.
- **W21:** `IncidentsPage.tsx:291` still links to `/security/edr`. `IncidentSourceFinding.tsx:22` writes the long EDR address of row 10.
- **No wave has this one:** `security/recommendationLinks.ts:13` links to `/security/vulnerabilities#status=active`, pinned in `RecommendationsPage.test.tsx:407`. It works through the redirect.
- **W23:** `EdrPage` and `VulnerabilitiesPage` are unmounted now. Pin `common:nav.threats` and `pages:titles.securityThreats` in `navigationNames.test.ts`; `titles.securityVulnerabilities` goes then. `nav.edr` and `titles.securityEdr` are gone already.
- **W24:** old addresses in the documentation: `deploy/environment.mdx:1036`; `features/edr-integrations.mdx:10, 309, 355, 376, 378`; `features/security.mdx:114`; `features/incident-response.mdx:109, 111`; `docs/agents/ui-coherence.md:261`. Then build `docsIndex.json` again.
- **Mail and notification texts of the API** and the other e2e specs hold no link to the old addresses; in the API only `docsIndex.json` has them.
