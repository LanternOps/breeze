# Handoff, round 2: Wave C3a (#14901), the device record

PR #15046, https://github.com/LanternOps/breeze/pull/15046, last commit `42dda05cf7`. Not merged.

## Verdict per point

1. **Back shows the device in the address: fixed.** The claim in `DeviceDetails.tsx` still returns false for another path. For the same path and an entry without state it calls `seedRouterHistoryState()` and returns false. The writers of the hash are not changed.
2. **Tests: added, seen red.** `DeviceDetailPage.history.test.tsx`, 5 tests: "All runs" and "Edit details" with Back and Forward, state after a tab click, state after a raw write of the hash, and another page's entry left alone.
   - Seeding in the claim removed: 3 fail (both sequences and the raw write).
   - Seeding after a tab click removed: 1 fails (the tab click).
   - jsdom gives `undefined` where a browser gives null, so the claim accepts both, as `seedRouterHistoryState()` does.
3. **Chromium with the real router: proven.** For "All runs" and for "Edit details": A, the click, B, Back, Forward, C, Back, Back, Forward, Forward, Back, Back, Back. Address, title and tab were read at each of the 26 steps. Before the fix 6 steps showed B under A's address; after it 0.

`components/shared/record/` is not changed.

## Checks

| Check | Result |
|---|---|
| Web: `src/components/devices/Device*`, record and state parts, `src/lib/__tests__` guards, locales, i18n, link and history helpers | 291 files, 4795 passed, 1 todo |
| `pnpm pre-pr`, web lint and typecheck included | 57 passed, 0 failed |

## Not verified

- The other writers of the hash (after Run script, Workloads, Event Log, Topology) were not clicked through in Chromium. The raw-write test covers what they have in common.
- Browsers other than Chromium; a real API.
- The API contract suite was not run again: this round is web only.
- The whole web suite, integration and E2E: left to CI. CI and Strix results were not awaited.

## Release note

- Opening a device you have no access to now says so, instead of "Failed to fetch device".
- Back from one device to another shows the device in the address.

## Decisions for the owner

None new.
