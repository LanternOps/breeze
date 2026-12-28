# Handoff: spec "Open threats in one place"

- **PR:** #15632 (draft), https://github.com/LanternOps/breeze/pull/15632, branch `docs/spec-one-threat-list`, `Refs #14971`
- **File:** `docs/superpowers/specs/2026-12-28-open-threats-in-one-place-design.md` (336 lines)

## Summary

- The one place is the **Threats** page, at the new address `/security/threats`, first under Security, Respond.
- One list for Breeze scans, SentinelOne, Huntress, Bitdefender GravityZone and Emsisoft. It opens on what is open, worst first.
- Today seven places show parts of this. The Threats page is not even in the navigation.
- **API:** one new combined read, `GET /security/findings`, that joins the four tables in SQL, like the incident feed. It sorts,
  counts and pages there. No new table. One data migration corrects stored SentinelOne states.
- **States:** Open, In progress, Contained, Closed. The vendor's own word stays visible.
- **Actions:** the server says per row what is possible. What a provider cannot do at all is left out; what is not possible now is
  disabled with the reason. Huntress and the framework providers have no actions on findings today.
- **Goes away:** the EDR page, the old Threats address, the Threats tab of IOC Scans, findings on Security Response. Old addresses
  redirect. No table and no API route goes away.
- **Stay their own pages:** Security Response (tracked incidents), IOC Scans, Detection Rules, Vulnerabilities (CVEs).
- **Defender:** its detections are not stored today, so there is nothing to list yet. The list has a place for them.
- **Bug found:** a SentinelOne status with "mitigated" in it, also `not_mitigated`, is stored as resolved. Part 1 fixes it.
- **Work:** 14 parts of at most about 800 lines, with file owners. Parts 1, 3 and 8 can start at the same time.

## Decisions for the owner

| # | Question | Recommendation | If nobody answers |
|---|---|---|---|
| Q1 | Does "open" include contained (quarantined) findings? | No, one click shows them | No |
| Q2 | May the page move to `/security/threats`, with a redirect? | Yes | Yes |
| Q3 | May the EDR page go entirely, with its provider numbers on the Security overview? | Yes | The EDR page stays; every other part goes ahead |
| Q4 | With the EDR flag off, does the list still show stored provider findings? | Yes | Yes |
| Q5 | May the dashboard's threat number count all sources? It can rise on the day of the update | Yes, with a release note | Yes |
| Q6 | Should Defender's own detections be the next source, with their own spec? | Yes, after part 10 | Not started |

## Review

Review run: in-session reviewer subagent. 13 findings, all worked into the spec: disconnected sources, pending and failed quarantine, events
started by the status fix, partial answers, old links without a status, the split of part 9, guard tests without an owner, bulk edge cases, vendor links,
flags, missing tests. The corrected text was not reviewed a second time.

## Checks

| Check | Result |
|---|---|
| `pnpm pre-pr` on the final commit | 58 passed, 0 failed, 0 skipped (no package changed, so no typecheck or lint was selected) |
| Line limit | 336 of 350 |
| API, web, agent and integration suites | not run, left to CI |

**Seen red:** nothing. **Refused calls:** none.

## Not verified

- No browser, no vendor API, no query plan or time.
- The words SentinelOne sends for not mitigated, pending and failed are assumed. Confirm them before part 1.
- Line counts per part are estimates.
- CI and the security review on the PR had not reported when this was written.

## Release note

None for this PR (documentation only).

## Private

One private note for the orchestrator: `apps/api/src/routes/incidents.ts`, `apps/api/src/routes/huntress.ts`,
`apps/api/src/routes/sentinelOne.ts`, `apps/api/src/routes/security/helpers.ts`.
