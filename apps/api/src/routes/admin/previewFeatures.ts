/**
 * Platform-admin preview features per partner (#13604; spec docs/superpowers/specs/api-platform/
 * 2026-12-08-partner-preview-features-design.md §4.3).
 *
 *   GET    /api/v1/admin/preview-features
 *   GET    /api/v1/admin/partners/:partnerId/preview-features
 *   PUT    /api/v1/admin/partners/:partnerId/preview-features/:key   (+ MFA) { reason }
 *   DELETE /api/v1/admin/partners/:partnerId/preview-features/:key   (+ MFA) { reason }
 *
 * WHY PLATFORM-ADMIN ONLY: a preview feature is not finished. A partner switching one on for
 * itself would defeat the feature maturity registry, so only a platform administrator does it,
 * for a named partner, with MFA and a written reason. Mounted under `platformAdminMiddleware`
 * in admin/index.ts.
 *
 * Reads and writes run in a system DB context outside the request context (the administrator's
 * own session may belong to a different partner). The audit row is attributed to the TARGET
 * partner so the change shows in that partner's audit trail.
 */
import { Hono } from 'hono';
import { z } from 'zod';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import {
  HIDDEN_FEATURE_KEYS,
  HIDDEN_FEATURE_LABELS,
  PREVIEW_REASON_MAX_LENGTH,
  PREVIEW_REASON_MIN_LENGTH,
  isHiddenFeatureKey,
  isPartnerPreviewable,
  type AdminPartnerPreviewRow,
  type AdminPreviewFeatureRow,
  type HiddenFeatureKey
} from '@breeze/shared';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { partners } from '../../db/schema/orgs';
import { partnerFeaturePreviews } from '../../db/schema/partnerFeaturePreviews';
import { users } from '../../db/schema/users';
import { zValidator } from '../../lib/validation';
import { requireMfa } from '../../middleware/auth';
import { writeRouteAudit } from '../../services/auditEvents';
import { previewedFeatureKeys } from '../../services/featureMaturity';
import { disablePartnerFeaturePreview, enablePartnerFeaturePreview } from '../../services/partnerFeaturePreviews';
import { captureException } from '../../services/sentry';

export const previewFeaturesAdminRoutes = new Hono();

const partnerParamSchema = z.object({ partnerId: z.string().guid() });
const keyParamSchema = z.object({ partnerId: z.string().guid(), key: z.string().min(1).max(64) });
const reasonBodySchema = z.strictObject({
  reason: z.string().trim().min(PREVIEW_REASON_MIN_LENGTH).max(PREVIEW_REASON_MAX_LENGTH)
});

function inSystemContext<T>(fn: () => Promise<T>): Promise<T> {
  return runOutsideDbContext(() => withSystemDbAccessContext(fn, 'previewFeatures.admin'));
}

/** A partner that is not deleted. A deleted partner answers 404 like an unknown one. */
async function findPartner(partnerId: string): Promise<{ id: string; name: string } | null> {
  const [row] = await inSystemContext(() =>
    db
      .select({ id: partners.id, name: partners.name })
      .from(partners)
      .where(and(eq(partners.id, partnerId), isNull(partners.deletedAt)))
      .limit(1)
  );
  return row ?? null;
}

type StoredGrant = {
  featureKey: string;
  reason: string;
  enabledAt: Date;
  enabledBy: string | null;
  userName: string | null;
  userEmail: string | null;
};

/** Every stored row for one partner, uncached, with who switched it on. */
function readPartnerGrants(partnerId: string): Promise<StoredGrant[]> {
  return inSystemContext(() =>
    db
      .select({
        featureKey: partnerFeaturePreviews.featureKey,
        reason: partnerFeaturePreviews.reason,
        enabledAt: partnerFeaturePreviews.enabledAt,
        enabledBy: partnerFeaturePreviews.enabledBy,
        userName: users.name,
        userEmail: users.email
      })
      .from(partnerFeaturePreviews)
      .leftJoin(users, eq(users.id, partnerFeaturePreviews.enabledBy))
      .where(eq(partnerFeaturePreviews.partnerId, partnerId))
  );
}

function partnerRow(key: HiddenFeatureKey, serverWide: ReadonlySet<string>, stored: StoredGrant | undefined): AdminPartnerPreviewRow {
  return {
    key,
    partnerPreviewable: isPartnerPreviewable(key),
    serverWide: serverWide.has(key),
    enabled: stored !== undefined,
    enabledAt: stored ? stored.enabledAt.toISOString() : null,
    reason: stored ? stored.reason : null,
    enabledBy: stored?.enabledBy
      ? { id: stored.enabledBy, name: stored.userName ?? null, email: stored.userEmail ?? null }
      : null
  };
}

function unknownKey(key: string) {
  return { code: 'unknown_preview_feature', error: 'Not a hidden feature', key } as const;
}

previewFeaturesAdminRoutes.get('/preview-features', async (c) => {
  const serverWide = new Set<string>(previewedFeatureKeys());
  const rows = await inSystemContext(() =>
    db
      .select({
        featureKey: partnerFeaturePreviews.featureKey,
        partnerId: partners.id,
        partnerName: partners.name
      })
      .from(partnerFeaturePreviews)
      .innerJoin(partners, eq(partners.id, partnerFeaturePreviews.partnerId))
      .where(isNull(partners.deletedAt))
      .orderBy(asc(sql`lower(${partners.name})`), asc(partners.id))
  );
  const byKey = new Map<string, { id: string; name: string }[]>();
  for (const row of rows) {
    const list = byKey.get(row.featureKey) ?? [];
    list.push({ id: row.partnerId, name: row.partnerName });
    byKey.set(row.featureKey, list);
  }
  const data: AdminPreviewFeatureRow[] = HIDDEN_FEATURE_KEYS.map((key) => ({
    key,
    name: HIDDEN_FEATURE_LABELS[key].name,
    description: HIDDEN_FEATURE_LABELS[key].description,
    partnerPreviewable: isPartnerPreviewable(key),
    serverWide: serverWide.has(key),
    partners: byKey.get(key) ?? []
  }));
  return c.json({ data });
});

previewFeaturesAdminRoutes.get(
  '/partners/:partnerId/preview-features',
  zValidator('param', partnerParamSchema),
  async (c) => {
    const { partnerId } = c.req.valid('param');
    const partner = await findPartner(partnerId);
    if (!partner) return c.json({ error: 'Partner not found' }, 404);
    const stored = new Map((await readPartnerGrants(partnerId)).map((row) => [row.featureKey, row]));
    const serverWide = new Set<string>(previewedFeatureKeys());
    const data = HIDDEN_FEATURE_KEYS.map((key) => partnerRow(key, serverWide, stored.get(key)));
    return c.json({ partner, data });
  }
);

/**
 * The key's row after a committed write. The write already happened and is audited, so a failed
 * read here is reported and answers `data: null` rather than an error.
 */
async function readBack(partnerId: string, key: HiddenFeatureKey): Promise<AdminPartnerPreviewRow | null> {
  let rows: StoredGrant[];
  try {
    rows = await readPartnerGrants(partnerId);
  } catch (err) {
    console.error(`[previewFeatures] saved, but could not read back ${key} for partner ${partnerId}`, err);
    captureException(err, undefined, { subsystem: 'previewFeatures' });
    return null;
  }
  return partnerRow(key, new Set<string>(previewedFeatureKeys()), rows.find((row) => row.featureKey === key));
}

previewFeaturesAdminRoutes.put(
  '/partners/:partnerId/preview-features/:key',
  requireMfa(),
  zValidator('param', keyParamSchema),
  zValidator('json', reasonBodySchema),
  async (c) => {
    const { partnerId, key } = c.req.valid('param');
    const { reason } = c.req.valid('json');
    if (!isHiddenFeatureKey(key)) return c.json(unknownKey(key), 400);
    if (!isPartnerPreviewable(key)) {
      return c.json({ code: 'not_partner_previewable', error: 'This feature cannot be switched on per partner yet', key }, 400);
    }
    if (!(await findPartner(partnerId))) return c.json({ error: 'Partner not found' }, 404);

    const auth = c.get('auth');
    const { before } = await enablePartnerFeaturePreview({ partnerId, key, reason, enabledBy: auth.user.id });

    // Committed: from here on nothing may skip the audit or turn the answer into a failure.
    writeRouteAudit(c, {
      orgId: null,
      partnerId,
      action: 'partner.feature_preview.enabled',
      resourceType: 'partner_feature_preview',
      resourceId: partnerId,
      details: { partnerId, featureKey: key, reason, previous: before ? 'on' : 'off' },
      result: 'success'
    });
    const data = await readBack(partnerId, key);
    return c.json(data ? { data } : { data: null, warning: 'Saved; the new state could not be read back' });
  }
);

previewFeaturesAdminRoutes.delete(
  '/partners/:partnerId/preview-features/:key',
  requireMfa(),
  zValidator('param', keyParamSchema),
  zValidator('json', reasonBodySchema),
  async (c) => {
    const { partnerId, key } = c.req.valid('param');
    const { reason } = c.req.valid('json');
    // Any hidden key, previewable or not, so a row whose key left the list can still be removed.
    if (!isHiddenFeatureKey(key)) return c.json(unknownKey(key), 400);
    if (!(await findPartner(partnerId))) return c.json({ error: 'Partner not found' }, 404);

    const { before } = await disablePartnerFeaturePreview({ partnerId, key });

    writeRouteAudit(c, {
      orgId: null,
      partnerId,
      action: 'partner.feature_preview.disabled',
      resourceType: 'partner_feature_preview',
      resourceId: partnerId,
      details: { partnerId, featureKey: key, reason, previous: before ? 'on' : 'off' },
      result: 'success'
    });
    const data = await readBack(partnerId, key);
    return c.json(data ? { data } : { data: null, warning: 'Saved; the new state could not be read back' });
  }
);
