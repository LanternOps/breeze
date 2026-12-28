# Handoff, round 2: device pages (`fix/device-pages-say-more`)

PR: [#15480](https://github.com/LanternOps/breeze/pull/15480), commit `11b7c85a07`. Not merged, nothing closed. Web only, plus three sentences in `features/devices.mdx`. Pushed head: `352bb67d24`; `main` moved several times and was merged each time.

## Changes

| # | Point | Result |
|---|---|---|
| 1 | Remove and Delete permanently for one device | One implementation, `devices/useDeviceRemoval.tsx`, for the list, the cards, the groups, the comparison and the record. One pending removal per device, a second is refused, Undo ends it. Refusals are asked in a queue; an open question keeps its device. Closing or reloading sends what was confirmed. A refusal on another page is a message. Names as in the list, with the organization where several are in view |
| 2 | Comparison | A removed device stays when its menu is opened; it goes when it changes to removed or is gone |
| 3 | Offline texts | Patches, vulnerabilities, scripts: runs only if the device is back in time, then expires |
| 4 | Alert history | The alerts stay; the error with Retry is below them |
| 5 | Unassigned devices, Deploy keys | Says how many devices no longer wait, cleans the address; the active tab keeps `key=` |
| 6 | Send message | Writes into the address only while the address is its own |
| 7 | Lock | Disabled with the reason on rows and cards |

An in-session reviewer read the diff once and found three narrow faults, all fixed with a test: a late answer of the message dialog wrote into another tab's address; a refusal that a broken page could not draw was lost; a failed "Show more" was silent when an action on an alert took its place.

## Checks, on `f95c4319f0`

Two later merges of `main` changed one line of `DeviceDetailPage.tsx`, shared record and loading parts, and API files. After the first of them the device record, those shared parts, the guards and the web typecheck ran again and passed; the second brought no web, docs or package file.

| Check | Result |
|---|---|
| `src/components/devices` (two shards) | 405 files, 6,730 tests passed |
| `src/components/endpointMessages`, `incidents`, `tickets/DeviceTicketsTab`, locale guards, `src/lib/__tests__` (mutation guard) | 121 files, 2,064 passed, 1 todo |
| `pnpm pre-pr` | 59 passed, 0 failed, 0 skipped |

## Seen red

With the old sources and the new and adapted tests, 27 tests failed, among them all five that point 1 asks for: second delete with Undo, two refusals, leaving during the wait, reload during the wait, one hostname in two organizations. The three faults of the reviewer were each seen red before their fix, and so was the organization in the question of a group's device.

- Not seen red: the exact sentence for an offline device in the patch and vulnerability questions. The old test asked only for its first words.
- Two tests also passed before their fix, as they should: the group question names no organization while one customer is listed, and a question already seen is not told again.

## Decisions for the owner

- A second removal of a device is refused; it does not replace the first.
- A bulk removal of several devices leaves out one that waits for Undo, with a message, so that Undo keeps working.
- The next "Delete anyway" question opens a moment after the answer to the one before, so that a double click cannot answer both.
- The texts say "in time" and no number of days, because the period can be set on the server and the page does not know it.
- One comment was posted on the PR, as asked; no new `@strix-security review` was requested.

## Not verified

- Nothing was looked at in a browser. Sending on reload is tested with the event, not with a real page close.
- The whole web suite, the API suites and the Playwright specs were not run; CI has the first two.
