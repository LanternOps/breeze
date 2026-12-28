# Handoff: SentinelOne threats (`fix/sentinelone-threat-fields`)

PR: #15662, https://github.com/LanternOps/breeze/pull/15662 (`Refs #14971`, to `main`, not merged)

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | API: `services/sentinelOne/client.ts` | `normalizeThreat`: v2.1 fields are nested | fixed | Nested first, flat form as fallback; an array or object is never taken as text |
| 2 | API: `jobs/s1Sync.ts` | `normalizeThreatStatus`: `not_mitigated` became resolved, pending or failed quarantine became quarantined | fixed | One table, one test per word, unknown word = active |
| + | API: `jobs/s1Sync.ts` | Addition received during the work: agent-only runs move the start of the next threat read | fixed | Own reading position; column renamed in round 2 |

## Round 2

All six points hold on the code of round 1. Code: `jobs/s1Sync.ts` unless named. Tests: `s1ThreatSync.integration.test.ts`, on a real database.

| # | Point | Result | Where | Test |
|---|---|---|---|---|
| 1 | An older answer overwrites a newer one | fixed | `syncThreatsForIntegration`: under the lock, a record with an older vendor change date than the stored one is left out; the position only moves on | "an answer that is older than what is stored" |
| 2 | Disconnect or another console during the read | fixed | `lockIntegrationAt`, before the read and before storing; `threats_read_console`; `prepareThreatRead` starts from the beginning at another address | "an integration that changes while its threats are read" (3 tests) |
| 3 | A skipped threat is never asked for again | fixed | organization from the site mapping; `prepareThreatRead` | "the organization and the device of a threat" (3 tests) |
| 4 | More than the page limit | fixed | `client.ts` asks oldest change first; a cut-off run moves the position to its last change date | "a console with more threats than one run may read" |
| 5 | News must not depend on the reading position | fixed | `newsCutoff`, `threats_news_since` | same test, and "is sent for a threat reported while the sync was down" |
| 6 | An event that could not be sent is lost | fixed | `s1_threats.detection_announced_at`, `claimWaitingThreats` | "the event of a threat", "the migration" |

**Columns** (all classified as `included` in the export policy; same migration file):

- `s1_integrations.threats_read_until`: how far the threats have been read. It replaces `last_threat_sync_started_at`, whose name no longer fitted.
- `s1_integrations.threats_read_console`: the address that position belongs to.
- `s1_integrations.threats_news_since`: start of the last complete read. Empty until the first complete read of this console; until then only the last 24 hours are news.
- `s1_threats.detection_announced_at`: when the event went out, or when it was settled that none is needed.
- `s1_threats.detection_claimed_at`: **not asked for.** Events are sent after the lock is released, so a second run could send a waiting event at the same moment. A claim is void after 10 minutes.

**Point 3, what was chosen**

- An agent that is not stored yet: the threat is **stored at once without a device**, and each later threat run fills in the device from the stored agents of the same organization. Holding the position back would have stopped the reading for all sites because of one agent.
- A site mapped later: the mapping's `updated_at` **cannot be used**, every agent sync writes it. The mapping's `metadata` now names the organization whose threats the reading covers (`threatsCoveredForOrg`). When it differs from the mapped organization, the next run reads from the beginning. This also covers a site that moves to another organization.
- The site is read from `agentRealtimeInfo.siteId`, then `agentDetectionInfo.siteId`. **The exact field could not be confirmed:** the public pages that show a full record were not reachable from here. Please compare with one real record. A record with neither falls back to the organization of its stored agent.

**Point 6, where the migration differs from the brief:** existing rows are marked by a column default that is set when the column is added and removed right after. No `UPDATE` runs, so there are no rows for row security to hide and no system scope is elected. A replay leaves waiting threats alone, which a plain `UPDATE` would not.

**A reopened old threat** becomes active again in Breeze and starts no event, because it was reported long ago. A threat that becomes active within 24 hours after it was reported, and was never announced, does start one. The test with the date in the future is replaced by these two cases.

**Seen red first.** The code was written before the tests this time, not after them as asked. The new suite was then run against the sync code of round 1 (only the column renamed): 13 of 21 red, at least one for each point. On the new code it found one more fault, fixed: a complete read right after a cut-off one was not noted as complete. Then 13 guards were taken out one at a time: 12 turned tests red; the last (settling threats that are too old) had no visible effect and now has its own assertion.

**Decisions for the owner, round 2**

1. After an outage of the sync of more than a day, threats reported since the last complete read are announced. If such an event also fails to send, it is not repeated, because waiting events end 24 hours after the report.
2. An event can go out twice when the process stops between sending and noting it (accepted in the brief).
3. If more threats than the page limit share one change date to the millisecond, the reading cannot pass them. It stays "partial" and logs a warning that names `S1_SYNC_MAX_PAGES`.

## The premise, on the code before this change

A v2.1 record (invented values) through the real client and the sync stored **nothing**: the rows given to the insert were `[]`, because the threat had no agent id. `not_mitigated` was read as `resolved`. Both findings stood on `main`.

## What changed

- **Fields.** `agentRealtimeInfo.agentId`; from `threatInfo`: name, classification, confidence, file path, originator process, both statuses, dates.
- **State.** An incident that is resolved or in progress decides; otherwise the mitigation status does.
- **Reading position, cut-off runs, events:** see Round 2.
- **Other files changed because of the addition:** the migration, `db/schema/sentinelOne.ts`, `services/tenantExportPolicyRegistry.ts` (column classified as `included`). Docs: `features/edr-integrations.mdx` (severity, status, resolution date).
- **Readers of `details`:** `GET /sentinelone/threats` and the incident feed return it as it is. Neither they nor the web read a field inside it. It keeps its flat keys and gains `confidenceLevel`, `incidentStatus`, `reportedAt`, `updatedAt`.

## Decisions for the owner

1. **Severity:** `malicious` = `high`, `suspicious` = `medium`, anything else = `unknown`; never `critical`. A severity in the record wins. `high` counts in "high or critical" and gives p2 in the incident feed.
2. **`mitigated` with an incident in progress** is shown as in progress, because someone is still working on it. The brief allowed both readings.
3. **Resolution date:** v2.1 has none. The vendor's last change is used when Breeze first sees the threat resolved, and it then stays. Without it the portal chart would never count a SentinelOne threat as resolved.
4. **`quarantined`** no longer comes from v2.1 records: the vendor says `mitigated`, which is resolved. The action reports in the array are not used.
5. **An event uses the time the console got the threat** (`createdAt`), so a threat found while the agent was offline is still announced. The detection date shown is `identifiedAt`.
6. **After the upgrade** active threats of the last 24 hours that were never stored are announced once and can start flows.

## Left

Nothing from the brief. The two points listed here after round 1 are done (round 2, points 2 and 3).

## Review

Review run: in-session reviewer subagent, on the first version and again on the commit with the start time. No blocking defect. Fixed from it: tests for a run that fails while storing, for the event per integration, and for a stored threat that becomes active. Its finding on the shared time is the addition above. Its findings on reconnect and on integrations without a mapped site were fixed in round 2. An independent review of that state gave the six points of round 2; no review round followed, as asked.

## Checks

| Check, Round 2 | Result |
|---|---|
| Unit: `s1Sync*`, `services/sentinelOne` | 142 passed |
| Unit: contract, migration, export policy, SentinelOne route and AI tool tests | 13679 passed, 3 skipped (393 files) |
| Integration: `s1ThreatSync`, disconnect, partner RLS, export policy, export and erasure round trip | 62 passed (5 files); `s1ThreatSync` again after its last assertion: 21 passed |
| `pnpm db:check-drift` | passed |
| `pnpm pre-pr` | 60 passed, 1 failed: the API typecheck was killed for lack of memory, as in round 1; the test project's typecheck is **left to CI** |
| Typecheck of the changed source and test files | no errors |

### Seen red first, round 1

- On the old code: 34 of the new unit cases, among them the v2.1 record (stored nothing), `not_mitigated`, `quarantine_pending`, `quarantine_failed`, both event tests and "asks for all threats".
- The integration tests were written after the code and proven by breaking it, one change at a time: shared `last_sync_at` (3 red), always moving the start (2), no "already stored" check (1), end instead of start of the request (1), no lock (1, a deadlock), no integration filter (1), no status filter (1).

## Not verified

- A live SentinelOne console; the records are invented in the documented form.
- The full API unit suite, the integration shards and the typecheck of the API test project: left to CI.
- Not applicable, because no route, list or page changed: query plan for a new list query, route tests for sort, search and paging, web suites, Playwright, layout.

## For a browser

No page code changed. With a synced SentinelOne integration, look at the EDR page (SentinelOne threats: severity and status filters) and the incident feed.

## Refused calls

Two public documentation sites were not reachable, see Round 2, point 3.

## Release note

SentinelOne threats now appear in Breeze with their name, severity, file and state. After the update each SentinelOne connection reads all its threats once; active threats of the last 24 hours can start flows. Threats that were not mitigated are no longer shown as resolved.
