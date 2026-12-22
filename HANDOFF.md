# Handoff: wave #8169 part 2 (W05.2), Sophos Central adapter, round 2

- **PR:** #14957, https://github.com/LanternOps/breeze/pull/14957 (draft, base `main`)
- **Work branch:** `feature/8164-edr-provider-framework/wave-8169-sophos`
- **Must not merge** before the lab legs below are recorded.

## The five points

| Point | Outcome |
|---|---|
| 1. Alert `status` | Read when sent, optional. `closed` resolves, on a first sync too, with no by-id read. Unknown stays open, one warning per run. Missing: the two-signal rule is unchanged. |
| 2. Large partner | The hourly figure only paces planning. No framework change was needed. 1,500 tenants with 600 mapped completes: 2,116 requests in 26 minutes of virtual time; worst case 5,116 in 63 minutes; never more than 80 a minute. Planned every 8 hours (inventory) and 2 hours (detections). |
| 3. Late alerts | The overlap stays. Once a day per tenant, 7 days back. Its time is kept in the detection cursor, so no new column. 600 more requests a day for that partner; that run takes 15 minutes. |
| 4. Lab checklist | L3, L4, L5 and the `ids` row rewritten; L9 added. The action contract has no `forbidden`, and its `action_in_progress` is only for refusals made before anything is sent. A vendor 409 or 403 is therefore recorded as `vendor_rejected`, with the reason kept on the action. |
| 5. Suspended tenants | This needed a small generic framework addition: `inactive` on the vendor tenant and the column `edr_tenants.vendor_inactive_status`. No framework file knows the name `sophos`. |

**Commits:** points 1, 2, 3 and 5 have one each. Two follow-ups on point 5 come from the review and a contract test. Point 4 is the PR body only.

**Migrations:** `2027-02-28-160000-…` (unchanged; the slot is shared with another open PR and is chosen again at merge) and `2027-02-28-160100-edr-tenants-vendor-inactive-status.sql`. Move both together.

## Review (one read-only subagent round)

- **Fixed:** suspended tenants counted as mapped in planning; the status was lost when every other tenant failed; detections resumed only at the next interval.
- **Left:** response actions on a suspended tenant (decision 1). A closed alert that Sophos sends without `updatedAt` through the detection stream is stored resolved with no resolved time, because Sophos gave none.

## Checks

| Check | Result |
|---|---|
| EDR provider, sync job, EDR route, incident validation, catalog CHECK, log redaction, docs index, security agent and account readiness unit tests | 72 files, 2061 passed |
| EDR integration files, portal visibility, builtin catalog RLS, tenant cascade, tenant export policy, security agents | 235 passed |
| `edrProviderSync.integration.test.ts` again after the last change | 40 passed |
| `test:rls-coverage` with strict contextless writes | 117 passed |
| `check-drift` | no drift, 1568 migration files |
| Web EDR, locale and i18n tests | 56 files, 1063 passed |
| `pnpm pre-pr` | 60 passed, 1 failed: the API typecheck ran out of memory; the web, docs and shared typechecks passed |
| API typecheck limited to the changed files and everything they import | exit 0 |

The unit and web suites ran after the last merge of `main`. The database suites, drift, typechecks and `pre-pr` ran before it; no file of this change was touched by that merge.

## Seen red

- Point 1: 19 cases. Point 2: 3 cases, two with `rate_budget_exhausted`. Point 3: 17 unit cases (six of them older cases that changed only because the cursor gained a field) and 1 database case. Point 5: 10 API unit, 2 web, 3 database cases; review fixes: 4.
- The database case for a `closed` status was written after its code and passed at once.

## Not verified

- Anything against a real Sophos account. No request was made to a Sophos host.
- The vendor documentation could not be read from this session. The `status`, `updatedAt` and `updatedFrom` facts are taken from the round 2 brief.
- The full API typecheck, the whole unit suites and the other integration shards: left to CI, whose result was not awaited.

## Decisions for the owner

1. **Response actions on a suspended tenant are not blocked.** Sophos decides, and a refusal is recorded. Blocking would also stop the release of an isolated device. Recommendation: keep.
2. **Suspended tenants keep their last state everywhere it is shown.** Following "existing data stays as it is", an endpoint that was healthy and online at the last sync still counts as protected in the posture report and customer portal. Recommendation: decide whether a suspended tenant should stop counting there.
3. **Late alerts older than 24 hours are stored without a notification.** That is the framework's existing rule for every provider. Recommendation: keep.
4. **Very large connections.** At 5,000 tenants with 3,000 mapped, inventory is planned every 32 hours, past the 24 hours after which a tenant reads as stale. Recommendation: ask Sophos whether a sustained rate above the recommendation is acceptable before connecting such a partner.
5. **Look-back or `updatedFrom`.** If L3 shows that `updatedFrom` works, reading by update time is better and could replace the look-back.
6. Open from round 1: isolation is confirmed from the endpoint itself; self-isolated endpoints are not offered Isolate; a scan ends as Succeeded when Sophos accepts it.

---

# Lab guide (one page)

## Prepare

- A Sophos partner estate with **two test tenants** (A, B), ideally in different regions, and **one test device** in A with the Sophos agent and the Breeze agent. No customer device.
- Four API credentials: **P-RO** (partner, read-only), **P-RW** (partner, may change endpoint state), **T-A** (tenant A only), and one whose access to tenant B you can remove.
- A Breeze test server on this branch, with organizations for A and B, and an alert rule or notification you can watch.
- A REST client for the raw calls. Never paste a secret or token into the notes; replace tenant and device names.
- The EICAR test file and, if available, a PUA test file.

## Run in this order

| # | Leg | Do | Pass |
|---|---|---|---|
| 1 | L1 read | Connect P-RO, sync, map A and B | Tenants with their regions; the device is linked |
| 2 | L2 guard | Connect T-A, map its tenant | 409 `tenant_mapped_elsewhere`; after unmapping in the first connection it maps. Then undo |
| 3 | L3 detection | Wait for the first detection sync, then trigger EICAR | One detection, one Breeze alert; nothing notified for older alerts |
| 4 | L3 late | Device offline, trigger, reconnect after more than 15 minutes; call the list and the search with `updatedFrom` | The detection arrives, at the latest after the daily look-back |
| 5 | L4 open | With **two open alerts**: read each by id; read the list with both ids comma-joined | 200 by id; the list returns both. **Stop** if either is refused |
| 6 | L4 closed | Acknowledge one; read list, by id and search; run an inventory sync | `closed`, or absent plus 404. Its detection resolves, the other stays open. **Stop** otherwise |
| 7 | L5 allowed | With P-RW: isolate, wait, release, scan | Each succeeds, and isolation is confirmed from the device |
| 8 | L5 409 | Device offline; isolate in Sophos Central; then isolate from Breeze | Failed, `vendor_rejected`, "already in progress" |
| 9 | L5 403 | With P-RO, isolate | Failed, `vendor_rejected`, names the role |
| 10 | L6 access | Remove access to B, sync both streams | B fails, the connection stays `connected`, no detection of B is resolved. **Stop** otherwise |
| 11 | L7, L8, L9 | Organization credential, second region, suspended tenant: only if available | As in the PR checklist |

Leave the device released and online, delete the four credentials, and remove the test files.

## Record for every raw call

- Method and path, **raw status code**, and the names of the fields returned (not their values).
- For alerts: `status`, `updatedAt`, `raisedAt`, `category`, `severity`; whether `raisedAt` is the event or the upload time.
- For lists: page size, `pages` field names, and any rate-limit header.
- For endpoints, in each isolation state: `isolation.status`, `adminIsolated`, `selfIsolated`.
- For Breeze: the detection status, the action's code and reason, and the connection status.

**What a stop means.** L4: set `closesAbsentDetections: false`, or change the `ids` format. L5: ship `actions: []` with a follow-up. L6: do not merge.
