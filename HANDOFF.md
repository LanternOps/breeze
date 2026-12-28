# Handoff: spec for one network asset list

**PR:** #15629 (draft, to `main`), https://github.com/LanternOps/breeze/pull/15629
**File:** `docs/superpowers/specs/2026-12-28-one-network-asset-list-design.md` (347 lines). No product code.

## Summary

- The premise holds: Discovery, Monitoring and Printers each list `discovered_assets` in a hand-written table. Discovery and Monitoring work for one organization only. Printers already works for all.
- **Answer:** one shared asset list on `ObjectList`, mounted by the three pages. Not the Devices list: its network class holds only approved assets without a linked device, and Discovery also needs the others.
- **All organizations:** each row shows its organization (after the name) and its site, both as links. Questions before a change name the organization.
- **Reads that take several organizations:** new `GET /network/assets` and `/network/assets/summary`. Printers' read already does. Bulk approve and dismiss take assets of several organizations.
- Tabs that need one organization (Profiles, Jobs, Network map, Network changes, Baselines, Results) ask for it inside the tab.
- Printers keeps its own read, because its cards, CSV, Usage and list must agree. Usage stays a report.
- `ObjectList` needs four small additions (old sort names, "select all matching" only where an action takes it, whole static sources, rows for the CSV).
- Old addresses keep working; every old value is mapped. No table, no migration, no agent change, no page removed, no redirect needed.
- Three hand-written tables and the old row menu go away.
- Lost on purpose: the numbers beside each type, profile and subnet on Discovery, the response time in the row, and opening a record by clicking beside its name.
- Ten parts with their files, tests and a walk. Parts 2 and 4 can run together, then 6, 7 and 8; part 3 at any time.

## Decisions for the owner

| # | Question | Recommendation | If nobody answers |
|---|---|---|---|
| 1 | Should Discovery and Monitoring stay two pages? | Yes, for now | Two pages stay |
| 2 | Bulk approve for assets of several customers at once? | Yes | Built as recommended |
| 3 | Should Profiles, Jobs, Network changes, Baselines and Results also work with All organizations? | Later; Network changes first | They ask for an organization in their tab |
| 4 | Should Monitoring open on monitored assets only? | Yes, as now | Monitored only |
| 5 | Is it acceptable to lose the numbers beside type, profile and subnet on Discovery? | Yes; approval keeps its numbers | They go away |
| 6 | Is a "Not responding" filter needed soon? | Not in this work; it needs a stored state | Shown, not filterable |

## Review

Review run: in-session reviewer subagent. 18 findings (7 high, 8 medium, 3 low), all handled in the text. The text after those changes had no second review.

## Checks

- `pnpm pre-pr`, first version of the text: 58 passed, 0 failed, 0 skipped.
- `pnpm pre-pr`, final text with `origin/main` merged: 58 passed, 0 failed, 0 skipped.
- API, web and integration suites: not run, left to CI. API typecheck: not needed, no TypeScript changed.
- **Seen red:** nothing. The change is one document, so there was no test to write first.
- **Refused calls:** none for GitHub.

## Not verified

- No browser was opened and no stack was started. The facts come from reading the code.
- That the SNMP template editor works fully with All organizations (marked "assumed" in the spec).
- The size of each part is an estimate.
- CI on the pull request was not waited for.

## Release note

None. This is a specification; nothing changes for users.
