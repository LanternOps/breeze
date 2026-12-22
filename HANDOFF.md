# Handoff: Wave C3a (#14901), the device record uses the shared record layout

- PR: #15046, https://github.com/LanternOps/breeze/pull/15046
- Branch: `feature/14884-shared-ui-parts/wave-14901`, base main. Not merged, issue not closed.
- Premise: holds. `components/shared/record/` with `recordAction` and `RecordState` is on main. No API change was needed.

## Release note

Opening a device you have no access to now says so, instead of "Failed to fetch device".

## Links and tests

Every link form to the page that was found on main opens the same view. Each is a row in `DeviceDetails.links.test.tsx`. The whole file (33 tests) also passes on main's `DeviceDetails.tsx`.

no hash, `#overview`, `#details`, `#patches`, `#filesystem`, `#alerts`, `#activities`, `#backup`, `#anomalies[/<id>]`, `#scripts[/<executionId>]`, `#scripts/view=all`, `#performance[/storage]`, `#eventlog[/<source>][&source=…][&from=…&to=…]`, `#tickets&chat=…`, `#chat[/<id>]`, `#ext:<extension>:<tab>`, `#topology[/view/…]`, `#linked-profiles`, `#workloads[/…]`, `#system-restore`, an unknown tab.

Existing tests: no file changed. Test ids stay. New test files: `DeviceDetailPage.states`, `DeviceDetails.links`, `DeviceDetails.recordLayout`.

## What a user notices

- Access denied, not found, a timeout and a server error each have their own message; Retry where it can help. A skeleton in place of a spinner.
- The header has no card. The identity line has labels ("Hostname: … OS: … Agent: …").
- A link to a tab that does not exist becomes `#overview` in the address bar. A link to an extension that is off shows Overview, not an empty page.
- On a device that does not offer Workloads, System Restore or Topology, a link to it still opens it, and it is listed under More while it is open.
- A refresh after an edit that is answered with "no access" or "not found" shows that answer.
- An older "Last seen" date follows the user's date format.

## What is lost or moved

- Lost: the device icon tile; the browser-history step of "Back to devices" on an error page (it is a link to the Devices list now).
- Moved: the badges (isolation, reboot pending, backup, reinstalled, uninstall) from beside the title to the line above the facts.
- Not changed: the actions, More, every confirmation, and Wake, which runs at once (C3b).

## What the shared layout lacks

Worked around in the page; `components/shared/record/` is not changed.

1. No way to clamp a long title or to put the status under it on a phone. The page adds the classes to what the layout drew.
2. The status pill always starts with a hidden "Status:"; an existing test wants the state alone.
3. The scope line has no "in organization › site" sentence. Location and the "viewing another organization" line are facts, so `scope.line` is not used.
4. The hash reader takes a selection with "=" in it (`#scripts/view=all`) for a key, so the tab is lost. Other records with such links would have the same fault.
5. A click on the open tab keeps its selection; an existing test wants it cleared.
6. `openTab` gives entries router state, so Back between tabs loads the page again when it was opened without a hash. This page claims those steps; other records on the layout have the same behaviour unless they do too.
7. Existing page tests replace the auth store and `DeviceDetails`. So the page draws the states with `RecordState`, and `<RecordPage>` through `renderRecord`; breadcrumbs stay with the page.

## Review

Review run: in-session reviewer subagent. No blockers. One medium finding (Back between tabs) fixed and checked in Chromium. Also fixed: a late refresh of the device shown before, two Turkish words, two test gaps, one test name. Kept: the error page's link to the plain Devices list, and a rewritten link that can return to its tab when that tab appears later.

## Checks

| Check | Result |
|---|---|
| Device page tests before any change | 46 files, 200 passed |
| Web: `src/components/devices/DeviceDetail`, `src/lib/__tests__`, `src/locales`, `src/lib/i18n`, `src/lib/deviceScriptsLink`, `src/lib/deviceEventLogLink`, `src/lib/samePageHistory`, `src/components/shared/record`, `src/components/shared/states` | 166 files, 2252 passed, 1 todo |
| `cd apps/api && npx vitest run contract` (started before the last web-only commit) | 284 files, 9464 passed, 3 skipped |
| `pnpm pre-pr`, web lint and typecheck included | 57 passed, 0 failed |

Seen red:

- 8 of the first 9 states tests on the old page.
- `#scripts/view=all`, on the first version of this change.
- The i18n key guard, on a header helper that took `t` as an argument. It is a hook now.
- 8 tests with these removed: the claim on Back, the `view=all` handling, the event log keys, the wait for an extension tab, the two refresh guards. All restored.

Chromium, 375 and 1280 px, stubbed API: online, offline, isolated with a pending reboot, long hostname, another organization's device, access denied, not found, server error, loading. No horizontal page scroll. At 375 px a long hostname takes two lines, the status is under it, and the action buttons take two rows. At 1280 px the actions are one row under the facts, two when offline. "More" in the tab strip runs a little past the content edge at 1280 px; it is the same on main. Overview, Event Log, Software, Back, Back, Forward: the right tab each time, one read of the device in total.

Refused calls: none.

## Not verified

- A real API, a real agent, dark mode.
- The Details tab in the browser: the stubbed API gave it no usable data. Its tests pass.
- The whole web suite, the whole API unit suite, integration and E2E: left to CI. CI results were not awaited.
- The translations were not read by native speakers.

## Decisions for the owner

1. Give the shared `heading` a class or a fit option, and delete the page's own hook for it?
2. Move items 4 and 6 above into the shared layout, so that no other record needs a workaround?
3. Is the labelled identity line ("Hostname: …") wanted on the device, where it was unlabelled?
4. Four texts are no longer used: `deviceDetailPage.failedToFetchDevice`, `.loadingDevice`, `.goBack` and `deviceDetails.agentV`. They were left because this wave writes only its own locale block.

One private note for the orchestrator: `apps/web/src/components/devices/DeviceDetails.tsx`.
