# Handoff: groups script dialog and organization record

- **PR:** #15129, https://github.com/LanternOps/breeze/pull/15129
- **Branch:** `fix/groups-script-and-org-record`, base `main`. One commit per group, then two fix commits and a merge of `main`.
- **Premise:** held. `DeviceGroupsPage.tsx` had its own dialog and sent only `deviceIds`; `ScriptPickerModal` hands over the script, the run-as choice and the parameters.

## Points

Paths are under `apps/web/src/components/`.

| Point | State | Note |
|---|---|---|
| Groups F1, F3 | done | `devices/GroupScriptRun.tsx` uses `ScriptPickerModal`, which is unchanged |
| Groups F17 | done | the message has "View runs", which opens the runs of that script |
| Groups F4, F7 | done | the card and the chooser say when they show only part, and read the rest; a failed read has Retry |
| Groups F5 | done | devices of a static group are links |
| Groups F8 | done | a move says that it worked, was refused, stopped half way, or is not known |
| Groups F14 | done | with all organizations in view each group names its organization |
| Groups F22 | done | the policy is a link for a person who may open it |
| Record F2 | done | maintenance, quarantined, updating and pending are counted apart, with the words of the Devices tab; removed devices stay out |
| Record F3 | done | the list asks for active and acknowledged alerts and shows each status. If the tile counts some and the list is empty, the card says so and offers Retry |
| Record F4 | done | "Showing 10 of N"; the link opens these alerts, filtered. See "Decisions" for a new tab |
| Record F8 | done | uses `fetchAllSites` |
| Record F10 | not done | `main` has no helper that reads every page of contracts, and the brief said to leave it then |
| Record F15 | done | asks for showing and for hiding |
| Record F16 | partly | e-mail, phone and site are links. Actor and resource are links only where the answer carries their ids: the search answer does, the plain list does not |
| Record F21 | done | "<organization> was restored." |
| Record F22 | done | contact and document |
| Record F24 | done | the switcher is read again. If the header showed the organization that is gone, it goes to all organizations |
| Record F27 | done | both lists say when they stop at the limit; a failed read has Retry |

## The request of a script run on groups

Before:

```
POST /scripts/:id/execute
{ "deviceIds": [...] }
```

After, the same body as the device list sends:

```
POST /scripts/:id/execute
{ "deviceIds": [...], "parameters": {...}, "runAs": "..." }
```

`parameters` is left out when the script has none. `GET /device-groups/:id/devices` is read for every chosen group before the question, and again when the person confirms. If the devices differ, nothing is sent and the question is shown again with the new number.

## What each new question does when it is confirmed

| Question | Code | Effect |
|---|---|---|
| Run a script on groups | `devices/GroupScriptRun.tsx:156` (`send`) | reads the members again, then one `POST /scripts/:id/execute` with the devices that the question counted |
| Show or hide a document in the portal | `organizations/record/OrgDocumentsTab.tsx:186` (`confirmChange`) | one `PATCH /orgs/:org/documents/:id` with the value that the question named |
| Delete a document | the same function | one `DELETE /orgs/:org/documents/:id` |
| Delete a contact | `settings/ContactsCard.tsx:397` (`confirmDelete`) | one `DELETE /orgs/contacts/:id` |

Each holds the record it named, blocks a second press with a ref or the dialog's own latch, and closes when the organization at the top changes.

## What a person sees differently

- Groups: the normal script dialog with run-as and parameters, then a question with the groups and the number of devices. Without the right to run scripts the action is not there.
- Groups: device links, organization names, policy links, and a message after every move.
- Group form: in the all-organizations view, devices are offered only after an organization is chosen. Changing it drops the ticks.
- Record, Overview: device states under their own names; the status of each critical alert.
- Record, Documents and Contacts: the shared question instead of the browser's, and a question before a document is shown or hidden in the portal.
- Header switcher: the offline number now leaves out devices in maintenance, quarantined, updating or pending. `layout/` was not changed; the number comes from the same summary.

## Release note

Running a script on device groups now offers the same choices as the device list, including run-as and parameters, and shows the groups and the number of devices before it starts. Static groups list all their members. The organization page counts devices in maintenance, quarantined, updating or pending apart from offline ones, lists the critical alerts that it counts, and asks before a document is shown to a customer in the portal.

## Review

Review run: in-session reviewer subagent. It read the diff and ran nothing.

Fixed:
- Ticked devices of another organization stayed selected when the owner organization changed.
- A failed second read after a move without an answer was hidden.
- "Was read again" was said before the read had ended; it now says "is being read again".
- Restore without an answer did not read the switcher again.
- After a merge the header could move to another customer.
- A device that had already left the first group was reported as still in it.
- French plurals, and a link to an organization page that a person of one organization cannot open.

Not fixed:
- Audit links in the plain list: needs an API change, which the brief rules out.
- The two existing problems under "Decisions".

## Checks

| Check | Result |
|---|---|
| `src/components/organizations` + `src/lib/i18n` | 987 passed |
| `DeviceGroupsPage*`, `DeviceGroupFormDialog*`, `ScriptPickerModal*` | 995 passed |
| `src/lib/__tests__` (guards) | 838 passed, 1 todo |
| `src/lib/i18n` + `src/locales` | 975 passed |
| Record page, documents, contacts, audit | 346 passed |
| API contract tests (`npx vitest run contract`) | 9467 passed, 3 skipped |
| `orgSummary` unit tests | 26 passed |
| `orgSummary.integration` on a real database | 2 passed |
| `pnpm pre-pr` | 58 passed, 1 failed: the API typecheck was killed for lack of memory, so it has no result here and is left to CI. The web typecheck (`astro check`) and lint passed |

At handoff CI was still running: no failed job, Lint green, Type Check and the test shards not finished.
`main` moved by two web commits after the last push. The branch merges with it without conflicts; it was not merged again.

## Seen red first

- Script run: 20 of 21 new tests.
- Static groups: 23 of 25 new tests.
- Record: 20 in `organizations/record`, 11 in contacts and audit, 2 in the API.
- Review findings: 6 of 6.
- The guard against comparing translated text caught a mistake in the group form, which is fixed.

## Refused calls

None.

## Not verified

- The API typecheck: it was killed for lack of memory. See the "Type Check" job on the pull request.
- No browser run.
- The complete API unit, web and integration suites (left to CI).
- The translations were not read by native speakers.

## Decisions for the owner

1. **Existing bug: "Reassign devices" when a group is deleted does nothing.** The page sends `reassignGroupId`, no API code reads it, and the message reports success. Implement it in the API or remove the choice?
2. **Actions that still say "failed" when no answer came:** group delete, group create and edit, policy assignment to groups, document upload and replace, contact save. A second try can create a duplicate. They were not named in the brief, so they are unchanged. Give them the same handling?
3. **F16:** may the plain audit list send the ids of actor and resource? The links then appear there too.
4. **F4:** a normal click opens the filtered alerts. In a new tab the filter is lost if the header shows another organization, because `useOrgIdParamSwitch` drops the hash when it switches. Changing that hook touches the alerts page.
5. **After a merge** the header goes to all organizations when it showed the one that is gone. The surviving organization would be the alternative. Archive still selects the first organization in the list.

One private note for the orchestrator: `apps/web/src/components/devices/GroupScriptRun.tsx`.
