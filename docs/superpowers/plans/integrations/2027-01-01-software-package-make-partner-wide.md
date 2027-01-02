# Make a software package partner-wide (#15261)

Status: plan. The build follows in a separate change.

## Goal

Move a package owned by one organization to its partner. It is the same row with a
new owner, so versions, installers, install methods and deployment history stay.

Agreed on the issue: requires the right to manage partner-wide items, asks for
confirmation, and is blocked when a partner-wide package has the same name.

Out of scope: partner-wide back to one organization.

## Decision: organization-scope users

**The original organization's own users lose the package, and the confirmation
says so.** Organization-scope sessions do not list custom partner-wide packages
(`nullOrgCatalogBranches` in `services/softwareCatalogOps.ts`), and the
`software_versions` read policies give them no access to those versions. A
converted package therefore behaves like one created partner-wide. Their
deployment rows keep their `org_id`, but retry reads the version in the request
context and would likely answer not found.

Letting organization sessions read their partner's custom packages is an RLS and
list change larger than this feature, so it is not part of it.

## API

`POST /software/catalog/:id/make-partner-wide`, separate from `PATCH`, which does
not change ownership.

Gates: partner or system scope, software write, MFA,
`canManagePartnerWidePolicies`, and access to the package's organization.

Proposed extra gate: if any version has `installScriptsEnabled`, also require
`devices.execute`, because the change makes those scripts dispatchable to every
organization of the partner.

Refused:

| Case | Answer |
|---|---|
| Built-in or integration package | 403 |
| Already partner-wide | 409 |
| Archived or not visible | 404 |
| Same name on a partner-wide package | 409, naming that package |
| Active upload session on the package | 409 |

In one transaction:

1. Lock the catalog row `FOR UPDATE` (the delete path's order).
2. Refuse active upload sessions. A session is booked to the old owner, and
   completion looks the package up by that owner, so it would fail.
3. Take a partner-level advisory lock, then check the name (trimmed, ignoring case)
   against live partner-owned packages. There is no unique index on the name.
4. Set `org_id = NULL`, `partner_id` = the organization's partner.
5. Repoint `automation_resource_bindings` for this package. Each binding stores the
   owner it expects, and the automation refuses to run on a mismatch.
6. Audit `software.catalog.make_partner_wide` with the previous `org_id`.

The lock in step 3 does not cover a partner-wide package created or renamed at the
same moment. Closing that means taking the same lock on those two paths.

## What should not need a change

Read from the code, not yet run:

- No migration. The catalog update policy checks org access on the old row and
  partner access on the new one, and child tables follow the parent.
- Installers stay under their old `software/<orgId>/...` keys. Downloads use the
  stored key, and erasure collects keys through catalog ownership, so deleting the
  original organization would no longer remove this package.
- Policy remediation and the compliance worker already accept a partner-wide
  package for an organization of that partner.

Not checked: tenant variables in install arguments that only the original
organization defines, and every web view that looks up a package name for an
organization-scope user.

## Web

A **Make partner-wide** button beside Edit in the package details, shown only for
organization-owned custom packages to users who can manage partner-wide items. The
confirmation says it will be available to deploy to every organization, that
sign-ins belonging to one organization will no longer see it, and that it cannot
be undone from the dashboard. Send it through `runAction`.

## Tests

- Route: each refusal in the table, the permission gates, the audit entry.
- Integration (real RLS): the owner changes; another organization of the partner can
  deploy; another partner sees nothing; an organization-scope session no longer lists
  the package; old deployments still list and dispatch.
- Web: button visibility and confirmation.
