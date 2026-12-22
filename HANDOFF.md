# Handoff, second round: discovery, network monitoring and printers

**PR:** #15036, https://github.com/LanternOps/breeze/pull/15036 (branch `fix/monitoring-discovery-true-states`, base `main`)

`main` had not moved at the start of the round. It moved before the last push and was merged then (merge commit; one conflict, in the release notes, both sides kept).

## Verdict per point

| Point | Verdict |
|---|---|
| 1. Stored secrets with SNMP off | The finding was right and is fixed. The section follows what was stored when the form was opened and stays open while the edit scans new addresses. "Remove" is now a state of its own: a field opened with "Replace" and left empty holds the save at that field. When its section is out of sight again, the stored value is kept. |
| 2. A login without a community | Right and fixed. The save is held at the community field. |
| 3. Size of a subnet | Right and fixed. Only lines that are not stored are checked. The size limit applies without deep scan only, as in the route. |
| 4. v2c to v3 | Done. The stored communities are removed on save, the form says so before, and "Keep them as well" keeps them. The release note says the same. This replaces point 5 of the decisions in the first handoff (see below). |
| 5. Two people | Done. `updatedAt` is optional in the PATCH; 409 `PROFILE_CHANGED` comes from the locked row, before anything is written. The page reads the profile again, shows it and says that the changes were not saved. |
| 6. v3 without a privacy passphrase | Right and fixed, for a new profile and for an edit of the login. |
| 7. Printers, cancelled history | Right and fixed: savepoint, catch outside of it, printers with `supplyHistoryTruncated: true`. Only the statement timeout is caught; any other failure still fails the request. Measured, see below. |
| 8. Delete of a template in use | Right and fixed: 409 `TEMPLATE_IN_USE`. The foreign key decides, so a device added a moment before counts as well. The page shows the text in the reader's language and reads the usage again. |

**Correction of point 5 in the first handoff ("Decisions for the owner"):** from SNMPv3 to v2c drops the v3 login, as before. From v2c to v3 **removes** the stored communities on save, unless the person chooses "Keep them as well".

## The history statement at the new limit

999,936 daily rows (504 printers, 64 supplies each, 31 days), test database, tables analyzed, one organization.

- Time of the statement: 4.2 s and 4.3 s in two runs, and 4.3 s with the plan recorded. The request limit is 60 s by default.
- Plan, from the inside out:
  1. Bitmap index scan on the primary key of the daily readings, then a parallel bitmap heap scan (2 workers): 999,936 rows.
  2. Hash join with the ranked supply slots (sequential scan of 32,256 supplies, sort in memory, window for the rank).
  3. Limit, then a sort by printer, supply and date: external merge, about 48 MB on disk.
  4. Three window steps (rise, number of rows, last replacement), the second one with temporary files.
  5. Incremental sort (presorted by printer and supply), then the group aggregate: 32,256 rows, one per supply.

The answer had `supplyHistoryTruncated: false` and all estimates. The measuring test is not in the branch.

## Checks

| Check (second round, on the tip of the branch unless said otherwise) | Result |
|---|---|
| Web: discovery, monitoring, monitors, SNMP, network device folder and record, `shared/states`, `pageFilterFieldLabels`, locales, all guards of `src/lib/__tests__` | 2563 passed, 1 todo (155 files) |
| Web: discovery page and form, again after the last commit (one more test) | 132 passed |
| API integration: printers, discovery, discovered assets, monitoring assets, network monitors, SNMP | 233 passed (24 files) |
| API contract tests (`vitest run contract`) | 9464 passed, 3 skipped (284 files) |
| API unit: files that match discover, monitoring, monitors, snmp, printer | 2510 passed, 1 failed (165 files). The failure is `services/llm/__scripts__/discovery-report.test.ts`, which this branch does not touch: it makes a folder unreadable with `chmod`, and that has no effect for the root user these checks ran as |
| `pnpm pre-pr` | 59 passed, 1 failed: the typecheck of `@breeze/api`, whose half for the test code ran out of memory. It is left to CI. The web and shared typechecks and both ESLint runs pass |
| `tsc`, API runtime code and the API test files changed here | 0 errors |
| Web, after `main` was merged: the suites of the first line and all of `components/shared` | 3442 passed, 1 todo, 1 failed (221 files): a new test read the form one draw too early. The test now waits, and its file passed three times in a row (39 tests) |
| Web typecheck, after `main` was merged | 0 errors |

The API contract and integration suites ran before the last merge of `main`. After it, the API unit suites of discovery, SNMP, monitoring and printers ran again: 375 passed (17 files).

## Seen red

- Point 1: 9 web tests. Point 2: 7. Point 3: 4. Point 4: 3. Point 5: 4 web and 2 API unit tests. Point 6: 4. Point 7: 1 integration test, with a real statement timeout. Point 8: 1 integration and 1 web test.
- Found while reading the diff again: a community typed on v2c was still sent after a change to v3, where its field is hidden. Fixed, 1 test, seen red.
- Not seen red: the integration test for two people (first run after the change; the unit test of the same rule was red), and the tests that say when a save is not held.
- One test of the first round was changed for point 4: it now chooses "Keep them as well" before it expects the note that the communities are still tried.

## Refused calls

None.

## Not verified

- The pages in a browser: no local stack was brought up.
- A real scan with an edited profile, and a real connection to a printer's web page.
- The typecheck of the whole API test code (out of memory here), and the whole API and web unit suites: left to CI.
- No second independent review of this round was run here.

## Decisions for the owner

1. The rule of point 2 also holds three saves the brief did not name, because the agent would collect nothing: removing the last community of a stored login, switching SNMP on for a stored login without one, and a new profile with the field emptied. A profile without any login may still remove its communities: the agent then tries `public`.
2. With SNMP off, a login without a community can be saved.
3. After a 409 the form starts again from what is stored, so the person makes the changes again. Nothing is merged.
4. Only an edit of the SNMP login sends `updatedAt`. Other edits send their own fields and do not collide.
5. On an edit of a v3 login, an authentication protocol without a passphrase is left out as well, by the same rule as the privacy protocol.

Private notes for the orchestrator: none in this round.
