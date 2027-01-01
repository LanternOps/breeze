import { Hono, type Context, type Next } from 'hono';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  PATCH_PROVIDERS,
  providerPackageIdSchema,
  providerVersionSchema,
  type HoldReasonCode,
  type PatchProvider,
} from '@breeze/shared';
import { zValidator } from '../../lib/validation';
import { requireMfa, requirePermission, requireScope, type AuthContext } from '../../middleware/auth';
import { db, runAfterDbContextCommit } from '../../db';
import { readOwnPartnerAxisRows } from '../../db/partnerAxisRead';
import { PERMISSIONS } from '../../services/permissions';
import { writeRouteAudit } from '../../services/auditEvents';
import { schedulePatchComplianceMarks } from '../../services/patchCompliance/marks';
import { publishVersionHoldEvent } from '../../services/patchHolds/events';
import {
  canManagePartnerWidePolicies,
  PARTNER_WIDE_WRITE_DENIED_MESSAGE,
} from '../../services/partnerWideAccess';
import { resolvePartnerIdForOrg } from './helpers';

/**
 * Third-party patch version holds (#14129, plan W3a Task 7; spec §8.2).
 *
 * `patch_version_holds` is partner-axis: a hold applies to every org under the partner, unless it is
 * an automatic one limited to the org whose devices evidenced it (`limited_to_org_id`), which only a
 * caller with access to that org is shown. Holding a version here always means every org. Anyone who
 * can see a device's patches sees that a version is held, its reason and expiry. The device counts
 * span the whole partner, and a manual hold's note and author are a technician's, so those four keys
 * go only to a caller with partner-wide access — the same predicate that gates writing a hold.
 *
 * The list also carries instance advisories (#14135, spec §9 and §11): an `active`, unexpired
 * advisory the partner has not released, only for a package already in the caller's own fleet
 * (`device_patches`, read under the caller's own RLS context, so an org-limited caller never gets
 * more than a partner-wide one). An advisory row carries exactly `provider, packageId, name,
 * version, origin, severity, expiresAt`: no counts, no failure class, no ids, nothing about which
 * partners contributed. No endpoint looks up an arbitrary package.
 */
export const holdsRoutes = new Hono();

/** Most rows one list returns. A partner holding more versions than this has a different problem. */
export const HELD_VERSIONS_LIST_LIMIT = 500;

export const heldVersionsQuerySchema = z.object({
  partnerId: z.string().guid().optional(),
});

export const heldVersionBodySchema = z
  .object({
    provider: z.enum(PATCH_PROVIDERS),
    packageId: providerPackageIdSchema,
    version: providerVersionSchema,
    state: z.enum(['held', 'released']),
    /** Only stored on a hold; a release leaves the existing note as it is. */
    note: z.string().max(200).optional(),
  })
  .strict();

const requirePartnerWideHoldAccess = async (c: Context, next: Next) => {
  if (!canManagePartnerWidePolicies(c.get('auth') as AuthContext)) {
    return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
  }
  return next();
};

type PartnerResolution = { partnerId: string } | { error: string; status: 400 | 403 };

/**
 * The partner whose holds the caller reads or writes, always server-derived:
 * - organization scope: the org's own partner (pinned on the org session token; resolved from the
 *   org when a context carries none);
 * - partner scope: the caller's partner;
 * - system scope: `?partnerId=`, else the caller's own partner, else 400.
 * A requested partner that is not the caller's own is refused outside system scope.
 */
async function resolveHoldsPartnerId(auth: AuthContext, requested: string | undefined): Promise<PartnerResolution> {
  let own: string | null = auth.partnerId ?? null;
  if (auth.scope === 'organization' && !own && auth.orgId) {
    own = await resolvePartnerIdForOrg(auth.orgId);
  }
  if (auth.scope === 'system') {
    const partnerId = requested ?? own;
    return partnerId ? { partnerId } : { error: 'partnerId is required', status: 400 };
  }
  if (!own) return { error: 'No partner is associated with this account', status: 403 };
  if (requested && requested !== own) return { error: 'Access denied to this partner', status: 403 };
  return { partnerId: own };
}

type HeldVersionRow = {
  id: string;
  source: PatchProvider;
  package_id: string;
  version: string;
  reason_code: HoldReasonCode;
  origin: 'auto' | 'manual';
  expires_at: Date | string | null;
  damaged_devices: number;
  failed_devices: number;
  note: string | null;
  created_by: string | null;
  held_by_name: string | null;
  name: string | null;
  cve_ids: string[] | null;
  limited_to_org_id: string | null;
  limited_to_org_name: string | null;
};

type HoldWriteRow = {
  id: string;
  source: PatchProvider;
  package_id: string;
  version: string;
  state: 'held' | 'released';
  origin: 'auto' | 'manual';
  reason_code: HoldReasonCode;
  note: string | null;
  damaged_devices: number;
  failed_devices: number;
  created_by: string | null;
  released_by: string | null;
  released_at: Date | string | null;
  expires_at: Date | string | null;
  updated_at: Date | string | null;
  inserted: boolean;
};

function isoOrNull(value: Date | string | null | undefined): string | null {
  if (value == null) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function dateOrNull(value: Date | string | null | undefined): Date | null {
  const iso = isoOrNull(value);
  return iso ? new Date(iso) : null;
}

function toHeldVersion(row: HeldVersionRow, partnerWide: boolean) {
  const base = {
    id: row.id,
    provider: row.source,
    packageId: row.package_id,
    version: row.version,
    name: row.name ?? null,
    reasonCode: row.reason_code,
    origin: row.origin,
    expiresAt: isoOrNull(row.expires_at),
    fixesCves: Array.isArray(row.cve_ids) ? row.cve_ids : [],
    limitedToOrg: row.limited_to_org_id ? { id: row.limited_to_org_id, name: row.limited_to_org_name ?? null } : null,
  };
  // Omitted, not nulled or zeroed, for a caller limited to some of the partner's organizations.
  if (!partnerWide) return base;
  return {
    ...base,
    damagedDevices: Number(row.damaged_devices ?? 0),
    failedDevices: Number(row.failed_devices ?? 0),
    note: row.note ?? null,
    heldBy: row.created_by ? { id: row.created_by, name: row.held_by_name ?? null } : null,
  };
}

function toHoldWriteResponse(row: HoldWriteRow) {
  return {
    id: row.id,
    provider: row.source,
    packageId: row.package_id,
    version: row.version,
    state: row.state,
    origin: row.origin,
    reasonCode: row.reason_code,
    note: row.note ?? null,
    damagedDevices: Number(row.damaged_devices ?? 0),
    failedDevices: Number(row.failed_devices ?? 0),
    createdBy: row.created_by ?? null,
    releasedBy: row.released_by ?? null,
    releasedAt: isoOrNull(row.released_at),
    expiresAt: isoOrNull(row.expires_at),
    updatedAt: isoOrNull(row.updated_at),
  };
}

/**
 * One bounded read. The display name and CVE lists are looked up once for the whole (limited) set
 * of held packages rather than per row; both matches are case-insensitive because winget ids are.
 */
function selectHeldVersions(partnerId: string, accessibleOrgIds: string[] | null) {
  // A hold limited to one org is shown only to a caller who reaches it (null = every org).
  const reach = accessibleOrgIds === null
    ? sql`TRUE`
    : !accessibleOrgIds?.length
      ? sql`h.limited_to_org_id IS NULL`
      : sql`(h.limited_to_org_id IS NULL OR h.limited_to_org_id IN (${sql.join(accessibleOrgIds.map((id) => sql`${id}::uuid`), sql`, `)}))`;
  return db.execute<HeldVersionRow>(sql`
    WITH h AS (
      SELECT h.id, h.source, h.package_id, h.version, h.reason_code, h.origin, h.expires_at,
             h.damaged_devices, h.failed_devices, h.note, h.created_by, h.limited_to_org_id
      FROM patch_version_holds h
      WHERE h.partner_id = ${partnerId}::uuid
        AND h.state = 'held'
        AND (h.expires_at IS NULL OR h.expires_at > now())
        AND ${reach}
      ORDER BY lower(h.package_id), lower(h.version)
      LIMIT ${HELD_VERSIONS_LIST_LIMIT}
    ),
    wn AS (
      SELECT DISTINCT ON (lower(w.package_id)) lower(w.package_id) AS key, w.name_segment AS name
      FROM winget_package_index w
      WHERE lower(w.package_id) IN (SELECT lower(package_id) FROM h WHERE source = 'winget')
      ORDER BY lower(w.package_id), w.package_id
    ),
    pc AS (
      SELECT DISTINCT ON (lower(p.external_id), lower(p.version))
             lower(p.external_id) AS key, lower(p.version) AS version, p.cve_ids
      FROM patches p
      WHERE p.source = 'third_party'
        AND lower(p.external_id) IN (SELECT 'winget:' || lower(package_id) FROM h WHERE source = 'winget')
        AND p.version IS NOT NULL
      ORDER BY lower(p.external_id), lower(p.version), p.updated_at DESC NULLS LAST
    )
    SELECT h.id, h.source, h.package_id, h.version, h.reason_code, h.origin, h.expires_at,
           h.damaged_devices, h.failed_devices, h.note, h.created_by,
           u.name AS held_by_name, wn.name, pc.cve_ids, h.limited_to_org_id, lo.name AS limited_to_org_name
    FROM h
    LEFT JOIN wn ON h.source = 'winget' AND wn.key = lower(h.package_id)
    LEFT JOIN pc ON h.source = 'winget'
      AND pc.key = 'winget:' || lower(h.package_id)
      AND pc.version = lower(h.version)
    LEFT JOIN users u ON u.id = h.created_by
    LEFT JOIN organizations lo ON lo.id = h.limited_to_org_id
    ORDER BY lower(h.package_id), lower(h.version)
  `);
}

type FleetAdvisoryRow = {
  source: PatchProvider;
  package_id: string;
  version: string;
  severity: Extract<HoldReasonCode, 'removes_app' | 'fails_to_install'>;
  expires_at: Date | string;
  name: string | null;
};

/**
 * Active, unexpired advisories for packages on at least one device of `partnerId` that the caller
 * can see. Runs in the caller's own context: `device_patches` and `organizations` RLS limit the
 * fleet to the caller's orgs, and the partner pin keeps a system caller to the partner it named.
 */
function selectFleetAdvisories(partnerId: string) {
  return db.execute<FleetAdvisoryRow>(sql`
    WITH a AS (
      SELECT a.source, a.package_id, a.version, a.severity, a.expires_at
      FROM patch_advisories a
      WHERE a.state = 'active'
        AND a.expires_at > now()
        AND a.source = 'winget'
    ),
    fleet AS (
      SELECT DISTINCT lower(p.external_id) AS key
      FROM patches p
      JOIN device_patches dp ON dp.patch_id = p.id
      JOIN organizations o ON o.id = dp.org_id
      WHERE p.source = 'third_party'
        AND lower(p.external_id) IN (SELECT 'winget:' || lower(package_id) FROM a)
        AND o.partner_id = ${partnerId}::uuid
    ),
    wn AS (
      SELECT DISTINCT ON (lower(w.package_id)) lower(w.package_id) AS key, w.name_segment AS name
      FROM winget_package_index w
      WHERE lower(w.package_id) IN (SELECT lower(package_id) FROM a)
      ORDER BY lower(w.package_id), w.package_id
    )
    SELECT a.source, a.package_id, a.version, a.severity, a.expires_at, wn.name
    FROM a
    JOIN fleet f ON f.key = 'winget:' || lower(a.package_id)
    LEFT JOIN wn ON wn.key = lower(a.package_id)
    ORDER BY lower(a.package_id), lower(a.version)
    LIMIT ${HELD_VERSIONS_LIST_LIMIT}
  `);
}

/** `lower(package_id)|lower(version)` of the partner's released rows among `packageIds`. */
async function selectReleasedKeys(partnerId: string, packageIds: string[]): Promise<Set<string>> {
  if (packageIds.length === 0) return new Set();
  const rows = await db.execute<{ key: string }>(sql`
    SELECT lower(package_id) || '|' || lower(version) AS key
    FROM patch_version_holds
    WHERE partner_id = ${partnerId}::uuid
      AND source = 'winget'
      AND state = 'released'
      AND lower(package_id) IN (${sql.join(packageIds.map((id) => sql`${id.toLowerCase()}`), sql`, `)})
  `);
  return new Set([...rows].map((r) => r.key));
}

/** The seven keys a tenant may see for an advisory, and nothing else. */
function toAdvisoryRow(row: FleetAdvisoryRow) {
  return {
    provider: row.source,
    packageId: row.package_id,
    name: row.name ?? null,
    version: row.version,
    origin: 'advisory' as const,
    severity: row.severity,
    expiresAt: isoOrNull(row.expires_at),
  };
}

// GET /patches/held-versions - The caller's partner's active holds, and advisories for its fleet
holdsRoutes.get(
  '/held-versions',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  zValidator('query', heldVersionsQuerySchema),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const query = c.req.valid('query');

    const resolution = await resolveHoldsPartnerId(auth, query.partnerId);
    if ('error' in resolution) {
      return c.json({ error: resolution.error }, resolution.status);
    }
    const { partnerId } = resolution;

    // patch_version_holds carries the SELECT-only own-partner branch, so an organization-scoped
    // session reads its own MSP's holds in place; the partner is server-derived and pins the query.
    const rows = await readOwnPartnerAxisRows(partnerId, () => selectHeldVersions(partnerId, auth.accessibleOrgIds));
    const partnerWide = canManagePartnerWidePolicies(auth);

    // Advisories: the fleet is read in the caller's own context, never an elevated one; the
    // partner's releases are read like its holds.
    const advisories = [...await selectFleetAdvisories(partnerId)];
    const released = advisories.length === 0
      ? new Set<string>()
      : await readOwnPartnerAxisRows(partnerId, () =>
        selectReleasedKeys(partnerId, [...new Set(advisories.map((a) => a.package_id))]));
    const advisoryRows = advisories
      .filter((a) => !released.has(`${a.package_id.toLowerCase()}|${a.version.toLowerCase()}`))
      .map(toAdvisoryRow);

    return c.json({ data: [...[...rows].map((row) => toHeldVersion(row, partnerWide)), ...advisoryRows] });
  }
);

// POST /patches/held-versions - Hold or release one version for every org under the partner
holdsRoutes.post(
  '/held-versions',
  requireScope('partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action),
  requireMfa(),
  requirePartnerWideHoldAccess,
  zValidator('query', heldVersionsQuerySchema),
  zValidator('json', heldVersionBodySchema),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const query = c.req.valid('query');
    const body = c.req.valid('json');

    const resolution = await resolveHoldsPartnerId(auth, query.partnerId);
    if ('error' in resolution) {
      return c.json({ error: resolution.error }, resolution.status);
    }
    const { partnerId } = resolution;

    // A system caller names the partner; check it exists rather than surfacing the FK violation as a 500.
    if (auth.scope === 'system') {
      const found = await db.execute<{ id: string }>(sql`SELECT id FROM partners WHERE id = ${partnerId}::uuid`);
      if ([...found].length === 0) {
        return c.json({ error: 'Partner not found' }, 404);
      }
    }

    const userId = auth.user.id;
    // One statement either way; identity is case-insensitive, so an existing row keeps its casing.
    // `xmax = 0` is true only for a row this statement inserted.
    const statement = body.state === 'held'
      ? sql`
        INSERT INTO patch_version_holds AS h
          (partner_id, source, package_id, version, state, origin, reason_code, note, created_by,
           released_by, released_at, expires_at)
        VALUES (${partnerId}::uuid, ${body.provider}, ${body.packageId}, ${body.version}, 'held', 'manual', 'manual',
                ${body.note ?? null}, ${userId}::uuid, NULL, NULL, NULL)
        ON CONFLICT (partner_id, source, lower(package_id), lower(version)) DO UPDATE SET
          state = 'held',
          origin = 'manual',
          reason_code = 'manual',
          expires_at = NULL,
          note = EXCLUDED.note,
          created_by = EXCLUDED.created_by,
          limited_to_org_id = NULL,
          released_by = NULL,
          released_at = NULL,
          updated_at = now()
        RETURNING h.id, h.source, h.package_id, h.version, h.state, h.origin, h.reason_code, h.note,
                  h.damaged_devices, h.failed_devices, h.created_by, h.released_by, h.released_at,
                  h.expires_at, h.updated_at, (h.xmax = 0) AS inserted`
      : sql`
        INSERT INTO patch_version_holds AS h
          (partner_id, source, package_id, version, state, origin, reason_code, released_by, released_at)
        VALUES (${partnerId}::uuid, ${body.provider}, ${body.packageId}, ${body.version}, 'released', 'manual', 'manual',
                ${userId}::uuid, now())
        ON CONFLICT (partner_id, source, lower(package_id), lower(version)) DO UPDATE SET
          state = 'released',
          limited_to_org_id = NULL,
          released_by = EXCLUDED.released_by,
          released_at = now(),
          updated_at = now()
        RETURNING h.id, h.source, h.package_id, h.version, h.state, h.origin, h.reason_code, h.note,
                  h.damaged_devices, h.failed_devices, h.created_by, h.released_by, h.released_at,
                  h.expires_at, h.updated_at, (h.xmax = 0) AS inserted`;

    const [row] = [...await db.execute<HoldWriteRow>(statement)];
    if (!row) {
      // RLS (WITH CHECK) refuses with an error rather than an empty RETURNING, so this is unexpected.
      console.error('[patchHolds] upsert returned no row', { partnerId, provider: body.provider, packageId: body.packageId });
      return c.json({ error: 'Failed to save the hold' }, 500);
    }

    // Announced only once the request transaction has committed; a rollback announces nothing.
    // publishVersionHoldEvent never throws, so a publish failure never fails the request.
    const holdEvent = {
      partnerId,
      provider: row.source,
      packageId: row.package_id,
      version: row.version,
      origin: row.origin,
      reasonCode: row.reason_code,
      expiresAt: dateOrNull(row.expires_at),
      limitedToOrgId: null,
      actorUserId: userId,
    };
    runAfterDbContextCommit(`patchHolds.${body.state}.publish`, () => publishVersionHoldEvent(body.state, holdEvent));
    schedulePatchComplianceMarks({ kind: 'version-hold', partnerId, key: { provider: row.source, packageId: row.package_id } });

    writeRouteAudit(c, {
      orgId: null,
      action: body.state === 'held' ? 'patch.version.hold' : 'patch.version.release',
      resourceType: 'patch_version_hold',
      resourceId: row.id,
      details: {
        partnerId,
        provider: body.provider,
        packageId: body.packageId,
        version: body.version,
        created: row.inserted === true,
        origin: row.origin,
        reasonCode: row.reason_code,
        ...(body.state === 'held' ? { note: body.note ?? null } : {}),
      },
    });

    return c.json({ data: toHoldWriteResponse(row) });
  }
);
