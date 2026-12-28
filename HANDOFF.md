# Handoff: EDR page and the record of an incident (after round 2)

PR: #15646, https://github.com/LanternOps/breeze/pull/15646 (branch `fix/edr-and-incident-record-pages`, `Refs #14971, #14905`). Not merged, no issue closed.

## Round 2

All eight points hold. Tests are in `components/security/edr/edrFindings.test.tsx` (E) and `components/incidents/IncidentSourceFinding.test.tsx` (I).

| # | point | result | where | test |
|---|---|---|---|---|
| 1 | A finding and its incident can be matched wrongly | fixed | `edr/sourceMatch.ts` (new) holds the one rule; used by `edr/usePromotedIncidents.ts` and `IncidentSourceFinding.tsx` | E "an incident that names an id which its provider gave twice" (4); I "says that it is not certain, and links to the list" (5), "the device settles it", "could not be looked up, with Retry" |
| 2 | Clear keeps the opened finding of a refused link | fixed | `edr/useEdrList.ts`: the open finding leaves the address with the organization. A link now carries Breeze's own id, which occurs once | E "a refused link of another organization leaves no finding behind" |
| 3 | The question of Quarantine names only five | fixed | `edr/useS1Quarantine.tsx`: all, in a part that scrolls; threats without a known device are counted on their own | E "names every threat, and counts only the devices that Breeze knows" |
| 4 | Leaving the tab during a batch loses the refusals | fixed | The batch belongs to `EdrPage.tsx`; its result shows on every tab of the page, only for the organization in view when it was started | E "keeps the refused ones when another tab is opened", "takes no second batch", "keeps the refused ones for the organization" |
| 5 | A Huntress finding without a date | fixed | `edr/usePromotedIncidents.ts`: no time limit when a finding on screen has no date | E "links to its incident after a reload" |
| 6 | A link to another provider moves to SentinelOne | fixed for a refusal; a failed read already kept the address, now tested | `EdrPage.tsx`: "Access denied" in place of the list, address kept | E "says that they may not be read, and keeps its address", "keeps its address when they could not be read, and opens the finding after Retry" |
| 7 | The page size is lost on reload | fixed | `edr/useEdrList.ts`: `size` in the address | E "a reload keeps the size of the page", "a size that no page has is not asked for" |
| 8 | Docs | fixed | `edr-integrations.mdx`: question and "Open incident" only for `/security/edr`; the device page creates the incident at once | none |

Missing tests: added. Double click on the confirm button, another page during a batch, and a question open while the organization changes **passed on the former code too**: they guard, they do not prove a fix. The double click has a guard of its own now.

**Rule of point 1.** A link is offered when exactly one incident and one finding of the organization have the provider's id, and the finding is of a device that the incident names, if it names one. Up to 1,000 findings are read to count them. When there are more, only a matching device settles it: a second finding with the same id on the same device, beyond those 1,000, would go unseen. Without a certain match the row says that an incident names this id but may be about another finding, with no button, since the server takes one incident for each id.

**Conflict in `pageFilterFieldLabels.test.tsx`:** none so far; `main` had not moved.

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | `/security/edr` | F5, already promoted is not shown | fixed | SentinelOne and Huntress rows and details show "Open incident". Only when the match is certain (round 2, point 1). Needs `alerts:read`; looks through up to 1,000 incidents. Beyond that the button stays, and the server refuses a second incident. |
| 2 | `/security/edr` | F6, a detection cannot be opened | fixed | A panel on all three tabs, in the address (`open=`). The row opens it; the device is a link. |
| 3 | `/security/edr` | F7, filters drawn separately | fixed, in part needs the API | One shared filter bar and address form; organization on every tab. A date only on SentinelOne: the other two routes take none. |
| 4 | `/security/edr` | F10, numbers on the strip are plain text | fixed, in part needs the API | Open detections is a link where the provider has one connection. The other numbers have no list that shows the same rows. |
| 5 | `/security/edr` | F11, text names two providers | fixed | The page text names none; each tab names its own. |
| 6 | `/security/edr` | F12, quarantine differs from the Threats page | fixed | Tick and bar here too. The Threats page itself was not touched (left: other work). |
| 7 | `/incidents/[id]` | F2, an incident cannot be worked on | was fixed already, rest needs the API | Status steps, Close, Add note (`alerts:write`) and Report (`alerts:read`) are in `IncidentDetailPage.tsx` and `incidentRecordHeader.tsx`. Assigning has no route. |
| 8 | `/incidents/[id]` | F8, the finding is not linked | fixed | "Started by" on the overview opens exactly that finding, or says that it is not certain and links to the filtered list. |

## Needs the API

- Assign an incident to a person: `assignedTo` is taken only when an incident is created.
- `GET /huntress/incidents`: a date filter.
- `GET /edr/detections`: a date filter, a search, and a filter by connection (then the count of a provider with several connections can be a link).
- Lists behind the strip's other numbers (endpoints, linked, unhealthy).
- One finding by its id, for all three providers, and the findings with one provider id. Today both are found by reading the list, up to 1,000 rows.
- An incident that keeps Breeze's own id of its finding, as the detections of the other providers have. Then no match is uncertain.

## Look at in a browser

- `/security/edr`, all organizations: add the filters Organization and Detected, copy the address into a new tab.
- The same page at 390, 1024 and 1280 px: phone cards, the actions column, the bar of ticked threats.
- Click a threat's name, then Back; and Close.
- Tick several active threats, Quarantine: the question names threats and devices. With one refused: the list above the rows, and which ticks stay.
- A threat promoted earlier shows "Open incident".
- Tick more than five threats, one of an unknown device: the list in the question scrolls.
- Start a quarantine of several threats and open the Huntress tab at once: the refused ones appear there too.
- `#other-edr` as a person who may not read the other providers: "Access denied", and the address stays.
- `#other-edr` with a connected provider: "Open detections" on its strip, and the sentence about closed ones.
- `/incidents/<id>` of a promoted incident: the "Started by" card, with all organizations, with its own one, and with another one chosen (text in place of the link).

## Review (round 1)

Review run: in-session reviewer subagent. Six findings, all fixed: a failed list left the open details loading; refusals of a batch were cut off in the toast; a link failed after the provider renamed the finding; an action cleared ticks made for something else; no test pressed Back; keyboard focus was lost after Clear on an unreadable filter. It found no request that can reach another threat, device or organization than the one named.

## Checks (round 2, on the last commit)

| Check | Result |
|---|---|
| `src/components/security` | 1220 passed, 66 files |
| `src/components/incidents` + `src/components/shared` + `pageFilterFieldLabels.test.tsx` | 1793 passed, 113 files |
| `src/lib/__tests__` + `src/lib/i18n` + `src/locales` | 1859 passed, 1 todo, 107 files |
| `pnpm pre-pr` | 61 passed, 0 failed, 0 skipped |

`origin/main` had nothing new to merge. Whole web and API suites: left to CI. API contract tests: not run, nothing they read was changed.

**Seen red.** The implementation was written before its tests. The tests were then run against the former sources: 26 of 27 EDR tests failed; 5 of 6 tests of the incident's link failed before the card existed; after the review 6 new or changed tests failed before their fixes (the two on Back and on closing twice passed at once). Round 2: 20 new tests failed on the former sources; one of them, "another page during a batch", failed there only because of an earlier test and passes alone.

## Not verified

- No browser: layout, focus and Back were only tested in jsdom or read in the code.
- No live provider data; how often a provider renames a finding is not known.
- No Playwright spec was run. None uses a control that changed.
- The new translations were not read by native speakers.

## Refused calls

None.

## Decisions for the owner

- **Size:** about 4,200 changed lines without locale files (about 1,600 are deletions), over the 2,500 of the brief. The three tabs share one list, so the findings could not be split cleanly. Nothing was added after that was seen, except fixes from the review.
- **Closed detections:** the third tab still shows only open ones at first, and now says so. Alternative: show all.
- **Kill and Roll back** stay on the row; only Quarantine moved to the selection.
- **Uncertain match:** the row then has neither a link nor the button. Alternative: keep the button and let the server refuse.
- **No other provider connected:** a link to that tab still opens SentinelOne; only a refusal or a failure keeps the address, as asked.
- **Double click on "Create incident":** `usePromotion.tsx` was left as it is (other work on that folder); not tested here.
- **Another organization chosen:** the incident then names its finding and says to choose that organization, because the list would refuse the link.
- **`no-bare-hash-anchor` allowlist:** one entry added, with its reason.
- **Order of work:** the brief asks for tests first; see "Seen red".

## Release note

Security: on the EDR page every finding opens with its details, shows the incident it already became, and all tabs share one filter bar that can be linked to. Quarantine works on several threats at once, and an incident links to the finding that started it.
