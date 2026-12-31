# Handoff: device questions, wave A3 (security fields for every list)

Branch: `feature/15690-device-questions-on-devices-list/wave-15702`. **No pull request**, as asked; the text for it is below.

## Round 2: the independent review

Verdict: **"merge after fixes"**. The seven facts give the same SQL as `main`, and the restructuring made no cycle.

1. **A missing count of threats**: agreed. Storing is unchanged; the comments, the field's documentation (`packages/shared`), the release note and the pull request text now say that such a report is stored as 0, so "is 0" finds it and the export says "None reported".
2. **An empty account summary**: agreed and fixed. The agent never sends `{}` for "none": every platform sends a list and both counts (`agent/internal/security/status.go:835-840`, `:853-858`, `:906-911`, `agent/internal/security/local_admin_group_probe.go:357-364`). A count that the summary does not give is unknown now, in the one function behind the list, sort, filters, tiles and export (`largestReported` in `securityStatusValues.ts`), with tests for the list, tiles, sort, export and the admin audit page. That page has its own reader, which already read `{}` as not reported.
3. **The sort by recovery key**: agreed. Written at the sort and in the field's documentation, pinned by a test in both directions.
4. **Missing tests**: added. Class All is paged through all fifteen sort keys both ways (23 rows, pages of 10): no device twice, none missing, the order of the whole list. A report without a count of threats goes through the real ingest and is checked in the list, filters, tiles and export.
5. **`isNull` with a value next to it**: agreed, no change. The value is ignored, as for the other fields of the list, and the web itself sends an empty one.
6. **The measurement**: its tables are only in this file; the pull request text names the five fields and that a later wave can store them.

## Read this first: what other waves are built on

**1. The measurement said no for five fields.** `encryptionStatus`, `encryptionMethod`, `passwordPolicyCompliant`,
`localAccounts` and `adminAccounts` were over the limit. As the plan says, they left the shared definition: they are no
facts, they stay filter fields of the `securityStatus` projection, and a request filters by them when it includes it.
Without it the answer is a 400 "Unknown filter field". No group rule can use them.
The family is ready with the other seven: `reported`, `provider`, `antivirusStatus`, `realTimeProtection`,
`firewallEnabled`, `threatsDetected`, `recoveryKeyEscrowed`. All fifteen sort keys and all export columns stay.

**2. What `wave-15708` (web) has to change for that.** Read with `git show`, not run:
- `components/devices/facts/security.tsx`: `securityFilterField()` takes its operators from `deviceFactField(...)`, so it
  gives the five fields an empty operator list. They need their operators in the web, as on `main`.
- `filterLabels` there goes over `DEVICE_FACTS.security.fields`, so the five have no label and no value names in the filter.
- `defaultColumns` and `columns` hold `encryptionStatus` and `passwordPolicyCompliant`. As columns they still work, because the
  page includes the projection; other lists must not offer them as filters.
- That branch changes `encryptionMethod` to an enum in `packages/shared/src/deviceFacts/security.ts`. The entry is gone here, so
  the merge conflicts: take this branch's side.
- Otherwise its types and mocks match the API: null for every report value without a report, `recoveryKeyEscrowed` always a
  boolean, account counts `number | null`, and the words Not reported, Unknown and None reported.
- One difference in words: the export writes the stored word for `antivirusStatus`, `encryptionStatus` and `encryptionMethod`
  (`unknown`, `protected`, in lower case, as today), where the page draws "Unknown".

**3. Class All sorts by every sort key of the family on the server**, also the four that are no facts (`status`, `riskLevel`,
`lastScanAt`, `definitionsUpdatedAt`) and the five of point 1, both ways, network and manual devices last. So the server may say
`classAllSort: true`. But the shared helper `deviceListSortKeyAllowed` (`packages/shared/src/constants/deviceListColumns.ts`, not this
wave's file) allows class All only for the sort key of a fact: it refuses those nine in the web.

**4. No name or text of A1 is missing or wrong.** `DeviceFactFamilyApi.read` has no user in the security family now; OneDrive (A4) needs it.

## The plan, line by line

| Asked | Stands |
|---|---|
| Comparisons move to `deviceFacts/security.ts`; the projection uses the same functions | done |
| `status` and `riskLevel` stay in the projection | done |
| Account counts take "is unknown" | done, as page fields |
| Export: Not reported, Unknown, None reported | done, for the five page fields too |
| `ready/security.ts` on | done |
| The deciding measurement | done: five fields over the limit, see above |
| Account counts of a summary that states none are unknown (round 2) | done |
| A NUL character in a text value is refused | done: 400, "securityStatus.encryptionMethod takes text without a NUL character" |
| Shared definition, compiler and projection take the same operators | done, tested for every field and operator |
| Rows, counts, export and targets for each caller of the rigor table | done |

**Which operators differed before** (addition of today): `isNull` and `isNotNull` of `localAccounts` and `adminAccounts`. The shared
definition had them and the projection refused them. The other ten fields agreed. Now each of the seven facts gives the same
condition with and without the projection, for every operator; the five page fields take their operators with it and are refused without it.

## The measurement

10,000 devices, reports in the shape and size agents send, the list's own code and `evaluateFilterInOrgs`, three runs.
"Answered" means in all three. Controls (no filter; the firewall fact) were answered everywhere.
Some requests of table (a) were near the limit, and such an answer can differ from one run to the next.

(a) Each field alone; "sorted" is a sort by the field itself.

| Field | Rows | Rows, sorted | Tile counts | Export | Targets | Group evaluation |
|---|---|---|---|---|---|---|
| `encryptionStatus` | answered | over the limit | answered | answered | answered | answered |
| `encryptionMethod` | over the limit | over the limit | answered | answered | answered | over the limit |
| `passwordPolicyCompliant` | over the limit | over the limit | answered | answered | over the limit | over the limit |
| `localAccounts` | answered | over the limit | answered | answered | answered | over the limit |
| `adminAccounts` | answered | over the limit | answered | answered | answered | answered |

(b) Each field with any two others, sorted by one of the three, with AND and with OR (20 filters, 60 sorted requests).

| Request | All five fields |
|---|---|
| Rows | over the limit, every request |
| Tile counts | over the limit with AND; 2 of 10 filters answered with OR |
| Export | answered, every request |
| Targets | over the limit, but for 1 of 10 filters with AND and 1 of 10 with OR |
| Group evaluation | over the limit, every filter |

## Today's answers against the new ones

This was the first round. Since round 2 one more answer differs, on purpose: an account count that the summary does not state is unknown, and was 0.

The projection before and after the move, on one set of real rows (all of the projection suite's report shapes, a network and a
manual device), for every field, operator and value, three callers, all sorts, the values, the export and the tiles: 2,909 answers.
Different are only: the account counts' `isNull`/`isNotNull` (a 400 before), the order of the words in the refusals of
`antivirusStatus` and `encryptionStatus`, and the export's words (blank before; 0 threats before).
The last restructuring was compared by its statements: 3,584 rendered conditions, sorts and values, all the same.

## Deviations

1. The five fields above, by the plan's own rule. It is one commit ("five security fields stay page fields of the projection").
2. New file `projections/securityStatusListFields.ts`: the five fields and their shared read. `deviceFacts/security.ts` holds only
   the facts, because the engine loads it, and through the JSON values it also loaded a route file.
3. `providerId`, `antivirusStatus` and `securityRow` moved from `securityStatusValues.ts` to `deviceFacts/security.ts` for the same reason.
   The provider ids now come from the shared definition; a test holds them equal to `providerCatalog`.
4. Tests of A1 that named one of the five fields name other facts now: `deviceFacts.test.ts`, `filterEngine.facts`, `filter`,
   `counts`, `requestRule`, `filterFieldCatalog`, `deviceGroupRuleValues` (with its snapshot), `deviceFactGroupSql`, `deviceFactValues`. Those that prove
   the shared read use OneDrive facts, which have one. If `wave-15698` changes these files again, expect conflicts.
5. This handoff branch has several commits, for the State notes; each changes only `HANDOFF.md` besides merging the work branch.

`deviceFactTestFamily.ts`: its security part is no longer needed for the facts themselves, which are real now. It is not removed: the
file has no part per family, and five suites use it for OneDrive.

## Seen red

- Round 2: "an empty account summary is no count …" failed with 0 and 0 where unknown was wanted. With the lower bound taken out of `largestReported`, its negative count fails too.
  The tests for the threat count, the recovery key order, the paging and the admin audit page passed at once: they pin today's behaviour.
- Before the move: 13 unit cases (no compiler, no read, a blank export cell, `0` for no threats, not the fact's own function).
- With the family switched off: "each fact finds the same devices …", "a fact without its projection reads each report once", both caller cases, each with "Unknown filter field".
- **Not** seen red: "class all sorts by each fact" and "each field tells not reported, unknown and zero apart" (today's behaviour, kept), and "a group's rule
  reads each report once" (it does not depend on the switch).

## Review

Review run: in-session reviewer subagent. One blocker, five nits, no fault in the production code; all fixed:
an old suite still expected a blank firewall cell in the export; one rule with two families that each have a read was no longer tested;
three comments were stale; the two new work cases now also bound key look-ups and require that a condition decides.
The review ran before deviation 2, which my own wider test run asked for; only the independent review of round 2 has read that restructuring.

Round 2, review run: in-session reviewer subagent on the round's diff. No blocker, three nits, all fixed: a negative count without a list was untested,
two file headers did not name the account counts as an exception, and a changed fixture had dropped a case.

## Checks

On the final code of round 2 unless marked. The last merge of `main` (nine commits, no file of this wave) came after them; the API unit and contract row was run again on the merged code and passed, the others were not.

| Check | Result |
|---|---|
| Integration: `deviceListSecurity*` (5 suites), `deviceListOneDrive*`, `deviceFactGroupSql`, `deviceFactValues`, `deviceListExport`, `deviceListTargets`, `deviceListQuery.rls`, `deviceListQueryCounts`, `securityUnmeasuredValues`, `securityPasswordShare` | 15 files, 188 passed |
| Integration: `deviceListSecurityReadings`, `securityUnmeasuredValues` again, after the review's three nits (tests and comments) | 12 passed |
| API unit: all contract tests, `deviceFacts`, `deviceListQuery`, filter engine and catalog, rules, groups, list routes, `routes/security` | 376 files, 11,745 passed, 3 skipped |
| API unit: the 160 files that mock `drizzle-orm` without its real module, `routes/agents` (round 1, before the last restructuring) | 15 files did not load and 3 contract cases failed; fixed, and those files run again: all passed |
| Web unit: catalog parity, refused fields, `components/security` | 70 files, 1,350 passed |
| Shared unit: `deviceFacts`, `constants` | 18 files, 152 passed |
| `integration-suites` registration test (round 1; round 2 adds no suite) | 26 passed, no line needed |
| `pnpm pre-pr` | 62 passed, 1 failed: the API typecheck's test half ran out of memory |
| API typecheck | source half passed; the test files this wave changes passed on their own (4 of them again in round 2); the whole test half is left to CI |

## Not verified

- The API typecheck over all test files, the whole API unit suite, the whole web suite, and every integration suite not named above: left to CI.
- `wave-15708`, `wave-15700` and `wave-15700b` together with this branch: read or not at all, never merged or run.
- A group rule on a security fact through the production registry: groups are closed, and `deviceFactGroupSql` opens them with a mock.
- The measurement after round 2: it ran before the change to the account counts, and was not repeated.
- The measurement on other hardware or on real customer data.
- Nothing was looked at in a browser.

## In a browser

Nothing until W4: the account counts of round 2 change only for a summary that agents do not send. With W4: on Devices, filter by "Firewall is unknown" and "Threats is greater than 0", sort class All by antivirus, and export:
the empty cells say Not reported or Unknown.

## Decisions for the owner

0. **Should `GET /security/password-policy` and the assistant's password policy view also give no count instead of 0?** Both still answer 0 accounts for a
   missing or empty summary (`apps/api/src/routes/security/compliance.ts:299-300`, `apps/api/src/services/aiToolsSecurityCompliance.ts:213`). No page reads those numbers. Not changed: a public answer, in files outside this wave.
1. **Do the five fields get a stored value?** The plan gives that a wave of its own, with a migration. Until then they are filters on the
   security pages only, and no group can be built on them. Recommended: yes, for encryption status and password policy first.
2. **Measure again elsewhere before that?** The specification's first measurement answered several requests that are over the limit here.
   If a second one answers (a) and (b), the five can become facts again: their compilers are unchanged.
3. The export writes stored words in lower case for three fields (`unknown`, `protected`). Kept as today; say if it should match the page.

One private note for the orchestrator: the cost of the five fields, `apps/api/src/services/deviceListQuery/projections/securityStatusListFields.ts`.

## Release note

The device list API (`POST /devices/query`) can filter by antivirus, firewall, threat and recovery key facts without naming a projection.
Encryption and password policy filters still need `include: securityStatus`. A report without a count of threats counts as 0 threats, and the export writes 0 as "None reported".
On the Password policy page, a device whose report states no account count shows no count instead of 0.

(The plan's sentence also names encryption and password policy; after the measurement that would be wrong.)

## Pull request text

Title: `feat(api): security fields for every device list`

> **What.** Seven security fields filter every device list without `include: securityStatus`: security report, antivirus, antivirus
> status, real-time protection, firewall, threats and recovery key. Each is compiled in one place
> (`services/deviceFacts/security.ts`), and the `securityStatus` projection uses the same functions.
>
> - A device without a report, a report without the value, and 0 are three answers, except for threats: a report without a count is stored
>   as 0, so "is 0" finds it and the export says "None reported". How reports are stored does not change here.
> - The export says "Not reported" and "Unknown" for the two empty answers.
> - Local and admin account counts take "is unknown" and "is known", with the projection. A summary that states no count, such as an empty one, is unknown; it was 0.
> - A sort by recovery key does not put devices without a report last, for the key is not read from the report.
> - A text value with a NUL character is refused with a message that names the field.
> - Rows, tile counts, export and "all matching" give each caller the devices of its own organizations and sites.
>
> **Five fields stay with the projection:** encryption status, encryption method, password policy, local accounts and admin accounts. They are not in the
> shared definition; a request filters by them when it includes `securityStatus`. A later wave can store their values and make them facts.
>
> No migration, setting, permission or flag. Group rules stay closed.
>
> **Tests that changed because the five fields are no facts:** the shared definition's, the engine's, the list's and the rules' tests name other facts.
>
> **Evidence.** Integration, the security, OneDrive, export, targets, counts, row security and group suites: 15 files, 188 passed. API unit with all
> contract tests: 376 files, 11,745 passed, 3 skipped. Web: 70 files, 1,350 passed. Shared: 18 files, 152 passed. `pnpm pre-pr`: all but the API
> typecheck's test half, which ran out of memory; the source half and the test files changed here passed.
>
> **Not verified.** The API typecheck over all test files, the whole API and web unit suites and the other integration suites (CI); the web wave on top
> of this branch; nothing was looked at in a browser, as only an account count that no agent leaves out changes on a page before the web wave.
>
> Review run: in-session reviewer subagent.
>
> Refs #14971, #14969, #14998, #15038
>
> 🤖 Generated with [Claude Code](https://claude.com/claude-code)
