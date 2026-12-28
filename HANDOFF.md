# Handoff: EDR page and the record of an incident

PR: #15646, https://github.com/LanternOps/breeze/pull/15646 (branch `fix/edr-and-incident-record-pages`, `Refs #14971, #14905`). Not merged, no issue closed.

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | `/security/edr` | F5, already promoted is not shown | fixed | SentinelOne and Huntress rows and details show "Open incident". Needs `alerts:read`; looks through up to 1,000 incidents of the time on screen. Beyond that the button stays, and pressing it still leads to the incident as before. |
| 2 | `/security/edr` | F6, a detection cannot be opened | fixed | A panel on all three tabs, in the address (`open=`). The row opens it; the device is a link. |
| 3 | `/security/edr` | F7, filters drawn separately | fixed, in part needs the API | One shared filter bar and address form; organization on every tab. A date only on SentinelOne: the other two routes take none. |
| 4 | `/security/edr` | F10, numbers on the strip are plain text | fixed, in part needs the API | Open detections is a link where the provider has one connection. The other numbers have no list that shows the same rows. |
| 5 | `/security/edr` | F11, text names two providers | fixed | The page text names none; each tab names its own. |
| 6 | `/security/edr` | F12, quarantine differs from the Threats page | fixed | Tick and bar here too. The Threats page itself was not touched (left: other work). |
| 7 | `/incidents/[id]` | F2, an incident cannot be worked on | was fixed already, rest needs the API | Status steps, Close, Add note (`alerts:write`) and Report (`alerts:read`) are in `IncidentDetailPage.tsx` and `incidentRecordHeader.tsx`. Assigning has no route. |
| 8 | `/incidents/[id]` | F8, the finding is not linked | fixed | "Started by" on the overview opens exactly that finding. |

## Needs the API

- Assign an incident to a person: `assignedTo` is taken only when an incident is created.
- `GET /huntress/incidents`: a date filter.
- `GET /edr/detections`: a date filter, a search, and a filter by connection (then the count of a provider with several connections can be a link).
- Lists behind the strip's other numbers (endpoints, linked, unhealthy).
- One finding by its id, for all three providers. Today a link is resolved by reading the list: up to 1,000 rows, and up to 1,000 more without the search.

## Look at in a browser

- `/security/edr`, all organizations: add the filters Organization and Detected, copy the address into a new tab.
- The same page at 390, 1024 and 1280 px: phone cards, the actions column, the bar of ticked threats.
- Click a threat's name, then Back; and Close.
- Tick several active threats, Quarantine: the question names threats and devices. With one refused: the list above the rows, and which ticks stay.
- A threat promoted earlier shows "Open incident".
- `#other-edr` with a connected provider: "Open detections" on its strip, and the sentence about closed ones.
- `/incidents/<id>` of a promoted incident: the "Started by" card, with all organizations, with its own one, and with another one chosen (text in place of the link).

## Review

Review run: in-session reviewer subagent. Six findings, all fixed: a failed list left the open details loading; refusals of a batch were cut off in the toast; a link failed after the provider renamed the finding; an action cleared ticks made for something else; no test pressed Back; keyboard focus was lost after Clear on an unreadable filter. It found no request that can reach another threat, device or organization than the one named.

## Checks

| Check | Result |
|---|---|
| `src/components/security` + `src/components/incidents` | 1321 passed, 75 files |
| `src/components/shared` + `pageFilterFieldLabels.test.tsx` | 1668 passed, 104 files |
| `src/lib/__tests__` | 869 passed, 1 todo, 54 files (an earlier run failed once: `no-bare-hash-anchor` wanted an allowlist entry for the new link) |
| `src/lib/i18n` + `src/locales` + `pageFilterFieldLabels.test.tsx` | 1133 passed, 54 files |
| `pnpm pre-pr` | 61 passed, 0 failed, 0 skipped (contracts, eslint, `astro check` for web and docs) |
| Docs search | `edr-integrations.mdx` and `incident-response.mdx` changed: where Quarantine is, and "Open incident" |

All after merging `origin/main`. Whole web and API suites: left to CI. API contract tests: not run, nothing they read was changed.

**Seen red.** The implementation was written before its tests. The tests were then run against the former sources: 26 of 27 EDR tests failed; 5 of 6 tests of the incident's link failed before the card existed; after the review 6 new or changed tests failed before their fixes (the two on Back and on closing twice passed at once).

## Not verified

- No browser: layout, focus and Back were only tested in jsdom or read in the code.
- No live provider data; how often a provider renames a finding is not known.
- No Playwright spec was run. None uses a control that changed.
- The new translations were not read by native speakers.

## Refused calls

None.

## Decisions for the owner

- **Size:** about 3,700 changed lines without locale files (about 1,600 are deletions), over the 2,500 of the brief. The three tabs share one list, so the findings could not be split cleanly. Nothing was added after that was seen, except fixes from the review.
- **Closed detections:** the third tab still shows only open ones at first, and now says so. Alternative: show all.
- **Kill and Roll back** stay on the row; only Quarantine moved to the selection.
- **Another organization chosen:** the incident then names its finding and says to choose that organization, because the list would refuse the link.
- **`no-bare-hash-anchor` allowlist:** one entry added, with its reason.
- **Order of work:** the brief asks for tests first; see "Seen red".

## Release note

Security: on the EDR page every finding opens with its details, shows the incident it already became, and all tabs share one filter bar that can be linked to. Quarantine works on several threats at once, and an incident links to the finding that started it.
