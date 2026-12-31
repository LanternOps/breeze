# Handoff: wave A3, what a list removes by itself counts the denials

PR: none, as the brief asks. Finished text below under "Pull request text".
Branch: `feature/15430-software-approve-and-deny/wave-15433`, head `4ac722118b`, from wave 15432 (`d2feda06a1` merged in).
Compare with `d2feda06a1`: 18 files, 865 lines added, 80 removed.

## Contract

No fixed name, type or text was changed. For the other waves:

- New export in `softwarePolicyRemovalArming.ts`: `uninstallsUnnamedSoftware(state)`, true for an active, enforced allowlist with automatic uninstall that does not allow unknown software.
- `rulesArmedForRemoval(state)` returns the armed `software` rules of a blocklist and the armed `denied` rules of an allowlist.
- `protectedAutoRemoveRefusal(rules, lists?)` has an optional second parameter: the lists to judge. Default: all three.
- `removalRuleKey` is gone; `softwareRuleIdentity` replaces it.
- A10: a Deny asks for `devices.execute` and MFA when the list may not have removed the title before. On a strict allowlist that removes by itself, a Deny of a title that nothing allowed asks for neither, because the list removes that title already (spec 4.4). A test there that expects "every Deny on an armed allowlist asks" needs an open list, or a title that was allowed.

## What the plan asked for

1. Definition, the table of states: done (32 states and the two named cases).
2. More than before: done, every named case. Also a generated comparison with the workers' own rule match.
3. Taking away cancels: done, unit and with real commands through the route and both tools.
4. Through each door: done for the route, both tools and the link and assignment of a configuration policy.
5. Only denials, and Breeze Agent in `denied`: done.

## Deviations

- The plan's `configPolicyAutomaticUninstall.ts` is now `configPolicyAutomaticSoftwareChange.ts`. It hands the whole policy to the arming file, so only its test changed.
- `emptyAllowlistRefusal` needed no change of its logic: it reads `software` only, so a list with only denials was refused already. Its test was green from the start.
- The first denial cannot arrive through a save in this release (`SOFTWARE_ANSWER_NOT_STORABLE` comes first). "After the denial" is therefore tested at the doors on stored rows, and "the denial itself" on the check that the inventory writes and the assistant share.
- `disarmsRemoval` may answer true where nothing is cancelled in the end. `disarmedUninstallNames` decides which titles, and keeps those that a strict list still removes.
- A blocklist that becomes a strict allowlist in one save cancels as it did, also for a title the new list would remove. The next pass decides again.
- On an allowlist, the cancel reads rule names without blanks around them, as the workers do.
- Two comments (`routes/softwarePolicies.ts`, `softwarePolicyAuthorization.ts`) now name the denied titles.
- `softwareRuleReaders.contract.test.ts` asked for changed entries for the arming file and the configuration policy file, and a new one for the cancel file.

## A policy without `approved` and `denied`

- Recorded table: `softwarePolicyRemovalArming.unchanged.test.ts` and its fixture. The answers were recorded with the old functions before any source changed: 80 stored states and a new policy, each against 80 saved states.
- Beside it, once and not committed: 400,000 generated pairs, old functions against new. No difference. This ran before `d2feda06a1` was merged.
- That merge folds rule names as the matcher does, so a few special letters now count as different names on a blocklist too. This comes from wave 15432.
- The existing tests of every door are green. In the route's suite only the mocked rule normalizer changed: it now passes `denied` on.

## Review

Review run: in-session reviewer subagent. No case found in which the check misses a title that is newly removed.

- Fixed: the cancel compared rule names with blanks around them (test first, seen red); a comment that promised more than the vendor-blind cancel does; one comment in the route.
- Not changed: the text of the refusal (see "Decisions for the owner").
- Noted: the integration case "Clear on a list with a denied title" is a guard. It is green on the old functions too.

The reviewer read the state before the merge of `d2feda06a1` and before the fixes above.

## Checks, on the merged state

| Check | Result |
|---|---|
| API: software policy, inventory, keep removing, both tools, workers, readers | 74 files, 1842 passed |
| API, all contract tests | 293 files, 9668 passed, 3 skipped |
| Integration: `softwarePolic*`, `softwareKeepRemoving*`, `softwareInventory*`, `aiToolsPolicyWritesScope` | 20 files, 212 passed |
| `pnpm pre-pr` | 62 passed, 1 failed: the API typecheck ran out of memory in its test half |
| API typecheck: source half; the 11 changed test files alone | no errors in either |

The scope proof (the three saves leave other organizations' and the partner's rows as they were; a site-limited person is refused) is wave 15432's suite, run again here.

Seen red:

- 29 unit tests before the change.
- 23 door tests with the old functions. One of them ("adds an allow rule", route) was red because of a mistake in the test, since corrected. Two other route cases ("keeps removing a denied title", Breeze Agent) could not pass at that time either, because the mocked normalizer dropped `denied`; it passes it on now, and they were not run again on the old functions.
- The Breeze Agent case of both tools until the tools were changed.
- 7 integration tests with the old functions.
- The blanks case before its fix.

## Refused calls

None.

## Not verified

- The full API typecheck of the test files, the whole API and web unit suites and the other integration suites. Left to CI, which has not run on this branch.
- Nothing was looked at in a browser.

## What a person should look at in a browser

Nothing new is visible. To see the check, on a local stack:

1. Create an allowlist that allows unknown software, with enforcement on and automatic uninstall off.
2. In the database, add `"denied": [{"name": "Example Toolbar"}]` to its rules.
3. As a person with `devices.write` and without `devices.execute`, turn automatic uninstall on. The save is refused with the text about `devices.execute`.
4. As a person with both and MFA, the same save works.
5. As the first person, rename the list. The save works.

## Decisions for the owner

- The refusal text of `ARM_REMOVE_EXECUTE_DENIED` speaks of a blocklist rule and of what an allowlist does not name. It does not mention denied titles. Taken: unchanged, because a policy without the arrays must answer as before. Suggested for A10 or W5, with the other words.

One private note for the orchestrator: `apps/api/src/services/softwarePolicyRemovalArming.ts`, together with the waiting time of wave A5.

## Release note

None: no list has denials yet.

## Pull request text

Title: `feat(software): what a list removes by itself counts its denied titles`

```markdown
## Summary

An allowlist can hold denied titles beside its allowed ones (#15432). This wave counts them in the one definition of what a software policy removes by itself.

- **What is removed.** An active, enforced allowlist removes its denied titles when automatic uninstall is on for the policy, or when the denied title has "keep removing". This also holds for a list that allows unknown software.
- **What a save asks for.** A save needs `devices.execute` and MFA when the policy may then remove a title that it did not remove before, or has a shorter waiting time. An agent or a flow run is refused. The same is asked when a configuration policy puts such a list into force.
- **What a save cancels.** A title that leaves `denied` loses its automatic uninstalls that are not sent yet, unless the list still removes it because nothing allows it.
- "Keep removing" on a denied Breeze Agent is refused. So is a strict allowlist that holds only denials and has automatic uninstall on.

A policy without `approved` and `denied` keeps its answers. A recorded table holds that.

No path adds a denial yet, so nothing changes for a person in this release.

## Linked Issues

Closes #15433

Refs #15430

## Merge Danger

**Door:** two-way. No migration; no stored row changes shape.

**Blast radius:** saving, linking and assigning software policies

## Type of Change

- [ ] Bug fix
- [x] New feature
- [ ] Refactor (no behavior change)
- [ ] Documentation
- [ ] CI / build / tooling
- [ ] Other

## Testing

- [ ] Existing tests pass (`pnpm test` / `make test`): the suites below; the rest is left to CI
- [x] Added new tests
- [ ] Manual testing

| Check | Result |
|---|---|
| API: software policy, inventory, keep removing, both assistant tools, workers, readers | 74 files, 1842 passed |
| `cd apps/api && npx vitest run contract` | 293 files, 9668 passed, 3 skipped |
| Integration: `softwarePolic*`, `softwareKeepRemoving*`, `softwareInventory*`, `aiToolsPolicyWritesScope` | 20 files, 212 passed |
| `pnpm pre-pr` | 62 passed, 1 failed: the API typecheck ran out of memory in its test half |
| API typecheck: source half; the 11 changed test files alone | no errors in either |

The tests of new behaviour were seen red first. The cases that expect "needs neither" or an existing refusal are guards and were green from the start.

`softwareRuleReaders.contract.test.ts` changed because it lists every file that reads the rules.

### Not verified

- The full API typecheck of the test files, the whole API and web unit suites, and the other integration suites: left to CI.
- Nothing was looked at in a browser.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included

🤖 Generated with [Claude Code](https://claude.com/claude-code)
```
