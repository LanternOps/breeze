# Handoff: organization users get the service desk mode of their partner

**Branch:** `fix/organization-users-module-mode` (merged with `origin/main`, pushed). **No pull request was opened, no comment was posted**, as the brief asked. The text is under "Pull request text".

## What the brief asked for, and where it stands

1. **API** — done. `GET /users/me` answers `serviceManagementMode`, from `getServiceManagementMode`. The partner id is the session's own, which for an organization session is the partner that owns the organization. An organization user's database context does not see the partner row (checked with the unprivileged role), so the value is read in the system-context block that this route already has for the partner's default language. No second context is opened. Partner users get the field too.
2. **Web** — done, with one deviation (below). The store takes the mode from this answer for organization users. Partner users keep `GET /orgs/partners/me`. A missing or unknown value counts as `native`.
3. **No flash, and nothing taken over** — done, see "First load".
4. **Readers of the mode** — listed below. All are right for organization users; none needed a fix.
5. **No checks on other routes** — none added.
6. **Docs** — one sentence added. No contract test asked for a new docs index, so it was not rebuilt.

## First load

- **First sign-in in a browser:** the menu shows neither Tickets nor Service & Billing until the answer is there. The pages need a permission, and the permissions come with the same answer, so mode and permissions are applied together.
- **A session that was already open and never learned the mode** (once, after the upgrade): the menu shows the pages until the answer. Unknown counts as `native`, as everywhere else; hiding a module that the partner uses is worse than one short appearance.
- **Every later load:** the last mode kept in the browser, then the fresh answer.
- **A failed read:** the last known mode stays.
- **Sign-out:** the mode in memory and in the browser goes back to `native`. Sign-out does not reload the page, and `clearOrgContext` in `orgStore.ts` is not called by a sign-out, so a logout hook now does this.
- **Expired session, then another person:** an organization user or a system session starts from its own value or `native`.

## Deviations

1. **The shell does not read `/users/me` on every load.** The brief says to use the read that the shell already makes at load. That read happens at sign-in, and on a load only when the stored user has no permissions. With it alone, a person with an open session would learn a changed mode only at the next sign-in, in both directions. So the shell component that owns that read (`AuthOverlay`, kept across page changes) now also makes it for organization users: at most one per document and session, none when a sign-in on this document already asked, no retry after a failure. No page got a request. It is a new request on a full page load for these users.
2. `openapi.ts` describes the new field.
3. The stale comment about the source of the mode in `OrganizationRecordPage.tsx` is corrected.

## Readers of `serviceManagementMode` in `apps/web/src`

| Reader | Right for organization users | Why |
|---|---|---|
| `layout/Sidebar.tsx` | yes | Tickets, the Service & Billing area and pins only in `native` |
| `layout/CommandPalette.tsx` | yes | store mode for pages, tickets and record tabs |
| `layout/OrgSwitcher.tsx`, `orgSwitcherDestinations.ts` | yes | the record's tab rule; `external` keeps Tickets by design |
| `lib/navVisibility.ts`, `lib/navGates.ts` | yes | shared gate, anything but `native` hides the module |
| `dashboard/dashboardLinks.ts` | yes | through the shared gate |
| `settings/SettingsCatalog.tsx` | yes | through the shared gate |
| `alerts/AlertsPage.tsx`, `AlertDetails.tsx`, `CorrelatedAlertGroups.tsx` | yes | "Create ticket" only in `native` |
| `alerts/AlertDetailPage.tsx` | yes | `off`: no button; `external`: the PSA button, whose route takes organization users |
| `organizations/record/OrganizationRecordPage.tsx`, `OrgOverviewTab.tsx`, `orgRecordTabs.ts` | yes | tabs and figures follow the store |
| `organizations/board/OrganizationsBoardPage.tsx`, `useAccountReadiness.ts`, `lib/orgReadiness.ts` | yes | uses the readiness answer, else the store |
| `monitoring/MonitorEditor.tsx` | not affected | partner users only, own read |
| `settings/PartnerModulesCard.tsx`, `PartnerSettingsPage.tsx`, `usePartnersMeUnit.ts` | not affected | the partner's own settings |
| `psa/PsaAlertTicketingCard.tsx` | not affected | a field of its own API answer |

The table comes from reading the code. The Sidebar row is also covered by the new tests.

## Review

Review run: in-session reviewer subagent. No blocking defect in the diff.

- Fixed: a system session could keep the mode an expired session left behind; the stale comment; two test gaps (the single read, and that `/users/me` never decides for partner users).
- Not changed: see decision 2.

## Checks

| Check | Result |
|---|---|
| API `routes/users.test.ts`, `services/serviceManagement.test.ts` | 224 passed, 2 files |
| Integration, as the unprivileged role: `usersMe*`, `partnersServiceManagementMode` | 13 passed, 4 files |
| API contract tests (`vitest run contract`) | 9651 passed, 3 skipped, 292 files |
| Web `stores/`, `components/auth/` | 1436 passed, 88 files |
| Web `components/layout/` | 643 passed, 61 files |
| Web readers: alerts, organizations, monitor editor, dashboard, partner settings, navigation, palette and settings libs, `lib/__tests__` | 3769 passed, 1 todo, 244 files |
| `pnpm pre-pr` | 63 passed, 1 failed: the API typecheck, stopped for lack of memory. Web and docs typechecks pass |
| API typecheck, in parts | source project passes; the two changed test files pass; **the whole test project did not finish and is left to CI** |

The integration and contract suites, and `pre-pr`, ran on the branch with an earlier `main` merged in. After the last merge of `main` (backup, monitoring and compose files) these ran again and pass: the two API unit files (224), the Sidebar, auth store, org store and AuthOverlay suites (523, 32 files), the API source typecheck and the check of the two changed test files. The web reader suites ran before the first merge and before the last small web change; the suites that cover that change ran again after it.

## Seen red first

- Route tests: 7 of 8 failed because the field was missing. The eighth (no field for a session without a partner) is a guard.
- Integration test: failed because the field was missing.
- Web tests: 8 of the first 11 failed because the mode stayed `native` or an old `off` stayed. The other 3 are guards: the open session that never learned the mode, the kept mode on later loads, the partner user's own read.
- Tests added after the implementation were checked by breaking the code: without the logout hook, without the system case, with `/users/me` applied to partner users, and without the once-per-session guard, one test fails each time.

## Not verified

- No browser run with a real organization user.
- That the menu never *paints* the pages at sign-in is tested in jsdom, which cannot tell a layout effect from a normal one.
- The whole API and web unit suites and the full integration suite were left to CI.

## Refused calls

None.

## Decisions for the owner

1. **The extra `/users/me` read** on a full page load for organization users (deviation 1). Recommended: keep it. Without it a changed mode waits for the next sign-in.
2. **Expired session, then a partner user of another partner in the same browser:** the old mode is used until that user's own `/orgs/partners/me` answers, as today. Left alone, because the brief keeps the partner path as it is.
3. **Places that offer tickets without reading the mode, for every kind of user:** the keyboard shortcuts in `lib/keyboard/goToShortcuts.ts`, the Tickets tab of a device, "Create ticket" in the vulnerability drawers and in the workspace chat. Not part of this brief. Recommended: one follow-up for all of them.

One private note for the orchestrator: file to look at `apps/api/src/services/serviceManagement.ts`.

## Release note

Organization users now see the service desk mode of their MSP: when the service desk is off, Tickets, Service & Billing and "Create ticket" on alerts are gone for them too.

## Pull request text

**Title:** `fix: organization users get the service desk mode of their partner`

````markdown
## Summary

- `GET /users/me` answers `serviceManagementMode`, the mode of the caller's partner. For an organization user that is the partner that owns the organization. The partner comes from the session, and nothing else of it is answered.
- The web takes the mode from this answer for organization users, so the menu, the command palette, the organization record and the ticket actions on alerts follow the partner's choice. Partner users keep `GET /orgs/partners/me`.
- A missing or unknown value counts as `native`, so an older server changes nothing.
- The shell reads `/users/me` for organization users at most once per document and session; no page makes a request of its own. On a first sign-in the mode is applied together with the permissions, so the pages do not flash. A sign-out resets the mode.

This is a product switch, not a permission: no route gets a new check.

## Linked Issues

Closes #16049

## Merge Danger

**Door:** two-way (revert the PR; no migration)

**Blast radius:** the menu and the ticket actions of organization users

## Type of Change

- [x] Bug fix

## Testing

- [x] Added new tests

| Check | Result |
|---|---|
| API `routes/users.test.ts`, `services/serviceManagement.test.ts` | 224 passed, 2 files |
| Integration, as the unprivileged role: `usersMe*`, `partnersServiceManagementMode` | 13 passed, 4 files |
| API contract tests (`vitest run contract`) | 9651 passed, 3 skipped, 292 files |
| Web `stores/`, `components/auth/` | 1436 passed, 88 files |
| Web `components/layout/` | 643 passed, 61 files |
| Web readers: alerts, organizations, monitor editor, dashboard, partner settings, navigation, palette and settings libs, `lib/__tests__` | 3769 passed, 1 todo, 244 files |
| `pnpm pre-pr` | 63 passed, 1 failed: the API typecheck, stopped for lack of memory. Web and docs typechecks pass |
| API typecheck, in parts | source project passes; the two changed test files pass; **the whole test project did not finish and is left to CI** |

**Not verified**

- No browser run with a real organization user.
- That the pages are never painted at sign-in is tested in jsdom, not in a real browser.
- The whole API and web unit suites and the full integration suite are left to CI.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included
- UI coherence: no new page, list, table, filter, tab strip, overlay or text. Hand-written parts added: 0.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
````
