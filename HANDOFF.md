# Handoff: search finds devices by serial number and address, and flows by name

- **PR:** #15653, https://github.com/LanternOps/breeze/pull/15653, open, not merged
- **State:** both findings are done and visible in the palette. Not looked at in a browser.

## Findings

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | `/devices/[id]` | F26: a device cannot be found by serial number or address in the global search | fixed | API in round 1, palette in round 2 |
| 2 | `/flows/[id]` | F7: a flow cannot be found by its name in search | fixed | `listFlows` searches the name, `GET /search?include=flows`, category Flows in the palette |

## Round 2

| # | asked | result | where |
|---|---|---|---|
| 1 | `listFlows`: search on the name | done | `services/flows/service.ts`. `search`, escaped, any case, in the shared conditions. `preferOrgId` only ranks. Without a text the conditions, order and count are the ones of before. |
| 2 | the kind `flows` in `search.ts` | done | `include=flows`. Same switch, scopes and permission as `routes/flows.ts`; calls `listFlows`. Order: preferred organization, exact, beginning, part, name, id. A partner-wide flow counts as preferred when it runs for that organization. |
| 3 | the palette | done | The second line of a device starts with what matched. Flows only while the menu offers Flows. An API that does not know the parameters gives the results of today (tested). 8 locales. |
| 4 | part of an address | done | `lib/paletteIdentifiers.ts`. Names first, then a second request; its devices are the last section, so no row moves. Numbers below. |
| 5 | docs page | done | `reference/filters-and-search.mdx` |

When identifiers are asked for:

| Typed | Request |
|---|---|
| `pc`, `abc`, `10.`, `10.1` | by name only |
| from four characters that can begin a serial number, whole IP, whole MAC | in the one normal request |
| part of an IP from two dots, part of a MAC, IPv6, only hex digits from six on | after the names, in a second request |

The brief says `deviceFields=identifiers` in "both requests", the first one and the retry without the preferred organization: that is so for the second row of the table. For the third row it goes only in the request after the names.

## Measured again

10,000 devices in 10 organizations, 30,000 network interfaces, as the unprivileged app role with a partner user; median of 7 whole requests. "Before" is the request without the new parameters.

| Typed | before | first request, 300 flows | first request, 3,000 flows | second request |
|---|---|---|---|---|
| `a` | 66 ms | 76 ms | 103 ms | - |
| `pc` | 57 ms | 76 ms | 112 ms | - |
| `host` (matches every device) | 61 ms | 84 ms | 134 ms | - |
| `nightly` (matches every flow) | 47 ms | 77 ms | 194 ms | - |
| 4 characters of a serial number | 47 ms | 72 ms | 115 ms | - |
| whole serial number | 57 ms | 86 ms | 143 ms | - |
| whole IP | 45 ms | 72 ms | 127 ms | - |
| whole MAC | 51 ms | 89 ms | 153 ms | - |
| `10.1` | 50 ms | 58 ms | 100 ms | - |
| `10.1.2` | 57 ms | 56 ms | 118 ms | 575 ms |
| three groups of a MAC | 47 ms | 64 ms | 102 ms | 617 ms |

- Equal requests differ by 10 to 20 ms between runs.
- The part of an address still takes over half a second. It no longer holds up the names.
- With 3,000 flows, a request that asks for flows takes about 45 to 140 ms more, also for short text. Only a user whose menu offers Flows sends it.
- No index is named: a part of a name in any case cannot use an ordinary one, and none was found for the part of an address.
- Measured before the last fix. That fix changes no statement, only which of the rows already read are returned.

## Pages to look at in a browser

Open the palette with Ctrl/Cmd+K. Use a device whose serial number, IP and MAC are on its Hardware and Network tabs.

| Type | What must appear |
|---|---|
| the whole serial number, then only its first four characters | the device; its second line begins "Serial number: …" |
| its whole IP, e.g. `10.1.2.44` | the device, "IP address: 10.1.2.44 · …" |
| its MAC with dashes, e.g. `00-1A-2B-3C-4D-5E` | the device, "MAC address: 00:1a:2b:3c:4d:5e · …" (as stored) |
| `10.1` | results by name only, or "No results found" |
| `10.1.2` | results by name at once, below them "Searching serial numbers and addresses…", then the section "Devices by address or serial number" at the end. Mark a row with the arrow keys meanwhile: the mark must stay |
| `10.1.2`, then at once `pc` | only results for `pc` |
| a word of a flow's name, with Flows on | the section Flows with the status ("Paused"); a click opens the flow |
| the same with Flows switched off, or as a person without `automations:read` | no section Flows |

Also at 390 px: a long serial number must not push the palette sideways. Once in German: "Seriennummer: …".

## Checks

| Check | Result |
|---|---|
| API unit: `src/routes/search`, `src/routes/flows`, `src/services/flows/service.test.ts`, `src/services/aiToolsFlows`, `automationPrincipal` | 9 files, 390 passed |
| integration: `src/__tests__/integration/search*`, `flowsPartnerRls` | 7 files, 77 passed |
| web: `components/layout`, `components/shared`, `lib/__tests__`, `lib/i18n`, `lib/palette*`, `locales`, `pageFilterFieldLabels.test.tsx` | 277 files, 4,432 passed |
| `npx vitest run contract` (`apps/api`) | 291 files, 9,684 passed, 3 skipped |
| `pnpm pre-pr`, after the last code change, before the last merge of `main` | 62 passed, 1 failed: the `@breeze/api` typecheck ran out of memory in its second half (all test files together), **left to CI**. Its source half finished without an error; the seven changed test files typecheck by themselves. `astro check` is among the passed |
| after the last merge of `main` | API search, `listFlows` and docs tool: 5 files, 209 passed. Palette, `lib/palette*`, locales, `pageFilterFieldLabels`: 46 files, 1,143 passed. Integration and `pre-pr` not repeated |
| Playwright | not run; no spec needed a change |

**Integration cases for flows:** another organization, another partner, a partner user limited to one organization, limited to one site and to no site, without `automations:read`, flows switched off, order, limit, preferred organization, wildcards. Reach is compared with `GET /flows` in the same test.

**Seen red first:** 4 unit and 7 integration cases for flows; 7 changed and 16 new palette cases; after the review, the crowded-out device, the cleared text and the screen reader text. Not seen red: "without `automations:read`", which passed when written, and the cases for the second request's reach, a closed palette and a changed organization. The text rules were written together with their helper.

**One expectation of round 1 changed:** with `limit=8`, a device found by its number that a name pushed out is now returned too (`searchDeviceIdentifiers.integration.test.ts`).

## Review

One in-session reviewer subagent. One medium finding, fixed (similar names could hide a device found by address), three low ones fixed, one low one left: an older API is asked a second time for a part of an address, for nothing.

## Not verified

- Nothing in a browser, including the widths.
- The full API and web suites, the other integration suites and the typecheck of all API test files are left to CI.

## Decisions for the owner

1. **The generated docs index** `apps/api/src/data/docsIndex.json` was not rebuilt for the changed docs page: it is outside the allowed files. `scripts/build-docs-index.ts` does it.
2. **Six hex digits without a separator** (`5cd012`) can begin a serial number or a MAC, so they take the second request.
3. **A device found by address can come on top of `limit`**, at most one category share more.

## Refused calls

None.

## Release note

The global search finds devices by serial number, IP address and MAC address and says which one matched, and finds flows by name.

## Private

- one private note for the orchestrator: `apps/api/src/routes/search.ts` (the device query).
- one private note for the orchestrator: `apps/api/src/routes/searchDeviceIdentifiers.ts` (the measurement).
- one private note for the orchestrator: `apps/api/src/services/flows/service.ts` (the measurement).
