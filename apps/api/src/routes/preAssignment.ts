/**
 * Pre-assignment holding area.
 *
 *   GET  /pre-assignment/access                 the caller's standing (for the nav)
 *   GET  /pre-assignment/devices                parked devices of one partner       (triage)
 *   POST /pre-assignment/devices/:id/assign     assign one to an org + site          (triage)
 *   POST /pre-assignment/devices/assign-bulk    assign a batch (1..50)               (triage)
 *   POST /pre-assignment/switch                 per-partner deploy-key enrollment switch
 *   POST /pre-assignment/technician-access      per-partner technician-triage switch (#8318 §9)
 *   POST /pre-assignment/deploy-keys/:deployKeyId/expire-devices
 *                                               expire every still-parked device one key parked
 *   GET/POST /pre-assignment/deploy-keys, POST .../:id/rotate, .../:id/revoke
 *                                               deploy-key management (routes/preAssignmentDeployKeys.ts)
 *
 * Every route requires partner or system scope, an interactive user session,
 * devices:write + organizations:write, an MFA-assured session, and
 * canManagePartnerWidePolicies (a partner user with org_access 'all', or
 * system scope). System scope names the partner explicitly with `?partnerId=`
 * and gets the same audit events; there is no other cross-partner path.
 *
 * The three TRIAGE routes (#8318 §9, wave H) also admit a technician limited
 * to selected orgs while the partner's technician-triage switch is on
 * (resolveTriagePartner); they ask a technician for devices:write, not
 * organizations:write, and the service limits the destination to the orgs
 * they reach. Expiry, deploy keys and both switches stay full-admin only.
 * `/access` only reports; it needs devices:write and no MFA, so the nav can
 * show the entry and the page can explain an MFA refusal.
 *
 * All of them are self-managed DB context routes
 * (middleware/selfManagedDbContextRoutes.ts): the handlers hold no request
 * transaction; the service, the list read and the audit writer each open and
 * close their own.
 *
 * Assignment never goes through POST /devices/:id/move-org: it runs its own
 * transaction (services/unassignedPool/assignParkedDevice.ts) over the shared
 * move engine. While two-factor authentication is enabled, each request needs a
 * single-use step-up grant bound to exactly what is being assigned.
 */
import { Hono } from 'hono';
import { z } from 'zod';
import { zValidator } from '../lib/validation';
import { authMiddleware, type AuthContext } from '../middleware/auth';
import { PARTNER_WIDE_WRITE_DENIED_MESSAGE } from '../services/partnerWideAccess';
import {
  parkedAssignResourceDigest,
  parkedBulkAssignResourceDigest,
  holdingAreaTechnicianAccessEnableResourceDigest,
  preAssignmentEnableResourceDigest,
  type StepUpGrantBinding,
} from '../services/mfaStepUpGrant';
import {
  assignParkedDevice,
  assignParkedDevicesBulk,
  type ParkedAssignRefusalCode,
} from '../services/unassignedPool/assignParkedDevice';
import { listParkedDevices } from '../services/unassignedPool/parkedDeviceReads';
import { PARKED_ASSIGN_MAX_BULK_ITEMS } from '../services/unassignedPool/limits';
import { captureException } from '../services/sentry';
import { writeAuditEvent } from '../services/auditEvents';
import {
  expireDevicesParkedByDeployKey,
  setDeployKeyEnrollmentSwitch,
  setHoldingAreaTechnicianAccess,
} from '../services/unassignedPool/incidentActions';
import { preAssignmentPlatformEnabled } from '../services/unassignedPool/switches';
import {
  checkStepUp,
  partnerQuerySchema,
  preAssignmentGates as gates,
  preAssignmentTriageGates as triageGates,
  resolvePartner,
  resolveTriagePartner,
  STEP_UP_REQUIRED_BODY,
} from './preAssignmentShared';
import {
  requireInteractiveSession,
  requirePermission,
  requireScope,
} from '../middleware/auth';
import { PERMISSIONS } from '../services/permissions';
import { canManagePartnerWidePolicies } from '../services/partnerWideAccess';
import {
  isSelectedOrgTechnician,
  readHoldingAreaTechnicianAccess,
} from '../services/unassignedPool/holdingAreaAccess';
import { preAssignmentDeployKeyRoutes } from './preAssignmentDeployKeys';

export const preAssignmentRoutes = new Hono();

preAssignmentRoutes.use('*', authMiddleware);

// Deploy-key management (list, mint, rotate, revoke) lives in its own file;
// expire-devices below stays here with the other incident actions.
preAssignmentRoutes.route('/deploy-keys', preAssignmentDeployKeyRoutes);

/** A lost lock race is retried by the client after this long. */
const ASSIGNMENT_BUSY_RETRY_AFTER_SECONDS = 2;

/** Fields in the list response that the device reported about itself. */
const DEVICE_REPORTED_FIELDS = [
  'hostname',
  'osType',
  'osVersion',
  'agentVersion',
  'serialNumber',
  'manufacturer',
  'model',
  'primaryMacAddress',
] as const;

// Ids use .uuid() to match the step-up mint schema exactly
// (routes/auth/schemas.ts parkedAssignStepUpResource): anything this route
// accepts is something a grant can be minted for.
const assignSchema = z.object({
  orgId: z.string().uuid(),
  siteId: z.string().uuid(),
  stepUpGrant: z.string().uuid().optional(),
  // The operator confirmed out of band that this machine belongs to this
  // customer: hostname, serial and MAC are reported by the device itself.
  possessionConfirmed: z.literal(true),
  acceptIdentityCollision: z.boolean().optional(),
});

const bulkAssignSchema = z.object({
  items: z
    .array(z.object({ deviceId: z.string().uuid(), orgId: z.string().uuid(), siteId: z.string().uuid() }))
    .min(1)
    .max(PARKED_ASSIGN_MAX_BULK_ITEMS)
    .refine((items) => new Set(items.map((i) => i.deviceId)).size === items.length, {
      message: 'Each device may appear once per batch',
    }),
  stepUpGrant: z.string().uuid().optional(),
  possessionConfirmed: z.literal(true),
});

const REFUSAL_STATUS: Record<ParkedAssignRefusalCode, 400 | 403 | 404 | 409 | 500> = {
  PARTNER_WIDE_WRITE_DENIED: 403,
  DEVICE_NOT_FOUND: 404,
  DEVICE_NOT_PARKED: 409,
  DEVICE_NOT_ASSIGNABLE: 409,
  DEVICE_PARKING_EXPIRED: 409,
  TARGET_ORG_INVALID: 400,
  TARGET_SITE_INVALID: 400,
  TARGET_ORG_ACCESS_DENIED: 403,
  DEVICE_IDENTITY_COLLISION: 409,
  PARTNER_DEVICE_LIMIT_REACHED: 409,
  STEP_UP_REQUIRED: 403,
  POOL_MEMBERSHIP_REFUSED: 409,
  TICKET_MOVE_CURRENCY_BLOCKED: 409,
  HOUR_BLOCK_DRAWN_TIME: 409,
  APPROVAL_REQUEST_PENDING: 409,
  PAM_DEVICE_MOVE_BLOCKED: 409,
  PAM_DEVICE_MOVE_ACTIVE: 409,
  DELIVERABLE_TICKET_PINNED: 409,
  ASSIGNMENT_BUSY: 409,
  ASSIGNMENT_FAILED: 500,
  isolation_unresolved: 409,
};

preAssignmentRoutes.get(
  '/access',
  requireScope('partner', 'system'),
  requireInteractiveSession(),
  requirePermission(PERMISSIONS.DEVICES_WRITE.resource, PERMISSIONS.DEVICES_WRITE.action),
  zValidator('query', partnerQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    // Reports only what this caller may do: no device, no count. A system
    // caller without ?partnerId= learns only that it is a full admin.
    const fullAdmin = canManagePartnerWidePolicies(auth);
    const requested = c.req.valid('query').partnerId;
    const partnerId = auth.scope === 'system' ? requested ?? null : auth.partnerId;
    if (auth.scope !== 'system' && requested && requested !== auth.partnerId) {
      return c.json({ error: 'Access to this partner denied' }, 403);
    }
    const technicianAccess = partnerId ? await readHoldingAreaTechnicianAccess(partnerId) : false;
    return c.json({
      fullAdmin,
      technicianAccess,
      canTriage: fullAdmin || (technicianAccess && isSelectedOrgTechnician(auth)),
    });
  },
);

preAssignmentRoutes.get('/devices', ...triageGates, zValidator('query', partnerQuerySchema), async (c) => {
  const auth = c.get('auth');
  const partner = await resolveTriagePartner(c, auth, c.req.valid('query').partnerId);
  if (!partner.ok) return partner.response;
  // A technician's resolution already read the switch: reuse it, so the
  // answer cannot disagree with the read that let them in.
  const [parked, technicianAccess] = await Promise.all([
    listParkedDevices(partner.partnerId),
    partner.technicianAccess ?? readHoldingAreaTechnicianAccess(partner.partnerId),
  ]);
  return c.json({
    access: { fullAdmin: partner.role === 'full_admin', technicianAccess },
    devices: parked,
    deviceReportedFields: DEVICE_REPORTED_FIELDS,
    notice: 'Identity fields are reported by the device and are not verified. Confirm ownership out of band before assigning.',
  });
});

preAssignmentRoutes.post(
  '/devices/assign-bulk',
  ...triageGates,
  zValidator('query', partnerQuerySchema),
  zValidator('json', bulkAssignSchema),
  async (c) => {
    const auth = c.get('auth');
    const partner = await resolveTriagePartner(c, auth, c.req.valid('query').partnerId);
    if (!partner.ok) return partner.response;
    const body = c.req.valid('json');
    const items = body.items.map((i) => ({ deviceId: i.deviceId, targetOrgId: i.orgId, targetSiteId: i.siteId }));

    const stepUp = await checkStepUp(c, auth, 'parked_device_assign_bulk', parkedBulkAssignResourceDigest(items), body.stepUpGrant);
    if ('response' in stepUp) return stepUp.response;

    let outcome: Awaited<ReturnType<typeof assignParkedDevicesBulk>>;
    try {
      outcome = await assignParkedDevicesBulk({
        actor: { auth, partnerId: partner.partnerId, allowedSiteIds: auth.allowedSiteIds },
        items,
        stepUp: stepUp.binding ? { grantId: body.stepUpGrant!, binding: stepUp.binding } : null,
        audit: c,
      });
    } catch (err) {
      console.error('[preAssignment] bulk assignment failed:', err);
      captureException(err, c);
      return c.json({ error: 'Failed to assign devices' }, 500);
    }
    if (!outcome.ok) {
      return outcome.code === 'STEP_UP_REQUIRED'
        ? c.json(STEP_UP_REQUIRED_BODY, 403)
        : c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
    }
    return c.json({
      results: outcome.results.map((r) => (r.ok ? { deviceId: r.deviceId, ok: true } : { deviceId: r.deviceId, ok: false, code: r.code })),
    });
  },
);

preAssignmentRoutes.post(
  '/devices/:id/assign',
  ...triageGates,
  zValidator('param', z.object({ id: z.string().uuid() })),
  zValidator('query', partnerQuerySchema),
  zValidator('json', assignSchema),
  async (c) => {
    const auth = c.get('auth');
    const partner = await resolveTriagePartner(c, auth, c.req.valid('query').partnerId);
    if (!partner.ok) return partner.response;
    const { id: deviceId } = c.req.valid('param');
    const body = c.req.valid('json');
    const item = {
      deviceId,
      targetOrgId: body.orgId,
      targetSiteId: body.siteId,
      acceptIdentityCollision: body.acceptIdentityCollision === true,
    };

    const stepUp = await checkStepUp(
      c,
      auth,
      'parked_device_assign',
      parkedAssignResourceDigest({ deviceId, targetOrgId: body.orgId, targetSiteId: body.siteId }),
      body.stepUpGrant,
    );
    if ('response' in stepUp) return stepUp.response;

    let result: Awaited<ReturnType<typeof assignParkedDevice>>;
    try {
      result = await assignParkedDevice({
        actor: { auth, partnerId: partner.partnerId, allowedSiteIds: auth.allowedSiteIds },
        item,
        stepUp: stepUp.binding ? { grantId: body.stepUpGrant!, binding: stepUp.binding } : null,
        audit: c,
      });
    } catch (err) {
      console.error(`[preAssignment] assignment of ${deviceId} failed:`, err);
      captureException(err, c);
      return c.json({ error: 'Failed to assign device' }, 500);
    }

    if (!result.ok) {
      if (result.code === 'isolation_unresolved') {
        return c.json({ error: result.code, message: result.message }, 409);
      }
      if (result.code === 'STEP_UP_REQUIRED') return c.json(STEP_UP_REQUIRED_BODY, 403);
      if (result.code === 'ASSIGNMENT_BUSY') c.header('Retry-After', String(ASSIGNMENT_BUSY_RETRY_AFTER_SECONDS));
      return c.json(
        {
          error: result.message,
          code: result.code,
          ...(result.collidingDeviceIds ? { collidingDeviceIds: result.collidingDeviceIds } : {}),
        },
        REFUSAL_STATUS[result.code],
      );
    }
    return c.json({ success: true, deviceId, orgId: result.targetOrgId, siteId: result.targetSiteId });
  },
);

// ---------------------------------------------------------------------------
// Incident actions. The switch stops deploy-key enrollment for this partner
// (the platform flag PRE_ASSIGNMENT_ENROLLMENT_ENABLED stops it everywhere,
// and turning the switch on needs it); expire-devices removes what one key
// already parked.
// ---------------------------------------------------------------------------

const PLATFORM_DISABLED_BODY = {
  error: 'Pre-assignment enrollment is not enabled on this instance',
  code: 'PRE_ASSIGNMENT_PLATFORM_DISABLED',
} as const;

preAssignmentRoutes.post(
  '/switch',
  ...gates,
  zValidator('query', partnerQuerySchema),
  zValidator('json', z.object({ enabled: z.boolean(), stepUpGrant: z.string().uuid().optional() })),
  async (c) => {
    const auth = c.get('auth');
    const partner = resolvePartner(c, auth, c.req.valid('query').partnerId);
    if (!partner.ok) return partner.response;
    const { enabled, stepUpGrant } = c.req.valid('json');

    // Turning deploy-key enrollment ON opens a new way for devices to enroll,
    // so (while two-factor authentication is enabled) it needs a single-use
    // step-up grant bound to this partner, consumed inside the switch's own
    // transaction. Turning it OFF is the kill switch: instant, no step-up.
    // ON also needs the platform flag, checked before the step-up so no grant
    // is spent: a switch turned on while the platform is dark would go live
    // the moment the flag flips.
    if (enabled && !preAssignmentPlatformEnabled()) return c.json(PLATFORM_DISABLED_BODY, 409);
    let stepUp: { grantId: string; binding: StepUpGrantBinding; auth: AuthContext } | null = null;
    if (enabled) {
      const checked = await checkStepUp(
        c,
        auth,
        'pre_assignment_enable',
        preAssignmentEnableResourceDigest({ partnerId: partner.partnerId }),
        stepUpGrant,
      );
      if ('response' in checked) return checked.response;
      if (checked.binding) stepUp = { grantId: stepUpGrant!, binding: checked.binding, auth };
    }

    const updated = await setDeployKeyEnrollmentSwitch({ partnerId: partner.partnerId, enabled, stepUp });
    if (updated === 'STEP_UP_REQUIRED') return c.json(STEP_UP_REQUIRED_BODY, 403);
    if (updated === 'PLATFORM_DISABLED') return c.json(PLATFORM_DISABLED_BODY, 409);
    if (!updated) return c.json({ error: 'Partner not found' }, 404);
    writeAuditEvent(c, {
      orgId: null,
      action: 'partner.pre_assignment_switch.update',
      resourceType: 'partner',
      resourceId: partner.partnerId,
      actorId: auth.user.id,
      actorEmail: auth.user.email,
      details: {
        partnerId: partner.partnerId,
        enabled: updated.enabled,
        previous: updated.previous,
        ...(enabled ? { stepUp: stepUp ? 'grant' : 'disabled_2fa' } : {}),
      },
    });
    return c.json({ enabled: updated.enabled, previous: updated.previous });
  },
);

preAssignmentRoutes.post(
  '/deploy-keys/:deployKeyId/expire-devices',
  ...gates,
  zValidator('param', z.object({ deployKeyId: z.string().uuid() })),
  zValidator('query', partnerQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const partner = resolvePartner(c, auth, c.req.valid('query').partnerId);
    if (!partner.ok) return partner.response;
    const { deployKeyId } = c.req.valid('param');
    let result: Awaited<ReturnType<typeof expireDevicesParkedByDeployKey>>;
    try {
      result = await expireDevicesParkedByDeployKey({ partnerId: partner.partnerId, deployKeyId, actorUserId: auth.user.id });
    } catch (err) {
      console.error(`[preAssignment] expire-devices for deploy key ${deployKeyId} failed:`, err);
      captureException(err, c);
      return c.json({ error: 'Failed to expire devices' }, 500);
    }
    writeAuditEvent(c, {
      orgId: null,
      action: 'partner.pre_assignment.expire_devices_by_key',
      resourceType: 'partner',
      resourceId: partner.partnerId,
      actorId: auth.user.id,
      actorEmail: auth.user.email,
      details: { partnerId: partner.partnerId, deployKeyId, ...result },
      result: result.failed > 0 ? 'failure' : 'success',
    });
    return c.json(result);
  },
);

// ---------------------------------------------------------------------------
// The technician-triage switch (#8318 §9.1). Full partner admins only, as the
// deploy-key switch: ON widens who sees and assigns the partner's parked
// devices, so (while two-factor authentication is enabled) it needs a
// single-use step-up grant bound to this partner, consumed inside the
// switch's own transaction. OFF only narrows: instant, no step-up. No
// platform flag: it opens no way into the holding area.
// ---------------------------------------------------------------------------

preAssignmentRoutes.post(
  '/technician-access',
  ...gates,
  zValidator('query', partnerQuerySchema),
  zValidator('json', z.object({ enabled: z.boolean(), stepUpGrant: z.string().uuid().optional() })),
  async (c) => {
    const auth = c.get('auth');
    const partner = resolvePartner(c, auth, c.req.valid('query').partnerId);
    if (!partner.ok) return partner.response;
    const { enabled, stepUpGrant } = c.req.valid('json');

    let stepUp: { grantId: string; binding: StepUpGrantBinding; auth: AuthContext } | null = null;
    if (enabled) {
      const checked = await checkStepUp(
        c,
        auth,
        'holding_area_technician_access_enable',
        holdingAreaTechnicianAccessEnableResourceDigest({ partnerId: partner.partnerId }),
        stepUpGrant,
      );
      if ('response' in checked) return checked.response;
      if (checked.binding) stepUp = { grantId: stepUpGrant!, binding: checked.binding, auth };
    }

    const updated = await setHoldingAreaTechnicianAccess({ partnerId: partner.partnerId, enabled, stepUp });
    if (updated === 'STEP_UP_REQUIRED') return c.json(STEP_UP_REQUIRED_BODY, 403);
    if (!updated) return c.json({ error: 'Partner not found' }, 404);
    writeAuditEvent(c, {
      orgId: null,
      action: 'partner.holding_area_technician_access.update',
      resourceType: 'partner',
      resourceId: partner.partnerId,
      actorId: auth.user.id,
      actorEmail: auth.user.email,
      details: {
        partnerId: partner.partnerId,
        enabled: updated.enabled,
        previous: updated.previous,
        ...(enabled ? { stepUp: stepUp ? 'grant' : 'disabled_2fa' } : {}),
      },
    });
    return c.json({ enabled: updated.enabled, previous: updated.previous });
  },
);
