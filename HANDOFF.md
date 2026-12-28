# Handoff: spec "Open threats in one place"

- **PR:** #15632 (draft), https://github.com/LanternOps/breeze/pull/15632, branch `docs/spec-one-threat-list`, `Refs #14971`
- **File:** `docs/superpowers/specs/2026-12-28-open-threats-in-one-place-design.md` (409 lines)

## Summary

- The one place is the **Threats** page, at the new address `/security/threats`, first under Security, Respond.
- One list for Breeze scans, SentinelOne, Huntress, Bitdefender GravityZone and Emsisoft. It opens on what is open, worst first.
- **API:** one new combined read, `GET /security/findings`, over the four tables. No new table, no data migration.
- **States:** Open, In progress, Contained, Closed. The vendor's own word stays visible.
- **Actions:** the server says per row what is possible. What a provider cannot do is left out; what is not possible now is disabled with the reason.
- **Goes away:** the EDR page, the old Threats address, the Threats tab of IOC Scans, findings on Security Response. Old links keep their meaning.
- **Stay their own pages:** Security Response (tracked incidents), IOC Scans, Detection Rules, Vulnerabilities (CVEs).
- **Work:** 16 parts of at most about 800 lines, with file owners. The API parts (1, 2a, 2b, 3a) ship in a release before the web parts.

## Round 2

All eight points hold; none was refused.

| Point | Result | Section |
|---|---|---|
| 1. What a caller sees | One table, one rule for all sources, used by rows, one finding, counts, coverage, dashboard and "create incident" | 4.2 |
| 2. Disconnected sources | Left out before sorting, paging and counting. Active ones are found from the connection ids of findings the caller sees, then an existing lookup that answers yes or no. The framework's connections are added to it | 4.3 |
| 3. Id of an incident | Mapping table for all four kinds, with the new type for Breeze. The incident answer names its finding, for the link back. Part 3b owns `incidentRecord.ts` and the incident page | 4.5, 6 |
| 4. Page sizes and selection | 10 to 200 rows, ticks stay over pages, SentinelOne in groups of at most 200 per organization, one result. The shared list has no switch to hide "select all matching", so part 4 adds one | 4.1, 4.5, 6 |
| 5. Simpler query | Narrow union, plain counts, then details for the page. Part 2a measures on 100,000 rows. The dashboard counts; the score keeps its value | 4.1, 4.6 |
| 6. Old links | One table, with Breeze-only filters, `removed` and `restored`, `from`, the page, newest first. `#kind=finding` becomes: all sources but Breeze, all states, no incident, disconnected too | 4.7 |
| 7. Upgrade | API first; a new web against an old API says so. The SentinelOne correction is out of part 1. Stored rows need no migration here: the stored details lack the nested fields, so only reading the threats again corrects them. Part 2a checks that the other pull request does that | 4.8, 6 |
| 8. Parts | Part 6 owns `lib/edr.ts`, part 2a the source rules, part 5 needs part 3b. Parts 2 and 3 are split in two, so that API and web can ship apart | 6 |

Found while working on point 6: the new list gets a prefix in its address, or a new link would be read as an old one. `/security/edr` moves on in the browser, because
a server cannot see which tab was asked for.

Observation: one rule for all sources.

## Decisions for the owner

| # | Question | Recommendation | If nobody answers |
|---|---|---|---|
| Q1 | Does "open" include contained (quarantined) findings? | No, one click shows them | No |
| Q2 | May the page move to `/security/threats`, with a redirect? | Yes | Yes |
| Q3 | May the EDR page go entirely, with its provider numbers on the Security overview? | Yes | The EDR page stays; every other part goes ahead |
| Q4 | With the EDR switch off, does the list show stored provider findings? | Yes | Yes |
| Q5 | With the EDR switch off, are the actions on them offered? | No. This includes "Create incident"; links stay | No |
| Q6 | May the dashboard's threat number count all sources? It can rise on the day of the update | Yes, with a release note | Yes |

**Decided in the spec, worth a look:** with a site limit, a finding without a device is not shown, for any source, and the list says so. Findings of devices that are
out of service are left out for all sources.

## Review

Round 1: "Review run: in-session reviewer subagent", 13 findings, all worked in. Round 2: each point checked against the code by the author; the new text had no second reviewer.

## Checks

| Check | Result |
|---|---|
| `pnpm pre-pr` on the final commit | 58 passed, 0 failed, 0 skipped (no package changed, so no typecheck or lint was selected) |
| Line limit | 409 of about 420 |
| API, web, agent and integration suites | not run, left to CI |

**Seen red:** nothing. **Refused calls:** none.

## Not verified

- No browser, no vendor API, no query plan or time.
- The separate SentinelOne pull request was not read. Section 6 of the spec names the four results this design needs from it.
- Line counts per part are estimates.
- CI and the security review on the new commit had not reported when this was written.

## Release note

None for this PR (documentation only).
