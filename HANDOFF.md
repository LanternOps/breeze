# Handoff: rows and questions name the customer, and numbers fit together

Branch `fix/rows-name-the-customer`, from `origin/fix/shared-parts-joined-66`. No pull request is open. `W/` = `apps/web/src/components/`, `A/` = `apps/api/src/`.

| Point | State |
|---|---|
| 1a Delete questions of a DNS integration and a DNS domain, switch question of a peripheral policy | **fixed now** |
| 1b Scan policy: row and delete question | **fixed now** |
| 1c New sensitive data scan: policies | **fixed now** |
| 1c New sensitive data scan: devices | **fixed in part**: the site is named, the customer is not, because `GET /devices/options` does not send it. Lines below |
| 1d Violations of software policies | **fixed now** for a policy of one customer; for a policy of all customers the route has to send one more field. Line below |
| 1e Choice of the integration for DNS events | **fixed now** |
| 1e Choice of the agent for AI runs | the choice is **fixed now**, but shows nothing new until `RunsListPage.tsx` passes the field on. Line below |
| 1f Scan jobs: the site | **fixed now** |
| 1f Scan profiles: the site | the list is **fixed now**, but shows nothing new until `DiscoveryPage.tsx` passes the field on. Line below |
| 2 New scan: at most 200 devices | **fixed now** |
| 3 Search and "Only with a failed sync" in DNS policies and integrations; "Last sync" cut at 1280 px | **fixed now** |
| 4a AI usage with exactly 200 customers | **fixed now** |
| 4b CIS: number of devices of a failed check | **fixed now** |
| 4c AI sessions: whole model name | **fixed now** |
| 4d Removing imported contacts: the question | **fixed now** |

No point was already fixed, and none was left out whole. **Four lines in files of others are needed before 1c (devices), 1d, 1e (agents) and 1f (profiles) show their whole effect.**

## Before and after, measured in the browser

Made-up data of the large company, real builds of both states, Chromium, 1280 × 800 and 360 × 740, English and German. No page was wider than its window in either state. Where one value stands, it is the same at both widths and in both languages.

| Point | Before | After |
|---|---|---|
| 1a DNS integration, delete question | no customer | "Organization: …" / "Organisation: …" as last line |
| 1a DNS domain, delete question | no customer | the same line |
| 1a Peripheral policy, switch question | no customer | the same line |
| 1b Scan policies, columns | no Organization column | Organization column (360 px: line on the card) |
| 1b Scan policy, delete question | no customer | the same line |
| 1c New scan, 79 policies | 12 different texts | 79 different texts |
| 1c New scan, 50 devices named `FRONTDESK-01` | 6 different texts | 25 different texts (site only) |
| 1d Violations, 25 rows, answer as today | no customer | no customer: in this data all are of policies for all customers |
| 1d The same with the line for the route | no customer (read from the code: `showOrg={false}`) | customer in the row |
| 1e DNS events, 150 integrations | 3 different texts | 150 different texts |
| 1e AI runs, 30 agents (*) | 6 different texts | 30 different texts |
| 1f Scan profiles (*) | no site | site under the name |
| 1f Scan jobs | no site | site under the name |
| 2 New scan, 201 devices chosen | nothing said, button free | "Devices chosen: 201. One scan takes at most 200. Remove 1; another scan can take the rest."; button held |
| 3 Integrations, 1280 px: rows with "Last sync" under the actions | 149 of 150 (table 1097 px wide in 974; German 1123) | 0 of 150 (974 in 974, both languages) |
| 3 Integrations, 360 px | table 1097 px (German 1123) scrolls sideways in its frame | 868 px (German 894), still scrolls |
| 3 Integrations, narrowing | none | search; "Only with a failed sync" leaves 18 of 150 |
| 3 Policies, narrowing | none; 240 cards, page 26,144 px at 1280; 28,184 px at 360 (German 33,208) | search; "Only with a failed sync" leaves 26 of 240 |
| 4a AI usage by organization, 200 customers | "Only the 200 most expensive rows are listed", no search | no such sentence, search there (1) |
| 4b CIS, first failed check | "50 devices" / "50 Geräte" | "50 devices among the 100 lowest results" / "50 Geräte unter den 100 niedrigsten Ergebnissen" |
| 4c AI sessions, model | "example large" | "example-large-5" |
| 4d Contacts, 100 of 640 listed | "Remove the 100 contacts …" | "Remove up to 500 contacts …, also ones not listed here yet? … Any beyond 500 stay for the next click." |
| 4d Contacts, all 640 listed | "Remove the 640 contacts …" | "Remove 500 of the 640 contacts …? … Left for the next click: 140." |

(*) Measured with the line for the file of others put in for the build and taken out again. Without it the pushed branch shows the former text here.
(1) The made-up route sends all 200 rows; that the real query reads 201 is seen by the unit test.
After these measurements the review brought small changes (below). They are covered by tests and were not measured again.

## Lines for files of others

1. `W/aiAgents/RunsListPage.tsx`, where the answer of `/ai/agents` is mapped (~565); the route already sends the field:
   `(body.data as Array<{ id: string; name: string; orgId: string | null }>).map((a) => ({ id: a.id, name: a.name, orgId: a.orgId })),`
   and in `interface AgentOption` (~114): `orgId: string | null;`
2. `W/discovery/DiscoveryPage.tsx`, `mapProfileToDisplay` (~155), after `name: profile.name,`: `siteId: profile.siteId,`
3. `A/routes/softwarePolicies.ts`, `GET /violations`, in the `device` part of the select: `orgId: devices.orgId,`. The page reads it already.
4. `GET /devices/options` has to send `orgId`, and `W/filters/DeviceOptionPicker.tsx` has to show it. The branch `origin/fix/a-chosen-device-says-whose` already does both. Joined with it, the window of a new scan names the customer without another change; `showSite` there may stay.
5. `W/settings/aiModels/AiQualityTable.tsx` and `A/services/aiModels/qualityQueries.ts` have the same mistake as 4a: exactly 200 rows are called a part. The same repair: `LIMIT 201`, show 200, "cut" only above 200.
6. `apps/web/src/locales/tr-TR/common.json`, `labels.site`: "Sitesi" ("its site") should be "Site". The question before a scan is cancelled now shows this word.
7. Documentation: nothing in `apps/docs` was changed. If the page on DNS security describes the two lists, one sentence can be added: "Search by name or organization, or show only those with a failed sync."

## Deviations

- The customer stands in the question as a line of its own ("Organization: …"), made by one small new shared part, `W/shared/QuestionOrganization.tsx`. For choices, which hold text only, `hooks/useNameWithOrganization.ts` puts the customer behind the name. I found no shared part that did either.
- A peripheral policy for all customers keeps its own sentence ("every organization") and gets no second one.
- 1d: the customer comes from the device, else from a policy of one customer. For a policy of all customers nothing is guessed.
- 1f: the site is shown with one customer, which these pages need; that is what the point asks.
- 3: search and check box are in the address (`&search=`, `&failed=1`) and are dropped when the tab changes, as the filters of the events are. They are not built on the filter catalog of the devices; two controls did not need it. An integration that is being deleted does not count as failed.
- 4d has two sentences instead of one: the server removes contacts that are not listed on the page too, so until all are listed the page cannot say how many there are.
- 4a: the query of the grouping by model had the same limit written a second time; it now uses the same line.
- There is one more commit than there are points: two with corrections after the look in the browser and after the review.

## Checks

Run on the last commit of the branch unless it says otherwise. The web has 3880 test files, the API 6463 unit test files and 2562 integration files.

| Check | Result |
|---|---|
| Web tests of every changed folder (`dnsSecurity`, `peripherals`, `sensitiveData`, `software`, `aiAgents`, `discovery`, `cisHardening`, `ticketImport`, `settings`, `shared`, `hooks`, `lib/i18n`, `locales`) | 820 of 820 files, 14,351 tests passed |
| Web tests that read the source from disk | 252 of 252 files, 5,963 tests passed, 1 todo |
| `npx astro check` | 7,455 files, 0 errors, 0 warnings. It needs more than 6 GB of memory; the first run with 6 GB was aborted for that |
| API, `services/aiModels` and `routes/aiModels` with everything below | 109 of 109 files, 3,557 tests passed |
| API integration, `aiModelsRoutes.integration.test.ts` (local PostgreSQL 16 and Redis, all migrations) | 1 of 1 file, 47 tests passed |
| `pnpm pre-pr` | 80 of 81 checks passed. `golangci-lint` failed because the C header `pcap.h` was missing on this machine. With `libpcap-dev` installed I ran that check alone again: 0 issues. This branch changes nothing in `agent/` |

Not run: the other integration files and the RLS and cascade suites, because no table, policy or migration was changed; the browser test suite of the repository; CI.

## Seen red

- 1a: 4 of 6 new DNS tests, 1 peripheral test ("Organization: Contoso" was missing in the description of the question).
- 1b, 1c: 3 tests of the policies, 1 of the window. 1d: 2. 1e: 1 DNS, 1 agents. 1f: 1 profiles, 1 jobs.
- 2: 2 tests. 3: 9 tests. 4a: 2 of the API, 4 of the page. 4b: 1. 4c: 1. 4d: 2.
- Corrections after the review: 5 tests.
- "Last sync" has no test that sees it, since jsdom has no layout: measured before and after instead.

## Review

One reviewer read the finished difference and found nothing serious. Repaired: a policy vanished from "Only with a failed sync" while it was being repaired; the focus was lost after "Clear filters"; the search box vanished while it was cleared on a list of one; an integration from the address was not scrolled to once the search no longer hid it; three wordings (Portuguese, Italian, German). Handed on: line 4 and line 6 above.

## To look at in a browser

1. DNS security, tab Integrations, "All organizations", at least two customers with an integration of the same name, one with a failed sync: press Delete in one row and read the customer; cancel. Search by a customer; tick "Only with a failed sync"; clear.
2. Tab Policies, one policy whose sync failed: tick "Only with a failed sync", open the policy, add a domain. The policy stays until it is closed.
3. Sensitive data, New Scan, more than 200 devices: choose 201. The line under the devices turns red, the button is held and a screen reader reads the reason with it. Remove one: the scan can start.
4. Peripherals, a policy of one customer and one of all: switch each off and read the question; cancel.
5. Ticket import, a source that created more than 500 contacts: open the question with the first 100 listed, and again with all listed.
6. AI usage, grouped by organization, with exactly 200 customers and with 201: no sentence and a search with 200; the sentence and 200 rows with 201.
7. CIS, a baseline with more than 100 results: the number beside a failed check, at 360 px too.
8. After lines 1 to 4 are in: the choice of the agent in the AI runs, the scan profiles, the software violations, the devices of a new scan.

## Decisions for the owner

1. The devices of a new scan name only the site until line 4 is in. Two customers with the same site name still look the same there. **Recommendation:** join `fix/a-chosen-device-says-whose` before or together with this branch.
2. "Only with a failed sync" leaves out integrations whose sync was incomplete ("catching up", "some events not fetched"). **Recommendation:** keep it, because these repair themselves or cannot be repaired.

## Release note

With all organizations in view, questions before a delete, lists and choices in DNS security, peripherals, sensitive data and AI runs now say which organization a record belongs to. DNS policies and integrations can be searched and narrowed to those with a failed sync. A new sensitive data scan says that it takes at most 200 devices. AI usage, CIS results, AI sessions and the removal of imported contacts show numbers and names that fit together.

## Pull request text

**Title:** fix(web): rows and questions name the customer, and numbers fit together

**Body:**

With "All organizations" in view, records of several customers often have the same name. Questions before a delete or a switch, rows and choices did not say whose they are. Some numbers also did not fit what they stood beside.

- The questions for a DNS integration, a DNS domain, a peripheral policy and a scan policy name the organization. So do the rows of scan policies and software violations, and the choices of a DNS integration, an AI agent and a scan policy. Scan profiles and scan jobs name their site. With one organization in view the names of organizations are not added.
- The window of a new sensitive data scan says how many devices are chosen and that one scan takes 200. With more, the button is held and the line says why.
- DNS policies and integrations have a search and "Only with a failed sync", both kept in the address. "Last sync" is no longer covered by the actions at 1280 px.
- `GET /ai/models/usage` reads 201 rows and the page shows 200, so exactly 200 rows are not called a part of the list.
- The number of devices of a failed CIS check says that it counts the lowest results only. AI sessions show the whole model name. The question before imported contacts are removed says what one press removes and what stays.

Tests are added for each part; new words are in all 8 languages. No migration, no change of who may do what.

Refs #14905
