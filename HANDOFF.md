# Wave C3b (#14902): the device record's More actions is the shared menu

**PR:** #15108, https://github.com/LanternOps/breeze/pull/15108
**Branch:** `feature/14884-shared-ui-parts/wave-14902` (base `main`). Not merged, issue not closed.

The premise holds: `DeviceRecordHeader.tsx` is on main and `DeviceActions` is mounted through it. No API change was needed. None of the files closed to this wave was changed.

## The table: every action the record offers

Written against main's code before any change (`deviceActionsTable.fixture.ts`, run by `DeviceDetailPage.actionsTable.test.tsx` on the real page and the real action row). It passed there with 96 tests, at both widths. After the change the same tests pass with one value changed: the id of the phone's menu button (`device-actions-sheet-trigger` → `device-actions-menu`). One test helper also got braces, for the typecheck. 78 tests for double clicks and a change of device were added after them.

"Live" = disabled unless the device is online, with the reason *Device is offline* / *Device is in maintenance mode* / *Device is removed*. A silent agent is an offline device whose watchdog reports. An isolated device behaves as an online one except for the isolation rows. Without its permission an action is left out, except Connect Desktop.

| Action | Permission | Hidden when | Disabled when | Question | Request | Afterwards |
|---|---|---|---|---|---|---|
| Wake | `devices:execute` | not offline, or the server hides it | never | none, runs at once | `POST /devices/:id/commands` `{type:"wake"}` | Wake packet sent … via relay …, then watches |
| Run script | `scripts:execute` | never (offline, silent, maintenance: "Run script when online", queued) | removed: Device is removed | script picker | `POST /scripts/:id/execute` `{deviceIds, runAs}` | Script "…" queued for …; opens Scripts |
| Connect Desktop | `remote:access` | never | live; without the permission: the reason that names it; policy; headless | none | `POST /remote/sessions` `{deviceId, type:"desktop"}` | opens the viewer |
| Remote Tools | `devices:execute` | never | live; policy: Remote tools disabled by policy "…" | none | none, goes to `/remote/tools` | – |
| Reboot | `devices:execute` | never | live | Reboot Device: Are you sure … (Windows: BitLocker box) | `POST …/commands` `{type:"reboot"[, bitLockerChoice]}` | Reboot command sent to … |
| Reboot in safe mode | `devices:execute` | not Windows | live | Reboot to Safe Mode: Are you sure … | `POST …/commands` `{type:"reboot_safe_mode"[, bitLockerChoice]}` | Reboot to Safe Mode command sent to … |
| Force reboot now | `devices:execute` | never | live; agent below 0.125.0 | type the hostname; MFA step-up when asked | `POST /devices/:id/force-reboot` | Force reboot queued for … |
| Shut down | `devices:execute` | never | live | Shutdown Device: Are you sure … | `POST …/commands` `{type:"shutdown"}` | Shutdown command sent to … |
| Isolate from network… | `devices:execute` | already isolated | the server's reason (e.g. removed) | dialog: reason, duration (72 h), incident | `POST /devices/:id/network-isolation` | Network isolation requested |
| Release isolation… | `devices:execute` | not isolated | never | dialog: reason | `POST …/network-isolation/:episode/release` | Isolation release requested |
| Start chat | `endpoint_messages:send` and `tickets:write` | removed; messaging off in the build | never, the dialog says why | chat dialog | from the dialog | – |
| Refresh | `devices:execute` | never | live | none, runs at once | `POST …/commands` `{type:"refresh_inventory"}` | Inventory refresh requested for … |
| Run vendor updates | `devices:execute` | not Windows; the server names no vendor tool | live; agent below 0.127.0 (check only: 0.131.0); vendor not open yet | dialog: categories, restart | `POST /devices/:id/oem-updates/run` | Vendor updates started on … |
| Deploy software | `devices:execute` | never | never | none | none, goes to `/software#deploy=:id` | – |
| Install Homebrew | `devices:execute` | not a Mac | never | Install Homebrew: … | `POST /devices/:id/homebrew-bootstrap` | Homebrew install queued for … |
| Clear Sessions | `devices:read` and `remote:access` | never | never | Clear your own stalled remote sessions … | `DELETE /remote/sessions/stale?deviceId=:id` | Cleared N sessions for … |
| Restart agent | `devices:recover_agent` | removed | never, also for a silent agent | Restart the Breeze agent? with the watchdog's last report | `POST /devices/:id/agent-recovery` `{action:"restart_agent"}` | Agent restart requested for … |
| Move to Organization | `devices:write` and `organizations:write`, partner or system scope | otherwise | never | Move … to another organization | from the dialog | – |
| Edit details | `devices:write` | never | never | none | none, opens Details | – |
| Move to site | `devices:write` | never | never | site picker | `PATCH /devices/:id` `{siteId, expectedSiteId}` | … moved to new site |
| Start maintenance | `devices:write` | in maintenance, removed | never | dialog: reason, duration | `POST /devices/:id/maintenance` `{enable:true, reason, durationHours}` | … put into maintenance mode |
| End maintenance | `devices:write` | not in maintenance | never | End maintenance for …? | `POST …/maintenance` `{enable:false}` | … taken out of maintenance mode |
| Remove | `devices:delete` | removed | never | Remove …? What should happen to the agent? | after 5 s Undo: `DELETE /devices/:id` `{uninstallAgent}` | Removing "…"… with Undo |
| Restore | `devices:delete` | not removed | never | none, runs at once | `POST /devices/:id/restore` | … has been restored |
| Delete permanently | `devices:delete` | not removed | never | Delete … permanently? | after 5 s Undo: `DELETE /devices/:id/permanent` | Permanently deleting "…"… with Undo |

"Start an AI task" is offered where that feature is on, as before.

## What a person notices

- One menu, "More actions", on every screen. On a phone the button still reads "Actions" and the primary stays a button.
- Every disabled action says why, as text. Refresh on a wide screen was grey without a reason before.
- Destructive actions are last, after a line: Force reboot, Shut down, Remove / Delete permanently.
- On a phone, Connect Desktop shows "creating a session", a failure and its cards on the page; the sheet hid them when it closed.
- A question still open closes when the page shows another device. Before, five stayed open (script picker, move to organization, move to site, start maintenance, delete permanently).

## Lost or moved

- Item icons: `ActionMenu` draws none.
- Item height on a phone: about 32 px (48 with a second line), the sheet had 44 px.
- On a phone "Start an AI task" is a button in the row, not a menu item: it owns the question it asks.
- The order of the items: the destructive ones moved to the end, also in Power.
- "Remote tools disabled by policy" was English in every language; it is now translated in all 8 (`devices:deviceRecord.remoteToolsPolicy`, `remoteToolsPolicyNamed`). The English text is the same. The wave left no unused key.
- The tests of `compact` moved to the full form or to phone width and keep their assertions; a reason that was a hover title is now asserted as text.

## What `ActionMenu` lacks (worked around in the page, `MenuSlot.tsx`)

- a trigger that is disabled or busy, with a reason;
- word of when it opens and closes (isolation is only asked for while the menu is open);
- icons, and an item height fit for touch.

`MenuSlot` reads and sets attributes on the menu's button from outside. It can go when `ActionMenu` has these.

## Release note

The device's More actions menu is the same on desktop and phone, and a disabled action says why.

## Seen in Chromium (stubbed API)

- 1280 px, online: 13 items; Power has Reboot, Reboot in safe mode, a line, Force reboot now, Shut down. Offline: Refresh, Reboot and Run vendor updates are grey with "Device is offline"; Power does not open.
- 375 px with touch, online / offline / removed: the menu stays inside the window (346 of 375 px wide), scrolls inside, and the page does not scroll sideways. Destructive items last.
- Keyboard: Enter opens and focuses the first item, arrows and End move, Escape closes and puts focus back on the button; the same after a dismissed question.
- A tap on Clear Sessions opened its question and had sent nothing. A tap on Connect Desktop sent one `POST /remote/sessions`; the stub refused it and the page said "Connection failed: …".
- The looks at the online and offline device were repeated on the final code, with the same result; the removed device was looked at before the review fixes only.

## Review

Review run: in-session reviewer subagent (one, reading only). It compared old and new for every state, width and permission and found no change to any action. Seven smaller findings, all fixed:

1. Isolation was still asked for after the screen was turned with the menu open. Fixed, tested.
2. A test looked for a test id that would have been gone for the wrong reason. Fixed; an isolation item without its dialog can no longer be drawn.
3. Power was replaced by another button when the device went offline, and focus was lost. It is one button now, tested.
4. A busy menu button no longer said that it was disabled. Fixed, tested.
5. The progress of Connect Desktop might not have been announced. Its live region is now always there.
6. In Turkish the phone button's name did not contain its visible word. Name and word are the same now, tested.
7. Missing tests: isolation reads, a refused session beside the menu, the other device states at phone width. Added.

My own full run then found that closing the questions by remounting the page broke a test of main about overlapping loads. The page now resets only its questions.

## Checks

| Check | Result |
|---|---|
| all of `src/components/devices` (4 shards) | 375 files, 5,926 passed |
| `src/lib/__tests__`, `src/lib/i18n`, `src/locales` | 100 files, 1,807 passed, 1 todo |
| `src/components/remote`, command palette, `ActionMenu` | 61 files, 995 passed |
| `eslint src` (web) | clean |
| `astro check` | 5,431 files, 0 errors, 0 warnings |
| API contract tests (`npx vitest run contract`) | 284 files, 9,467 passed, 3 skipped |
| `pnpm pre-pr`, complete, on the merged tree after the last code change | 58 passed, 0 failed, 0 skipped (web and docs typecheck included) |

The suites ran on ed33cbdcc3, the last code change. After that only `origin/main` was merged (agent code, one CI file and documents, nothing in `apps/web`), and `pre-pr` ran on the result. The plan's command for this wave is contained in the full run of `src/components/devices`. A first typecheck on its own ended without a result for lack of memory; the one inside `pre-pr` is complete.

## Seen red

- The table's own first runs, until its expectations matched main (never the other way round).
- `DeviceDetailPage.states.test.tsx` (1), by my first way of closing questions; fixed, not the test.
- Faults put in on purpose: no reset on a device change (10 cases fail), no "closed" report from the menu (2), another permission on Restart agent (5). All restored.

## Refused or failed calls

No call was refused. One thing differs from the brief: the comment `@strix-security review` was sent with exactly that body, but a footer ("Generated by Claude Code") was added to it on the way. If the review did not start, post the line again by hand: https://github.com/LanternOps/breeze/pull/15108#issuecomment-7979797685

## Not verified

- On a real device: Connect Desktop, isolation and release, Restart agent. To be done by a person.
- A real phone, a screen reader, Safari and Firefox.
- The session picker and the other Connect Desktop cards at phone width in a browser (one card is covered by a unit test).
- What is left to CI: the API unit suite, the rest of the web suite, integration shards, E2E.

## Decisions for the owner

1. **Wide screens keep their buttons.** Run script / Wake, Connect Desktop, Remote tools and Power stay in the row; only the rest is in More actions. The brief names only the sheet, `compact` and one test id as going, and existing tests hold the Power button. Spec section 3 and the comment on `DEVICE_HEADER_CLASS` can be read as "everything but the primary goes into More". If that is wanted, it is a change of `inHeader` in `DeviceActions.tsx`.
2. **Touch size.** 32 px items are the shared menu's; 44 px needs a change in `ActionMenu`.
3. **Deploy software and Move to site are offered on a removed device,** as on main. Moved unchanged; say if they should not be.
4. **Connect Desktop's choice of tool** stays on wide screens only, as on main.
5. **`DeviceActions.tsx` is 715 lines** (1,459 before). The menu's items, the record's registry entries and `MenuSlot` are files of their own; the rest was not split further.
