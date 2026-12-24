# Handoff: software removal and deployments say what really happens

- Branch: `fix/software-removal-and-deployment-truth`
- Pull request: #15238, https://github.com/LanternOps/breeze/pull/15238

## Release note

Keep removing now says when nothing will be removed (inactive list, enforcement off, given up) and starts again on devices where it had given up when a new application is added. Deployments inside a fleet request open, cancel counts what is really cancelled, and the deploy wizard finds every package of the library.

## The points

| Point | State | Note |
|---|---|---|
| 1 Keep removing reports success when nothing is removed | done | Same helper as Approve and Deny (`titles/defaultListNotes.ts`), also from the removal dialog |
| 2 One failed title stops the others | done | See "Lock order" |
| 3 Deployment inside a fleet request | done | `#deployment=<id>&org=<org>&fleet-request=<id>` |
| 4 Remediate preview and protected titles | done | Same function as the job |
| 5 "Keep removing: on" tells the truth | done | Also for a deactivated list |
| 6 Clear Status on "all matching" | done | The server's preview counts the titles |
| 7 Cancel counts what the server cancels | done | Exactly the results with status `pending`; see decision 3 |
| 8 Removal that skipped every device | done | |
| 9 Stop removing only for kept titles | done | |
| 10 Permission on Inventory and Library | done | Also Cancel and Retry of a deployment. "Create policy" is left: it opens the Policies tab, which the brief excludes |
| 11 Wizard searches and pages the library | done | See decision 4 |
| 12 Start time in the past | done | |
| 13 Open page follows a removal | done | |
| 14 Waiting for the maintenance window | done | Without the window's name: the deployment answers do not carry it |
| 15 Deployment names are links, filters in the address | done | |
| 16 Refusals in words for people | done | |
| 17 Add Package keeps typed data | done | The rule of the other dialogs: Escape and a click beside close only while nothing was changed; Cancel always leaves |

No point was found to be fixed on `main` already.

## Lock order of point 2

What the two workers do:

- `softwareComplianceWorker.ts` writes `software_policy_audit` rows first (their foreign key takes a key-share lock on the policy row) and then its compliance rows, in an order of its own. So: policy, then compliance rows.
- `softwareRemediationWorker.ts` locks the device, sets the compliance row to `in_progress`, and then writes its audit row. So: compliance row, then policy.

Keep removing holds the policy row `FOR UPDATE` when it arms a title, and then turns to the compliance rows. No fixed order suits both workers, so the restart never waits for a compliance row. It takes the `gave_up` rows with `FOR UPDATE SKIP LOCKED` in id order and looks again up to five times, 100 ms apart.

- The compliance pass is kept out by the policy row lock.
- A row held by the remediation worker is an attempt in flight, and that must not be overwritten.
- A row still held after the last look is left as it is and logged.
- In `POST /software-inventory/remove` with Keep removing, the documented order is policy, device, command, removal run, target, compliance row. There the restart and its audit entry run at the end of the transaction.

A compliance pass that read a row before the restart may write `gave_up` once more. The counter stays at 0, so the next pass goes on.

Proof: with a waiting lock in place of `SKIP LOCKED`, the database suite fails with `deadlock detected`.

## Checks

| Check | Result |
|---|---|
| Web: `vitest run src/components/software` | 85 files, 1078 tests passed |
| Web: `vitest run src/locales src/lib/i18n src/lib/__tests__ src/components/shared/list` | 120 files passed, `keyUsage` failed on one dynamic key. Fixed; `src/lib/i18n`, `src/locales` and the wizard suites again: 61 files, 1099 tests passed |
| API: `vitest run software deployment remediation` | 135 files, 2980 tests passed (before the review fixes); `softwareRemoval docs` after them: 16 files, 195 tests passed |
| Database suites `software*`, `deployment*` | 50 files, 478 tests passed (before the review fixes); `softwareRemovalOutcomes` and `softwareKeepRemoving*` after them: 3 files, 86 tests passed |
| API: `vitest run contract` | 286 files, 9491 tests passed, 3 skipped |
| `node --test .github/scripts/*.test.mjs` | 1652 passed |
| `pnpm pre-pr` | 59 passed, 2 failed: the web typecheck found one missing property, fixed since; the API typecheck ran out of memory |
| Web typecheck (`astro check`) after the fix | 0 errors in 5735 files; the last commit, which splits one `t()` call into two, came after it |
| API typecheck | runtime half (`tsconfig.src.json`): 0 errors; the 7 test files changed here: 0 errors; the full test half ran out of memory and is left to CI |

## Seen red before the change

| Tests | Red |
|---|---|
| Points 1 and 2, web | 4 failed |
| Point 2, database suite `softwareKeepRemovingRestart` | 6 failed, 2 passed |
| Point 2, waiting lock in place of `SKIP LOCKED` | 1 failed (`deadlock detected`), 7 passed |
| Point 3 | 3 failed |
| Point 4 | 1 unit and 4 database tests failed |
| Points 5, 6, 8, 9, 13 | 15 web, 3 database and 1 unit test failed |
| Points 7, 14, 15, 16 | 14 failed, and `installRefusal.test.ts` on the missing file |
| Points 10, 11, 12, 17 | 15 failed |
| Review fixes | 9 web tests, 2 database tests and 1 more web test failed. One of the 9 (a neighbour in the fleet suite) failed only as a consequence |

Not seen red: the unit test of `newlyArmedTitles`, written after the code.

## Review

Review run: in-session reviewer subagent. No critical finding, 6 medium, 6 low.

| Finding | Outcome |
|---|---|
| Fleet retry did nothing once the start time had passed | fixed |
| Running count in the Cancel dialog, and the docs about it | docs corrected; see decision 3 |
| A package whose first read failed could not be chosen from a search | fixed |
| Devices out of attempts but not yet `gave_up` are not restarted | left as the brief says; see decision 1 |
| Adding a built-in package needs two permissions | fixed |
| Stop removing was gone while the list is inactive | fixed |
| A pass can write `gave_up` back | left: `softwareComplianceWorker.ts` is not part of this pull request, and it recovers by itself |
| Fleet mode filters pages in the browser | the text is corrected; see decision 4 |
| "No match" flashed while typing | fixed |
| Cancel and Retry not tied to the permission | fixed |
| Docs overstated the Keep removing message | fixed |
| Possible lock conflict between a removal with Keep removing and the remediation worker, already on `main` | left, suspected by reading only |

One older assertion changed on purpose: the removal summary now reports a title kept on a deactivated list as `keepRemoving: true, keepRemovingInactive: true`. Before it was `false`, and the page could not offer Stop removing.

## Refused calls

None.

## Not verified

- The CI result of the pull request: it had just started when this file was written.
- Nothing was checked in a browser.
- The seven translated languages were not read by native speakers.
- The whole API unit suite, the whole web suite and the database suites outside `software*` and `deployment*` are left to CI.
- The API answers were read in the code and tested; no agent was involved.
- The API typecheck of all test files did not finish for lack of memory; CI runs it.
- `pnpm pre-pr` was not repeated as a whole after the fixes.

## Decisions for the owner

1. **Restart only at `gave_up`.** A device that used all attempts but is not yet marked `gave_up` is not restarted, and the next compliance check marks it. The brief limits the restart to `gave_up`. Restarting `failed` rows at the limit as well would close this.
2. **The restart also happens when the list is inactive or enforcement is off**, and the cooldown of the policy still applies afterwards.
3. **Running devices in the Cancel dialog.** The dialog counts results with a running status, as the brief asks. In the code read for the review, a result stays `pending` until the install ends, so an install under way is usually counted as pending, and the server then marks it cancelled while the install goes on. The dialog and the docs say that an install already sent is not stopped. An exact count needs a new number from the server.
4. **Packages of one organization in fleet mode.** The server has no filter for them, so the wizard leaves them out in the browser, and a page can show fewer rows or none. A filter parameter on `GET /software/catalog` would solve it.
5. **Stop removing is not offered until the status line's answer has arrived.**
6. **All organizations in view:** Keep removing counts as enforced when the list of any organization enforces.
7. **A kept title whose list has enforcement off** does not offer Keep removing again; enforcement is turned on in Policies.
