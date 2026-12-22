# Handoff: #14876, round 2

PR #14967, https://github.com/LanternOps/breeze/pull/14967, head `ab92dd394d`. `origin/main` merged. No service code changed in this round. Round 1: `handoff/cloud-14876-inherited`.

## The contract failure

`unassignedPoolVisibility.contract.test.ts`: the site is now listed in `QUICK_SUPPORT_SPECIFIC`, with the reason that it is an access rule and not a visibility rule. It judges one requester on the one organization their command already targets, and lists no organizations.

Why not take the fact from the second resolver without naming the type: its answer cannot tell the two cases apart. For a technician with selected organizations, `allowedOrgIds` is `[this organization]` both when it is a Quick Support organization and when it is simply on the list. Without the type, the fixture "platform admin of another partner with one built-in role in both, this organization selected only here" changes its answer; that was seen red in round 1.

The shared helper (`isHiddenOrgType`) would be wrong here: it also covers the holding organization, and `unassignedPool/visibility.ts` says not to use that list to decide what may run.

## Does a request treat the unassigned-pool organization like Quick Support?

No. Read in `computeAccessibleOrgIds`, `apps/api/src/middleware/auth.ts`: for selected organizations the filter adds `type = 'quick_support'` to the list and then requires `type <> unassigned_pool` ("Holding org is never human-reachable"). The branch for all organizations has the same exclusion. `unassignedPool/orgType.ts` says the same: never in a human caller's `accessibleOrgIds`.

At pick-up, `partitionClaimable` cancels everything but lifecycle removal for a device in that organization before the requester check runs. So there is no third case and no new fixture.

## Checks

| Check | Result |
|---|---|
| `npx vitest run contract` | 283 files, 9451 passed, 3 skipped |
| Touched unit files and the unit suites of this check (9 files, both contract files included) | 238 passed |
| `requesterAuthorityAtClaim`, `scriptRevalidationPartnerRequester`, `scriptRunRequesterAuthority`, `commandAuthorizationSubject` (integration) | 90 passed, 1 failed, see below |
| `requesterAuthorityAtClaim` and `commandAuthorizationSubject` again, after the test change below | 70 passed |
| eslint on the two changed test files | clean |

## The one failure: an unstable count in an existing test

`commandAuthorizationSubject.integration.test.ts`, "no captured requester: no extra statement; one or eight: one read", failed once: 4 extra statements, limit 3. Repeated in a temporary copy, it failed again in 1 of 8 runs. In the runs whose statements were compared, what varied was one `set_config` that opens a database context; it appeared now in one measurement, now in the other. Inferred, not proven: work left over from an earlier claim lands in the recorded window. The test uses `rollback_patches`, which does not go through this check. I did not run it on `main`, and left it as it is.

The new cost test had exact limits of the same kind, so it now allows 3 stray statements: 19, 28 and 33, against 40 and 42 for six rows with one read per row. The exact number of authority reads is still asserted.

## Decisions for the owner

- Whether to give the existing count test the same margin; it can fail in CI for an unrelated pull request.
- The decisions of round 1 stand.

## Refused calls

None.

## Not verified

- CI on the new head was not awaited. `pnpm pre-pr` and the typecheck were not repeated; only test files changed besides the merge.
- No run with a real agent.
