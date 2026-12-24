# Handoff: work on an incident from its record

- PR: [#15215](https://github.com/LanternOps/breeze/pull/15215)
- Branch: `feat/incident-record-actions`, from `origin/main`. Not merged, no issue closed.

## Answers the brief asks for

### Who writes `incidents.timeline`, and how a note survives

| Writer | How it writes |
|---|---|
| `POST /incidents/:id/status`, `/notes` (new), `/close`, `/contain` | locks the incident (`lockIncidentForCaller`), then writes the timeline it read under the lock |
| `services/callerVerification/incidentLinks.ts` | locks, then writes |
| `services/networkIsolation/outcome.ts`, `services/incidentContainmentResults.ts` | lock, and append in SQL |
| `services/networkIsolation/reconcile.ts`, `POST /incidents/:id/evidence` | append in SQL |
| `jobs/incidentJobs.ts`, escalation pass | its compare-and-swap UPDATE holds the row and returns the timeline and status it goes on with |
| `jobs/incidentJobs.ts`, enrichment pass | writes only its marker |
| the places that create an incident | insert only |

`/close`, `/contain`, `/evidence` and the escalation pass were changed for this.

### Assigning an incident to a person: what the server would need

- A write route (for example `POST /incidents/:id/assign` with a user id or null), with `alerts:write` and MFA, on the locked incident.
- The check of the chosen person that creating an incident already does (`assertAssigneeEligible`, through `incidentReferenceError`).
- A list of the people who can be chosen, for the picker.
- A timeline entry with who assigned whom, an audit entry, and an event.
- A decision: who may be chosen, and whether that person is told.

`GET /incidents/:id` already returns `assigneeName`, and the header shows it.

### OpenAPI

The description had no incident paths. It now has status, notes and close, with an `Incident` schema. The other incident routes are still not in it.

## Review

Review run: in-session reviewer subagent. 14 findings, all minor. It read code and ran nothing.

Fixed: a note after a lost answer (the dialog now says that it may have been saved, and the text stays while you look at the timeline); the status event is published after the commit; the escalation entry has the status of that moment; the reason on a blocked Close; the register of two Italian texts, and three wrong or stiff translations; a hash that could not be copied says so; typed text stays when a dialog is left; tall dialogs scroll; the report's scroll area has a name; missing tests; the event lists in two guides.

Not changed:

- `incident.contained` has two payload shapes: a containment action sends the action and its status, a person's step sends the previous and the new status. Written down in `docs/guides/ADMIN_GUIDE.md`.
- One finding is in the private note below.

## Checks

| Check | Result |
|---|---|
| `npx vitest run contract` (apps/api) | 285 files, 9480 passed, 3 skipped |
| `npx vitest run src/routes/incident src/jobs/incidentJobs src/openapi` (apps/api) | 10 files, 158 passed |
| Integration, real PostgreSQL: the six `incident*` suites | 6 files, 43 passed; `incidentWorkflow` again after the last change: 11 passed |
| Web: incident components, `src/lib/__tests__`, `src/lib/i18n`, the shared record layout, `EntityLink`, network device parts | 135 files, 1918 passed, 1 todo |
| `pnpm pre-pr` | script contracts, ESLint and the web and docs typecheck passed; the API typecheck ran out of memory |
| API typecheck, on its own | the source half passed; of the test half only the six test files of this PR were checked, and passed |

The contract suite ran before the last review fixes; the contract suites that name incidents, events, the docs index or the OpenAPI description ran again after them and passed.

## Seen red before it was green

- API: the route tests before the routes existed (35 failed). Without the row lock, and with the escalation pass on its scanned timeline, 4 concurrency tests of the integration suite failed. Two people setting the same status at once failed without the lock, after that test was made stricter.
- API: "publishes only once the change is committed", and the escalation entry with the status read under the lock.
- Web: all 28 tests of the record page against the old page. After the review: 6 tests (reason on Close, lost answer for close and note, text kept when the dialog is left, hash that could not be copied).

## Refused calls

None.

## Not verified

- The page was not opened in a browser: layout, colours and small screens are not looked at.
- The translations were written without a native reader.
- After the last merge of `main` only the web suites of the incident page, the locales and the guards ran again (51 files, 968 passed); the API suites did not.
- The whole API unit suite, the whole web suite, the other integration suites and end-to-end tests: left to CI.
- The API typecheck of the test files this PR does not touch: left to CI, because it ran out of memory here.

## Decisions for the owner

1. Closing an incident that is already closed now answers 400. Before the first close there is no change.
2. A new event, `incident.status_changed`, for analyzing and recovering. `contained` publishes the existing `incident.contained`.
3. The timeline keeps `userId` and `userName` of who wrote a note, changed the status or closed. The name stays as it was that day.
4. A note cannot be changed or removed, and a closed incident takes notes.
5. The page opens on a new Overview tab (summary, what was learned, devices, isolation); the timeline is the second tab. The Beta mark stands beside the title and no longer inside the heading.
6. The time of a reversal comes from the timeline, because the actions table does not keep one. Without such an entry the page says "Reversed" and no time.
7. The new summary on close replaces the old one, as the server already did; the dialog says so.
8. The report downloads as plain text, not as a PDF.
9. The two new routes have no AI tool; `mcpCoverage.ts` lists them for a later wave.
10. The integration suite is registered under the core suites.

## For the orchestrator

One private note for the orchestrator: look at `apps/api/src/routes/incidentActions.ts`.
