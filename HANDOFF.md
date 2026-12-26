# Handoff: Reboot on the device page waits for an offline device

**PR:** #15331, https://github.com/LanternOps/breeze/pull/15331 (open, base `main`, head `feat/device-page-offline-reboot` at `0a27d223de`). Not merged, issue not closed.

## Release note line

- **Reboot** on the device page can now be used while the device is not online, as in the device list. It is queued and runs when the device checks in again; the confirmation says so and names where you can cancel it until then (**Queued actions** on the **Overview** tab). **Shut down** and **Reboot in safe mode** still need an online device.

## Answers the brief asks for

- **Premise:** held. The comment "Left online-only on purpose, pending a product call" was there, the Power menu did not open for a device that was not online, and the list registry offered `reboot` whatever the status, except for a removed device.
- **Where a queued command is cancelled:** the **Queued actions** block on the device page's **Overview** tab (`DeviceQueuedActions.tsx`), while the command is pending. The confirmation names it.
- **Confirmations of the list:** the row menu, the grid card and the bulk action already asked before a reboot for every device, so none was added. The text changes for devices that are not online. What they send is unchanged.
- **Toast:** already followed the server's `delivery`; unchanged.
- **Queued actions** did not read again after a command was sent. It now does when a power or lock command is queued from the page.
- **Docs:** `features/devices.mdx` has a new short section, and the bulk paragraph and Queued Actions name the text and the tab. No page said that Reboot on the web device page needs an online device. `features/mobile.mdx` says it of the mobile app and was left.

## Review

Review run: in-session reviewer subagent, one round. Fixed: maintenance devices called "not online" in the list after five minutes; removed devices counted as online in an open bulk question; overlapping reads in Queued actions; one missing test. The summary is a comment on the PR.

## Checks

| Check | Result |
|---|---|
| Web: `src/components/devices`, `tickets/TicketDeviceActions`, `components/incidents`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales` | 515 files, 8513 passed, 1 todo |
| `npx eslint src` (apps/web) | exit 0 |
| `npx astro check` | 0 errors, 0 warnings, 483 hints |
| `npx vitest run contract` (apps/api) | 287 files, 9511 passed, 3 skipped |
| `pnpm pre-pr`, after the last code change | 58 passed, 0 failed, 0 skipped |

`origin/main` had not moved before the last push, so there is no merge commit.

## Seen red first

- Device page, tickets, record table: 52 failing (menu shut, no "Reboot when online", questions of shut down and safe mode not blocked, the old waiting text missing).
- Device list and all-matching confirmation: 9 failing (old text, no count of waiting devices, no change with the status).
- Queued actions and the event: 2 failing.
- After the review: 3 failing (maintenance after six minutes, removed device counted, older read last).
- The test that a removed device cannot be rebooted from an open menu passed at once: the gate already existed, the test pins it.

## Refused calls

None.

## Not verified

- Nothing was seen in a browser: the Power menu for an offline device, the longer confirmation on a phone, the bulk confirmation, the 8 languages.
- No real device was rebooted; server answers are mocked.
- No native speaker has read the translations.
- Left to CI: the whole web and API unit suites, integration shards, E2E.

## Decisions for the owner

1. **Tickets and incidents:** their device menu is the same component, so Reboot waits there too, with the same question.
2. **Force reboot** stays online-only, like Shut down and safe mode.
3. **"All matching" selection:** the server does not say how many of the devices are online, so the confirmation has a general sentence without a number.
4. **Expiry:** a waiting reboot expires (24 hours by default). The confirmation does not say so; the toast and Queued actions show the date. Should the confirmation name it?
5. **Row menu and grid card** keep the label "Reboot", as for Run script; only the confirmation says that it waits.
6. **Pinned and hosted device lists** have no event stream, so an open question there follows new reads of the rows only.
7. **First moments of maintenance:** the bulk question can count a device as online while the server answers "queued". The toast says so.
8. **Fix picker of the fleet pages** (`fleet/FixPickerModal.tsx`): the reviewer noted that its restart text says "immediately" for all devices. Outside this brief, not touched.
