# Handoff: act on a device, an alert, a ticket or an old version where it is shown

PR: https://github.com/LanternOps/breeze/pull/15147 (#15147)
Branch: `fix/actions-where-they-stand`, base `main`.

## Points

| Point | State | Notes |
|---|---|---|
| 1. Connect in the device list | done | Row and card, with the record's `ConnectDesktopButton` in one dialog per page (`remote/useDeviceConnect`). No request before a press. The choice of tool is "Connect with…" in the row menu. A row does not know a headless device or a remote policy, so those reasons are shown in the dialog; offline and similar reasons are on the button. |
| 2. Device and alerts on a ticket | done | The menu is `DeviceActions` in a menu-only form; the record's action handler and dialogs moved to `devices/useDeviceRecordActions`. Alert status was already in the ticket's answer, so no extra read. |
| 3. Devices of an incident | done | State comes from the one list request that already read the names. The device is read when its menu is opened. |
| 4. File of an AI run to a ticket | done | `TicketChoice` with a new `orgId`, from the run. |
| 5. Older agreement versions | done | Dialog over the editor, `#version=<id>`. |

### Left out, and why

- **Edit details** on tickets and incidents: it opens the Details tab of the record page.
- **Connect desktop** inside the menu on tickets and incidents: it stands beside the menu.
- **Isolate / Release** in the incident's menu: the isolation section owns them. The section is unchanged.
- **Delegate to operator:** a header button of the record, not part of its menu.
- **Connect in lists that host no row actions:** finding members, quarantined devices, partner group details, posture drill-down and scan lists, linked profiles, patch compliance, the application drawer.
- **PDF viewer:** an uploaded version is downloaded. The page's content policy does not allow embedded objects.

No point of the brief was dropped because its premise no longer held.

## Actions by place

| Action | Device list | Record | Ticket | Incident |
|---|---|---|---|---|
| Connect | row, card | header | Remote in (as before) | row |
| Choice of tool | "Connect with…" | menu of Connect | in Remote in | – |
| Remote terminal | row menu | Remote tools | Remote tools | Remote tools |
| Run script, Start chat, Reboot, Safe mode, Wake, Deploy software, Maintenance, Move to site, Remove, Restore, Delete permanently | as before | as before | menu | menu |
| Shut down, Force reboot, Refresh, Vendor updates, Homebrew, Clear sessions, Restart agent, Move to organization, Remote tools | – | as before | menu | menu |
| Isolate / Release | – | menu | menu | own section |
| Edit details | row menu | menu | – | – |
| Acknowledge / Resolve an alert | – | alert history, as before | both alert lists | – |

Pages that got Connect: Devices, the organization's Devices tab, OneDrive fleet, remote launchers, the security device lists, missing apps, vendor updates.

## Requests before and after

Bodies of existing buttons did not change.

| Action | Before | After |
|---|---|---|
| Menu action | from the record only | the same request from a ticket or an incident, then `GET /devices/:id` |
| Acknowledge / Resolve | from the alert places | also from a ticket: `POST /alerts/:id/acknowledge` (no body), `POST /alerts/:id/resolve` `{ "note" }`, then the active alerts and the ticket are read again |
| Attach a file | reference, then attach to a typed id | the same two requests, id from `GET /tickets?…&orgId=` |
| Connect | record | `GET /devices/:id` on the press, then what the record sends |
| Incident devices | `GET /devices/options` once per id | again with each read of the incident, because the state now matters |
| Agreement version | none | `GET …/versions/:id` or `…/file` when opened; `GET /users/:id` for the author, only with `users:read` |

## Review

Run by an in-session reviewer subagent. It found the record page's behaviour unchanged and reported 7 issues and a test gap. All were fixed, 6 with a test that failed first:

1. A late alert answer could reach the next ticket. Guarded. The new test for it passed before the fix too, so it protects the result but did not show the fault.
2. A late device read could leave the next ticket's device loading.
3. A connection given up on could close another device's dialog.
4. A blocked new tab looked like success. The dialog now stays with a hint.
5. An incident's device state was never read again.
6. The only active alert could be acknowledged twice.
7. Two menus of one device could each start a removal.

## Checks

| Command | Result |
|---|---|
| `src/components/devices` | 378 files, 6088 tests: 6086 passed, 2 failed on lists that name every handler and menu host; both fixed and passed on re-run |
| `src/components/remote` | 60 files, 1250 passed |
| `src/components/tickets` | 54 files, 1256 passed |
| `src/components/alerts`, `aiAgents`, `agreements` | 90 files, 1336 passed |
| `src/lib/__tests__`, `src/lib/i18n`, `src/locales` | 101 files, 1800 passed, 1 todo |
| After the last change and merge: guards, i18n, locales, incidents, agreements and the changed ticket, device and AI tests | 128 files, 2399 passed, 1 todo |
| `cd apps/api && npx vitest run contract` | 285 files, 9480 passed, 3 skipped |
| `eslint src` | clean |
| `pnpm pre-pr` (complete, after the last change; includes `astro check`) | 57 passed, 0 failed |

Left to CI: the whole web suite, the whole API unit suite and the integration shards.

Tests that mount the real menu, dialog and launcher and look at the requests: `DevicesPage.connect`, `TicketDeviceActions`, `IncidentAffectedDevices`, `AttachArtifactToTicket`, `AgreementTemplateEditor.versions`. Each was seen failing before its code was there.

The first complete `pre-pr` run had one failure, a type error in a new test file. It was fixed and the complete run repeated.

## Seen red

- Connect in the list: 11 of 12 tests, no Connect button.
- AI file: 10 of 10, no picker.
- Agreement versions: 11 of 11, no way to open a version.
- Ticket and incident: 18 of 20; the other 2 state that something is absent.
- Review fixes: 6 tests.

## Not verified

- Nothing was looked at in a browser: layout of the ticket column and the narrow line, the menu's place, colours, dark mode.
- A web tool opened from a list or an incident: whether browsers block the tab after the extra read.
- On Linux, where the browser is the default way in, Connect in a list needs a second press.
- The real viewer hand-off, a real PDF, a real alert conflict.
- Translations were written with care but not read by native speakers.

## Refused calls

None. All GitHub writes went through REST.

## Decisions for the owner

1. "Connect with…" is a menu item of its own in the device list. Alternative: a split button in the row.
2. An uploaded agreement version is downloaded, not shown in the page.
3. A person without `users:read` sees "Not shown to you" as the author of a version, because the version names its author by id only.
4. The device's alert list on a ticket still asks for active alerts only, so an acknowledged one leaves it after the next read.

## Release note

- Connect to a device straight from the device list, and choose the tool with "Connect with…".
- Tickets and incidents offer the device's own actions: reboot, scripts, maintenance and more.
- Acknowledge and resolve alerts from the ticket they belong to.
- Attach a file from an AI run to a ticket by searching for the ticket's number or subject.
- Open older versions of an agreement template to read them.
