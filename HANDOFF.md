# Handoff: editors keep a stored choice that their list does not show

- PR: #14997, https://github.com/LanternOps/breeze/pull/14997 (open, base `main`, branch `fix/editor-stored-choices`)
- Both required pull requests (14956, 14962) are in the base. Main was merged twice; the first merge conflicted with #14961.

## Answers the brief asks for

**Premise, one difference.** The monitor editor's channel and policy read is not paged; it already returns every row. "Beyond the first page" applied to the automation editor only, which now reads every page.

**Same pattern (`register(` on a select whose options load later), fixed**
- Monitor editor: delivery channels, escalation policy, script of a condition.
- `ActionsEditor`: notification channel of an action.
- Automation form: the failure channel. Main fixed the select in #14961. This branch adds the whole list, the owner's organization and the failure notice.

**Not fixed**
- `AutomationEditPage` reads only the first answer of `/groups`, `/scripts` and `/software/catalog`, and is silent when one fails.
- Script, software and agent selects show a stored value outside the list as a bare id, without the word "unknown".
- The action type select leaves `ai_triage` out of its options when no agent is chosen.
- After a run refused for another reason than the 500 limit, Execute stays off until the dialog is closed.
- Some strings in `DeviceOptionPicker` are English only, in the code.

**The 500 limit.** `@breeze/shared` has no constant. The dialog uses the existing web mirror, `MAX_SCRIPT_RUN_TARGETS` in `apps/web/src/lib/scriptExecute.ts`.

**`components/shared/states/`.** It reached main during this work. `ListLoadNotice` now uses its `ErrorState`, also for the other pickers that already had that notice.

**Behaviour to know.** The API refuses a monitor that still names an escalation policy that no longer exists. The user has to remove it on purpose; the save then works.

## Review summary

Review run: in-session reviewer subagent. Five findings: four fixed, one left (bare ids, above). It ran before the merges of main. The merge resolution in `AutomationEditPage.tsx` and `AutomationForm.tsx`, and the `ErrorState` change, had no second reader: look there first.

## Checks

On the final code:

| Check | Result |
|---|---|
| Web: monitoring, alerts, automations, locales, `src/lib/i18n` | 185 files, 2451 passed |
| Web: scripts, filters, hooks, guards (`src/lib/__tests__`), shared | 174 files, 2545 passed, 1 todo |
| `pnpm pre-pr` (includes the astro check) | 57 passed, 0 failed |

An earlier `pre-pr` had 1 failure: a type error in a new test, fixed.

Before the second merge of main and the `ErrorState` change:

| Check | Result |
|---|---|
| Web: other users of the device picker, guards, locales | 528 files, 7262 passed, 1 todo |
| API: `npx vitest run contract` | 284 files, 9464 passed, 3 skipped |
| API: `src/routes/automations` | 3 files, 234 passed |
| `eslint src` in `apps/web` | clean |

**Seen red first**
- Editors: 12 tests. Some failed because the value was dropped on blur, others only because the new test ids did not exist yet.
- Run dialog and hook: 5 tests.
- Review findings: 4 web tests. 2 API tests as well; they were dropped when main's own fix and tests replaced that change.
- The two tests of part 2, item 5 passed at once, because the behaviour existed. Each failed when its guard was taken out.
- Not seen red: the two tests added while merging main (a job that does not notify keeps its stored channels when the channel is on the second page, or when the list was not read).

## Refused calls

None. Both PR comments and the PR were accepted.

## Not verified

- No browser run, none against a live API; requests are checked with mocked responses.
- The server's own refusals (500 targets, long address) were not reproduced.
- API typecheck, integration suites and the rest of the unit suites: left to CI. The branch changes no API file.
- CI results and the answer to the security review comment were not awaited.
- Translations were not read by native speakers.
- No test checks that `loadMore` sends no `includeIds`.

## Decisions for the owner

1. Delivery channels in the monitor editor are checkboxes, not a native multiple select. There, one plain click drops every other choice. Keep, or go back?
2. The PR has more than two commits: the two parts, review fixes, two merges and one small fix. The branch was pushed early and must not be force-pushed.
3. The words "Unknown channel" use main's key `automationForm.failure.notify.unknownChannel` in both editors, not a second key.
4. Should the 500 limit move to `@breeze/shared`, so that the API and the web read the same constant?
