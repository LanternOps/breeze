# Documentation tab — Weavestream in Breeze Integrations

**Status: Phases 1 and 2 shipped** (connection + client mapping, then read-only
browse). Phase 3 (driver sync) and Phase 4 (reveal/copy audit) are follow-ons.

## Where it lives

- **UI:** `Integrations → Documentation`, in the left nav under `Backup`.
  Deep links: `#documentation`, `#documentation-files`,
  `#documentation-security`, `#documentation-backup`,
  `#documentation-passwords`, `#documentation-kbs`.
- **Component:** `apps/web/src/components/integrations/DocumentationIntegration.tsx`
  (rendered by `IntegrationsPage` for the `documentation` top-level tab).
- **API:** `apps/api/src/routes/documentation.ts`, mounted at
  `/api/v1/documentation`.
- **Data:** `documentation_integrations` (one row per partner) and
  `documentation_company_mappings` (one row per Weavestream company),
  migration `2027-03-03-130000-documentation-weavestream.sql`.
  Both tables are partner-axis (RLS shape 3, forced RLS via
  `breeze_has_partner_access`).
- **Client:** `apps/api/src/services/documentationClient.ts`.

## The idea

Control from Breeze; Weavestream is the store. This tab is a Breeze-side
control surface over the documentation that lives in Weavestream
(`docs.dove.services` in the DoveIT deployment — the system that replaced
Hudu). It is modeled on the native CIPP and Pax8 integrations: connect once
at partner level, map each Breeze client (organization) to one Weavestream
company, then browse through the mapping.

The tenancy shape is **partner-wide, not per-org**: one connection per
partner, and the client mapper is the thing that ties clients to companies.
Connection and mapping writes are gated by `canManagePartnerWidePolicies`
and require `ORGS_WRITE` + MFA, like the other partner-wide config surfaces.

## Phase 1 — connection + client mapping

1. **Connection card.** Enter the Weavestream base URL and API key. The key
   is stored encrypted (`api_key_encrypted`, in
   `encryptedColumnRegistry`, bound to the general application key) and
   never returned by the API — `GET /documentation/connection` reports
   `hasApiKey: true` only. Changing the base URL requires re-entering the
   key (the stored key was minted for the old origin).
2. **Test connection** (`POST /documentation/connection/test`) lists
   companies through the API key and records `lastTestedAt` /
   `lastTestStatus` / `lastTestError` on the connection row.
3. **Client mapping.** `GET /documentation/companies` returns the current
   mappings plus the partner's active customer orgs; `PUT /documentation/mappings`
   writes one mapping per company. A mapping is keyed by
   `(integration_id, weavestream_company_id)` and a mapped org is unique per
   connection (`UNIQUE (integration_id, org_id) WHERE org_id IS NOT NULL`).
   Companies discovered through `GET /documentation/companies/discover`
   (proxied from Weavestream) fill the picker; a manual company ID is the
   fallback when the list is not available yet.
   An org with `org_id` null is discovered but unassigned; `ignored: true`
   takes a company out of browsing without deleting the mapping.

## Phase 2 — read-only browse

Five sections, one per nav entry:

| Breeze section | Weavestream path segment |
| --- | --- |
| Files | `files` |
| Security | `security` |
| Backup | `backup` |
| Passwords | `passwords` |
| KBs | `knowledge-base` |

`GET /documentation/browse/:section?orgId=<breeze-org-id>` resolves the
org's mapped Weavestream company (404 if unmapped or ignored), then proxies
a read-only request server-side, so the API key never reaches the browser.
The upstream contract is:

```
GET {baseUrl}/api/v1/companies/{companyId}/{section}
Authorization: Bearer <api key>
```

Responses may be a bare array or an envelope with `items`, `data`,
`results`, or `companies`. For `passwords`, list responses are
metadata-only by contract: values are never returned in a list, and the
server strips any secret-looking field (`value`, `password`, `secret`,
`token`, `encrypted_value`, ...) before responding, as a second guard.

## Phase 3 — driver sync (planned)

Write Breeze-side changes back into Weavestream through a driver (e.g.
new/edited files, security notes, backup records, KB articles), instead of
the read-only proxy of Phase 2. The connection and mapping from Phase 1
are the driver context; no new mapping table is needed.

## Phase 4 — reveal / copy audit (planned)

Reveal/copy for password values, with an audit record of who revealed or
copied what, when. This is the only place a password value should leave
the store, and it must be audited — lists stay metadata-only.

## Related work

The Weavestream reconstruction sync design
(`docs/superpowers/specs/integrations/2026-07-13-weavestream-reconstruction-sync-design.md`)
is a different cut: Breeze pushing a read-only partner-API view of its own
data *into* Weavestream, with Weavestream as the system of record for
documentation. This tab is the Breeze-side browse surface over that store;
the two meet at the partner API.
