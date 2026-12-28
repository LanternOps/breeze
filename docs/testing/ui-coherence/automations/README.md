# Scripts and automations

Marked in code at: `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. Checklist issue: not opened yet.

How to mark: [index](../README.md). Page file: [template](../TEMPLATE.md).

| Page | Component | Type | Marks in code | In the app | Open findings |
|---|---|---|---|---|---|
| [`/ai-script-proposals/[proposalId]`](ai-script-proposals-proposalId.md)<br>`pages/ai-script-proposals/[proposalId].astro` | `ScriptProposalDetail` | Record | done | not run | 4 |
| [`/flows/[id]`](flows-id.md)<br>`pages/flows/[id].astro` | `FlowDetailPage` | Record | done | not run | 10 |
| [`/flows/[id]/edit`](flows-id-edit.md)<br>`pages/flows/[id]/edit.astro` | `FlowEditorPage` | Editor | done | not run | 8 |
| [`/flows`](flows.md)<br>`pages/flows/index.astro` | `FlowsPage` | List | done | not run | 8 |
| `/flows/new`<br>`pages/flows/new.astro` | `FlowEditorPage` | Editor | same as `flows-id-edit.md` | not run | – |
| [`/flows/runs/[runId]`](flows-runs-runId.md)<br>`pages/flows/runs/[runId].astro` | `FlowRunPage` | Record | done | not run | 8 |
| [`/jobs/[id]`](jobs-id.md)<br>`pages/jobs/[id].astro` | `AutomationEditPage` | Editor | done | not run | 4 |
| [`/jobs`](jobs.md)<br>`pages/jobs/index.astro` | `AutomationsPage` | List | done | not run | 3 |
| `/jobs/new`<br>`pages/jobs/new.astro` | `AutomationEditPage` | Editor | same as `jobs-id.md` | not run | – |
| [`/scripts/[id]`](scripts-id.md)<br>`pages/scripts/[id].astro` | `ScriptEditPage` | Editor | done | not run | 9 |
| [`/scripts/[id]/executions`](scripts-id-executions.md)<br>`pages/scripts/[id]/executions.astro` | `ScriptExecutionsPage` | List | done | not run | 14 |
| [`/scripts`](scripts.md)<br>`pages/scripts/index.astro` | `ScriptsPage` | List | done | not run | 14 |
| `/scripts/new`<br>`pages/scripts/new.astro` | `ScriptEditPage` | Editor | same as `scripts-id.md` | not run | – |

## Notes for the reviewer

- Jobs are being retired into Flows (#12433). Record Jobs findings only at cost A.
- The number of open findings does not count the shared faults below.
- `ScriptExecutionModal`, the dialog that runs a script, is marked once, on `/scripts`.

## Types

Read from each component at `345ef930c0`. They match the types the plan inferred.

## Shared faults

Each is one fault on several pages. The page files name them in one line, with the place.

### SF1. "Advanced filters" in the script run dialog does not narrow the device list, and its match count stops at 10.
- Rule: 8. Cost: A. Size: M. Belongs to: this area.
- The filter result is applied only to devices that a caller passes in (`components/scripts/ScriptExecutionModal.tsx:130-135`). The callers pass none, so the dialog loads its own list, which never receives the filter (`components/scripts/ScriptExecutionModal.tsx:119-128`), while the picker offers Select all once the whole list is loaded (`components/scripts/ScriptExecutionModal.tsx:610-617`, `components/filters/DeviceOptionPicker.tsx:161`). A technician who filters and selects all runs the script on devices outside the filter. The number on the button counts the preview's rows (`components/scripts/ScriptExecutionModal.tsx:592-596`), and the server sends at most 10 when no limit is asked for (`apps/api/src/routes/filters.ts:388`).
- Pages: [`/scripts/[id]/executions`](scripts-id-executions.md), [`/scripts`](scripts.md).
- Fix: hand the filter to the device list the dialog loads, and show the total the preview already returns. Filed: . Fixed: .

### SF2. A script cannot be scheduled from the dialog that runs it; the technician starts over in Automations.
- Rule: 8. Cost: A. Size: L. Belongs to: needs a spec.
- A search for `chedul` in `components/scripts/ScriptExecutionModal.tsx` finds only a comment about closing the dialog (`components/scripts/ScriptExecutionModal.tsx:281`). Scenario S8.
- Pages: [`/scripts/[id]/executions`](scripts-id-executions.md), [`/scripts`](scripts.md).
- Fix: a "when" choice in the one script dialog. Schedule choices are outside the shared-parts plan. Filed: . Fixed: .

### SF3. No access reads the same as a server fault, and some load errors have no Retry.
- Rule: 15. Cost: B. Size: S. Belongs to: S1.
- Every page of the area has one text for all failed reads except, on some, a missing record. The line in each page file says whether Retry is there.
- Pages: [`/ai-script-proposals/[proposalId]`](ai-script-proposals-proposalId.md), [`/flows/[id]`](flows-id.md), [`/flows/[id]/edit`](flows-id-edit.md), [`/flows`](flows.md), [`/flows/runs/[runId]`](flows-runs-runId.md), [`/scripts/[id]`](scripts-id.md), [`/scripts/[id]/executions`](scripts-id-executions.md), [`/scripts`](scripts.md).
- Fix: the shared error state, which tells no access from a fault and carries Retry. Filed: . Fixed: #15225.

### SF4. The organization is missing, is only the word "Organization", or is plain text instead of a link.
- Rule: 10. Cost: B. Size: M. Belongs to: this area.
- With all organizations in view the technician opens the object to learn whose it is, or cannot learn it at all.
- Pages: [`/ai-script-proposals/[proposalId]`](ai-script-proposals-proposalId.md), [`/flows/[id]`](flows-id.md), [`/flows/[id]/edit`](flows-id-edit.md), [`/flows`](flows.md), [`/flows/runs/[runId]`](flows-runs-runId.md), [`/scripts/[id]/executions`](scripts-id-executions.md).
- Fix: pass the organization name to `ScopeBadge` in lists, and use `EntityLink` for the organization elsewhere. The script proposal and the script runs also need the organization in the API answer. Filed: . Fixed: .

### SF5. The page header is written by hand instead of `PageHeader`.
- Rule: 13. Cost: C. Size: S. Belongs to: this area.
- Title, back link and buttons are laid out differently on each page.
- Pages: [`/ai-script-proposals/[proposalId]`](ai-script-proposals-proposalId.md), [`/flows/[id]`](flows-id.md), [`/flows/[id]/edit`](flows-id-edit.md), [`/flows`](flows.md), [`/flows/runs/[runId]`](flows-runs-runId.md), [`/scripts/[id]`](scripts-id.md), [`/scripts/[id]/executions`](scripts-id-executions.md).
- Fix: `PageHeader`; on the flow record the record shell (C1, C2b). Filed: . Fixed: .

### SF6. Fixed English words, and names from the code, are shown in every language.
- Rule: 4. Cost: C. Size: S. Belongs to: this area.
- Tool ids, category names and one result word are drawn as they are stored.
- Pages: [`/ai-script-proposals/[proposalId]`](ai-script-proposals-proposalId.md), [`/flows/[id]`](flows-id.md), [`/flows/runs/[runId]`](flows-runs-runId.md), [`/scripts/[id]`](scripts-id.md), [`/scripts/[id]/executions`](scripts-id-executions.md), [`/scripts`](scripts.md).
- Fix: translation keys, and a readable name for each step tool. Filed: . Fixed: .

## Findings by order of work

Cost A and size S first, then A and M, then B and S, then the rest. The finding number is the one in the page file.

| Order | Page | Rule | Finding | Cost | Size | Filed |
|---|---|---|---|---|---|---|
| 1 | [`/ai-script-proposals/[proposalId]`](ai-script-proposals-proposalId.md) F1 | 13 | The page leaves out most of the proposal: not the script, not the devices, not the runs and not the expected effect. | A | S | |
| 2 | [`/flows/[id]/edit`](flows-id-edit.md) F1 | 9 | Leaving the page with unsaved edits loses them without a warning. | A | S | |
| 3 | [`/flows/[id]/edit`](flows-id-edit.md) F2 | 10 | With all organizations in view, a new flow for one organization cannot be saved: the page has no choice of organization. | A | S | |
| 4 | [`/flows`](flows.md) F2 | 9 | Disable from the list starts at once, though it cancels runs in progress; the record asks first and says so. | A | S | |
| 5 | [`/jobs/[id]`](jobs-id.md) F1 | 9 | Saving a scheduled job from another time zone moves the time it runs, whatever was changed. | A | S | |
| 6 | [`/jobs/[id]`](jobs-id.md) F2 | 15 | The script and channel choices offer only the first 50 and are silently empty when the read fails; a script already chosen beyond the first 50 is shown as none. | A | S | |
| 7 | [`/jobs/[id]`](jobs-id.md) F3 | 9 | Leaving the page with unsaved edits loses them without a warning. | A | S | |
| 8 | [`/jobs`](jobs.md) F1 | 15 | The Status column says "Idle" for every job, also when the last run failed. | A | S | |
| 9 | [`/jobs`](jobs.md) F2 | 13 | The list holds the first 50 jobs and says "50 of 50 automations"; search, tabs and filters look only in those. | A | S | |
| 10 | [`/jobs`](jobs.md) F3 | 9 | Run now gives no message, no outcome and no link to the run; only the time of the last run changes. | A | S | |
| 11 | [`/scripts/[id]/executions`](scripts-id-executions.md) F1 | 15 | The details window says "No output" for a run that has output: when the read fails, while it loads, and when the run was still going as the window opened. | A | S | |
| 12 | [`/scripts`](scripts.md) F1 | 15 | When the script library cannot be read, it says "No system scripts available". | A | S | |
| 13 | [`/scripts`](scripts.md) F2 | 15 | When the scripts to export cannot be read, the export window says there are none, or offers a part of them as if it were all. | A | S | |
| 14 | several, [SF1](#shared-faults) | 8 | "Advanced filters" in the script run dialog does not narrow the device list, and its match count stops at 10. | A | M | |
| 15 | [`/flows/[id]`](flows-id.md) F1 | 13 | The Runs tab stops at the newest 50 runs, does not say so and offers no way to the older ones. | A | M | |
| 16 | [`/flows`](flows.md) F1 | 8 | Enable from the list skips the enable dialog, so the approvals given in advance are dropped and the flow then waits for a person at each such step. | A | M | |
| 17 | [`/flows`](flows.md) F3 | 9 | When Enable from the list clears a webhook secret, nobody is told, and every request to the flow is refused until a new one is made. | A | M | |
| 18 | [`/jobs/[id]`](jobs-id.md) F4 | 9 | Saving drops settings that the form does not show: script parameters, the title and text of a notification, the title of an alert, the shell of a command, and every failure channel but the first. | A | M | |
| 19 | [`/scripts/[id]/executions`](scripts-id-executions.md) F2 | 13 | The page holds the newest 50 runs and counts them as all; search, filters and sorting look only in those. | A | M | |
| 20 | several, [SF3](#shared-faults) | 15 | No access reads the same as a server fault, and some load errors have no Retry. | B | S | |
| 21 | [`/ai-script-proposals/[proposalId]`](ai-script-proposals-proposalId.md) F2 | 2 | A proposal that was saved or has run does not lead to the script or to the devices it ran on. | B | S | |
| 22 | [`/flows/[id]`](flows-id.md) F2 | 15 | When the runs cannot be read after a filter change, the runs of the old filter stay in the table under the new one. | B | S | |
| 23 | [`/flows/[id]`](flows-id.md) F4 | 15 | A failed "Load more" in the webhook deliveries replaces every row already loaded with an error. | B | S | |
| 24 | [`/flows/[id]`](flows-id.md) F5 | 6 | With an organization selected in the header, the runs of a flow for all organizations are only that organization's, and the tab does not say so. | B | S | |
| 25 | [`/flows/[id]`](flows-id.md) F6 | 12 | The status filter of the Runs tab is lost on reload and is not in a shared link. | B | S | |
| 26 | [`/flows/[id]/edit`](flows-id-edit.md) F4 | 9 | Giving a parameter the name of another one removes a row, and Add can empty a parameter that is already there. | B | S | |
| 27 | [`/flows/[id]/edit`](flows-id-edit.md) F5 | 15 | When the channels cannot be read, the form also says to add a notification channel, as if there were none. | B | S | |
| 28 | [`/flows/[id]/edit`](flows-id-edit.md) F6 | 4 | On an enabled flow, the chosen devices are shown as program text. | B | S | |
| 29 | [`/flows`](flows.md) F5 | 3 | A row offers no Run now, no Edit and no way to the runs. | B | S | |
| 30 | [`/flows/runs/[runId]`](flows-runs-runId.md) F3 | 9 | Cancel run starts at once and cannot be undone. | B | S | |
| 31 | [`/scripts/[id]`](scripts-id.md) F1 | 9 | A change of only the operating systems does not count as an edit: leaving gives no warning, and Test run uses the saved script. | B | S | |
| 32 | [`/scripts/[id]`](scripts-id.md) F2 | 15 | A category outside the nine built-in ones is not among the choices, though the list lets a person type any category. | B | S | |
| 33 | [`/scripts/[id]`](scripts-id.md) F5 | 15 | When the tenant variables cannot be read, the list of them is empty and an unknown variable in the script is no longer pointed out. | B | S | |
| 34 | [`/scripts/[id]/executions`](scripts-id-executions.md) F3 | 15 | When the runs cannot be read, the page shows an error line and, below it, a table that says no executions were found. There is no Retry. | B | S | |
| 35 | [`/scripts/[id]/executions`](scripts-id-executions.md) F4 | 15 | The reason a run failed is not shown, though the server sends it. | B | S | |
| 36 | [`/scripts/[id]/executions`](scripts-id-executions.md) F5 | 6 | A date filter hides the runs that still wait for their device. | B | S | |
| 37 | [`/scripts/[id]/executions`](scripts-id-executions.md) F6 | 9 | A run that waits for its device does not update by itself; the page reads again only while one is running or stopping. | B | S | |
| 38 | [`/scripts/[id]/executions`](scripts-id-executions.md) F7 | 3 | Run again is only inside the details window, not on the row. | B | S | |
| 39 | [`/scripts/[id]/executions`](scripts-id-executions.md) F14 | 9 | After a run that some devices refused, the page moves on at once, so the refusals may go unread; on `/scripts` the dialog stays for that. | B | S | |
| 40 | [`/scripts`](scripts.md) F3 | 15 | The site filter of the run dialog offers only the first 50 sites, and is missing when the read fails. | B | S | |
| 41 | [`/scripts`](scripts.md) F4 | 9 | The run dialog starts with online devices only, and tells how many offline ones it leaves out only when no device is left in the list. | B | S | |
| 42 | [`/scripts`](scripts.md) F5 | 3 | A script's runs cannot be opened from its row, and "Last run" is plain text. | B | S | |
| 43 | several, [SF2](#shared-faults) | 8 | A script cannot be scheduled from the dialog that runs it; the technician starts over in Automations. | A | L | |
| 44 | several, [SF4](#shared-faults) | 10 | The organization is missing, is only the word "Organization", or is plain text instead of a link. | B | M | |
| 45 | [`/flows/[id]`](flows-id.md) F3 | 2 | The script and the notification channel of a step are plain text; to open the script the technician searches for it. | B | M | |
| 46 | [`/flows/[id]`](flows-id.md) F7 | 11 | A flow cannot be found by its name in search. | B | M | |
| 47 | [`/flows/[id]/edit`](flows-id-edit.md) F3 | 9 | The parameters of a script are typed by hand as names and values; the form does not show which ones the script has. | B | M | |
| 48 | [`/flows`](flows.md) F4 | 6 | The list has no search and no filter, not even by status. | B | M | |
| 49 | [`/flows`](flows.md) F6 | 13 | No column can be sorted. | B | M | |
| 50 | [`/flows/runs/[runId]`](flows-runs-runId.md) F1 | 2 | The person who approved a step is shown as an id. | B | M | |
| 51 | [`/flows/runs/[runId]`](flows-runs-runId.md) F2 | 9 | A run that waits for approval opens Action approvals in general, not the request it waits for. | B | M | |
| 52 | [`/flows/runs/[runId]`](flows-runs-runId.md) F4 | 3 | A failed run cannot be started again from its own page. | B | M | |
| 53 | [`/flows/runs/[runId]`](flows-runs-runId.md) F5 | 2 | The devices and scripts of a step are only ids inside its raw input and output. | B | M | |
| 54 | [`/scripts/[id]`](scripts-id.md) F3 | 3 | The page of a script offers no Run on devices and no Delete; the technician goes back to the list. | B | M | |
| 55 | [`/scripts/[id]`](scripts-id.md) F4 | 13 | Earlier versions of a script cannot be seen or compared. | B | M | |
| 56 | [`/scripts/[id]/executions`](scripts-id-executions.md) F8 | 5 | Runs cannot be selected, so a run started on many devices by mistake is stopped one row at a time. | B | M | |
| 57 | [`/scripts/[id]/executions`](scripts-id-executions.md) F9 | 12 | Search, filters, sorting, page and the open run are lost on reload and are not in a shared link. | B | M | |
| 58 | [`/scripts`](scripts.md) F6 | 6 | The list cannot be filtered by status, organization or last run, and its filters are written by hand. | B | M | |
| 59 | several, [SF5](#shared-faults) | 13 | The page header is written by hand instead of `PageHeader`. | C | S | |
| 60 | several, [SF6](#shared-faults) | 4 | Fixed English words, and names from the code, are shown in every language. | C | S | |
| 61 | [`/ai-script-proposals/[proposalId]`](ai-script-proposals-proposalId.md) F3 | 15 | While it loads, the page is one line of text. | C | S | |
| 62 | [`/flows/[id]`](flows-id.md) F10 | 2 | "Created in Breeze AI" does not open the chat, though the page has its id. | C | S | |
| 63 | [`/flows/[id]/edit`](flows-id-edit.md) F7 | 4 | The page to create a flow is titled "New automation"; the page it then opens calls it a flow. | C | S | |
| 64 | [`/flows/[id]/edit`](flows-id-edit.md) F8 | 13 | The tabs are written by hand. | C | S | |
| 65 | [`/flows`](flows.md) F7 | 4 | The button says "New Automation" on a page of flows. | C | S | |
| 66 | [`/flows`](flows.md) F8 | 11 | Searching for "components" does not find the page. | C | S | |
| 67 | [`/flows/runs/[runId]`](flows-runs-runId.md) F6 | 4 | The cost of an AI step is always in the same format, and a cost below half a cent reads $0.00. | C | S | |
| 68 | [`/flows/runs/[runId]`](flows-runs-runId.md) F7 | 12 | The opened step is not in the address, so a link to a failed step shows it closed. | C | S | |
| 69 | [`/flows/runs/[runId]`](flows-runs-runId.md) F8 | 15 | When a step's details do not load there is no Retry; closing and opening the step reads them again. | C | S | |
| 70 | [`/scripts/[id]`](scripts-id.md) F7 | 9 | Save is not sent through `runAction`; a refused save is told in a banner above a long form. | C | S | |
| 71 | [`/scripts/[id]`](scripts-id.md) F9 | 15 | When the sessions of the test device cannot be read, the choice of session offers only "any active session", with no word about the failure. | C | S | |
| 72 | [`/scripts/[id]/executions`](scripts-id-executions.md) F10 | 15 | A run without an exit code can show an empty red mark. | C | S | |
| 73 | [`/scripts/[id]/executions`](scripts-id-executions.md) F12 | 2 | The device in the details window is plain text and its hostname; in the list it is a link with its display name. | C | S | |
| 74 | [`/scripts/[id]/executions`](scripts-id-executions.md) F13 | 14 | The details window is written by hand. | C | S | |
| 75 | [`/scripts`](scripts.md) F7 | 6 | Choosing "System" in the origin filter opens the library window instead of filtering. | C | S | |
| 76 | [`/scripts`](scripts.md) F8 | 2 | The script name is a button, so it cannot be opened in a new tab. | C | S | |
| 77 | [`/scripts`](scripts.md) F9 | 10 | The organization has no column of its own; it is a badge beside the name and cannot be sorted. | C | S | |
| 78 | [`/scripts`](scripts.md) F11 | 9 | An import that wrote nothing, or had errors, ends in a green box with a check mark. | C | S | |
| 79 | [`/scripts`](scripts.md) F12 | 12 | The library, export, import and run windows are not in the address. | C | S | |
| 80 | [`/scripts`](scripts.md) F13 | 14 | Three windows are written by hand: library, export and import. | C | S | |
| 81 | [`/scripts`](scripts.md) F14 | 15 | When the list cannot be read again after a delete, an import or a bulk action, the old list stays without a word. | C | S | |
| 82 | [`/ai-script-proposals/[proposalId]`](ai-script-proposals-proposalId.md) F4 | 1 | One proposal has two views that show different things: this page, and the card that every other link opens. | C | M | |
| 83 | [`/flows/[id]`](flows-id.md) F8 | 4 | The schedule is shown as a cron expression. | C | M | |
| 84 | [`/flows/[id]`](flows-id.md) F9 | 13 | The tabs and the row of buttons are written by hand. | C | M | |
| 85 | [`/scripts/[id]`](scripts-id.md) F6 | 14 | Leaving with unsaved edits asks in a browser window instead of `ConfirmDialog`. | C | M | |
| 86 | [`/scripts/[id]`](scripts-id.md) F8 | 2 | The person who approved the script is plain text, and an id when the name is missing. | C | M | |
| 87 | [`/scripts/[id]/executions`](scripts-id-executions.md) F11 | 1 | The runs of a script and the runs of a device are drawn by two different tables. | C | M | |
| 88 | [`/scripts`](scripts.md) F10 | 9 | A delete waits five seconds in the page; a reload or a closed tab in that time drops it, though the message said "Deleting". | C | M | |

## Scenarios

From `docs/agents/ui-coherence.md` §4. Read in code only; none was run in the app.

- S3, see ten devices with an unwanted application in Software Inventory, select them, and remove it or run a script, on that page: partly. The application's drawer is the shared device list with selection and Remove from devices (`components/software/ApplicationDevicesDrawer.tsx:300-321`). Run script is not offered there: the drawer passes a handler for Deploy software only (`:35-37`).
- S7, queue a script for an offline device from the device's own page and see it waiting: passes in code. Run script stays on for an offline device (`components/devices/DeviceActions.tsx:521-527`), and the page opens the waiting run (`components/devices/DeviceDetailPage.tsx:861-873`).
- S8, schedule the same script weekly from the dialog that runs it now: fails. The dialog has no time choice (SF2).
- S10, find custom fields by typing "UDF", and Automations by typing "jobs": half. "jobs" finds the Jobs tab of Automations (`lib/paletteIndex.ts:36` and `:155-157`). "UDF" finds nothing: settings are matched by title and description only (`lib/settingsSearch.ts:35-38`), and the entry has neither the word nor a description (`lib/settingsCatalog.ts:106`).
