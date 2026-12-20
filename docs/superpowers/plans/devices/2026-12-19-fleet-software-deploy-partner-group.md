---
tracking_issue: LanternOps/breeze#14685
tracking_issue: LanternOps/breeze#13183
---

# Fleet-scope software deployments to a partner-wide device group: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended)
> or superpowers:executing-plans to implement one wave of this plan task by task. Read the spec, the
> global sections of this plan, and then your wave. Steps use checkbox (`- [ ]`) syntax.

**Goal:** A full-access partner user, in the all-organizations view, deploys one partner-owned package
to one or more partner-wide device groups in one request that creates one deployment per organization,
joined by a request id, with per-organization results and a safe retry.

**Architecture:** One nullable column (`software_deployments.request_id`) and a new route module
`/software/deployment-requests` (create, preview, list, detail). The create route resolves partner
groups once through the shared helper (`services/partnerGroupTargets.ts`), then runs the existing
per-org create path once per organization, each in its own transaction, under a per-org advisory lock.
The web adds a fleet mode to the deployment wizard and a fleet-request view to the deployments list.

**Tech stack:** Hono/TypeScript API, PostgreSQL + Drizzle under forced RLS, Astro + React islands,
Vitest (unit, integration, web jsdom).

**Spec:** `docs/superpowers/specs/devices/2026-12-19-fleet-software-deploy-partner-group-spec.md`
(§ numbers below refer to it). Owner ruling 2026-12-19 on packages is in its §7. OD1 to OD4 are open;
this plan is written to the recommended options and names what changes if the owner rules otherwise
("Decision impact").

**Written against:** `origin/main` at `053169fcda` (2026-12-19). Re-check every `path:line` before
editing; lines drift. Paths are relative to `apps/api/src/` unless they start with `apps/`, `packages/`
or `docs/`.

**Read before any wave:** `CLAUDE.md`, `docs/agents/tenancy-rls.md`, `docs/agents/testing.md`,
`apps/api/migrations/README.md` (W1), `docs/agents/ui-coherence.md` and `apps/web/DESIGN.md` (W2).

## Global Constraints

- Packages: partner-owned only (`software_catalog.org_id IS NULL`); an org-owned package in a fleet
  request is 400 `FLEET_DEPLOYMENT_PACKAGE_NOT_PARTNER_OWNED` (spec §3.4, ruling).
- Caller class: partner scope, `canManagePartnerWidePolicies(auth)`, no `permissions.allowedSiteIds`,
  plus `requireSoftwareExecute` and `requireMfa()` as `POST /deployments` (verified
  `routes/software.ts:1158-1162`). Every other caller is refused (spec §3.2).
- Targets: partner-owned group ids only, 1 to 100 (`partnerGroupIds`); no org groups, devices, all or
  filter (OD4 a).
- Schedules: `immediate` and `scheduled`; `maintenance` is 400 `FLEET_DEPLOYMENT_SCHEDULE_UNSUPPORTED`
  (OD1 a).
- One aggregate limit: `MAX_FLEET_DEPLOYMENT_DEVICES = 500` distinct devices per request, refused
  above with the count, never truncated (OD2 a). Raised only after the W1 timing measure.
- `deploymentType` is `install` only: uninstall and update are refused for every deployment today
  (verified `services/softwareDeploymentOps.ts:190-197`).
- `POST /software/deployments`, `POST /software/deploy`, the AI tool and `partnerGroupTargetRefusal`
  text are unchanged. No change to `services/scriptRunTargets.ts` or any file of #13184's waves.
- No execution-gate change: groups go through `judgePartnerGroupTargets` as is.
- Reads and writes in sequence, never a `withDbTransaction` in a `Promise.all` (`docs/agents/tenancy-rls.md`).

## Review Focus

1. **A retry while the first attempt is still running** (double click, network retry). The second
   call is 409 `DEPLOYMENT_REQUEST_IN_PROGRESS`; each org gets its deployments once. (W1 Task 4)
2. **One organization's transaction fails mid-request.** The others commit; the failed one is
   `not_created`, audited, and a retry with the same request id creates only it. (W1 Task 4)
3. **A package-manager item on a group with Windows and macOS devices in one organization.** Two rows
   in that org with the same request id; no constraint error. (W1 Task 4)
4. **Org merge of two organizations that both have rows from one request.** The merge succeeds.
   (W1 Task 1)
5. **Every organization `not_created`.** `runAction` throws; the wizard still shows the outcomes from
   `ActionError.body` and keeps the request id for retry. (W2 Task 2) Also pinned there: switching the
   header to one organization mid-wizard leaves fleet mode and drops the partner groups.

## Waves

| Wave | Scope | Model | Depends on | Migration |
|---|---|---|---|---|
| W1 | API: `request_id`, fleet request routes, partner install-method read, scheduler due filter | Opus, full rigor | main | yes |
| W2 | Web: wizard fleet mode, fleet-request list and view, locales, docs | Sonnet (Opus reviewer) | main; contract C1 | no |

W2 builds against C1 with mocked `fetchWithAuth` and may run beside W1. It merges after W1 (its
routes 404 before). Each wave is one PR to `main`, never stacked.

**Decision impact.** OD1 (b): add W1b (Opus) changing `services/softwareDeploymentOps.ts:490-499` and
`jobs/softwareDeploymentScheduler.ts:136-143` to accept a window of the deployment org's partner, and
drop the `maintenance` refusal. OD2: change the constant only. OD3 (b): replace C1's list route with a
cross-org deployment list in W1 and the W2 list task. OD4 (b): add an `all` target in W1 Task 3.

## Migration slot

`apps/api/migrations/2027-02-24-100000-software-deployments-request-id.sql`. The newest committed file
is `2027-02-23-100300-patch-version-holds.sql` (verified). Re-check `ls apps/api/migrations | tail` at
dispatch and move the slot later if another PR took a later name.

## C1. Contract (W1 implements, W2 consumes)

Mounted at `/software/deployment-requests` in `index.ts` before `api.route('/software', ...)`, as
`/software/builtin-packages` is (verified `index.ts:1197-1198`). All routes: the caller class above.

- `POST /` (registered in `middleware/selfManagedDbContextRoutes.ts` beside `:489`): strict body
  `{ requestId: uuid, name: string(1..255), softwareVersionId?: uuid, catalogId?: uuid,
  versionMode?: 'latest'|'exact', requestedVersion?: string(1..64), deploymentType: 'install',
  partnerGroupIds: uuid[1..100], scheduleType: 'immediate'|'scheduled',
  scheduledAt?: datetime, options?: record }`; exactly one of `softwareVersionId` / `catalogId`.
  - 201 `{ requestId, warnings: string[], organizations: FleetOrgOutcome[] }` when at least one org has
    a deployment (`created`, `existing` or `failed`).
  - 200 `{ success: false, code: 'FLEET_DEPLOYMENT_NOT_CREATED', error, requestId, organizations }`
    when every org is `not_created`.
  - `FleetOrgOutcome = { orgId, orgName, outcome: 'created'|'existing'|'failed'|'not_created',
    deploymentIds: string[], deviceCount: number, message?: string }`, ordered by `orgName`.
- `POST /preview`: the same body without `requestId`; 200 `{ deviceCount, warnings,
  organizations: { orgId, orgName, deviceCount }[] }`; writes nothing.
- `GET /?page&limit`: 200 `{ data: FleetRequestRow[], pagination }`, newest first;
  `FleetRequestRow = { requestId, name, createdAt, createdBy, organizationCount, deviceCount,
  status: SoftwareDeploymentAggregateStatus }`.
- `GET /:requestId`: 200 `{ requestId, name, organizations: { orgId, orgName, deployments:
  DeploymentRow[] }[] }`; 404 when the caller sees no row.
- Errors, in `packages/shared/src/constants/errorCodes.ts`: 403 `FLEET_DEPLOYMENT_FULL_ACCESS_REQUIRED`,
  403 `FLEET_DEPLOYMENT_SITE_RESTRICTED`, 404 `DEVICE_GROUP_NOT_FOUND` (exists), 400 `NO_TARGETS`
  (when every group is refused or empty), 400 `FLEET_DEPLOYMENT_TOO_MANY_DEVICES`, 400
  `FLEET_DEPLOYMENT_PACKAGE_NOT_PARTNER_OWNED`, 400 `FLEET_DEPLOYMENT_SCHEDULE_UNSUPPORTED`, 409
  `DEPLOYMENT_REQUEST_ID_REUSED`, 409 `DEPLOYMENT_REQUEST_IN_PROGRESS`, and the 200 body code `FLEET_DEPLOYMENT_NOT_CREATED`.
- `GET /software/deployments` rows gain `requestId: string | null`.
- `GET /software/catalog/:id/install-methods` with no `orgId` answers for a partner-owned package of the
  caller's partner when the caller passes `canManagePartnerWidePolicies` (W1 Task 6); otherwise as today.

## CI map

Export policy and the new integration suite fail only under **Integration Tests**: run them locally
(`pnpm test-stack up` ... `pnpm test-stack down`). Route, service and middleware tests: **Test API**.
Locales and guards: **Test Web**. Both PRs target `main`, so CI runs; neither is sibling-based.

---

## W1: API, request id and fleet request routes

**Goal:** C1, inert until W2 calls it. **Model:** Opus for every task (tenancy column, permission
gating, execution path, migration). **Depends on:** main.

**Files:** create the migration; modify `db/schema/software.ts:108-150` (column, index, and correct
the stale ownership comment at `:28-31`), `services/tenantExportPolicyRegistry.ts:1025`,
`services/softwareDeployment.ts` (`CreateSoftwareDeploymentInput` at `:50`, insert at `createSoftwareDeployment` `:1327`),
`services/softwareDeploymentOps.ts` (thread `requestId` through `createSoftwareDeploymentFromRequest`
`:465` and `createManagerDeployments` `:300`), `services/softwareDeploymentQueries.ts:230-280` (rows carry
`requestId`), `middleware/selfManagedDbContextRoutes.ts:489`, `index.ts:1197`,
`packages/shared/src/constants/errorCodes.ts`; create `services/fleetDeploymentTargets.ts`,
`services/fleetDeploymentRequests.ts`, `routes/softwareDeploymentRequests.ts` (+ a `.test.ts` beside
each), `__tests__/integration/softwareDeploymentRequest.integration.test.ts`; Task 6 modifies
`routes/softwareInstallMethods.ts:76-84` and `jobs/softwareDeploymentScheduler.ts:146-170`.

### Task 1: Column, export classification, org merge proof

- [ ] Red: add `request_id` to the `software_deployments` `included` list in
  `tenantExportPolicyRegistry.ts:1025` first and run the export suite; it fails because the column does
  not exist. (Any `json`/`jsonb`/`bytea` column would be `excludedOpen`; this one is `uuid`.)
- [ ] Write the migration: `ALTER TABLE software_deployments ADD COLUMN IF NOT EXISTS request_id uuid;`
  and `CREATE INDEX IF NOT EXISTS software_deployments_request_id_idx ON software_deployments
  (request_id) WHERE request_id IS NOT NULL;`. Not unique (spec §4). No inner `BEGIN`/`COMMIT`, writes
  no rows (no `set_config`), no RLS change. Add `requestId: uuid('request_id')` and the partial index to
  the Drizzle table.
- [ ] Grep raw SQL that reads the table with `SELECT *` or `RETURNING *` in hot code
  (`rg -n "software_deployments" apps/api/src | rg "\*"`); a match must project columns (migrations
  README, prepared statements).
- [ ] Red, integration (Task 4's file, first `describe`): `org merge of two orgs that both hold rows of
  one request keeps both rows in the target org` (call the merge engine the way
  `orgMergeRegistry.integration.test.ts` does).
- [ ] `pnpm db:migrate && pnpm db:check-drift`; `pnpm --filter @breeze/api test --run
  src/db/autoMigrate.test.ts src/db/migrationRlsScope.test.ts`; export suite green. Commit
  `feat(api): request id on software deployments (#13183)`.

### Task 2: `requestId` through the existing create path

- [ ] Red, `services/softwareDeploymentOps.requestId.test.ts` (new; mocked Drizzle, `breeze-testing` patterns): `passes requestId
  to every createSoftwareDeployment call of a platform split`; `omits requestId when the caller passes
  none`. Red, `services/softwareDeployment.test.ts`: `stores input.requestId on the inserted row`.
- [ ] Implement: `requestId?: string | null` on `CreateSoftwareDeploymentInput` and on the params of
  `createSoftwareDeploymentFromRequest` / `createManagerDeployments`; stamped on insert. Audit details
  of `software.deployment.create` gain `requestId` and `partnerGroupIds` when set (both paths,
  `softwareDeploymentOps.ts:423-437, :558-568`).
- [ ] `listSoftwareDeployments` rows carry `requestId`. Red first in a new `services/softwareDeploymentQueries.test.ts`: `a row carries requestId`.
- [ ] `cd apps/api && npx vitest run src/services/softwareDeploymentOps.requestId.test.ts
  src/services/softwareDeployment.test.ts src/services/softwareDeploymentQueries.test.ts`; commit.

### Task 3: Caller class, targets, package and schedule checks

**Interfaces (produces):**
- `fleetDeploymentAccess(auth, permissions): { kind: 'allowed'; partnerId: string } | { kind: 'denied';
  status: 403; code; error }` in `services/fleetDeploymentTargets.ts`.
- `resolveFleetDeploymentTargets(input: { auth; partnerId; partnerGroupIds: string[] }):
  Promise<{ ok: true; byOrg: Map<string, string[]>; orgNames: Map<string, string>; deviceCount: number;
  warnings: string[] } | { ok: false; status: 400 | 404; code; error }>`.
- `checkFleetPackage(payload): Promise<{ ok: true } | { ok: false; status: 400 | 404; code; error }>`.
- `MAX_FLEET_DEPLOYMENT_DEVICES = 500`.

- [ ] Red, `services/fleetDeploymentTargets.test.ts`: `org scope → denied 403`;
  `system scope → 403`; `partner with orgAccess selected → FLEET_DEPLOYMENT_FULL_ACCESS_REQUIRED`;
  `partner with allowedSiteIds → FLEET_DEPLOYMENT_SITE_RESTRICTED`; `full-access partner → allowed`;
  `an id of another partner and an unknown id both → 404 DEVICE_GROUP_NOT_FOUND`; `an org-owned group id
  → 404 DEVICE_GROUP_NOT_FOUND`; `a refused group is left out with a warning`; `every group refused →
  400 NO_TARGETS`; `members outside auth.canAccessOrg are dropped`; `501 distinct devices → 400
  FLEET_DEPLOYMENT_TOO_MANY_DEVICES naming 501`; `500 → ok`; `a device in two groups counts once`;
  `an org-owned package → FLEET_DEPLOYMENT_PACKAGE_NOT_PARTNER_OWNED`; `an archived package → 404`;
  `scheduleType maintenance → FLEET_DEPLOYMENT_SCHEDULE_UNSUPPORTED` and `deploymentType uninstall →
  400` (route schema; assert the codes).
- [ ] Implement with `readOwnPartnerGroupIds`, `judgePartnerGroupTargets`, `readPartnerOwnerOrgIds`
  (filtered by `auth.canAccessOrg`) and `readPartnerGroupMembers` (verified
  `services/partnerGroupTargets.ts:55-172`), in that order, in sequence. Lowercase ids before the owner
  check, as `scriptRunTargets.ts` does. Package check reads `software_catalog` (via the version for
  `softwareVersionId`) with `deletedAt IS NULL` and requires `orgId === null`.
- [ ] `cd apps/api && npx vitest run src/services/fleetDeploymentTargets.test.ts`; commit.

### Task 4: Per-organization create, retry and outcomes

**Interfaces (produces):** `createFleetDeploymentRequest(input: { auth; permissions; partnerId;
payload: FleetDeploymentPayload; createdBy: string | null; audit }): Promise<{ status: 200 | 201 | 409;
body }>`; `previewFleetDeploymentRequest(...)`; `listFleetDeploymentRequests(...)`;
`getFleetDeploymentRequest(...)` in `services/fleetDeploymentRequests.ts`.

- [ ] Red, `services/fleetDeploymentRequests.test.ts` (mocked): `maps a 201 org result to created`;
  `maps a failed deployment to failed with its message`; `maps a thrown create to not_created with a
  fixed message, never err.message`; `answers 200 success false when every org is not_created`;
  `processes orgs sorted by org id, one commitThenDeliverWithAuth per org`; `calls nothing when the
  reuse pre-check finds a different package`; `a held request lock → 409 DEPLOYMENT_REQUEST_IN_PROGRESS,
  nothing created`; `the lock is released after success and after a thrown org`; `a failed version-path
  org gets a software.deployment.create audit with status failed` (the org route skips it,
  `softwareDeploymentOps.ts:554-558`; the fleet service writes it).
- [ ] Red, `__tests__/integration/softwareDeploymentRequest.integration.test.ts` (real Postgres,
  `breeze_app`, two partners, partner 1 with orgs A and B): `one request, members in A and B → one
  deployment per org, each with the request id and one software.deployment.create audit row in its own
  org`; `the same request again → both existing, no new rows`; `two concurrent calls with one request
  id → one set of rows and one 409 DEPLOYMENT_REQUEST_IN_PROGRESS`; `same request id, other package → 409 DEPLOYMENT_REQUEST_ID_REUSED, no rows`;
  `a winget plus brew item on a Windows and a Mac device in A → two rows in A with one request id`;
  `org B's create forced to fail (caughtQueryFaults.ts) → A created, B not_created with a
  software.deployment_request.org_failed audit in B; retry creates B only`; `a reviewed group installs
  on admitted devices only`; `a device that joins the group after the request gets no result row`;
  `a selected-access partner user → 403`; `partner 2's group → 404`; `GET /:requestId lists A and B`;
  `GET / groups by request id and counts organizations`; plus Task 1's merge case.
- [ ] Implement. First take a Redis lock `fleet-deploy-request:<requestId>` with `SET NX PX` and a
  random token, renewed while held and released by token (pattern `services/uploadSessionLock.ts`); not
  taken → 409. Pre-check: one read of rows with this `request_id` (caller context); any row with a
  different package (version's catalog or method's catalog), `deploymentType` or `createdBy` → 409.
  Then per org, sequentially, `commitThenDeliverWithAuth(auth, …)`: first statement
  `SELECT pg_advisory_xact_lock(hashtextextended(${requestId + ':' + orgId}, 0))` (precedent
  `services/softwareInventoryObservations.ts:429`), then read that org's rows for the request (found →
  `existing`), else `createSoftwareDeploymentFromRequest` with `targetType: 'devices'`, `targetIds` =
  that org's devices, `requestId`. Catch outside the per-org call (no ambient transaction on this
  route); store a fixed message, never `err.message`. List and detail read `software_deployments` under
  the caller's context with `inArray(orgId, accessible org ids)`, aggregate status with
  `getDeploymentStatusMap` (verified `services/softwareDeploymentQueries.ts:161`).
- [ ] `cd apps/api && npx vitest run src/services/fleetDeploymentRequests.test.ts`; integration:
  `cd apps/api && npx vitest run --config vitest.integration.config.ts
  src/__tests__/integration/softwareDeploymentRequest.integration.test.ts`; commit.

### Task 5: Routes and mounting

- [ ] Red, `routes/softwareDeploymentRequests.test.ts`: every C1 status row; `strict body refuses an
  unknown key`; `targetType or targetIds in the body → 400`; MFA and execute permission required;
  `POST /software/deployments with a partner group still answers PARTNER_GROUP_TARGET_UNSUPPORTED`.
- [ ] Red, `middleware/selfManagedDbContextRoutes.test.ts`: `POST /api/v1/software/deployment-requests
  is self-managed`; `POST …/preview and GET routes are not`.
- [ ] Implement; add the error codes; mount in `index.ts`.
- [ ] `cd apps/api && npx vitest run src/routes/softwareDeploymentRequests.test.ts
  src/middleware/selfManagedDbContextRoutes.test.ts src/routes/software.test.ts
  src/routes/software.deployments.groupTarget.test.ts`; then the full API unit suite
  (`scripts/dev/heavy -- pnpm --filter @breeze/api test --run`) and the export, cascade and new
  integration suites; `pnpm pre-pr`. Commit.

### Task 6: Partner install-method read and scheduler due filter

- [ ] Red, `routes/softwareInstallMethods.test.ts`: `a full-access partner caller with no orgId lists
  a partner-owned package's methods`; `the same caller with no orgId and an org-owned package → 400
  as today`; `a selected-access partner with no orgId → 400 as today`; `another partner's package → 404`.
  Implement in `routes/softwareInstallMethods.ts:76-84`, reading the item with `orgId IS NULL AND
  partnerId = auth.partnerId` for that caller only.
- [ ] Red, `jobs/softwareDeploymentScheduler.test.ts`: `201 future scheduled rows and one due row → the
  due row is a candidate`. Implement: add `scheduledAt <= now` to the SQL `scheduled` branch before
  `.limit(MAX_DEPLOYMENTS_PER_TICK)` (`:146-170`); keep the JS `isDeploymentDue` check.
- [ ] `cd apps/api && npx vitest run src/routes/softwareInstallMethods.test.ts
  src/jobs/softwareDeploymentScheduler`; commit.

### Execution split and parallelism (W1)

- Group A (parallel): Task 1 (migration, schema, export), Task 3 (new file only) and Task 6 (two
  existing files no other task touches). Group B: Task 2. Group C: Task 4. Group D: Task 5. Tasks 2, 4,
  5 depend on 1; 4 depends on 2 and 3.
- Sonnet: none. Every task touches tenancy, permission gating or the execution path.

### Not verified / needs a lab (W1)

- Install on real agents in two organizations from one request (lab: two orgs, one Windows device each).
- Timing of a 500-device request over 20 organizations: per-org creates and device commands run in
  sequence on the request path, and the web client times out at 30 s (`apps/web/src/stores/auth.ts:1497`).
  Measure on a seeded stack and put the number in the PR; over 15 s, report and stop (do not batch or
  move to a job on your own).

---

## W2: Web, wizard fleet mode and fleet-request list

**Goal:** spec §3.5 in the console. **Model:** Sonnet session; Task 2's mode gating reviewed by Opus.
**Depends on:** main and C1 (mocked). Merges after W1.

**Files:** modify `apps/web/src/components/software/DeploymentWizard.tsx` (`:278-345`, `:1165-1195`,
`:1493-1500`), `DeploymentList.tsx`; create `components/software/fleetDeployment/useFleetDeploymentMode.ts`,
`FleetDeploymentReview.tsx`, `FleetDeploymentOutcome.tsx`, `FleetRequestView.tsx` (+ tests),
`apps/web/src/lib/api/softwareDeploymentRequests.ts` (+ test). Fleet mode keys on
`user.canManagePartnerWide` (the API still decides). Also `apps/web/src/locales/*/policies.json`
and `errors.json` (8 locales); `apps/docs/src/content/docs/features/software-inventory.mdx`
(Software Deployments).

### Task 1: API client

- [ ] Red, `lib/api/softwareDeploymentRequests.test.ts`: `create sends requestId and partnerGroupIds
  to /software/deployment-requests with skipOrgIdInjection`; `preview has no requestId`; `list and
  detail parse C1 shapes`. Implement typed functions with `fetchWithAuth`.

### Task 2: Fleet mode in the wizard

- [ ] Red, `DeploymentWizard.fleet.test.tsx`: in the all-organizations view, a partner user with
  `user.canManagePartnerWide === true` (`apps/web/src/stores/auth.ts:101`, as
  `WispPartnerSettingsCard.tsx:32` reads it) sees no `deployment-all-orgs-notice` and the targets step mounts
  `DeviceTargetSelector` with `modes={['groups']}` and `groupOwnerScope="partner"`; a selected-access
  user still sees the notice; the package step lists only rows with `orgId === null` and shows
  `deployment-fleet-package-note`; the schedule step offers no maintenance option; the review step
  shows the preview's per-org counts (`deployment-fleet-preview`); submit calls `runAction` with one
  `requestId` from `randomUuid()` (`lib/randomUuid.ts`), kept across "Retry organizations not
  created"; `an ActionError with code FLEET_DEPLOYMENT_NOT_CREATED shows the outcomes from its body and
  the retry button`; `a package-manager package lists its methods in fleet mode (no orgId)`; switching the header to one organization leaves fleet mode and clears partner groups.
- [ ] Implement in `useFleetDeploymentMode.ts` (who may, which steps change) and the two components;
  the wizard reads the hook and branches. Errors: `ActionError` 401 returns; non-`ActionError` toasts
  (CLAUDE.md pattern).
- [ ] Red, `FleetDeploymentOutcome.test.tsx`: one row per org with `EntityLink`, the four outcome
  labels, the retry button only when some org is `not_created`; the §5 hint links to software
  policies.

### Task 3: Deployments list and request view

- [ ] Red, `DeploymentList.fleet.test.tsx`: in an organization, a row with `requestId` shows
  `deployment-fleet-chip` linking to the request; in the all-organizations view for a full-access
  partner the list fetches `GET /software/deployment-requests` and renders one row per request
  (organization count, device count, status chip) in the existing table; a selected-access user sees
  the existing "pick a customer" state. Red, `FleetRequestView.test.tsx`: per-org sections with
  `EntityLink` and each deployment's status. Selected request in `window.location.hash`
  (`#fleet-request=<id>`), not a query param.
- [ ] Implement inside `DeploymentList.tsx` (no second table component; moving the list to the shared
  list is #13852's work).

### Task 4: Copy, locales, docs (Sonnet)

- [ ] Every new key in all 8 locales (`policies.json`; error codes in `errors.json`); run
  `cd apps/web && npx vitest run src/locales` and `src/lib/i18n`.
- [ ] Docs: a "Deploying to a partner-wide group" section with spec §5's when-to-use-which and the
  limits (partner packages only, install only, no maintenance window, 500 devices).

### Tests and guards (W2)

`cd apps/web && npx vitest run src/components/software/DeploymentWizard
src/components/software/DeploymentList src/components/software/fleetDeployment
src/lib/api/softwareDeploymentRequests src/lib/__tests__/no-silent-mutations.test.ts
src/lib/__tests__/no-direct-random-uuid.test.ts src/lib/__tests__/no-clipped-tables.test.ts`
(check the reported file count; substring filters). Then `pnpm pre-pr`. No guard baseline changes: the
wave adds no hand-written table, overlay or tab strip.

### Execution split and parallelism (W2)

- Group A: Task 1. Group B (parallel, file-disjoint): Task 2 (wizard and `fleetDeployment/` wizard
  files) and Task 3 (`DeploymentList.tsx`, `FleetRequestView.tsx`). Each adds its locale keys to a
  scratch list; Group C, Task 4, writes all locale keys and the docs once.
- Sonnet: Tasks 1, 3, 4. Task 2 on Sonnet with an Opus review of who sees fleet mode.

### Not verified / needs a browser (W2)

- The whole flow in a browser on a stack with two organizations and one partner group; the header
  organization switch mid-wizard; a Mac and a Windows device in one org (two rows, one chip).

## Final acceptance walk

On a local stack with W1 and W2 merged: as a full-access partner user, all-organizations view, deploy a
partner-wide package to a partner group spanning two orgs; see per-org outcomes; open the fleet request
from the list; open one org and see its deployment with the chip; resend the same request (nothing new);
as a selected-access user, see the "pick a customer" notice and a 403 from the API. Tear the stack down.

## Owner questions

**Rulings (owner, 2026-12-20).** The spec and plan are approved with the recommended answers: (1) no maintenance-window schedule in a fleet request, immediate or scheduled only; (2) 500 devices per fleet request until W1's timing measure says otherwise; (3) the all-organizations deployments list shows fleet requests, each opening its per-organization breakdown; (4) fleet mode targets partner-wide groups only. Migration slot: the name `2027-02-24-100000-...` is taken by wave #14641 of feature #14640; this feature's migration is `2027-02-24-120000-software-deployments-request-id.sql`, re-checked against main when the wave starts.


The plan adds none beyond the spec's open decisions (spec §7), restated here so each stands alone.
The packages question is ruled (partner-owned only).

1. **May a fleet deployment wait for a maintenance window?** (a) No: immediate and scheduled only,
   partner windows a follow-up; (b) yes, with a partner-owned window (scheduler change, W1b);
   (c) one window per organization chosen in the wizard. **Recommend (a)**: (b) changes when every
   scheduled deployment comes due and needs its own review.
2. **How many devices may one fleet request reach?** (a) 500; (b) 5,000; (c) 10,000.
   **Recommend (a)**: the request path creates every organization's rows in sequence and the web client
   times out at 30 s; raise it after the W1 measure or with a background job.
3. **What does the deployments list show in the all-organizations view?** (a) Fleet requests only;
   (b) every organization's deployments with an Organization column. **Recommend (a)**: (b) is a new
   cross-org list read, better done with the shared list work (#13852).
4. **Which targets does fleet mode offer?** (a) Partner-wide groups only; (b) also "All devices" across
   organizations. **Recommend (a)**: a group is a named, reviewable set.
