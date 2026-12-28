# `/flows/[id]`: Flow

- Component: `components/flows/FlowDetailPage.tsx`. Type: Record.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: the dialogs that enable and run a flow beyond their fields; how a flow moved from a job compares with its job; which roles see which button.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | n/a, one object is shown | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a, no set to act on | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | n/a, a record | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Pass | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Partial | code |

## Tabs

One line per tab. The marks above are for the shell and the tabs together.

| Tab | Where it differs |
|---|---|
| Overview | Script and channel names are plain text (F3), step tools are shown as ids (SF6), the schedule is a cron expression (F8). |
| Runs | Stops at 50 runs (F1), old rows stay under a new filter (F2), the filter is not in the address (F6) and the limit to the selected organization is not said (F5). The error has no Retry, but the tab reads again by itself. |
| Webhook | Shown only for a flow with a webhook trigger. A failed "Load more" clears the list (F4). The error has no Retry. Address, copy and new secret with a confirmation are complete. |

## Shared faults

Described in the [area page](README.md#shared-faults).

- SF3 (rule 15), no access reads the same as a server fault, and some load errors have no Retry. Here: `components/flows/FlowDetailPage.tsx:128-131` and `:144-146`; no Retry, and nothing is drawn while it loads (`:147`).
- SF4 (rule 10), the organization is missing, is only the word "Organization", or is plain text instead of a link. Here: `components/flows/FlowDetailPage.tsx:199`; in the runs `components/flows/FlowRunsTab.tsx:125`, in the deliveries `components/flows/FlowDeliveriesList.tsx:113`, where an unknown name becomes an id (`:73`).
- SF5 (rule 13), the page header is written by hand instead of `PageHeader`. Here: `components/flows/FlowDetailPage.tsx:188-194`.
- SF6 (rule 4), fixed English words, and names from the code, are shown in every language. Here: the step tool (`components/flows/FlowStepList.tsx:196`).

## Findings

### F1. The Runs tab stops at the newest 50 runs, does not say so and offers no way to the older ones.
- Rule: 13. Mark: Partial.
- Evidence: `components/flows/FlowRunsTab.tsx:12` and `:35-37`; the total comes back (`components/flows/api.ts:130`) and is not used, verified in code.
- Cost: A. Size: M.
- Belongs to: C2b.
- Fix: "Load more" as in the webhook deliveries, with the total. Filed: . Fixed: #15210.

### F2. When the runs cannot be read after a filter change, the runs of the old filter stay in the table under the new one.
- Rule: 15. Mark: Partial.
- Evidence: `components/flows/FlowRunsTab.tsx:42-43`; the table is drawn below the error (`:99-106`), verified in code.
- Cost: B. Size: S.
- Belongs to: C2b.
- Fix: clear the rows when the filter changes, and use the shared error state. Filed: . Fixed: #15210.

### F3. The script and the notification channel of a step are plain text; to open the script the technician searches for it.
- Rule: 2. Mark: Partial.
- Evidence: `components/flows/FlowStepList.tsx:99-103` and `:112-116`, verified in code.
- Cost: B. Size: M.
- Belongs to: C2b.
- Fix: `EntityLink`, which has no kind for a script yet (`components/shared/EntityLink.tsx:5`). Filed: . Fixed: #15210.

### F4. A failed "Load more" in the webhook deliveries replaces every row already loaded with an error.
- Rule: 15. Mark: Partial.
- Evidence: `components/flows/FlowDeliveriesList.tsx:65-67`, verified in code.
- Cost: B. Size: S.
- Belongs to: C2b.
- Fix: keep the rows and show the error with Retry below them. Filed: . Fixed: #15210.

### F5. With an organization selected in the header, the runs of a flow for all organizations are only that organization's, and the tab does not say so.
- Rule: 6. Mark: Partial.
- Evidence: the selected organization is added to the request (`stores/auth.ts:1700-1701`) and the server applies it (`apps/api/src/routes/flows.ts:264-267`); the tab names only its status filter (`components/flows/FlowRunsTab.tsx:83-97`), verified in code.
- Cost: B. Size: S.
- Belongs to: C2b.
- Fix: name the organization the runs are limited to, with a way to see all. Filed: . Fixed: #15210.

### F6. The status filter of the Runs tab is lost on reload and is not in a shared link.
- Rule: 12. Mark: Partial.
- Evidence: `components/flows/FlowRunsTab.tsx:19`, verified in code.
- Cost: B. Size: S.
- Belongs to: C2b.
- Fix: `useHashState`. Filed: . Fixed: #15210.

### F7. A flow cannot be found by its name in search.
- Rule: 11. Mark: Partial.
- Evidence: the palette's record kinds have no flow (`components/layout/CommandPalette.tsx:40`); a search for `flow` in `apps/api/src/routes/search.ts` finds nothing, verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: add flows to the search answer. Filed: . Fixed: .

### F8. The schedule is shown as a cron expression.
- Rule: 4. Mark: Partial.
- Evidence: `components/flows/TriggerSummary.tsx:25-26`, verified in code.
- Cost: C. Size: M.
- Belongs to: C2b.
- Fix: a schedule in words. The helper of the job form knows only a few patterns (`components/automations/AutomationForm.tsx:41-64`). Minutes of an hour and one time a day, week or month have words; any other schedule stays an expression. Filed: . Fixed: #15210.

### F9. The tabs and the row of buttons are written by hand.
- Rule: 13. Mark: Partial.
- Evidence: `components/flows/FlowDetailPage.tsx:249-277` and `:280-294`, verified in code.
- Cost: C. Size: M.
- Belongs to: C2b.
- Fix: `OverflowTabs` and `ActionMenu`. Filed: . Fixed: .

### F10. "Created in Breeze AI" does not open the chat, though the page has its id.
- Rule: 2. Mark: Partial.
- Evidence: `components/flows/FlowDetailPage.tsx:202`, verified in code.
- Cost: C. Size: S.
- Belongs to: C2b.
- Fix: a link for the person who started the chat; others cannot open it. The flow's answer has to say whose chat it is first: the creator of the flow can be another person. Filed: . Fixed: .
