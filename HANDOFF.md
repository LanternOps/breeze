# Handoff: plan wave A4 (OneDrive fields for every list, and announcing)

Branch: `feature/15690-device-questions-on-devices-list/wave-15704`. Pull request: none (not opened, as asked).

## Read first

1. **No name or type of the contract had to change**, and nothing in `main` or `wave-15698` was missing or wrong.
2. **Measurement: several tiles counted in one request can be over the limit.** Each of the ten facts alone was answered in all
   three runs. A request that counts four or eight OneDrive tiles at once was over the limit in some runs, for no fact in
   particular. The same requests against the code before this wave were over the limit as often. No fact was therefore taken out
   of the shared definition. See "The measurement" and the first decision for the owner.
3. **An existing filter finds more devices.** "Known Folder Move protected, is not yes" on the OneDrive page now also finds a
   device that reported without that value, as the contract asks. A saved link, its count, its export and "all matching" follow.
   The page's own "not protected" quick filter is "is no" and finds what it found.
4. **Differences from the OneDrive web wave (`wave-15710`)**, whose types and mocks otherwise match:
   - Its "this page" export writes a blank for a value that was not reported or is unknown; the server's export writes
     "Not reported" and "Unknown".
   - Its mock row 4 is a device that reported, with no value for sign-in, Files On-Demand and the report time. The server never
     sends that: those three always have a value once a device reported.
   - On `main`, two comments in `apps/web/src/components/onedrive/` (`onedriveDeviceList.test.ts`, the note above the
     operators, and `onedriveDeviceList.tsx`, at the filter fields) say the server takes only the older operators. It now also
     takes "is unknown" and "is known" on folder protection and the five counts. Not changed here (web is not this wave's).

## What the plan asked for

| Step | State |
|---|---|
| 1. Compile functions and shared read in `services/deviceFacts/onedrive.ts`; `kfmProtected` and the five counts take "is unknown" | done |
| 2. Heartbeat: lock, read, write, read, announce after commit; the reinstall clean-up announces every fact | done |
| 3. `lastReportedAt` announced only with a first report | done |
| 4. `exportEmpty`; `ready/onedrive.ts` on | done |
| 5. Measurement | done, result below |
| `kfmProtected` "is not": `leavesOutUnknown` and the pin of A1's integration test | done |
| `kfmShare` as a sort key, class All included | kept, tested both ways |

### Operators that differed before (asked for by the review of A1)

`kfmProtected`, `kfmFolders`, `kfmRedirected`, `mountedCount`, `entitledCount` and `driftCount`: the shared definition gave them
`isNull` and `isNotNull`, the projection refused both. The other four fields already agreed. Now the definition, the compiler and
the projection take exactly the same operators, tested for all ten fields and 24 operators, with and without the projection.

### Before and after the move, on real rows

All fields, operators and sorts were asked through the list before and after (290 answers, devices without a report, with unknown
values and with 0 included). 261 are identical. The other 29:

- 4: `kfmProtected` "is not", which now finds the devices that reported without the value;
- 24: "is unknown" and "is known" on the six fields above, refused before;
- 1: the export, which writes "Not reported" or "Unknown" where it left a blank.

## Deviations

- The announcing tests are in a new file, `routes/agents/heartbeat.onedriveFacts.test.ts`, not in `heartbeat.test.ts`: it uses
  the shared harness, which that file does not.
- Two integration files beyond the plan: `heartbeatOneDriveFacts` (the whole chain, two reports at once, a refused write, a
  reinstall undone and committed) and one case in `agentHotPathQueryBudget` (what an unchanged OneDrive state adds to a heartbeat).
  **The plan gives that last file to A5**; the case is a block of its own, so a merge should be simple.
- `services/deviceFacts/onedrive.ts` exports more than the family: the row values, the read used by the projection and by the
  heartbeat, and `announcedOnedriveFacts`. So the heartbeat loads neither the projections nor the engine.
- Outside the wave's files, because a repo test asked: `__tests__/processLocalState.registry.ts` (one line for the memo of the
  shared read) and `projections/software.test.ts` ("no projection filter field shadows a catalog field" now lets a ready fact be
  in both, with the very same compiler). **A3 meets the same test**; the new form covers its family too.
- `deviceListOneDriveProjection.integration.test.ts`: three old expectations follow the contract (fields without the projection,
  and "is not" on folder protection).

## The measurement

10,000 devices with state rows, through the list's own routes and `evaluateFilterInOrgs`, three runs.

| Asked | Rows | Tile counts | Export | Targets | Group evaluation |
|---|---|---|---|---|---|
| each of the ten facts alone | answered, answered, answered | answered, answered, answered (its own tile and the total) | answered, answered, answered | answered, answered, answered | answered, answered, answered |
| "is unknown" on each of the seven facts that take it | answered, answered, answered | answered, answered, answered | answered, answered, answered | answered, answered, answered | answered, answered, answered |
| all counts together (18 conditions), sorted, every one must hold | answered, answered, answered | answered, answered, answered | answered, answered, answered | answered, answered, answered | answered, answered, answered |
| all counts together (18 conditions), sorted, any may hold | answered, answered, answered | answered, answered, answered | answered, answered, answered | answered, answered, answered | answered, answered, answered |

In the first row the tile request is the fact's own tile and the total; in the other three it is seven OneDrive tiles and the total.

Tile counts of several facts in one request, over eleven base filters (the ten facts and one plain field), three runs each:

| Tiles in one request | This wave, over the limit | Code before this wave, over the limit |
|---|---|---|
| one, and the total | 0 of 33 | 0 of 33 |
| the page's three, and the total | 2 of 33 | 2 of 33 |
| seven, and the total | 3 of 33 | 5 of 33 |

A first full measurement ran while other commands did; one request of seven tiles was over the limit in it. In the full
measurement repeated with nothing beside it two such requests were, both in its first run (base filters `kfmRedirected` and
`entitledCount`). The base filter differed each time. The table compares the two
versions of the code; it does not say how production behaves.

## Decisions for the owner

1. **Several tiles at once near the limit.** Kept as it is, because it is so before this wave too, no fact alone is over the
   limit, and taking a fact out of the shared definition would leave the page's request unchanged. The alternative is a change to
   how tile counts are read, in a wave of its own. Recommended: look at it before A6 raises the limits.
2. **The release note** says nothing of point 3 under "Read first". A second sentence is proposed below.

## `deviceFactTestFamily.ts`

It has no part of its own for OneDrive: it finds every family through the projections. So nothing was removed. OneDrive does not
need it any more; once the security family is ready too, the file and the mocks of `deviceFacts` in the suites that use it can go.
Its header ("before a family has its own compilers") is then out of date; it belongs to A1.

## Security

No private note for the orchestrator.

## Look at in a browser

Nothing new to see until W6. Worth two minutes on the OneDrive page: the tiles, each quick filter, each sort both ways, and an
export of all rows, which must show "Not reported" for a device without a report and "Unknown" for a value that was left out.

## Release note

The device list API can filter by OneDrive facts without naming a projection.

Proposed second sentence: On the OneDrive page, "Known Folder Move protected is not yes" now also finds devices that reported
without that value, and an export writes "Not reported" or "Unknown" in place of a blank.

## Review

Review run: in-session reviewer subagent. No fault in the queries, the locks or the announcing. Fixed: no budget test sent a
OneDrive state (added, pinned), and a comment that claimed too much for two first reports at once. Reported above: the wider "is
not", the outdated web comments, the header of `deviceFactTestFamily.ts`. Not acted on: a paragraph of a finished plan document
(`docs/superpowers/plans/web-ui/2026-12-11-shared-list-component.md`) that describes the older answers.

## Checks

| Check | Result |
|---|---|
| Unit, the wave's suites (`deviceFacts`, `deviceListQuery`, `routes/agents/heartbeat`, `deviceInstallBoundary`, `filterEngine`, `filterFieldCatalog`, `requestRule`, `deviceGroupRule`, `routes/filters`, `deviceGroupJobs`, `processLocal`) | 68 files, 2,239 passed |
| Unit, shared (`deviceFacts`, `deviceListColumns`) | 2 files, 19 passed |
| All contract tests (`vitest run contract`) | 292 files: 9,650 passed, 3 skipped, 1 failed (the memo not yet in the registry); that suite passes since the fix |
| Integration, after the last merge: `deviceListOneDrive*`, `heartbeat*`, `deviceFact*`, `agentHotPathQueryBudget`, `deviceListQuery.rls`, `deviceListQueryCounts`, `deviceListExport`, `deviceListTargets`, `installBoundary*`, `onedrive-helper*`, `deviceReattachProtocol`, `hardwareReportGroup` | 19 files, 321 passed, 1 skipped |
| `.github/scripts/integration-suites.test.mjs` | 26 passed |
| `pnpm pre-pr` | 62 passed, 1 failed: the API typecheck (three type errors, fixed since; then out of memory) |
| API typecheck, source half (`tsconfig.src.json`) | passed |
| API typecheck, test half (`tsconfig.tests.json`) | **not passed: out of memory**, also when run alone |
| The same typecheck over the test files this wave changed and those that use the shared harness (79 files) | passed; it reports the error again when one of the three types is taken out |

### Seen red

- Before the code: 11 unit tests of the facts and the projection (no compilers, no export words, "is unknown" refused); 5
  heartbeat tests and 1 reinstall test (nothing locked, read or announced).
- The wording snapshot of `deviceGroupRuleValues`, and four expectations of the older integration suites.
- By breaking the finished code: without the row lock, "a report that waited for another" fails; with "is unknown" not asking for a
  report, two of the fact suite fail; without the pin to the device's organization and without the export words, two fail.
- The API typecheck: three mocks of the heartbeat harness needed a written type. Fixed.
- After the code, by repo tests: the two named under "Deviations", and the new budget pin, whose first count was one too high.

## Not verified

- **The API's test-file typecheck as a whole**: it ran out of memory each time. CI must answer it. What passed is in "Checks".
- `pnpm pre-pr` was not run again after the last fix (types of three mocks) and the last merge (which changed no file).
- No browser and no real agent.
- The time sweep for rules on `lastReportedAt` was not run; it is why that fact is not announced with every report.
- Left to CI: the rest of the API unit suite, the web, portal and agent suites, and the other integration suites.
- The merge with A3 and A5 was not tried. A3 may meet `projections/software.test.ts` and the header of
  `deviceFactGroupSql.integration.test.ts`; A5 may meet `agentHotPathQueryBudget`.

## Refused calls

None that mattered to the work.

## Pull request text

**Title:** feat(api): OneDrive facts on every device list, and announced to device groups (#15690, wave A4)

### Summary

- The ten OneDrive facts filter on every device list, in rows, tile counts, export and "all matching", without
  `include: onedrive`. The page's projection uses the same compile functions and the same read.
- Folder protection and the five counts take "is unknown" and "is known". "Not reported", "unknown" and 0 stay three answers;
  the export writes the first two in words.
- "Is not" on folder protection also finds a device that reported without the value, as for every other yes/no fact.
- A heartbeat whose OneDrive state changes a fact asks for the groups that use it to be worked out again, after the commit. An
  unchanged state asks for nothing. A reinstall that removes the state announces every OneDrive fact.

### Linked Issues

Refs #14971, #14969, #14998, #15038

### Merge Danger

Medium. The heartbeat's OneDrive block makes three more statements when a state is sent (one lock, two reads), pinned by a test;
its transaction count is unchanged. No migration, no new table or column, no new setting.

### Type of Change

- [x] New feature (non-breaking change that adds functionality)

### Testing

- Unit: the wave's API suites, 68 files, 2,239 passed; shared, 19 passed.
- Contract tests: 292 files, 9,650 passed, 3 skipped; the one failure (a registry line) is fixed and its suite passes.
- Integration: 19 files, 321 passed, 1 skipped, among them two new suites on real rows.
- `pnpm pre-pr`: 62 of 63. The API typecheck did not finish for lack of memory; its source half passes, and so do 79 test
  files: those changed here and those that use the shared harnesses.

Not verified: the typecheck of all API test files at once (left to CI), a browser, a real agent, the merge with waves A3 and A5.

### Release note

The device list API can filter by OneDrive facts without naming a projection.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MicGN6kNZDohTdpXse
