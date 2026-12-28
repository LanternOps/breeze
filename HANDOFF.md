# Handoff: SentinelOne threats (`fix/sentinelone-threat-fields`)

PR: #15662, https://github.com/LanternOps/breeze/pull/15662 (`Refs #14971`, to `main`, not merged)

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | API: `services/sentinelOne/client.ts` | `normalizeThreat`: v2.1 fields are nested | fixed | Nested first, flat form as fallback; an array or object is never taken as text |
| 2 | API: `jobs/s1Sync.ts` | `normalizeThreatStatus`: `not_mitigated` became resolved, pending or failed quarantine became quarantined | fixed | One table, one test per word, unknown word = active |
| + | API: `jobs/s1Sync.ts` | Addition received during the work: agent-only runs move the start of the next threat read | fixed | New column `s1_integrations.last_threat_sync_started_at` |

## The premise, on the code before this change

A v2.1 record (invented values) through the real client and the sync stored **nothing**: the rows given to the insert were `[]`, because the threat had no agent id. `not_mitigated` was read as `resolved`. Both findings stood on `main`.

## What changed

- **Fields.** `agentRealtimeInfo.agentId`; from `threatInfo`: name, classification, confidence, file path, originator process, both statuses, dates.
- **State.** An incident that is resolved or in progress decides; otherwise the mitigation status does.
- **Start time.** The column holds the moment the request began. It is written in the transaction that stores the threats, only when the run was not cut off by the page limit. Empty = read all, once per integration after the upgrade. This replaces the marker of the first brief, which existed only in the first commit of the branch. `last_sync_at` stays as it is.
- **A cut-off run** moved the time on before. Now it does not.
- **Events.** Active, reported since the start time (24 hours when there is none), and not already stored as active. The threat run locks the integration row before it reads, so two runs at once cannot both announce a threat.
- **Other files changed because of the addition:** the migration, `db/schema/sentinelOne.ts`, `services/tenantExportPolicyRegistry.ts` (column classified as `included`). Docs: `features/edr-integrations.mdx` (severity, status, resolution date).
- **Readers of `details`:** `GET /sentinelone/threats` and the incident feed return it as it is. Neither they nor the web read a field inside it. It keeps its flat keys and gains `confidenceLevel`, `incidentStatus`, `reportedAt`, `updatedAt`.

## Decisions for the owner

1. **Severity:** `malicious` = `high`, `suspicious` = `medium`, anything else = `unknown`; never `critical`. A severity in the record wins. `high` counts in "high or critical" and gives p2 in the incident feed.
2. **`mitigated` with an incident in progress** is shown as in progress, because someone is still working on it. The brief allowed both readings.
3. **Resolution date:** v2.1 has none. The vendor's last change is used when Breeze first sees the threat resolved, and it then stays. Without it the portal chart would never count a SentinelOne threat as resolved.
4. **`quarantined`** no longer comes from v2.1 records: the vendor says `mitigated`, which is resolved. The action reports in the array are not used.
5. **An event uses the time the console got the threat** (`createdAt`), so a threat found while the agent was offline is still announced. The detection date shown is `identifiedAt`.
6. **After the upgrade** active threats of the last 24 hours that were never stored are announced once and can start flows.
7. **More threats than the page limit** (25 pages of 200): such an integration never gets a start time, stays "partial" and reads the newest pages on each run. `S1_SYNC_MAX_PAGES` raises the limit. Nothing is announced twice.
8. **No agents stored yet** (no site mapped): the start time also stays empty, so all threats are read on each run until a site is mapped.
9. **A stop between storing and publishing** loses that event, because the threat is then already stored as active.

## Left

- **Reconnect or another console address** keeps the old start time. Threats already in the new console are then not read, and after a long disconnect all active threats of that period are announced at once. `last_sync_at` behaved the same way. The fix is to empty the column in `routes/sentinelOne.ts`, which this brief excludes.
- **A threat whose agent is not stored yet** is skipped as before, and read again only when it changes at the vendor. This includes a site mapped after the first full read.

## Review

Review run: in-session reviewer subagent, on the first version and again on the commit with the start time. No blocking defect. Fixed from it: tests for a run that fails while storing, for the event per integration, and for a stored threat that becomes active. Its finding on the shared time is the addition above. Its findings on reconnect and on integrations without a mapped site are listed above, not fixed.

## Checks

| Check | Result |
|---|---|
| Unit: `s1Sync*`, `services/sentinelOne`, on the last commit | 140 passed (12 files) |
| Unit: those plus the SentinelOne route and AI tools, migrations, export policy | 3953 passed (74 files), before the last one-line type fix |
| Contract tests (`npx vitest run contract`) | 9684 passed, 3 skipped (291 files), before that fix |
| Integration, new `s1ThreatSync` | 10 passed, before that fix |
| Integration: disconnect, partner RLS, export policy, export and erasure round trip, with the threat suite of that moment | 49 passed (5 files), before that fix |
| `pnpm db:check-drift` | passed |
| `pnpm pre-pr`, on the last commit | 60 passed, 1 failed: the API typecheck was killed for lack of memory |
| API typecheck | source project: no errors. The changed source and test files: no errors. The whole test project did not finish here and is **left to CI** |

### Seen red first

- On the old code: 34 of the new unit cases, among them the v2.1 record (stored nothing), `not_mitigated`, `quarantine_pending`, `quarantine_failed`, both event tests and "asks for all threats".
- The integration tests were written after the code and proven by breaking it, one change at a time: shared `last_sync_at` (3 red), always moving the start (2), no "already stored" check (1), end instead of start of the request (1), no lock (1, a deadlock), no integration filter (1), no status filter (1).

## Not verified

- A live SentinelOne console; the records are invented in the documented form.
- The full API unit suite, the integration shards and the typecheck of the API test project: left to CI.
- Not applicable, because no route, list or page changed: query plan for a new list query, route tests for sort, search and paging, web suites, Playwright, layout.

## For a browser

No page code changed. With a synced SentinelOne integration, look at the EDR page (SentinelOne threats: severity and status filters) and the incident feed.

## Refused calls

None.

## Release note

SentinelOne threats now appear in Breeze with their name, severity, file and state. After the update each SentinelOne connection reads all its threats once; active threats of the last 24 hours can start flows. Threats that were not mitigated are no longer shown as resolved.
