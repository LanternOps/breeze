# Handoff: Reboot on the device page waits for an offline device

**PR:** #15331, https://github.com/LanternOps/breeze/pull/15331 (open, base `main`, head `feat/device-page-offline-reboot` at `65c0a4ff5b` after round 3). Not merged, issue not closed.

## Release note line

- **Reboot** on the device page can now be used while the device is not online, as in the device list. It is queued and runs when the device checks in again; the confirmation says so and names where you can cancel it until then (**Queued actions** on the **Overview** tab). **Shut down** and **Reboot in safe mode** still need an online device. While a reboot is already waiting for a device, a second one from the device page, the ticket and incident menus or the device list is refused, and the message says where to cancel the waiting one.

## Round 3 (found in a browser)

Commit: `65c0a4ff5b`. Both points held in the code. Web only, no API change.

| Point | What changed | Red first |
|---|---|---|
| 1. Message after a bulk or row menu command | Each device is counted in one sentence: sent now ("Reboot sent to 1 device."), waiting for its check-in ("Reboot queued for 2 devices. It runs on each when that device checks in."), or quarantined ("Reboot queued for 1 quarantined device. It runs only after somebody approves the device."). "Sent to" no longer includes the queued ones and is left out when nothing was sent. Failures and a reboot that already waits keep their own sentence. The message is shared with **Shut down**, **Reboot in safe mode** and **Lock**: the first two use the same sentences, Lock says "It expires if the device does not check in within 15 minutes." The old "queued for offline devices" texts are removed. Four new messages with plural forms in all 8 locales. | Yes, 7 tests: the old message or a double count |
| 2. Label | The row menu and the grid card say **Reboot when online** when the device page does, including a device in maintenance that is no longer connected. The bulk bar keeps **Reboot**. | Yes, 6 cases with the change taken out. The cases that keep "Reboot", and the bulk bar test, pin what was there. |

Docs: `features/devices.mdx` names the label and the message.

| Check | Result |
|---|---|
| Web suites as in round 2, plus `src/components/shared/list` | 538 files, 9021 passed, 1 todo |
| `npx eslint src`, `npx astro check` (apps/web) | exit 0; 0 errors, 0 warnings, 483 hints |
| `pnpm pre-pr` | **59 passed, 1 failed:** the type check of `@breeze/api` ran out of memory again. This round changes no API file; **Type Check** and **CI Success** passed in CI on this head. |

**Not verified:** the new message and labels were not looked at in a browser (the longest mixed message on a phone is the one to look at), and no native speaker has read the translations.

**Left as it is**

- **Run script** in the row menu and on the grid card keeps its label, while the device page says that it waits. It was not part of this round.
- A reboot from the grid card or the device page still answers "Runs when the device is online", also for a quarantined device; its question says that an approval is needed.
- Quarantined is taken from the status that the list has read. For a device picked through "all matching" that the list never loaded, the message says that it runs at the check-in.
- No review round and no new review comment on the pull request, as asked.

## Round 2

Head read by the review: `0a27d223de`. Head now: `feeb926f43`.

| Point | What changed | Red first |
|---|---|---|
| 1. Second reboot | `commands.ts`: single route 409 `ALREADY_PENDING` with `commandId`, bulk route `skipped` with the same code. Only a `pending` reboot counts that has not passed its deadline and that was not queued under another organization (the claim never hands that one over). Other power commands do no lookup. The self-limiting comment is corrected. Web: device page, ticket and incident menus, grid card, row menu and bulk say that one is already waiting and where to cancel it; the bulk message counts these apart from failures, and is a warning when nothing was sent. Docs: `devices.mdx`, `commands.mdx`, `api.mdx`. | Yes: unit tests, the integration test on a real Postgres (red with the old route file), web tests. The ticket menu test was written together with the change and was not seen red. |
| 2. Expiry | One sentence without a number in the page, row, card, bulk and all-matching questions, 8 locales. | Yes |
| 3. Maintenance | A connected device in maintenance is no longer in "online now"; the question says that it gets the reboot at its next check-in. | Yes |
| 4. Quarantined | Own question and own hint: only after somebody approves the device. The bulk question says how many. | Yes |
| 5. Queued actions | The read of running commands ignores an older answer, also a failed one. | Yes |
| 6. Tests | All added. Force reboot on the open device page, and the older failed read, passed at once: the behaviour was there, the tests pin it. | Those two: no |

**CI red on `1e45405ee9`, Test API shard 1/8 (`devices.endpoints.test.ts`): it was the test's mock, not the route.** The test queues one database answer per device. The new lookup for device 1 took the answer meant for device 2 and read it as a waiting reboot, and each later answer moved up one place. The mock now answers the lookup with no row; no assertion was changed. The integration test shows on a real Postgres that the bulk route queues a device on which no reboot waits. The shard passed in CI on the new head.

**Review:** in-session reviewer subagent, one round. Fixed from it: an updating device that connects again no longer changes the question to "now"; "of them" in the quarantine sentence; a device that the list never loaded was named by its id; the docs name the two endpoints instead of claiming it for every path.

**Results**

| Check | Result |
|---|---|
| Web suites as in round 1, plus `src/services` | 520 files, 8615 passed, 1 todo |
| `npx eslint src`, `npx astro check` (apps/web) | exit 0; 0 errors, 0 warnings, 483 hints |
| `npx vitest run src/__tests__/devices.endpoints.test.ts src/routes/devices` (apps/api) | 105 files, 2357 passed |
| `deviceCommandOfflineQueue.integration.test.ts`, real Postgres | 31 passed |
| `npx vitest run contract` (apps/api) | 287 files, 9511 passed, 3 skipped |
| `pnpm pre-pr`, after the last code change | **59 passed, 1 failed.** The type check of `@breeze/api` ran out of memory, in every attempt. The three changed API test files were type checked on their own without errors, and **Type Check** passed in CI on this head. |

The web, contract and integration runs were made before the last commit, which changes only `devices.endpoints.test.ts`. The integration run was also before a later change to a comment in `commands.ts`.

**Not verified, and known limits**

- Nothing seen in a browser, no real device, no native speaker for the translations.
- Two reboot requests at the same moment can both pass the lookup, as with `refresh_inventory`. A lock or a unique index would close it.
- Other ways to queue a reboot (mobile quick action, fleet remediation, fix memory) do not go through these two routes and are unchanged.
- The mobile app shows the server's sentence, without the place to cancel.
- The maintenance question does not repeat the expiry sentence: the device is connected and the next check-in is close.
- Queued actions: a list read that began before a cancel can show the cancelled row again until the next read. This was there before and was left.
- One private note for the orchestrator: `apps/api/src/routes/devices/commands.ts`.

## Answers the brief asks for

- **Premise:** held. The comment "Left online-only on purpose, pending a product call" was there, the Power menu did not open for a device that was not online, and the list registry offered `reboot` whatever the status, except for a removed device.
- **Where a queued command is cancelled:** the **Queued actions** block on the device page's **Overview** tab (`DeviceQueuedActions.tsx`), while the command is pending. The confirmation names it.
- **Confirmations of the list:** the row menu, the grid card and the bulk action already asked before a reboot for every device, so none was added. The text changes for devices that are not online. What they send is unchanged.
- **Toast:** already followed the server's `delivery`; unchanged.
- **Queued actions** did not read again after a command was sent. It now does when a power or lock command is queued from the page.
- **Docs:** `features/devices.mdx` has a new short section, and the bulk paragraph and Queued Actions name the text and the tab. No page said that Reboot on the web device page needs an online device. `features/mobile.mdx` says it of the mobile app and was left.

## Review

Review run: in-session reviewer subagent, one round. Fixed: maintenance devices called "not online" in the list after five minutes; removed devices counted as online in an open bulk question; overlapping reads in Queued actions; one missing test. The summary is a comment on the PR.

## Checks (round 1)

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
4. **Expiry:** decided in round 2; the confirmations say it without a number.
5. **Row menu and grid card:** decided in round 3; they say **Reboot when online**.
6. **Pinned and hosted device lists** have no event stream, so an open question there follows new reads of the rows only.
7. **Maintenance:** decided in round 2; the question no longer says "now".
8. **Fix picker of the fleet pages** (`fleet/FixPickerModal.tsx`): the reviewer noted that its restart text says "immediately" for all devices. Outside this brief, not touched.
