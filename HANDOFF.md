# Handoff, round 3: reads of the encryption details

PR #14996, https://github.com/LanternOps/breeze/pull/14996. Main merged first, and again before the push because it had changed device list code (merge commits). Not merged. Earlier handoffs: `handoff/cloud-security-unmeasured`, `-r2`.

## Why CI failed and this machine did not

The filter tested the state inside an `EXISTS` on the report. If the database joins devices and reports in a loop over a sequential scan, it runs the scan's own condition before it matches the device. The condition then runs on every report stored in front of the device's own one, for every device.

So the number of reads hung on two things the test did not fix: the plan, and where the large report lies in the table. Here the default plan used the index, one read. With index scans off and the large report first, the old code reads it 6 times, once per device.

CI's two numbers (51 against 45, then 51 against 44) fit exactly two reads. **Inferred, not seen:** the CI log has no plan, so I cannot show that CI took this one.

Not the cause: the number of rows (6), the count beside the page, `IS DISTINCT FROM`. An OR was a second fault: one read per condition.

## What changed

- The state is a value of the shared filter read that the method and password values already used: once per device, after the device is matched.
- The details are read for the state only where the state word is unread. If the method is tested too, they are read for every device, once: the method needs them.
- The sort uses the same read. It had no fault.
- Tiles: `POST /devices/query/counts` joins a shared read once for all tiles. **This also applies to the OneDrive, OEM, management posture and fleet finding tiles.** Their counts suites pass.

No value changes. The limit of the failing test was not raised.

## Reads of one large report

One read is 9 blocks. State word unread unless noted.

| Statement | Before, default plan | Before, sequential loop | After, both |
|---|---|---|---|
| filter, one condition (count) | 1 | 6 | 1 |
| `notIn` (count) | 2 | 12 | 1 |
| three conditions in an OR (count) | 3 | 3 | 1 |
| state and method (count) | 2 | 7 | 1 |
| sort (page) | 1 | 1 | 1 |
| four state and four method tiles | 8 | 8 | 1 |
| state filter, state word read | 0 | 0 | 0 |
| the eight tiles, state word read | 4 | 4 | 1 (for the method) |

"After" was also 1 with hash joins only and merge joins only. The page adds one read of each of the report's three JSON columns for its rows, as before. A filter in the query and tiles, or a filter and a sort, are still separate reads.

New test: "the encryption state reads the details of a device once per statement, whatever the plan and the order of the reports, and only where the state word is unread". It puts the large report first and forces the sequential loop. On the old code it broke 20 bounds; now none.

## Checks

| Check | Result |
|---|---|
| `deviceListSecurityStatusQueryWork`, ten runs | 11 passed each time |
| Integration `deviceListSecurity*`, `securityUnmeasuredValues` | 38 passed |
| Integration: counts, other projections with a shared read, `deviceListQuery.*`, password and site scope | 128 passed, 1 failed (below) |
| API unit: device list, `routes/devices/query*`, `routes/security`, factor reading, security AI tools | 993 passed |
| API typecheck | source project 0 errors; the 3 changed test files and `filter.test.ts` 0 errors |
| After the second merge: API unit (device list, security); integration (`deviceListSecurity*`, unmeasured values, counts, `deviceListQuery.rls`, software removal); source typecheck | 882 passed; 90 passed; 0 errors |
| `pnpm pre-pr` | 60 passed, 1 failed: the API typecheck, out of memory, left to CI (run before the second merge) |

**The one failure:** `deviceListQuery.rls`, "the page and the total are read with JIT off, under every JIT threshold", went over its 500 ms budget once. That query has no security projection, filter or tiles. The file then passed 3 of 3 runs, and 3 of 3 on the code before this commit. I take it as a slow moment of this machine; the cause is not proven.

**Refused calls:** none.

## Not verified

- CI had not finished when this was written.
- No browser. Web code did not change in this round.

## Decisions for the owner

None new. The open ones from rounds 1 and 2 stand.
