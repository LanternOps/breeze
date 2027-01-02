| Point | Result |
|---|---|
| 11 Ticket shows its running timer and offers no stop | **fixed now**: Stop timer stands in place of Start timer while this person's timer runs on this ticket; header and ticket share one state. Resolving was not part of this package. |
| 13 Rows do not say what is invoiced | **fixed now**: "Invoiced" on each billed time row. Parts and the total were not part of this package. |
| 14 No way from the ticket to its entry | **fixed now**: each row has its date, and the date is a link to the entry on the timesheet for a person who may open it. |
| 25 Wrong message after saving time | **fixed now** in the header, on the ticket and in Log time (also Log time on the timesheet, which uses the same form). Editing on the timesheet: lines below. |
| 20 A device that is off installs days later | **fixed now** for a maintenance window. For a fixed time: lines below. |
| 21 Nobody sees when planned deployments start | **fixed now** in the list, for a deployment with a fixed time. Wizard: lines below. A deployment for a maintenance window: see deviation 4. |
| 18 Alert and ticket lose each other | **fixed now**: "Open ticket" in the message after Create ticket, and a link in the dialog when the alert has a ticket already. |

Branch `fix/timer-and-handovers`, from `origin/fix/shared-parts-joined-39`. One commit for each point, then two commits with what the review and the checks found.

## Deviations

1. **Stop on the ticket opens the stop window of the header; it does not stop at once.** `docs/agents/ui-coherence.md`, rule 8: one action, one dialog. The note, Billable and the messages are the same from both places. Focus returns to the ticket's button.
2. **The date on a row is the day under which the timesheet lists the entry (UTC).** Otherwise the link could open another day than the one it names.
3. **The dialog of an alert that has a ticket reads `GET /alerts/:id/tickets` itself.** The pages that open it know only that there is a ticket, and they belong to others. If the read fails, or without the right to read tickets, the dialog says what it says today.
4. **No start time in the list for a deployment for a maintenance window, nor for the rows of fleet requests.** The list answer does not carry it. It needs the API.
5. **Start on the ticket reads the running timer first.** If it already runs on this ticket (started on the phone or in another tab), nothing is sent, the page says so and the button becomes Stop. If that read fails, Start works as today.
6. **Found on the way and fixed:** two quick presses on "Stop & save" sent two requests.
7. "Waiting", "Invoiced" and the other states of a row stand on a line of their own, so that they fit on a small screen.
8. Left: a start or stop on the ticket loads its rows and totals twice. It costs requests and shows nothing wrong.

## Checks

All on the final code.

| Check | Result |
|---|---|
| Web tests: the folders changed (tickets, time, software, alerts, lib, locales) and every web test that reads the source from disk | 774 files of 774 passed, 14,297 tests passed, 1 marked "todo"; the web app has 3,657 test files in all |
| `npx astro check` in `apps/web` | 7,179 files, 0 errors, 0 warnings |
| `pnpm pre-pr` | 77 of 78 checks passed in the run. The Go linter failed because the header `pcap.h` was not installed here; after installing `libpcap-dev` the same command, run alone, found 0 issues. This branch changes no Go file. The whole of `pre-pr` was not repeated. |
| In a browser | nothing was looked at; list below |

No file under `apps/api` changed, so no API, contract or integration test was run.

## Seen red first

| Point | Red before the change |
|---|---|
| 11 | 10 tests: no Stop on the ticket, header and ticket not in step, two requests on a double press |
| 25 | 5 tests: no word about the approval, the old note kept |
| 13, 14 | 5 tests, and the missing module for the address |
| 20, 21 | 2 tests |
| 18 | 4 tests: no link in the message, none in the dialog |
| After the review | 6 tests: a second Start after a start elsewhere, a failed read after a start, a late read after a stop, an old reading when a ticket opens, a held key, a start time on a window deployment |
| After the first full run | `no-bare-hash-anchor.test.ts`: the link on the time row did not claim its click |

One reviewer read the finished difference, one round: 7 findings, 5 fixed, 2 left (deviation 8 and decision 1).

## To look at in a browser

1. **Ticket, Time & billing.** Data: a ticket, a person who may log time, no running timer. Press Start timer: the button becomes Stop timer and the header shows the clock at the same moment. Press Stop timer: the header's window opens; Escape brings focus back to the button.
2. **Two tabs.** Data: the same ticket open in two tabs. Start in the first, then press Start in the second without reloading: a warning, no second row, the button is Stop. Stop in the first, then Stop & save in the second: it says that the timer has already been stopped.
3. **Stop window on a phone width (375 px).** Data: a timer that runs on the ticket. Open it from the ticket: it is fully visible and not behind the ticket's panel.
4. **Time rows at 375 px.** Data: a ticket with one invoiced entry, one that waits for approval, one that runs, one with a long note. Nothing overflows; each row has its date.
5. **Link to the timesheet.** Data: an own entry from an earlier week, and one of a colleague. The own date opens that week and marks the entry. The colleague's date is a link for an administrator and plain text for a technician.
6. **Held time.** Data: a customer with a limit above which time waits for approval. Log more than that, and stop a timer above it: both messages say that it waits for the customer's approval.
7. **Emptied note.** Data: a running timer with a note. Empty the note in the stop window and save: the row has no note.
8. **Deployment list.** Data: a deployment planned with a fixed time, one for a maintenance window, one that is finished. Only the first has "Scheduled for …" under its status; look at the column's width at 375 px and in German.
9. **Wizard, Next maintenance window.** Data: an organization with a maintenance window. Under the window stands the sentence about devices that are off.
10. **Ticket from an alert.** Data: an open alert without a ticket. Create the ticket: "Open ticket" in the message leads to it, and can be reached by keyboard before the message goes. Open Create ticket for the same alert again: the warning has the link.

## Decisions for the owner

1. **"Up to 7 days later" is the standard, and an installation can change it** (`DEVICE_COMMAND_QUEUE_TTL_HOURS`). The sentence stands as decided. Recommendation: "by default up to 7 days later", in all 8 languages.
2. **Should the list say when a deployment for a maintenance window starts?** Recommendation: yes, with the next change to the API; the list answer then needs the start of the window.

## Lines for files of others

**`apps/web/src/components/time/TimesheetPage.tsx`** (point 25, editing an entry)

```ts
import { onTimerChanged, deleteTimeEntryAction, withApprovalHold } from '../../lib/timerActions';

/** The answer to an edit. `approvalReset`: the entry was approved, and no longer is. `approvalHold`: it waits for the customer. */
type SavedEntry = Partial<TsEntry> & { approvalReset?: true; approvalHold?: unknown };

// in saveEdit, successMessage: every sentence already goes through this function
const withApproval = (sentence: string) => withApprovalHold(approval ? `${sentence} ${approval}` : sentence, answer.data);
```

and the last return of the same function:

```ts
return withApproval(approval ? `${updated}.` : updated);
```

**`apps/web/src/components/billing/shared/MissingRateList.tsx`** (point 14, one address instead of two)

```ts
import { timesheetEntryHref } from '../../../lib/timesheetEntryHref'; // in place of the import of timesheetWeekOf

function timesheetHref({ day, technicianId, timeEntryId }: MissingRateEntry): string {
  if (!day || !technicianId) return '/timesheet';
  return timesheetEntryHref(timeEntryId, day, technicianId);
}
```

**`apps/web/src/components/software/DeploymentWizard.tsx`** (points 20 and 21, "Schedule for later"; both texts exist in all 8 languages)

On the input `deployment-scheduled-at`:

```tsx
aria-describedby={startIsPast ? "deployment-scheduled-at-error deployment-scheduled-at-note" : "deployment-scheduled-at-note"}
```

After the error, in the same block:

```tsx
<p id="deployment-scheduled-at-note" className="mt-2 text-xs text-muted-foreground">
  {i18n.t("policies:software.deploymentWizard.windowTimeZone", { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone })}{" "}
  {i18n.t("policies:software.deploymentWizard.offlineDevicesNote")}
</p>
```

**Documentation** (`apps/docs/src/content/docs/features/`)

- `ticketing.mdx`, "Timer widget", after the first paragraph: "While your timer runs on a ticket, the ticket shows **Stop timer** in place of **Start timer**. It opens the same window as the stop icon in the header. If the time is over the customer's limit, the message after saving says that it waits for the customer's approval."
- `ticketing.mdx`, "Manual time entry", at the end: "Each entry on the ticket shows its date and, once it is on an invoice, **Invoiced**. The date opens the entry on the timesheet: your own, or as an administrator that of any technician."
- `ticketing.mdx`, "From an alert", at the end: "The message after creating it has **Open ticket**."
- `alerts.mdx`, "Create ticket", after the first sentence: "The message afterwards opens the ticket. If the alert has a ticket already, the form says so and links to it."
- `deployments.mdx`, step 5, at the end: "Times are in the time zone of your browser. Devices that are off at the start install when they come back, up to 7 days later." (The first sentence is shown in the wizard for a fixed time only after the lines above.)
- `deployments.mdx`, after "Deployments created this way …": "A deployment planned for a fixed time shows when it starts under its status."

## Release note

- A ticket now offers **Stop timer** while your timer runs on it, and does not split the work when the timer was started elsewhere.
- Time entries on a ticket show their date, a link to the timesheet and **Invoiced** once they are billed.
- The message after saving time says when it waits for the customer's approval, and a note that you empty before stopping stays empty.
- The list of deployments shows when a planned deployment starts, and the maintenance window step says what happens to devices that are off.
- After creating a ticket from an alert you can open it from the message; an alert that has a ticket already links to it.

## Pull request text

**fix(web): the ticket stops its timer, its rows say what is invoiced, and planned deployments say when they start**

Refs #14905

**What changes**

- **Ticket, Time & billing:** Stop timer stands in place of Start timer while the person's own timer runs on this ticket. It opens the stop window of the header. Header and ticket read one shared state (`lib/timerActions.ts`). Start asks for the running timer first, so a timer started on the phone is not split in two entries.
- **Time rows:** the date, a link to the entry on the timesheet for a person who may open it (`lib/timesheetEntryHref.ts`), and "Invoiced" on a billed row.
- **Saving time:** the message says when the time waits for the customer's approval. The note is sent as it stands, also when it was emptied. Two quick presses on "Stop & save" send one request.
- **Deployments:** the list says when a deployment with a fixed time starts. The maintenance window step says that devices that are off install later.
- **Alerts:** the message after Create ticket opens the ticket, and the dialog links to a ticket that the alert has already.

**How it was checked**

Tests were written first and seen red. 774 web test files passed (the changed folders and all tests that read the source), `astro check` has no errors, and the checks of `pnpm pre-pr` passed. Not yet looked at in a browser. Web only: no API change, no migration, no setting. New texts are in all 8 languages.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
