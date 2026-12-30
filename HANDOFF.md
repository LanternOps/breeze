# Wave A1 (#15698), handoff

Branch `feature/15690-device-questions-on-devices-list/wave-15698`. **No pull request was opened**, as the brief asks; the text is under "Pull request text".

## Read first

1. **For A4: the plan and today's code disagree on one field.** The contract says "is not" on a yes/no fact also finds a device that reported without the value. For `onedrive.kfmProtected` today's compiler does not find it. Nothing was changed. The assistant's words follow today's behaviour, and an integration test pins it. If A4 changes the compiler, it also changes `leavesOutUnknown` in `deviceGroupRuleValues.ts` and that test.
2. **For A3 and A4: a trap in the imports.** `projections/securityStatusValues.ts`, `projections/securityStatus.ts` and `projections/onedrive.ts` still import from `filterEngine`. The engine now imports `deviceFacts`. Before a file of `deviceFacts/` imports one of them, point them at `services/filterSqlBase.ts` (`FilterValueError`, `jsTrimSql`, `countValue` are there). `filterEngine.imports.test.ts` loads the modules in every order, without mocks.
3. **For A6 and a step back from N+1 to N:** see "Decisions for the owner", 1.

No name or text of A0 was missing or wrong.

## What the plan asked for

| Step | State |
|---|---|
| 1. Import circle: `filterSqlBase.ts` with `FilterValueError`, `jsTrimSql`, `countValue`; re-exports | done |
| 2. Catalog knows ready facts; the literal `FILTER_FIELDS` is untouched | done |
| 3. Engine: one read per family and device, plain AND conditions outside, one shared wrapping function | done |
| 4. Every fact refused for execution targets | done |
| 5. Closed gate and value check for new rules, one test per caller | done |
| 6. The assistant's words | done |
| 7. List filter and counts take a fact without its projection | done |
| Integration suite: each reader of the rule SQL, and the caller table of "Rigor" | done |

## Deviations

- The closed gate is in `validateFilter` (off for a list's condition), not only in `checkRequestRule`. A static group's stored rule is checked with `validateFilter` directly when the group becomes dynamic, so the gate covers that too without a change to `deviceGroupSave.ts`.
- Facts whose "is not" leaves out a report without the value (the numbers that can be unknown, and `kfmProtected`) have a longer note than the plan's text: "a device that sent no report, or a report without this value, does not match". The plan's sentence would be wrong for them.
- `deviceStats` compiles only the typed fleet filter, which cannot name a fact. It is tested with a rule without one. A flow compiles no fact rule either: such a group is refused, or runs on the devices a person admitted. Both answers are tested.
- Files outside the list of the wave: `services/deviceFactTestFamily.ts` (tests only: compiles facts through today's projections until a family is ready), and tests.
- The test family is these projections, not three invented fields.
- `.github/scripts/integration-suites.txt`: four source lines for the `device` suite. A repository test asks for them, because the new suite imports the routes and services that take or read a rule.

## Review

Review run: in-session reviewer subagent. It read the diff and ran nothing. It found no change for rules of today and no way for a fact to select devices to run something on.

| Finding | Result |
|---|---|
| An organization group whose stored rule holds a fact cannot be renamed while groups are closed | not changed, `deviceGroupSave.ts` is not a file of this wave; decision 1 |
| The assistant's words for `kfmProtected` "is not" were wrong | fixed, with a test on real data |
| A new static group stores a rule with a fact while groups are closed; it has no effect, and making the group dynamic is refused | not changed, as for every other invalid rule today; decision 2 |
| The API key test used a key that does not exist | fixed: a live key, exact status |
| No test of `/devices/query/targets` with a fact | added |
| No test of the import order without mocks | added |
| Suspected: a NUL character in `encryptionMethod` passes the value check and Postgres refuses it in a rule preview | for A3, which owns that compiler |

## Seen red

- Catalog and engine: 11 failed, 2 passed before the change ("Unknown device field").
- Rule gate, words and the list's value check: 24 failed before the change.
- List filter and counts, run against the earlier engine, catalog and list filter: 6 failed, 102 passed.
- Integration, with the facts taken out of the execution denylist: 6 failed, 9 passed.
- Integration, with the closed gate taken out: 6 failed, 9 passed (groups, partner groups, saved filters, targets, alert list, assistant).
- The table of existing rules was recorded on the unmodified engine first, and its snapshot has not changed since. A larger local table, with the SQL of the two projections, was compared too and is not committed, because A3 and A4 move that SQL.

## Browser

Nothing to see: no family is ready.

## Release note

None.

## Decisions for the owner

1. **Renaming a group with a fact rule on a server where groups are closed** (a step back from N+1 to N, or a rollout with both). The form sends the rule with every save. A partner-wide group and a saved filter keep an unchanged rule; an organization group's save checks it as new and answers 400 with the clear message. The rule still evaluates. Recommendation: a small change in `deviceGroupSave.ts` with A6. Default taken: unchanged.
2. **A static group may store a rule with a fact while groups are closed.** It has no effect. Default taken: unchanged.

## Checks

| Check | Result |
|---|---|
| Unit, API: `filterEngine`, `filterFieldCatalog`, `requestRule`, `deviceGroupRule*`, `deviceListQuery`, `deviceFacts`, `executionTargetGating`, `flows/fleet*`, `deviceStats`, routes `filters`, `groups`, `devices/query*`, `devices/groups`, `agents/mtls` | 66 files, 2176 passed, 1 todo (before the review fixes) |
| `filterEngine*`, `deviceGroupRule*` after the fixes | 788 passed, 1 failed: the new import-order test met the default time limit. With a limit of its own: 6 passed, three runs |
| Integration `deviceFactGroupSql` (final) | 17 passed |
| Integration `deviceFact*` after the merge of `main` | 2 files, 20 passed |
| Integration `groupMembership.parity`, `deviceGroupSavePath`, `partnerDeviceGroupEvaluation`, `dynamicGroupMembershipMaterialization`, `filterRuleAsSent`, `targetFilterAsSent`, `flowFleetFilterParity`, `deviceListAdmissionProjection`, `deviceListQueryCounts`, `contractDeviceGroups`, `deviceListSecurityStatusProjection` | 11 files, 110 passed (before the review fixes) |
| Contract tests, `npx vitest run contract` | 292 files, 9651 passed, 3 skipped (before the review fixes) |
| Web `filterFields.apiParity`, `executionRefusedFields` | 2 files, 8 passed |
| `pnpm pre-pr` | 60 passed, **2 failed**: `integration-suites.test.mjs`, fixed since (26 passed); and the API typecheck, below |

**The API typecheck did not finish.** Its first half (all sources) ended without an error. Its second half (all API tests) was stopped for lack of memory. In its place the nine unit and integration test files of this wave that are new or changed were checked alone against the sources: one error found and fixed, then none. `pre-pr` was not run again as a whole after the fixes.

## Not verified

- The typecheck of the other API tests: left to CI.
- The whole unit suites of the API and the web, and the other integration suites: left to CI.
- Facts compiled by a family's own compilers: none exists before A3 and A4.
- Nothing was opened in a browser.

## Refused calls

None.

## Pull request text

Title: `feat(api): the filter engine, rules and groups know device facts`

---

## Summary

- A device fact of a ready family is a normal field of the filter engine, the rule check and the device list. A rule reads each family once per device, and plain conditions beside it stay where an index serves them.
- No new rule may hold a fact until groups open (`services/deviceFacts/open.ts`): group saves, saved filters and previews, inline targets, the assistant's group tool and the alert list answer "Groups cannot use '<label>' yet. Remove it to save this filter." A stored rule still evaluates. A device list may filter by a fact.
- A fact never selects devices to run something on.

No family is ready yet, so nothing changes for a user. Rules without a fact give the same SQL as before: a table of every operator of every field, AND, OR and nested, with and without a site, was recorded on the engine before the change and is unchanged.

Files outside the plan's list: a test helper, tests, and four lines in `.github/scripts/integration-suites.txt` that a repository test asks for.

## Linked Issues

Refs #14971, Refs #14969, Refs #14998, Refs #15038 (wave #15698 of #15690). Needs #15734 first.

## Merge Danger

**Door:** two-way

**Blast radius:** every rule and device list filter

## Type of Change

- [x] New feature

## Testing

- Unit: 66 files, 2176 passed. Contract: 292 files, 9651 passed. Web parity: 8 passed.
- Integration on real Postgres: `deviceFactGroupSql` 17 passed (each reader of a rule's SQL gives the same devices; the caller table; the closed state per caller); 11 existing suites, 110 passed.
- Seen red: the new unit tests before the change; the integration suite with the execution denylist taken out (6 failed) and with the closed gate taken out (6 failed).
- Review run: in-session reviewer subagent.

**Not verified:** the typecheck of all API tests did not finish locally for lack of memory (the sources and this wave's tests are clean); the full unit and integration suites are left to CI.

## Release note

None.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
