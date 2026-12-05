---
title: Partner-side invite and management of organization-scoped members, and moving a partner member into an organization
date: 2026-11-28
status: draft — awaiting owner decisions (§11)
rigor: HIGH (auth, tenancy, membership writes, session revocation)
origin: discussion #12683 (Ideas); owner asked for a design before code on 2026-11-26
---

# Partner-managed organization members

## 1. Goal

A partner can give a customer's own IT staff an account limited to that customer's organization,
and can manage those accounts afterwards, without touching the database:

1. **Invite into an organization.** A partner member invites a person straight into one
   organization with an organization-scope role (`Org Admin`, `Org Technician`, `Org Viewer` or a
   custom role of that org). This is the only way to create the **first** member of an org that has
   no members and no org-bound SSO provider.
2. **Manage an org's members from the partner side.** List them, change their role, remove them,
   reset their MFA and resend their invite.
3. **Move a partner member into an organization.** One atomic action that turns an existing
   partner member into a member of one org, signs them out everywhere and keeps their account
   (email, password, factors).

Each section below answers one of the five questions the owner asked in #12683:

| Owner question | Answered in |
|---|---|
| 1. Gate (`hasFullPartnerMembership`, AI tools) | §4 D1 |
| 2. Permissions, step-up, `requireInteractiveSession` | §4 D2 |
| 3. Role ceiling (`getScopedRole`, `validateAssignableRole`) | §4 D3 |
| 4. Move: sessions, refresh families, OAuth, service principals, `users.org_id` on the internal org | §4 D6 |
| 5. Audit action names and axes | §4 D7 |

## 2. Non-goals

- **No schema change.** `organization_users`, `partner_users` and the roles already exist.
- **No change to the org-scoped `/users` routes** or to what an org admin can do today.
- **No change to the partner-scoped invite** (`POST /users/invite`) or its `orgAccess` semantics.
- **No reverse move** (org member → partner team) in this work. See D9.
- **No AI tool writes.** Identity writes stay human-only (W18-1). See D1.
- **No bulk operations.** There is no bulk user route today.
- No mobile surface.

## 3. Verified facts

Re-read on `main` @ `af540938b`. Paths are relative to `apps/api/src/` unless they start with
`apps/`, `packages/` or `docs/`.

| # | Fact | Evidence |
|---|---|---|
| F1 | Every `/users` route except the self-service allowlist refuses a partner caller whose `partner_users.orgAccess` is not `'all'`. The router skips the check when `auth.accessibleOrgIds` is not an array. | `routes/users.ts:64-114`; `services/userDirectory.ts:50-64` |
| F2 | The identity AI tools (`list_users`, `get_user`, `list_roles`) are read-only. They call `*ForCaller` functions that apply the same gate, without the skip. | `services/aiToolsIdentityReads.ts:1-12`; `services/userDirectory.ts:66-85,297-310`; `services/roleDirectory.ts:48-60` |
| F3 | `/roles` has its own full-partner gate (`canManagePartnerWidePolicies`). A full-partner caller can already create and manage one org's roles by naming the org (`?orgId=` / `body.orgId`), checked by `canAccessOrg` and excluding the hidden `quick_support` org. | `routes/roles.ts:41-56`; `services/roleDirectory.ts:62-91,105-150` |
| F4 | The invite takes its scope from the caller's token. A partner token always creates a `partner_users` row with a partner-scope role. | `routes/users.ts:1406-1444,1614-1637`; `services/roleAssignment.ts:55-65` |
| F5 | The org-scope invite path locks the **inviter's own** `organization_users` row to bound the invitee's sites. An inviter without a membership in that org gets `403 Current organization membership required`. A partner caller has no such row, so the existing path can't be reused as is. | `routes/users.ts:1517-1528`; `services/organizationMembershipDelegation.ts:19-35` |
| F6 | `getScopedRole` returns any `isSystem` row whose `scope` matches, with no partner/org check. Otherwise it requires an exact partner/org match. | `services/roleAssignment.ts:67-100` |
| F7 | The seed creates system roles with `partner_id` and `org_id` NULL. The only per-partner system row created in code is a partner-scope `Partner Admin` at partner signup. Custom roles created through `/roles` at org scope carry `org_id` and a NULL `partner_id`. No code path on main creates an org-scope system row bound to a partner. | `db/seed.ts:350-356,436-440,1111-1120`; `services/partnerCreate.ts:116-128`; `routes/roles.ts:498-522` |
| F8 | The roles SELECT policy shows a row when the caller can reach its `partner_id` or `org_id`, or when it is a global system row. A system-context transaction sees every row. | `migrations/2026-04-11-roles-rls-fix.sql:40-46` |
| F9 | The ceiling: every effective permission of the role (inheritance included) must be held by the caller. Wildcards are allowed only on system roles. The rank check on an existing target uses the same walk, plus a site-subset check at org scope that is a no-op when the caller has no `allowedSiteIds`. | `services/roleAssignment.ts:192-226,260-271,304-334` |
| F10 | Under `requirePermission`, a partner token resolves the caller's partner membership (`auth.orgId` is NULL on a partner token), so the ceiling and rank checks compare the partner role's grants against the org role. | `middleware/auth.ts:1073-1112`; `services/permissions.ts:287-322`; `routes/auth/helpers.ts:1783-1795` |
| F11 | Login checks `partner_users` first. It then checks `organization_users` with `.limit(1)` and no `ORDER BY`, so a user with two org memberships lands in either one. | `routes/auth/helpers.ts:1757-1830` |
| F12 | `users.org_id` is single-valued, NULL for partner staff, and may hold the MSP's internal org. A composite FK ties `(org_id, partner_id)` to the org's partner. Several readers treat `org_id IS NULL` as "partner staff": the partner SSO mint gate, partner-staff inbound email, and the platform-admin bootstrap. | `db/schema/users.ts:20-28`; `routes/sso.ts:3749-3758`; `services/inboundEmail/inboundEmailService.ts:816-826`; `services/platformAdminBootstrap.ts:39` |
| F13 | Role change and membership removal run in one system-context transaction: membership write, `advanceUserEpochs({ auth })` (removal also bumps `mfa`), and `revokeAllRefreshFamilies`. Removal also cancels a pending email change and neutralizes an orphaned account. After commit: `runPostCommitCleanup` (Redis token cutoff, permission-cache clear, OAuth artifact revocation) and remote-session teardown; removal also sweeps pending factor artifacts. | `routes/users.ts:2019-2120,2122-2186,2365-2405,2519`; `services/authLifecycle.ts:66-110,140,206-248` |
| F13a | A write to `partner_users` or `organization_users` fires an `AFTER` trigger that updates the member's `users` row (permissions epoch). So every membership writer locks the membership row first and the `users` row second. That covers role change, removal, the org-access PATCH and admin MFA reset (its `lockTarget` locks the membership `FOR UPDATE` before the user row). | `migrations/2026-08-06-b-live-authorization.sql:56-121`; `routes/users.ts:2026-2046,2097-2114,2272-2288`; `services/mfaFactorReset.ts:135-172` |
| F14 | `routes/users.ts` mounts `authMiddleware`, which only accepts Breeze session access JWTs and always sets `principal: { kind: 'user_session' }`. API keys, service-principal keys and MCP OAuth grants authenticate elsewhere. `requireMfa()` refuses automation principals, and admits any other context when `ENABLE_2FA` is off. `requireInteractiveSession()` refuses every non-session principal regardless of MFA configuration. | `middleware/auth.ts:100-122,652-675,904,1142-1184` |
| F15 | Partner service principals live on `/partner-api`. No `users:*` scope exists in their registry. | `packages/shared/src/constants/partnerServicePrincipalScopes.ts`; `index.ts:980` |
| F16 | A service principal's keys work only while its owner (`created_by`) is an active member of the partner, on a partner role with `orgAccess: 'all'` that still backs the key's scopes (#11815). Issuing or rotating a key, re-enabling the principal and widening it are owner-only. Any full-partner admin can disable it, trim it or revoke a key. There is no route that deletes a principal or transfers its ownership. | `services/partnerServicePrincipalOwnerAuthority.ts:46-62`; `routes/partnerServicePrincipals.ts:200-223,416-470,591` |
| F17 | A human API key is re-checked on every request against its creator's **live** permissions on the key's org (org axis, then the org's partner). It is all or nothing: if the creator's current role no longer backs every stored scope, the key answers `401`. The creator's `credential_epoch`/`mfa_epoch` are checked, not `auth_epoch` (#7489). | `middleware/apiKeyAuth.ts:205-275`; `services/apiKeyAuthorization.ts:88-102` |
| F18 | Step-up primitive: `StepUpOperation` union, single-use grants bound to `{ userId, operation, authEpoch, mfaEpoch, sid, resourceDigest }`, TTL 300 s. Device move-org is the precedent for a cross-tenant move: `requireInteractiveSession` → permissions → `requireMfa`, grant validated before the transaction, then `lockActorAssurance` and consumption inside it, with `stepUp: 'grant' \| 'disabled_2fa'` in the audit. | `services/mfaStepUpGrant.ts:38-200,202-264,403-416`; `routes/auth/schemas.ts:167-206`; `services/stepUpActorAssurance.ts:27-44`; `routes/devices/moveOrg.ts:100-104,220-240`; `services/deviceOrgMove/moveDeviceOrgInTransaction.ts:240-249`; `docs/superpowers/specs/2026-09-18-device-move-org-step-up-design.md` |
| F19 | User audit rows go through `writeUserAudit`. Its `orgId` is the target org at org scope and `auth.orgId` (NULL) at partner scope. When `orgId` is NULL it passes the caller's `partnerId` (#12995), and `createAuditLog` keeps `partnerId` only when `orgId` is NULL. So partner-axis `user.*` rows carry the partner; rows written before #12995 have both NULL. | `routes/users.ts:312-317,477-504`; `services/auditService.ts:10-19,98` |
| F19a | For an `orgAccess: 'all'` member, `accessibleOrgIds` (and so `canAccessOrg` and org-axis RLS on the request path) holds only the partner's active and trial, non-deleted orgs. Memberships in a suspended org are invisible to the caller's request context. | `middleware/auth.ts:522-538`; `migrations/0008-tenant-rls.sql:42-52` |
| F19b | Partner SSO only finds and mints for accounts with `users.org_id IS NULL`. | `routes/sso.ts:3465-3482,3749-3758` |
| F19c | Org merge and device move-org re-check the assignee of each affected ticket with `revalidateTicketAssignee`. | `services/orgMerge.ts:1579-1581`; `services/deviceOrgMove/moveDeviceOrgInTransaction.ts:1030`; `services/ticketService.ts:706` |
| F20 | Existing user audit actions: `user.invite`, `user.invite.resend`, `user.role.assign`, `user.remove`, `user.mfa_reset`, `user.org_access.update`. Device move-org writes two rows (`device.move_org.source` / `.target`) with shared details. | `routes/users.ts:1701,1801,2154,2299,2372,2486`; `routes/devices/moveOrg.ts` (audit block) |

### 3.1 Corrections to the discussion

Three claims in #12683 don't hold up against the code:

1. *"Run the existing invite path with `ScopeContext = { scope: 'organization', orgId }`."* That
   path would refuse a partner inviter (F5). The invite needs a partner-inviter branch for the site
   ceiling (D4).
2. *Open question 3 (per-partner `Org Admin` rows vs the global one).* No code on main creates an
   org-scope system row bound to a partner (F7). The UI offers the global `Org Admin`, and the new
   role resolver refuses any system row that carries a partner or org (D3).
3. *"Refuse when the target is the last full-access partner admin."* Under the D1 gate this can
   never fire. The caller is itself a full-access member with `users:delete` and can't be the
   target, and the move holds the caller's own membership row locked until it commits (D6 step 1),
   so a concurrent removal of the caller has to wait. The caller always remains. The spec drops the
   check and keeps the invariant as a comment plus a test.

## 4. Design

### D1 — Gate: full partner access only; AI tools unchanged (owner question 1)

**Decision.** Every new route requires a partner token with `partner_users.orgAccess = 'all'`,
through `hasFullPartnerMembership`. A member with `orgAccess: 'selected'` is refused even for an
org they reach.

Why, against the discussion's lean toward `selected` + `canAccessOrg`:

- **The ceiling doesn't bound a `selected` member.** A Partner Admin (`*:*`) limited to selected
  orgs passes `validateAssignableRole` for every org role, `Org Admin` included (F9, F10). The
  argument that the ceiling still applies holds only for narrow custom roles.
- **One answer across the identity surface.** `/users` and `/roles` both refuse `selected` (F1,
  F3). If invites accepted `selected`, a member could create Org Admins but couldn't see or edit
  the org's custom roles.
- **Widening later is additive.** Accepting `selected` later is a two-way change. Narrowing after
  people depend on it would strand accounts.

Implementation:

- Extract the router gate into one middleware, `requireFullPartnerMembership()`, built on
  `hasFullPartnerMembership`. Mount it on the new routes **without** the router's
  `accessibleOrgIds` skip (F1), matching the stricter `resolveUserDirectoryScope` (F2).
  `routes/users.ts` keeps its current middleware and behaviour.
- `requireScope('partner')` on every new route. An org-scoped caller already has `/users`. A
  platform admin on a system token is refused, as `getScopeContext` refuses it on `/users` today
  (F4).
- Target org: `resolvePartnerFocusedOrgId(auth, orgId)`, which is `canAccessOrg` plus exclusion of
  hidden org types (F3). `null` → `404`.
- Inside each write transaction, lock the caller's own `partner_users` row `FOR SHARE`. Re-read
  `orgAccess = 'all'` and `role_id`, and compare `role_id` with `permissions.roleId`, the role the
  ceiling and rank checks used (that value can come from the five-minute permission cache). A
  mismatch → `409`, retry. A concurrent downgrade or role change of the caller then can't race the
  write. It serves the same purpose as the org-scope invite's lock on the inviter's membership (F5),
  which is `FOR UPDATE`. `FOR SHARE` is enough here because this transaction never writes the
  caller's row.
- Mount: a new `orgUserRoutes` at `api.route('/orgs', orgUserRoutes)`, beside the other
  `/orgs/:orgId/*` routers (`index.ts:936-950`). The clientAi admin's `GET /orgs/:orgId/users`
  lists Entra portal users under the `/client-ai` prefix (`routes/clientAi/adminOrgs.ts:225`), so
  the paths don't collide. The docs name the two apart.
- **Suspended orgs.** `canAccessOrg` leaves out suspended orgs (F19a), so their members can't be
  managed from these routes until the org is reactivated. That matches every other per-org partner
  route.

**AI tools.** No new tool, and the existing tools don't change. If `list_users` later takes an
org for partner callers, it must call a new `listOrgMembersForPartnerCaller(auth, orgId)` in
`services/userDirectory.ts`, which carries the D1 gate. A tool then never asks for less than the
route, as W18 requires (F2). Writes stay human-only.

### D2 — Routes, permissions and callers (owner question 2)

| Route | Permissions | MFA | Step-up grant |
|---|---|---|---|
| `GET /orgs/:orgId/users` | `users:read` | — (as `GET /users`) | — |
| `POST /orgs/:orgId/users/invite` | `users:invite` | `requireMfa()` | — |
| `POST /orgs/:orgId/users/:userId/resend-invite` | `users:invite` | `requireMfa()` | — |
| `POST /orgs/:orgId/users/:userId/role` | `users:write` | `requireMfa()` | — |
| `DELETE /orgs/:orgId/users/:userId` | `users:delete` | `requireMfa()` | — |
| `POST /orgs/:orgId/users/:userId/mfa/reset` | `users:write` | `requireMfa()` | — |
| `POST /users/:id/move-to-org` | `users:invite` **and** `users:delete` | `requireMfa()` | `user_move_org` |

Middleware order on every new route: `requireScope('partner')` → `requireInteractiveSession()` →
`requireFullPartnerMembership()` → `requirePermission(...)` → `requireMfa()` → `zValidator`.

- **The org-side routes ask for exactly what their `/users` counterparts ask today.** Invite, role
  change, removal, MFA reset and resend all need a permission plus `requireMfa()`, with no step-up
  (`routes/users.ts:1406-1409,1733-1736,2122-2125,2206-2209,2323-2326`). Managing an org member from
  the partner side carries no more risk than managing a partner member.
- **The move gets a step-up grant.** It is a new compound action: it ends a partner identity,
  signs the person out everywhere, and no single call undoes it (D9). It is the same class as
  device move-org (F18). Operation `user_move_org` joins `StepUpOperation` and
  `STEP_UP_OPERATIONS`. `userMoveOrgResourceDigest({ userId, orgId, roleId, siteIds })` canonicalizes
  the ids with `canonicalId` and sorts `siteIds` (`null` for unrestricted). A grant can't then be
  replayed against another user, org, role or site set. With `ENABLE_2FA` off no grant is required,
  as for device move-org, and the audit records `stepUp: 'disabled_2fa'`.
- **Registering the operation takes four places, not two.** Besides `StepUpOperation`
  (`services/mfaStepUpGrant.ts`) and `STEP_UP_OPERATIONS` (`routes/auth/schemas.ts:167`), the
  resource schema `userMoveOrgStepUpResource` joins the `stepUpResource` union
  (`routes/auth/schemas.ts:424`), and `user_move_org` gets an entry in `RESOURCE_BOUND_OPERATIONS`
  (`routes/auth/mfa.ts:1002-1027`), which is what matches a grant request to its resource schema;
  `POST /mfa/step-up` then gains the `userMoveOrgResourceDigest` branch next to the others. The
  schema is `.strict()` and goes ahead of the non-strict members of the union, as the Wisp
  resources do, so a looser member can't match first and strip `roleId` or `siteIds` before the
  digest.
- **The move's permissions are never less than doing it in two steps.** Today the same result
  takes `DELETE /users/:id` (`users:delete`) followed by an org invite (`users:invite`). The
  discussion proposed `users:write` + `users:invite`. `users:delete` is the right pair, because the
  move deletes a partner membership and edits no existing role.
- **Machine principals.** `authMiddleware` already admits only session JWTs (F14), and partner
  service principals have neither the surface nor a `users:*` scope (F15). So `requireInteractiveSession()`
  changes nothing today. It is added as the first gate anyway, as device move-org does. A later
  change to the router's authentication then can't silently admit a machine principal, which
  `requireMfa()` alone would let through with `ENABLE_2FA` off.

### D3 — Role resolution and ceiling (owner question 3)

**New resolver.** `getOrgRoleForPartnerCaller(roleId, { partnerId, orgId })` in
`services/roleAssignment.ts`. It accepts exactly:

- a **global org template**: `scope = 'organization'`, `is_system`, `partner_id IS NULL`,
  `org_id IS NULL` (`Org Admin`, `Org Technician`, `Org Viewer`, `Security Approver`, …);
- a **custom role of the target org**: `scope = 'organization'`, `NOT is_system`, `org_id = orgId`.

It refuses everything else with `400 Invalid role for this scope`: partner-scope roles, another
org's custom roles, and any system row that carries a `partner_id` or `org_id`.

The new routes don't use `getScopedRole`. It accepts any system row of the matching scope (F6).
That is safe today only because RLS hides foreign rows from the request context (F8) and no
org-scope system row bound to a partner exists (F7). The move runs under system context, where RLS
filters nothing, so the check must sit in the code. `getScopedRole` itself stays as it is: its
existing callers rely on it (its own comment says so).

**Ceiling, unchanged.** `validateAssignableRole(c, auth, role)` with the permissions that
`requirePermission` resolved for the caller's partner membership (F10). Concretely:

- A Partner Admin (`*:*`) can assign every org role, `Org Admin` included.
- A custom partner role with `users:invite` can assign an org role only up to its own grants.
  It can't assign `Org Admin` unless it holds every permission `Org Admin` carries.
- Custom org roles with a wildcard are refused. Inherited grants count (#9600).

**Rank on existing members.** `assertCanManageTarget(c, auth, { scope: 'organization', orgId }, target)`.
A partner caller has no `allowedSiteIds`, so the site half is a no-op. The rank half compares the
caller's partner grants with the target's org role (F9).

**UI default.** The invite dialog lists org-scope roles only: the global templates plus the target
org's custom roles. It preselects nothing. The `GET /roles?orgId=` response already contains both
kinds for a focused org, mixed with partner roles that the dialog filters out
(`services/roleDirectory.ts:184-205`).

### D4 — Invite into an organization

`POST /orgs/:orgId/users/invite`. Body: `{ email, name, roleId, siteIds? }`, `.strict()`.
`orgAccess`, `orgIds` and `deviceGroupIds` are rejected with `400`, the last as today (#10315).

1. Gates D1/D2, then the role (D3) and the ceiling.
2. Membership refusals for an email that already has a `users` row in this partner:
   - a `partner_users` row in this partner → `409 PARTNER_MEMBER_USE_MOVE`
     ("This person is already on your team. Use Move to organization."). A second membership would
     never take effect, because login prefers the partner membership (F11);
   - an `organization_users` row in **another** org of this partner, suspended orgs included →
     `409 MEMBER_OF_ANOTHER_ORG`. Login picks one org membership arbitrarily (F11), and
     `users.org_id` holds a single value (F12). This is stricter than the org-scoped invite, which
     this spec doesn't change;
   - a membership in this org → the existing `409 User already exists in this scope`;
   - an email held by another tenant → the existing no-signal `201` (`routes/users.ts:1478-1514`).
   These run **inside** the invite transaction, after the existing `users` row for the email is
   locked `FOR UPDATE`. They read `partner_users` and `organization_users` through a
   system-context read pinned to that `user_id` and to the caller's partner, not through the
   caller's RLS context, which hides memberships in suspended orgs (F19a). Under the row lock, two
   of these invites for the same person (into org A and org B) serialize, and the second sees the
   first's membership. A move of the same person also updates that row (D6), so an invite and a
   move serialize the same way. The memberships are read without locking them: locking them would
   reverse the membership-then-`users` order the move uses (F13a). The legacy org-scoped invite
   doesn't lock the `users` row, so it can still race. That path is unchanged, as §2 says.
3. The existing invite transaction runs with `ScopeContext = { scope: 'organization', orgId }`. Two
   changes: it takes the inviter lock from D1, and the site ceiling comes from a partner-inviter
   branch of `resolveDelegatedSiteIds`:
   `inviter: { kind: 'partner', userId, partnerId }`. A full-partner inviter has no site axis, so
   omitted `siteIds` → `NULL` (unrestricted). Given `siteIds` are validated against the org with the
   same `FOR KEY SHARE` read as today (`services/organizationMembershipDelegation.ts:53-62`).
   `siteIds: []` is refused with `400`: it would create a member who reaches no site, and an
   unrestricted member is written by omitting the field. The org-member branch is unchanged.
4. A new user row gets `partner_id` = the org's partner and `org_id` = the org. This is the existing
   org branch of `resolveInviteTenancy`. The tombstone sweep and resurrection are unchanged.
5. Invite email, permission-cache clear and audit as today (D7).

### D5 — Managing an org's members

The bodies of `POST /users/:id/role`, `DELETE /users/:id`, `POST /users/:id/mfa/reset` and
`POST /users/resend-invite` become functions that take `(c, auth, scopeContext)`. Both routers call
them, so the org-side routes run the same code:

- target lookup with `getScopedMembership(userId, { scope: 'organization', orgId })`, which reads
  the membership row, not `users`;
- `assertCanManageTarget` (D3);
- `assignMembershipRoleForScope`, `removeMembershipForScope` and the MFA-reset composite with its
  membership lock, all unchanged (F13);
- the role resolver as a **parameter**: `/users` passes `getScopedRole`, the org-side routes pass
  `getOrgRoleForPartnerCaller` (D3). Today the role-change and resend bodies call `getScopedRole`
  directly, so that call moves out of them.

**Rank against a partner membership.** An MFA reset strips every factor of the account. A role
change or removal revokes every refresh family. None of them is limited to the org. Partner staff
can also hold an org membership, for example in the MSP's internal org (F12). So when the target
also holds a `partner_users` row in the caller's partner, the org-side routes also run
`assertCanManageTarget` with partner scope against that partner role, and refuse with `403` if it
fails. Without that check, a partner member could reach a higher-ranked colleague through an
org-side route, because the org role is the only one compared.

`GET /orgs/:orgId/users` returns `listScopedUsers({ scope: 'organization', orgId })`, the same rows
an org admin gets from `GET /users`: role, `siteIds`, status, `lastLoginAt` and MFA status
(`services/userDirectory.ts:262-292`).

**Platform admin as target.** The org-side role change, removal, MFA reset and resend refuse with
`403` when the target is a platform admin, before any write, as the move does (D6 refusal 3). A
platform admin can hold an org membership, and these routes would otherwise let a partner member
strip their factors or revoke their sessions through it.

Removing an org's only `Org Admin` is allowed. The partner keeps the means to invite a new one,
which is the point of this work.

### D6 — Move a partner member into an organization (owner question 4)

`POST /users/:id/move-to-org`. Body: `{ orgId, roleId, siteIds?, stepUpGrant? }`, `.strict()`.
Response `200 { userId, orgId, roleId, siteIds }`.

**Pre-checks** run with no writes. Each is a refusal with a stable `code`:

| # | Refusal | Status | Why |
|---|---|---|---|
| 1 | target is the caller | 403 | as self role assignment today |
| 2 | target has no `partner_users` row in the caller's partner | 404 | tenant boundary |
| 3 | target is a platform admin | 403 | the platform-admin bootstrap requires `org_id IS NULL` (F12) |
| 4 | target has a `partner_users` row in **another** partner | 409, no ids | login would keep resolving that partner (F11), so the move would not take effect. The response names no other partner |
| 5 | target's `users.partner_id` ≠ the caller's partner | 409 | the composite FK on `(org_id, partner_id)` (F12) |
| 6 | target has **any** `organization_users` row, the target org and the MSP's internal org included | 409, lists the org ids | login's unordered org pick (F11); the operator removes it first with `DELETE /orgs/:orgId/users/:userId`. Refusal 5 already guarantees every such org belongs to the caller's partner, so the list leaks nothing |
| 7 | target owns an active partner service principal | 409, lists the principals | see "Service principals" below |
| 8 | target's status isn't `active` | 409 | an `invited` member is removed and re-invited into the org (D4); a `disabled` account is out of scope |
| 9 | target has no password and the target org has no enabled SSO provider | 409 | partner SSO refuses accounts with `org_id` set (F19b), so this person would have no way to sign in |
| 10 | rank: `assertCanManageTarget` against the current partner role | 403 | F9 |
| 11 | org not reachable or hidden type | 404 | D1 |
| 12 | role not an org role of this org, or above the caller's ceiling | 400 / 403 | D3 |
| 13 | `ENABLE_2FA` on and no valid grant | 403 `STEP_UP_REQUIRED` | D2; `validateStepUpGrant` before the transaction, one answer for missing, stale and mismatched |

Refusals 4 to 9 read through system context, pinned to the target's `user_id`. The caller's RLS
context would hide memberships in suspended orgs (F19a).

No "last full-access partner admin" refusal (§3.1 item 3). A test pins the invariant: after any
successful move the caller still holds a full-access membership.

**Transaction.** It runs under system context, as `assignMembershipRoleForScope` does: the
target's `users` row and `refresh_token_families` aren't reachable from the request context (F13).

1. **Memberships first.** Lock the caller's and the target's `partner_users` rows in this partner,
   the lower `user_id` first: the target's `FOR UPDATE`, the caller's `FOR SHARE`. That takes two
   statements, because one `SELECT` can't hold two lock strengths.
   - The target's row must still carry the role that was rank-checked, else `409` retry (the
     `ScopedMembershipChangedError` pattern, `routes/users.ts:262-310`).
   - The caller's row is re-read as in D1.
   - *Why this order:* every existing membership writer locks the membership row first and the
     `users` row second, through the permissions-epoch trigger (F13a). Locking `users` first, as
     `lockActorAssurance` does for device moves, would deadlock against a concurrent role change,
     removal, org-access PATCH or admin MFA reset of either person. The holding-area writers are the
     precedent for taking another lock before `lockActorAssurance` (`services/stepUpActorAssurance.ts:15-21`).
2. **Then `users`.** Lock the caller's and the target's `users` rows `ORDER BY id FOR UPDATE`.
   Evaluate the actor half with the same predicate as `lockActorAssurance`: actor active, live
   epochs equal to the binding and the token. That predicate is extracted into a pure function both
   callers use. Then consume the grant. Either check failing rolls back with `403`. A self-service
   factor reset locks only its own `users` row, so it can't form a cycle with this order.
3. Re-check refusals 4 to 9 under these locks, through system context.
4. `organizations` row of the target org `FOR SHARE`, still active or trial. Org merge takes both
   orgs `FOR UPDATE` (`services/orgMerge.ts:393`) and archive updates the row
   (`services/orgArchive.ts:227`), so both serialize with the move.
5. If `siteIds` are given: the `FOR KEY SHARE` site check (D4 step 3). `[]` is refused, as in D4.
6. `INSERT organization_users (org_id, user_id, role_id, site_ids, device_group_ids = NULL)`.
7. `DELETE partner_users` for this partner and user.
8. `UPDATE users SET org_id = :orgId` together with `advanceUserEpochs(tx, userId, { auth: true })`.
   `mfa` isn't advanced: the person keeps their factors. The destination org's MFA policy applies
   at the next sign-in through the existing `428` enrollment gate.
9. `revokeAllRefreshFamilies(tx, userId, 'moved-to-org')`.
10. **Human API keys.** `UPDATE api_keys SET status = 'revoked' WHERE created_by = :userId AND
    principal_type = 'human' AND status <> 'revoked' AND org_id IN (SELECT id FROM organizations
    WHERE partner_id = :callerPartnerId) RETURNING id, org_id, name, key_prefix`: every org of the
    caller's partner, the target org and suspended orgs included. The partner bound is explicit
    because the transaction runs in system context. A key on another partner's org is left alone and
    answers `401` after the move: its creator has no membership there (refusals 4 and 6, F17).
    Service-principal keys aren't touched (refusal 7 covers their principals). The returned rows
    feed the audit after commit (D7). `revokeApiKey` isn't used here: it writes its
    audit row through `createAuditLogAsync`, which commits outside the transaction, so a move that rolls back would leave rows for revocations that never happened.

A deadlock error (`40P01`) that gets through anyway maps to `409` retry, not `500`.

Not done, unlike removal (F13): no pending email change is cancelled, and no account is
neutralized or swept of pending factor artifacts. Removal does those because the account may
become orphaned, and after a move it never is. A pending email change belongs to the person, not to
the membership, so it survives the move.

**After commit:**
- `runPostCommitCleanup(userId)` (Redis token cutoff, permission-cache clear, OAuth artifact
  revocation) and `terminateUserRemoteSessions(userId)`, as membership removal does (F13). The
  cleanup result goes into the audit details.
- **Ticket assignees.** For each open ticket outside the target org assigned to the person,
  `revalidateTicketAssignee`, as org merge and device move-org do (F19c). A partner technician
  usually holds assignments across orgs that the moved person can no longer reach. The exact call
  shape (inside the transaction or after it) is settled in PR B.

**What happens to each credential and grant:**

| Item | Outcome |
|---|---|
| Access JWTs | dead: the `auth_epoch` bump plus the Redis cutoff |
| Refresh families | revoked durably in the transaction (`moved-to-org`) |
| MCP OAuth grants and tokens | revoked by `runPostCommitCleanup`. The epoch bump also fails `assertLiveOAuthUser` at admission, so a failed post-commit sweep still leaves no usable bearer (`routes/users.ts:2072-2088`) |
| Outstanding step-up grants | dead: they are bound to `auth_epoch` (F18) |
| Live remote sessions | torn down after commit. If teardown fails, the epoch-driven lease recheck stays the backstop and it is logged, as for removal |
| Password, factors, passkeys, avatar, preferences | kept: same `users` row. The person signs in with the same password or passkey and lands in the org. Refusal 9 covers SSO-only accounts |
| Human API keys they created | revoked, on every org of the caller's partner, in the transaction (step 10). The key's `status` is read on every request (`middleware/apiKeyAuth.ts:156-179`), so each answers `401` from the commit on. Keeping the keys the new org role still backs (F17) was rejected: those keys were minted by partner staff, the target org's admins never approved them, and the person can mint new ones as an org member if the new role allows it. The move dialog lists the keys with their orgs and says they will be revoked (D8) |
| Partner service principals they own | blocked by refusal 7 |

**Service principals.** After a move, the owner check of #11815 fails for every principal the
person owns, because the owner is no longer a partner member (F16). Every key then answers `401`,
and nobody can issue or rotate a key, re-enable the principal or widen it, because all of that is
owner-only. Letting the move through would cut off a partner integration with no warning. So the
move is refused while the target owns an **active** principal, and the response lists them.

The remedy today is for any full-partner admin to **disable** the principal (F16). There is no
delete or ownership-transfer route, so a disabled principal owned by someone who has left the
partner can never be re-enabled. The dialog says that plainly. An ownership-transfer route would
let the operator keep the integration, but it is a separate change with its own authority
questions, outside this spec.

Refusal 7 is a guard against an unannounced outage, not an invariant. `DELETE /users/:id` already
leaves a removed member's principals ownerless today, with no refusal.

*Residual race:* the target could create a principal in their own session between the re-check and
the commit. That principal would then be denied (`401`) from its first request. It fails closed and
grants no access. This spec accepts that and lists it in §10.

**`users.org_id` already pointing at the MSP's internal org.** The schema allows it for partner
staff (F12).

- **With** an `organization_users` row in the internal org: refusal 6. The operator removes that
  membership first. If the internal org is the destination, they remove it and then move into it.
- **Without** a row: the move overwrites `org_id` with the target org, and the audit records the
  previous value. Such an account already fails the partner SSO mint gate and partner-staff inbound
  email (F12), so the overwrite repairs a half-state rather than creating one.

**After the move, the account is an invited org member.** It has the same shape as an accepted
org invite: `users.org_id` = the target org, one `organization_users` row, no `partner_users` row.
Every later lifecycle event treats it that way:

- **Org delete.** Org erasure deletes the account with the org. `detachSharedIdentitiesFromOrg`
  keeps only users who still hold a `partner_users` row of the same partner, and a moved account
  has none (`services/tenantCascade.ts:1786-1868`).
- **Org merge.** The `users` row is repointed to the surviving org, and its membership is merged
  into any membership it already has there (`services/orgMergeRegistry.ts:815,844-845`;
  `services/orgMergeCustomExecutors.ts:1440-1546`).
- **Partner offboarding.** Token revocation reaches it through its `organization_users` row, like
  any member of the partner's orgs (`services/tenantLifecycle.ts:445-495`).

**Portal and SSO after the move.**

- **A portal account with the same email** is unaffected. `portal_users` is a separate identity
  with its own credentials and no unique email, and no invite, login or SSO path matches the two
  tables by email (`db/schema/portal.ts:133-149`). The person keeps both and signs in to each
  separately.
- **An org that enforces SSO** (`sso_providers.enforce_sso`). Password policy follows the
  resolved scope, and with no `partner_users` row the account resolves to the target org, so
  password sign-in, password change and reset are refused there (`routes/auth/ssoPolicy.ts:23-59`;
  `routes/auth/login.ts:444-449`; `routes/auth/password.ts:330`;
  `services/passwordResetEligibility.ts:173-182`). The org's SSO callback finds the account through its
  `organization_users` row and starts the link-on-first-login ceremony when it has a password, or
  links it directly when it has none (`routes/sso.ts:3457-3580`). So the person signs in through
  the org's provider from then on. The move dialog says so when the target org enforces SSO.

### D7 — Audit (owner question 5)

| Route | Action | Recorded under | Details added |
|---|---|---|---|
| org invite | `user.invite` (existing) | `org_id` = target org | `actorScope: 'partner'`, `siteIds` |
| org resend | `user.invite.resend` (existing) | `org_id` = target org | `actorScope: 'partner'` |
| org role change | `user.role.assign` (existing) | `org_id` = target org | `actorScope: 'partner'`, `previousRoleId`, `previousRoleName` |
| org removal | `user.remove` (existing) | `org_id` = target org | `actorScope: 'partner'` |
| org MFA reset | `user.mfa_reset` (existing) | `org_id` = target org | `actorScope: 'partner'` |
| move, source | `user.move_to_org.source` (new) | `org_id` NULL, `partner_id` = caller's partner | the common details and the partner-internal ones, below |
| move, target | `user.move_to_org.target` (new) | `org_id` = target org | the common details and `revokedApiKeyCount`, below |

- **The org-side routes reuse the existing action names.** The effect on the org is the same as
  when an org admin does it. Readers and filters keyed on these names keep working, and
  `actorScope` says a partner member did it. The customer's own Org Admins (with `audit:read`) see
  these rows in their org's log. That is intended: the customer sees the MSP's identity changes in
  their org.
- **The move writes two rows**, one per axis, as device move-org does (F20). A row lives on one
  axis only (F19). The partner's log shows a member leaving and the org's log shows a member
  arriving. Details on both rows: `moveId` (uuid), `orgId`, `roleId`/`roleName`, `siteIds`,
  `stepUp: 'grant' | 'disabled_2fa'`, and the cleanup result (`redisOk`, `oauthOk`,
  `teardownFailed`).
- **Partner-internal details stay on the partner-axis row.** `previousPartnerRoleId`/`Name`,
  `previousOrgAccess`, `previousOrgIds`, `previousUsersOrgId` and the revoked API keys of every org
  of the partner (`id`, `orgId`, `keyPrefix`) go on the source row only. The target org's admins read the
  target row (`audit:read`), and those fields would show them the ids of the partner's other
  customers. The target row carries only `revokedApiKeyCount` for keys on the target org.
- **Revoked API keys** also get one `api_key.revoke` row each, on the key's own org, written after
  commit, with `reason: 'moved-to-org'` and `moveId`. That is the row an org admin already sees
  when a key of theirs is revoked. It names no other org.
- **The source row goes through `writeUserAudit`** like any other partner-axis row. Since #12995
  it stamps the caller's `partnerId` on a row with no `orgId` (F19), so the source row needs no
  special handling.
- **Refused moves write one partner-axis row**, `user.move_to_org.refused`: the target `userId`,
  the `orgId` as requested, the refusal `code`, and whether it came from the pre-checks or the
  locked re-check. It is written through `createAuditLogAsync` after the rollback, so it survives
  it. No org-axis row: nothing changed in the org, and the requested `orgId` may not be one the
  caller reaches (refusal 11). A request that carries no `stepUpGrant` and gets refusal 13 writes
  no row: that is the normal first step of a move with a second factor, not a refused move. A grant that is sent and
  refused (stale, mismatched or already used) does write one. Refusals in the auth layer (session, permission, gate) stay as
  today, with no row. Refusals on the org-side routes write no row, matching their `/users`
  counterparts.

### D8 — Web

- **Organization record page** (`apps/web/src/components/organizations/record/OrganizationRecordPage`):
  a **Users** tab with the D5 list and the invite, role change, remove, MFA reset and resend
  actions. It is shown only to full-partner members with `users:read`, so a `selected` member sees
  no tab, not a `403`.
- **Invite dialog** opened from the tab: org roles only (D3), optional site restriction.
- **Partner Users page** (`apps/web/src/components/settings/UsersPage.tsx`): a row action
  **Move to organization…**. The dialog picks the org, role and sites, then lists any blockers from
  refusals 4 to 9 with a link to resolve each. It lists the person's API keys on orgs of the
  caller's partner (the same bound as step 10), with name, prefix and org, under a warning that all
  of them will be revoked by the move, and the confirm button names the count. It never shows a key
  or org of another partner. It warns that the person will be signed out everywhere and will sign
  in to the org with the same password or passkey, or, when the target org enforces SSO, through
  the org's provider (D6). It runs the step-up modal the device move dialog already uses.
- E2E with `data-testid` only.

### D9 — Reverse move: deferred

Moving an org member onto the partner team mirrors the transaction but needs its own answers: the
`orgAccess`/`orgIds` to grant, a partner-role ceiling, and what happens to the org when it loses its
only Org Admin. Nobody has asked for it. It can't be done in two steps today without loss, because
removing the last membership neutralizes the account (`services/userNeutralization.ts`). Deferred
until someone needs it.

## 5. Lock order

The rule every writer follows: **membership rows before `users` rows**, because the
permissions-epoch trigger updates `users` after each membership write (F13a).

- **Invite (D4):** caller `partner_users` `FOR SHARE` → the invitee's existing `users` row
  `FOR UPDATE` (no lock when the row is created) → unlocked system-context membership reads → sites
  `FOR KEY SHARE` → `organization_users` insert (its trigger updates the invitee row, already
  held). It takes no lock on the invitee's memberships, so it can't invert the move's order.
- **Move (D6):** both `partner_users` rows (ordered by `user_id`) → both `users` rows (ascending
  id) → `organizations` `FOR SHARE` → sites `FOR KEY SHARE` → `organization_users` insert →
  `partner_users` delete → `users` update (rows already held) → `refresh_token_families` →
  `api_keys` (the person's human keys, updated by `created_by`).
- **Role change / removal / MFA reset from the org side:** unchanged from today (F13, F13a).

## 6. Tests

API unit (`routes/orgUsers.test.ts`, `routes/users.moveToOrg.test.ts`, `services/roleAssignment.test.ts`):

- Each new route: a `selected` and a `none` partner member get `403`. An org-scoped token and a
  system token get `403`. A non-session principal gets `403` before any lookup. A missing
  permission gets `403`.
- Org not reachable, hidden type, or another partner's org: `404`, with no writes.
- `getOrgRoleForPartnerCaller`: accepts the global templates and the target org's custom roles.
  Refuses partner roles, another org's custom role, and a system row with `partner_id` or `org_id`
  set (the fixture creates one directly).
- Ceiling: a narrow custom partner role can't assign `Org Admin`. A Partner Admin can.
- Invite refusals: `PARTNER_MEMBER_USE_MOVE`, `MEMBER_OF_ANOTHER_ORG` (including a membership in a
  suspended org), the existing same-scope `409`, the foreign-tenant no-signal `201`. `siteIds`
  outside the org and `siteIds: []` give `400`. Omitted `siteIds` are stored as `NULL`.
- Org-side role change, removal and MFA reset: refused when the target also holds a partner
  membership whose role outranks the caller (D5). Role change, removal, MFA reset and resend:
  refused with `403` when the target is a platform admin, with no writes.
- The shared handler functions: `/users` still resolves roles with `getScopedRole`, the org-side
  routes with `getOrgRoleForPartnerCaller`.
- The D1 caller re-check: a caller whose `role_id` changed after the permission read gets `409`.
- Move: each refusal 1 to 13 writes nothing (no membership change, no epoch bump, no family
  or API key revoke) and records one `user.move_to_org.refused` row with its code, on the partner
  axis only, except refusal 13 for a request with no grant, which records none. A refusal from the
  locked re-check does the same. A valid move gives the exact row state, `auth_epoch` + 1, families revoked with
  `moved-to-org`, `runPostCommitCleanup`, teardown and the ticket-assignee re-check called after
  commit. A racing consume of the
  same grant gives `403` with no writes. With `ENABLE_2FA` off the move needs no grant and records
  `stepUp: 'disabled_2fa'`.
- Move invariant: after a successful move the caller still has a full-access membership.
- Audit: action names, axes (`org_id`/`partner_id`), and details for every route. The two move
  rows share `moveId`. The target row carries none of the partner-internal fields (D7). Each
  revoked key has one `api_key.revoke` row on its own org.

Integration (real Postgres, `--maxWorkers 1` locally):

- RLS: a partner caller can't list or manage members of another partner's org. The roles query
  can't surface another partner's rows.
- Lock order. The move runs concurrently with each existing writer on the target and on the
  caller: role change, removal, org-access PATCH and admin MFA reset (F13a). It also runs against
  a second move with the roles swapped (A moves B while B moves A, with A < B and A > B), and
  against a D4 invite of the same person. Each pair ends with one commit and one clean refusal or
  success, with no `40P01` and no `500`.
- Two D4 invites of the same existing person into two orgs: one succeeds, the other gets
  `MEMBER_OF_ANOTHER_ORG`.
- Login after a move resolves the org membership. The old refresh token is refused. Every human
  API key the person created, on the target org and on the partner's other orgs, answers `401`; a
  service-principal key of the partner is untouched. A key of the same creator on another partner's
  org keeps its row unchanged, gets no `api_key.revoke` row and isn't in the list the dialog shows.
  A move that rolls back after step 10 leaves every key active.
- `users.org_id` = internal org with no membership: overwritten. With a membership: refusal 6.

Web: the tab's visibility per access level, the dialog's role filter, the move dialog's blockers
and the step-up flow (E2E).

## 7. Rollout

Three PRs, each two-way (no migration):

- **A** — API for D1 to D5: the gate middleware, `getOrgRoleForPartnerCaller`, the partner-inviter
  branch of `resolveDelegatedSiteIds`, the shared handler functions, the `/orgs/:orgId/users`
  routes, unit and integration tests.
- **B** — D6 move and the `user_move_org` step-up operation, with tests.
- **C** — D8 web and E2E.

Docs: `apps/docs` user-management pages gain "Invite someone into an organization" and "Move a
team member into an organization", shipped in the same PRs as the behaviour.

## 8. Risks

- **A partner Admin can now create the most privileged account in a customer org.** That was
  already true through the database and through SSO JIT with a `defaultRoleId`. The routes add the
  audit trail, the ceiling and the revocations that the database path skipped.
- **Strictness of the D4 and D6 refusals.** They turn today's silent no-ops (a dual membership that
  never takes effect) into explicit `409`s. A deployment that relied on dual membership on purpose
  would see a refusal instead. That is visible and recoverable.
- **The move's audit rows are written after commit.** A crash between the commit and those writes
  leaves a completed move, with its keys revoked, and no audit row for it. `createAuditLogAsync`
  commits outside the move's transaction, so calling it before the commit would leave false rows on
  a rollback (D6 step 10). This is the same window as
  today's role change (`writeUserAudit` after `assignMembershipRoleForScope`).

## 9. Alternatives considered

- **Optional `targetOrgId` on `POST /users/invite`.** Rejected. It mixes two scopes in one handler,
  and the partner invite's `orgAccess` rules would need an exception path.
- **Accepting `selected` + `canAccessOrg` (D1).** Rejected for now; see D1.
- **Letting the move through while the target owns service principals (D6).** Rejected. It causes a
  silent integration outage and leaves an orphaned principal.
- **Keeping the human API keys the new org role still backs (D6).** Rejected. The target org's
  admins never approved keys minted by partner staff, and §10 could not settle whether they can
  even see them. Revoking all of them is predictable, and the dialog says so beforehand.
- **Removing the target's other org memberships inside the move (D6).** Rejected. It hides a
  destructive side effect inside a "move", and the operator can do it explicitly first.

## 10. Not verified

- How pending action intents requested by the person on the partner axis behave after the move. As
  read, release revalidates the requester and refuses on a partner-axis mismatch
  (`services/actionIntents/actorContext.ts:420-432`), so they should fail closed. Not traced end to
  end.
- Other partner-axis items keyed by the person's id or email that outlive the move besides ticket
  assignments: alert and report recipients, notification routing. Not inventoried. The ticket
  re-check in D6 is the one carried over from org merge and device move-org.
- Refusal 9 (no password and no org SSO) comes from reading the partner SSO gate (F19b). The SSO
  provider lookup for an org, and whether password reset is open to such an account, are settled
  in PR B.
- The principal-creation race in D6 (fails closed, as stated).
- The same race for human API keys. Key creation reads the creator's epochs without a lock
  (`routes/apiKeys.ts:473-487`), so a key inserted after step 10's update, from a read made before
  step 8, isn't revoked by the move. F17 doesn't check `auth_epoch`, so the key then works only
  where the new org role backs every scope of it. PR B decides whether creation takes a lock on the
  creator's `users` row.
- Whether existing deployments hold org-scope system rows bound to a partner, created by code that
  no longer exists. No code on main creates them (F7). D3 refuses them either way.
- Whether any partner audit reader recovers attribution for the NULL/NULL partner-axis rows written
  before #12995, for example by the actor (F19). The move's rows are written after that fix, so
  this design doesn't depend on it.
- The web component paths in D8 were located, not read.

## 11. Owner decisions

| # | Decision | Recommendation |
|---|---|---|
| O1 | Gate for the new routes | Full partner access only (`orgAccess: 'all'`), D1 |
| O2 | AI tools | None now; any later org-member read tool goes through a gated `*ForCaller` function, D1 |
| O3 | Step-up | Only on the move; org-side routes match their `/users` counterparts, D2 |
| O4 | Move permissions | `users:invite` + `users:delete`, D2 |
| O5 | Move while the target owns active service principals | Refuse and list them, D6 |
| O6 | Move while the target has any org membership | Refuse and list them, D6 |
| O7 | Org invite of an email that belongs to another org of the partner | Refuse with `409`, D4 |
| O8 | Audit | Reuse the existing action names with `actorScope`; the move writes source and target rows, partner-internal fields on the source row only; refused moves write a partner-axis row, D7 |
| O9 | Reverse move | Deferred, D9 |
| O10 | `writeUserAudit` partner attribution for today's partner-axis rows | Done in #12995; nothing left for this design, D7 |
| O11 | Org-side routes on a target who also holds a partner membership | Rank-check against the partner role as well, D5 |
| O12 | Move of an account with no password and no SSO in the target org | Refuse, D6 refusal 9 |
| O13 | Service principals owned by the person | Disable as the remedy (permanent); ownership transfer is a separate change, D6 |
| O14 | Human API keys the person created | Revoke all of them in the move, on every org of the caller's partner, with a warning in the dialog (owner decision, 2026-12-01), D6, D8 |
| O15 | Org-side writes on a platform-admin target | Refuse with `403`, D5 |
