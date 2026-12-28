# Handoff: search finds devices by serial number and address, and flows by name

- **PR:** #15653, https://github.com/LanternOps/breeze/pull/15653, open, not merged
- **State:** both findings are done and visible in the palette. All seven points of the independent review hold and are fixed. The palette was looked at as a single component in Chromium, not in the running app.

## Findings

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | `/devices/[id]` | F26: a device cannot be found by serial number or address in the global search | fixed | `GET /search?deviceFields=identifiers` and the palette |
| 2 | `/flows/[id]` | F7: a flow cannot be found by its name in search | fixed | `listFlows` searches the name, `GET /search?include=flows`, category Flows in the palette |

## Round 2

The seven points of the independent review.

| # | point | result | where | test |
|---|---|---|---|---|
| 1 | An optional read can break the whole search | fixed | `routes/searchOptionalRead.ts` (new), `routes/search.ts`. After the batch, one after the other, each in `withDbTransaction`, 2 s for identifiers and 1 s for flows per statement, catch outside. The answer carries `incomplete`; the palette says it in one line. | `searchTimeLimit.integration.test.ts` (a real lock until the limit); `searchDeviceIdentifiers.test.ts`, `searchFlows.test.ts`; palette: "an answer without one of its parts" |
| 2 | Slow searches add up | fixed | `CommandPalette.tsx`, `identifierSlot`. One search by identifier at a time, also when it goes with the names. The newest text waits; a changed text empties the place. | palette: "asks for one address at a time", "shows the names for a serial number at once", "starts no search that waited" |
| 3 | Enter can open the wrong device | fixed | `CommandPalette.tsx`, `answerKey`. An answer belongs to one text, organization and narrowing; rows for anything else are not rendered. The search for the former text ends when the text changes. | palette: "Enter right after a change", "a change of the organization" |
| 4 | A device with exactly the typed name can disappear | fixed | `routes/search.ts`. The names are read as without the parameter; the devices found by an identifier follow, without the ones already named, up to a category share of their own. `mergeDeviceMatches` is gone. | integration: "keeps another organization's device with exactly the typed name" |
| 5 | Addresses that are not found | fixed | `routes/searchDeviceIdentifiers.ts`, `lib/paletteIdentifiers.ts` | integration: "finds an address that reads as IPv6 and as MAC"; `parseDeviceIdentifiers`; `paletteIdentifiers.test.ts` |
| 6 | Whose flow is it | fixed | `CommandPalette.tsx`. Everything for all customers carries the mark, also in a narrowed search. | palette: "marks a flow for all organizations also when the search is narrowed" |
| 7 | NUL in `q` | fixed | `routes/search.ts`, 400 | unit and integration |
| – | Keyboard at 390 px | fixed | The list did not follow the arrow keys: the marked row went out of view. It scrolls now, and a pointer at rest does not take the mark back. | palette: "the marked row stays in view"; `e2e-tests/tests/command-palette-phone-keyboard.spec.ts` |

## Measured again

10,000 devices in 10 organizations, 30,000 network interfaces, as the unprivileged app role with a partner user; median of 7. "Names only" is the whole request without the parameters. The two reads are measured by themselves, inside the request.

| Typed | names only | identifier read | flow read, 300 flows | flow read, 3,000 flows |
|---|---|---|---|---|
| `pc` | 55 ms | not run | 14 ms | 54 ms |
| `host` (matches every device by name) | 64 ms | 16 ms | 12 ms | 54 ms |
| `nightly` (matches every flow) | 50 ms | 13 ms | 19 ms | 109 ms |
| first 4 characters of a serial number | 49 ms | 10 ms | 10 ms | 53 ms |
| whole serial number | 46 ms | 23 ms | 10 ms | 53 ms |
| whole MAC | 48 ms | 28 ms | 10 ms | 51 ms |
| whole IP | 49 ms | 22 ms | 11 ms | 52 ms |
| `10.1.2` | 46 ms | 512 ms | 10 ms | 55 ms |
| three groups of a MAC | 54 ms | 539 ms | 10 ms | 54 ms |
| `zzqqxx` (finds nothing) | 50 ms | 14 ms | 11 ms | 54 ms |
| `99.99.99` (part of an address, finds nothing) | 42 ms | 580 ms | 12 ms | 52 ms |

- The reads run one after the other now, so a request with both is the sum: 63 to 91 ms with 300 flows, about 0.6 s for a part of an address. The palette never lets the names wait for that one.
- The identifier read of a part of an address uses about a quarter of its 2 s. It grows with the number of interfaces: a much larger fleet can reach the limit and then sees the line "could not be searched".
- No index is named: none was found that helps a part of an address or a part of a name.

## Pages to look at in a browser

Open the palette with Ctrl/Cmd+K. Use a device whose serial number, IP and MAC are on its Hardware and Network tabs.

| Do | What must appear |
|---|---|
| type its serial number, then only the first four characters | the device; its second line begins "Serial number: …" |
| type its whole IP; then its MAC with dashes | "IP address: …"; "MAC address: …" as stored |
| type `10.1.2` | results by name at once, below them "Searching serial numbers and addresses…", then the section "Devices by address or serial number" at the end |
| type `10.1.2`, `10.1.23`, `10.1.234` quickly, with the network tab open | never two open requests with `deviceFields=identifiers` |
| type `10.1.2`, wait for the rows, type `zzqq` and press Enter at once | the rows are gone with the first new letter, and no page opens |
| type a word of a flow for all customers, with "This customer only" on | the flow, with the mark "Partner-wide" |
| 390 px wide, a text with many results, arrow down to the last | the marked row stays in view, nothing moves sideways |

## Checks

| Check | Result |
|---|---|
| API unit: `src/routes/search`, `src/routes/flows`, `src/services/flows/service.test.ts`, `src/services/aiToolsFlows`, `automationPrincipal`, `dbTransactionPromiseAll` | 10 files, 412 passed |
| integration: `src/__tests__/integration/search*`, `flowsPartnerRls` | 8 files, 84 passed |
| web: `components/layout`, `components/shared`, `lib/__tests__`, `lib/i18n`, `lib/palette*`, `locales`, `pageFilterFieldLabels.test.tsx` | 277 files, 4,447 passed, 1 failed: the guard against a direct `scrollIntoView`. The palette is now on its allowlist, as the other lists that follow the keyboard; `lib/__tests__`, `lib/palette*` and the palette tests again: 70 files, 1,275 passed. |
| `npx vitest run contract` (`apps/api`) | 291 files, 9,684 passed, 3 skipped. |
| `pnpm pre-pr` | 62 checks passed, 1 failed: the `@breeze/api` typecheck ran out of memory in its second half (all test files together) and is **left to CI**. Its first half, all source files, finished without an error, and the eight changed test files were typechecked by themselves without an error. |
| palette alone in Chromium, fixture answers, 390, 1024 and 1280 px | marked row in view, no overflow; the same check fails with the scrolling switched off |
| Playwright | the new spec was not run or typechecked: it needs the whole app. Its steps ran on the component alone |

**Seen red first:** API: 10 unit cases (addresses, NUL, order, missing part) and 4 integration cases (order together with site limit and limit, exact name, IPv6 and MAC, NUL). The first run of the time limit file, before the fix, gave no result: the searches waited behind the lock until the run was cut off. Web: 13 cases (overlapping requests, Enter, text changed back, missing parts, mark of a flow, scrolling, `2001:abcd:1234`). **Not seen red:** "a change of the organization takes the rows away", `10.11.12.13` as an IP address only, and `00.1a.2b` in the palette rules.

**Expectations changed:** with `deviceFields=identifiers`, a whole serial number no longer stands before a device whose name holds the text: names first (point 4).

## Not verified

- The running app in a browser.
- The full API and web suites, the other integration suites and the typecheck of all API test files are left to CI.
- As asked, there was no second review round after these changes.

## Decisions for the owner

1. **The time limits** are 2 s for identifiers and 1 s for flows, for each statement. They are in `OPTIONAL_READ_LIMIT_MS`.
2. **Six pairs with colons** (`00:1a:2b:3c:4d:5e`) are searched as a MAC and as the beginning of an IPv6 address, not as its middle. The middle would make every search for a whole MAC as slow as a part of an address.
3. **Four whole numbers with dots** (`10.11.12.13`) are an IP address only, though they could also be four bytes of a MAC, for the same reason. Three of them (`10.11.12`) are searched as both.
4. **The mark "Partner-wide"** is now on scripts for all customers in a narrowed search too, and for a partner with one customer: one rule for both kinds.
5. **The generated docs index** `apps/api/src/data/docsIndex.json` was not rebuilt: it is outside the allowed files. `scripts/build-docs-index.ts` does it.

## Refused calls

None.

## Release note

The global search finds devices by serial number, IP address and MAC address and says which one matched, and finds flows by name.

## Private

- one private note for the orchestrator: `apps/api/src/routes/search.ts`
- one private note for the orchestrator: `apps/api/src/routes/searchDeviceIdentifiers.ts`
- one private note for the orchestrator: `apps/api/src/services/flows/service.ts`
