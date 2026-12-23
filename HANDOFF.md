# Handoff: documentation pages for the next release

**PR:** #15205, https://github.com/LanternOps/breeze/pull/15205
**Branch:** `docs/release-page-corrections`, base `main`. All premises of the brief held.

## Answers

| Point | Result |
|---|---|
| 1. Devices | VPN filter and classic list removed. Filter bar, saving a filter as a device group, and links that carry a filter described. There are no separate saved views any more: device groups took their place. |
| 2. Reports and device groups | The delete confirmation names the reports (and, for a partner-wide group, the report series) that use the group. Deleting stays possible; the next run of each fails with `scope_group_unavailable`. |
| 3. Linux user helper | Installed by the agent from 0.134.0. The remaining manual cases and the checks are in `agents/commands.mdx`; `agents/helper.mdx` links there. |
| 4. Several API processes | The code marks it opt-in and Beta, so a page was written: `deploy/several-api-processes.mdx`. The override file switches it on; `BREEZE_API_SLOTS` (default `api-1,api-2` in the override) names the processes. |
| 5. Upgrade guide | Alloy sentence corrected; v0.131.0 named as the oldest version to go back to for the portal columns, with a fresh backup first; a UniFi key section and a section for the new override added; the drain hint corrected. Headings left as they were. |
| 6. Other pages | `worker-split`, `tls`, `environment`, `monitoring/health`, `device-groups` agree now. |

`.env.example` does not list any of the variables for several API processes, only `POSTGRES_MAX_CONNECTIONS` and `DB_POOL_MAX`. Defaults and limits come from the override and the code.

## Code behind the statements

Lines at `41f5ce832f`.

**Devices**
- Filter bar, search, Clear filters: `apps/web/src/components/devices/DeviceFilterToolbar.tsx`, `apps/web/src/components/shared/filter/FilterBar.tsx`; labels `apps/web/src/locales/en/common.json:3378-3414`
- Quick filters: `apps/web/src/components/devices/QuickAddChips.tsx:12` and following
- Groups menu, pencil, star: `apps/web/src/components/devices/DeviceGroupMenu.tsx:136,207,219`; star kept per browser: `useDeviceGroupMenuState.ts:13`
- Address: `apps/web/src/components/shared/list/useListHashState.ts`; unreadable filter: `apps/web/src/components/shared/filter/UnreadableFilterState.tsx:26-27`
- Columns that can't be sorted: `packages/shared/src/constants/deviceListColumns.ts:126,147,156`
- VPN badges: `apps/web/src/components/devices/list/deviceColumnCells.tsx:60,579`
- Bulk limits: `packages/shared/src/constants/deviceBulkActions.ts` (`DEVICE_BULK_ACTIONS`); action labels: `locales/en/devices.json`, `deviceListV2.actions`

**Reports**
- `apps/api/src/routes/groups.ts:1042`, `apps/api/src/routes/groupsReportUsage.ts` (limit 20, `reports:read`, archived, series), `apps/web/src/components/devices/DeviceGroupReportUsage.tsx`, `apps/api/src/jobs/reportScheduleWorker.ts:1017`

**Linux helper**
- Install and enable: `agent/internal/agentapp/user_helper_unit_linux.go`, called from `service_cmd_linux.go:48-54` and `:193`
- Unit: `agent/service/systemd/breeze-agent-user.service`; autostart entry: `agent/service/xdg/breeze-agent-user.desktop`, `agent/scripts/install/install-linux.sh:307-324`
- Socket always on for a root agent: `agent/internal/heartbeat/helper_broker.go:18`; log line: `agent/internal/userhelper/client.go:278`

**Several API processes**
- Everything the override sets: `deploy/docker-compose.multi-api.yml`; proxy pool: `docker/render-caddy-api-slots.sh`
- Refusals at start: `apps/api/src/config/validate.ts:3094-3139`, `apps/api/src/config/proxyTrustBootCheck.ts`
- AI slot: `apps/api/src/config/env.ts:963-972`; health check: `apps/api/src/routes/servingProbe.ts`
- Drain, shed, cancel, status: `apps/api/scripts/api-drain.lib.ts:42-43`, `apps/api/src/services/apiProcessDrain.ts:34,54,105`
- Beta: `packages/shared/src/featureMaturity.ts:70`
- Guided installer uses one Compose file: `scripts/guided-setup.sh:284`; boot service stops everything: `:933`; `--no-up`: `:5199`
- Portal always uses `api`: `docker-compose.yml:1325`; settings kept in memory: `apps/api/src/routes/integrations.ts:33-36`; metrics target: `monitoring/prometheus.yml:37`

**Upgrade guide**
- Alloy: `docker-compose.monitoring.yml:108-131`. Loki healthcheck present in the file at v0.128.0 and v0.131.0, absent at v0.132.0 and v0.133.0
- Portal columns: `apps/api/migrations/2027-02-28-120000-portal-users-drop-entra-columns.sql:44,91`; v0.130.0 still reads them, v0.131.0 does not
- UniFi: `apps/api/migrations/2027-02-28-155000-unifi-integrations-copy-legacy-only-keys.sql`; older versions replace a differing key: `unifiKeyService.ts:132` at v0.131.0
- Drain hint is sent: `apps/api/src/routes/agentWs.ts:6542`

## Review

One in-session reviewer subagent read the diff against the code: 16 findings (5 high, 4 medium, 7 low). All were fixed in the docs. The high ones were all on the new page: digest-pinned upgrades, the boot service, `docker-compose.override.yml` no longer loaded once `COMPOSE_FILE` is set, other pages' commands that touch only `api`, and the proxy and agent downloads missing from the rolling upgrade.

## Checks

| Check | Result |
|---|---|
| Docs build, `astro check` | 221 pages built, 0 errors |
| Links (ad-hoc script; the repository has no link check) | 53,190 checked, 3 broken, all older and on pages not edited |
| Web tests that read the docs | 13 files, 65 passed |
| API tests that read the docs | 13 files, 425 passed |
| API contract tests | 285 files, 9,480 passed, 3 skipped (run on the first commit; later changes are docs text and the index) |
| Node tests that read the docs | 6 files, 603 passed, 1 failed (see below) |
| Customer data guard | OK |
| `pnpm pre-pr` | 56 passed, 1 failed: the API typecheck ran out of memory and gave no result. Left to CI. The only `apps/api` file changed is the generated `docsIndex.json` |

**Seen red**
- `envReadComposeCoverage`, 2 tests: the new variables were listed in `deploy/environment.mdx` although the plain Compose files do not pass them. Fixed by documenting them on the new page only.
- `release-image-consumers`, "guided --upgrade warns when it replaces a manifest it cannot read": removes read permission from a file, which has no effect for root. The same test passes as an ordinary user.
- Six dead anchors that were there before. Three on edited pages are fixed; three remain: `deploy/antivirus-exceptions` to `/agents/installation/#macos-permissions`, `features/automations` to `/features/monitors/#whats-read-only-and-why`, `features/bandwidth-monitoring` to `/features/alerts/#creating-alert-rules`.

**Refused calls:** none.

## Not verified

- The procedures on the new page were read against the code and the merged service list was checked with `docker compose config`. They were not run on a live install, and no test covers them.
- The Linux helper steps were not run on a desktop.
- The UniFi rollback statement was not run against a database.
- Full API and web unit suites and the integration suites were left to CI.

## Decisions for the owner

1. **Publish the new page now?** The code says opt-in Beta, so it is in the PR. The internal scale-out plan ties enabling it to a lab gate (L2), and whether that gate has passed was not found. If it has not, take the page and its links out before the release.
2. **`.env.example`** does not mention the override's variables. Not changed, because this PR is docs only.
3. **"Not saved with the group" in the save form** reads the older browser settings for columns and page size (`apps/web/src/components/devices/listStateNotSaved.ts:27,42`), so it may not name choices made in the current list. The docs do not promise it. It needs a code fix.
4. **The internal deploy runbook** (`docs/agents/merge-and-deploy.md`) ends its rolling loop without recreating the proxy or `binaries-init`, as the page first did. Not changed.
