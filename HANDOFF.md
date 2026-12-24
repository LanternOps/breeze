# Handoff: alerts, monitors, jobs and script runs

- **PR:** #15241, https://github.com/LanternOps/breeze/pull/15241
- **Branch:** `fix/alerts-jobs-script-run-details`. Not merged, nothing closed.

## Points

All 25 points were still true on `origin/main` when the work began. None was skipped.

| Point | Result | Remark |
|---|---|---|
| 1 | done | `orgId` on the list route, sent by the page; owner named when all organizations are shown; a tick on a row that leaves the list is dropped |
| 2 | done | every id route of `monitorDefinitions.ts` checks the uuid |
| 3 | done | shared unsaved-changes guard |
| 4 | done | also Save, Deploy, Detach and Delete in the editor |
| 5 | done | both questions name how many chosen monitors are attached to policies |
| 6 | done | web only; the save is held only for a caller who is shown every channel, otherwise the server still answers |
| 7 | done | the API's action already carries `parameters`, so the fields are offered |
| 8 | done | |
| 9 | done | the count leaves out moved and agent-managed jobs, and names them beside it |
| 10 | done | the picker of the policy's job form |
| 11 | done | |
| 12 | done, with one limit | a 500 reopens the form only when it carries its own reason; see decision 1 |
| 13 | done | |
| 14 | done | also "Run again" in a device's script history |
| 15 | done | |
| 16 | done | |
| 17 | done | |
| 18 | done | page size at most 100, the limit of the route |
| 19 | done | one action and a menu per row; cards below 640 px; fits at 1440 px in German when no row has an AI verdict |
| 20 | done | names both statuses; the count itself is unchanged |
| 21 | done | |
| 22 | done | the measured value only; a threshold stays as it was typed |
| 23 | done | |
| 24 | done | the server answers `unreadCount`; "50+" when it does not |
| 25 | done | German (5 texts, also `common.json`) and Turkish (2 texts) had the mistake; the others did not |

Nothing on the "do not touch" list was changed.

## Release note

Alerts, monitors, jobs and script runs got many small corrections: the monitor list follows the chosen organization, jobs ask for the parameters of their script, a refused script run can be corrected and sent again, and the alert list keeps its page and fits a phone. German and Turkish now use the right word for a script run.

## Seen red before the change

| Part | Without the code |
|---|---|
| A and 17, API | 17 failed, 250 passed |
| A and 17, web | 22 failed, 111 passed |
| B and C, web | 29 failed, 180 passed |
| D, web | 20 failed, 78 passed |
| D, API (rounding) | 1 failed, 46 passed |
| E | 2 failed, 6 passed |
| Review findings | 10 failed, 118 passed |

The red runs for A to D were made with the code of the part taken out and the tests in place.

## Review

Review run: in-session reviewer subagent. It read the diff and ran nothing. Six findings:

1. High: a general 500 opened the run dialog for a second try. Fixed.
2. Medium: the monitor editor showed script parameters without saying what is missing, and did not save an unticked required box. Fixed.
3. Low: "Run again" on a device without the right. Fixed.
4. Low: the reason vanished while Execute stayed locked. Fixed.
5. Low: German and Turkish words for Dismiss and its status differed. Fixed.
6. Low: the picker did not say which row is chosen. Fixed with a pressed state on the row. Full listbox roles, and linking the parameter error to its field, are left.

The fixes were not reviewed a second time.

## Checks

**Web unit suites** (`npx vitest run …`)

| Suites | Result |
|---|---|
| `alerts`, `monitoring`, `automations` | 1946 passed (162 files) |
| `scripts`, `layout` (bell and toasts) | 1167 passed (90 files) |
| `devices` | 6250 passed (389 files) |
| `flows`, `src/locales`, `src/lib`, policy feature tabs | 7117 passed, 1 failed (417 files): a timeout in `InlineEntityPicker.test.tsx` while other suites ran; alone 39 of 39 pass |
| overlap with `main` after the merge | 989 passed, 3 failed: new tests from `main` that open Run without a user; they now have one, and `ScriptExecutionsPage` with `DeviceScriptHistory` pass 131 of 131 |

**API and scripts**

| Check | Result |
|---|---|
| monitor definitions, monitor service, alert conditions | 314 passed |
| `monitorDefinitionsPage` integration test on a real database | 5 passed |
| `npx vitest run contract` | 9491 passed, 3 skipped (286 files) |
| `node --test .github/scripts/*.test.mjs` | 1652 passed |
| on the merged tip: contract tests; web typecheck; `flows`, `src/locales`, `src/lib`, picker | 9491 passed, 3 skipped; passed; 6015 passed |
| `pnpm pre-pr` | 58 passed, 1 failed: the API typecheck ran out of memory. It is **not** verified here and left to CI. The web typecheck passed. |

**CI on the pull request,** at the time of writing: no job had failed. `Type Check` passed there. Some jobs were still running, among them API shards 1, 2, 3, 6, 7 and 8, all four web shards, integration shards 1, 2, 3, 7, 11 and 13, Build API, Build Web and Smoke Test.

The brief names web suites `monitors` and `notifications`. The monitor pages are tested in `monitoring`, the bell in `layout`; `notifications` does not exist. `monitors`: 29 passed.

## Refused calls

None. The pull request and both comments were accepted at the first try.

## Not verified

- The API typecheck here (out of memory); it passed in CI.
- The complete API unit suite, the complete web unit suite and the integration shards: left to CI.
- In a browser only `/alerts` was looked at, in German at 1440 and 390 px and in Chromium, with made-up answers in place of the API. The monitor, job, flow and script pages were checked by tests only.
- No real script run, notification or alert was made. The rounding was checked by unit test.
- Translations were written without a native speaker.

## Decisions for the owner

1. **A 500 without a reason stays locked.** The brief lists 500 "with a clear answer" as correctable. The API answers "Internal Server Error" to every failure, also one after the runs were stored, so the dialog opens again only for a 500 that says why. A 503 stays locked as well.
2. **The monitor editor does not hold the save** for a missing script parameter; it shows it. The job editor holds it.
3. **Bulk Disable always asks**, also when none of the monitors is attached.
4. **The alert summary** names "active and acknowledged" and keeps its number.
5. **Alert rows:** "End suppression" moved to the row's menu, and the AI verdict column shows only when a row has a verdict. With verdicts the table can still scroll sideways at 1440 px; the actions stay in sight.
6. **Prefilled new monitor:** opening it from a link counts as an unsaved change.
7. **A run whose targets were all rejected** (answered 201 with reasons) keeps "Review result" as before.
8. **Turkish status "Dismissed"** was a word for removing a person from office. It is corrected in the alert texts only; `common`, `discovery` and `security` still have it.
