# Handoff: device questions on the Devices list, spec and plan

- PR: #15631 (draft), https://github.com/LanternOps/breeze/pull/15631
- Branch: `docs/spec-device-questions`, documents only
- Spec: `docs/superpowers/specs/2026-12-28-device-questions-on-devices-list-design.md`, approved 2026-12-28
- Plan: `docs/superpowers/plans/2026-12-28-device-questions-on-devices-list-design.md`, stage 1 in full, stages 2 and 3 in one paragraph each

## Waves

| Wave | What | Side | Rigor | After | Size | Release |
|---|---|---|---|---|---|---|
| **A0** | shared contract and the API's empty places | API | normal | – | 550 | N |
| **A1** | the filter engine, rules and groups know facts | API | **high** | A0 | 750 | N |
| **A2** | which facts are offered; permission per family; limits | API | **high** | A0 | 700 | N |
| **A3** | security fields for every list; the deciding measurement | API | **high** | A1 | 750 | N |
| **A4** | OneDrive fields for every list, and announcing | API | **high** | A1 | 700 | N |
| **A5** | security reports and escrowed keys announce changed facts | API | **high** | A0 | 450 | N |
| **W0** | the words, in eight locales | web | normal | – | 600 | N |
| **W1** | the shared list: column groups, columns for one visit | web | normal | – | 450 | N |
| **W2** | a saved group is never wider than the list | web | normal | – | 600 | N |
| **W3** | device lists offer the facts the server names | web | normal | A0, W0, W1, W2 | 800 | N |
| **W4** | security columns; Antivirus and Firewall pages | web | normal | W3 | 750 | N |
| **W5** | Encryption and Password policy pages | web | normal | W4 | 650 | N |
| **W6** | OneDrive columns and page | web | normal | W3 | 550 | N |
| **W7** | facts in the group rule builder | web | normal | W3 | 300 | N |
| **D1** | docs of the lists and pages | docs | normal | A2 to A5, W4 to W6 | 250 | N |
| **A6** | open groups and the wide limits | API | **high** | all above, and the tag of N | 350 | N+1 |

**Can start at once:** A0, W0, W1, W2.
**Next:** A1, A2 and A5 together (after A0); W3 (after A0, W0, W1, W2).
**Then:** A3 and A4 together (after A1); W4, W6 and W7 together (after W3); W5 after W4; D1 last in release N.
**A6 waits for the tag of release N.** Merging it earlier would let groups hold facts that older servers cannot evaluate.

The files of each wave are in the plan's table "Files each wave owns".

## Round 3

| Asked | Done |
|---|---|
| 1 Spec approved, questions became decisions | Yes. No other content changed |
| 2 Plan, stage 1 in full | Yes. The skill `superpowers:writing-plans` is not available here; the plan follows the format of the newest plans in the repository |
| 3, 4 Waves, parallel, table on top | 16 waves, none estimated over 800 lines |
| 5 Upgrade | A section for all web waves, with a table per wave |
| 6 Rigor | Six high waves, one table of callers to test, plus cases per wave |
| 7, 8 Rules, public text | Carried in "Global constraints" |
| 9 Code read again after merging `main` | Yes, at `76a09809d9`. No file named in the spec had moved |

## Decisions taken without asking

- **Two small first waves, A0 and W0,** add the empty places and the words, so later waves share no file.
- **Groups open one release after the lists (A6),** as the spec says. No check of which servers are running is added.
- **The permission per family is built in stage 1 (A2),** although no stage 1 family needs one. Stage 3 then only sets a field.
- **If a fact is over the limit in the measurement, it stays a page field** and the rest of its family still opens. A stored value then needs a migration wave of its own. The worker stops there and reports.
- **"Is not 3" on a number leaves out devices with an unknown number,** as today. Changing it would change old links.
- **The alert list's `deviceFilter` refuses these facts until A6,** together with groups.
- **Locale files of the time, baseline and CIS facts** come with their own stages.
- **The plan has no `tracking_issue`:** no issue was to be created. Register the feature before the first wave starts.

## Decisions for the owner

None open.

## Review

Review run: in-session reviewer subagent, one round, code reading only. 18 findings, all fixed in the text (see the PR comment).
The fixed text was not reviewed again.

## Checks

| Check | Result |
|---|---|
| `pnpm pre-pr` on the final commit | 58 passed, 0 failed, 0 skipped |
| `git fetch origin main` before the last push | nothing new to merge |

Seen red: nothing; no product test was written. Refused calls: none.

## Not verified

- Wave sizes are estimates. Two are close to 800: A1 and W3.
- Not measured: tile counts, export, "select all matching", group evaluation and OneDrive fields. A3 and A4 measure them.
- Nothing was run in a browser.
- Unit, web, integration and contract suites were not run; no file they read changed. CI and the Strix review were still open
  when this was written.

## Release note

None: documents only. Each wave in the plan has its own draft.
