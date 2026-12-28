# Handoff: search finds devices by serial number and address

- **PR:** #15653, https://github.com/LanternOps/breeze/pull/15653
- **State:** the API half of finding 1 is done. Its display and all of finding 2 are left, because each needs a file this brief excludes. **Merging the PR alone changes nothing a user sees.**

## Findings

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | `/devices/[id]` | F26: a device cannot be found by serial number or address in the global search | API fixed; the palette is left | On today's `main` the device query of `search.ts` matched hostname, display name and last user only. `GET /search?deviceFields=identifiers` now finds serial number, IP and MAC and says which matched. The palette must send the parameter and show `match`; it is `components/layout/CommandPalette.tsx`, which this brief says not to touch. |
| 2 | `/flows/[id]` | F7: a flow cannot be found by its name in search | needs the API (and the palette) | On today's `main` search has no flows. `listFlows` in `apps/api/src/services/flows/service.ts` has no search by name, and that file is outside the allowed API files. No second version of the read was written, and paging through all flows on every keystroke was not taken. |

None of the two was fixed already.

## What is left, and how (not written as code, not tested)

1. **`listFlows`:** a `search?: string` in `ListFlowsFilter`, added to its `conditions` as an escaped, case-insensitive match on `flows.name`, so that total and rows share it.
2. **`search.ts`:** a kind `flows`, asked for with its own parameter so that existing callers keep their answer. Gate it as `routes/flows.ts` does: the flows switch (`flowsEnabled()`), the three scopes and `automations:read`. Call `listFlows` with the selected organization, the text and the category's limit. `listFlows` orders by last change, so preferred organization and relevance need a decision.
3. **`CommandPalette.tsx`:**
   - send `deviceFields=identifiers` with the search (both the first request and the retry without `preferOrgId`);
   - keep `match` in `normalizeResults` and add it to the second line of a device, for example "Serial number: C02XK1ABJG5H";
   - add the category `flows` (heading, icon, `/flows/<id>`), shown only while the nav offers Flows;
   - new strings in all 8 locales beside `layout.search.sections`.

## Decisions for the owner

1. **May the palette be changed?** The brief asks to change how a result is shown and also not to touch `components/layout/**`. The results are drawn only there, so the ban was followed.
2. **The new search is asked for with a parameter**, because existing callers must get the same answer. If the palette is the only caller that matters, it could be the default later.
3. **A serial number shorter than four characters is not searched**, also when it is whole, so that short text costs nothing extra.
4. **Shortest part of an address:** an IP needs a dot or colon and three characters; a MAC needs four digits with colons, otherwise six. So `2024`, `cafe` and `dc-01` stay names.
5. **The public address the agent last called from is searched too**, as in the search box of the Devices list.

## The plan on a real database

10,000 devices in 11 organizations, 30,000 network interfaces, 10,000 hardware rows, as the unprivileged app role with a partner user. Median of 5 whole requests:

| Typed | without the parameter | with it |
|---|---|---|
| `a` (short) | 53 ms | 48 ms |
| `pc` (short) | 47 ms | 45 ms |
| `host` (common, matches every device) | 57 ms | 77 ms |
| whole serial number | 48 ms | 65 ms |
| first 4 characters of a serial number | 46 ms | 60 ms |
| whole IP address | 46 ms | 71 ms |
| whole MAC address | 45 ms | 73 ms |
| `10.1.2` (part of an IP) | 51 ms | 543 ms |
| `10.` (part of an IP) | 51 ms | 619 ms |

- "Without the parameter" is the before: the statement by name is the one of `main`.
- Text under three characters starts no second query. Common text of four characters or more costs about 20 ms more, only for a caller that sends the parameter.
- The rows of `device_hardware` and `device_network` are read through the organization part of `device_hardware_org_serial_idx` and `device_network_org_mac_idx`, then compared. A quick comparison of the first characters runs before the exact one. No query per row.
- **Part of an address is the slow case, about half a second here.** Part of a MAC reads the same interfaces and was not measured separately in the final version. Worth a decision before the palette sends the parameter for everybody.
- No new index is named: none was found that would help the part of an address.
- The measured version differs from the final one only in how the typed text is recognized as a MAC; the statement is the same.

## Checks

| Check | Result |
|---|---|
| `npx vitest run src/routes/search` | 2 files, 100 passed |
| integration `src/__tests__/integration/search*` | 5 files, 45 passed |
| `npx vitest run contract` (`apps/api`) | 291 files, 9,684 passed, 3 skipped (before the last merge of `main`) |
| `pnpm pre-pr`, after the last code change | 60 checks passed, 1 failed: the `@breeze/api` typecheck ran out of memory in its second half (the test files) and is **left to CI**. Its first half, all source files, finished without an error, and the two new test files were typechecked by themselves without an error |
| web: `components/shared`, `lib/__tests__`, `lib/i18n`, `locales`, `astro check` | not run: no file in `apps/web` changed |
| Playwright | not run; no control changed, no spec adapted |

**Seen red first:** 22 unit tests against an empty helper (reading the typed text, merge, 400, conditions of the second query) and 3 integration cases (serial/IP/MAC with the reason, order with site limit, several addresses on one device). The integration test for organization, site limit, order and limit was one of them. After the review, 8 more unit tests (MAC groupings, `dc-01`). Not seen red: "answers as before without the parameter", the `%` and `_` cases, the preferred organization case and the check of the child tables' organization condition. They passed when written.

## Review

One in-session reviewer subagent, on the diff before the last fix:

- Medium, fixed: `001a-2b3c-4d5e`, `001a2b-3c4d5e`, `00.1a.2b…` and `001a 2b3c…` were not read as MAC addresses.
- Low, fixed: the wildcard test could not fail; added `ABC_` and `ABC%`.
- Low, fixed: no route test for the preferred organization with the parameter; the organization condition of the child tables was not asserted.
- No finding in reach, old behaviour, null handling or merging.

## Not verified

- Nothing in a browser. The full API and web suites and the other integration suites are left to CI.
- `GET /search` has no paging and no total, so the integration test covers the limit instead.
- A fleet larger than 10,000 devices was not measured.

## Pages to look at in a browser

None for this PR.

## Refused calls

None.

## Release note

`GET /search` can find devices by serial number, IP address and MAC address with `deviceFields=identifiers`, and says in `match` which one matched.

## Private

- one private note for the orchestrator: `apps/api/src/routes/search.ts` (the device query).
- one private note for the orchestrator: `apps/api/src/routes/searchDeviceIdentifiers.ts` (the measurement).
