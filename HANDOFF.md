# Handoff: the service desk

Branch `fix/desk-day`, from `fix/shared-parts-joined-39`. No pull request was opened.

| Point | State | In one sentence |
|---|---|---|
| 3 Dashboard blank for the desk | fixed now (a part was fixed already) | The ticket tile stands without the devices, and under it an empty state links to the pages this person has. |
| 2 Nobody but a user admin can assign | fixed now | "Assign to me" in the ticket header and in the bulk bar; the routing rule says why no technician can be chosen. |
| 18a "Link device" without devices:read | fixed now | Not offered; a linked device can still be taken off. |
| 18b Parts catalog without catalog:read | fixed now | The part is typed by hand, with no error and no refused request. |
| 18c Time capture without organizations:read | fixed now | No tab; a link to it says "no access". |
| 22 Names as dead links, the service desk's part | fixed now, except two places in files of others | Device and alert on a ticket, organization on the timesheet and in the unapproved entries. The organization in the ticket header and the device in the docked reply need the lines below. |

Was right already: the empty state for a role without any card (`NoCardsState`) existed for Partner Billing. What was missing is that it hid the ticket figure, and that `KpiStrip` drew nothing without device figures. The row menu's "Assign to me" and the key `a` worked and are unchanged.

## Deviations and limits

- **Dashboard:** once the person has opened a named page, "Recently viewed" stands under the ticket tile in place of the empty state. That rule is older and was left. The links come from the left menu, so they also hold other pages this person can open, not only tickets and the timesheet.
- **Assign to me, header:** a button beside the assignee, which stays text. It is offered only when the permissions are known and lack `users:read`. A failed read of the users for somebody who has the permission shows what it showed before.
- **Assignee filter** of the ticket list: left. Without the users it has nobody to offer, and the tab "Mine" covers oneself.
- **Routing:** the sentence stands at the technician field of the rule, not above the list. A stored technician now reads "Stored technician, the name could not be read" where it said "Unavailable user"; that also holds after a failed read.
- **Unlink without devices:read** was there before and stays, because the route asks only for `tickets:write`. See decision 1.
- **Email tab:** `palettePages.ts` asks for `organizations:read` there too. It was not in the finding and is unchanged. See decision 2.
- **Time capture** for somebody who has the permission: after a failed read the form still shows default values under the error. Seen, not changed.
- Roles, API, migrations: nothing changed, so no API, contract or integration test was run.

## Checks

All on the final code, Node 22.24.0 (pinned: 22.23.4).

- Web tests: 650 of 650 files, 13,465 tests passed, 1 todo. These are all files of `dashboard`, `tickets`, `settings`, `time`, `lib/i18n` and `locales`, and all 226 web test files that read source from disk. The other web tests were not run.
- `npx astro check`: 7,175 files, 0 errors. A first run found 2 type errors in the new test file; they are fixed.
- `pnpm pre-pr`: 78 of 78. A first run had 77 of 78: the Go linter did not find `pcap.h` on the machine. With that header installed it passed. No Go file is changed.
- Not checked: anything in a browser.

### Seen red first

- Point 3: 8 of 40 tests (no ticket tile, no skeleton, an error card in place of the tile).
- Point 2: 8 of 53 (no button, no bulk entry, no reason at the technician).
- Point 18: 10 of 168. Two of these came from the permission table of the ticket, which now asks for `devices:read` at "Link device".
- Point 22: 4 of 685 (each a link where text belongs).
- After the review: 1 of 61 (the device link stayed after its page was refused).

Existing tests were changed where they held the old behaviour: in `TicketWorkbench.test.tsx` the user got `devices:read` for the device link and the picker, and two tests in `TicketEndpointPanel.test.tsx` now look for the name as text. The fixtures of the timesheet got a partner sign-in, those of the ticketing settings `organizations:read`, those of the parts `catalog:read`.

### Review

One reviewer read the difference, without running anything: six findings. Two fixed (device link after a refused read; a test that remounted the page). Two are in files of others (below). Two are older behaviour (limits above, decision 1).

## To look at in a browser

Data: a partner with two organizations, a few tickets (one unassigned, one of somebody else, one with a device and an alert), time entries, a routing rule with a technician. "Desk" is a custom partner role with read and write on tickets and time entries only.

1. Desk, fresh browser, `/`: the ticket tile, under it "Nothing else on the dashboard for your role" with links. Nothing flashes while it loads.
2. Partner Billing, `/`: as before. Partner Admin, `/`: all tiles as before.
3. Desk, the unassigned ticket, window of 375 px: Status, Priority, "Unassigned", "Assign to me" and More wrap without being cut. Also in German.
4. Same ticket, keyboard only: Tab to "Assign to me", Enter. Focus is then on the assignee's name, and a screen reader says it.
5. Desk, `/tickets`, tick two tickets, Assignee, "Assign to me", Apply: the question holds the person's own name.
6. Desk, `/settings/ticketing#routing`, open the rule with a technician: the sentence stands under the field, and no amber line above the list.
7. Desk, the ticket with the device: device and alert are text, a long name wraps, only "Unlink" is offered. A ticket without a device offers nothing.
8. Desk, Parts, Add part: no catalog field, no error; the part is saved.
9. Desk, `/settings/ticketing`: no Time capture tab. `/settings/ticketing#timeTracking`: "no access".
10. Desk, `/timesheet`: the organization is text. A role that also reads organizations: a link.
11. Partner Technician on steps 3, 5, 7 and 10: list of users (if the role has it), pickers and links as before.

## Decisions for the owner

1. **Unlink without the right to link again.** One press takes the device off, and this person cannot put it back. Recommendation: keep it, and ask first when `devices:read` is missing.
2. **Email tab without `organizations:read`.** Recommendation: check its reads and treat it like Time capture, as the palette does.
3. **Assigning to others.** The desk can take tickets but not hand them on. Recommendation: a small read of assignable people (id and name) that asks for `tickets:write`, as its own piece of work.

## Lines for files of others

**`apps/web/src/components/shared/record/RecordHeader.tsx`** (`ScopeOf`): the organization of a ticket links for a person without `organizations:read`. Replace

```tsx
const claims = useJwtClaims();
const linksToOrg = claims.status === 'resolved' && claims.claims.scope !== 'organization';
```

with

```tsx
const opens = useOpensRecords(); // where `claims` is read, above the early returns
const linksToOrg = opens.org;
```

and the import of `useJwtClaims` with `import { useOpensRecords } from '@/hooks/useOpensRecords';`. In the same function the site takes `id={opens.site ? scope.siteId : ''}`.

**`apps/web/src/components/tickets/TicketReplyTool.tsx`** (line 87): `id={can('devices', 'read') ? deviceId : ''}`, with `const { can } = usePermissions();` in the component.

**`apps/web/src/components/settings/TicketRoutingTestPanel.tsx`** (line 77): without the users the result shows a raw id. In `userName`:

```tsx
if (!u && lookups.usersState !== 'read') return t('ticketRouting.drawer.userNotRead');
```

**`apps/web/src/components/tickets/CreateTicketPage.tsx`** (lines 119 and 126): the device field shows while the permissions are not known, and the devices are asked for without the right. `const mayLinkDevice = can('devices', 'read');` and `enabled: !!orgId && mayLinkDevice`.

**`apps/docs/src/content/docs/features/ticketing.mdx`:**

- Line 63, after "for yourself.": "If your role cannot read the list of users, **Assign to me** stands beside the assignee in place of the list."
- Line 67, at the end: "Linking and changing need permission to view devices."
- Line 297, at the end: "Without permission to view users, the list holds **Assign to me** and **Unassign**."
- Line 341, at the end: "Choosing a technician needs permission to view users."
- Line 560, at the end: "**Time capture** needs permission to view organizations."

## Release note

- The dashboard shows the ticket figures to a role that may not view devices, with links to the pages it can open.
- People who may not view the list of users can take a ticket with **Assign to me**, in the ticket and for several tickets at once.
- The service desk no longer meets errors, tabs and links for things its role may not view: devices, alerts, organizations, the parts catalog and Time capture.

## Pull request text

**Title:** fix(web): the service desk sees its tickets first and no errors for what its role may not view

**Body:**

A role that works on tickets and time only met a blank dashboard, could not take a ticket from its header, and was offered controls and links that the server refuses. The server was right each time; this changes the page.

- **Dashboard:** the figures are built from what answered. A role without a card sees its ticket tile and links to its pages.
- **Assigning:** without `users:read`, "Assign to me" is in the ticket header and in the bulk bar, through the request of the queue's row menu. A routing rule says why no technician can be chosen, where it advised to reload.
- **Ticket:** no "Link device" without `devices:read`; parts are typed by hand without `catalog:read`.
- **Settings:** no Time capture tab without `organizations:read`; a link to it says that there is no access.
- **Names:** device and alert on a ticket, and the organization on the timesheet and in the unapproved entries, are text for a person who may not open the record.

People who have these permissions see what they saw before. No setting, route, role or migration is added. Each point has tests with a person who has the permission and one who does not.

Refs #14905

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtburrDdzme5Z7FdWg88u
