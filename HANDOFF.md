# A guard for pages whose read was refused

The guard opens a page once with every answer, notes its reads, and opens it again for each read with that one refused. It is red when the page then loads for ever, is blank, shows technical text, or shows no sign that anything failed. Branch: `fix/guard-for-refused-reads`, from `origin/fix/shared-parts-joined-67`. No page, component or API file was changed.

| Point | State | Where |
|---|---|---|
| 1 The guard, its pages, the reads it finds itself | fixed now | `e2e-tests/narrow-windows/refused-reads.spec.ts`, `refusingServer.ts` |
| 2 What is red, and the exact list with reasons | fixed now | `judge.ts`, `look.ts`, `knownRefusedReads.ts` |
| 3 Pull request: 14 pages, 500 and a 200 that is HTML | fixed now | `ci.yml`, job `build-web`; five runs of 2 min 6 s to 2 min 20 s, no retries |
| 4 Night: every page, also 403 and no answer, also German | fixed now | `e2e-nightly.yml`, job `refused-reads` |
| 5 `route` or a server of its own | fixed now: own server | 72.7 s against 120.3 s, see below |
| 6 Pages that are red today | fixed now: in the list as "to do: …" | next section; nothing was repaired, as asked |
| 7 Documentation | fixed now | `docs/agents/testing.md`, one line in `docs/agents/ui-coherence.md` |

## Pages that are red today, worst first

Paths are under `apps/web/src/components/`. After a repair the guard says which line of `knownRefusedReads.ts` to take out.

1. **The device list never appears.** `/devices` keeps its grey skeleton when `/orgs`, `/orgs/sites`, `/device-groups` or `/agent-versions/effective` never answers.
   - `devices/DevicesPage.tsx:585-632`: the reads have a signal of their own, and with it no time limit.
   - Repair: send each through `withRequestLimit` (`apps/web/src/hooks/requestLimit.ts`), and end `loading` before the version read.
   - The same lines leave `/organizations/:id#devices` silent when `/orgs/sites` or `/device-groups` never answers.
2. **One card loads for ever** when its read never answers. Same cause, same repair (`withRequestLimit`):
   - `devices/DeviceActivityFeed.tsx:201`
   - `devices/hardware/StorageHealthSection.tsx:23`
   - `devices/DeviceGroupsCard.tsx:78`
   - `devices/time/DeviceTimeSection.tsx:39`
   - `security/RecoveryKeysPanel.tsx:112`
3. **Technical text on the page**: `Unexpected token '<' …` when the answer is an HTML page, `Request timed out after 30s` when none comes. The page prints `err.message`. Repair: the page's own sentence. Most of these files already have one as the fallback in the same line.
   - Both texts: `devices/DeviceGroupsPage.tsx:375`, `devices/DeviceHardwareInventory.tsx:216`, `devices/DevicePatchStatusTab.tsx:1046`, `devices/DeviceSoftwareInventory.tsx:214`, `devices/UnassignedDevicesPage.tsx:196`, `devices/DeviceReliabilityPanel.tsx:422`, `monitoring/MonitorsListPage.tsx:140`, `remediation/RemediationSuggestionsPanel.tsx:101`, `organizations/board/OrganizationsBoardPage.tsx:163`, `settings/RolesPage.tsx:93`, `settings/UsersPage.tsx:141`, `settings/ProfilePage.tsx:435`, `webhooks/WebhooksPage.tsx:138`
   - `timed out after` only: `settings/partnerSettings/usePartnersMeUnit.ts:530`
   - `Unexpected token` only: `shared/list/useListData.ts:67`. One repair corrects patch history, contracts, invoices, quotes and enrollment keys.
4. **`Request failed (500)` on the page**: `organizations/record/OrgServiceTab.tsx:94` and `organizations/record/OrgKeyDatesCard.tsx:130`. The text comes from `apps/web/src/lib/api/serviceDeliverables.ts:155`. Repair: `ReadFailed` with its own sentence.
5. **Nobody is told**: `settings/contactPortalAccess.ts:104-117`. When the read fails, a contact who asked for portal access looks like one who did not. Repair: say above the list that the requests could not be read, with Retry.

One private note for the orchestrator: `AdminSessionManager.tsx`.

## Deviations

- **The Playwright config is in `e2e-tests/narrow-windows/` and is called with `-c`.** `.github/scripts/ci-policy.test.mjs` pins the set of names after `--config=`, and that file is not mine.
- **The made-up 500 has the body `{}`.** So the page shows its own words. The real API sends a message of its own with a 500.
- **What the frame reads is refused on `/`, with two exceptions.** `GET /orgs/partners/me` is also refused on `/settings/partner`, because that page lives on it. And where a page asks such an address with another query, that is a read of the page.
- **One address asked in several ways is several reads**, for example `GET /devices/:id/commands?status=sent` and `?status=pending`.
- **Not judged: whether a sentence is true.** "None yet" after a failed read passes, because something on the page changed. The documentation says so.
- **Errors that a page throws are not collected.** See the decisions.
- `apps/web/DESIGN.md` was searched for errors and loading, not read from start to end. Nothing visible was changed.

## Checks

| Check | Result |
|---|---|
| Pull request run, five times in a row | 32 of 32 passed each time: 2:08, 2:08, 2:06, 2:15, 2:20 (min:s, with the start of the application). Reds that were not a fault of a page: none |
| Night run, English | 280 of 280 passed, 13 min 51 s |
| Night run, German | 280 of 280 passed, 15 min 20 s |
| Existing narrow-window guard (`stage.ts` changed) | English 146 passed; German 279 passed, 5 skipped |
| `pnpm pre-pr` | 72 passed, 0 failed, 0 skipped |
| `node --test .github/scripts/*.test.mjs` | 1,716 passed, 0 failed |
| Web tests that read files from disk | 253 of 253 files, 5,997 tests passed, 1 todo |
| `npx astro check` in `apps/web` | 0 errors, 0 warnings |
| Unit tests in `e2e-tests` | 8 of 8 files, 75 tests. Two files first failed to start a browser, and passed once they were pointed at the installed one |
| `tsc` for `narrow-windows`, pinned installs of `e2e-tests` | clean |

- Own server or `route`, 14 pages with a 500 only: 72.7 s and 120.3 s, with the same findings. `route` switches the browser's cache off. This was measured once each, before the review changes.
- **Not run:** the two workflows on GitHub. All times are from four workers outside CI, so look at the first real run.
- API, contract and integration tests of routes were not run on their own: no route or service was changed.
- One reviewer read the difference and found 10 points. Nine are corrected, the tenth is decision 1.

## Seen red

- Pull request run with an empty list: 26 of 28 page tests red.
- Night run with an empty list: every line of the list comes from there or from the run after the review.
- After the review changes, 17 tests of the 500, HTML and 403 part and 8 of the "no answer" part were red. Each was a real finding or an old line, and the message named lines that were no longer true.
- The self tests feed the guard made-up pages with each fault, and expect the verdict.

## To look at in a browser

Nothing visible changed. To see the worst faults:

1. `/devices` with at least one device: let `GET /orgs/sites` hang (block it with a breakpoint or a proxy), wait 40 seconds. The grey rows stay.
2. `/devices/<id>#hardware` with any device: let `GET /devices/<id>/hardware-health` hang, wait 40 seconds. The storage card still loads.
3. `/settings/roles`: answer `GET /roles` with a 200 and an HTML page. `Unexpected token` can be read.
4. `/organizations/<id>#service` with any organization: answer `GET /orgs/<id>/deliverables` with a 500 and the body `{}`. `Request failed (500)` can be read.

## Decisions for the owner

1. **Should a page error (an exception in the browser) also be red?** Recommendation: yes, in a package of its own. With every read answered only `/timesheet` throws one today (React #418), so the list would start short. How many come after a refused read was not measured.
2. **Which repair first?** Recommendation: `DevicesPage.tsx`, then `shared/list/useListData.ts`, because one change there corrects five lists.

## Lines for files of others

- `.github/scripts/ci-policy.test.mjs`, optional: the policy finds configs by `--config=` only, so it does not check this one. To include it, line 21 becomes:
  ```js
  const playwrightConfigs = () => [...new Set([...workflow.matchAll(/(?:--config=|playwright test -c )([\w./-]+\.config\.ts)/g)].map(m => `e2e-tests/${m[1]}`))];
  ```
  Then `'e2e-tests/narrow-windows/refused-reads.config.ts'` goes into `POLICY_FILES` in `.github/scripts/ci-policy.mjs`, and first into the list that the test expects. This was not tried.
- Documentation: none.

## Release note

None. Nothing changes for the people who use Breeze.

## Pull request text

**test(web): a guard for pages whose read was refused**

Refs #14905

When one read of a page fails, the page has to say so. Until now nothing checked that in a real browser, and some pages load for ever, show `Unexpected token`, or say nothing.

- `build-web` opens 14 pages once for each of their reads, with that read refused: a 500, and a 200 that is an HTML page. It is red when the page loads for ever, is blank, shows technical text, or shows no sign of the failure. It took 2 min 6 s to 2 min 20 s in five local runs in a row, all green, with no retries.
- At night every page of `pages.ts` is opened, also with a 403 and with a read that never answers, in English and German. Locally that took 14 and 15 minutes.
- The guard finds the reads of a page itself. What it finds today is in `knownRefusedReads.ts`, each line with its reason or with "to do". A line that is no longer true makes the guard red, so the list can only get shorter as pages are repaired.
- A small server in each worker gives the answers. Playwright's `route` switches the browser's cache off and took 120 s instead of 73 s.

No page, component or API file changes. How to run it and what to do when it is red is in `docs/agents/testing.md`.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtbuuA9hmnwt43uj4Vk4s
