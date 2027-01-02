---
title: Fleet-scope software deployments to a partner-wide device group
status: Draft for owner review, 2026-12-19. Package ruling recorded (§7); OD1 to OD4 open
date: 2026-12-19
issues: "#13183 (this spec)"
related: "#13117 (device groups spec §4.6, plan W5b), #13184 / #13481 (fleet-scope script runs, shared partner-group helper), #13143 / #13148, #10521 (partner-wide groups), #9900 (reviewed membership), #2135 / #11413 / #11414 (partner-wide packages and uploads), #5505 (software policy autoInstall)"
---

# Fleet-scope software deployments to a partner-wide device group

Evidence: **verified** means read in source at `053169fcda` (origin/main, 2026-12-19); **inferred**
means reasoned from code, not run. Paths are relative to `apps/api/src/` unless they start with
`apps/` or `docs/`.

## 1. Problem

A partner user who manages every organization wants to install one package on a partner-wide device
group in one action. Today the wizard, in the all-organizations view, asks for one customer first, and
both deployment routes refuse a partner-wide group, so the user repeats the deployment per organization.

## 2. What exists (verified)

- `software_deployments.org_id` is NOT NULL; there is no request id (`db/schema/software.ts:108-150`).
  One request can already make several rows: a package-manager item on Windows and macOS devices makes
  one deployment per platform (`services/softwareDeploymentOps.ts:292-299, :370-405`).
- `POST /software/deployments` and `POST /software/deploy` refuse partner-owned groups
  (`routes/software.ts:1168-1169, :1273-1274`). `/deploy` has no in-repo caller (`:1261`); the AI tool
  takes device lists only (`services/aiToolsSoftwareDeployments.ts:12`). Both create routes run with no
  ambient transaction and commit before any push (`services/softwareDeploymentOps.ts:51-72`,
  `middleware/selfManagedDbContextRoutes.ts:482-490`, #7347).
- Only `install` deployments are accepted; `uninstall` and `update` are refused at create
  (`services/softwareDeploymentOps.ts:190-197`).
- The wizard shows `allOrgsSelectCustomer` in the all-organizations view
  (`apps/web/src/components/software/DeploymentWizard.tsx:1493-1500`) and passes no `groupOwnerScope`
  (`:1176-1185`); the selector supports `'partner'` (`apps/web/src/components/filters/DeviceTargetSelector.tsx:69, :133-148`).
  The install-method list needs one organization (`routes/softwareInstallMethods.ts:80-81`), and the
  wizard treats its failure as "no methods" (`DeploymentWizard.tsx:414-421`).
- The deployments list needs one organization: with none, a multi-org partner gets 400
  (`routes/software.ts:1093-1095`, `services/softwareVersionShared.ts:107-134`).
- Shared partner-group helper (#13481, `services/partnerGroupTargets.ts:1-172`): owner check, execution
  gate (refusals audited against no organization), owner organizations (no Quick Support or holding
  org), members per organization (no parked devices). Fleet-scope script runs use it with a caller
  class (`services/scriptRunTargets.ts:93-114`). A reviewed group runs on admitted devices
  (`services/executionGroupMembers.ts:11-13, :52-57`).
- Catalog is `org_id` XOR `partner_id` (`migrations/2026-06-26-a-software-catalog-partner-axis.sql:24-25`).
  A deployment takes a partner-owned package or one of its own organization's
  (`services/softwareDeploymentOps.ts:320, :523`). Partner-owned packages are built-in integration
  packages **and** partner-wide custom packages, created with `ownerScope: 'partner'` and given uploaded
  installers (`routes/software.ts:358-373, :674-692`, #11413, #11414). The schema comment saying
  built-ins only (`db/schema/software.ts:28-31`) is out of date.
- A deployment's maintenance window must be its own organization's, at create
  (`services/softwareDeploymentOps.ts:490-499`) and in the scheduler (`jobs/softwareDeploymentScheduler.ts:136-143`).
- Scheduled deployments dispatch the result rows written at creation (`jobs/softwareDeploymentScheduler.ts:291-296`).
  The scheduler reads at most 200 undispatched scheduled rows per tick, before it checks which are due
  (`:146-170`, `MAX_DEPLOYMENTS_PER_TICK` at `:36`). Pre-existing; a fleet request makes it likelier.
- A failed version-path deployment returns before its audit (`services/softwareDeploymentOps.ts:554-558`).

## 3. Design

### 3.1 One request, one deployment per organization

`POST /software/deployment-requests` takes one partner-owned package, 1 to 100 partner-wide group ids,
a schedule and a client-made `requestId` (UUID). It resolves the groups to devices per organization
once, then, organization by organization, runs the existing create path
(`createSoftwareDeploymentFromRequest` with a `devices` target of that organization's members) in that
organization's own transaction. Every row carries the request id. This is the shape the device-groups
spec already approved: per-org children, retry-safe, per-org audit joined by request id
(`docs/superpowers/specs/devices/2026-12-04-device-groups-absorb-saved-filters-spec.md` §4.6; plan W5b).
A new route, not a mode of `POST /deployments`, because the answer is a list of per-org outcomes;
`POST /deployments` and `/deploy` keep their refusal.

- **Retry.** A request id already used in an organization creates nothing new there. A Redis lock per
  request id (`SET NX PX`, as `services/uploadSessionLock.ts`) makes a second call while the first runs
  answer 409. In each organization's transaction an advisory lock on (request id, org) comes first,
  then a read of that org's rows for the request. The same request id with another package, type or
  creator is 409. A retry resolves the organizations not yet created at retry time.
- **Preview** (`POST …/preview`): per-org device counts and refused groups, no writes; the review step
  shows it. **Fixed set:** members are read once and written as result rows.
- **Size.** One aggregate device limit per request (device-groups spec §4.6), refused above it with the
  count, never truncated. Value: OD2.
- **Scheduler:** due rows are filtered in SQL before the 200-row limit.

### 3.2 Who may do it

A partner-scope user who passes `canManagePartnerWidePolicies` (`services/partnerWideAccess.ts`) and has
no site list, with the execute permission and MFA the org route needs (`routes/software.ts:1158-1162`).
Refused as fleet-scope script runs refuse them (`services/scriptRunTargets.ts:93-114`):
selected-organization access 403 naming the requirement; site-restricted 403; another partner's group
or an unknown id 404 with the same answer; organization and system scope 403. Members are kept to
organizations the caller can access. For such a caller, the install-method list of a partner-owned
package answers without an organization, so package-manager packages work in fleet mode.

### 3.3 Reviewed and refused groups

Groups go through `judgePartnerGroupTargets` unchanged: a reviewed group reaches its admitted devices
only; a refused group is left out with a warning; nothing left is a 400. No gate code changes.

### 3.4 Packages (ruling)

Partner-owned packages only: the wizard lists only them and the API refuses an organization's package
with 400 `FLEET_DEPLOYMENT_PACKAGE_NOT_PARTNER_OWNED`. Partner-wide custom packages with uploaded
installers count (§2). Each org's create keeps today's per-org checks (reachability, EDR mapping,
installer variables): a built-in EDR package on an org with no mapping gives that org a `failed`
deployment.

### 3.5 Results and partial failure

Each organization has one outcome: `created`, `existing` (earlier attempt), `failed` (rows written with
a failed status and its reason) or `not_created` (its transaction failed; no row; a fixed message).
HTTP 201 when some organization has a deployment; 200 with `success: false` when none has, which
`runAction` raises as an `ActionError` whose body still carries the outcomes.

- **Wizard:** the completion step lists organizations (`EntityLink`) and outcomes, with "Retry
  organizations not created", which resends the same request id.
- **List:** in an organization, a fleet row carries a "Fleet request" chip that opens the request. In
  the all-organizations view the list shows fleet requests (OD3), each with organization and device
  counts and a status, opening a per-org breakdown.
- **Audit:** every deployment row, including one that failed at creation, is audited against its own
  organization as `software.deployment.create` with `requestId` and the group ids; a `not_created`
  organization as `software.deployment_request.org_failed`.

### 3.6 Schedules and approvals

`immediate` and `scheduled` as today; `scheduledAt` is one absolute time for all organizations. A
window cannot be one organization's for the others (§2): OD1. Web deployments have no approval step
today, only the execute permission and MFA; none is added. The AI tool is unchanged.

## 4. Tenancy and data model

- One column, `software_deployments.request_id uuid NULL`, with a partial index on `request_id` where
  set. No new table, no RLS change.
- Export: the table is org-cascade, so the column is classified in `CORE_TENANT_EXPORT_POLICY`
  (`services/tenantExportPolicyRegistry.ts:1025`) as `included` (an identifier, not an open container).
  Cascade and merge entries exist already (`services/tenantCascade.ts:1056`, `services/orgMergeRegistry.ts:1379`).
- **Not unique on `(request_id, org_id)`** as the #13117 sketch had it: one org can get two rows from a
  request (platform split), and org merge repoints `org_id`, so two orgs' rows can end in one org.
- **Why `org_id` stays NOT NULL:** the fan-out is the design. Each organization owns its deployment,
  results, cancel, retry, list, export and erasure; a partner-owned row would need a partner axis here
  and on `deployment_results`, and every per-org reader would change.
- **Request header table, not chosen.** The independent read (§9) prefers a partner-axis table holding
  the request's parameters and per-org plan, so identity is checked request-wide and a retry reuses the
  original plan. This spec keeps the column: the Redis lock and the pre-check cover concurrent and
  reused ids, and a retry re-resolving at retry time is stated behavior. Revisit if fleet requests
  move to a background job.

## 5. Relation to a partner-wide software policy on a partner-wide group

That path exists and installs across organizations today (verified). A partner-owned configuration
policy can link a partner-wide software policy (`services/configurationPolicy.ts:4712-4714`) and be
assigned to a partner-wide group; the compliance worker reads the group's execution members
(`services/featureConfigResolver.ts:1618-1628, :2191-2212`). An allowlist rule the device lacks is a
`missing` violation (`services/softwarePolicyService.ts:458-463`). With `enforceMode` and `autoInstall`
armed (execute permission and MFA, `routes/softwarePolicies.ts:295-300`), remediation creates one
policy-owned deployment per device in the device's organization
(`services/softwarePolicyInstallRemediation.ts:237-244`), for a partner-owned package reachable from
that organization (`:74-110`).

The overlap is real: both install a partner-owned package on a partner-wide group's devices in every
organization. The policy is desired state: it keeps checking, installs on devices that join later or
lose the package, and waits a cooldown between attempts. A fleet deployment is one install now or at
one time on the devices in the group at that moment, with a result per device and nothing after. Use
the policy when the software must always be there; use a fleet deployment for a one-time push, an
urgent install, or a test before arming a policy. The wizard says this in one line with a link.

## 6. Out of scope

- Changing which packages a partner owns, including making an organization's uploaded package
  partner-owned. Ruled 2026-12-19: a separate change with its own issue and spec; not designed here.
- Organization groups, device lists, "all devices" or filters as fleet targets (OD4); partner groups in
  organization scope (#10498 OD2, device-groups Decision 6); uninstall and update (not supported for
  any deployment, §2); the AI tool, `/deploy`, flows (#13140); the shared list component (#13852).

## 7. Open Decisions

**Rulings (owner, 2026-12-20).** The spec and plan are approved with the recommended answers: (1) no maintenance-window schedule in a fleet request, immediate or scheduled only; (2) 500 devices per fleet request until W1's timing measure says otherwise; (3) the all-organizations deployments list shows fleet requests, each opening its per-organization breakdown; (4) fleet mode targets partner-wide groups only. Migration slot: the name `2027-02-24-100000-...` is taken by wave #14641 of feature #14640; this feature's migration is `2027-02-24-120000-software-deployments-request-id.sql`, re-checked against main when the wave starts.


**Rulings (owner, 2026-12-19)**

- Packages: a deployment to a partner-wide group offers partner-owned packages only. Letting a partner
  own an uploaded package is a separate change with its own issue and spec. Ruled by the owner.

**Open**

1. **Maintenance-window schedule in a fleet request.** (a) Not offered: immediate and scheduled only,
   partner windows a follow-up; (b) accept a partner-owned window, changing the create check and the
   scheduler join; (c) one window per organization picked in the wizard. **Recommend (a)**: (b) changes
   when scheduled deployments come due and needs its own review; (c) does not scale.
2. **Device limit per fleet request.** (a) 500, as script runs; (b) 5,000; (c) 10,000.
   **Recommend (a) for the first release**, raised only after W1's timing measure: the request
   creates every org's rows and device commands in sequence (`services/softwareDeployment.ts:435, :651,
   :1260`, independent read) and the web client gives up after 30 s (`apps/web/src/stores/auth.ts:1497`).
   Above that, the fan-out should move to a background job, which is its own change.
3. **Deployments list in the all-organizations view.** (a) Fleet requests only, each opening its
   per-org breakdown; (b) every organization's deployments with an Organization column, grouped by
   request. **Recommend (a)**: (b) is a new cross-org list read with its own paging and site rules.
4. **Fleet targets.** (a) Partner-wide groups only; (b) also "All devices" across organizations.
   **Recommend (a)**: a group is a named, reviewable set, and a partner can make an "everything" group.

## 8. Rollout

W1 (API, migration) ships inert until W2 (web) turns on fleet mode for full-access partner users;
others keep the "pick a customer" notice. No flag. Docs: `features/software-inventory.mdx`, with §5.

## 9. Independent read

One Codex read (`gpt-6.3-astra`, high, read-only), 2026-12-19. It agreed on OD1, OD3 and OD4 (a) and
argued OD2 down to 500 (adopted). Its five gaps were checked in source and folded in (install only,
install methods, scheduler limit, failed-row audit, `runAction` body). Its request header table was
not adopted (§4).
