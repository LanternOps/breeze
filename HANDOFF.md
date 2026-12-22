# Handoff: wave #8169 part 2 (W05.2), Sophos Central adapter

- **PR:** #14957, https://github.com/LanternOps/breeze/pull/14957 (draft, base `main`)
- **Work branch:** `feature/8164-edr-provider-framework/wave-8169-sophos`
- **Scope:** Tasks 2.0 to 2.7 done. Task 2.8 is an unticked checklist in the PR body. The PR must not merge before those legs are recorded.

## Answers the brief asks for

- **Did a framework file need the name `sophos`?** No. Outside the adapter folder it is only in `providerKeys.ts`, `registry.ts`, the web label map and the catalog CHECK.
- **Migration:** `2027-02-28-160000-edr-catalog-provider-chk-sophos.sql`. It sorts last on `origin/main` as of the last push. It keeps `huntress`, `sentinelone`, `bitdefender`, `emsisoft` and adds `sophos`. Applied twice without error.
- **W05.1 follow-ups:** a null or non-matching host is refused before any request, reads and writes; `closesAbsentDetections: true`; one ref gives `closed` or `full`, never both; `providerBudget` declared; `edrTenants` not touched; docs cover one connection per vendor tenant and the 409.
- **One busy connection:** it can use all 80 polling requests a minute of the shared 100. Others wait up to 60 seconds, then that run fails with `rate_budget_exhausted` and is tried again later. No per-connection share.

## Review summary (in-session reviewer subagent)

Six findings. Fixed: short lists on later pages, isolation confirmed only when both states agree, repeated category warning (and its docs), escaped secret echoes. Left for the lab: late-uploaded alerts, self-isolated endpoints.

## Checks

| Check | Result |
|---|---|
| EDR / sync job / related API unit tests | 54 files, 1614 passed |
| EDR and related integration files | 20 files, 220 passed (before the review fixes) |
| `edrProviderSync.integration.test.ts` after the fixes | 37 passed |
| RLS coverage, strict | 117 passed |
| Drift check | clean, 1567 files |
| Web label, locale, i18n | 62 files, 1052 passed |
| `pnpm pre-pr` | 59 passed, **1 failed: API typecheck, out of memory** |
| API typecheck, changed files plus their imports | exit 0 |

After these ran, only a docs-only merge of `main` was added.

## Seen red

- Catalog CHECK test without the migration (1), registry and guarded-fetch tests on the missing module, web label test (1).
- Client 89 of 89, normalizer 96, adapter / capabilities / registry 69, against empty implementations.
- 11 cases for the review findings before their fixes.
- Sync-job tests passed at once. Removing the ownership check, host check, closure confirmation or account check each fails one. Removing redaction fails none of them; the client tests cover it.
- The five Sophos integration tests passed once their fixtures loaded; no production change was needed for them. The log-redaction and incident-validation pins also passed at once.

## Refused calls

None on GitHub.

## Not verified

- Anything against a real Sophos account. No request was made to a Sophos host.
- The full API typecheck (out of memory twice) and the whole unit and integration suites: left to CI, whose result was not awaited.

## Decisions for the owner

1. **Isolation is confirmed differently from the plan.** The plan confirmed from the isolation resource, which holds the requested state. Since #12789 the framework takes `applied` as proof, so the adapter reads the endpoint itself. That single-endpoint read is not in the plan's API table: if it does not exist, isolates end as unconfirmed after 24 hours, never as falsely confirmed.
2. **Late-uploaded alerts.** If `raisedAt` is the event time, a 15-minute overlap (from the plan) can miss alerts from devices that were offline. Recommendation: decide after L3; a wider overlap or a daily longer look-back would fix it.
3. **Self-isolated endpoints** show as isolated, so Isolate is not offered. Recommendation: keep until L5 shows how Sophos reports them.
4. **Scan** ends as Succeeded when Sophos accepts it, because there is no scan status. The docs say so.
5. Rate-limited reads are retried up to 3 attempts; a write and the token request for it get one attempt, and both count against the 30-a-minute action cap.
6. Error codes added beyond the plan: `unexpected_redirect`, `malformed_response`, `alerts_unordered`, `invalid_vendor_id`, `config`.
