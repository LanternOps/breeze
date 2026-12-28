# Handoff: spec "device questions belong on the Devices list"

- PR: #15631 (draft), https://github.com/LanternOps/breeze/pull/15631
- Branch: `docs/spec-device-questions`, one file: `docs/superpowers/specs/2026-12-28-device-questions-on-devices-list-design.md` (417 lines)

## Summary

1. The pages stay. Their facts become ordinary filter fields and columns of every device list. No new table, no new saved object.
2. **Stage 1:** antivirus, firewall, encryption, password policy and OneDrive facts everywhere, also in groups. No migration.
3. **Stage 2:** admin audit and device time on the shared list. A few stored values for admin issues and account names.
4. **Stage 3:** baseline drift and CIS score. One index per result table and three columns on the audit results.
5. Sixteen parts of at most about 800 lines. Each stage ends with a part that opens the fields and writes the docs.

## Round 2

| Point | Result | Section |
|---|---|---|
| Stages | Holds. Three stages. Measured on 10,000 devices: every security filter and sort alone is answered, and so are three JSON-based facts with a JSON sort, though close to the limit. All five at once are not. So stage 1 has no stored value; parts P3 and P5 repeat the measurement that decides. | §5, §6 |
| 1 Baseline facts need `audit:read` | Holds. Rows, counts, exports, targets. No rule can hold such a field, for anybody, with a plain refusal. | §4.4 |
| 2 Upgrade | Holds. The server names its known fields, writers ship first, one last pass, then pages and filters open together. | §4.6 |
| 3 One number | Holds for both summaries. Also found: two AI tools and the posture report work out their own numbers. They move to the same result. | §5.3 |
| 4 Newest result | Holds. Compared: an indexed read is chosen, marks are dropped. A mark reads about 40 times fewer pages, but needs locks, a split of the hourly pass, and goes stale beside an old writer. The indexed read stays within the limit with 100,000 old rows and combined filters. | §5.3, §6 |
| 5 Device time | Holds. Every view reads the stored state. Both downloads and the groups "Unknown" and "No domain" stay. | §5.2 |
| 6 Saving a group | Holds. The page's own filter is combined with the person's, or saving is off with a reason. Search text and device class now also switch saving off. | §4.5 |
| 7 Shared list | Holds for sort keys and the 24 columns, both in P1. **Partly not:** "All organizations" does not switch projection sorts off. The device class "All" does: `deviceListSortKeyAllowed` takes such keys for class `agent` only. The API can already sort them, so P1 opens it. | §4.3 |
| 8 Old searches | Holds. `q` is not translated: these two pages search one field more, so old and new links mean the same. | §4.7 |
| 9 Evidence | Holds. The result that found the drift is stored and shown with its date, also for drift proven before the migration. | §5.3 |
| 10 Three answers | Holds, **with one exception:** the number of threats is stored as 0 when a report has none, so stage 1 cannot tell the two apart. It is shown as "None reported". | §4.2 |
| 11 Order | Holds. One docs part per stage, after all parts it describes. P1 owns the shared sort keys. | §8 |

## Owner questions

| | Question | Recommended | Default |
|---|---|---|---|
| 1 | Do Antivirus and Firewall stay as pages? | Yes | They stay |
| 2 | Which CIS score counts when a device has several baselines? | The lowest | The lowest |
| 3 | Does a baseline fact need `audit:read` on the Devices list? | Yes, as on the baseline API | `audit:read` |
| 4 | May time health be as old as the last report? | Yes, on the condition that every view of device time uses the same stored state | Yes, with that condition |
| 5 | Do we ship ready-made device groups? | Not now | None |
| 6 | May admin account names be stored as a searchable column? | Yes; out of exports unless asked for | Yes, and out of exports |
| 7 | May a group that uses a baseline fact be shared with people without `audit:read`? | No; stage 3 keeps these fields out of saved groups | No |
| 8 | Is stage 1 enough for version 1.0? | Yes; stages 2 and 3 after it | Yes |

## Decisions taken without asking

- The baseline and CIS summaries count devices, not pairs, at the same addresses. The docs and the release note of stage 3 must say so.
- Four admin audit tiles that add up accounts become device counts, so that each opens its list.
- The device's own time page also shows the stored state, so a policy change shows there after the next report.
- An export may take 64 page-specific columns, a request 8 projections.
- The spec is 417 lines, a little over "about 400".

## Review

Review run: in-session reviewer subagent, one round, code reading only. 12 findings, all fixed in the text (see the PR
comment). The fixed text was not reviewed again.

## Checks

| Check | Result |
|---|---|
| `pnpm install --frozen-lockfile` | ok |
| `pnpm pre-pr` on the final commit | 58 passed, 0 failed, 0 skipped |
| temporary measurement test (integration config, not committed) | 3 runs, 1 of 1 passed each; it records results and asserts nothing |
| line count | 417 |
| files named in the spec exist | yes, except the files it proposes |

Seen red: nothing; no product test was written. Refused calls: none. The test stack and both databases were taken down.

## Not verified

- Not measured: tile counts, export, "select all matching", group evaluation, OneDrive and time fields.
- The stage 3 measurement used tables of the same shape in a plain database, not the list's own code. P12 and P13 repeat it.
- One tile-count measurement was started with a wrong request shape and gave no result; it was not repeated.
- Nothing was run in a browser. The size of each part is an estimate.
- Unit, web, integration and contract suites were not run; no file they read changed. CI and the Strix review were still
  open when this was written.

## Release note

None: a specification only.
