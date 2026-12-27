# Handoff: actions that end in "Permission denied" are not offered

- PR: #15401, https://github.com/LanternOps/breeze/pull/15401 (branch `fix/actions-a-viewer-cannot-use`, base `main`). Not merged.
- Start condition (scripts list on the shared filter bar, #14890): not on main at first, arrived during the work; the scripts point was done after merging it.
- All points held on main; none was dropped. No API change, no new setting, no new words (so no locale change).
- No route was found that does not refuse such an action. No private note.

## Points

"Seen red" is the new test on the unfixed code.

| Point | Held | What changed | Test | Seen red |
|---|---|---|---|---|
| 1 Scripts list: Edit, Duplicate, Delete, bulk bar | yes | Actions carry `scripts:write` / `scripts:delete`; without both there are no tick boxes and no bulk bar | `scripts/ScriptList.permissions.test.tsx` | 4 failed, 2 passed |
| 2 Patches: Deploy | yes | `devices:execute` | `patches/PatchesPage.permissions.test.tsx` | 2 failed, 9 passed |
| 2 Software inventory: Create policy | yes | `devices:write`; an empty row menu goes away | `software/SoftwareInventory.permissions.test.tsx` | denied and loading cases failed |
| 3 Tickets: priority menu, other actions of the record | yes | Values stand as text; each action takes the permission of its route; keys `r`, `n`, `e`, `a` do nothing without `tickets:write` | `tickets/TicketWorkbench.permissions.test.tsx`; `a` in `tickets/TicketsPage.filterBar.test.tsx` | 8 failed, 1 passed; `a`: 2 failed |
| 4 Device: Cancel under Queued actions | yes | `devices:execute` | `devices/DeviceQueuedActions.permissions.test.tsx` | denied and loading cases failed |
| 4 Key dates: Add key date | yes | `contracts:write` | `organizations/record/OrgKeyDatesCard.test.tsx` | 3 failed |
| 5 Organizations and sites: add, create | yes | Add organization `organizations:write`; import also `sites:write` and full partner access; tabs: Add/Delete site, Add service and Apply template, Upload document, New ticket | `organizations/board/OrganizationsBoardPage.permissions.test.tsx`, `organizations/record/OrgRecordTabs.permissions.test.tsx` | 16 failed in the two files |
| 6 PSA connections | yes | `organizations:write`, import also `sites:write`; an empty Actions column goes away | `psa/PsaConnectionsPage.permissions.test.tsx` | 6 of the cases for the right reason |
| 6 API keys | yes | `organizations:write` for Create, Rotate, Revoke, tool list; View stays | `settings/ApiKeysPage.permissions.test.tsx` | 4 of the cases for the right reason |
| 6 Service principals, Rotate of a disabled one | yes | Rotate disabled with the tooltip of Issue key; every change needs `organizations:write` and full partner access | `settings/PartnerServicePrincipalsPage.permissions.test.tsx` | 4 of the cases for the right reason |
| 7 Discovery | yes | New profile, Edit, Delete, baselines, Link `devices:write`; Run a profile, Cancel scan `devices:execute`; Acknowledge, tick boxes, bulk bar `alerts:acknowledge` | `discovery/DiscoveryPage.permissions.test.tsx` | profiles 5, jobs 4, baselines 4, changes 5, reader 1 |

Paths are under `apps/web/src/components/`. In the three point 6 files, 3 further cases were red at first because of my own test (a button name, an answer shape, a missing test id); these do not count as evidence.

## Checks

| Check | Result |
|---|---|
| Whole web suite, 4 shards one at a time | 11736 / 13336 / 10742 / 10846 passed; 1 failed, 1 todo (shard 4) |
| That failure, `ComplianceDashboard.autoInstall` | caused by this branch: the test had no permission for Create Policy. Test user corrected; file 29 passed. Shard 4 as a whole was not run again |
| 52 test files of the branch after the last merge of main | 1266 passed |
| `pnpm pre-pr` after the last merge of main | 58 passed, 0 failed, 0 skipped (includes the web typecheck) |
| `eslint src` (web), before the last merge | clean |

## Review

One in-session reviewer subagent. No action hidden from a person who may use it. Fixed: the `a` key, two weak assertions. The rest is under "Decisions for the owner". The summary is a comment on the PR; `@strix-security review` was posted after the last push. Its answer was not waited for.

Refused calls: none. One difference from the brief: the comment `@strix-security review` was sent with that text as its whole body, but the tooling added the attribution footer below it. It was not edited. If the review did not start, post the comment by hand.

This file has two commits on the handoff branch, because this was found after the first push and the branch was not force-pushed.

## Not verified

- Nothing was looked at in a browser; no stack was started.
- The whole web suite was not repeated after the last merge of main (no file of this branch was in it).
- API, agent and integration suites were not run; none of their files changed.
- CI of the PR was not watched.

## Decisions for the owner

Each was left as it is, the conservative choice, unless it says otherwise.

1. Documents tab of an organization: Replace, Delete and the portal tick box are still offered to a reader. Only Upload was an "add" button.
2. Organizations board row menu: Archive, Restore, Merge are still offered.
3. Ticket queue: bulk bar, tick boxes and New ticket. Discovered assets: approve and dismiss with their tick boxes. Not named in the brief.
4. Patches: Approve, Decline, Unapprove stay disabled with a reason for a person without the permission (#14309), against the new rule of hiding.
5. Changed: a person who may only read a ticket no longer sees the AI suggestion and draft panels. Should they stay readable without buttons?
6. Changed: Edit and Delete of a comment show on own comments only, or on all with `tickets:manage`, as the server decides.
7. Revoked and expired API keys show no Rotate or Revoke, as before. The rule could also be read as: show them disabled with a reason. That needs new words.
8. PSA "Import companies" does not look at partner scope, as before.
9. Checklist ticks stay visible but disabled for a reader, because they show the state.
