# Handoff: "Open Web UI" only for web pages that the scan found (#15481, web and one list field)

- PR: #15521, https://github.com/LanternOps/breeze/pull/15521
- Branch: `feat/15481-web-offer` (`main` merged in twice; PR not merged, issue not closed)

## What was built, by point of the brief

1. `findWebPages` in `packages/shared/src/utils/networkPorts.ts` (one pure module, with the port catalog moved into it; `portCatalog.ts` in web re-exports it). Types: `WebPage`, `WebPages`, `DiscoveredOpenPort`.
2. Device list network rows: optional `webPages` (always a list on a network row, left out on agent and manual rows). What pins the row shape: `DeviceSummary` in shared, `toNetworkSummary`, and the row case in `deviceListQuery.rls.integration.test.ts` (extended). The CSV export writes named columns only, so the file is the same. No OpenAPI schema for this row was found.
3. Lists: the discovered assets list knows the ports and offers only found pages. Lists whose data cannot say: Monitoring assets (`GET /monitoring/assets`) and Printers. They keep the button and say after the press when there is no page, with an action to the device page.
4. Panel: found pages only, port and scheme together, one page as text. The protocol choice is left only for pages that were not checked.
5. Device page: main button only with a page, plain text otherwise, quieter "Other port" with an empty field, Open in the ports list only for pages.
6. Last seen: shown at Connect after more than a day.
7. Focus, keyboard and screen reader tests of the panel are unchanged. The tests that changed are those that pinned the 443 fallback or the free port field.
8. Eight locales; the last seen text, the port label and the "Open network asset" action reuse existing keys. Docs section updated.

The premise was checked on main and holds: `webPort?.port ?? 443` in both places, and the row offered the button on every address.

## Seen red first

- shared `networkPorts.test.ts` (module missing), API `rows.webPages.test.ts` (7 failing), web 26 failing plus `lastSeen.test.ts` (module missing), then 3 more for the review findings. All failed for the missing behaviour.

## Checks

| Command | Result |
|---|---|
| `packages/shared`: `npx vitest run` | 430 files, 9881 passed, 1 skipped |
| `apps/api`: `npx vitest run src/services/deviceListQuery src/routes/devices/queryExport` | 23 files, 411 passed |
| `apps/api`: `npx vitest run contract` | 290 files, 9591 passed, 3 skipped |
| `apps/api`: `npx vitest run --config vitest.integration.config.ts deviceList` (real Postgres and Redis) | 30 files, 301 passed |
| `apps/web`: `npx vitest run src/lib/__tests__ src/locales src/lib/i18n src/components/devices/networkDevice src/components/devices/NetworkDeviceDetailPage src/components/discovery src/components/monitoring` | 228 files, 3619 passed, 1 todo |
| `apps/web`: `pnpm run lint` | clean |
| `pnpm pre-pr` | 61 of 62 checks passed, with the web, shared and docs typechecks among them. The API typecheck was stopped for lack of memory without a verdict; it is left to CI |

All of this ran after `main` was merged in. A second, later merge brought only tests, documentation, and audit and lock files of the helper and viewer apps; only its new contract test was run on top (59 passed).

The first merge turned two web tests red, because `main` had renamed the shared label "Open device page" to "Open network asset". The tests now expect the new label.

## Review

Review run: in-session reviewer subagent. Nothing important. Two minor findings, both fixed with a test: a protocol picked for a page that was not checked stayed after a scan confirmed the page; a refresh without pages could take an open panel away or leave a row panel empty. The two small test commits and the merges after the review had no second review.

## Not verified

- The API typecheck: stopped for lack of memory in `pnpm pre-pr`, no verdict, left to CI.
- No running browser; component tests only.
- No scan with real `web` answers; hand-written data in the agreed shape.
- Full API unit suite, full web suite, other integration shards and E2E: left to CI.
- Machine-drafted translations have had no native review.

## Decisions for the owner

1. **The Devices list has no "Open Web UI" today.** `DeviceListView` does not mount `NetworkAssetRowActions`; its network rows have only Open. The rows now carry `webPages`, but nothing on that list reads it yet. I did not add the action, because `components/devices/list/**` was not in this brief. Recommended: a small follow-up that adds it.
2. **Ports outside the catalog.** An entry that was not checked also counts as a page when its scanned service name says http, as before. Kept, so that no page that opens today is lost.
3. **"Last seen" takes the newest sighting**: the last scan, or a check or SNMP poll that the device answered later. The scan time alone would contradict the "Responding" badge.
4. **"No page" on a list is a toast with an "Open network asset" action**, shown for ten seconds.
5. A list row whose ports were never scanned has no button in the discovered assets list ("only when there is at least one page").
6. **"This device" in the new texts.** `main` now says "network asset" in several places. The new texts keep "this device" as the brief words them; changing them is a text edit in eight locales.

## For the other workers

- `apps/api/src/jobs/queueSchemas.ts` accepts only `port` and `service` for an open port today. The server part must accept `web` before agents send it.
- The two facts from the finished agent part hold and are pinned by tests: https without `tls` is a confirmed page with no word about its certificate, and a web port without a `web` key stays a page that is not confirmed.

## Refused calls

None in the final part of the run (push, PR and comments all went through).

## Release note

Open Web UI on a network asset is offered only for web pages that the network scan found, with the port and protocol the scan saw. A device without a found page says so, and "Other port" on the device page opens any other port.
