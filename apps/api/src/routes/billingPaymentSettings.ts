import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { ERROR_CODES, partnerPaymentSettingsPatchSchema, orgPaymentSettingsPatchSchema } from '@breeze/shared';
import { db } from '../db';
import { organizations } from '../db/schema';
import { zValidator } from '../lib/validation';
import { authMiddleware, requireInteractiveSession, requireMfa, requireScope, requirePermission } from '../middleware/auth';
import { markPermissionGate } from '../middleware/permissionGate';
import { orgPaymentSettingsResourceDigest, partnerPaymentSettingsResourceDigest } from '../services/mfaStepUpGrant';
import { requireBillingStepUp } from './billingStepUp';
import { PERMISSIONS } from '../services/permissions';
import { canManagePartnerWidePolicies, PARTNER_WIDE_WRITE_DENIED_MESSAGE } from '../services/partnerWideAccess';
import { writeRouteAudit } from '../services/auditEvents';
import { resolveAuditOrgIdForPartner } from '../services/auditOrgResolver';
import { orgPaymentSettingsChanges, resolveBillingPaymentSettings, updatePartnerPaymentSettings, updateOrgPaymentSettings } from '../services/autopay/billingPaymentSettings';
import { isAutopayEnabledForPartner } from '../services/autopay/autopayGate';

import { feeAuthorizationGaps, paymentSettingsView } from '../services/autopay/paymentSettingsView';

export const billingPaymentSettingsRoutes = new Hono();
const writePermission = requirePermission(PERMISSIONS.BILLING_MANAGE.resource, PERMISSIONS.BILLING_MANAGE.action);
// The partner view carries fee terms, the attester's name and per-customer
// authorization gaps, so reading it needs a billing grant: `invoices:read`
// (billing staff, who see it on Settings → Billing → Payments) or
// `billing:manage` (who edit it and see the Autopay page). Either one opens it.
const partnerReadGates = [
  requirePermission(PERMISSIONS.INVOICES_READ.resource, PERMISSIONS.INVOICES_READ.action),
  requirePermission(PERMISSIONS.BILLING_MANAGE.resource, PERMISSIONS.BILLING_MANAGE.action),
];
const partnerReadPermission: MiddlewareHandler = markPermissionGate(async (c, next) => {
  let denial: unknown;
  for (const gate of partnerReadGates) {
    let passed = false;
    try {
      const response = await gate(c, async () => { passed = true; });
      if (passed) return next();
      denial = response ?? denial;
    } catch (err) {
      if (!(err instanceof HTTPException) || err.status !== 403) throw err;
      denial = err;
    }
  }
  if (denial instanceof Response) return denial;
  throw denial instanceof HTTPException ? denial : new HTTPException(403, { message: 'Permission denied' });
}, 'invoices:read|billing:manage');
const autopayFields = new Set(['autopayOffsetDays', 'autopayOffsetRule', 'autopayCapEnabled', 'autopayCapAmount', 'autopayCapCurrency', 'achMode', 'cardFeeBps', 'achFeeAmount', 'feeAttestation']);
function partnerFrom(c: Context): string {
  const partnerId = c.get('auth')?.partnerId;
  if (!partnerId) throw new HTTPException(403, { message: 'Partner context required' });
  return partnerId;
}
async function orgPartner(c: Context, orgId: string): Promise<string> {
  const auth = c.get('auth');
  if (!auth.canAccessOrg(orgId)) throw new HTTPException(403, { message: 'Organization access denied' });
  const [org] = await db.select({ partnerId: organizations.partnerId }).from(organizations)
    .where(eq(organizations.id, orgId)).limit(1);
  if (!org || (auth.scope !== 'system' && org.partnerId !== auth.partnerId)) {
    throw new HTTPException(404, { message: 'Organization not found' });
  }
  return org.partnerId;
}
async function refuseDisabledAutopay(c: Context, partnerId: string, patch: object): Promise<Response | undefined> {
  if (Object.keys(patch).some(key => autopayFields.has(key)) && !await isAutopayEnabledForPartner(db, partnerId)) {
    return c.json({ error: 'Automatic payments are not enabled', code: 'autopay_not_enabled' }, 404);
  }
}
/**
 * A payment-settings PUT body is the settings patch plus an optional
 * `stepUpGrant`. The grant is split off before the (strict) shared patch
 * schema runs, so the patch can never carry it into storage and every other
 * key stays rejected.
 */
const splitStepUpGrant = z.record(z.string(), z.unknown())
  .transform(({ stepUpGrant, ...patch }): { stepUpGrant?: unknown; patch: Record<string, unknown> } =>
    (stepUpGrant === undefined ? { patch } : { stepUpGrant, patch }));
const partnerPutBody = splitStepUpGrant
  .pipe(z.object({ stepUpGrant: z.string().uuid().optional(), patch: partnerPaymentSettingsPatchSchema }));
const orgPutBody = splitStepUpGrant
  .pipe(z.object({ stepUpGrant: z.string().uuid().optional(), patch: orgPaymentSettingsPatchSchema }));
billingPaymentSettingsRoutes.get('/partner/billing/payment-settings', authMiddleware, requireScope('partner'), partnerReadPermission, async c => {
  const partnerId = partnerFrom(c);
  const view = await paymentSettingsView(db, partnerId);
  return c.json({ data: view.effective, ...view });
});
// Partner-wide payment settings (cap, schedule, fees, reminders) need a
// second-factor confirmation bound to the exact values saved; see
// routes/billingStepUp.ts.
billingPaymentSettingsRoutes.put('/partner/billing/payment-settings', authMiddleware, requireScope('partner'),
  requireInteractiveSession(), requireMfa(), writePermission,
  zValidator('json', partnerPutBody), async c => {
    const auth = c.get('auth');
    if (!canManagePartnerWidePolicies(auth)) return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE, code: ERROR_CODES.ACCESS_DENIED }, 403);
    const partnerId = partnerFrom(c); const { patch, stepUpGrant } = c.req.valid('json');
    const refusal = await refuseDisabledAutopay(c, partnerId, patch); if (refusal) return refusal;
    const stepUpRefusal = await requireBillingStepUp(c, { operation: 'partner_payment_settings_update',
      resource: { partnerId, settings: patch },
      resourceDigest: partnerPaymentSettingsResourceDigest({ partnerId, settings: patch }), grant: stepUpGrant });
    if (stepUpRefusal) return stepUpRefusal;
    await updatePartnerPaymentSettings(db, partnerId, patch, auth.user.id);
    writeRouteAudit(c as never, { orgId: await resolveAuditOrgIdForPartner(partnerId),
      action: 'partner.payment_settings.update', resourceType: 'partner', resourceId: partnerId,
      details: { changedFields: Object.keys(patch) } });
    return c.json({ data: await resolveBillingPaymentSettings(db, { partnerId }),
      autopayEnabled: await isAutopayEnabledForPartner(db, partnerId),
      ...(Object.keys(patch).some(key => ['cardFeeBps', 'achFeeAmount', 'feeAttestation'].includes(key))
        ? { feeAuthorizationGaps: await feeAuthorizationGaps(db, partnerId) } : {}) });
  });
// The organization view shows the partner's terms (inherited and wherever the
// organization does not override them) and the organization's fee
// authorization gaps, so it needs the same billing grant as the partner view.
billingPaymentSettingsRoutes.get('/orgs/:orgId/billing/payment-settings', authMiddleware, requireScope('partner', 'system'),
  requirePermission(PERMISSIONS.ORGS_READ.resource, PERMISSIONS.ORGS_READ.action), partnerReadPermission,
  zValidator('param', z.object({ orgId: z.string().guid() })), async c => {
    const { orgId } = c.req.valid('param'); const partnerId = await orgPartner(c, orgId);
    const view = await paymentSettingsView(db, partnerId, orgId);
    return c.json({ data: view.effective, ...view });
  });
// An organization's own payment settings override the partner's, so a save
// that changes any of them needs the same second-factor confirmation, bound to
// the organization and the exact values saved. Whether anything changes is
// decided here against the stored org row: a save that changes nothing writes
// nothing and needs no confirmation.
billingPaymentSettingsRoutes.put('/orgs/:orgId/billing/payment-settings', authMiddleware, requireScope('partner', 'system'), writePermission, requireMfa(),
  zValidator('param', z.object({ orgId: z.string().guid() })), zValidator('json', orgPutBody), async c => {
    const { orgId } = c.req.valid('param'); const partnerId = await orgPartner(c, orgId);
    const { patch, stepUpGrant } = c.req.valid('json');
    const refusal = await refuseDisabledAutopay(c, partnerId, patch); if (refusal) return refusal;
    const changedFields = await orgPaymentSettingsChanges(db, orgId, patch);
    if (changedFields.length) {
      const stepUpRefusal = await requireBillingStepUp(c, { operation: 'org_payment_settings_update',
        resource: { orgId, settings: patch },
        resourceDigest: orgPaymentSettingsResourceDigest({ orgId, settings: patch }), grant: stepUpGrant });
      if (stepUpRefusal) return stepUpRefusal;
      await updateOrgPaymentSettings(db, orgId, patch, c.get('auth').user.id);
      writeRouteAudit(c as never, { orgId, action: 'organization.payment_settings.update', resourceType: 'organization',
        resourceId: orgId, details: { changedFields } });
    }
    return c.json({ data: await resolveBillingPaymentSettings(db, { partnerId, orgId }),
      ...(Object.keys(patch).some(key => ['cardFeeBps', 'achFeeAmount'].includes(key))
        ? { feeAuthorizationGaps: await feeAuthorizationGaps(db, partnerId, orgId) } : {}) });
  });
