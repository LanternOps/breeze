/**
 * A reviewed device group's review list and a person's decisions about its
 * members (#13824, contract C6):
 *
 *  - `GET /groups/:id/admissions`: devices by admission state, with counts.
 *    `devices:read`, the group read access.
 *  - `POST /groups/:id/admissions`: admit, dismiss, remove, undismiss or keep
 *    up to 1,000 devices the person saw, at the group revision they saw.
 *    A person in an interactive session only (API keys, MCP clients, AI agents
 *    and flows get 403 whatever the MFA setting), MFA as the deployment's
 *    policy requires it (`requireMfa()`, the check script runs use),
 *    `devices:write` and `devices:execute`, and the group's organization and
 *    site. Each device is checked on the server against the caller's
 *    organizations and sites and the group's organization and site, and
 *    answered per id; the decisions and their audit rows commit together
 *    (`services/groupAdmissions.ts`).
 *
 * A partner-wide group (#13824 A4a, spec §8 ruling 3) is reviewed by the
 * partner's operators: its review list is read in a partner session of its
 * partner (or system scope), over the organizations the caller can see, and
 * only an operator with access to every organization of the partner
 * (`canManagePartnerWidePolicies`) decides, for devices of any of them. An
 * organization user who can see the group (it belongs to the organization's
 * partner) gets 403 on both routes.
 *
 * Mounted by `routes/groups.ts` behind its `authMiddleware`.
 */
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import {
  ERROR_CODES,
  GROUP_ADMISSION_ACTIONS,
  GROUP_ADMISSION_STATES,
  MAX_GROUP_ADMISSION_DEVICE_IDS,
  type GroupAdmissionAction,
  type GroupAdmissionState,
} from '@breeze/shared';
import { requireInteractiveSession, requireMfa, requirePermission, requireScope, type AuthContext } from '../middleware/auth';
import { zValidator } from '../lib/validation';
import { PERMISSIONS, type UserPermissions } from '../services/permissions';
import { canListGroupMembers, canReadGroup } from '../services/deviceGroupReadAccess';
import { groupSiteAllowed } from '../services/groupSiteAccess';
import { canManagePartnerWidePolicies, PARTNER_WIDE_WRITE_DENIED_MESSAGE } from '../services/partnerWideAccess';
import {
  decideGroupAdmissions,
  groupNotReviewedRefusal,
  isReviewableGroup,
  listGroupAdmissions,
  readAdmissionGroup,
  type AdmissionGroup,
} from '../services/groupAdmissions';

export const groupsAdmissionsRoutes = new Hono();

const requireDevicesRead = requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action);
const requireDevicesWrite = requirePermission(PERMISSIONS.DEVICES_WRITE.resource, PERMISSIONS.DEVICES_WRITE.action);
const requireDevicesExecute = requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action);

const groupIdParamSchema = z.object({ id: z.string().guid() });

export const admissionRequestSchema = z.object({
  action: z.enum(GROUP_ADMISSION_ACTIONS as [GroupAdmissionAction, ...GroupAdmissionAction[]]),
  deviceIds: z.array(z.string().guid()).min(1).superRefine((ids, ctx) => {
    if (ids.length > MAX_GROUP_ADMISSION_DEVICE_IDS) {
      ctx.addIssue({
        code: 'custom',
        message: `At most ${MAX_GROUP_ADMISSION_DEVICE_IDS} devices per request`,
        params: { code: ERROR_CODES.TOO_MANY_DEVICES },
      });
    }
  }),
  groupRevision: z.number().int().min(1),
}).strict();

export const admissionListQuerySchema = z.object({
  state: z.enum(GROUP_ADMISSION_STATES as [GroupAdmissionState, ...GroupAdmissionState[]]).optional(),
  cursor: z.string().guid().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

type ResolvedGroup =
  | { ok: true; group: AdmissionGroup; revision: number }
  | { ok: false; response: Response };

/** Review lists of partner-wide groups are read by the partner's operators. */
const PARTNER_GROUP_REVIEW_DENIED_MESSAGE = 'A partner-wide group\'s members are reviewed by the partner\'s operators';

/**
 * The group, as the group routes resolve it: unknown and unreadable ids answer
 * the same 404 and a site-bound group outside the caller's sites 403. A
 * partner-wide group is resolved in a partner session of its partner or in
 * system scope (an organization user who can see it gets 403); a decision on
 * one also needs access to every organization of the partner.
 */
async function resolveGroup(c: Context, id: string, purpose: 'read' | 'decide'): Promise<ResolvedGroup> {
  const auth = c.get('auth') as AuthContext;
  const perms = c.get('permissions') as UserPermissions | undefined;
  const row = await readAdmissionGroup(id);
  if (!row) return { ok: false, response: c.json({ error: 'Group not found' }, 404) };
  if (!(await canReadGroup(row, auth))) {
    // An organization user sees its partner's groups (the group read view);
    // their review belongs to the partner.
    if (row.orgId === null && (await canListGroupMembers(row, auth))) {
      return { ok: false, response: c.json({ error: PARTNER_GROUP_REVIEW_DENIED_MESSAGE }, 403) };
    }
    return { ok: false, response: c.json({ error: 'Group not found' }, 404) };
  }
  if (!groupSiteAllowed(row, perms)) return { ok: false, response: c.json({ error: 'Access to this site denied' }, 403) };
  if (row.orgId === null) {
    if (row.partnerId === null) return { ok: false, response: c.json({ error: 'Group not found' }, 404) };
    if (purpose === 'decide' && !canManagePartnerWidePolicies(auth)) {
      return { ok: false, response: c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403) };
    }
    return {
      ok: true,
      revision: row.filterRevision,
      group: { id: row.id, orgId: null, partnerId: row.partnerId, siteId: null, name: row.name, type: row.type, filterConditions: row.filterConditions },
    };
  }
  return {
    ok: true,
    revision: row.filterRevision,
    group: { id: row.id, orgId: row.orgId, siteId: row.siteId, name: row.name, type: row.type, filterConditions: row.filterConditions },
  };
}

// GET /:id/admissions - the review list
groupsAdmissionsRoutes.get(
  '/:id/admissions',
  requireScope('organization', 'partner', 'system'),
  requireDevicesRead,
  zValidator('param', groupIdParamSchema),
  zValidator('query', admissionListQuerySchema),
  async (c) => {
    const perms = c.get('permissions') as UserPermissions | undefined;
    const { id } = c.req.valid('param');
    const query = c.req.valid('query');
    const resolved = await resolveGroup(c, id, 'read');
    if (!resolved.ok) return resolved.response;
    if (!(await isReviewableGroup(resolved.group.id))) {
      const refusal = groupNotReviewedRefusal();
      return c.json(refusal.body, refusal.status);
    }
    const page = await listGroupAdmissions(resolved.group, query, { allowedSiteIds: perms?.allowedSiteIds ?? null });
    return c.json({ ...page, groupRevision: resolved.revision });
  },
);

// POST /:id/admissions - a person's decisions
groupsAdmissionsRoutes.post(
  '/:id/admissions',
  // A person, before any lookup: a machine principal is refused with no read,
  // whatever the deployment's MFA setting.
  requireInteractiveSession(),
  requireMfa(),
  requireScope('organization', 'partner', 'system'),
  requireDevicesWrite,
  requireDevicesExecute,
  zValidator('param', groupIdParamSchema),
  zValidator('json', admissionRequestSchema),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const perms = c.get('permissions') as UserPermissions | undefined;
    const { id } = c.req.valid('param');
    const input = c.req.valid('json');
    const resolved = await resolveGroup(c, id, 'decide');
    if (!resolved.ok) return resolved.response;

    const decided = await decideGroupAdmissions(resolved.group, input, {
      userId: auth.user.id,
      userEmail: auth.user.email,
      allowedSiteIds: perms?.allowedSiteIds ?? null,
      request: c,
      requestId: c.get('requestCorrelationId' as never) as string | undefined,
    });
    if (!decided.ok) return c.json(decided.refusal.body, decided.refusal.status);
    return c.json({ results: decided.results, groupRevision: decided.groupRevision });
  },
);
