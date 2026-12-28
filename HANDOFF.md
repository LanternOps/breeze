# Handoff: spec for one network asset list (round 2)

**PR:** #15629 (draft, to `main`), https://github.com/LanternOps/breeze/pull/15629
**File:** `docs/superpowers/specs/2026-12-28-one-network-asset-list-design.md` (389 lines). No product code.

## Summary

- **Answer, unchanged:** one shared asset list on `ObjectList`, mounted by Discovery, Monitoring and Printers. Not the Devices list, and no new table.
- **All organizations:** each row shows its organization and its site, both as links. The new reads `GET /network/assets` and `/network/assets/summary` take several organizations. Printers' reads already do.
- One shared rule decides what a caller sees, for rows, totals, tile numbers and filter choices.
- A page of ids is found first; the other fields and reachability are read for that page only.
- "No migration" is now something the workers of parts 1 and 2 measure, not a promise.
- Bulk approve may cover several customers; bulk dismiss stays with one.
- `NetworkAssetRowActions.tsx` stays. `ObjectList` needs six small additions, one of them the place for it.
- Printers keeps both reads and both exports.
- A filter value that cannot be read shows no rows until it is cleared.
- Ten parts, with one table for needs, new web against old API, and the order for taking back.
- Lost on purpose: the numbers beside each subnet, the type numbers for assets already decided, the response time in the row, and opening a record by clicking beside its name.

## Round 2

| Point | Result | Section |
|---|---|---|
| 1. One rule for what a caller sees | Holds. `resolveNetworkAssetScope`, moved out of `resolvePrinterScope`; tests for the four callers. **One correction:** the organization resolver is in `routes/analyticsQueryScope.ts`, not in `services/` | 8.1, tests of parts 1 and 2 |
| 2. One row for each asset | Holds. Active first, then newest, then highest id. Retired checks do not count, so an asset with only retired checks and no SNMP leaves the monitored list. The number on the site record moves with it | 8.2 |
| 3. Page before the expensive parts | Holds. Same steps as `services/deviceListQuery/run.ts`. Plans on 100,000 assets are measured by the worker of part 1, and part 2 adds its cases. The sentence about the tie-break is corrected | 8.3, 8.4 |
| 4. Printers loses nothing | Holds. Both reads, both exports and their separate "truncated" marks stay. MAC and raw host name are **not promised** in its search; the answer is not extended | 5.3, 6.3 |
| 5. Old Discovery links | Holds. Scanned ranges, "outside" and a profile that is gone keep today's meaning. An unknown value now holds the list, on all three pages | 5.3, 7 |
| 6. Monitoring links and Templates | Holds. `?assetId=X#checks` and the prefilled check stay. With all organizations the use of a template is shown as unknown and Delete stays disabled; the server's own check stays | 6.2, 7 |
| 7. Order of the parts | Holds. One table. The web part that allows approval across customers (9) needs the API part (3) | 10 |
| 8. Row actions | Holds. The component stays; `renderRowActions` is the place for it | 3.4, 5.4 |
| Owner questions | Old question 4 removed, dismissing is its own question, the numbers question is about subnets only. The type numbers stay for assets that wait for approval | 11 |

No point was rejected. The path in point 1 is the only detail that differs from the code.

Two differences for old addresses are intended and written down: search covers more fields, and the retired checks above.

## Decisions for the owner

| # | Question | Recommendation | If nobody answers |
|---|---|---|---|
| 1 | Should Discovery and Monitoring stay two pages? | Yes, for now | Two pages stay |
| 2 | May one bulk approval cover several customers? All or nothing, with the count for each customer shown first | Yes | Built as recommended |
| 3 | May one bulk dismissal cover several customers? A dismissed asset raises no Discovery alert later | No, one customer at a time | One customer at a time |
| 4 | Is it acceptable to lose the numbers beside each subnet on Discovery? | Yes; the subnets stay as filter choices | They go away |
| 5 | Should Profiles, Jobs, Network changes, Baselines and Results also work with All organizations? | Later; Network changes first | They ask for an organization in their tab |
| 6 | Is a "Not responding" filter needed soon? | Not in this work; it needs a stored state | Shown, not filterable |

## Review

Review run: in-session reviewer subagent, on the rewritten text. 7 findings (1 high, 4 medium, 2 low), all fixed in the text. The largest: Printers and its list would have held two separate filter states. The text after those fixes had no further review.

## Checks

- `pnpm pre-pr` on the final text: 58 passed, 0 failed, 0 skipped. `origin/main` had not moved after it.
- API, web and integration suites: not run, left to CI. No TypeScript changed, so no typecheck.
- **Seen red:** nothing. The change is one document.
- **Refused calls:** none for GitHub.
- **Length:** 389 lines, a little over the "about 380" asked for.
- **Comment not exactly as asked:** `@strix-security review` was sent with only that text after the last push, but a "Generated by Claude Code" footer was again added on the way. If no review started, post it once more by hand.
- The handoff branch has several commits, because it was updated without a force-push.

## Not verified

- No browser was opened, no stack was started, nothing was measured. The facts come from reading the code.
- That the SNMP template editor works fully with All organizations (marked "assumed" in the spec).
- The size of each part is an estimate.
- CI on the pull request was not waited for.

## Release note

None. This is a specification; nothing changes for users.
