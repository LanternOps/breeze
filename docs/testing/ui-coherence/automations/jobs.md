# `/jobs`: Jobs

- Component: `components/automations/AutomationsPage.tsx`. Type: List.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: findings below cost A; the panel that moves a job to Flows, beyond how it opens; the run history beyond its errors and its "Load more".
- Partial and Fail marks without a finding are below cost A. They are not listed, because Jobs are being retired into Flows (#12433).

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Pass | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | n/a, this is the home list | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Fail | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Fail | code |

## Tabs

One line per tab. The marks above are for the shell and the tabs together.

| Tab | Where it differs |
|---|---|
| All | F1 to F3. |
| Scheduled, On demand, Webhooks, Event rules | The same list, narrowed in the browser. Each covers only the jobs already loaded (F2). |

## Findings

### F1. The Status column says "Idle" for every job, also when the last run failed.
- Rule: 15. Mark: Fail.
- Evidence: the page never fills it (`components/automations/AutomationsPage.tsx:117`) and the list falls back to "Idle" (`components/automations/AutomationList.tsx:295`, drawn at `:369-375`), verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: remove the column, or return the state of the last run with the list. Filed: . Fixed: .

### F2. The list holds the first 50 jobs and says "50 of 50 automations"; search, tabs and filters look only in those.
- Rule: 13. Mark: Fail.
- Evidence: the request names no page (`components/automations/AutomationsPage.tsx:168-173`); the default is 50 and the total comes back (`apps/api/src/routes/automations.ts:268` and `:994`); the count is of the loaded rows (`components/automations/AutomationList.tsx:222`), verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: read every page. A link to move a job beyond the first 50 then opens too (`components/automations/AutomationsPage.tsx:335`). Filed: . Fixed: .

### F3. Run now gives no message, no outcome and no link to the run; only the time of the last run changes.
- Rule: 9. Mark: Fail.
- Evidence: no success message (`components/automations/AutomationsPage.tsx:251-269`), and the Status column stays "Idle" (F1); the way to the outcome is the run history in the row menu (`components/automations/AutomationList.tsx:474-484`), verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: a success message with a link to the run history. Filed: . Fixed: .
