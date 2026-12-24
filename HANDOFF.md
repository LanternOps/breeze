# Handoff: cloud-states-devices-tickets

- **PR:** #15223, https://github.com/LanternOps/breeze/pull/15223
- **Branch:** `fix/failed-reads-devices-tickets-alerts` (web only)

## Findings: done / not done

| Page | Finding | State | Note |
|---|---|---|---|
| `/devices/[id]` | F9 | done | |
| `/devices/[id]`, `/security/encryption` | F10, F3 | done, one gap | A refused OneDrive read still reads as a fault with Retry: `lib/api/onedrive.ts` throws a plain Error without the status and is outside the allowed files. If it threw `HttpError`, the tab would show no access with no further change |
| `/devices/[id]` | F28 | done | Failed numbers read "Unknown" (`MissingValue unknown`), not a dash: the part prints the word. On Peripherals the error stands in the place of each list, not as a warning above it |
| `/devices` | F16, F17 | done | |
| `/devices/unassigned` | F6 | done | |
| `/tickets` | F16, F17, F18 | done | Whether any ticket exists at all is not read, so "No tickets yet" is gone |
| `/tickets/new` | F4 | done | `loadTicketRequesters` became the hook `useTicketRequesters`, so each list says its own failure; `TicketRequesterBlock` and `TicketRequesterOptions` follow |
| `/tickets/import` | F2, F3, F6 | done | The step components also stopped saying "no window" / "you own no principal" after a failed read |
| `/tickets/[id]` | F15 | done | Needed `useTicketEndpoint.ts` and `TicketEndpointLine.tsx` (the narrow line also said "No one signed in") |
| Alerts on a ticket | "One more" | done | Suppress, End suppression, Dismiss in `ActionMenu`; permission and states as in `AlertList` |
| `/timesheet` | F10 | done | 403 stays hidden |
| `/alerts` | F9, F25 | done | |
| `/alerts/[id]` | F7, F8, F14 | done | Drawn by `RecordState`; without its Retry on a refusal, as the brief asks. Linked tickets were given the same treatment |
| `/alerts/correlations` | F6, F18 | done | Premise partly wrong: the console has no switch for alert correlation. The text names the setting and links to the alerts |
| `/alerts/delivery` | F6, F13 | done | Also the two drawers and the monitor editor |
| `/alerts/monitors` | F4 (rest), F15 | done | |
| `/alerts/monitors/[id]` | F6, F11 (rest) | done | An opened device without episodes read "No devices are covered by this monitor yet"; it has its own text now |

Left as it is (not in the tables): the group and monitor choices in the Deploy dialog show an error without Retry; a failed organization list on `/tickets/new` offers Retry on a refusal too; the notice for a failed refresh on `/alerts/correlations` has no Retry; the API client of the vulnerabilities reads an answer without a list as empty.

## Review

Review run: in-session reviewer subagent, one round. Fixed:
1. Vulnerabilities could stay on "loading" when the filter changed while an action ran.
2. Linked tickets on `/alerts/[id]` offered Retry on a refusal.
3. An answer without a list read as "all clear" or empty: alerts, a device's alerts, merge candidates, review queue.
4. The two delivery drawers lost focus on Retry; the refresh notice on `/alerts` had no Retry.
5. Ticket import could take a late answer for a source that was left.

Not fixed: the OneDrive client and the items under "Left as it is" above; Start in ticket import stays enabled when the first read of the runs failed (the notice says so, the server refuses a second active run).

## Checks

| Check | Result |
|---|---|
| Changed web test files, `src/locales`, `src/lib` guards, final tree | 123 files, 2245 passed, 1 todo |
| All suites of `alerts`, `monitoring`, `ticketImport`, `tickets`, `time` (before the review fixes) | 193 files, 3149 passed, 2 failed: they expected Retry on 403 and 422, and were changed |
| Suites that mount the changed device, backup, security parts and the automation editor, with locale and guard suites (before the review fixes) | 181 files, 2961 passed, 3 failed: one asserted the exact call (adapted), one was a wrong test id in a new test (fixed), one is the time limit below |
| `alerts`, `ticketImport`, touched ticket and device suites after the review fixes | 1099 passed, 1 failed: the time limit below |
| `EncryptionPage` "labels ZFS ... in every locale" | Passes alone, on the branch and on the sources of `main`. It needs most of its 5 s limit alone and ran over it under parallel load. Not changed here |
| `cd apps/api && npx vitest run contract` | 286 files, 9491 passed, 3 skipped |
| `pnpm pre-pr` | 57 passed, 0 failed, 0 skipped (eslint, web typecheck, Node contracts) |
| API typecheck | Not run: nothing in `apps/api` changed |

## Seen red

The changed test files were run against the sources of `main` (only non-test files put back): 193 tests failed, 611 passed. On the branch all pass.

## Not verified

- No browser run.
- Whole web and API suites, integration suites: left to CI.
- Translations were not read by native speakers.

## Refused calls

None.

## Decisions for the owner

- Ticket import, categories refused (403): Save is allowed, saved categories stay, and the notice says so. The alternative is to block Save for good for that person.
- `/tickets/new`, contacts refused (403): said in muted text at the field. Before, it was silent on purpose.
- Escalation drawer: Save stays blocked when the users could not be read, as before.
- `useListLoad` / `ListLoadNotice` now know a refusal; the automation editor's pickers get that too.
- Should `lib/api/onedrive.ts` carry the status, as the other API clients do? One small change.
