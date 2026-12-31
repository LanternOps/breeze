# Handoff: organization users get the service desk mode of their partner (round 2)

**Branch:** `fix/organization-users-module-mode` (merged with `origin/main`, pushed). **No pull request was opened, no comment was posted**, as the brief asked. The text is under "Pull request text".

## Round 2: what was asked for, and where it stands

- **A. The switch counts for tickets on the server** — done, inside `getServiceManagementMode`: read as before, and only when that gives no row, once more with `readInSystemContext`. A partner or system context gets no second read and no second connection. A row that does not exist stays `native`. `/users/me` still opens one system context, in which the first read finds the row. The callers are listed below.
- **B. A mode never outlives its partner** — done. The partner id is persisted next to the mode; claims that name another partner reset it to `native`; a state without a partner id counts for the present partner; a `/users/me` answer is dropped when the token belongs to another user by then.
- **C. A partner user whom `partners/me` refuses with 403** — done. The value of `/users/me` counts then and only then. Users who can read `partners/me` get no additional request.
- **D. No needless change of `user`** — done, with a test on the object's identity. The banner is untouched.
- **Docs sentence "on every path"** — stays, and refusal on every path is now true. Two of the paths it names have no 409 of their own, by their design: the vulnerability route answers 200 with `success: false` and names the reason, and inbound email has nobody to answer, so the message ends as a failed one. The assistant's tool returns the same code as a tool result.

Round 1 (the `/users/me` field, the web store, no flash, the readers, the docs sentence) stands as accepted.

## Callers of `getServiceManagementMode` and `createTicket`

"Changes" means: the answer for some caller differs with this fix. "Own context" is the database context of the request.

| Caller | Context | Changes | How the refusal reaches the person |
|---|---|---|---|
| `POST /tickets` | own context | yes, organization users | 409, message and code |
| Alert → ticket (`routes/alerts/alerts.ts`) | own context | yes, organization users | 409, message; **code added** |
| Portal `POST /tickets` | organization context | yes, all portal users | 409, message; **code added** |
| Assistant chat → ticket (`routes/ai.ts`) | own context | yes, organization users | 409, message; **code added** |
| AI tool `manage_tickets` (create, from alert) | own context | yes, organization users | tool result with message and code |
| Vulnerability tickets | own context, savepoint per organization | yes, organization users | 200 `success: false`; **the message now names the reason** instead of "failed to create ticket" |
| Assist start, `routes/devices/assistStart.ts` (recipients and start) | own context | yes, organization users | `requests_off`: "not available" on the read, 409 on the start; both the first check and the gate are handled |
| Office add-in | partner | no | 409, message; **code added** |
| Partner API | partner | no | 409, message and code |
| Convert a held email (`routes/ticketConfig.ts`, AI tool `manage_ticket_inbox`) | partner or system | no | **fixed:** 409 with code instead of a 500. The claim, the ticket and the link now share one savepoint, so a refused conversion leaves the email in the review queue, also when the AI tool answers the refusal |
| Ticket import | partner | no | the item is listed as failed with the code |
| Assist request from a device: create, reply | system | no | 409 with code |
| Helper sign-in (`middleware/helperAuth.ts`) | system | no | the mode only decides whether requests are offered |
| `/users/me` | system | no | a value, no refusal |
| Account readiness | partner or system | no | a value, no refusal; its comment is still right |
| Planned work: deliverables, key dates | system, background | no | recorded without a ticket, one warning in the log |
| Trust page access request | system, background | no | the request goes on without a ticket, one warning in the log |
| Inbound email | system, background | no | no person; the message ends as failed |
| AI Operator task ticket (`aiOperator/humanWorkService.ts`) | system, background | no | no person; the job fails, see decision 1 |

## First load

- **First sign-in in a browser:** the menu shows neither Tickets nor Service & Billing until the answer is there. The pages need a permission, and the permissions come with the same answer, so mode and permissions are applied together.
- **A session that was already open and never learned the mode** (once, after the upgrade): the menu shows the pages until the answer. Unknown counts as `native`, as everywhere else; hiding a module that the partner uses is worse than one short appearance.
- **Every later load:** the last mode kept in the browser, then the fresh answer.
- **A failed read:** the last known mode stays.
- **Sign-out:** the mode in memory and in the browser goes back to `native`. Sign-out does not reload the page, and `clearOrgContext` in `orgStore.ts` is not called by a sign-out, so a logout hook now does this.
- **Expired session, another tab, another person:** the mode carries the partner it was learned for. As soon as the token names another partner, the menu starts at `native` again. A colleague of the same partner keeps the value.
- **A state kept by an earlier version** has no partner: it counts for the present partner, so nobody sees a flash after the upgrade.

## Deviations

1. The refusal's `code` was missing on four routes and is added there; without it "409 with the code" would not hold on every route.
2. `convertEmailInbound` got a savepoint. Answering 409 without it would have kept the claim on an email that has no ticket.
3. The token payload is decoded in a small new file, `apps/web/src/lib/accessToken.ts`, so that the auth store can read the token's user without an import cycle. `lib/authScope.ts` uses it too.
4. A partner read that is still open at a sign-out is no longer shared with the next sign-in (`lib/api/partnersMe.ts`, a logout hook); the same when a refresh changes the partner. Otherwise the late answer would be stored for the wrong partner.
5. From round 1, accepted: the shell reads `/users/me` once per document and session for organization users.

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

Review run: in-session reviewer subagent. No high or medium finding.

- Fixed, each with a test seen red: after a 403 an older profile value could replace the kept mode when `/users/me` failed or was still under way; the shared partner read across a sign-out (deviation 4); the vulnerability message hid the reason when another finding was skipped for its own reason.
- Not changed: the AI Operator, decision 1.

## Checks

| Check | Result |
|---|---|
| API unit: every suite that names the ticket service, the mode or the inbound queue, with `routes/users.test.ts` | 4494 passed, 100 files; `routes/vulnerabilities.test.ts` again after its last change: 68 passed |
| Integration, as the unprivileged role: the new `serviceManagementTicketGate`, `usersMe*`, `partnersServiceManagementMode`, email intake, conversion and row security, Assist requests, helper tokens, `ticketCreate*`, portal tickets | 197 passed, 13 files |
| API contract tests (`vitest run contract`, two shards) | 9651 passed, 3 skipped, 292 files |
| Web: `stores/`, `components/auth/`, `layout/`, `alerts/`, `organizations/`, `dashboard/`, monitor editor, `lib/__tests__/`, `lib/api/`, and the settings, PSA, ticket and `lib` suites that use the mode, the partner read or the token claims | 7897 passed, 1 todo, 486 files |
| `pnpm pre-pr` | 63 passed, 1 failed: the API typecheck. It named one type error in `routes/vulnerabilities.ts`, which is fixed. Web and docs typechecks pass |
| API typecheck, in parts | source project passes; the ten changed or closely related test files pass; **the whole test project was stopped for lack of memory and is left to CI** |

These ran before two last steps: a small type fix in `routes/vulnerabilities.ts` and a merge of `main` that touches none of the changed files. After that these ran again and pass: 3 integration suites (the new one, `/users/me`, email intake; 65 tests), 6 API unit suites of the changed code (578) and the Sidebar, auth store, org store and AuthOverlay suites (548, 33 files). `main` was then merged once more (no file in common with this branch); on that final tree the unit suites of the changed API code and the same web suites ran again and pass. The integration suites, the contract tests and the typechecks did not run again after that merge.

## Seen red first (round 2)

- API unit: 7 tests: `native` instead of `off` for a context without the row, the missing codes, a 500 on the conversion, the unnamed reason. One more later for the mixed vulnerability message.
- Integration: 3 of 3: 201 instead of 409 for the organization user and for the portal user; the refused conversion left the email claimed. The first green run also needed a PSA connection in the fixture, because `external` cannot be stored without one.
- Web: 16 tests: the old `off` stayed for another partner, no partner id was kept, a 403 left the mode unknown, an answer for another user was taken, the `user` object was replaced. Three more after the review.
- Guards that were green from the start: no second read for partner and system contexts, a NULL value, a later token of the same partner.

## Not verified

- No browser run and no run on a full stack with a real organization or portal user; the server part is tested through the real routes, sign-in and row security.
- That the menu never *paints* the pages at sign-in is tested in jsdom, not in a real browser.
- The whole API and web unit suites and the full integration suite are left to CI.

## Refused calls

None.

## Decisions for the owner

1. **AI Operator with the service desk off:** a task that needs a person's work opens a ticket for it. With the switch off that is refused, and the job fails. This is not changed by this branch. It needs a decision on how such a task should end (recommended: hand it off with a clear summary), so I left it for a follow-up.
2. **After another tab signed in as an organization user of another partner,** this tab shows `native` until its next full load, because the stored user is still the earlier person. Recommended: leave it. The server refuses new tickets in any case.

## Release note

When an MSP turns the service desk off, this now counts for its customers as well: Tickets, Service & Billing and "Create ticket" on alerts are gone for organization users, and the server refuses new tickets from organization and portal users with `409 service_management_off`. Existing tickets stay readable.

## Pull request text

**Title:** `fix: the service desk mode of a partner counts for organization and portal users`

````markdown
## Summary

**API**

- `GET /users/me` answers `serviceManagementMode`, the mode of the caller's partner. For an organization user that is the partner that owns the organization. The partner comes from the session, and nothing else of it is answered.
- When the service desk is off, creating a ticket answers `409 service_management_off` for organization and portal users as well as for partner users, and writes neither a ticket nor a ticket number. The mode is read in the caller's own context; only when that holds no partner row is it read once more in system scope.
- The refusal carries its code on the portal, alert, assistant and Office add-in routes. Converting a held email answers 409 and leaves the email in the review queue. The vulnerability ticket answer names the reason.

**Web**

- Organization users take the mode from `/users/me`, so the menu, the command palette, the organization record and the ticket actions on alerts follow the partner's choice. Partner users keep `GET /orgs/partners/me`; when that is refused with 403, and only then, the value of `/users/me` counts.
- The browser keeps the partner a mode was learned for next to the mode. A session of another partner starts at `native`. A value kept by an earlier version counts for the present partner.
- An answer of `/users/me` reaches the store only while the token belongs to the same user.
- A missing or unknown value counts as `native`, so an older server changes nothing.
- The shell reads `/users/me` for the mode at most once per document and session; no page makes a request of its own. On a first sign-in the mode is applied together with the permissions, so the pages do not flash.

This is a product switch, not a permission: `assertTicketCreationAllowed` stays the only gate, and no route gets a new check.

## Linked Issues

Closes #16049

## Merge Danger

**Door:** two-way (revert the PR; no migration)

**Blast radius:** ticket creation for customers of partners that turned the service desk off; the menu and the ticket actions of organization users

## Type of Change

- [x] Bug fix

## Testing

- [x] Added new tests

| Check | Result |
|---|---|
| API unit: every suite that names the ticket service, the mode or the inbound queue, with `routes/users.test.ts` | 4494 passed, 100 files; `routes/vulnerabilities.test.ts` again after its last change: 68 passed |
| Integration, as the unprivileged role: the new `serviceManagementTicketGate`, `usersMe*`, `partnersServiceManagementMode`, email intake, conversion and row security, Assist requests, helper tokens, `ticketCreate*`, portal tickets | 197 passed, 13 files |
| API contract tests (`vitest run contract`, two shards) | 9651 passed, 3 skipped, 292 files |
| Web: `stores/`, `components/auth/`, `layout/`, `alerts/`, `organizations/`, `dashboard/`, monitor editor, `lib/__tests__/`, `lib/api/`, and the settings, PSA, ticket and `lib` suites that use the mode, the partner read or the token claims | 7897 passed, 1 todo, 486 files |
| `pnpm pre-pr` | 63 passed, 1 failed: the API typecheck. It named one type error in `routes/vulnerabilities.ts`, which is fixed. Web and docs typechecks pass |
| API typecheck, in parts | source project passes; the ten changed or closely related test files pass; **the whole test project was stopped for lack of memory and is left to CI** |

**Not verified**

- No browser run with a real organization or portal user.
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
