/**
 * Wisp W02 — delegation grant routes (Wisp design §4.2; w00 "Routes (final
 * names)" + A29). Mounted at /api/v1/wisp.
 *
 *   GET   /grants/preview?orgId=&grantId=&unattendedReads=true&unattendedEventLogs=true&assessmentAutonomy= → { scope, ceilingSnapshot, ceilingHash }
 *                                     (w00 A4; #12956 W03b: a built level, pinned in the snapshot and its hash;
 *                                     400 level_not_available when Act within policy is not available. With
 *                                     grantId the scope is that grant's own; an orgId that differs is 400 scope_mismatch)
 *   POST  /grants                     { orgId, stepUpGrantId } → 201 WispGrantDto
 *   GET   /grants?view=mine|partner   → { grants }
 *   POST  /grants/:id/refresh         { stepUpGrantId, unattendedReads?: true, unattendedEventLogs?: true, assessmentAutonomy?: built level } → WispGrantDto
 *                                     (#12956 W03b: the only raise; 400 level_not_available, 409 step_up_unavailable
 *                                     (2FA off), 409 grant_changed (the grant changed while refreshing))
 *   POST  /grants/:id/revoke          → { success: true }
 *   POST  /grants/:id/pause           → WispGrantDto   (grantor; no step-up — pausing never widens)
 *   POST  /grants/:id/resume          → WispGrantDto | 409 NOT_USER_PAUSED
 *   PATCH /grants/:id/settings        { budgetCentsPerDay?, floorTickMinutes?, unattendedReads?: false, summaryRefine?,
 *                                       assessmentAutonomy?: 'record_only' | 'ask' } → WispGrantDto (w00 A6; #12956,
 *                                       the level is grantor-only and the unbuilt levels are a 400)
 *
 *   /thread/*                       → W04 thread routes (routes/wispThreads.ts)
 *   /concerns/*, /watches/*         → W05 triage routes (routes/wispConcerns.ts, routes/wispWatches.ts)
 *   /partner-settings               → W08 partner enable switch (routes/wispPartnerSettings.ts; w00 A35).
 *                                     No gate below consults the switch: a disabled-but-entitled
 *                                     partner still reaches it to turn Wisp back on.
 *
 * Gates, in order, on EVERY route including /thread/*, /concerns/*, /watches/*: authMiddleware → 404
 * while !wispEnabled() (read per request; the flag wins over the entitlement)
 * → partner scope → ai_sessions:use → requireEntitlement('wisp') (W04; w00
 * cross-wave reconciliation 1, spec §10 — pinned for every enumerated route by
 * routes/wisp.entitlement.contract.test.ts); mutations add requireMfa(). The
 * service layer re-checks the principal, the grantor and the step-up proof.
 */
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import {
  ASSESSMENT_AUTONOMY_BUILT_LEVELS,
  ASSESSMENT_AUTONOMY_SELECTABLE_LEVELS,
  ENTITLEMENTS,
  WISP_BRIEF_TIMEZONE_MAX,
  type AssessmentAutonomyLevel,
  type BuiltAssessmentAutonomyLevel,
} from '@breeze/shared';
import { wispEnabled } from '../config/env';
import { runAfterDbContextCommit } from '../db';
import { zValidator } from '../lib/validation';
import { authMiddleware, requireMfa, requirePermission, requireScope, type AuthContext } from '../middleware/auth';
import { requireEntitlement } from '../middleware/entitlement';
import { EntitlementResolutionError } from '../services/entitlements';
import { EVENT_TYPES, publishEvent } from '../services/eventBus';
import { PERMISSIONS } from '../services/permissions';
import { captureException } from '../services/sentry';
import { grantSettingsBounds } from '../services/wisp/budget';
import {
  assessmentAutonomySelectable,
  createGrant,
  GrantLimitReachedError,
  listGrants,
  previewGrantCeiling,
  refreshGrant,
  revokeGrant,
  updateGrantSettings,
  userPauseGrant,
  userResumeGrant,
  WispGrantError,
  type WispGrant,
} from '../services/wisp/grants';
import { saveBrowserTimezone } from '../services/wisp/nudgePreferences';
import { wispConcernsRoutes } from './wispConcerns';
import { wispThreadRoutes } from './wispThreads';
import { wispThreadLinkRoutes } from './wispThreadLinks';
import { wispCheckInRoutes } from './wispCheckIns';
import { wispHomeRoutes } from './wispHome';
import { wispWatchesRoutes } from './wispWatches';
import { wispNudgePreferenceRoutes, wispNudgeSettingsRoutes } from './wispNudgePreferences';
import { wispPartnerSettingsRoutes } from './wispPartnerSettings';

/** Field-by-field wire shape: never `{...row}`, never the ceiling snapshot or factor proof. */
export type WispGrantDto = {
  id: string;
  partnerId: string;
  orgId: string | null;
  grantorUserId: string;
  grantee: 'wisp';
  currentRevisionId: string | null;
  status: WispGrant['status'];
  pausedReason: string | null;
  expiresAt: string;
  budgetCentsPerDay: number;
  floorTickMinutes: number;
  /** #10973: the switch is effective on the current revision (live AND pinned). */
  unattendedReads: boolean;
  /** #10973: the current revision pins the switch, whether or not it is on now. */
  unattendedReadsPinned: boolean;
  /** The second consent on that switch, the named event logs: effective on the current revision. */
  unattendedEventLogs: boolean;
  /** #10390: a closed session's summary is also written by the model, charged to this grant's budget. */
  summaryRefine: boolean;
  /** #12956: the live assessment autonomy level. */
  assessmentAutonomy: AssessmentAutonomyLevel;
  /**
   * #12956 W03b: the levels the grantor may choose now. Record only and Ask
   * always; Act within policy only while it is available for an org the grant
   * reaches (`assessmentAutonomySelectable`, the helper the thread payload uses).
   * Raising to it goes through preview + step-up + refresh; lowering is the settings PATCH.
   */
  assessmentAutonomySelectable: BuiltAssessmentAutonomyLevel[];
};

function toDto(grant: WispGrant, selectable: BuiltAssessmentAutonomyLevel[]): WispGrantDto {
  return {
    id: grant.id,
    partnerId: grant.partnerId,
    orgId: grant.orgId,
    grantorUserId: grant.grantorUserId,
    grantee: grant.grantee,
    currentRevisionId: grant.currentRevisionId,
    status: grant.status,
    pausedReason: grant.pausedReason,
    expiresAt: grant.expiresAt.toISOString(),
    budgetCentsPerDay: grant.budgetCentsPerDay,
    floorTickMinutes: grant.floorTickMinutes,
    unattendedReads: grant.unattendedReads === true,
    unattendedReadsPinned: grant.unattendedReadsPinned === true,
    unattendedEventLogs: grant.unattendedEventLogs === true,
    summaryRefine: grant.summaryRefine === true,
    assessmentAutonomy: grant.assessmentAutonomy,
    assessmentAutonomySelectable: selectable,
  };
}

/** Every grant DTO, with the selectable levels read in one go (read at call time). */
async function toDtos(grants: WispGrant[]): Promise<WispGrantDto[]> {
  const selectable = await assessmentAutonomySelectable(grants);
  return grants.map((grant) => toDto(grant, selectable.get(grant.id) ?? [...ASSESSMENT_AUTONOMY_SELECTABLE_LEVELS]));
}

async function dtoOf(grant: WispGrant): Promise<WispGrantDto> {
  const [dto] = await toDtos([grant]);
  return dto!;
}

const uuid = z.string().uuid();

/** A non-uuid path id is a 404, never a 22P02 from Postgres. */
function grantIdParam(c: Context): string | null {
  const parsed = uuid.safeParse(c.req.param('id'));
  return parsed.success ? parsed.data : null;
}

const NOT_FOUND = { error: 'Wisp grant not found' } as const;

/** WispGrantError / GrantLimitReachedError → HTTP. Anything else rethrows. */
function errorResponse(c: Context, err: unknown): Response {
  if (err instanceof GrantLimitReachedError) {
    return c.json({ error: `This partner already has ${err.active} active Wisp grants (plan limit ${err.maxGrants}).`, code: 'GRANT_LIMIT_REACHED' }, 409);
  }
  // W05 grantSettingsBounds reads entitlements directly; same body as the
  // service's entitlement_check_failed below.
  if (err instanceof EntitlementResolutionError) {
    return errorResponse(c, new WispGrantError('entitlement_check_failed', 'Entitlement check temporarily unavailable.'));
  }
  if (!(err instanceof WispGrantError)) throw err;
  switch (err.code) {
    case 'step_up_required':
      return c.json({ error: err.message, code: 'STEP_UP_REQUIRED' }, 403);
    case 'mfa_required':
      return c.json({ error: err.message, code: 'MFA_REQUIRED' }, 403);
    case 'not_user_session':
    case 'forbidden':
      return c.json({ error: err.message, code: 'FORBIDDEN' }, 403);
    case 'not_found':
    // Non-enumerating: an org or partner the caller cannot reach reads as absent.
    case 'org_out_of_reach':
    case 'partner_mismatch':
      return c.json(NOT_FOUND, 404);
    case 'already_active':
      return c.json({ error: err.message, code: 'ALREADY_ACTIVE' }, 409);
    case 'not_active':
      return c.json({ error: err.message, code: 'NOT_ACTIVE' }, 409);
    case 'not_user_paused':
      return c.json({ error: err.message, code: 'NOT_USER_PAUSED' }, 409);
    case 'grantor_access_lost':
    case 'grantor_suspended':
      return c.json({ error: err.message, code: err.code.toUpperCase() }, 409);
    case 'settings_out_of_bounds':
      return c.json({ error: err.message, code: 'SETTINGS_OUT_OF_BOUNDS' }, 400);
    // #12956 W03b (plan D10; wave map C3): raising the assessment autonomy
    // level. The wire codes are the lowercase values C3 names.
    case 'level_not_available':
    case 'scope_mismatch':
      return c.json({ error: err.message, code: err.code }, 400);
    case 'step_up_unavailable':
    case 'grant_changed':
      return c.json({ error: err.message, code: err.code }, 409);
    // The same bodies as W01's requireEntitlement('wisp'), so mounting that
    // middleware (W04) changes no client contract.
    case 'entitlement_required':
      return c.json({ code: 'entitlement_required', error: ENTITLEMENTS.wisp.label, featureKey: 'wisp' }, 403);
    // W08 (w00 A35): governance switch, not the commercial entitlement.
    case 'partner_disabled':
      return c.json({ error: err.message, code: 'PARTNER_DISABLED' }, 403);
    case 'entitlement_check_failed':
      c.header('Retry-After', '30');
      return c.json({ code: 'entitlement_check_failed', error: 'Entitlement check temporarily unavailable', featureKey: 'wisp' }, 503);
  }
}

/**
 * Bus event after the commit, outside the DB context (#1105), never failing
 * the request. Ids only. The bus is org-keyed: a partner-wide grant routes on
 * its partner id and carries `orgId: null` in the payload.
 */
function publishGrantEvent(type: typeof EVENT_TYPES.WISP_GRANT_CREATED | typeof EVENT_TYPES.WISP_GRANT_RESUMED, grant: WispGrant): void {
  const payload = { grantId: grant.id, partnerId: grant.partnerId, orgId: grant.orgId, grantorUserId: grant.grantorUserId };
  runAfterDbContextCommit(type, () =>
    publishEvent(type, grant.orgId ?? grant.partnerId, payload, 'wisp').catch((err) => {
      console.error(`[wisp] failed to publish ${type} for grant ${grant.id}:`, err);
    }),
  );
}

const createBody = z.object({
  orgId: uuid.nullable(),
  stepUpGrantId: z.string().min(1).max(200),
  // #10402: the zone the browser reports, for the morning brief. Not validated
  // as a zone here: one this server's ICU does not know must not cost the grant
  // (saveBrowserTimezone ignores it).
  browserTimezone: z.string().max(WISP_BRIEF_TIMEZONE_MAX).optional(),
}).strict();
// #12956 W03b: a built level only; the unbuilt ones are a 400 here.
const builtLevel = z.enum(ASSESSMENT_AUTONOMY_BUILT_LEVELS);
const refreshBody = z.object({
  stepUpGrantId: z.string().min(1).max(200),
  unattendedReads: z.literal(true).optional(),
  unattendedEventLogs: z.literal(true).optional(),
  assessmentAutonomy: builtLevel.optional(),
}).strict();
const previewQuery = z.object({
  orgId: uuid.optional(),
  grantId: uuid.optional(),
  unattendedReads: z.literal('true').optional(),
  unattendedEventLogs: z.literal('true').optional(),
  assessmentAutonomy: builtLevel.optional(),
});
const listQuery = z.object({ view: z.enum(['mine', 'partner']).optional() });
const settingsBody = z
  .strictObject({
    budgetCentsPerDay: z.number().int().min(0).optional(),
    floorTickMinutes: z.number().int().min(15).max(240).optional(),
    unattendedReads: z.boolean().optional(),
    summaryRefine: z.boolean().optional(),
    // #12956: only the levels this wave builds; the others are a 400 here.
    assessmentAutonomy: z.enum(ASSESSMENT_AUTONOMY_SELECTABLE_LEVELS).optional(),
  })
  .refine((v) => v.budgetCentsPerDay !== undefined || v.floorTickMinutes !== undefined || v.unattendedReads !== undefined
    || v.summaryRefine !== undefined || v.assessmentAutonomy !== undefined, {
    message: 'Provide budgetCentsPerDay, floorTickMinutes, unattendedReads, summaryRefine and/or assessmentAutonomy',
  });

export const wispRoutes = new Hono();

wispRoutes.use('*', authMiddleware);
wispRoutes.use('*', async (c, next) => {
  if (!wispEnabled()) return c.json({ error: 'Not found' }, 404);
  await next();
});
wispRoutes.use('*', requireScope('partner'));
wispRoutes.use('*', requirePermission(PERMISSIONS.AI_SESSIONS_USE.resource, PERMISSIONS.AI_SESSIONS_USE.action));
// After scope + permission so an org token or a caller without ai_sessions:use
// never costs an entitlement resolution; before every route below.
wispRoutes.use('*', requireEntitlement('wisp'));

const authOf = (c: Context): AuthContext => c.get('auth') as AuthContext;

wispRoutes.get('/grants/preview', zValidator('query', previewQuery), async (c) => {
  const auth = authOf(c);
  const { orgId, grantId, unattendedReads, unattendedEventLogs, assessmentAutonomy } = c.req.valid('query');
  try {
    const preview = await previewGrantCeiling({
      auth,
      // A refresh preview (grantId) takes the grant's own scope; an orgId it
      // names must match it. A create preview without orgId is partner-wide.
      scope: { partnerId: auth.partnerId!, ...(orgId ? { orgId } : grantId ? {} : { orgId: null }) },
      ...(unattendedReads ? { unattendedReads: true as const } : {}),
      ...(unattendedEventLogs ? { unattendedEventLogs: true as const } : {}),
      ...(grantId ? { refreshGrantId: grantId } : {}),
      ...(assessmentAutonomy ? { assessmentAutonomy } : {}),
    });
    return c.json(preview);
  } catch (err) {
    return errorResponse(c, err);
  }
});

wispRoutes.get('/grants', zValidator('query', listQuery), async (c) => {
  const auth = authOf(c);
  try {
    const grants = await listGrants({ auth, view: c.req.valid('query').view ?? 'mine' });
    return c.json({ grants: await toDtos(grants) });
  } catch (err) {
    return errorResponse(c, err);
  }
});

wispRoutes.post('/grants', requireMfa(), zValidator('json', createBody), async (c) => {
  const auth = authOf(c);
  const body = c.req.valid('json');
  try {
    const grant = await createGrant({ auth, scope: { partnerId: auth.partnerId!, orgId: body.orgId }, stepUpGrantId: body.stepUpGrantId });
    publishGrantEvent(EVENT_TYPES.WISP_GRANT_CREATED, grant);
    if (body.browserTimezone) {
      // Best effort: the grant exists; the home sends this again on its next load.
      await saveBrowserTimezone(auth.user.id, auth.partnerId!, body.browserTimezone).catch((err: unknown) => {
        console.warn('[wisp] could not store the browser time zone', { grantId: grant.id, err });
        captureException(err, c, { op: 'wisp.grants.browserTimezone', grantId: grant.id });
      });
    }
    return c.json(await dtoOf(grant), 201);
  } catch (err) {
    return errorResponse(c, err);
  }
});

wispRoutes.post('/grants/:id/refresh', requireMfa(), zValidator('json', refreshBody), async (c) => {
  const grantId = grantIdParam(c);
  if (!grantId) return c.json(NOT_FOUND, 404);
  const body = c.req.valid('json');
  try {
    const grant = await refreshGrant({
      auth: authOf(c),
      grantId,
      stepUpGrantId: body.stepUpGrantId,
      ...(body.unattendedReads ? { unattendedReads: true as const } : {}),
      ...(body.unattendedEventLogs ? { unattendedEventLogs: true as const } : {}),
      ...(body.assessmentAutonomy ? { assessmentAutonomy: body.assessmentAutonomy } : {}),
    });
    return c.json(await dtoOf(grant));
  } catch (err) {
    return errorResponse(c, err);
  }
});

wispRoutes.post('/grants/:id/revoke', requireMfa(), async (c) => {
  const grantId = grantIdParam(c);
  if (!grantId) return c.json(NOT_FOUND, 404);
  try {
    await revokeGrant({ auth: authOf(c), grantId });
    return c.json({ success: true });
  } catch (err) {
    return errorResponse(c, err);
  }
});

wispRoutes.post('/grants/:id/pause', requireMfa(), async (c) => {
  const grantId = grantIdParam(c);
  if (!grantId) return c.json(NOT_FOUND, 404);
  try {
    return c.json(await dtoOf(await userPauseGrant({ auth: authOf(c), grantId })));
  } catch (err) {
    return errorResponse(c, err);
  }
});

wispRoutes.post('/grants/:id/resume', requireMfa(), async (c) => {
  const grantId = grantIdParam(c);
  if (!grantId) return c.json(NOT_FOUND, 404);
  try {
    const grant = await userResumeGrant({ auth: authOf(c), grantId });
    publishGrantEvent(EVENT_TYPES.WISP_GRANT_RESUMED, grant);
    return c.json(await dtoOf(grant));
  } catch (err) {
    return errorResponse(c, err);
  }
});

// Budget / tick are operational settings, not authority (w00 A6): no step-up.
// Bounds are the partner's plan bounds (W05): ≤ 5× plan default and ≤ the
// plan ceiling; floor tick ≥ max(15, plan minimum). A grant is only reachable
// inside the caller's own partner (RLS), so auth.partnerId is its partner.
// #10973: `unattendedReads: false` is the grantor's off switch, here for the same
// reason (off never widens). On needs a step-up, so it goes through /refresh; the
// 400 is a wrong request, not the 403 a stale proof gets there.
// #12956: `assessmentAutonomy` is the grantor's Record only / Ask first choice.
// Both selectable levels (Record only, Ask first) are at or below the default
// pin 'ask', so no step-up; a partner admin
// gets 403 (their brakes are pause and revoke). W03b: this is how a level is
// LOWERED (it takes effect at the next decision and the next last check);
// raising to Act within policy is the refresh, under a step-up.
wispRoutes.patch('/grants/:id/settings', requireMfa(), zValidator('json', settingsBody), async (c) => {
  const grantId = grantIdParam(c);
  if (!grantId) return c.json(NOT_FOUND, 404);
  const auth = authOf(c);
  const patch = c.req.valid('json');
  if (patch.unattendedReads === true) {
    return c.json({ error: 'Turning on unattended reads needs a fresh step-up verification.', code: 'STEP_UP_REQUIRED' }, 400);
  }
  try {
    const bounds = await grantSettingsBounds(auth.partnerId!);
    return c.json(await dtoOf(await updateGrantSettings({ auth, grantId, patch, bounds })));
  } catch (err) {
    return errorResponse(c, err);
  }
});

// W04: inherits every gate above (registered after the use('*') chain).
wispRoutes.route('/thread', wispThreadRoutes);
// W08 (w00 A35): GET/POST/DELETE /thread/:id/links — same gates, same ownership.
wispRoutes.route('/thread', wispThreadLinkRoutes);
// Check-in timers W05 (#10996): GET/DELETE /thread/:id/check-ins — same gates, same ownership.
wispRoutes.route('/thread', wispCheckInRoutes);
// W08 (spec §17.2): GET /home — one table-only read for the home's first paint.
wispRoutes.route('/home', wispHomeRoutes);
// W05: same inheritance.
wispRoutes.route('/concerns', wispConcernsRoutes);
wispRoutes.route('/watches', wispWatchesRoutes);
// W06: same inheritance.
wispRoutes.route('/nudge-preferences', wispNudgePreferenceRoutes);
wispRoutes.route('/nudge-settings', wispNudgeSettingsRoutes);
// W08 (w00 A35): same inheritance.
wispRoutes.route('/partner-settings', wispPartnerSettingsRoutes);
