# Handoff, round 3: Wave C3a (#14901), the device record

PR #15046, https://github.com/LanternOps/breeze/pull/15046, last commit `dcbddb84b0`. Not merged. It contains #15061 (up to `1900118c36`) and merges after it; the PR body says so.

## What changed

- The branch of #15061 is merged in, and once more after it moved. Main is merged in too: #14954 changed the Details tab of this page meanwhile. No conflicts.
- The page's own `claimSamePageHistory` effect is deleted, with its imports. Back and Forward are the layout's (`useRecordHistory`).
- `seedRouterHistoryState()` is gone from `switchTab` as well: `place.openTab` does it, and the test for it stays green.
- Workarounds replaced by the layout's own means, all three:
  - `heading: { clamp: true }` for `useDeviceTitleFit`. The title's own `id` went with the hook, which was its only user.
  - `place.openTab(tab, ownKeys, { clearSelection: true })` in `switchTab`.
  - no `hashTab` override for `#scripts/view=all`.
- Nothing visible changed. At 375 and 1280 px, in five states (online, long hostname, offline, isolated, another organization), every part has the same place and size. At most 34 pixels per image differ, by at most 2 of 255. Two runs of the same code differ in the same way, so this is rendering noise.
- `DeviceDetailPage.history.test.tsx`: 4 tests more, 9 in all. Its stand-in for the router now loads pages with a delay and can be stopped, as the real one does.

## Seen red, then green

With #15061 merged and the page's effect still there, 3 tests failed, and the same 3 sequences were wrong in Chromium with the app's router:

| Sequence | Before | After |
|---|---|---|
| B, A, Back, Forward while B loads | address A, page B | A |
| The same after a tab change on A | address A, page B | A |
| Click on B, Back between tabs of A while B loads | B opened | A |

The walk A, a change of the hash, B, Back, Forward, C, and Back and Forward through all three is right at every step in Chromium, for a tab click, a plain write of the hash, "All runs" and "Edit details". Both runs were repeated after the second merge of #15061.

## Checks, on the last commit

| Check | Result |
|---|---|
| Web: device suites, shared record and state suites, `ActionMenu`, guards, locales, i18n, link and history helpers | 303 files, 4936 passed, 1 todo |
| `pnpm pre-pr`, with lint and typecheck of apps/web | 57 passed, 0 failed |

## Not verified

- Browsers other than Chromium; a real API. Page loads were held back by the test, not by a slow server.
- The new "Device groups" card of #14954 was not looked at in the browser on this page. Its tests pass.
- The API contract suite was not run again: this branch changes nothing in the API.
- The whole web suite, integration and E2E: left to CI. CI and Strix results were not awaited.

## Release note

- Opening a device you have no access to now says so, instead of "Failed to fetch device". Back from one device to another shows the device in the address.

## Decisions for the owner

None new.
