---
tracking_issue: 15484
spec: docs/superpowers/specs/helper/2026-12-27-self-service-apps-spec.md
status: Draft for review
timing: "Code after 1.0"
---

# Available apps in Breeze Assist — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement one wave of this plan task by task. Read the spec, the global sections
> here, then your wave. In every task the failing test is written and seen red first.

**Goal.** A technician publishes a Software Library source. A person at a device sees it in Breeze Assist, asks for it,
and gets it after a technician approves, or right away where the publication says so.

**Spec.** `docs/superpowers/specs/helper/2026-12-27-self-service-apps-spec.md`, approved 2026-12-28 (PR #15489). "§"
below means that spec. Its decisions are final; this plan only says how to build them.

**Written against.** `main` at `76a09809d9`. API paths are relative to `apps/api/src/`, web paths to `apps/web/src/`,
Assist paths to `apps/helper/`, unless they start with `apps/`, `packages/`, `docs/` or `agent/`. "Integration test"
means a file in `apps/api/src/__tests__/integration/`. Lines drift: find each symbol again before you edit.

**Evidence.** A name or a line is verified: the author read it at that commit. **Inferred** marks a conclusion that the
task confirms first. Nothing was run.

**Tracking.** Feature issue #15484. The maintainer registers one sub-issue per wave. Branch
`feature/15484-self-service-apps/wave-<sub-issue>`, PR body `Closes #<sub-issue>`.

## Global constraints

- **Code starts after Breeze 1.0.** The setting "Show available apps" stays off by default and is only offered in the
  console from wave 3.
- **Names.** Tables `self_service_items`, `self_service_item_targets`, `self_service_requests`. Console and Assist say
  "Available apps". Never "catalog" (the Software Library and the ticketing service catalog use it).
- **The request's device column is `origin_device_id`**, `REFERENCES devices(id) ON DELETE SET NULL`, with
  `origin_agent_id` and `origin_ownership_epoch`, as `assist_requests` (`db/schema/assistRequests.ts:18-20`). A column
  named `device_id` would put the table in the device cascade and org-move lists, which would erase or move history
  (§8).
- **Tenancy.** Every table: RLS enabled and forced, policies in the migration that creates it, registrations of
  `docs/agents/tenancy-rls.md` in the same PR. Composite FKs on `org_id` are `DEFERRABLE INITIALLY IMMEDIATE`.
- **Partner-wide writes** need `canManagePartnerWidePolicies` (`services/partnerWideAccess.ts:26`).
- **Migrations** sort after `2027-03-02-140000-discovered-assets-probe-response-real.sql` (check again when writing),
  follow `apps/api/migrations/README.md`, then `pnpm db:check-drift`.
- **Assist** stays hidden, never greyed out, when anything is off (§6). Strings in all eight locales.
- **Web** follows `docs/agents/ui-coherence.md`: shared list parts (`components/shared/list/`), hash state, mutations
  through `runAction`. A PR that adds a tab or list says so in the form of section 6 of that file.
- **Order of locks** (§7): library source, publication, deployment, device, result rows, commands, request. #15447 changes
  cancel, retry and the reaper to its part of that order (its waves 1b). Wave 3 starts after those are merged.
- **Trigger functions** that write tenant rows are `SECURITY DEFINER` with `search_path = pg_catalog, public`, and that is
  not enough: row security is forced, so without system scope the write can match no rows, without an error. Each one saves
  `breeze.scope`, sets it to `system`, and puts it back before it returns, as `breeze_patch_broken_installs_device_moved()`
  does (`2027-02-22-100300-patch-install-outcomes.sql:227-245`). `EXECUTE` is revoked from `PUBLIC`.
- **Audit.** Every event of the table in §8 is written by the task that causes it. People: `user`. The person at the
  device: `agent`, with the account key and display name in the details,
  as `routes/agents/elevationRequests.ts:412-428`. Breeze itself: `system`.
- **No `--no-verify`.** No real company data or credentials in fixtures.

## Review focus

The five failures most likely to reach a person, each pinned by a test in the task that owns it:

1. **An install of something that was not approved.** The publication or its source changes between asking and
   approving (task 3.2), or after a command is queued (task 3.4).
2. **A request that never gets an answer.** Every writer that ends a deployment result must also close the request
   (task 3.3, the trigger), and anything missed is closed by the sweep (task 3.6).
3. **One customer seeing another's data.** Targets of a partner-wide publication (task 1.2), request history after a
   device moves (task 3.5).
4. **A site-limited technician acting beyond their sites:** publishing (task 1.4), the Requests list, its count and
   notifications (task 3.7), deciding (task 3.2).
5. **"Cancelled" while the install runs.** A cancel after the handover (task 3.4).

---

## Wave 1 — Publishing

Technicians can publish apps and see warnings. Nothing reaches Assist yet.

### Task 1.1 — Revisions on library rows

**Files.** Migration `2027-03-xx-xxxxxx-software-source-revisions.sql`; `db/schema/software.ts` (`softwareVersions`
:68, `softwareInstallMethods` :339). Test: `__tests__/integration/softwareSourceRevision.integration.test.ts` (new).

**Interfaces.** Produces `software_versions.revision` and `software_install_methods.revision`, `integer NOT NULL
DEFAULT 1`. A `BEFORE UPDATE` trigger raises it when any column other than `is_latest` changes.

- [ ] Tests, red first:
  - `editing a version's arguments raises its revision`;
  - `marking another version as latest leaves every revision as it was` (`setLatestSoftwareVersion`,
    `services/softwareVersionShared.ts:175-190`, updates every row);
  - `editing an install method's package id raises its revision`.
- [ ] Migration: columns, trigger function `breeze_bump_software_source_revision()`, two triggers. Idempotent.
- [ ] Run: `cd apps/api && npx vitest run -c vitest.integration.config.ts
  src/__tests__/integration/softwareSourceRevision`.
  Then `pnpm db:check-drift`.
- [ ] Commit `feat(software): a revision on library versions and install methods (#15484)`.

### Task 1.2 — The three tables, their policies and registrations

**Files.** Migration `2027-03-xx-xxxxxx-self-service-tables.sql`; `db/schema/selfService.ts` (new), export from
`db/schema/index.ts`. Registrations: `services/tenantCascade.ts:263` (`CORE_ORG_CASCADE_DELETE_ORDER`),
`services/orgMergeRegistry.ts` (`REPOINT_TABLES` :869 for items and requests; a `repoint-dedupe` entry for targets, as
:570), `services/tenantExportPolicyRegistry.ts:51` (copy `assist_requests` :241),
`services/deviceInstallBoundary/classification.ts:221` (requests: `handled('work_in_flight', …)`; add to
`handlers/workInFlight.ts:55` and `orgMoveParity.ts:28`), `__tests__/integration/rls-coverage.integration.test.ts`
(`DUAL_AXIS_TENANT_TABLES` :614 and `XOR_OWNERSHIP_DUAL_AXIS_TABLES` :1118 for items; targets too, because an "every
organization" row has a partner and no organization).

**Interfaces.** Produces the tables of §8 with these columns:

| Table | Columns |
|---|---|
| `self_service_items` | `id`, `org_id` XOR `partner_id`, `kind` (text, CHECK `software`), `software_version_id` or `install_method_id` (never both; an enabled item has exactly one), `source_revision`, `version_mode` (`exact` / `latest`), `requested_version`, `platform`, `display_name`, `display_description`, `approval_mode` (`needs_approval` / `installs_right_away`, default `needs_approval`), `enabled`, `revision`, `published_by`, `published_at`, timestamps |
| `self_service_item_targets` | `id`, `item_id`, `partner_id` (set only for "every organization"), `org_id`, `site_id`, `device_group_id`; CHECK: exactly the shape of one target; composite FKs `(site_id, org_id)` and `(device_group_id, org_id)` |
| `self_service_requests` | `id`, `org_id`, `origin_device_id`, `origin_device_name`, `origin_agent_id`, `origin_ownership_epoch`, `owner_key`, `owner_kind`, `owner_display_name`, `client_nonce`, `item_id`, `item_revision`, `source_revision`, snapshot (`display_name`, `maker`, `version_label`, `platform`), `note`, `status`, `decided_by`, `decided_at`, `decline_reason`, `deployment_id`, `outcome`, `outcome_reason`, `outcome_audited_at`, `expires_at`, `reminded_at`, `closed_at`, `person_seen_at`, timestamps |

- `item_id` and `deployment_id` on requests are `ON DELETE SET NULL`: a request outlives both.
- Index on `self_service_requests.deployment_id`: the trigger of task 3.3 looks it up for every software deployment result
  that ends, also those that have nothing to do with this feature.
- Partial unique index `(origin_device_id, item_id) WHERE closed_at IS NULL`. Unique `(origin_agent_id,
  origin_ownership_epoch, owner_key, client_nonce)`.
- Policies: items as `2027-01-22-232800-portal-access-policies-requests.sql:8-45` (dual axis, plus a separate
  select-only partner policy). Targets: org rows by org access; "every organization" rows only by
  `partner_id = breeze_current_partner_id()`, as `2027-02-28-210000-patch-version-holds-org-reach.sql`. Requests:
  org rows only.
- A target must belong to its item's tenant: a `BEFORE INSERT OR UPDATE` trigger refuses an org target outside the
  item's partner, or a target of another organization for an org-owned item.

- [ ] Tests, red first: the contract suites fail on the new tables until they are registered
  (`tenantCascade.integration.test.ts`, `tenant-export-policy.integration.test.ts`,
  `orgMergeRegistry.integration.test.ts`,
  `installBoundaryContract.integration.test.ts`, `rls-coverage.integration.test.ts`). New
  `selfServiceRls.integration.test.ts`, copied from `softwarePoliciesPartnerRls.integration.test.ts`:
  - `an organization reads its partner's partner-wide items`;
  - `an organization does not read the targets a partner-wide item has in another organization`;
  - `an organization reads the "every organization" targets of its partner`;
  - `a target in another partner's organization is refused`;
  - `two open requests for one app on one device are refused`.
- [ ] Migration, schema file, registrations.
- [ ] Run the five contract suites and the new one (`npx vitest run -c vitest.integration.config.ts <file>`), then
  `pnpm db:check-drift`.
- [ ] Commit `feat(api): tables for available apps (#15484)`.

### Task 1.3 — One check, used four times

**Files.** `services/selfService/eligibility.ts` (new) with unit test; `services/selfService/sources.ts` (new).

**Interfaces.**

```ts
type EligibilityStep = 'list' | 'request' | 'approve' | 'delivery';
type EligibilityRefusal =
  | 'setting_off' | 'not_enabled' | 'not_targeted' | 'source_changed' | 'source_unusable'
  | 'wrong_platform' | 'policy_forbids' | 'newer_installed';
interface EligibilityVerdict { ok: boolean; refusal?: EligibilityRefusal; policyRule?: string }
judgeSelfServiceEligibility(input: { step: EligibilityStep; deviceId: string; item: SelfServiceItemRow }): Promise<EligibilityVerdict>;
readPublishedSources(itemIds: string[], deviceOrgId: string): Promise<Map<string, PublishedSource>>; // system read, tenant in the query
```

- Conditions as §5, in this order: 1 setting and enabled, 2 target (`resolveDeploymentTargetsWithWarnings` with
  `onlyDeviceId`, `services/deploymentTargetResolver.ts:35`; groups through `services/executionTargetGating.ts`), 3 source
  revision, OS and processor (left out at `delivery`), 4 software policy, 5 newer version installed.
- Condition 4: the winner from `resolveSoftwarePolicyWinnerForDevice` (`services/featureConfigResolver.ts:1423`), its
  rules
  from `normalizeSoftwarePolicyRules` (`services/softwarePolicyService.ts:387`). A new pure function
  `policyMayForbid(mode, rules, candidate)` decides the table of §5 ("when in doubt, no"). `matchesSoftwareRule` alone
  does
  not, because it needs a known maker and version.
- Condition 5: `getSoftwareInventoryByDeviceIds` (`softwarePolicyService.ts:621`), names compared as
  `services/softwareCurrency.ts`, versions with `compareSoftwareVersions` (`services/softwarePolicyVersionCompare.ts:20`).
- `readPublishedSources` runs in system context and joins `organizations` so that only sources of the device's org or its
  partner come back (pattern `readReachableCatalogItem`, `services/softwarePolicyInstallRemediation.ts:84`).

- [ ] Tests, red first, one per condition and per row of the §5 policy table. Names include:
  `a blocklist rule for a maker hides an app whose library names no maker`,
  `an allowlist rule with version limits does not admit "always the latest"`,
  `at delivery an edited source does not refuse`,
  `a source of another organization is not read`. On real Postgres (`selfServiceEligibility.integration.test.ts`):
  `a partner-wide app with an un-keyed library version works for an organization's device, and only for that partner's
  organizations`.
- [ ] Implement. Run `cd apps/api && npx vitest run src/services/selfService/`.
- [ ] Commit `feat(api): the eligibility check for available apps (#15484)`.

### Task 1.4 — The publishing API

**Files.** `routes/selfService.ts` (new), mounted at `/software/self-service` before `api.route('/software', …)`
(`index.ts:1250-1254`); `services/selfService/publications.ts` (new); `packages/shared/src/validators/selfService.ts`
(new). Tests: `routes/selfService.test.ts` (copy `routes/softwareDeploymentRequests.test.ts`).

**Interfaces.** `GET /software/self-service/items`, `POST …/items`, `PATCH …/items/:id`, `POST …/items/:id/unpublish`,
`GET …/items/:id/warnings`. Body schemas in the shared validator.

- Rights as §4: `devices:write`, plus `devices:execute` and MFA for anything that widens reach. Partner-wide: also
  `canManagePartnerWidePolicies`. Site-limited users: targets only their sites; change only items whose targets are all
  theirs (`canAccessSite`, `services/permissions.ts:386`).
- Refused at publish (400, with a plain message): URL version without checksum; `{{` in download address, arguments or the
  scripts before and after; `integration_provider` packages; partner-owned groups (`findPartnerOwnedGroupIds`).
  `installs_right_away` is refused until wave 4.
- The item stores `source_revision` and bumps its own `revision` on every change.
- Warnings: policy conflicts (task 1.3 condition 4 over the targeted devices); Intune count from `m365IntuneDevices`
  (`db/schema/m365Sync.ts:162`, pattern `services/endpointManagementReport.ts:255-270`).
- Audit `software.self_service.publish` / `.change` / `.unpublish`.

- [ ] Tests, red first: one per right and refusal above, including
  `a site-limited user cannot target an organization`,
  `a partner user limited to some organizations cannot change a partner-wide item`,
  `installs right away is refused in this version`.
  The route contract suites must pass: `routerAuthGate`, `writeRoutePermissionGate`, `mfaAuditActions`.
- [ ] Implement. Run `npx vitest run src/routes/selfService.test.ts src/__tests__/*.contract.test.ts`.
- [ ] Commit `feat(api): publish apps for Breeze Assist (#15484)`.

### Task 1.5 — Library edits turn publications off

**Files.** Migration `2027-03-xx-xxxxxx-self-service-source-guards.sql`. Test:
`selfServiceSourceGuards.integration.test.ts`.

The library is changed from routes and from AI tools (`services/softwareCatalogOps.ts:290`, `routes/software.ts:556`,
`routes/softwareInstallMethods.ts:173,277,301`, `services/aiToolsSoftwareCatalog.ts:442,458`). One trigger covers them
all.

- `AFTER UPDATE` on `software_catalog` when `deleted_at` becomes set, on `software_install_methods` when `enabled` becomes
  false, `BEFORE DELETE` on both source tables: set `enabled = false` on the items that use them, in the same transaction.
  System scope as in the global constraints.
- The items' FKs to sources are `ON DELETE SET NULL`. The CHECK of task 1.2 allows a disabled item without a source.

- [ ] Tests, red first: `archiving a library item turns its publications off`, `disabling an install method turns its
  publications off`, `deleting a version leaves its publication off, not broken`, and `an edit in an
  organization's context turns its publications off` (not only in system context).
- [ ] Implement. Run the test and `tenantCascadePartner.integration.test.ts` (partner erasure deletes sources).
- [ ] Commit `feat(api): a library edit turns its publications off (#15484)`.

### Task 1.6 — The "Available apps" tab on the Software page

**Files.** `components/software/SoftwareCatalog.tsx` (tabs :722-736, `CatalogView` :147, `parseCatalogView` :157); new
`components/software/availableApps/{AvailableAppsTab,PublishDialog,PublicationWarnings}.tsx`; locales
`locales/<lang>/policies.json`. Tests beside them, plus `SoftwareCatalog.address.test.tsx`.

- A list from `components/shared/list/` with name, platform, approval setting, targets, status ("Needs republishing",
  "Newer version available", "Publisher can no longer sign in").
- One publish dialog, opened from the list and from a library item's menu (ui-coherence rule 8).
- Warnings shown before saving. The Intune line links to the device list of those devices.

- [ ] Tests, red first: `the tab is in the address`, `publishing sends the pinned version`, `warnings are shown before
  saving`, `a site-limited user sees only site targets`.
- [ ] Implement. Run `cd apps/web && npx vitest run src/components/software/`, and the locale parity test.
- [ ] Commit `feat(web): publish apps from the Software page (#15484)`.

### Task 1.7 — Docs for wave 1

New page `apps/docs/src/content/docs/features/available-apps.mdx`: publishing, what cannot be published, the warnings.
Commit `docs: publishing apps for Breeze Assist (#15484)`.

---

## Wave 2 — Asking

People see and ask for apps. Requests stay "Waiting for approval"; nothing installs. The setting exists but is not offered
in the console yet.

### Task 2.1 — The setting and the capability

**Files.** `packages/shared/src/validators/helperPolicySettings.ts` (`showAvailableApps`, default false);
`services/helperSettings.ts` (`HelperSettings` :67, defaults, zod :140, `helperSettingsFromRows` :174);
`routes/helper/assistCapabilities.ts:14` and the `/config` handler `routes/helper/index.ts:711`
(capability `availableApps: 'on' | 'off'`). Tests: `helperSettings.test.ts`, `routes/helper/index.test.ts`.

The capability is on only with the setting, a per-account sign-in, and at least one item listed or one open request for
this account, or an answer it has not seen (`person_seen_at`). `HelperTab.tsx` gets the toggle in wave 3.

- [ ] Tests, red first: `the capability is off without a per-account sign-in`, `… on with an open request even if nothing
  is published`. Commit `feat(api): the Assist setting for available apps (#15484)`.

### Task 2.2 — Assist routes: list, ask, cancel

**Files.** `routes/helper/apps.ts` (new), mounted with `allowAssistPrincipal` and `requireAssistPrincipal`
(`routes/helper/index.ts:90-99`); added to `middleware/selfManagedDbContextRoutes.ts` (helper entries :823-839);
`services/selfService/requests.ts` (new). Tests: `routes/helper/apps.test.ts` (copy `routes/helper/requests.test.ts`).

**Interfaces.** `GET /helper/apps`, `POST /helper/apps/:itemId/requests` (`{ clientNonce, note? }`),
`POST /helper/apps/requests/:id/cancel`, `POST /helper/apps/seen` (sets `person_seen_at`). A body naming a device is
refused (strict schema).

- List and ask use task 1.3. An unlisted id answers 404 like an unknown one.
- Ask runs, in one system transaction, in the order of §7: source share, item share, device no-key update, then the
  insert. It checks the limits of §6 under the device lock. Rate limits with `spendFromBucket`
  (`routes/helper/requests.ts:47-53`).
- Reads filter by device, agent id, ownership epoch and owner key, as `services/assistRequests/access.ts:12-24`.
- `expires_at` = asked + 7 days.

- [ ] Tests, red first: `a request cannot name another device`, `another account's requests are not listed`,
  `"Already requested on this computer" shows no name`, `two apps asked for at once with one free place give one request`,
  `a double click with one nonce is one request`, each limit of §6.
- [ ] Commit `feat(api): ask for an available app from Breeze Assist (#15484)`.

### Task 2.3 — The tab and tray entry in Assist

**Files.** `src/shell/tabs.ts` (`TabId` :14, `AssistCapabilities` :16, `TABS` :35), `src/shell/capabilitiesStore.ts`,
new `src/apps/{AppsTab,AppList,RequestDialog}.tsx`; `src-tauri/src/ipc/token.rs:55` (`PERSONAL_ROUTE_PREFIXES` gains
`/api/v1/helper/apps`); `src-tauri/src/tray_menu.rs` (an `available_apps` entry); `src/locales/*.json`. Tests: copy
`src/requests/RequestsTab.test.tsx`; `tabs.test.ts`; `capabilitiesStore.test.ts`; the tray order test (:246); Rust token
tests.

- States of the table in §6, generic icons, the note box, one confirmation.

- [ ] Tests, red first: `the tab is hidden when the capability is off`, `a waiting request can be cancelled`,
  `the tray entry follows the capability`, `requests to /helper/apps use the personal token` (Rust).
- [ ] Run `cd apps/helper && npx vitest run` and `cd apps/helper/src-tauri && cargo test`.
- [ ] Commit `feat(helper): the Available apps tab (#15484)`.

### Task 2.4 — Docs for wave 2

`features/breeze-assist-for-end-users.mdx`: what people see, who cannot use it (§3). Commit `docs: available apps in
Breeze Assist (#15484)`.

---

## Wave 3 — Approving and installing

Technicians decide; approved apps install; people hear back. At the end of this wave the setting is offered in the
console.

### Task 3.1 — The Requests tab and its count

**Files.** `routes/selfService.ts` (`GET …/requests`, `GET …/requests/count`); new
`components/software/availableApps/RequestsTab.tsx`; `SoftwareCatalog.tsx` tabs. Tests beside them.

- Columns of §7, filters in the address. Site-limited technicians see and count only their sites' devices
  (`softwareDeploymentSiteScopePredicate`, `services/softwareDeploymentQueries.ts:43`, is the pattern).

- [ ] Tests, red first: `a site-limited technician does not see or count other sites' requests`.
- [ ] Commit `feat(web): the Requests tab for available apps (#15484)`.

### Task 3.2 — Approve and decline

**Files.** `routes/selfService.ts` (`POST …/requests/:id/approve` `{ itemRevision }`, `POST …/requests/:id/decline`
`{ reason? }`); `services/selfService/decide.ts` (new). Tests: `services/selfService/decide.test.ts`,
`selfServiceDecide.integration.test.ts`.

- Approve: `requireInteractiveSession()` (`middleware/auth.ts:122`), `devices:execute`, `requireMfa()`, org and
  current-site
  access. Decline: the same without MFA.
- One system transaction in the order of §7: source share, item share, device no-key update, request update; then
  `createSoftwareDeployment` (`services/softwareDeployment.ts:1333`) with `scheduleType: 'immediate'`, one device,
  `createdBy` = approver, `deferDelivery: true`; delivery after commit.
- Refused and cancelled as "This app has changed, ask again" when `itemRevision` or the source revision differ. Refused
  when `expires_at` has passed. Only `pending` can be decided (conditional update; 409 to the second).

- [ ] Tests, red first: `approving after the item moved to another version installs nothing`, `approving after the source
  was edited installs nothing`, `two approvals at once make one deployment`, `an expired request cannot be approved`,
  `an API key cannot approve`, `a technician without the device's site cannot approve`.
- [ ] Commit `feat(api): approve and decline requests for available apps (#15484)`.

### Task 3.3 — The outcome is written where the result ends

**Files.** Migration `2027-03-xx-xxxxxx-self-service-request-outcome.sql`. Test: `selfServiceOutcome.integration.test.ts`.

Many writers end a deployment result (`services/softwareDeploymentResult.ts`, `jobs/staleCommandReaper.ts:228,1469`,
`services/commandCancelPropagation.ts:509`, `services/softwareDeploymentLifecycle.ts`,
`jobs/softwareDeploymentScheduler.ts:218`, dispatch failures in
`services/softwareDeployment.ts`). So the database does it:

- A **constraint trigger**, `AFTER INSERT OR UPDATE ON deployment_results DEFERRABLE INITIALLY DEFERRED`, runs at the end of
  the transaction. Precedent for a deferred one: `2027-01-06-130000-flow-runs.sql:201`.
- It **reads the result again by id**. A deferred trigger gets the row as it was at its statement, not as it is at commit.
  If the current row is terminal, it closes the open request with that `deployment_id` (outcome, reason, `closed_at`). If the
  row is gone, it does nothing, and the sweep of task 3.6 closes the request.
- System scope as in the global constraints.
- It must be deferred. An ordinary trigger would lock the request before the path has locked its commands, against §7.
- It writes no audit row. The job of task 3.6 writes "installed" and "did not install", once, by `outcome_audited_at`.

- [ ] Tests, red first, one per writer: the agent's answer, the reaper's timeout, a cancel at claim, the scheduler that fails
  all pending results, a dispatch failure in the transaction that creates the deployment. Also:
  - `a result that ends in an organization's context closes the request` (not only in system context);
  - `the scope of the transaction is the same after the trigger`;
  - `a result that changes twice in one transaction closes the request with the last state`;
  - `the request is locked after the commands` (`helpers/lockWaiters.ts`);
  - `the outcome is still on the request after its device is deleted`.
- [ ] Commit `feat(api): a request closes with its install (#15484)`.

### Task 3.4 — Cancel, retry, and the check at delivery

**Files.** `services/softwareDeploymentLifecycle.ts` (`cancelSoftwareDeployment` :50, before its update at :77;
`retrySoftwareDeployment` :307); `services/selfServiceInstallRevalidation.ts` (new), registered with
`registerCommandRevalidation` (`services/commandClaimEligibility.ts:391-500`) for `software_install`, after the requester
check in `services/deviceActionCommandRevalidation.ts`; a new `ClaimCancelReason` and its text
(`commandClaimEligibility.ts:53`, `commandCancelPropagation.ts:71`). Tests: `selfServiceClaimRecheck.integration.test.ts`
(copy `softwareUninstallClaimRecheck`), `software.test.ts`.

- Cancel refuses a self-service install whose command has been handed over: "Too late to cancel. The computer already has
  it." The refusal is in the service, so the AI tool (`services/aiToolsSoftwareDeployments.ts:193,215`) gets it too.
- Retry refuses self-service deployments: "Ask again from Breeze Assist."
- At delivery: task 1.3 at step `delivery`. Unreadable rows hold the command (throw), as
  `services/softwareUninstallRevalidation.ts:40-135`.
- The person's cancel takes the same path.
- Unpublishing (task 1.4) now also cancels: after its commit, a job closes open requests and cancels queued installs in
  batches of 100, each an ordinary cancel, and the people who asked are told.

- [ ] Tests, red first: `a cancel after the handover is refused and the request stays Installing`, `a cancel and a
  handover
  at the same moment end as one or the other`, `unpublishing while a command waits stops the install`, `a policy that
  starts
  to forbid the app stops the install`, `an edit of the library does not stop an approved install`, `retry is
  refused`, `unpublishing cancels what waits and leaves
  what the device already has`. Then `selfServiceLockOrder.integration.test.ts`: each pair of paths in the lock table
  of §7, in
  both orders, without a deadlock.
- [ ] Commit `feat(api): cancel, retry and the delivery check for available apps (#15484)`.

### Task 3.5 — A device moves, is enrolled again, or is deleted

**Files.** `services/deviceOrgMove/moveDeviceOrgInTransaction.ts:194` (next to the `assist_requests` step at :1252);
`services/deviceInstallBoundary/handlers/workInFlight.ts`; `services/deviceDeletion.ts:115`. Tests:
`deviceMoveOrg*.integration.test.ts`, `installBoundary.integration.test.ts`.

- Open requests are cancelled in the same transaction, as its last lock (§7). Closed ones stay where they are. An install
  already handed over ends as "Did not install: this computer was moved or enrolled again".

- [ ] Tests, red first: `after a move the new organization sees none of the history`, `after a move nothing installs`,
  `a request from a decommissioned device cannot be approved`.
- [ ] Commit `feat(api): moved or re-enrolled devices close their requests (#15484)`.

### Task 3.6 — Reminder, expiry, sweep, retention

**Files.** `jobs/selfServiceRequestJobs.ts` (new; pattern `jobs/helperPrincipalTokenRetention.ts`), registered in
`services/workerRegistry.ts:818`, `jobs/scheduleRegistry.ts:268`, `__tests__/processLocalState.registry.ts:389`. Tests
beside it, and the job contract suites (`queueRetentionBounds`, `retentionJobWindow`, `retentionPerBatchCommit`).

- Every 15 minutes: one reminder after 3 days; expire after 7; close a request whose result ended, or is gone, without
  it; write the audit row of each new outcome.
- Daily: delete requests closed for more than 365 days, in batches (`retentionBatch.ts`).

- [ ] Tests, red first: `a request is reminded once`, `an expired request is closed and never approved`, `the sweep
  closes a
  request whose result ended`.
- [ ] Commit `feat(api): reminders, expiry and retention for app requests (#15484)`.

### Task 3.7 — Telling technicians

**Files.** `services/selfService/notify.ts` (new). Uses `createNotification` (`services/userNotifications.ts:64`, type
`approval`) and `resolveUsersWithPermissionForOrg` (`services/usersWithPermission.ts:107`), then keeps only users whose
`allowedSiteIds` include the device's site. One notice per organization per 15 minutes (`dedupeKey`).

- [ ] Tests, red first: `a site-limited technician is not told about another site's request`, `ten requests make one
  notice`.
- [ ] Commit `feat(api): tell technicians about app requests (#15484)`.

### Task 3.8 — Telling the person

**Files.** API: `services/selfService/revisions.ts` and `unread.ts` (new, beside `services/assistRequests/`); `GET
/helper/apps/unread`; `routes/agents/heartbeat.ts:2785-2812` sends `selfServiceRevisions` next to `assistRevisions`,
gated on
a new agent capability `selfServiceRevisionsProtocolVersion` (`routes/agents/schemas.ts:582-584`); the type in
`@breeze/shared` beside `AssistOwnerRevision`. Agent: `agent/internal/heartbeat/assist_revisions.go` (decode :37,
apply :66,
send :135), `agent/internal/ipc/message.go:840`. Assist: `src-tauri/src/ipc/client.rs:613`, a new `apps_unread.rs` beside
`requests_unread.rs`, `src/apps/` store. Tests: `revisions.test.ts`, `unread.test.ts`, `assist_revisions*_test.go`,
the Rust
unread tests.

- The notice says "You have an answer about an app", never the app's name (§7).
- An agent without the capability gets nothing new; Assist then refreshes the tab when it opens.

- [ ] Tests, red first: `the revision changes when a request is answered`, `the notice text names no app`, and the agent
  passes the second revision through unchanged.
- [ ] Run API, `cd agent && go test -race ./internal/heartbeat/ ./internal/ipc/`, Assist and Rust tests.
- [ ] Commit, one per component: `feat(api|agent|helper): people hear back about app requests (#15484)`.

### Task 3.9 — Offer the setting, and docs

`components/configurationPolicies/featureTabs/HelperTab.tsx` (:354-390, copy the `firstRunNotice` toggle) with its
test, and
the docs pages for approving. Commit `feat(web): offer Show available apps in the Breeze Assist policy (#15484)`.

---

## Wave 4 — "Installs right away"

On its own, because no technician sees each install. It starts after wave 3 has run on real Windows and macOS devices.

### Task 4.1 — Allow it at publish

`routes/selfService.ts`: accept `installs_right_away`, with `devices:execute` and MFA, and refuse it for a library version
without a detection rule (§4). Tests: `installs right away needs a detection rule`, `… needs MFA`. Web: the choice in the
publish dialog.

- [ ] Tests seen red, then implement. Commit `feat(api): publish apps that install right away (#15484)`.

### Task 4.2 — Install when asked

`services/selfService/requests.ts`: when the item installs right away, the ask transaction also creates the deployment
(`createdBy` null), after the same locks and checks. The delivery check of task 3.4 already covers it. Tests: `asking
installs`, `the limits still apply`, `a newer version installed refuses a pinned one`, `unpublishing stops a queued
install`.

- [ ] Tests seen red, then implement. Commit `feat(api): install right away when asked (#15484)`.

### Task 4.3 — Docs

Commit `docs: apps that install right away (#15484)`.

---

## Before each PR

**Real devices.** Waves 2 to 4 are tried on a real Windows and a real macOS device, on a test server with made-up
data. The
PR says what was tried. Integration tests need the test database (`docs/agents/testing.md`).

```bash
cd apps/api && npx vitest run && npx vitest run -c vitest.integration.config.ts
cd apps/web && npx vitest run
cd apps/helper && npx vitest run && (cd src-tauri && cargo test)
cd agent && go test -race ./...          # wave 3 only
pnpm db:check-drift
```

The org-cascade and export-policy suites fail only under Integration Tests (CLAUDE.md), so every wave with a migration
runs
them.

## Rulings in this plan

1. **The outcome is written by a deferred trigger on `deployment_results`**, not by each writer: there are at least six
   writers, and §7 asks for the same transaction and for the request as the last lock. The sweep of task 3.6 stays as
   the net.
2. **Library edits turn publications off by trigger**, because routes and AI tools both edit the library.
3. **The request's device column is `origin_device_id`**, as for `assist_requests`.
4. **Wave 1 refuses "Installs right away"**, so that wave 4 can be released on its own.
5. **Notifications to technicians reuse the `approval` type**, so no enum migration is needed.
6. **The second revision is gated on a new agent capability**, so an older agent is not sent a field it cannot pass on.
