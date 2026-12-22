// apps/api/src/routes/billingProfiles.ts
/**
 * Billing profiles and work types share Settings → Billing → Rates.
 *
 * Partner scope only. An org-scoped token gets 403, not an empty list: the
 * tenancy argument in spec §4.1 rests on org tokens having no read path to
 * rates at all.
 */
import { Hono, type Context, type Next } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { writeRouteAudit } from '../services/auditEvents';
import { createProfileSchema, updateProfileSchema, profileRowsSchema, saveProfileSchema } from '../services/billingProfileValidation';
import {
  listProfiles, getProfile, createProfile, updateProfile, saveProfile, replaceProfileRows, cloneProfile, BillingProfileServiceError,
  listAiModelChoices, listProfileOrganizations,
} from '../services/billingProfileService';
import { authMiddleware, requireMfa, requireScope, requirePermission } from '../middleware/auth';
import { markPermissionGate } from '../middleware/permissionGate';
import { PERMISSIONS } from '../services/permissions';
import { createWorkTypeSchema, updateWorkTypeSchema, ERROR_CODES } from '@breeze/shared';
import {
  listWorkTypes, createWorkType, updateWorkType, archiveWorkType, WorkTypeServiceError,
} from '../services/workTypeService';
import {
  canManagePartnerWidePolicies, PARTNER_WIDE_WRITE_DENIED_MESSAGE, PartnerWideWriteDeniedError,
} from '../services/partnerWideAccess';

const app = new Hono();

app.use('*', authMiddleware);
app.use('*', requireScope('partner'));

const readPerm = requirePermission(PERMISSIONS.BILLING_PROFILES_READ.resource, PERMISSIONS.BILLING_PROFILES_READ.action);
const writePerm = requirePermission(PERMISSIONS.BILLING_PROFILES_WRITE.resource, PERMISSIONS.BILLING_PROFILES_WRITE.action);
const timeEntryWritePerm = requirePermission(PERMISSIONS.TIME_ENTRIES_WRITE.resource, PERMISSIONS.TIME_ENTRIES_WRITE.action);

/**
 * Runs one permission middleware; true when it admitted, else the denial it
 * raised. The real requirePermission throws HTTPException(403); a test mock may
 * return a 403 Response instead. Anything else (401, a failed lookup) propagates.
 */
async function admits(
  gate: (c: Context, next: Next) => Promise<unknown>,
  c: Context,
): Promise<true | { denial: unknown }> {
  let passed = false;
  try {
    const response = await gate(c, async () => { passed = true; });
    return passed ? true : { denial: response };
  } catch (err) {
    if (err instanceof HTTPException && err.status === 403) return { denial: err };
    throw err;
  }
}

// GET /work-types is the one read here that a role which logs time needs: the
// time-entry Work type picker (#13584). `billing_profiles:read` gets the full
// rows, unchanged. A caller without it but with `time_entries:write` gets the
// active work types as id + name only (see the handler), and no other route in
// this file opens to it. A work type row carries no price (schema/workTypes.ts).
const labelOnlyWorkTypeReads = new WeakSet<Context>();
const workTypeListGate = markPermissionGate(async (c: Context, next: Next) => {
  const full = await admits(readPerm, c);
  if (full === true) return next();
  if (await admits(timeEntryWritePerm, c) === true) {
    labelOnlyWorkTypeReads.add(c);
    return next();
  }
  // Report the billing_profiles:read denial: it is the route's primary gate.
  if (full.denial instanceof Response) return full.denial;
  throw full.denial instanceof HTTPException ? full.denial : new HTTPException(403, { message: 'Permission denied' });
}, 'billing_profiles:read|time_entries:write');

function fail(c: Context, err: unknown) {
  if (err instanceof WorkTypeServiceError || err instanceof BillingProfileServiceError) {
    return c.json({ error: err.message, code: err.code }, err.status as 400);
  }
  if (err instanceof PartnerWideWriteDeniedError) {
    return c.json({ error: err.message }, 403);
  }
  throw err;
}

// Work types are partner-wide config (epic #2135). Reads need only the
// permission; every write ALSO needs full partner org access -- a 'selected'
// partner user must not reshape every org's pickers. Same gate in the service.
const partnerWideWrite = async (c: Context, next: () => Promise<void>) => {
  if (!canManagePartnerWidePolicies(c.get('auth'))) {
    return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
  }
  await next();
};

app.get('/work-types', workTypeListGate, async (c) => {
  const auth = c.get('auth');
  if (!auth.partnerId) return c.json({ error: 'Partner context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
  if (labelOnlyWorkTypeReads.has(c)) {
    // Active only, whatever the query says: archived labels are a settings view.
    const rows = await listWorkTypes(auth.partnerId, { includeInactive: false });
    return c.json({ workTypes: rows.map(({ id, name }) => ({ id, name })) });
  }
  const includeInactive = c.req.query('includeInactive') === 'true';
  const rows = await listWorkTypes(auth.partnerId, { includeInactive });
  return c.json({ workTypes: rows });
});

app.post('/work-types', writePerm, requireMfa(), partnerWideWrite, async (c) => {
  const auth = c.get('auth');
  if (!auth.partnerId) return c.json({ error: 'Partner context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
  const parsed = createWorkTypeSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'Invalid work type', issues: parsed.error.issues }, 400);
  try {
    return c.json({ workType: await createWorkType(auth, auth.partnerId, parsed.data) }, 201);
  } catch (err) { return fail(c, err); }
});

app.patch('/work-types/:id', writePerm, requireMfa(), partnerWideWrite, async (c) => {
  const auth = c.get('auth');
  if (!auth.partnerId) return c.json({ error: 'Partner context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
  const parsed = updateWorkTypeSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'Invalid work type', issues: parsed.error.issues }, 400);
  try {
    return c.json({ workType: await updateWorkType(auth, c.req.param('id')!, auth.partnerId, parsed.data) });
  } catch (err) { return fail(c, err); }
});

// ARCHIVES. A work type is stamped on historical time entries; removing one
// would raise 23503 against the NO ACTION FK, and a SET NULL "fix" would
// rewrite billing history. The response carries isActive:false so the UI can
// say "archived" rather than "deleted", and clearedCategoryCount so it can say
// how many ticket categories just lost it as their default (the service clears
// those in the same transaction — otherwise the server would keep stamping a
// work type the picker no longer offers).
app.delete('/work-types/:id', writePerm, requireMfa(), partnerWideWrite, async (c) => {
  const auth = c.get('auth');
  if (!auth.partnerId) return c.json({ error: 'Partner context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
  try {
    const { workType, clearedCategoryCount } = await archiveWorkType(auth, c.req.param('id')!, auth.partnerId);
    return c.json({ workType, clearedCategoryCount });
  } catch (err) { return fail(c, err); }
});

const profileIdSchema = z.string().uuid();
const cloneProfileSchema = createProfileSchema.pick({ name: true });

// The price-list model picker (#7608). A read: no MFA, no partner-wide gate.
app.get('/ai-model-choices', readPerm, async (c) => {
  const auth = c.get('auth');
  if (!auth.partnerId) return c.json({ error: 'Partner context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
  try {
    return c.json({ choices: await listAiModelChoices(auth.partnerId) });
  } catch (err) { return fail(c, err); }
});

app.get('/', readPerm, async (c) => {
  const auth = c.get('auth');
  if (!auth.partnerId) return c.json({ error: 'Partner context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
  try {
    return c.json({ profiles: await listProfiles(auth.partnerId) });
  } catch (err) { return fail(c, err); }
});

app.post('/', writePerm, requireMfa(), partnerWideWrite, async (c) => {
  const auth = c.get('auth');
  if (!auth.partnerId) return c.json({ error: 'Partner context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
  const parsed = createProfileSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'Invalid billing profile', issues: parsed.error.issues }, 400);
  try {
    const profile = await createProfile(auth, auth.partnerId, parsed.data);
    writeRouteAudit(c, {
      orgId: null, action: 'billing_profile.create', resourceType: 'billing_profile', resourceId: profile.id,
      details: { before: null, after: profile },
    });
    return c.json({ profile }, 201);
  } catch (err) { return fail(c, err); }
});

app.patch('/:id', writePerm, requireMfa(), partnerWideWrite, async (c) => {
  const auth = c.get('auth');
  if (!auth.partnerId) return c.json({ error: 'Partner context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
  const id = profileIdSchema.safeParse(c.req.param('id'));
  if (!id.success) return c.json({ error: 'Invalid billing profile ID' }, 400);
  const parsed = updateProfileSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'Invalid billing profile', issues: parsed.error.issues }, 400);
  try {
    const before = await getProfile(id.data, auth.partnerId);
    const profile = await updateProfile(auth, id.data, auth.partnerId, parsed.data);
    writeRouteAudit(c, {
      orgId: null, action: 'billing_profile.update', resourceType: 'billing_profile', resourceId: profile.id,
      details: { before, after: profile },
    });
    return c.json({ profile });
  } catch (err) { return fail(c, err); }
});

// Read by the question before an archive. It takes the archive's own access, so
// the list is every organization of the profile and never only those a caller sees.
app.get('/:id/organizations', readPerm, partnerWideWrite, async (c) => {
  const auth = c.get('auth');
  if (!auth.partnerId) return c.json({ error: 'Partner context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
  const id = profileIdSchema.safeParse(c.req.param('id'));
  if (!id.success) return c.json({ error: 'Invalid billing profile ID' }, 400);
  try {
    return c.json({ organizations: await listProfileOrganizations(id.data, auth.partnerId) });
  } catch (err) { return fail(c, err); }
});

app.delete('/:id', writePerm, requireMfa(), partnerWideWrite, async (c) => {
  const auth = c.get('auth');
  if (!auth.partnerId) return c.json({ error: 'Partner context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
  const id = profileIdSchema.safeParse(c.req.param('id'));
  if (!id.success) return c.json({ error: 'Invalid billing profile ID' }, 400);
  try {
    const before = await getProfile(id.data, auth.partnerId);
    const profile = await updateProfile(auth, id.data, auth.partnerId, { isActive: false });
    writeRouteAudit(c, {
      orgId: null, action: 'billing_profile.archive', resourceType: 'billing_profile', resourceId: profile.id,
      details: { before, after: profile },
    });
    return c.json({ profile });
  } catch (err) { return fail(c, err); }
});

app.put('/:id/save', writePerm, requireMfa(), partnerWideWrite, async (c) => {
  const auth = c.get('auth');
  if (!auth.partnerId) return c.json({ error: 'Partner context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
  const id = profileIdSchema.safeParse(c.req.param('id'));
  if (!id.success) return c.json({ error: 'Invalid billing profile ID' }, 400);
  const parsed = saveProfileSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'Invalid billing profile', issues: parsed.error.issues }, 400);
  try {
    const before = await getProfile(id.data, auth.partnerId);
    const profile = await saveProfile(auth, id.data, auth.partnerId, parsed.data);
    writeRouteAudit(c, {
      orgId: null, action: 'billing_profile.save', resourceType: 'billing_profile', resourceId: profile.id,
      details: { before, after: profile },
    });
    return c.json({ profile });
  } catch (err) { return fail(c, err); }
});

app.put('/:id/rows', writePerm, requireMfa(), partnerWideWrite, async (c) => {
  const auth = c.get('auth');
  if (!auth.partnerId) return c.json({ error: 'Partner context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
  const id = profileIdSchema.safeParse(c.req.param('id'));
  if (!id.success) return c.json({ error: 'Invalid billing profile ID' }, 400);
  const parsed = profileRowsSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'Invalid billing profile rows', issues: parsed.error.issues }, 400);
  try {
    const before = await getProfile(id.data, auth.partnerId);
    const profile = await replaceProfileRows(auth, id.data, auth.partnerId, parsed.data.rows);
    writeRouteAudit(c, {
      orgId: null, action: 'billing_profile.rows.replace', resourceType: 'billing_profile', resourceId: profile.id,
      details: { before, after: profile },
    });
    return c.json({ profile });
  } catch (err) { return fail(c, err); }
});

app.post('/:id/clone', writePerm, requireMfa(), partnerWideWrite, async (c) => {
  const auth = c.get('auth');
  if (!auth.partnerId) return c.json({ error: 'Partner context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
  const id = profileIdSchema.safeParse(c.req.param('id'));
  if (!id.success) return c.json({ error: 'Invalid billing profile ID' }, 400);
  const parsed = cloneProfileSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'Invalid billing profile name', issues: parsed.error.issues }, 400);
  try {
    const profile = await cloneProfile(auth, id.data, auth.partnerId, parsed.data.name);
    writeRouteAudit(c, {
      orgId: null, action: 'billing_profile.clone', resourceType: 'billing_profile', resourceId: profile.id,
      details: { sourceProfileId: id.data, before: null, after: profile },
    });
    return c.json({ profile }, 201);
  } catch (err) { return fail(c, err); }
});

export const billingProfilesRoutes = app;
export default app;
