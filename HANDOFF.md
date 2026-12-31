# Handoff: SentinelOne threats, round 3

PR: #15662, https://github.com/LanternOps/breeze/pull/15662 (`Refs #14971`, to `main`, not merged)
Branch: `fix/sentinelone-threat-fields`, head `70d5ac1f8cc4d83b738ce8be6286a0c9c8671447`

| # | Point | Result |
|---|---|---|
| 1 | Merge `origin/main` | done, one merge commit; the only conflict was `jobs/s1Sync.ts` |
| 2 | Detections through `stageEvents`, own marks out | done |
| 3 | Migration reduced and renamed | done: `2027-03-05-130000-s1-threat-sync-start.sql`, newest on `main` is `2027-03-05-100000` |
| 4 | Five rules proven on a real database, each seen red | done, see below |
| 5 | Checks | done, except the typecheck of the API test project, see below |
| 6 | PR text, Strix review | PR text updated; review requested after the last push |

## What changed against round 2

- **Out:** `s1_threats.detection_announced_at`, `s1_threats.detection_claimed_at`, their index, the claim before the publish and its release after a failure, their export policy entries and tests. The migration no longer touches `s1_threats`.
- **In:** a detection is staged in the transaction that stores the threat, after the threats and the reading position.
- **When a threat is a new detection:** it is active, was not stored as active before, and was reported in the last 24 hours, or since the last complete read when that is longer ago.
- **One event per detection:** the event id is the one `main` already used (integration, organization, threat, detection date). So a threat that is closed and reopened on the same day is not announced again. The look at the stored state covers a detection date that the vendor corrects later.
- **Kept from round 2:** `threats_read_until`, `threats_read_console`, `threats_news_since`, oldest change first, organization from the site mapping, device filled in later, nothing stored after a disconnect or a change of console.
- **Fault of round 2, fixed:** a complete run that ended after a newer one could try to update the reading position with no value and fail. The marker of the last complete read also no longer moves back.
- **Other files:** `eventOutbox.ts` and everything else from `main` is unchanged.

## Checks

| Check | Result |
|---|---|
| Unit: `s1Sync*`, `services/sentinelOne` | 142 passed (12 files) |
| Unit: contract, migration, export policy, SentinelOne route and AI tool tests | 13699 passed, 3 skipped (395 files) |
| Integration: `s1ThreatSync` | 23 passed |
| Integration: `eventDeliveryRetries`, all SentinelOne and EDR files, disconnect and races, export policy, export and erasure round trip, `s1ThreatSync` | 244 passed (18 files) |
| `pnpm db:check-drift` | passed |
| `pnpm pre-pr` | 61 passed, 1 failed: the API typecheck was killed for lack of memory, with no type error shown; its source project alone has no errors, the test project is **left to CI** |
| Typecheck of the changed source and test files | no errors |

The API test project's typecheck is **left to CI**.

## Seen red

Real database, `s1ThreatSync.integration.test.ts`. The subscriber, the event store and Redis are real; only the vendor's HTTP answer is replaced. The code came first and the tests after it. Each rule was then taken out, one version at a time:

| Rule to prove | Version without it | Red |
|---|---|---|
| Announced once when two runs meet | no lock, no look at the stored state, no fixed id | 9 tests, among them "store and announce a threat once" |
| A run that dies after the write still announces | event published after the commit instead of stored | 5, among them "goes out when the run dies after it stored the threat" |
| A run that dies before the commit announces nothing, the next one does | event published inside the transaction | 3, among them "does not go out when the run dies before the commit" |
| A threat that comes again announces nothing | no look at the stored state | 2, among them "a threat that comes again, also when its detection date was corrected" |
| The first reading announces nothing old | every threat is news | 3, among them "without an event for an old threat" |

Also: no lock alone (3 red), no fixed id (1), news taken from the reading position (3), the empty update (1).

Two protections overlap on purpose. Two runs that meet still give one event when only the lock, only the look at the stored state or only the fixed id is missing. A threat that comes again with nothing changed is likewise covered by the id alone; the test that turns red for the stored state is the one with the corrected date.

## Not verified

- A live SentinelOne console. The records are invented in the documented form. **The site id is read from `agentRealtimeInfo.siteId`, then `agentDetectionInfo.siteId`; please compare with one real record.** A record with neither uses the organization of its stored agent.
- The full API unit suite, the other integration shards and the typecheck of the API test project: left to CI.
- No page changed, so no web suite and no browser check.

## Decisions for the owner

1. **Retries now follow the event store:** a stored event is published for up to 24 hours after it was stored. In round 2 it was 24 hours after the threat was reported.
2. **A threat reopened within the day it was reported** starts no second event. An old threat that is reopened becomes active and starts none.
3. **After an outage of the sync of more than a day**, threats reported since the last complete read are announced.
4. **After the upgrade** each connection reads all its threats once. Active ones of the last 24 hours can start flows.
5. If more threats than the page limit share one change date to the millisecond, the reading cannot pass them. It stays "partial" and logs a warning that names `S1_SYNC_MAX_PAGES`.
6. Severity (`malicious` = `high`, `suspicious` = `medium`) and the resolution date are as in round 1.

## Release note

SentinelOne threats now appear in Breeze with their name, severity, file and state. After the update each SentinelOne connection reads all its threats once; active threats of the last 24 hours can start flows. Threats that were not mitigated are no longer shown as resolved.
