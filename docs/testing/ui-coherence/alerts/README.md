# Alerts

Marked in code at `059e574d53` on 2026-12-22. Checklist issue: not opened yet.

How to mark: [index](../README.md). Page file: [template](../TEMPLATE.md).

| Page | Component | Type | Marks in code | In the app | Open findings |
|---|---|---|---|---|---|
| [`/alerts/[id]`](alerts-id.md)<br>`pages/alerts/[id].astro` | `AlertDetailPage` | Record | done | not run | 16 |
| [`/alerts/correlations`](alerts-correlations.md)<br>`pages/alerts/correlations.astro` | `CorrelatedAlertGroups` | List | done | not run | 19 |
| [`/alerts/delivery`](alerts-delivery.md)<br>`pages/alerts/delivery.astro` | `DeliveryPage` | List | done | not run | 15 |
| [`/alerts`](alerts.md)<br>`pages/alerts/index.astro` | `AlertsPage` | List | done | not run | 26 |
| [`/alerts/monitors/[id]`](alerts-monitors-id.md)<br>`pages/alerts/monitors/[id].astro` | `MonitorEditor` | Editor | done | not run | 18 |
| [`/alerts/monitors`](alerts-monitors.md)<br>`pages/alerts/monitors/index.astro` | `MonitorsListPage` | List | done | not run | 15 |
| `/alerts/monitors/new`<br>`pages/alerts/monitors/new.astro` | `MonitorEditor` | Editor | same as `alerts-monitors-id.md` | not run | – |

## Notes for the reviewer

- Alert rules now live as monitors: the `/alerts/rules` routes only redirect.
- `/alerts/monitors/new` and `/alerts/monitors/[id]` have one page file, `alerts-monitors-id.md`.
- `/alerts/correlations` depends on a feature switch; when it is off the page shows only a notice.

## Types

Read from each component at `345ef930c0`. These differ from the types the plan inferred:

- `/alerts/delivery`: List, not Editor. Reason: three lists on one page: channels, routing rules, escalation policies.

## Findings by order of work

A and S first, then A and M, then B and S, then the rest. The same finding on several pages is one row. The columns "Open findings" and this table count differently for that reason.

| Order | Page | Rule | Finding | Cost | Size | Filed |
|---|---|---|---|---|---|---|
| 1 | [`/alerts`](alerts.md) F1, [`/alerts/[id]`](alerts-id.md) F3 | 11 | Choosing an alert in the palette opens the alert list, not that alert. | A | S |  |
| 2 | [`/alerts/[id]`](alerts-id.md) F1 | 9 and 15 | When Acknowledge or Resolve is refused, the whole alert disappears and only "Go back" is left. | A | S |  |
| 3 | [`/alerts/[id]`](alerts-id.md) F2 | 3 | An alert cannot be suppressed or dismissed from its own page; the user has to find it again in the list. | A | S |  |
| 4 | [`/alerts/monitors`](alerts-monitors.md) F1 | 13 | Legacy alert rules after the first 100 never appear under "Needs conversion", and nothing says so. | A | S |  |
| 5 | [`/alerts/monitors/[id]`](alerts-monitors-id.md) F1 | 8 | With more than 25 active configuration policies, the monitor cannot be attached to the others, and nothing says that some are missing. | A | S |  |
| 6 | [`/alerts/monitors/[id]`](alerts-monitors-id.md) F2 | 8 | A response can use only the 50 scripts that were changed last and the first 50 software titles; the others are not in the picker. | A | S |  |
| 7 | [`/alerts/monitors/[id]`](alerts-monitors-id.md) F3 | 15 | When a monitor cannot be loaded, the editor shows an empty form with default values that can be edited and saved, and no Retry. | A | S |  |
| 8 | [`/alerts`](alerts.md) F2 | 3 | A suppressed alert cannot be made active again once the Undo message is gone, also after "Forever", and nothing shows until when it is suppressed. | A | M |  |
| 9 | [`/alerts`](alerts.md) F3 | 12 | "Clear all" leaves status and severity in the link, so a reload brings the cleared filter back. | B | S |  |
| 10 | [`/alerts`](alerts.md) F4 | 12 | After the severity chip is removed, a click on the same tile of the summary does nothing. | B | S |  |
| 11 | [`/alerts`](alerts.md) F5 | 5 | A tile of the summary counts open alerts, but opens a list that also holds resolved and suppressed ones. | B | S |  |
| 12 | [`/alerts`](alerts.md) F6 | 5 | Cancelling the confirmation of a bulk action loses the selection. | B | S |  |
| 13 | [`/alerts`](alerts.md) F7 | 2 | The alert title is plain text, and nothing on the list or in the drawer opens the alert's own page. | B | S |  |
| 14 | [`/alerts`](alerts.md) F8 | 10 | With all organizations selected, the drawer does not say whose alert it shows. | B | S |  |
| 15 | [`/alerts`](alerts.md) F9, [`/alerts/[id]`](alerts-id.md) F8, [`/alerts/correlations`](alerts-correlations.md) F6, [`/alerts/delivery`](alerts-delivery.md) F6 | 15 | A person without access sees a general load error, not the no-permission state. | B | S |  |
| 16 | [`/alerts`](alerts.md) F10 | 15 | While the first load runs, or when it fails, the heading and the tabs of the page are gone. | B | S |  |
| 17 | [`/alerts`](alerts.md) F11 | 15 | A click on a row shows nothing until its details have answered, and a failed request hides the notification history without a word. | B | S |  |
| 18 | [`/alerts`](alerts.md) F12 | 15 | A search that matches nothing offers no "Clear filters". | B | S |  |
| 19 | [`/alerts/[id]`](alerts-id.md) F4, [`/alerts/correlations`](alerts-correlations.md) F4 | 15 | After a successful action the whole view turns into a spinner and is drawn again. | B | S |  |
| 20 | [`/alerts/[id]`](alerts-id.md) F5 | 10 | The page names neither the organization nor the site of the alert. | B | S |  |
| 21 | [`/alerts/[id]`](alerts-id.md) F6 | 2 | The link of a linked ticket without a number opens the ticket queue, not the ticket. | B | S |  |
| 22 | [`/alerts/[id]`](alerts-id.md) F7 | 15 | A failed load offers no Retry, only "Go back". | B | S |  |
| 23 | [`/alerts/correlations`](alerts-correlations.md) F1 | 10 | With all organizations selected, a group does not say whose it is. | B | S |  |
| 24 | [`/alerts/correlations`](alerts-correlations.md) F2 | 8 | The ticket dialog opened from a group never says that a ticket is already open. | B | S |  |
| 25 | [`/alerts/correlations`](alerts-correlations.md) F3 | 9 | "Resolve group" resolves every alert of the group without asking, while the list asks from three alerts on. | B | S |  |
| 26 | [`/alerts/correlations`](alerts-correlations.md) F5 | 2 | Device names are plain text. | B | S |  |
| 27 | [`/alerts/delivery`](alerts-delivery.md) F1 | 15 | Every save, delete or test replaces all three lists with "Loading", and the search, type filter and page of the channel list start over. | B | S |  |
| 28 | [`/alerts/delivery`](alerts-delivery.md) F2 | 9 | A Slack, Teams, webhook or PagerDuty channel can be submitted without its address or key; the form says nothing, and only the server refuses it. | B | S |  |
| 29 | [`/alerts/delivery`](alerts-delivery.md) F3 | 9 | Save in the routing and escalation drawers is disabled without a word on what is missing. | B | S |  |
| 30 | [`/alerts/delivery`](alerts-delivery.md) F4 | 5 | A routing rule for certain sites shows only how many, not which. | B | S |  |
| 31 | [`/alerts/delivery`](alerts-delivery.md) F5 | 4 | The preview names a skipped channel by its id. | B | S |  |
| 32 | [`/alerts/monitors`](alerts-monitors.md) F2 | 2 | The name of a monitor and "New monitor" are buttons, so they cannot be opened in a new tab. | B | S |  |
| 33 | [`/alerts/monitors`](alerts-monitors.md) F3 | 10 | With all organizations selected, the Owner column says "Organization", not which one. | B | S |  |
| 34 | [`/alerts/monitors`](alerts-monitors.md) F4 | 15 | Legacy rules, built-in alerts and pending policies show a load error without Retry; the conversion history shows Retry without an error. | B | S |  |
| 35 | [`/alerts/monitors/[id]`](alerts-monitors-id.md) F4 | 9 | Attaching the monitor to a policy throws away unsaved changes in the form. | B | S |  |
| 36 | [`/alerts/monitors/[id]`](alerts-monitors-id.md) F5 | 9 | Leaving the editor with unsaved changes gives no warning. | B | S |  |
| 37 | [`/alerts/monitors/[id]`](alerts-monitors-id.md) F6 | 15 | On Activity, a failed load reads as "no activity yet". | B | S |  |
| 38 | [`/alerts/monitors/[id]`](alerts-monitors-id.md) F7 | 2 | Device names and the source policy are not links. | B | S |  |
| 39 | [`/alerts/monitors/[id]`](alerts-monitors-id.md) F8 | 2 | An episode does not link to the alert that it raised. | B | S |  |
| 40 | [`/alerts/monitors/[id]`](alerts-monitors-id.md) F9 | 9 | Detach runs at once, from an icon without a name, while Delete asks. | B | S |  |
| 41 | [`/alerts/monitors/[id]`](alerts-monitors-id.md) F10 | 9 | "Test on a device" does nothing visible while Activity is open. | B | S |  |
| 42 | [`/alerts/monitors/[id]`](alerts-monitors-id.md) F11 | 15 | A picker for scripts, software, AI agents, policies, sites or the test device that fails to load is empty, without a word. | B | S |  |
| 43 | [`/alerts/monitors/[id]`](alerts-monitors-id.md) F12 | 10 | The owner badge says "Organization", not which one. | B | S |  |
| 44 | [`/alerts`](alerts.md) F13 | 12 | A filter set in the filter panel or the device filter is gone after a reload and cannot be sent as a link. | B | M |  |
| 45 | [`/alerts`](alerts.md) F14 | 12 | An alert opened from its row is not in the URL, and a link to an alert cannot hold a filter as well. | B | M |  |
| 46 | [`/alerts`](alerts.md) F15 | 3 | A row shows up to four action buttons and no row menu, and a ticket cannot be created from the row. | B | M |  |
| 47 | [`/alerts`](alerts.md) F16, [`/alerts/[id]`](alerts-id.md) F9 | 8 and 9 | Resolve asks for a note in one place, asks for a confirmation in a second and asks nothing in a third. | B | M |  |
| 48 | [`/alerts`](alerts.md) F17 | 6 | Two separate filter controls stand on one page; the organization and most AI verdicts cannot be filtered, and device conditions cannot be saved as a device group. | B | M |  |
| 49 | [`/alerts/[id]`](alerts-id.md) F10 | 13 | The record lacks the notification history and the group of related alerts, which the list and its drawer have. | B | M |  |
| 50 | [`/alerts/[id]`](alerts-id.md) F11 | 12 | "Back to alerts" and the breadcrumb open the list without the filter the user came from. | B | M |  |
| 51 | [`/alerts/correlations`](alerts-correlations.md) F7 | 13 | Only the 50 most recent groups are loaded; the page has no paging, and its tiles count those 50 as the total. | B | M |  |
| 52 | [`/alerts/correlations`](alerts-correlations.md) F8 | 12 | A group has no link of its own: the open group is lost on reload, and "Open incident group" on an alert opens the page without that group. | B | M |  |
| 53 | [`/alerts/correlations`](alerts-correlations.md) F9 | 6 | The groups cannot be filtered or searched. | B | M |  |
| 54 | [`/alerts/correlations`](alerts-correlations.md) F10 | 3 | The alerts of a group carry no actions: each one has to be opened first. | B | M |  |
| 55 | [`/alerts/correlations`](alerts-correlations.md) F11 | 9 | After "Mark wrong group" or "Dismiss grouping" the group stays as it was. | B | M |  |
| 56 | [`/alerts/correlations`](alerts-correlations.md) F12, [`/alerts/monitors`](alerts-monitors.md) F8, [`/alerts/monitors/[id]`](alerts-monitors-id.md) F13 | 11 | The palette does not find this page by its name. | B | M |  |
| 57 | [`/alerts/delivery`](alerts-delivery.md) F7 | 11 | The palette does not find this page by its name, and "channels" leads to a different page. | B | M |  |
| 58 | [`/alerts/delivery`](alerts-delivery.md) F8 | 12 | The open rule, policy or channel and the channel filters are not in the URL. | B | M |  |
| 59 | [`/alerts/monitors`](alerts-monitors.md) F5 | 6 | The monitors cannot be searched or filtered. | B | M |  |
| 60 | [`/alerts/monitors`](alerts-monitors.md) F6 | 5 | "Deployed to 3 policies" does not open those policies or say which they are. | B | M |  |
| 61 | [`/alerts/monitors`](alerts-monitors.md) F7 | 5 | Monitors cannot be attached to a configuration policy from the list, not one and not a selection. | B | M |  |
| 62 | [`/alerts/monitors`](alerts-monitors.md) F9 | 8 | Attaching the recommended monitors uses a picker of its own, not the dialog that a monitor uses. | B | M |  |
| 63 | [`/alerts`](alerts.md) F18 | 5 | "Select all" takes only the page on screen, and nothing offers the rest of the filtered set. | B | L |  |
| 64 | [`/alerts`](alerts.md) F19 | 13 | The columns cannot be sorted, and there is no choice of page size. | B | L |  |
| 65 | [`/alerts/monitors/[id]`](alerts-monitors-id.md) F14 | 1, 3 and 5 | The devices that a monitor covers are two plain tables: they cannot be selected, filtered or acted on, and their count opens no list. | B | L |  |
| 66 | [`/alerts/monitors/[id]`](alerts-monitors-id.md) F15 | 6 | The tables of covered devices have no filter. The picker for the target does take a device group. | B | L |  |
| 67 | [`/alerts`](alerts.md) F20 | 4 | The same action is "Mute" on the row and "Suppress" in the bulk menu, the drawer and the dialog. | C | S |  |
| 68 | [`/alerts`](alerts.md) F21 | 4 | The suppress dialog is in English in every language. | C | S |  |
| 69 | [`/alerts`](alerts.md) F22 | 4 | The empty list says "Set up alert rules" and opens Monitors. | C | S |  |
| 70 | [`/alerts`](alerts.md) F23, [`/alerts/correlations`](alerts-correlations.md) F16, [`/alerts/delivery`](alerts-delivery.md) F11 | 13 | The page heading is drawn by hand, not with `PageHeader`. | C | S |  |
| 71 | [`/alerts`](alerts.md) F24 | 14 | The drawer, the ticket dialog and the bulk confirmation are written by hand. | C | S |  |
| 72 | [`/alerts`](alerts.md) F25 | 15 | The empty states are drawn by hand, not with `EmptyState`. | C | S |  |
| 73 | [`/alerts/[id]`](alerts-id.md) F12 | 1 and 4 | Linked tickets are drawn by hand, with the status as the raw value in English. | C | S |  |
| 74 | [`/alerts/[id]`](alerts-id.md) F13, [`/alerts/correlations`](alerts-correlations.md) F17 | 14 | The ticket dialog is written by hand. | C | S |  |
| 75 | [`/alerts/[id]`](alerts-id.md) F14 | 15 | The section for external tickets offers no Retry after a failed load, while the one for linked tickets does. | C | S |  |
| 76 | [`/alerts/correlations`](alerts-correlations.md) F13 | 1 | Alerts are drawn in a layout and colours of this page alone. | C | S |  |
| 77 | [`/alerts/correlations`](alerts-correlations.md) F14 | 4 | Parts of the page, and the note it writes into a ticket, are in English in every language. | C | S |  |
| 78 | [`/alerts/correlations`](alerts-correlations.md) F15 | 4 | The page calls its groups "incidents", the word for the objects of Security Response. | C | S |  |
| 79 | [`/alerts/correlations`](alerts-correlations.md) F18 | 15 | The empty states are drawn by hand and do not say what to do next, also when the feature is off. | C | S |  |
| 80 | [`/alerts/delivery`](alerts-delivery.md) F9 | 4 | Severities in a rule are raw values, and the breadcrumb is in English in every language. | C | S |  |
| 81 | [`/alerts/delivery`](alerts-delivery.md) F10 | 10 | The badge for "all organizations" is written by hand in four places. | C | S |  |
| 82 | [`/alerts/delivery`](alerts-delivery.md) F12 | 14 | A channel is edited and deleted in hand-written panels, while a rule on the same page uses `Drawer` and `ConfirmDialog`. | C | S |  |
| 83 | [`/alerts/delivery`](alerts-delivery.md) F13 | 15 | The empty list of escalation policies does not say what to do next. | C | S |  |
| 84 | [`/alerts/monitors`](alerts-monitors.md) F10 | 12 | Changing between the two views drops the sort and the page of the list. | C | S |  |
| 85 | [`/alerts/monitors`](alerts-monitors.md) F11 | 9 | Switching one monitor on or off, or deleting one, gives no message when it worked; the same on a selection does. | C | S |  |
| 86 | [`/alerts/monitors`](alerts-monitors.md) F12 | 4 | The target of a legacy rule is the raw value from the database, and "policies" stands alone for configuration policies. | C | S |  |
| 87 | [`/alerts/monitors`](alerts-monitors.md) F13 | 13 | The heading and the view switch are drawn by hand, not with `PageHeader` and the shared tabs. | C | S |  |
| 88 | [`/alerts/monitors`](alerts-monitors.md) F14 | 14 | "Convert everything" is confirmed in a panel inside the banner. | C | S |  |
| 89 | [`/alerts/monitors`](alerts-monitors.md) F15 | 15 | The empty list of monitors does not say what to do next. | C | S |  |
| 90 | [`/alerts/monitors/[id]`](alerts-monitors-id.md) F16 | 9 | The kind of an existing monitor is disabled without a reason. | C | S |  |
| 91 | [`/alerts/monitors/[id]`](alerts-monitors-id.md) F17 | 4 | The name suggested for a new policy is in English in every language, and "policy" stands alone for a configuration policy. | C | S |  |
| 92 | [`/alerts/monitors/[id]`](alerts-monitors-id.md) F18 | 13 | The heading is "Edit monitor", not the name of the monitor, and the tabs are drawn by hand. | C | S |  |
| 93 | [`/alerts`](alerts.md) F26 | 2 | In the drawer the rule and the users are plain text, and the monitor link does not say the monitor's name. | C | M |  |
| 94 | [`/alerts/[id]`](alerts-id.md) F15 | 2 | The rule and the users are plain text, and the monitor link does not say the monitor's name. | C | M |  |
| 95 | [`/alerts/[id]`](alerts-id.md) F16 | 13 | Header and sections are drawn by hand, not with the record layout. | C | M |  |
| 96 | [`/alerts/correlations`](alerts-correlations.md) F19 | 5 | The counts in the tiles are not links. | C | M |  |
| 97 | [`/alerts/delivery`](alerts-delivery.md) F14 | 2 | Channels and escalation policies named in a rule are plain text. | C | M |  |
| 98 | [`/alerts/delivery`](alerts-delivery.md) F15 | 6 | Channels have a search and a type filter of their own; routing rules and escalation policies have none. | C | M |  |

## Scenarios

From `docs/agents/ui-coherence.md` §4.

- S2, from a site, open its policies, networks, software, alerts and custom fields without using the sidebar: the alerts part passes, checked in code. The site record links its open alerts, and the critical and high ones, with `lib/siteLinks.ts:83` and `lib/siteLinks.ts:140`; `alertsHash.ts` reads back every key they write (`components/alerts/alertsHash.ts:46`), and the list shows the site as a chip that can be removed. An unknown status or severity in a link is dropped without a word (`components/alerts/alertsHash.ts:28`). Not run in the app.
- S4, filter devices to "has application X at version Y, on Windows", run a script on the result, and save the filter as a group from that page: not on this area's path. The device conditions on `/alerts` filter alerts and cannot be saved as a group (see `alerts.md`). Checked in code.
